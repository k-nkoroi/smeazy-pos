//! Offline-First Staff RFID Badge Provisioning & Shift Attendance Management (v4.3.0).
//!
//! Reuses existing SMEazy RFID hardware (USB-Serial PN532 MIFARE Classic 1K Block 4 + Android NFC
//! M1 & NTAG 21x) without requiring any cloud connectivity or enabling the Members Loyalty flag.
//!
//! Security & Reliability Invariants:
//! - Stores only a domain-separated SHA-256 hash (`smeazy-staff-rfid-v1|<UID>|<TOKEN_HEX>`) in SQLite;
//!   plaintext 16-byte Block 4 tokens are NEVER stored at rest.
//! - Uses constant-time hash comparison to defeat timing attacks and card cloning across UIDs.
//! - Enforces 15-second anti-double-tap cooldown to prevent accidental instant clock-out after clock-in.
//! - Enforces at most one `open` shift per staff member via partial unique index + transactional check.
//! - Writes append-only audit log entries for every tag provision/revoke and shift clock-in/clock-out.

use axum::{
    extract::{Path, Query, State},
    http::{header, StatusCode},
    response::Response,
    Extension, Json,
};
use chrono::{DateTime, Utc};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use smeazy_common::{ApiError, ApiResponse};
use smeazy_domain::TenantContext;
use sqlx::SqlitePool;
use std::collections::HashMap;
use uuid::Uuid;

use super::handlers::IamState;

const DOUBLE_TAP_COOLDOWN_SECS: i64 = 15;

// ── Models & DTOs ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct StaffRfidTagRow {
    pub id: String,
    pub business_id: String,
    pub user_id: String,
    pub card_uid: String,
    pub chip_type: String,
    #[serde(skip_serializing)]
    pub token_hash: Option<String>,
    pub label: Option<String>,
    pub status: String,
    pub provisioned_by: Option<String>,
    pub provisioned_at: String,
    pub revoked_at: Option<String>,
    pub revoked_by: Option<String>,
    pub last_tapped_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StaffRfidTagPublic {
    pub id: String,
    pub user_id: String,
    pub staff_name: String,
    pub username: String,
    pub role_type: String,
    pub department: Option<String>,
    pub card_uid: String,
    pub chip_type: String,
    pub has_block4_token: bool,
    pub label: Option<String>,
    pub status: String,
    pub provisioned_at: String,
    pub revoked_at: Option<String>,
    pub last_tapped_at: Option<String>,
    pub on_shift: bool,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct StaffShiftRow {
    pub id: String,
    pub business_id: String,
    pub user_id: String,
    pub staff_name: String,
    pub role_type: String,
    pub department: Option<String>,
    pub rfid_tag_id: Option<String>,
    pub rfid_uid: Option<String>,
    pub clock_in_at: String,
    pub clock_out_at: Option<String>,
    pub duration_minutes: Option<i64>,
    pub clock_in_method: String,
    pub clock_out_method: Option<String>,
    pub status: String,
    pub notes: Option<String>,
    pub created_by: Option<String>,
    pub closed_by: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct PrepareStaffRfidReq {
    pub card_uid: String,
    pub chip_type: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct PrepareStaffRfidResp {
    pub staff_user_id: String,
    pub staff_name: String,
    pub card_uid: String,
    pub chip_type: String,
    /// Fresh random 16-byte token (32 uppercase hex chars) to write to Sector 1 Block 4 before calling `/bind`.
    pub token_hex: String,
}

#[derive(Debug, Deserialize)]
pub struct BindStaffRfidReq {
    pub card_uid: String,
    pub chip_type: Option<String>,
    pub token_hex: Option<String>,
    pub label: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct RfidShiftTapReq {
    pub card_uid: String,
    pub block4_token_hex: Option<String>,
    pub chip_type: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct PublicRfidShiftTapReq {
    pub business_id: String,
    pub card_uid: String,
    pub block4_token_hex: Option<String>,
    pub chip_type: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct RfidShiftTapResp {
    /// `"clock_in"` or `"clock_out"`
    pub action: String,
    pub message: String,
    pub staff_user_id: String,
    pub staff_name: String,
    pub role_type: String,
    pub department: Option<String>,
    pub shift: StaffShiftRow,
}

#[derive(Debug, Deserialize)]
pub struct ManualClockInReq {
    pub user_id: String,
    pub notes: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ManualClockOutReq {
    pub notes: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ListShiftsQuery {
    pub status: Option<String>,
    pub user_id: Option<String>,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub limit: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct StaffShiftSummaryRow {
    pub user_id: String,
    pub staff_name: String,
    pub role_type: String,
    pub department: Option<String>,
    pub shifts_count: i64,
    pub open_shifts_count: i64,
    pub total_minutes: i64,
    pub total_hours: f64,
    pub on_shift: bool,
}

// ── Crypto & Validation Helpers ───────────────────────────────────────────────

pub fn normalize_card_uid(raw: &str) -> Result<String, ApiError> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !matches!(c, ' ' | ':' | '-' | '_'))
        .collect::<String>()
        .to_ascii_uppercase();
    if cleaned.len() < 8 || cleaned.len() > 32 || cleaned.len() % 2 != 0 {
        return Err(ApiError::bad_request(
            "Invalid RFID card UID (expected 4 to 16 bytes in hex, e.g. 665A893B)",
        ));
    }
    if !cleaned.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(ApiError::bad_request("RFID card UID must contain only hexadecimal characters"));
    }
    Ok(cleaned)
}

pub fn normalize_chip_type(raw: Option<&str>) -> String {
    match raw
        .unwrap_or("MIFARE_CLASSIC_1K")
        .trim()
        .to_ascii_uppercase()
        .as_str()
    {
        "MIFARE_CLASSIC_1K" | "M1" | "MIFARE1K" => "MIFARE_CLASSIC_1K".to_string(),
        "NTAG213" => "NTAG213".to_string(),
        "NTAG215" => "NTAG215".to_string(),
        "NTAG216" => "NTAG216".to_string(),
        "RFID_UID" | "UID" => "RFID_UID".to_string(),
        other if !other.is_empty() => other.to_string(),
        _ => "MIFARE_CLASSIC_1K".to_string(),
    }
}

pub fn normalize_block4_token(raw: &str) -> Result<String, ApiError> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !matches!(c, ' ' | ':' | '-'))
        .collect::<String>()
        .to_ascii_uppercase();
    if cleaned.len() != 32 || !cleaned.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(ApiError::bad_request(
            "Block 4 token must be exactly 16 bytes (32 hexadecimal characters)",
        ));
    }
    Ok(cleaned)
}

pub fn hash_staff_rfid_token(card_uid_upper: &str, token_hex_upper: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"smeazy-staff-rfid-v1|");
    hasher.update(card_uid_upper.as_bytes());
    hasher.update(b"|");
    hasher.update(token_hex_upper.as_bytes());
    hex::encode(hasher.finalize())
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn generate_block4_token_hex() -> String {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode_upper(bytes)
}

fn now_utc_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn parse_utc(ts: &str) -> Option<DateTime<Utc>> {
    if let Ok(dt) = DateTime::parse_from_rfc3339(ts) {
        return Some(dt.with_timezone(&Utc));
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(ts, "%Y-%m-%d %H:%M:%S") {
        return Some(DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc));
    }
    None
}

/// Resolve a staff member (including the business owner if not in `staff_records`) for `business_id`.
#[derive(Debug, Clone)]
struct ResolvedStaff {
    user_id: String,
    display_name: String,
    username: String,
    role_type: String,
    department: Option<String>,
    is_active: bool,
}

async fn resolve_staff_member(
    db: &SqlitePool,
    business_id: &str,
    user_id: &str,
) -> Result<ResolvedStaff, ApiError> {
    let staff: Option<(String, String, Option<String>, String, Option<String>, i64)> =
        sqlx::query_as(
            "SELECT u.id, u.username, sr.full_name, sr.role_type, sr.department, sr.is_active
             FROM staff_records sr
             JOIN users u ON u.id = sr.user_id
             WHERE sr.business_id = ? AND sr.user_id = ?
             LIMIT 1",
        )
        .bind(business_id)
        .bind(user_id)
        .fetch_optional(db)
        .await
        .map_err(ApiError::from)?;

    if let Some((uid, username, full_name, role_type, department, is_active)) = staff {
        let display_name = full_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&username)
            .to_string();
        return Ok(ResolvedStaff {
            user_id: uid,
            display_name,
            username,
            role_type,
            department,
            is_active: is_active != 0,
        });
    }

    // Fallback: check if user is the primary business owner (entrepreneur)
    let owner: Option<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT u.id, u.username, u.display_name
         FROM businesses b
         JOIN users u ON u.id = b.primary_user_id
         WHERE b.id = ? AND u.id = ?
         LIMIT 1",
    )
    .bind(business_id)
    .bind(user_id)
    .fetch_optional(db)
    .await
    .map_err(ApiError::from)?;

    if let Some((uid, username, display_name)) = owner {
        return Ok(ResolvedStaff {
            user_id: uid,
            display_name: display_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&username)
                .to_string(),
            username,
            role_type: "entrepreneur".to_string(),
            department: Some("Management".to_string()),
            is_active: true,
        });
    }

    Err(ApiError::not_found("Staff member not found for this business"))
}

// ── Core Service Methods ──────────────────────────────────────────────────────

pub async fn prepare_staff_rfid_svc(
    db: &SqlitePool,
    business_id: &str,
    staff_user_id: &str,
    req: PrepareStaffRfidReq,
) -> Result<PrepareStaffRfidResp, ApiError> {
    let staff = resolve_staff_member(db, business_id, staff_user_id).await?;
    if !staff.is_active {
        return Err(ApiError::bad_request(
            "Cannot provision an RFID badge for an inactive staff member",
        ));
    }

    let card_uid = normalize_card_uid(&req.card_uid)?;
    let chip_type = normalize_chip_type(req.chip_type.as_deref());

    // Reject if UID is currently active on a DIFFERENT staff member
    let existing: Option<(String, String)> = sqlx::query_as(
        "SELECT t.user_id, COALESCE(NULLIF(sr.full_name, ''), u.username)
         FROM staff_rfid_tags t
         JOIN users u ON u.id = t.user_id
         LEFT JOIN staff_records sr ON sr.user_id = t.user_id AND sr.business_id = t.business_id
         WHERE t.business_id = ? AND t.card_uid = ? AND t.status = 'ACTIVE'
         LIMIT 1",
    )
    .bind(business_id)
    .bind(&card_uid)
    .fetch_optional(db)
    .await
    .map_err(ApiError::from)?;

    if let Some((holder_uid, holder_name)) = existing {
        if holder_uid != staff_user_id {
            return Err(ApiError::conflict(format!(
                "RFID tag {} is already assigned to {}. Revoke it first before reassigning.",
                card_uid, holder_name
            )));
        }
    }

    let token_hex = generate_block4_token_hex();
    Ok(PrepareStaffRfidResp {
        staff_user_id: staff.user_id,
        staff_name: staff.display_name,
        card_uid,
        chip_type,
        token_hex,
    })
}

pub async fn bind_staff_rfid_svc(
    db: &SqlitePool,
    business_id: &str,
    actor_user_id: &str,
    staff_user_id: &str,
    req: BindStaffRfidReq,
) -> Result<StaffRfidTagPublic, ApiError> {
    let staff = resolve_staff_member(db, business_id, staff_user_id).await?;
    if !staff.is_active {
        return Err(ApiError::bad_request(
            "Cannot bind an RFID badge to an inactive staff member",
        ));
    }

    let card_uid = normalize_card_uid(&req.card_uid)?;
    let chip_type = normalize_chip_type(req.chip_type.as_deref());
    let token_hash = match req.token_hex.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let clean = normalize_block4_token(raw)?;
            Some(hash_staff_rfid_token(&card_uid, &clean))
        }
        None if chip_type == "MIFARE_CLASSIC_1K" => {
            return Err(ApiError::bad_request(
                "MIFARE Classic 1K badges require a verified 16-byte Block 4 token",
            ));
        }
        None => None,
    };

    let label = req
        .label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| Some(format!("{} Badge", staff.display_name)));

    let now_iso = now_utc_iso();
    let tag_id = Uuid::new_v4().to_string();

    let mut tx = db.begin().await.map_err(ApiError::from)?;

    // Re-check inside transaction so concurrent binds cannot race
    let holder: Option<(String, String)> = sqlx::query_as(
        "SELECT t.user_id, COALESCE(NULLIF(sr.full_name, ''), u.username)
         FROM staff_rfid_tags t
         JOIN users u ON u.id = t.user_id
         LEFT JOIN staff_records sr ON sr.user_id = t.user_id AND sr.business_id = t.business_id
         WHERE t.business_id = ? AND t.card_uid = ? AND t.status = 'ACTIVE'
         LIMIT 1",
    )
    .bind(business_id)
    .bind(&card_uid)
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::from)?;

    if let Some((holder_uid, holder_name)) = holder {
        if holder_uid != staff_user_id {
            return Err(ApiError::conflict(format!(
                "RFID tag {} is already active on {}. Revoke it first.",
                card_uid, holder_name
            )));
        }
    }

    // Revoke any previous active tag for this staff member (or re-issued same UID)
    sqlx::query(
        "UPDATE staff_rfid_tags
         SET status = 'REVOKED', revoked_at = ?, revoked_by = ?, updated_at = datetime('now')
         WHERE business_id = ? AND (user_id = ? OR card_uid = ?) AND status = 'ACTIVE'",
    )
    .bind(&now_iso)
    .bind(actor_user_id)
    .bind(business_id)
    .bind(staff_user_id)
    .bind(&card_uid)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::from)?;

    sqlx::query(
        "INSERT INTO staff_rfid_tags
         (id, business_id, user_id, card_uid, chip_type, token_hash, label, status, provisioned_by, provisioned_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, datetime('now'))",
    )
    .bind(&tag_id)
    .bind(business_id)
    .bind(staff_user_id)
    .bind(&card_uid)
    .bind(&chip_type)
    .bind(&token_hash)
    .bind(&label)
    .bind(actor_user_id)
    .bind(&now_iso)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::from)?;

    let _ = smeazy_common::audit::audit_tx(
        &mut tx,
        smeazy_common::audit::AuditEntry::new(
            business_id,
            "staff.rfid_provision",
            "staff_rfid_tag",
            format!(
                "Provisioned {} RFID badge {} for {}",
                chip_type, card_uid, staff.display_name
            ),
        )
        .actor(actor_user_id)
        .entity(&tag_id, staff.display_name.clone())
        .meta(&json!({
            "staff_user_id": staff.user_id,
            "card_uid": card_uid,
            "chip_type": chip_type,
            "has_block4_token": token_hash.is_some(),
        })),
    )
    .await;

    tx.commit().await.map_err(ApiError::from)?;

    let on_shift: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM staff_shifts WHERE business_id=? AND user_id=? AND status='open')",
    )
    .bind(business_id)
    .bind(staff_user_id)
    .fetch_one(db)
    .await
    .unwrap_or(false);

    Ok(StaffRfidTagPublic {
        id: tag_id,
        user_id: staff.user_id,
        staff_name: staff.display_name,
        username: staff.username,
        role_type: staff.role_type,
        department: staff.department,
        card_uid,
        chip_type,
        has_block4_token: token_hash.is_some(),
        label,
        status: "ACTIVE".to_string(),
        provisioned_at: now_iso,
        revoked_at: None,
        last_tapped_at: None,
        on_shift,
    })
}

pub async fn list_staff_rfid_tags_svc(
    db: &SqlitePool,
    business_id: &str,
) -> Result<Vec<StaffRfidTagPublic>, ApiError> {
    let tags = sqlx::query_as::<_, StaffRfidTagRow>(
        "SELECT * FROM staff_rfid_tags
         WHERE business_id = ?
         ORDER BY CASE WHEN status = 'ACTIVE' THEN 0 ELSE 1 END, provisioned_at DESC",
    )
    .bind(business_id)
    .fetch_all(db)
    .await
    .map_err(ApiError::from)?;

    let open_users: Vec<String> = sqlx::query_scalar(
        "SELECT user_id FROM staff_shifts WHERE business_id = ? AND status = 'open'",
    )
    .bind(business_id)
    .fetch_all(db)
    .await
    .unwrap_or_default();
    let open_set: std::collections::HashSet<String> = open_users.into_iter().collect();

    let mut out = Vec::with_capacity(tags.len());
    for t in tags {
        let staff = resolve_staff_member(db, business_id, &t.user_id).await.ok();
        let on_shift = open_set.contains(&t.user_id);
        out.push(StaffRfidTagPublic {
            id: t.id,
            user_id: t.user_id,
            staff_name: staff
                .as_ref()
                .map(|s| s.display_name.clone())
                .unwrap_or_else(|| "Unknown Staff".to_string()),
            username: staff
                .as_ref()
                .map(|s| s.username.clone())
                .unwrap_or_default(),
            role_type: staff
                .as_ref()
                .map(|s| s.role_type.clone())
                .unwrap_or_else(|| "operational_staff".to_string()),
            department: staff.and_then(|s| s.department),
            card_uid: t.card_uid,
            chip_type: t.chip_type,
            has_block4_token: t.token_hash.is_some(),
            label: t.label,
            status: t.status,
            provisioned_at: t.provisioned_at,
            revoked_at: t.revoked_at,
            last_tapped_at: t.last_tapped_at,
            on_shift,
        });
    }
    Ok(out)
}

pub async fn revoke_staff_rfid_tag_svc(
    db: &SqlitePool,
    business_id: &str,
    actor_user_id: &str,
    tag_id: &str,
) -> Result<(), ApiError> {
    let tag = sqlx::query_as::<_, StaffRfidTagRow>(
        "SELECT * FROM staff_rfid_tags WHERE id = ? AND business_id = ? LIMIT 1",
    )
    .bind(tag_id)
    .bind(business_id)
    .fetch_optional(db)
    .await
    .map_err(ApiError::from)?
    .ok_or_else(|| ApiError::not_found("RFID tag not found"))?;

    if tag.status == "REVOKED" {
        return Ok(());
    }

    let now_iso = now_utc_iso();
    let mut tx = db.begin().await.map_err(ApiError::from)?;
    sqlx::query(
        "UPDATE staff_rfid_tags
         SET status = 'REVOKED', revoked_at = ?, revoked_by = ?, updated_at = datetime('now')
         WHERE id = ? AND business_id = ?",
    )
    .bind(&now_iso)
    .bind(actor_user_id)
    .bind(tag_id)
    .bind(business_id)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::from)?;

    let _ = smeazy_common::audit::audit_tx(
        &mut tx,
        smeazy_common::audit::AuditEntry::new(
            business_id,
            "staff.rfid_revoke",
            "staff_rfid_tag",
            format!("Revoked staff RFID badge {}", tag.card_uid),
        )
        .actor(actor_user_id)
        .entity(tag_id, tag.card_uid.clone())
        .meta(&json!({ "staff_user_id": tag.user_id, "card_uid": tag.card_uid })),
    )
    .await;

    tx.commit().await.map_err(ApiError::from)?;
    Ok(())
}

/// Core RFID Tap handler (smart toggle: clocks IN if off-shift, clocks OUT if on-shift).
pub async fn tap_rfid_shift_svc(
    db: &SqlitePool,
    business_id: &str,
    actor_user_id: Option<&str>,
    card_uid_raw: &str,
    block4_token_raw: Option<&str>,
    notes: Option<&str>,
) -> Result<RfidShiftTapResp, ApiError> {
    let card_uid = normalize_card_uid(card_uid_raw)?;

    // Look up matching tag for this business (prefer ACTIVE row over historical REVOKED rows)
    let tag = sqlx::query_as::<_, StaffRfidTagRow>(
        "SELECT * FROM staff_rfid_tags
         WHERE business_id = ? AND card_uid = ?
         ORDER BY CASE WHEN status = 'ACTIVE' THEN 0 ELSE 1 END, provisioned_at DESC
         LIMIT 1",
    )
    .bind(business_id)
    .bind(&card_uid)
    .fetch_optional(db)
    .await
    .map_err(ApiError::from)?
    .ok_or_else(|| {
        ApiError::not_found(format!(
            "RFID badge {} is not registered to any staff member. Provision it in Staff -> RFID Badges first.",
            card_uid
        ))
    })?;

    if tag.status != "ACTIVE" {
        return Err(ApiError::forbidden(
            "This RFID badge has been revoked. Please ask a manager to issue a new badge.",
        ));
    }

    // Cryptographic Block 4 token verification (constant-time) when bound with a token hash
    if let Some(ref expected_hash) = tag.token_hash {
        let supplied = block4_token_raw
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ApiError::unauthorized(
                    "Badge security token missing. Hold the MIFARE Classic 1K badge steady on the RFID reader.",
                )
            })?;
        let clean_token = normalize_block4_token(supplied)
            .map_err(|_| ApiError::unauthorized("Invalid badge security token format"))?;
        let actual_hash = hash_staff_rfid_token(&card_uid, &clean_token);
        if !constant_time_eq(expected_hash, &actual_hash) {
            return Err(ApiError::unauthorized(
                "Badge security token mismatch. Tap a validly provisioned staff RFID badge.",
            ));
        }
    }

    let staff = resolve_staff_member(db, business_id, &tag.user_id).await?;
    if !staff.is_active {
        return Err(ApiError::forbidden(format!(
            "{} is marked inactive and cannot clock in or out.",
            staff.display_name
        )));
    }

    let now_dt = Utc::now();
    let now_iso = now_dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let audit_actor = actor_user_id.unwrap_or(&staff.user_id).to_string();
    let clean_notes = notes
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let mut tx = db.begin().await.map_err(ApiError::from)?;

    let open_shift = sqlx::query_as::<_, StaffShiftRow>(
        "SELECT * FROM staff_shifts WHERE business_id = ? AND user_id = ? AND status = 'open' LIMIT 1",
    )
    .bind(business_id)
    .bind(&staff.user_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::from)?;

    if let Some(open) = open_shift {
        // Anti-double-tap protection (15 seconds)
        if let Some(cin_dt) = parse_utc(&open.clock_in_at) {
            let elapsed_secs = (now_dt - cin_dt).num_seconds();
            if elapsed_secs < DOUBLE_TAP_COOLDOWN_SECS {
                let wait = (DOUBLE_TAP_COOLDOWN_SECS - elapsed_secs).max(1);
                return Err(ApiError::conflict(format!(
                    "{} just clocked in. Wait {}s before tapping again to clock out.",
                    staff.display_name, wait
                )));
            }
            let duration_mins = ((now_dt - cin_dt).num_minutes()).max(0);
            let final_notes = clean_notes.clone().or(open.notes.clone());

            sqlx::query(
                "UPDATE staff_shifts
                 SET status = 'closed', clock_out_at = ?, duration_minutes = ?,
                     clock_out_method = 'rfid', closed_by = ?, notes = ?, updated_at = datetime('now')
                 WHERE id = ? AND business_id = ?",
            )
            .bind(&now_iso)
            .bind(duration_mins)
            .bind(&audit_actor)
            .bind(&final_notes)
            .bind(&open.id)
            .bind(business_id)
            .execute(&mut *tx)
            .await
            .map_err(ApiError::from)?;

            sqlx::query(
                "UPDATE staff_rfid_tags SET last_tapped_at = ?, updated_at = datetime('now') WHERE id = ?",
            )
            .bind(&now_iso)
            .bind(&tag.id)
            .execute(&mut *tx)
            .await
            .map_err(ApiError::from)?;

            let hrs = duration_mins / 60;
            let rem_mins = duration_mins % 60;
            let _ = smeazy_common::audit::audit_tx(
                &mut tx,
                smeazy_common::audit::AuditEntry::new(
                    business_id,
                    "shift.clock_out",
                    "staff_shift",
                    format!(
                        "{} clocked OUT via RFID badge {} ({}h {}m)",
                        staff.display_name, card_uid, hrs, rem_mins
                    ),
                )
                .actor(&audit_actor)
                .entity(&open.id, staff.display_name.clone())
                .meta(&json!({
                    "staff_user_id": staff.user_id,
                    "rfid_uid": card_uid,
                    "duration_minutes": duration_mins,
                    "method": "rfid",
                })),
            )
            .await;

            tx.commit().await.map_err(ApiError::from)?;

            let updated = sqlx::query_as::<_, StaffShiftRow>(
                "SELECT * FROM staff_shifts WHERE id = ? LIMIT 1",
            )
            .bind(&open.id)
            .fetch_one(db)
            .await
            .map_err(ApiError::from)?;

            return Ok(RfidShiftTapResp {
                action: "clock_out".to_string(),
                message: format!(
                    "Goodbye, {}! Clocked out ({}h {}m worked).",
                    staff.display_name, hrs, rem_mins
                ),
                staff_user_id: staff.user_id,
                staff_name: staff.display_name,
                role_type: staff.role_type,
                department: staff.department,
                shift: updated,
            });
        }
    }

    // No open shift -> enforce anti-double-tap against most recent clock-out too
    let recent_closed: Option<String> = sqlx::query_scalar(
        "SELECT clock_out_at FROM staff_shifts
         WHERE business_id = ? AND user_id = ? AND status = 'closed' AND clock_out_at IS NOT NULL
         ORDER BY clock_out_at DESC LIMIT 1",
    )
    .bind(business_id)
    .bind(&staff.user_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::from)?
    .flatten();

    if let Some(ref cout_str) = recent_closed {
        if let Some(cout_dt) = parse_utc(cout_str) {
            let elapsed_secs = (now_dt - cout_dt).num_seconds();
            if elapsed_secs < DOUBLE_TAP_COOLDOWN_SECS {
                let wait = (DOUBLE_TAP_COOLDOWN_SECS - elapsed_secs).max(1);
                return Err(ApiError::conflict(format!(
                    "{} just clocked out. Wait {}s before clocking back in.",
                    staff.display_name, wait
                )));
            }
        }
    }

    // Open a new shift
    let shift_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO staff_shifts
         (id, business_id, user_id, staff_name, role_type, department, rfid_tag_id, rfid_uid,
          clock_in_at, clock_in_method, status, notes, created_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'rfid', 'open', ?, ?, datetime('now'))",
    )
    .bind(&shift_id)
    .bind(business_id)
    .bind(&staff.user_id)
    .bind(&staff.display_name)
    .bind(&staff.role_type)
    .bind(&staff.department)
    .bind(&tag.id)
    .bind(&card_uid)
    .bind(&now_iso)
    .bind(&clean_notes)
    .bind(&audit_actor)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::from)?;

    sqlx::query(
        "UPDATE staff_rfid_tags SET last_tapped_at = ?, updated_at = datetime('now') WHERE id = ?",
    )
    .bind(&now_iso)
    .bind(&tag.id)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::from)?;

    let _ = smeazy_common::audit::audit_tx(
        &mut tx,
        smeazy_common::audit::AuditEntry::new(
            business_id,
            "shift.clock_in",
            "staff_shift",
            format!(
                "{} clocked IN via RFID badge {}",
                staff.display_name, card_uid
            ),
        )
        .actor(&audit_actor)
        .entity(&shift_id, staff.display_name.clone())
        .meta(&json!({
            "staff_user_id": staff.user_id,
            "rfid_uid": card_uid,
            "method": "rfid",
        })),
    )
    .await;

    tx.commit().await.map_err(ApiError::from)?;

    let created = sqlx::query_as::<_, StaffShiftRow>(
        "SELECT * FROM staff_shifts WHERE id = ? LIMIT 1",
    )
    .bind(&shift_id)
    .fetch_one(db)
    .await
    .map_err(ApiError::from)?;

    Ok(RfidShiftTapResp {
        action: "clock_in".to_string(),
        message: format!("Welcome, {}! Shift started.", staff.display_name),
        staff_user_id: staff.user_id,
        staff_name: staff.display_name,
        role_type: staff.role_type,
        department: staff.department,
        shift: created,
    })
}

pub async fn manual_clock_in_svc(
    db: &SqlitePool,
    business_id: &str,
    actor_user_id: &str,
    req: ManualClockInReq,
) -> Result<StaffShiftRow, ApiError> {
    let staff = resolve_staff_member(db, business_id, &req.user_id).await?;
    if !staff.is_active {
        return Err(ApiError::bad_request("Staff member is inactive"));
    }

    let already_open: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM staff_shifts WHERE business_id=? AND user_id=? AND status='open')",
    )
    .bind(business_id)
    .bind(&staff.user_id)
    .fetch_one(db)
    .await
    .map_err(ApiError::from)?;

    if already_open {
        return Err(ApiError::conflict(format!(
            "{} is already clocked in on an active shift",
            staff.display_name
        )));
    }

    let shift_id = Uuid::new_v4().to_string();
    let now_iso = now_utc_iso();
    let notes = req
        .notes
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let mut tx = db.begin().await.map_err(ApiError::from)?;
    sqlx::query(
        "INSERT INTO staff_shifts
         (id, business_id, user_id, staff_name, role_type, department, rfid_tag_id, rfid_uid,
          clock_in_at, clock_in_method, status, notes, created_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, 'manual_manager', 'open', ?, ?, datetime('now'))",
    )
    .bind(&shift_id)
    .bind(business_id)
    .bind(&staff.user_id)
    .bind(&staff.display_name)
    .bind(&staff.role_type)
    .bind(&staff.department)
    .bind(&now_iso)
    .bind(&notes)
    .bind(actor_user_id)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::from)?;

    let _ = smeazy_common::audit::audit_tx(
        &mut tx,
        smeazy_common::audit::AuditEntry::new(
            business_id,
            "shift.manual_clock_in",
            "staff_shift",
            format!("Manager manually clocked IN {}", staff.display_name),
        )
        .actor(actor_user_id)
        .entity(&shift_id, staff.display_name.clone())
        .meta(&json!({ "staff_user_id": staff.user_id, "notes": notes })),
    )
    .await;

    tx.commit().await.map_err(ApiError::from)?;

    sqlx::query_as::<_, StaffShiftRow>("SELECT * FROM staff_shifts WHERE id = ? LIMIT 1")
        .bind(&shift_id)
        .fetch_one(db)
        .await
        .map_err(ApiError::from)
}

pub async fn manual_clock_out_svc(
    db: &SqlitePool,
    business_id: &str,
    actor_user_id: &str,
    shift_id: &str,
    req: ManualClockOutReq,
) -> Result<StaffShiftRow, ApiError> {
    let shift = sqlx::query_as::<_, StaffShiftRow>(
        "SELECT * FROM staff_shifts WHERE id = ? AND business_id = ? LIMIT 1",
    )
    .bind(shift_id)
    .bind(business_id)
    .fetch_optional(db)
    .await
    .map_err(ApiError::from)?
    .ok_or_else(|| ApiError::not_found("Shift record not found"))?;

    if shift.status != "open" {
        return Err(ApiError::bad_request("Shift is already closed"));
    }

    let now_dt = Utc::now();
    let now_iso = now_dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let duration_mins = parse_utc(&shift.clock_in_at)
        .map(|cin| (now_dt - cin).num_minutes().max(0))
        .unwrap_or(0);
    let notes = req
        .notes
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or(shift.notes.clone());

    let mut tx = db.begin().await.map_err(ApiError::from)?;
    sqlx::query(
        "UPDATE staff_shifts
         SET status = 'closed', clock_out_at = ?, duration_minutes = ?,
             clock_out_method = 'manual_manager', closed_by = ?, notes = ?, updated_at = datetime('now')
         WHERE id = ? AND business_id = ?",
    )
    .bind(&now_iso)
    .bind(duration_mins)
    .bind(actor_user_id)
    .bind(&notes)
    .bind(shift_id)
    .bind(business_id)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::from)?;

    let _ = smeazy_common::audit::audit_tx(
        &mut tx,
        smeazy_common::audit::AuditEntry::new(
            business_id,
            "shift.manual_clock_out",
            "staff_shift",
            format!(
                "Manager manually clocked OUT {} ({}h {}m)",
                shift.staff_name,
                duration_mins / 60,
                duration_mins % 60
            ),
        )
        .actor(actor_user_id)
        .entity(shift_id, shift.staff_name.clone())
        .meta(&json!({
            "staff_user_id": shift.user_id,
            "duration_minutes": duration_mins,
            "notes": notes,
        })),
    )
    .await;

    tx.commit().await.map_err(ApiError::from)?;

    sqlx::query_as::<_, StaffShiftRow>("SELECT * FROM staff_shifts WHERE id = ? LIMIT 1")
        .bind(shift_id)
        .fetch_one(db)
        .await
        .map_err(ApiError::from)
}

pub async fn list_shifts_svc(
    db: &SqlitePool,
    business_id: &str,
    q: &ListShiftsQuery,
) -> Result<(Vec<StaffShiftRow>, Vec<StaffShiftRow>, Vec<StaffShiftSummaryRow>, i64), ApiError> {
    let lim = q.limit.unwrap_or(500).clamp(1, 5000);
    let status_filter = q.status.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let user_filter = q.user_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let start_filter = q.start_date.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let end_filter = q.end_date.as_deref().map(str::trim).filter(|s| !s.is_empty());

    let shifts = sqlx::query_as::<_, StaffShiftRow>(
        "SELECT * FROM staff_shifts
         WHERE business_id = ?
           AND (? IS NULL OR status = ?)
           AND (? IS NULL OR user_id = ?)
           AND (? IS NULL OR SUBSTR(clock_in_at, 1, 10) >= ?)
           AND (? IS NULL OR SUBSTR(clock_in_at, 1, 10) <= ?)
         ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, clock_in_at DESC
         LIMIT ?",
    )
    .bind(business_id)
    .bind(status_filter)
    .bind(status_filter)
    .bind(user_filter)
    .bind(user_filter)
    .bind(start_filter)
    .bind(start_filter)
    .bind(end_filter)
    .bind(end_filter)
    .bind(lim)
    .fetch_all(db)
    .await
    .map_err(ApiError::from)?;

    let active_shifts = sqlx::query_as::<_, StaffShiftRow>(
        "SELECT * FROM staff_shifts WHERE business_id = ? AND status = 'open' ORDER BY clock_in_at ASC",
    )
    .bind(business_id)
    .fetch_all(db)
    .await
    .map_err(ApiError::from)?;

    let now_dt = Utc::now();
    let mut total_minutes = 0i64;
    let mut per_staff: HashMap<String, StaffShiftSummaryRow> = HashMap::new();

    for s in &shifts {
        let mins = if s.status == "open" {
            parse_utc(&s.clock_in_at)
                .map(|cin| (now_dt - cin).num_minutes().max(0))
                .unwrap_or(0)
        } else {
            s.duration_minutes.unwrap_or(0).max(0)
        };
        total_minutes += mins;
        let entry = per_staff
            .entry(s.user_id.clone())
            .or_insert_with(|| StaffShiftSummaryRow {
                user_id: s.user_id.clone(),
                staff_name: s.staff_name.clone(),
                role_type: s.role_type.clone(),
                department: s.department.clone(),
                shifts_count: 0,
                open_shifts_count: 0,
                total_minutes: 0,
                total_hours: 0.0,
                on_shift: false,
            });
        entry.shifts_count += 1;
        entry.total_minutes += mins;
        if s.status == "open" {
            entry.open_shifts_count += 1;
            entry.on_shift = true;
        }
    }

    let mut summary: Vec<StaffShiftSummaryRow> = per_staff
        .into_values()
        .map(|mut r| {
            r.total_hours = ((r.total_minutes as f64) / 60.0 * 100.0).round() / 100.0;
            r
        })
        .collect();
    summary.sort_by(|a, b| b.total_minutes.cmp(&a.total_minutes));

    Ok((shifts, active_shifts, summary, total_minutes))
}

pub async fn export_shifts_csv_svc(
    db: &SqlitePool,
    business_id: &str,
    q: &ListShiftsQuery,
) -> Result<(String, usize), ApiError> {
    let (shifts, _, _, _) = list_shifts_svc(db, business_id, q).await?;
    let count = shifts.len();
    let mut wtr = csv::Writer::from_writer(Vec::new());
    wtr.write_record(&[
        "shift_id",
        "staff_name",
        "role",
        "department",
        "status",
        "clock_in_utc",
        "clock_out_utc",
        "duration_minutes",
        "duration_hours",
        "clock_in_method",
        "clock_out_method",
        "rfid_uid",
        "notes",
    ])
    .map_err(|e| ApiError::internal(format!("CSV header error: {e}")))?;

    for s in &shifts {
        let mins = s.duration_minutes.unwrap_or(0);
        let hrs = format!("{:.2}", (mins as f64) / 60.0);
        wtr.write_record(&[
            s.id.as_str(),
            s.staff_name.as_str(),
            s.role_type.as_str(),
            s.department.as_deref().unwrap_or(""),
            s.status.as_str(),
            s.clock_in_at.as_str(),
            s.clock_out_at.as_deref().unwrap_or(""),
            &mins.to_string(),
            &hrs,
            s.clock_in_method.as_str(),
            s.clock_out_method.as_deref().unwrap_or(""),
            s.rfid_uid.as_deref().unwrap_or(""),
            s.notes.as_deref().unwrap_or(""),
        ])
        .map_err(|e| ApiError::internal(format!("CSV row error: {e}")))?;
    }
    let bytes = wtr
        .into_inner()
        .map_err(|e| ApiError::internal(format!("CSV flush error: {e}")))?;
    let text = String::from_utf8(bytes)
        .map_err(|e| ApiError::internal(format!("CSV utf8 error: {e}")))?;
    Ok((text, count))
}

// ── Axum HTTP Handlers ────────────────────────────────────────────────────────

pub async fn prepare_staff_rfid(
    State(s): State<IamState>,
    Extension(ctx): Extension<TenantContext>,
    Path(uid): Path<String>,
    Json(req): Json<PrepareStaffRfidReq>,
) -> Result<(StatusCode, Json<ApiResponse<PrepareStaffRfidResp>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden(
            "Only Managers, Cashiers, Admins, or Owners can provision staff RFID badges",
        ));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();
    Ok(ApiResponse::ok(
        prepare_staff_rfid_svc(&s.db, &bid, &uid, req).await?,
    ))
}

pub async fn bind_staff_rfid(
    State(s): State<IamState>,
    Extension(ctx): Extension<TenantContext>,
    Path(uid): Path<String>,
    Json(req): Json<BindStaffRfidReq>,
) -> Result<(StatusCode, Json<ApiResponse<StaffRfidTagPublic>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden(
            "Only Managers, Cashiers, Admins, or Owners can provision staff RFID badges",
        ));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();
    Ok(ApiResponse::created(
        bind_staff_rfid_svc(&s.db, &bid, &ctx.user_id.to_string(), &uid, req).await?,
    ))
}

pub async fn list_staff_rfid_tags(
    State(s): State<IamState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Vec<StaffRfidTagPublic>>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden(
            "Only Managers, Cashiers, Admins, or Owners can view staff RFID badges",
        ));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();
    Ok(ApiResponse::ok(list_staff_rfid_tags_svc(&s.db, &bid).await?))
}

pub async fn revoke_staff_rfid_tag(
    State(s): State<IamState>,
    Extension(ctx): Extension<TenantContext>,
    Path(tag_id): Path<String>,
) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden(
            "Only Managers, Cashiers, Admins, or Owners can revoke staff RFID badges",
        ));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();
    revoke_staff_rfid_tag_svc(&s.db, &bid, &ctx.user_id.to_string(), &tag_id).await?;
    Ok(ApiResponse::ok(json!({ "revoked": true, "id": tag_id })))
}

/// Authenticated RFID tap (`POST /shifts/rfid-tap`) — any logged-in staff terminal can accept badge taps.
pub async fn rfid_shift_tap(
    State(s): State<IamState>,
    Extension(ctx): Extension<TenantContext>,
    Json(req): Json<RfidShiftTapReq>,
) -> Result<(StatusCode, Json<ApiResponse<RfidShiftTapResp>>), ApiError> {
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();
    let actor = ctx.user_id.to_string();
    Ok(ApiResponse::ok(
        tap_rfid_shift_svc(
            &s.db,
            &bid,
            Some(&actor),
            &req.card_uid,
            req.block4_token_hex.as_deref(),
            req.notes.as_deref(),
        )
        .await?,
    ))
}

/// Public Login-screen kiosk RFID tap (`POST /auth/rfid-shift-tap`) — works without signing in first.
pub async fn public_rfid_shift_tap(
    State(s): State<IamState>,
    Json(req): Json<PublicRfidShiftTapReq>,
) -> Result<(StatusCode, Json<ApiResponse<RfidShiftTapResp>>), ApiError> {
    if req.business_id.trim().is_empty() {
        return Err(ApiError::bad_request("business_id is required"));
    }
    Ok(ApiResponse::ok(
        tap_rfid_shift_svc(
            &s.db,
            req.business_id.trim(),
            None,
            &req.card_uid,
            req.block4_token_hex.as_deref(),
            req.notes.as_deref(),
        )
        .await?,
    ))
}

pub async fn list_shifts(
    State(s): State<IamState>,
    Extension(ctx): Extension<TenantContext>,
    Query(q): Query<ListShiftsQuery>,
) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden(
            "Only Managers, Cashiers, Admins, or Owners can view shift history",
        ));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();
    let (shifts, active_shifts, summary_by_staff, total_minutes) =
        list_shifts_svc(&s.db, &bid, &q).await?;
    let total_hours = ((total_minutes as f64) / 60.0 * 100.0).round() / 100.0;
    Ok(ApiResponse::ok(json!({
        "shifts": shifts,
        "active_shifts": active_shifts,
        "active_count": active_shifts.len(),
        "total_minutes": total_minutes,
        "total_hours": total_hours,
        "summary_by_staff": summary_by_staff,
    })))
}

pub async fn list_active_shifts(
    State(s): State<IamState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Vec<StaffShiftRow>>>), ApiError> {
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();
    let active = sqlx::query_as::<_, StaffShiftRow>(
        "SELECT * FROM staff_shifts WHERE business_id = ? AND status = 'open' ORDER BY clock_in_at ASC",
    )
    .bind(&bid)
    .fetch_all(&s.db)
    .await
    .map_err(ApiError::from)?;
    Ok(ApiResponse::ok(active))
}

pub async fn manual_clock_in(
    State(s): State<IamState>,
    Extension(ctx): Extension<TenantContext>,
    Json(req): Json<ManualClockInReq>,
) -> Result<(StatusCode, Json<ApiResponse<StaffShiftRow>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden(
            "Only Managers, Cashiers, Admins, or Owners can manually clock in staff",
        ));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();
    Ok(ApiResponse::created(
        manual_clock_in_svc(&s.db, &bid, &ctx.user_id.to_string(), req).await?,
    ))
}

pub async fn manual_clock_out(
    State(s): State<IamState>,
    Extension(ctx): Extension<TenantContext>,
    Path(shift_id): Path<String>,
    Json(req): Json<ManualClockOutReq>,
) -> Result<(StatusCode, Json<ApiResponse<StaffShiftRow>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden(
            "Only Managers, Cashiers, Admins, or Owners can manually clock out staff",
        ));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();
    Ok(ApiResponse::ok(
        manual_clock_out_svc(&s.db, &bid, &ctx.user_id.to_string(), &shift_id, req).await?,
    ))
}

pub async fn export_shifts_csv(
    State(s): State<IamState>,
    Extension(ctx): Extension<TenantContext>,
    Query(q): Query<ListShiftsQuery>,
) -> Result<Response, ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden(
            "Only Managers, Cashiers, Admins, or Owners can export shift timesheets",
        ));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();
    let (csv_text, count) = export_shifts_csv_svc(&s.db, &bid, &q).await?;
    let today = Utc::now().format("%Y-%m-%d").to_string();
    let filename = format!("smeazy-staff-shifts-{}.csv", today);

    smeazy_common::audit::audit(
        &s.db,
        smeazy_common::audit::AuditEntry::new(
            &bid,
            "shift.export_csv",
            "staff_shift",
            format!("Exported {} staff shift record(s) to CSV", count),
        )
        .actor(ctx.user_id.to_string()),
    )
    .await;

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/csv; charset=utf-8")
        .header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{}\"", filename),
        )
        .body(axum::body::Body::from(csv_text))
        .map_err(|e| ApiError::internal(format!("Failed to build CSV response: {e}")))
}

// ── Unit Tests ────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{CreateStaffRequest, RegisterRequest};
    use crate::service::IamService;
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

    async fn setup_test_iam() -> (IamService, String, String, String, String) {
        let opts = SqliteConnectOptions::new()
            .filename(":memory:")
            .pragma("foreign_keys", "ON");
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .expect("sqlite memory pool");
        sqlx::migrate!("../../migrations")
            .run(&pool)
            .await
            .expect("migrations");

        let iam = IamService::new(pool, "test-jwt-secret-32-chars-minimum-12345".into());
        let reg = iam
            .register(RegisterRequest {
                username: "owner".into(),
                email: "owner@venue.co.ke".into(),
                password: "Password123!".into(),
                business_name: "Cats on the Rocks".into(),
                registration_no: None,
                logo_url: None,
                account_type: None,
                industry_package: None,
                activate_solopreneur: None,
                license_key: None,
            })
            .await
            .expect("register");
        let bid = reg.business.unwrap().id;
        let tid = reg.tenant.id;
        let owner_id = reg.user.id;

        let waiter = iam
            .create_staff(
                &bid,
                &tid,
                CreateStaffRequest {
                    username: "grace".into(),
                    email: "grace@venue.co.ke".into(),
                    password: "Password123!".into(),
                    full_name: Some("Grace Wanjiku".into()),
                    phone: Some("254712345678".into()),
                    roles: vec!["operational_staff".into()],
                    department: Some("Bar".into()),
                    employment_type: None,
                    pos_pin: Some("1234".into()),
                },
            )
            .await
            .expect("create waiter");

        let chef = iam
            .create_staff(
                &bid,
                &tid,
                CreateStaffRequest {
                    username: "peter".into(),
                    email: "peter@venue.co.ke".into(),
                    password: "Password123!".into(),
                    full_name: Some("Peter Kamau".into()),
                    phone: None,
                    roles: vec!["cashier".into()],
                    department: Some("Kitchen".into()),
                    employment_type: None,
                    pos_pin: None,
                },
            )
            .await
            .expect("create chef");

        (iam, bid, owner_id, waiter.user_id, chef.user_id)
    }

    #[tokio::test]
    async fn staff_rfid_provision_duplicate_guard_and_token_verification_work_offline() {
        let (iam, bid, owner_id, waiter_id, chef_id) = setup_test_iam().await;

        // 1. Prepare badge for Grace (MIFARE Classic 1K)
        let prep = prepare_staff_rfid_svc(
            &iam.db,
            &bid,
            &waiter_id,
            PrepareStaffRfidReq {
                card_uid: "66:5a:89:3b".into(),
                chip_type: Some("MIFARE_CLASSIC_1K".into()),
            },
        )
        .await
        .expect("prepare");
        assert_eq!(prep.card_uid, "665A893B");
        assert_eq!(prep.token_hex.len(), 32);

        // 2. Bind badge storing ONLY SHA-256 hash
        let tag = bind_staff_rfid_svc(
            &iam.db,
            &bid,
            &owner_id,
            &waiter_id,
            BindStaffRfidReq {
                card_uid: prep.card_uid.clone(),
                chip_type: Some("MIFARE_CLASSIC_1K".into()),
                token_hex: Some(prep.token_hex.clone()),
                label: Some("Grace Bar Badge".into()),
            },
        )
        .await
        .expect("bind");
        assert_eq!(tag.card_uid, "665A893B");
        assert!(tag.has_block4_token);

        // Confirm plaintext token is NOT stored in SQLite
        let raw_hash: String = sqlx::query_scalar("SELECT token_hash FROM staff_rfid_tags WHERE id=?")
            .bind(&tag.id)
            .fetch_one(&iam.db)
            .await
            .unwrap();
        assert_ne!(raw_hash, prep.token_hex);
        assert_eq!(raw_hash.len(), 64);

        // 3. Duplicate active UID on Peter MUST return 409 Conflict
        let dup_err = prepare_staff_rfid_svc(
            &iam.db,
            &bid,
            &chef_id,
            PrepareStaffRfidReq {
                card_uid: "665A893B".into(),
                chip_type: Some("MIFARE_CLASSIC_1K".into()),
            },
        )
        .await
        .unwrap_err();
        assert_eq!(dup_err.status, StatusCode::CONFLICT);

        // 4. Forged / wrong Block 4 token MUST return 401 Unauthorized
        let forged_err = tap_rfid_shift_svc(
            &iam.db,
            &bid,
            None,
            "665A893B",
            Some("00000000000000000000000000000000"),
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(forged_err.status, StatusCode::UNAUTHORIZED);

        // 5. Valid RFID tap clocks Grace IN
        let cin = tap_rfid_shift_svc(&iam.db, &bid, None, "665A893B", Some(&prep.token_hex), None)
            .await
            .expect("clock in");
        assert_eq!(cin.action, "clock_in");
        assert_eq!(cin.shift.status, "open");
        assert_eq!(cin.staff_name, "Grace Wanjiku");

        // 6. Immediate second tap within 15s triggers anti-double-tap 409 Conflict
        let dbl = tap_rfid_shift_svc(&iam.db, &bid, None, "665A893B", Some(&prep.token_hex), None)
            .await
            .unwrap_err();
        assert_eq!(dbl.status, StatusCode::CONFLICT);

        // 7. Backdate clock_in_at by 90 minutes -> next valid tap clocks Grace OUT with duration = 90
        let ninety_mins_ago = (Utc::now() - chrono::Duration::minutes(90))
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        sqlx::query("UPDATE staff_shifts SET clock_in_at = ? WHERE id = ?")
            .bind(&ninety_mins_ago)
            .bind(&cin.shift.id)
            .execute(&iam.db)
            .await
            .unwrap();

        let cout = tap_rfid_shift_svc(&iam.db, &bid, None, "665A893B", Some(&prep.token_hex), None)
            .await
            .expect("clock out");
        assert_eq!(cout.action, "clock_out");
        assert_eq!(cout.shift.status, "closed");
        assert!(cout.shift.duration_minutes.unwrap_or(0) >= 89);

        // 8. Revoking tag blocks subsequent taps with 403 Forbidden
        revoke_staff_rfid_tag_svc(&iam.db, &bid, &owner_id, &tag.id)
            .await
            .expect("revoke");
        let revoked_err = tap_rfid_shift_svc(&iam.db, &bid, None, "665A893B", Some(&prep.token_hex), None)
            .await
            .unwrap_err();
        assert_eq!(revoked_err.status, StatusCode::FORBIDDEN);

        // 9. Manager manual clock-in & clock-out + CSV export + audit logs
        let m_in = manual_clock_in_svc(
            &iam.db,
            &bid,
            &owner_id,
            ManualClockInReq {
                user_id: chef_id.clone(),
                notes: Some("Forgot badge".into()),
            },
        )
        .await
        .expect("manual in");
        assert_eq!(m_in.clock_in_method, "manual_manager");

        let m_out = manual_clock_out_svc(
            &iam.db,
            &bid,
            &owner_id,
            &m_in.id,
            ManualClockOutReq {
                notes: Some("Closing kitchen".into()),
            },
        )
        .await
        .expect("manual out");
        assert_eq!(m_out.status, "closed");
        assert_eq!(m_out.clock_out_method.as_deref(), Some("manual_manager"));

        let (csv_text, csv_rows) = export_shifts_csv_svc(
            &iam.db,
            &bid,
            &ListShiftsQuery {
                status: None,
                user_id: None,
                start_date: None,
                end_date: None,
                limit: None,
            },
        )
        .await
        .expect("csv");
        assert_eq!(csv_rows, 2);
        assert!(csv_text.contains("Grace Wanjiku"));
        assert!(csv_text.contains("Peter Kamau"));

        // Confirm audit entries written for every state change
        let audit_actions: Vec<String> = sqlx::query_scalar(
            "SELECT action FROM audit_logs WHERE business_id = ? ORDER BY rowid ASC",
        )
        .bind(&bid)
        .fetch_all(&iam.db)
        .await
        .unwrap();
        assert!(audit_actions.contains(&"staff.rfid_provision".to_string()));
        assert!(audit_actions.contains(&"shift.clock_in".to_string()));
        assert!(audit_actions.contains(&"shift.clock_out".to_string()));
        assert!(audit_actions.contains(&"staff.rfid_revoke".to_string()));
        assert!(audit_actions.contains(&"shift.manual_clock_in".to_string()));
        assert!(audit_actions.contains(&"shift.manual_clock_out".to_string()));
    }
}
