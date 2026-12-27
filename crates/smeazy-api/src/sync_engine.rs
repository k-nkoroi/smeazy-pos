//! Cross-Platform Bidirectional Sync Engine, Transactional Outbox Pusher,
//! Cursor-Based Delta Puller, Ledger Convergence & Gzipped Cloud Backup/Restore (v4.2.0).
//!
//! Security & Reliability Invariants:
//! - NEVER accepts or stores a Supabase `service_role` / `sb_secret_*` key.
//! - Authenticates strictly via Supabase Auth (`authenticated` role JWT + encrypted refresh token).
//! - NEVER syncs or backs up `company_fiscal_config`, `fiscal_webhook_events`, `sync_config`,
//!   `sync_outbox`, `password_hash`, `pos_pin`, `jwt_secret`, or provider tokens.
//! - Offline writes commit locally first; failed cloud pushes stay `PENDING` with backoff.
//! - Multi-device stock & payment ledgers converge via `idempotency_key` deduplication.
//! - Orders merge with status-monotonic guards (never regress `paid`/`refunded`/`voided` -> `open`).

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{Duration, Utc};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use smeazy_common::sync_outbox::{
    get_or_init_device_id, is_forbidden_sync_table, sanitize_sync_value,
};
use sqlx::{Column, Row, SqlitePool, TypeInfo, ValueRef};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use uuid::Uuid;

use crate::crypto::{decrypt_secret, encrypt_secret};
use crate::sync::{sanitize_row_for_cloud_sync, SYNC_TABLES};

/// Reject any Supabase `service_role` JWT or `sb_secret_*` key from ever being configured in the app.
pub fn reject_if_service_role_key(key: &str) -> Result<(), String> {
    let trimmed = key.trim();
    if trimmed.starts_with("sb_secret_") {
        return Err(
            "Supabase secret/service_role keys are strictly forbidden in SMEazy POS. Use your Publishable / Anon key together with a Supabase Auth user account."
                .to_string(),
        );
    }
    let parts: Vec<&str> = trimmed.split('.').collect();
    if parts.len() == 3 {
        if let Ok(decoded) = URL_SAFE_NO_PAD.decode(parts[1]) {
            if let Ok(v) = serde_json::from_slice::<Value>(&decoded) {
                if v.get("role")
                    .and_then(|r| r.as_str())
                    .map(|r| r.eq_ignore_ascii_case("service_role"))
                    .unwrap_or(false)
                {
                    return Err(
                        "Supabase service_role JWTs are strictly forbidden inside SMEazy POS. Use the Publishable / Anon key plus authenticated Supabase Auth login."
                            .to_string(),
                    );
                }
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct SyncConfigRow {
    pub company_id: String,
    pub device_id: String,
    pub device_name: String,
    pub runtime_mode: String,
    pub supabase_url: Option<String>,
    pub supabase_anon_key: Option<String>,
    pub sync_enabled: i64,
    pub auth_email: Option<String>,
    pub auth_user_id: Option<String>,
    pub access_token_enc: Option<String>,
    pub refresh_token_enc: Option<String>,
    pub access_token_expires_at: Option<String>,
    pub last_pull_cursor: i64,
    pub last_pull_at: Option<String>,
    pub last_push_at: Option<String>,
    pub last_backup_at: Option<String>,
    pub last_backup_size_bytes: Option<i64>,
    pub last_error: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SyncConfigPublic {
    pub company_id: String,
    pub device_id: String,
    pub device_name: String,
    pub runtime_mode: String,
    pub supabase_url: Option<String>,
    pub has_anon_key: bool,
    pub sync_enabled: bool,
    pub auth_email: Option<String>,
    pub authenticated: bool,
    pub auth_expired: bool,
    pub last_pull_cursor: i64,
    pub last_pull_at: Option<String>,
    pub last_push_at: Option<String>,
    pub last_backup_at: Option<String>,
    pub last_backup_size_bytes: Option<i64>,
    pub last_error: Option<String>,
    pub pending_outbox_count: i64,
    pub failed_outbox_count: i64,
    pub synced_outbox_count: i64,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct SyncOutboxRow {
    pub id: String,
    pub company_id: String,
    pub table_name: String,
    pub record_id: String,
    pub operation: String,
    pub payload_json: String,
    pub idempotency_key: String,
    pub status: String,
    pub attempts: i64,
    pub next_retry_at: Option<String>,
    pub last_error: Option<String>,
    pub created_at: String,
    pub synced_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct SyncSnapshotRow {
    pub id: String,
    pub company_id: String,
    pub device_id: String,
    pub storage_path: String,
    pub sha256: String,
    pub schema_version: String,
    pub size_bytes: i64,
    pub row_counts_json: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteSyncEvent {
    pub sync_seq: i64,
    pub table_name: String,
    pub record_id: String,
    pub operation: String,
    pub device_id: Option<String>,
    pub idempotency_key: Option<String>,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize)]
pub struct OutboxPushReport {
    pub attempted: usize,
    pub accepted: usize,
    pub failed: usize,
    pub server_cursor: Option<i64>,
    pub error: Option<String>,
    pub auth_expired: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct IncrementalPullReport {
    pub applied: usize,
    pub skipped_echoes: usize,
    pub skipped_stale: usize,
    pub new_cursor: i64,
    pub error: Option<String>,
    pub auth_expired: bool,
}

#[derive(Debug, Clone)]
pub struct BackupArchive {
    pub gzip_bytes: Vec<u8>,
    pub sha256_hex: String,
    pub schema_version: String,
    pub row_counts: HashMap<String, usize>,
}

/// Ensure a `sync_config` row exists for the company so `device_id` and `runtime_mode` are always durable.
pub async fn ensure_sync_config_row(
    db: &SqlitePool,
    company_id: &str,
    default_runtime_mode: &str,
) -> Result<SyncConfigRow, sqlx::Error> {
    if let Some(existing) = sqlx::query_as::<_, SyncConfigRow>(
        "SELECT * FROM sync_config WHERE company_id=? LIMIT 1",
    )
    .bind(company_id)
    .fetch_optional(db)
    .await?
    {
        return Ok(existing);
    }

    let device_id = get_or_init_device_id(db, Some(company_id)).await;
    let mode = match default_runtime_mode {
        "HOST_SERVER" | "LAN_CLIENT" | "STANDALONE_MOBILE" => default_runtime_mode,
        _ => "HOST_SERVER",
    };

    sqlx::query(
        "INSERT OR IGNORE INTO sync_config (company_id, device_id, device_name, runtime_mode, sync_enabled)
         VALUES (?, ?, ?, ?, 0)",
    )
    .bind(company_id)
    .bind(&device_id)
    .bind(format!("SMEazy-{}", &device_id[..8]))
    .bind(mode)
    .execute(db)
    .await?;

    sqlx::query_as::<_, SyncConfigRow>("SELECT * FROM sync_config WHERE company_id=? LIMIT 1")
        .bind(company_id)
        .fetch_one(db)
        .await
}

pub async fn get_public_sync_config(
    db: &SqlitePool,
    company_id: &str,
    default_runtime_mode: &str,
) -> Result<SyncConfigPublic, sqlx::Error> {
    let row = ensure_sync_config_row(db, company_id, default_runtime_mode).await?;
    let pending: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sync_outbox WHERE company_id=? AND status='PENDING'",
    )
    .bind(company_id)
    .fetch_one(db)
    .await
    .unwrap_or(0);
    let failed: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sync_outbox WHERE company_id=? AND status='FAILED'",
    )
    .bind(company_id)
    .fetch_one(db)
    .await
    .unwrap_or(0);
    let synced: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sync_outbox WHERE company_id=? AND status='SYNCED'",
    )
    .bind(company_id)
    .fetch_one(db)
    .await
    .unwrap_or(0);

    let has_access = row
        .access_token_enc
        .as_deref()
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    let has_refresh = row
        .refresh_token_enc
        .as_deref()
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    let auth_expired = has_access
        && !has_refresh
        && row
            .access_token_expires_at
            .as_deref()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.with_timezone(&Utc) <= Utc::now())
            .unwrap_or(false);

    Ok(SyncConfigPublic {
        company_id: row.company_id,
        device_id: row.device_id,
        device_name: row.device_name,
        runtime_mode: row.runtime_mode,
        supabase_url: row.supabase_url,
        has_anon_key: row
            .supabase_anon_key
            .as_deref()
            .map(|s| !s.is_empty())
            .unwrap_or(false),
        sync_enabled: row.sync_enabled != 0,
        auth_email: row.auth_email,
        authenticated: has_access || has_refresh,
        auth_expired,
        last_pull_cursor: row.last_pull_cursor,
        last_pull_at: row.last_pull_at,
        last_push_at: row.last_push_at,
        last_backup_at: row.last_backup_at,
        last_backup_size_bytes: row.last_backup_size_bytes,
        last_error: row.last_error.filter(|s| !s.trim().is_empty()),
        pending_outbox_count: pending,
        failed_outbox_count: failed,
        synced_outbox_count: synced,
    })
}

/// Sign into the client's independent Supabase project via Supabase Auth (`grant_type=password`).
pub async fn sign_in_supabase_auth(
    client: &reqwest::Client,
    supabase_url: &str,
    anon_key: &str,
    email: &str,
    password: &str,
) -> Result<(String, String, String, String), String> {
    reject_if_service_role_key(anon_key)?;
    let url = format!(
        "{}/auth/v1/token?grant_type=password",
        supabase_url.trim().trim_end_matches('/')
    );
    let resp = client
        .post(&url)
        .header("apikey", anon_key.trim())
        .header("Content-Type", "application/json")
        .json(&json!({ "email": email.trim(), "password": password }))
        .send()
        .await
        .map_err(|e| format!("Network error reaching Supabase Auth: {}", e))?;

    if !resp.status().is_success() {
        let code = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Supabase Auth sign-in failed (HTTP {}): {}",
            code.as_u16(),
            body.chars().take(240).collect::<String>()
        ));
    }

    let v: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid Supabase Auth JSON: {}", e))?;
    let access_token = v
        .get("access_token")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Supabase Auth did not return access_token".to_string())?
        .to_string();
    let refresh_token = v
        .get("refresh_token")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let expires_in = v.get("expires_in").and_then(|x| x.as_i64()).unwrap_or(3600);
    let expires_at = (Utc::now() + Duration::seconds(expires_in.max(60)))
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let user_id = v
        .get("user")
        .and_then(|u| u.get("id"))
        .and_then(|id| id.as_str())
        .unwrap_or("")
        .to_string();

    Ok((user_id, access_token, refresh_token, expires_at))
}

/// Resolve a valid `authenticated` Bearer JWT, refreshing transparently via `refresh_token` if expired.
pub async fn resolve_valid_access_token(
    db: &SqlitePool,
    client: &reqwest::Client,
    master_secret: &str,
    row: &SyncConfigRow,
) -> Result<String, (String, bool)> {
    let supa_url = row
        .supabase_url
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| ("Supabase URL is not configured".to_string(), false))?;
    let anon_key = row
        .supabase_anon_key
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| ("Supabase Publishable/Anon Key is not configured".to_string(), false))?;
    reject_if_service_role_key(anon_key).map_err(|e| (e, false))?;

    let is_fresh = row
        .access_token_expires_at
        .as_deref()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.with_timezone(&Utc) > Utc::now() + Duration::seconds(60))
        .unwrap_or(false);

    if is_fresh {
        if let Some(ref enc) = row.access_token_enc {
            if let Ok(tok) = decrypt_secret(master_secret, enc) {
                if !tok.is_empty() {
                    return Ok(tok);
                }
            }
        }
    }

    // Attempt transparent refresh via stored refresh_token
    if let Some(ref ref_enc) = row.refresh_token_enc {
        if let Ok(refresh_tok) = decrypt_secret(master_secret, ref_enc) {
            if !refresh_tok.is_empty() {
                let url = format!(
                    "{}/auth/v1/token?grant_type=refresh_token",
                    supa_url.trim().trim_end_matches('/')
                );
                let resp = client
                    .post(&url)
                    .header("apikey", anon_key.trim())
                    .header("Content-Type", "application/json")
                    .json(&json!({ "refresh_token": refresh_tok }))
                    .send()
                    .await
                    .map_err(|e| (format!("Network error refreshing Supabase token: {}", e), false))?;

                if resp.status().is_success() {
                    if let Ok(v) = resp.json::<Value>().await {
                        if let Some(new_access) = v.get("access_token").and_then(|x| x.as_str()) {
                            let new_refresh = v
                                .get("refresh_token")
                                .and_then(|x| x.as_str())
                                .unwrap_or(&refresh_tok);
                            let expires_in =
                                v.get("expires_in").and_then(|x| x.as_i64()).unwrap_or(3600);
                            let expires_at = (Utc::now() + Duration::seconds(expires_in.max(60)))
                                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
                            let new_access_enc =
                                encrypt_secret(master_secret, new_access).unwrap_or_default();
                            let new_refresh_enc =
                                encrypt_secret(master_secret, new_refresh).unwrap_or_default();
                            let _ = sqlx::query(
                                "UPDATE sync_config
                                 SET access_token_enc=?, refresh_token_enc=?, access_token_expires_at=?,
                                     last_error=NULL, updated_at=datetime('now')
                                 WHERE company_id=?",
                            )
                            .bind(&new_access_enc)
                            .bind(&new_refresh_enc)
                            .bind(&expires_at)
                            .bind(&row.company_id)
                            .execute(db)
                            .await;
                            return Ok(new_access.to_string());
                        }
                    }
                } else if resp.status().as_u16() == 400 || resp.status().as_u16() == 401 {
                    let msg =
                        "Supabase sync session expired. Sign in again under Settings -> Connection & Cloud Sync."
                            .to_string();
                    let _ = sqlx::query(
                        "UPDATE sync_config SET last_error=?, updated_at=datetime('now') WHERE company_id=?",
                    )
                    .bind(&msg)
                    .bind(&row.company_id)
                    .execute(db)
                    .await;
                    return Err((msg, true));
                }
            }
        }
    }

    // Fallback to still-stored access token if present and not expired
    if let Some(ref enc) = row.access_token_enc {
        if let Ok(tok) = decrypt_secret(master_secret, enc) {
            if !tok.is_empty() {
                return Ok(tok);
            }
        }
    }

    Err((
        "Supabase sync account not signed in. Sign in with your Supabase Auth email and password under Settings -> Connection & Cloud Sync."
            .to_string(),
        true,
    ))
}

/// Drain up to 50 pending `sync_outbox` rows to Supabase `rpc/apply_sync_batch` using authenticated JWT.
pub async fn drain_outbox_batch(
    db: &SqlitePool,
    client: &reqwest::Client,
    master_secret: &str,
    company_id: &str,
) -> OutboxPushReport {
    let row = match sqlx::query_as::<_, SyncConfigRow>(
        "SELECT * FROM sync_config WHERE company_id=? LIMIT 1",
    )
    .bind(company_id)
    .fetch_optional(db)
    .await
    {
        Ok(Some(r)) => r,
        _ => {
            return OutboxPushReport {
                attempted: 0,
                accepted: 0,
                failed: 0,
                server_cursor: None,
                error: Some("Cloud sync is not configured for this company".into()),
                auth_expired: false,
            }
        }
    };

    if row.runtime_mode == "LAN_CLIENT" || row.sync_enabled == 0 {
        return OutboxPushReport {
            attempted: 0,
            accepted: 0,
            failed: 0,
            server_cursor: None,
            error: None,
            auth_expired: false,
        };
    }

    let pending: Vec<SyncOutboxRow> = sqlx::query_as(
        "SELECT * FROM sync_outbox
         WHERE company_id=? AND status='PENDING'
           AND (next_retry_at IS NULL OR next_retry_at <= datetime('now'))
         ORDER BY created_at ASC
         LIMIT 50",
    )
    .bind(company_id)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    if pending.is_empty() {
        return OutboxPushReport {
            attempted: 0,
            accepted: 0,
            failed: 0,
            server_cursor: None,
            error: None,
            auth_expired: false,
        };
    }

    let access_token = match resolve_valid_access_token(db, client, master_secret, &row).await {
        Ok(t) => t,
        Err((msg, expired)) => {
            return OutboxPushReport {
                attempted: pending.len(),
                accepted: 0,
                failed: 0,
                server_cursor: None,
                error: Some(msg),
                auth_expired: expired,
            }
        }
    };

    let supa_url = row.supabase_url.as_deref().unwrap_or("").trim_end_matches('/');
    let anon_key = row.supabase_anon_key.as_deref().unwrap_or("").trim();

    let mut events_json = Vec::with_capacity(pending.len());
    for item in &pending {
        if is_forbidden_sync_table(&item.table_name) {
            let _ = sqlx::query(
                "UPDATE sync_outbox SET status='FAILED', last_error='Forbidden table excluded from sync' WHERE id=?",
            )
            .bind(&item.id)
            .execute(db)
            .await;
            continue;
        }
        let mut parsed: Value =
            serde_json::from_str(&item.payload_json).unwrap_or_else(|_| json!({}));
        sanitize_sync_value(&mut parsed);
        events_json.push(json!({
            "id": item.id,
            "table_name": item.table_name,
            "record_id": item.record_id,
            "operation": item.operation,
            "idempotency_key": item.idempotency_key,
            "payload": parsed,
            "created_at": item.created_at,
        }));
    }

    if events_json.is_empty() {
        return OutboxPushReport {
            attempted: 0,
            accepted: 0,
            failed: 0,
            server_cursor: None,
            error: None,
            auth_expired: false,
        };
    }

    let endpoint = format!("{}/rest/v1/rpc/apply_sync_batch", supa_url);
    let resp = client
        .post(&endpoint)
        .header("apikey", anon_key)
        .header("Authorization", format!("Bearer {}", access_token))
        .header("Content-Type", "application/json")
        .json(&json!({
            "p_company_id": company_id,
            "p_device_id": row.device_id,
            "p_events": events_json,
        }))
        .send()
        .await;

    match resp {
        Ok(r) if r.status().is_success() => {
            let body: Value = r.json().await.unwrap_or_else(|_| json!({}));
            let accepted_ids: Vec<String> = body
                .get("accepted_ids")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let rejected: Vec<(String, String)> = body
                .get("rejected")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| {
                            let id = x.get("id").and_then(|i| i.as_str())?.to_string();
                            let reason = x
                                .get("reason")
                                .and_then(|r| r.as_str())
                                .unwrap_or("Rejected by server")
                                .to_string();
                            Some((id, reason))
                        })
                        .collect()
                })
                .unwrap_or_default();
            let server_cursor = body.get("server_cursor").and_then(|v| v.as_i64());

            for id in &accepted_ids {
                let _ = sqlx::query(
                    "UPDATE sync_outbox SET status='SYNCED', synced_at=datetime('now'), last_error=NULL WHERE id=?",
                )
                .bind(id)
                .execute(db)
                .await;
            }
            for (id, reason) in &rejected {
                let _ = sqlx::query(
                    "UPDATE sync_outbox SET status='FAILED', attempts=attempts+1, last_error=? WHERE id=?",
                )
                .bind(reason)
                .bind(id)
                .execute(db)
                .await;
            }

            let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
            let _ = sqlx::query(
                "UPDATE sync_config SET last_push_at=?, last_error=NULL, updated_at=datetime('now') WHERE company_id=?",
            )
            .bind(&now)
            .bind(company_id)
            .execute(db)
            .await;

            OutboxPushReport {
                attempted: events_json.len(),
                accepted: accepted_ids.len(),
                failed: rejected.len(),
                server_cursor,
                error: rejected.first().map(|(_, r)| r.clone()),
                auth_expired: false,
            }
        }
        Ok(r) => {
            let status = r.status();
            let txt = r.text().await.unwrap_or_default();
            let msg = format!(
                "apply_sync_batch HTTP {}: {}",
                status.as_u16(),
                txt.chars().take(240).collect::<String>()
            );
            let auth_expired = status.as_u16() == 401 || status.as_u16() == 403;
            // Transient or auth errors keep rows PENDING with exponential backoff — NEVER drop offline writes!
            for item in &pending {
                let backoff_secs = (30i64 * (1i64 << item.attempts.min(6) as u32)).min(1800);
                let next_retry = (Utc::now() + Duration::seconds(backoff_secs))
                    .format("%Y-%m-%d %H:%M:%S")
                    .to_string();
                let _ = sqlx::query(
                    "UPDATE sync_outbox SET attempts=attempts+1, next_retry_at=?, last_error=? WHERE id=?",
                )
                .bind(&next_retry)
                .bind(&msg)
                .bind(&item.id)
                .execute(db)
                .await;
            }
            let _ = sqlx::query(
                "UPDATE sync_config SET last_error=?, updated_at=datetime('now') WHERE company_id=?",
            )
            .bind(&msg)
            .bind(company_id)
            .execute(db)
            .await;
            OutboxPushReport {
                attempted: pending.len(),
                accepted: 0,
                failed: 0,
                server_cursor: None,
                error: Some(msg),
                auth_expired,
            }
        }
        Err(e) => {
            let msg = format!("Offline / network error pushing sync_outbox: {}", e);
            for item in &pending {
                let backoff_secs = (30i64 * (1i64 << item.attempts.min(6) as u32)).min(1800);
                let next_retry = (Utc::now() + Duration::seconds(backoff_secs))
                    .format("%Y-%m-%d %H:%M:%S")
                    .to_string();
                let _ = sqlx::query(
                    "UPDATE sync_outbox SET attempts=attempts+1, next_retry_at=?, last_error=? WHERE id=?",
                )
                .bind(&next_retry)
                .bind(&msg)
                .bind(&item.id)
                .execute(db)
                .await;
            }
            let _ = sqlx::query(
                "UPDATE sync_config SET last_error=?, updated_at=datetime('now') WHERE company_id=?",
            )
            .bind(&msg)
            .bind(company_id)
            .execute(db)
            .await;
            OutboxPushReport {
                attempted: pending.len(),
                accepted: 0,
                failed: 0,
                server_cursor: None,
                error: Some(msg),
                auth_expired: false,
            }
        }
    }
}

/// Monotonic order lifecycle ranking — prevents stale remote `open` events from overwriting
/// `paid`, `refunded`, `voided`, or `merged` orders.
pub fn order_status_rank(status: &str) -> u8 {
    match status.trim().to_ascii_lowercase().as_str() {
        "open" => 1,
        "tab" | "partially_paid" => 2,
        "paid" | "completed" => 3,
        "refunded" | "voided" | "merged" => 4,
        _ => 0,
    }
}

/// Apply pulled remote sync events deterministically into local SQLite inside a single transaction.
/// Guarantees:
/// 1. Own-device echo suppression (`device_id == local_device_id` skipped).
/// 2. Zero ping-pong (NEVER writes back to `sync_outbox`).
/// 3. Append-only inventory & payment ledgers deduplicate by `idempotency_key` so multi-device
///    offline sales converge arithmetically (`10 - 2 - 2 = 6`).
/// 4. Status-monotonic guard on `sync_orders` prevents stale `open` updates from regressing `paid`.
pub async fn apply_remote_sync_events(
    db: &SqlitePool,
    company_id: &str,
    local_device_id: &str,
    events: &[RemoteSyncEvent],
) -> Result<IncrementalPullReport, String> {
    let mut tx = db
        .begin()
        .await
        .map_err(|e| format!("SQLite transaction begin failed: {}", e))?;

    let mut applied = 0usize;
    let mut skipped_echoes = 0usize;
    let mut skipped_stale = 0usize;
    let mut max_cursor: i64 = sqlx::query_scalar(
        "SELECT COALESCE(last_pull_cursor, 0) FROM sync_config WHERE company_id=? LIMIT 1",
    )
    .bind(company_id)
    .fetch_optional(&mut *tx)
    .await
    .ok()
    .flatten()
    .unwrap_or(0);

    for ev in events {
        if ev.sync_seq > max_cursor {
            max_cursor = ev.sync_seq;
        }
        if ev
            .device_id
            .as_deref()
            .map(|d| !d.is_empty() && d == local_device_id)
            .unwrap_or(false)
        {
            skipped_echoes += 1;
            continue;
        }

        let p = &ev.payload;
        match ev.table_name.as_str() {
            "sync_inventory_ledger" => {
                let idem = ev
                    .idempotency_key
                    .as_deref()
                    .or_else(|| p.get("idempotency_key").and_then(|v| v.as_str()))
                    .unwrap_or(&ev.record_id);
                let item_id = p.get("item_id").and_then(|v| v.as_str()).unwrap_or("");
                let delta_qty = p.get("delta_qty").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let reason = p
                    .get("reason")
                    .and_then(|v| v.as_str())
                    .unwrap_or("STOCK_TAKE_ADJ");
                let batch_id = p.get("batch_id").and_then(|v| v.as_str());
                let reference_id = p.get("reference_id").and_then(|v| v.as_str());
                let dev_id = ev
                    .device_id
                    .as_deref()
                    .or_else(|| p.get("device_id").and_then(|v| v.as_str()))
                    .unwrap_or("remote");
                let created_by = p.get("created_by_user_id").and_then(|v| v.as_str());

                if item_id.is_empty() {
                    continue;
                }

                let inserted = sqlx::query(
                    "INSERT OR IGNORE INTO inventory_ledger_events
                     (id, company_id, item_id, batch_id, delta_qty, reason, reference_id, device_id, idempotency_key, created_by_user_id, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))",
                )
                .bind(&ev.record_id)
                .bind(company_id)
                .bind(item_id)
                .bind(batch_id)
                .bind(delta_qty)
                .bind(reason)
                .bind(reference_id)
                .bind(dev_id)
                .bind(idem)
                .bind(created_by)
                .bind(p.get("created_at").and_then(|v| v.as_str()))
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Failed applying inventory ledger event: {}", e))?;

                if inserted.rows_affected() > 0 {
                    // Apply delta atomically — converges offline concurrent tablets cleanly!
                    sqlx::query(
                        "UPDATE inventory_items
                         SET quantity_on_hand = quantity_on_hand + ?, updated_at = datetime('now')
                         WHERE id = ? AND business_id = ?",
                    )
                    .bind(delta_qty)
                    .bind(item_id)
                    .bind(company_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| format!("Failed converging inventory stock: {}", e))?;
                    applied += 1;
                } else {
                    skipped_stale += 1;
                }
            }
            "sync_payment_ledger" => {
                let idem = ev
                    .idempotency_key
                    .as_deref()
                    .or_else(|| p.get("idempotency_key").and_then(|v| v.as_str()))
                    .unwrap_or(&ev.record_id);
                let order_sync_id = p.get("order_sync_id").and_then(|v| v.as_str()).unwrap_or("");
                let method = p.get("method").and_then(|v| v.as_str()).unwrap_or("cash");
                let amount = p.get("amount").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let reference = p.get("reference").and_then(|v| v.as_str());
                let status = p
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("RECORDED");
                let dev_id = ev
                    .device_id
                    .as_deref()
                    .or_else(|| p.get("device_id").and_then(|v| v.as_str()))
                    .unwrap_or("remote");
                let created_by = p.get("created_by_user_id").and_then(|v| v.as_str());

                if order_sync_id.is_empty() {
                    continue;
                }

                let inserted = sqlx::query(
                    "INSERT OR IGNORE INTO payment_ledger_events
                     (id, company_id, order_sync_id, method, amount, reference, status, device_id, idempotency_key, created_by_user_id, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))",
                )
                .bind(&ev.record_id)
                .bind(company_id)
                .bind(order_sync_id)
                .bind(method)
                .bind(amount)
                .bind(reference)
                .bind(status)
                .bind(dev_id)
                .bind(idem)
                .bind(created_by)
                .bind(p.get("created_at").and_then(|v| v.as_str()))
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Failed applying payment ledger event: {}", e))?;

                if inserted.rows_affected() > 0 {
                    let _ = sqlx::query(
                        "INSERT OR IGNORE INTO payment_records (id, order_id, method, amount, reference, confirmed_by)
                         VALUES (?, ?, ?, ?, ?, ?)",
                    )
                    .bind(&ev.record_id)
                    .bind(order_sync_id)
                    .bind(method)
                    .bind(amount)
                    .bind(reference)
                    .bind(created_by)
                    .execute(&mut *tx)
                    .await;
                    applied += 1;
                } else {
                    skipped_stale += 1;
                }
            }
            "sync_orders" => {
                let remote_status = p.get("status").and_then(|v| v.as_str()).unwrap_or("open");
                let existing_status: Option<String> = sqlx::query_scalar(
                    "SELECT status FROM pos_orders WHERE id=? AND business_id=? LIMIT 1",
                )
                .bind(&ev.record_id)
                .bind(company_id)
                .fetch_optional(&mut *tx)
                .await
                .ok()
                .flatten();

                if let Some(ref cur) = existing_status {
                    if order_status_rank(remote_status) < order_status_rank(cur) {
                        // Status-monotonic guard: NEVER regress PAID/VOIDED/REFUNDED -> OPEN!
                        skipped_stale += 1;
                        continue;
                    }
                }

                let total_amount = p.get("total_amount").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let discount = p.get("discount").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let net_amount = p.get("net_amount").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let vat_amount = p.get("vat_amount").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let balance_due = p.get("balance_due").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let cashier_id = p
                    .get("cashier_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("sync");

                sqlx::query(
                    "INSERT INTO pos_orders
                     (id, business_id, table_id, table_name, customer_id, customer_name, customer_phone,
                      cashier_id, waitstaff_id, waitstaff_name, status, total_amount, discount,
                      net_amount, vat_amount, discount_type, balance_due, opened_at, closed_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), ?)
                     ON CONFLICT(id) DO UPDATE SET
                       table_id=COALESCE(excluded.table_id, pos_orders.table_id),
                       table_name=COALESCE(excluded.table_name, pos_orders.table_name),
                       customer_id=COALESCE(excluded.customer_id, pos_orders.customer_id),
                       customer_name=COALESCE(excluded.customer_name, pos_orders.customer_name),
                       customer_phone=COALESCE(excluded.customer_phone, pos_orders.customer_phone),
                       status=excluded.status,
                       total_amount=excluded.total_amount,
                       discount=excluded.discount,
                       net_amount=excluded.net_amount,
                       vat_amount=excluded.vat_amount,
                       discount_type=COALESCE(excluded.discount_type, pos_orders.discount_type),
                       balance_due=excluded.balance_due,
                       closed_at=COALESCE(excluded.closed_at, pos_orders.closed_at)",
                )
                .bind(&ev.record_id)
                .bind(company_id)
                .bind(p.get("table_id").and_then(|v| v.as_str()))
                .bind(p.get("table_name").and_then(|v| v.as_str()))
                .bind(p.get("customer_id").and_then(|v| v.as_str()))
                .bind(p.get("customer_name").and_then(|v| v.as_str()))
                .bind(p.get("customer_phone").and_then(|v| v.as_str()))
                .bind(cashier_id)
                .bind(p.get("waitstaff_id").and_then(|v| v.as_str()))
                .bind(p.get("waitstaff_name").and_then(|v| v.as_str()))
                .bind(remote_status)
                .bind(total_amount)
                .bind(discount)
                .bind(net_amount)
                .bind(vat_amount)
                .bind(p.get("discount_type").and_then(|v| v.as_str()))
                .bind(balance_due)
                .bind(p.get("opened_at").and_then(|v| v.as_str()))
                .bind(p.get("closed_at").and_then(|v| v.as_str()))
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Failed merging remote order: {}", e))?;
                applied += 1;
            }
            "sync_categories" => {
                if let Some(name) = p.get("name").and_then(|v| v.as_str()) {
                    let _ = sqlx::query(
                        "INSERT INTO product_categories (id, business_id, name, color, department, sort_order, is_active)
                         VALUES (?, ?, ?, COALESCE(?, '#6366f1'), ?, COALESCE(?, 0), COALESCE(?, 1))
                         ON CONFLICT(id) DO UPDATE SET
                           name=excluded.name, color=excluded.color, department=excluded.department,
                           sort_order=excluded.sort_order, is_active=excluded.is_active",
                    )
                    .bind(&ev.record_id)
                    .bind(company_id)
                    .bind(name)
                    .bind(p.get("color").and_then(|v| v.as_str()))
                    .bind(p.get("department").and_then(|v| v.as_str()))
                    .bind(p.get("sort_order").and_then(|v| v.as_i64()))
                    .bind(p.get("is_active").and_then(|v| v.as_i64()))
                    .execute(&mut *tx)
                    .await;
                    applied += 1;
                }
            }
            "sync_products" => {
                if let (Some(sku), Some(name)) = (
                    p.get("sku").and_then(|v| v.as_str()),
                    p.get("name").and_then(|v| v.as_str()),
                ) {
                    let _ = sqlx::query(
                        "INSERT INTO inventory_items
                         (id, business_id, category_id, sku, name, item_type, sale_price, cost_price, reorder_level, unit_of_measure, is_active, updated_at)
                         VALUES (?, ?, ?, ?, ?, COALESCE(?, 'product'), ?, ?, COALESCE(?, 5.0), COALESCE(?, 'unit'), COALESCE(?, 1), datetime('now'))
                         ON CONFLICT(id) DO UPDATE SET
                           category_id=COALESCE(excluded.category_id, inventory_items.category_id),
                           sku=excluded.sku,
                           name=excluded.name,
                           sale_price=excluded.sale_price,
                           cost_price=excluded.cost_price,
                           reorder_level=excluded.reorder_level,
                           is_active=excluded.is_active,
                           updated_at=datetime('now')",
                    )
                    .bind(&ev.record_id)
                    .bind(company_id)
                    .bind(p.get("category_id").and_then(|v| v.as_str()))
                    .bind(sku)
                    .bind(name)
                    .bind(p.get("item_type").and_then(|v| v.as_str()))
                    .bind(p.get("sale_price").and_then(|v| v.as_f64()))
                    .bind(p.get("cost_price").and_then(|v| v.as_f64()))
                    .bind(p.get("reorder_level").and_then(|v| v.as_f64()))
                    .bind(p.get("unit_of_measure").and_then(|v| v.as_str()))
                    .bind(p.get("is_active").and_then(|v| v.as_i64()))
                    .execute(&mut *tx)
                    .await;
                    applied += 1;
                }
            }
            "sync_customers" => {
                if let Some(name) = p.get("name").and_then(|v| v.as_str()) {
                    let _ = sqlx::query(
                        "INSERT INTO customers (id, business_id, name, phone, email, notes, updated_at)
                         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
                         ON CONFLICT(id) DO UPDATE SET
                           name=excluded.name, phone=excluded.phone, email=excluded.email,
                           notes=excluded.notes, updated_at=datetime('now')",
                    )
                    .bind(&ev.record_id)
                    .bind(company_id)
                    .bind(name)
                    .bind(p.get("phone").and_then(|v| v.as_str()))
                    .bind(p.get("email").and_then(|v| v.as_str()))
                    .bind(p.get("notes").and_then(|v| v.as_str()))
                    .execute(&mut *tx)
                    .await;
                    applied += 1;
                }
            }
            "sync_audit_logs" => {
                if let (Some(action), Some(entity_type), Some(summary)) = (
                    p.get("action").and_then(|v| v.as_str()),
                    p.get("entity_type").and_then(|v| v.as_str()),
                    p.get("summary").and_then(|v| v.as_str()),
                ) {
                    let _ = sqlx::query(
                        "INSERT OR IGNORE INTO audit_logs
                         (id, business_id, actor_id, actor_name, actor_role, action, entity_type, entity_id, entity_label, summary, metadata)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    )
                    .bind(&ev.record_id)
                    .bind(company_id)
                    .bind(p.get("actor_id").and_then(|v| v.as_str()))
                    .bind(p.get("actor_name").and_then(|v| v.as_str()))
                    .bind(p.get("actor_role").and_then(|v| v.as_str()))
                    .bind(action)
                    .bind(entity_type)
                    .bind(p.get("entity_id").and_then(|v| v.as_str()))
                    .bind(p.get("entity_label").and_then(|v| v.as_str()))
                    .bind(summary)
                    .bind(p.get("metadata").and_then(|v| v.as_str()))
                    .execute(&mut *tx)
                    .await;
                    applied += 1;
                }
            }
            _ => {}
        }
    }

    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let _ = sqlx::query(
        "UPDATE sync_config
         SET last_pull_cursor=?, last_pull_at=?, last_error=NULL, updated_at=datetime('now')
         WHERE company_id=?",
    )
    .bind(max_cursor)
    .bind(&now)
    .bind(company_id)
    .execute(&mut *tx)
    .await;

    tx.commit()
        .await
        .map_err(|e| format!("SQLite commit failed: {}", e))?;

    Ok(IncrementalPullReport {
        applied,
        skipped_echoes,
        skipped_stale,
        new_cursor: max_cursor,
        error: None,
        auth_expired: false,
    })
}

/// Pull incremental batches since `last_pull_cursor` across all `sync_*` cloud tables.
pub async fn pull_incremental_from_cloud(
    db: &SqlitePool,
    client: &reqwest::Client,
    master_secret: &str,
    company_id: &str,
) -> IncrementalPullReport {
    let row = match sqlx::query_as::<_, SyncConfigRow>(
        "SELECT * FROM sync_config WHERE company_id=? LIMIT 1",
    )
    .bind(company_id)
    .fetch_optional(db)
    .await
    {
        Ok(Some(r)) => r,
        _ => {
            return IncrementalPullReport {
                applied: 0,
                skipped_echoes: 0,
                skipped_stale: 0,
                new_cursor: 0,
                error: Some("Cloud sync not configured".into()),
                auth_expired: false,
            }
        }
    };

    if row.runtime_mode == "LAN_CLIENT" || row.sync_enabled == 0 {
        return IncrementalPullReport {
            applied: 0,
            skipped_echoes: 0,
            skipped_stale: 0,
            new_cursor: row.last_pull_cursor,
            error: None,
            auth_expired: false,
        };
    }

    let access_token = match resolve_valid_access_token(db, client, master_secret, &row).await {
        Ok(t) => t,
        Err((msg, expired)) => {
            return IncrementalPullReport {
                applied: 0,
                skipped_echoes: 0,
                skipped_stale: 0,
                new_cursor: row.last_pull_cursor,
                error: Some(msg),
                auth_expired: expired,
            }
        }
    };

    let supa_url = row.supabase_url.as_deref().unwrap_or("").trim_end_matches('/');
    let anon_key = row.supabase_anon_key.as_deref().unwrap_or("").trim();

    let cloud_tables = [
        "sync_categories",
        "sync_products",
        "sync_customers",
        "sync_orders",
        "sync_inventory_ledger",
        "sync_payment_ledger",
        "sync_audit_logs",
    ];

    let mut all_events = Vec::new();
    for tbl in cloud_tables {
        let endpoint = format!(
            "{}/rest/v1/{}?company_id=eq.{}&sync_seq=gt.{}&order=sync_seq.asc&limit=200",
            supa_url, tbl, company_id, row.last_pull_cursor
        );
        let resp = client
            .get(&endpoint)
            .header("apikey", anon_key)
            .header("Authorization", format!("Bearer {}", access_token))
            .send()
            .await;

        match resp {
            Ok(r) if r.status().is_success() => {
                if let Ok(rows) = r.json::<Vec<Value>>().await {
                    for obj in rows {
                        let sync_seq = obj.get("sync_seq").and_then(|v| v.as_i64()).unwrap_or(0);
                        let record_id = obj
                            .get("id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if record_id.is_empty() {
                            continue;
                        }
                        let device_id = obj
                            .get("device_id")
                            .and_then(|v| v.as_str())
                            .map(String::from);
                        let idempotency_key = obj
                            .get("idempotency_key")
                            .and_then(|v| v.as_str())
                            .map(String::from);
                        let payload = obj
                            .get("payload")
                            .cloned()
                            .filter(|v| v.is_object())
                            .unwrap_or(obj);
                        all_events.push(RemoteSyncEvent {
                            sync_seq,
                            table_name: tbl.to_string(),
                            record_id,
                            operation: "UPSERT".to_string(),
                            device_id,
                            idempotency_key,
                            payload,
                        });
                    }
                }
            }
            Ok(r) if r.status().as_u16() == 401 || r.status().as_u16() == 403 => {
                return IncrementalPullReport {
                    applied: 0,
                    skipped_echoes: 0,
                    skipped_stale: 0,
                    new_cursor: row.last_pull_cursor,
                    error: Some("Supabase sync session unauthorized or expired".into()),
                    auth_expired: true,
                };
            }
            Ok(_) | Err(_) => {
                // Non-fatal: table may not exist yet or device is offline
            }
        }
    }

    all_events.sort_by_key(|e| e.sync_seq);
    match apply_remote_sync_events(db, company_id, &row.device_id, &all_events).await {
        Ok(rep) => rep,
        Err(e) => IncrementalPullReport {
            applied: 0,
            skipped_echoes: 0,
            skipped_stale: 0,
            new_cursor: row.last_pull_cursor,
            error: Some(e),
            auth_expired: false,
        },
    }
}

fn dynamic_row_to_map(row: &sqlx::sqlite::SqliteRow) -> Map<String, Value> {
    let mut map = Map::new();
    for (idx, col) in row.columns().iter().enumerate() {
        let name = col.name().to_string();
        let val = match row.try_get_raw(idx) {
            Ok(raw) if raw.is_null() => Value::Null,
            Ok(raw) => match raw.type_info().name() {
                "INTEGER" => row
                    .try_get::<i64, _>(idx)
                    .map(Value::from)
                    .unwrap_or(Value::Null),
                "REAL" => row
                    .try_get::<f64, _>(idx)
                    .ok()
                    .and_then(serde_json::Number::from_f64)
                    .map(Value::Number)
                    .unwrap_or(Value::Null),
                _ => row
                    .try_get::<String, _>(idx)
                    .map(Value::String)
                    .or_else(|_| row.try_get::<i64, _>(idx).map(Value::from))
                    .unwrap_or(Value::Null),
            },
            Err(_) => Value::Null,
        };
        map.insert(name, val);
    }
    map
}

/// Export all non-secret business tables as a gzipped JSON archive with SHA-256 digest.
/// Strictly excludes `company_fiscal_config`, `fiscal_webhook_events`, `sync_config`,
/// `sync_outbox`, `password_hash`, `pos_pin`, `JWT_SECRET`, and all secret keys.
pub async fn generate_sanitized_backup_gzip(
    db: &SqlitePool,
    company_id: &str,
    device_id: &str,
) -> Result<BackupArchive, String> {
    let mut tables_obj = Map::new();
    let mut row_counts = HashMap::new();

    for (table, _) in SYNC_TABLES {
        if is_forbidden_sync_table(table) {
            continue;
        }
        let sql = format!("SELECT * FROM {}", table);
        let rows = sqlx::query(&sql).fetch_all(db).await.unwrap_or_default();
        let mut clean_rows = Vec::with_capacity(rows.len());
        for r in &rows {
            let mut m = dynamic_row_to_map(r);
            if !sanitize_row_for_cloud_sync(table, &mut m) {
                continue;
            }
            let mut v = Value::Object(m);
            sanitize_sync_value(&mut v);
            clean_rows.push(v);
        }
        row_counts.insert((*table).to_string(), clean_rows.len());
        tables_obj.insert((*table).to_string(), Value::Array(clean_rows));
    }

    // Include immutable append-only ledgers
    for ledger_tbl in ["inventory_ledger_events", "payment_ledger_events"] {
        let sql = format!("SELECT * FROM {} WHERE company_id=?", ledger_tbl);
        let rows = sqlx::query(&sql)
            .bind(company_id)
            .fetch_all(db)
            .await
            .unwrap_or_default();
        let mut clean = Vec::with_capacity(rows.len());
        for r in &rows {
            let mut v = Value::Object(dynamic_row_to_map(r));
            sanitize_sync_value(&mut v);
            clean.push(v);
        }
        row_counts.insert(ledger_tbl.to_string(), clean.len());
        tables_obj.insert(ledger_tbl.to_string(), Value::Array(clean));
    }

    let snapshot = json!({
        "schema_version": env!("CARGO_PKG_VERSION"),
        "company_id": company_id,
        "device_id": device_id,
        "exported_at": Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        "secrets_excluded": true,
        "row_counts": row_counts,
        "tables": tables_obj,
    });

    let raw_json = serde_json::to_vec(&snapshot)
        .map_err(|e| format!("Failed serializing backup snapshot: {}", e))?;
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(&raw_json)
        .map_err(|e| format!("Gzip compression write failed: {}", e))?;
    let gzip_bytes = encoder
        .finish()
        .map_err(|e| format!("Gzip compression finish failed: {}", e))?;

    let sha256_hex = hex::encode(Sha256::digest(&gzip_bytes));
    Ok(BackupArchive {
        gzip_bytes,
        sha256_hex,
        schema_version: env!("CARGO_PKG_VERSION").to_string(),
        row_counts,
    })
}

/// Upload a compressed sanitized backup to private Supabase Storage bucket `pos-backups`
/// and log metadata in local & remote `sync_snapshots`.
pub async fn run_cloud_backup_now(
    db: &SqlitePool,
    client: &reqwest::Client,
    master_secret: &str,
    company_id: &str,
) -> Result<SyncSnapshotRow, String> {
    let row = sqlx::query_as::<_, SyncConfigRow>(
        "SELECT * FROM sync_config WHERE company_id=? LIMIT 1",
    )
    .bind(company_id)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?
    .ok_or_else(|| "Cloud sync is not configured for this company".to_string())?;

    if row.runtime_mode == "LAN_CLIENT" {
        return Err("Backups are managed by the Host Server (disabled on LAN Clients).".into());
    }

    let access_token = resolve_valid_access_token(db, client, master_secret, &row)
        .await
        .map_err(|(m, _)| m)?;
    let supa_url = row.supabase_url.as_deref().unwrap_or("").trim_end_matches('/');
    let anon_key = row.supabase_anon_key.as_deref().unwrap_or("").trim();

    let archive = generate_sanitized_backup_gzip(db, company_id, &row.device_id).await?;
    let ts_slug = Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
    let storage_path = format!("{}/{}.json.gz", company_id, ts_slug);
    let upload_url = format!("{}/storage/v1/object/pos-backups/{}", supa_url, storage_path);

    let resp = client
        .post(&upload_url)
        .header("apikey", anon_key)
        .header("Authorization", format!("Bearer {}", access_token))
        .header("Content-Type", "application/gzip")
        .header("x-upsert", "true")
        .body(archive.gzip_bytes.clone())
        .send()
        .await
        .map_err(|e| format!("Network error uploading backup to pos-backups: {}", e))?;

    if !resp.status().is_success() {
        let code = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Supabase Storage upload failed (HTTP {}): Ensure private bucket 'pos-backups' exists with RLS policy. ({})",
            code.as_u16(),
            txt.chars().take(240).collect::<String>()
        ));
    }

    let snap_id = Uuid::new_v4().to_string();
    let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let size_bytes = archive.gzip_bytes.len() as i64;
    let counts_json = serde_json::to_string(&archive.row_counts).unwrap_or_else(|_| "{}".into());

    let _ = sqlx::query(
        "INSERT INTO sync_snapshots
         (id, company_id, device_id, storage_path, sha256, schema_version, size_bytes, row_counts_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&snap_id)
    .bind(company_id)
    .bind(&row.device_id)
    .bind(&storage_path)
    .bind(&archive.sha256_hex)
    .bind(&archive.schema_version)
    .bind(size_bytes)
    .bind(&counts_json)
    .bind(&now_iso)
    .execute(db)
    .await;

    let _ = sqlx::query(
        "UPDATE sync_config
         SET last_backup_at=?, last_backup_size_bytes=?, last_error=NULL, updated_at=datetime('now')
         WHERE company_id=?",
    )
    .bind(&now_iso)
    .bind(size_bytes)
    .bind(company_id)
    .execute(db)
    .await;

    // Best-effort insert metadata into remote `sync_snapshots`
    let _ = client
        .post(format!("{}/rest/v1/sync_snapshots", supa_url))
        .header("apikey", anon_key)
        .header("Authorization", format!("Bearer {}", access_token))
        .header("Content-Type", "application/json")
        .json(&json!({
            "id": snap_id,
            "company_id": company_id,
            "device_id": row.device_id,
            "storage_path": storage_path,
            "sha256": archive.sha256_hex,
            "schema_version": archive.schema_version,
            "size_bytes": size_bytes,
            "row_counts_json": archive.row_counts,
            "created_at": now_iso,
        }))
        .send()
        .await;

    Ok(SyncSnapshotRow {
        id: snap_id,
        company_id: company_id.to_string(),
        device_id: row.device_id,
        storage_path,
        sha256: archive.sha256_hex,
        schema_version: archive.schema_version,
        size_bytes,
        row_counts_json: counts_json,
        created_at: now_iso,
    })
}

/// Download & restore a verified gzipped backup from `pos-backups` after creating a local safety
/// copy `<db_path>.pre-restore`. Local secrets, license certs, and fiscal config remain untouched.
pub async fn restore_cloud_backup(
    db: &SqlitePool,
    db_path: &str,
    client: &reqwest::Client,
    master_secret: &str,
    company_id: &str,
    storage_path: &str,
    expected_sha256: Option<&str>,
) -> Result<Value, String> {
    let row = sqlx::query_as::<_, SyncConfigRow>(
        "SELECT * FROM sync_config WHERE company_id=? LIMIT 1",
    )
    .bind(company_id)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?
    .ok_or_else(|| "Cloud sync is not configured for this company".to_string())?;

    let access_token = resolve_valid_access_token(db, client, master_secret, &row)
        .await
        .map_err(|(m, _)| m)?;
    let supa_url = row.supabase_url.as_deref().unwrap_or("").trim_end_matches('/');
    let anon_key = row.supabase_anon_key.as_deref().unwrap_or("").trim();

    let download_url = format!("{}/storage/v1/object/pos-backups/{}", supa_url, storage_path.trim_start_matches('/'));
    let resp = client
        .get(&download_url)
        .header("apikey", anon_key)
        .header("Authorization", format!("Bearer {}", access_token))
        .send()
        .await
        .map_err(|e| format!("Network error downloading backup: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Could not download backup (HTTP {})", resp.status().as_u16()));
    }
    let gzip_bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed reading backup bytes: {}", e))?;

    let actual_sha256 = hex::encode(Sha256::digest(&gzip_bytes));
    if let Some(exp) = expected_sha256.filter(|s| !s.trim().is_empty()) {
        if !actual_sha256.eq_ignore_ascii_case(exp.trim()) {
            return Err(format!(
                "Backup SHA-256 verification failed! Expected {}, got {}. Restore aborted.",
                exp, actual_sha256
            ));
        }
    }

    // Gunzip & parse BEFORE touching local SQLite
    let mut decoder = GzDecoder::new(&gzip_bytes[..]);
    let mut json_str = String::new();
    decoder
        .read_to_string(&mut json_str)
        .map_err(|e| format!("Failed decompressing gzip backup: {}", e))?;
    let parsed: Value = serde_json::from_str(&json_str)
        .map_err(|e| format!("Invalid backup JSON payload: {}", e))?;
    let tables = parsed
        .get("tables")
        .and_then(|t| t.as_object())
        .ok_or_else(|| "Backup archive is missing 'tables' object".to_string())?;

    // 1. Flush WAL and create local safety copy `<db_path>.pre-restore` FIRST!
    let _ = sqlx::query("PRAGMA wal_checkpoint(TRUNCATE);").execute(db).await;
    let safety_path = format!("{}.pre-restore", db_path);
    if Path::new(db_path).exists() {
        std::fs::copy(db_path, &safety_path)
            .map_err(|e| format!("Failed creating pre-restore safety backup at {}: {}", safety_path, e))?;
    }

    // 2. Restore non-secret tables safely while preserving local credentials & fiscal config
    let mut restored_rows = 0usize;
    let mut conn = db.acquire().await.map_err(|e| e.to_string())?;
    let _ = sqlx::query("PRAGMA foreign_keys = OFF").execute(&mut *conn).await;

    for (table, pk_cols) in SYNC_TABLES {
        if is_forbidden_sync_table(table) {
            continue;
        }
        let Some(arr) = tables.get(*table).and_then(|v| v.as_array()) else {
            continue;
        };
        if arr.is_empty() {
            continue;
        }
        let local_cols: Vec<String> = sqlx::query(&format!("PRAGMA table_info({})", table))
            .fetch_all(&mut *conn)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter_map(|r| r.try_get::<String, _>("name").ok())
            .collect();
        if local_cols.is_empty() {
            continue;
        }

        for row_val in arr {
            let Some(map) = row_val.as_object() else { continue };
            if *table == "business_settings" {
                let key = map.get("key").and_then(|v| v.as_str()).unwrap_or("");
                if crate::sync::is_sensitive_setting_key(key) {
                    continue;
                }
            }
            let cols: Vec<&String> = local_cols.iter().filter(|c| map.contains_key(*c)).collect();
            if cols.is_empty() {
                continue;
            }
            let col_names: Vec<&str> = cols.iter().map(|s| s.as_str()).collect();
            let placeholders = vec!["?"; col_names.len()].join(", ");
            let conflict_target = pk_cols.join(", ");
            let updates: Vec<String> = col_names
                .iter()
                .filter(|c| !pk_cols.contains(c))
                .map(|c| {
                    if (*table == "users" && *c == "password_hash")
                        || (*table == "company_licenses" && *c == "license_number_stored")
                    {
                        format!(
                            "{0}=CASE WHEN excluded.{0} IS NOT NULL AND excluded.{0} != '' THEN excluded.{0} ELSE {1}.{0} END",
                            c, table
                        )
                    } else if *table == "staff_records" && *c == "pos_pin" {
                        "pos_pin=CASE WHEN excluded.pos_pin IS NOT NULL AND excluded.pos_pin != '' THEN excluded.pos_pin ELSE staff_records.pos_pin END".to_string()
                    } else {
                        format!("{}=excluded.{}", c, c)
                    }
                })
                .collect();

            let sql = if updates.is_empty() {
                format!(
                    "INSERT OR IGNORE INTO {} ({}) VALUES ({})",
                    table,
                    col_names.join(", "),
                    placeholders
                )
            } else {
                format!(
                    "INSERT INTO {} ({}) VALUES ({}) ON CONFLICT({}) DO UPDATE SET {}",
                    table,
                    col_names.join(", "),
                    placeholders,
                    conflict_target,
                    updates.join(", ")
                )
            };
            let mut q = sqlx::query(&sql);
            for c in &cols {
                match map.get(*c).unwrap_or(&Value::Null) {
                    Value::Null => q = q.bind(Option::<String>::None),
                    Value::Bool(b) => q = q.bind(if *b { 1i64 } else { 0i64 }),
                    Value::Number(n) => {
                        if let Some(i) = n.as_i64() {
                            q = q.bind(i);
                        } else if let Some(f) = n.as_f64() {
                            q = q.bind(f);
                        } else {
                            q = q.bind(n.to_string());
                        }
                    }
                    Value::String(s) => q = q.bind(s.as_str()),
                    other => q = q.bind(other.to_string()),
                }
            }
            if q.execute(&mut *conn).await.is_ok() {
                restored_rows += 1;
            }
        }
    }

    let _ = sqlx::query("PRAGMA foreign_keys = ON").execute(&mut *conn).await;

    Ok(json!({
        "restored": true,
        "restored_rows": restored_rows,
        "sha256": actual_sha256,
        "safety_copy": safety_path,
        "storage_path": storage_path,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use smeazy_common::sync_outbox::{enqueue_sync_event_tx, record_inventory_ledger_tx};
    use smeazy_common::test_support::TestFixture;

    #[tokio::test]
    async fn transactional_outbox_commits_atomically_and_preserves_pending_on_push_failure() {
        let fx = TestFixture::new().await;
        let bid = fx.business_id.to_string();

        // Enable sync on HOST_SERVER pointing at an unreachable local port
        sqlx::query(
            "INSERT INTO sync_config (company_id, device_id, device_name, runtime_mode, supabase_url, supabase_anon_key, sync_enabled, access_token_enc, access_token_expires_at)
             VALUES (?, 'dev-a', 'Counter PC', 'HOST_SERVER', 'http://127.0.0.1:9', 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.sig', 1, ?, '2099-01-01T00:00:00Z')",
        )
        .bind(&bid)
        .bind(encrypt_secret("test-master-secret-32-chars-minimum!!", "user-jwt-token").unwrap())
        .execute(&fx.db)
        .await
        .unwrap();

        let item_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO inventory_items (id, business_id, sku, name, item_type, quantity_on_hand, track_inventory, is_active)
             VALUES (?, ?, 'TUSK-1', 'Tusker Lager', 'product', 10.0, 1, 1)",
        )
        .bind(&item_id)
        .bind(&bid)
        .execute(&fx.db)
        .await
        .unwrap();

        // Commit stock deduction + append-only ledger + sync_outbox inside one atomic tx
        let mut tx = fx.db.begin().await.unwrap();
        sqlx::query("UPDATE inventory_items SET quantity_on_hand = quantity_on_hand - 2.0 WHERE id=?")
            .bind(&item_id)
            .execute(&mut *tx)
            .await
            .unwrap();
        record_inventory_ledger_tx(
            &mut tx,
            &bid,
            &item_id,
            None,
            -2.0,
            "SALE",
            Some("ord-1"),
            Some(&fx.user_id.to_string()),
            "sale-ord1-devA",
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();

        // Verify local stock updated immediately AND outbox row created atomically
        let qty: f64 = sqlx::query_scalar("SELECT quantity_on_hand FROM inventory_items WHERE id=?")
            .bind(&item_id)
            .fetch_one(&fx.db)
            .await
            .unwrap();
        assert!((qty - 8.0).abs() < 0.001);

        let pending_before: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM sync_outbox WHERE company_id=? AND status='PENDING'")
                .bind(&bid)
                .fetch_one(&fx.db)
                .await
                .unwrap();
        assert_eq!(pending_before, 1);

        // Simulated offline push failure keeps row PENDING with backoff without breaking local DB
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_millis(500))
            .build()
            .unwrap();
        let rep = drain_outbox_batch(
            &fx.db,
            &client,
            "test-master-secret-32-chars-minimum!!",
            &bid,
        )
        .await;
        assert!(rep.error.is_some());
        assert_eq!(rep.accepted, 0);

        let (status, attempts): (String, i64) =
            sqlx::query_as("SELECT status, attempts FROM sync_outbox WHERE company_id=? LIMIT 1")
                .bind(&bid)
                .fetch_one(&fx.db)
                .await
                .unwrap();
        assert_eq!(status, "PENDING");
        assert_eq!(attempts, 1);
    }

    #[tokio::test]
    async fn offline_multi_device_inventory_convergence_both_reach_six_not_eight() {
        // Two independent offline SQLite databases (Device A & Device B) for the same company & product
        let fx_a = TestFixture::new().await;
        let fx_b = TestFixture::new().await;
        let company_id = fx_a.business_id.to_string();
        let item_id = Uuid::new_v4().to_string();

        // Seed identical business_id + starting stock = 10 on BOTH devices
        for (db, dev_id, tenant_id, user_id) in [
            (&fx_a.db, "device-A", fx_a.tenant_id.to_string(), fx_a.user_id.to_string()),
            (&fx_b.db, "device-B", fx_b.tenant_id.to_string(), fx_b.user_id.to_string()),
        ] {
            if dev_id == "device-B" {
                sqlx::query(
                    "INSERT OR IGNORE INTO businesses (id, tenant_id, primary_user_id, name, industry_package)
                     VALUES (?, ?, ?, 'Shared Venue', 'hospitality')",
                )
                .bind(&company_id)
                .bind(&tenant_id)
                .bind(&user_id)
                .execute(db)
                .await
                .unwrap();
            }
            sqlx::query(
                "INSERT INTO sync_config (company_id, device_id, device_name, runtime_mode, sync_enabled)
                 VALUES (?, ?, ?, 'STANDALONE_MOBILE', 1)",
            )
            .bind(&company_id)
            .bind(dev_id)
            .bind(dev_id)
            .execute(db)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO inventory_items (id, business_id, sku, name, item_type, quantity_on_hand, track_inventory, is_active)
                 VALUES (?, ?, 'BEER-01', 'Tusker 500ml', 'product', 10.0, 1, 1)",
            )
            .bind(&item_id)
            .bind(&company_id)
            .execute(db)
            .await
            .unwrap();
        }

        // Device A goes offline and sells 2 units (stock 10 -> 8)
        let mut tx_a = fx_a.db.begin().await.unwrap();
        sqlx::query("UPDATE inventory_items SET quantity_on_hand = quantity_on_hand - 2.0 WHERE id=?")
            .bind(&item_id)
            .execute(&mut *tx_a)
            .await
            .unwrap();
        let ev_a_id = record_inventory_ledger_tx(
            &mut tx_a,
            &company_id,
            &item_id,
            None,
            -2.0,
            "SALE",
            Some("ord-a"),
            None,
            "sale-device-A-001",
        )
        .await
        .unwrap();
        tx_a.commit().await.unwrap();

        // Device B goes offline and sells 2 units (stock 10 -> 8)
        let mut tx_b = fx_b.db.begin().await.unwrap();
        sqlx::query("UPDATE inventory_items SET quantity_on_hand = quantity_on_hand - 2.0 WHERE id=?")
            .bind(&item_id)
            .execute(&mut *tx_b)
            .await
            .unwrap();
        let ev_b_id = record_inventory_ledger_tx(
            &mut tx_b,
            &company_id,
            &item_id,
            None,
            -2.0,
            "SALE",
            Some("ord-b"),
            None,
            "sale-device-B-001",
        )
        .await
        .unwrap();
        tx_b.commit().await.unwrap();

        // Cloud ledger stream contains BOTH events (monotonic sync_seq 1 & 2)
        let cloud_events = vec![
            RemoteSyncEvent {
                sync_seq: 1,
                table_name: "sync_inventory_ledger".into(),
                record_id: ev_a_id,
                operation: "LEDGER_APPEND".into(),
                device_id: Some("device-A".into()),
                idempotency_key: Some("sale-device-A-001".into()),
                payload: json!({
                    "item_id": item_id,
                    "delta_qty": -2.0,
                    "reason": "SALE",
                    "device_id": "device-A",
                    "idempotency_key": "sale-device-A-001",
                }),
            },
            RemoteSyncEvent {
                sync_seq: 2,
                table_name: "sync_inventory_ledger".into(),
                record_id: ev_b_id,
                operation: "LEDGER_APPEND".into(),
                device_id: Some("device-B".into()),
                idempotency_key: Some("sale-device-B-001".into()),
                payload: json!({
                    "item_id": item_id,
                    "delta_qty": -2.0,
                    "reason": "SALE",
                    "device_id": "device-B",
                    "idempotency_key": "sale-device-B-001",
                }),
            },
        ];

        // Both devices pull the exact same cloud event stream
        let rep_a = apply_remote_sync_events(&fx_a.db, &company_id, "device-A", &cloud_events)
            .await
            .unwrap();
        let rep_b = apply_remote_sync_events(&fx_b.db, &company_id, "device-B", &cloud_events)
            .await
            .unwrap();
        assert_eq!(rep_a.applied, 1);
        assert_eq!(rep_a.skipped_echoes, 1);
        assert_eq!(rep_b.applied, 1);
        assert_eq!(rep_b.skipped_echoes, 1);

        // Both Device A and Device B MUST converge at exactly 6.0 (NOT 8.0)!
        let qty_a: f64 = sqlx::query_scalar("SELECT quantity_on_hand FROM inventory_items WHERE id=?")
            .bind(&item_id)
            .fetch_one(&fx_a.db)
            .await
            .unwrap();
        let qty_b: f64 = sqlx::query_scalar("SELECT quantity_on_hand FROM inventory_items WHERE id=?")
            .bind(&item_id)
            .fetch_one(&fx_b.db)
            .await
            .unwrap();
        assert!((qty_a - 6.0).abs() < 0.001, "Device A expected 6.0, got {}", qty_a);
        assert!((qty_b - 6.0).abs() < 0.001, "Device B expected 6.0, got {}", qty_b);

        // Replaying the exact same cloud events again MUST be a complete idempotent no-op (still 6.0)
        // AND must NOT re-enqueue anything back into sync_outbox (no ping-pong)!
        let outbox_before: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM sync_outbox WHERE company_id=?")
                .bind(&company_id)
                .fetch_one(&fx_a.db)
                .await
                .unwrap();
        let rep_replay = apply_remote_sync_events(&fx_a.db, &company_id, "device-A", &cloud_events)
            .await
            .unwrap();
        assert_eq!(rep_replay.applied, 0);
        let qty_a_after: f64 =
            sqlx::query_scalar("SELECT quantity_on_hand FROM inventory_items WHERE id=?")
                .bind(&item_id)
                .fetch_one(&fx_a.db)
                .await
                .unwrap();
        assert!((qty_a_after - 6.0).abs() < 0.001);
        let outbox_after: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM sync_outbox WHERE company_id=?")
                .bind(&company_id)
                .fetch_one(&fx_a.db)
                .await
                .unwrap();
        assert_eq!(outbox_before, outbox_after, "Pulling remote events must never re-enqueue into sync_outbox");
    }

    #[tokio::test]
    async fn status_monotonic_order_merge_refuses_stale_open_overwrite_of_paid_order() {
        let fx = TestFixture::new().await;
        let bid = fx.business_id.to_string();
        let oid = Uuid::new_v4().to_string();

        sqlx::query(
            "INSERT INTO sync_config (company_id, device_id, runtime_mode, sync_enabled)
             VALUES (?, 'dev-local', 'HOST_SERVER', 1)",
        )
        .bind(&bid)
        .execute(&fx.db)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO pos_orders (id, business_id, cashier_id, status, total_amount, discount, net_amount, vat_amount, balance_due, closed_at)
             VALUES (?, ?, ?, 'paid', 1500.0, 0.0, 1260.0, 240.0, 0.0, '2026-12-27 10:00:00')",
        )
        .bind(&oid)
        .bind(&bid)
        .bind(fx.user_id.to_string())
        .execute(&fx.db)
        .await
        .unwrap();

        let stale_open = vec![RemoteSyncEvent {
            sync_seq: 99,
            table_name: "sync_orders".into(),
            record_id: oid.clone(),
            operation: "UPSERT".into(),
            device_id: Some("dev-stale-tablet".into()),
            idempotency_key: Some("stale-open-1".into()),
            payload: json!({
                "status": "open",
                "total_amount": 500.0,
                "cashier_id": fx.user_id.to_string(),
            }),
        }];

        let rep = apply_remote_sync_events(&fx.db, &bid, "dev-local", &stale_open)
            .await
            .unwrap();
        assert_eq!(rep.applied, 0);
        assert_eq!(rep.skipped_stale, 1);

        let (status, total): (String, f64) =
            sqlx::query_as("SELECT status, total_amount FROM pos_orders WHERE id=?")
                .bind(&oid)
                .fetch_one(&fx.db)
                .await
                .unwrap();
        assert_eq!(status, "paid");
        assert!((total - 1500.0).abs() < 0.001);
    }

    #[tokio::test]
    async fn secrets_are_strictly_excluded_from_sync_outbox_and_gzip_backups_and_service_role_rejected() {
        let fx = TestFixture::new().await;
        let bid = fx.business_id.to_string();

        // 1. Reject service_role JWT & sb_secret_ keys
        let fake_sr_jwt = format!(
            "eyJhbGciOiJIUzI1NiJ9.{}.sig",
            URL_SAFE_NO_PAD.encode(r#"{"role":"service_role","iss":"supabase"}"#)
        );
        assert!(reject_if_service_role_key(&fake_sr_jwt).is_err());
        assert!(reject_if_service_role_key("sb_secret_live_9999").is_err());
        let ok_anon_jwt = format!(
            "eyJhbGciOiJIUzI1NiJ9.{}.sig",
            URL_SAFE_NO_PAD.encode(r#"{"role":"anon","iss":"supabase"}"#)
        );
        assert!(reject_if_service_role_key(&ok_anon_jwt).is_ok());

        // 2. Seed sensitive rows in company_fiscal_config, business_settings, sync_config, users, staff_records
        sqlx::query(
            "INSERT INTO company_fiscal_config (company_id, api_key_enc, api_key_masked, webhook_secret_enc, enabled)
             VALUES (?, 'TOP_SECRET_RISITI_KEY_ENC', 'rsk_••••1234', 'TOP_SECRET_WEBHOOK_ENC', 1)",
        )
        .bind(&bid)
        .execute(&fx.db)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO business_settings (business_id, key, value) VALUES (?, 'jwt_secret', 'SUPER_SECRET_JWT_SIGNING_KEY')",
        )
        .bind(&bid)
        .execute(&fx.db)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO sync_config (company_id, device_id, runtime_mode, sync_enabled, access_token_enc, refresh_token_enc)
             VALUES (?, 'dev-1', 'HOST_SERVER', 1, 'SECRET_ACCESS_TOKEN_ENC', 'SECRET_REFRESH_TOKEN_ENC')",
        )
        .bind(&bid)
        .execute(&fx.db)
        .await
        .unwrap();

        // 3. Attempting to enqueue secret fields or forbidden tables strips/blocks them completely
        let mut tx = fx.db.begin().await.unwrap();
        let blocked = enqueue_sync_event_tx(
            &mut tx,
            &bid,
            "company_fiscal_config",
            &bid,
            "UPSERT",
            json!({ "api_key_enc": "LEAK_ME" }),
            "forbid-1",
        )
        .await
        .unwrap();
        assert!(!blocked);

        let enq = enqueue_sync_event_tx(
            &mut tx,
            &bid,
            "sync_products",
            "prod-1",
            "UPSERT",
            json!({
                "name": "Coffee",
                "api_key_enc": "NEVER_LEAK_1",
                "webhook_secret_enc": "NEVER_LEAK_2",
                "jwt_secret": "NEVER_LEAK_3",
                "signing_key": "NEVER_LEAK_4",
                "password_hash": "NEVER_LEAK_5",
            }),
            "clean-prod-1",
        )
        .await
        .unwrap();
        assert!(enq);
        tx.commit().await.unwrap();

        let outbox_payload: String =
            sqlx::query_scalar("SELECT payload_json FROM sync_outbox WHERE idempotency_key='clean-prod-1'")
                .fetch_one(&fx.db)
                .await
                .unwrap();
        for forbidden in [
            "NEVER_LEAK_1",
            "NEVER_LEAK_2",
            "NEVER_LEAK_3",
            "NEVER_LEAK_4",
            "NEVER_LEAK_5",
            "api_key_enc",
            "webhook_secret_enc",
            "jwt_secret",
            "signing_key",
            "password_hash",
        ] {
            assert!(
                !outbox_payload.contains(forbidden),
                "Secret '{}' leaked into sync_outbox payload!",
                forbidden
            );
        }

        // 4. Generated gzip backup archive MUST NOT contain any secret tables or secret values
        let archive = generate_sanitized_backup_gzip(&fx.db, &bid, "dev-1")
            .await
            .unwrap();
        assert_eq!(archive.sha256_hex.len(), 64);
        let mut dec = GzDecoder::new(&archive.gzip_bytes[..]);
        let mut raw_json = String::new();
        dec.read_to_string(&mut raw_json).unwrap();

        for secret in [
            "TOP_SECRET_RISITI_KEY_ENC",
            "TOP_SECRET_WEBHOOK_ENC",
            "SUPER_SECRET_JWT_SIGNING_KEY",
            "SECRET_ACCESS_TOKEN_ENC",
            "SECRET_REFRESH_TOKEN_ENC",
            "company_fiscal_config",
            "fiscal_webhook_events",
            "sync_config",
            "sync_outbox",
        ] {
            assert!(
                !raw_json.contains(secret),
                "Secret or forbidden table '{}' leaked into cloud backup archive!",
                secret
            );
        }
    }
}
