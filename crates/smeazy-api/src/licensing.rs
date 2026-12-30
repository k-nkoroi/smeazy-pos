//! Company-Scoped Offline-First Licensing Routes, Axum HTTP 402 Lockout Middleware,
//! Onboard Activation, Offline Token Renewal, and Silent 12-Hour Background Heartbeat.

use axum::{
    extract::{Request, State},
    http::{HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use chrono::{Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use smeazy_common::{
    licensing::{
        derive_company_hash, evaluate_license_state_ext, is_dev_license_bypass_enabled,
        is_valid_license_key_format, mask_license_key, normalize_license_key, parse_utc_timestamp,
        resolve_cycle_info, verify_certificate, LicenseLifecycleStatus, DEFAULT_GRACE_HOURS,
        DEFAULT_LICENSE_API_URL, LICENSE_PORTAL_URL, LICENSE_SUPPORT_EMAIL,
    },
    middleware::{extract_verified_business_id, require_auth, AuthState},
    ApiError, ApiResponse,
};
use smeazy_domain::TenantContext;
use smeazy_iam::{
    models::{ActivatedLicenseInput, AuthResponse, RegisterRequest},
    service::IamService,
};
use sqlx::SqlitePool;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct LicenseApiState {
    pub db: SqlitePool,
    pub iam: Arc<IamService>,
    pub auth: AuthState,
    pub http: reqwest::Client,
    pub license_api_url: String,
}

impl LicenseApiState {
    pub fn new(db: SqlitePool, iam: Arc<IamService>, auth: AuthState) -> Self {
        let license_api_url = std::env::var("LICENSE_API_URL")
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_LICENSE_API_URL.to_string());

        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Self {
            db,
            iam,
            auth,
            http,
            license_api_url,
        }
    }
}

#[derive(Debug, Clone, sqlx::FromRow)]
#[allow(dead_code)]
struct CompanyLicenseRow {
    pub company_id: String,
    pub license_id: String,
    pub license_number_masked: String,
    pub license_number_stored: String,
    pub anon_company_id: String,
    pub company_hash: String,
    pub plan_code: String,
    pub cycle_code: String,
    pub renewal_cycle_months: Option<i64>,
    pub is_lifetime: i64,
    pub activation_date: String,
    pub renewal_date: String,
    pub grace_deadline_at: String,
    pub grace_hours: i64,
    pub status: String,
    pub cert_version: i64,
    pub signed_certificate: String,
    pub last_seen_utc: String,
    pub last_verified_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LicenseStatusResponse {
    pub status: String,
    pub license_number_masked: Option<String>,
    pub license_number: Option<String>,
    pub anon_company_id: Option<String>,
    pub plan_code: Option<String>,
    pub cycle_code: Option<String>,
    pub renewal_cycle_months: Option<i64>,
    pub is_lifetime: bool,
    pub activation_date: Option<String>,
    pub renewal_date: Option<String>,
    pub grace_deadline_at: Option<String>,
    pub grace_hours: i64,
    pub seconds_until_disconnect: i64,
    pub days_until_renewal: i64,
    pub cert_version: i64,
    pub last_verified_at: Option<String>,
    pub server_time_utc: String,
    pub clock_rollback_warning: bool,
    pub is_legacy_unlicensed: bool,
    pub support_email: String,
    pub portal_url: String,
}

/// Accepts both flat WordPress REST JSON (`{ certificate, ... }` / `{ code, message }`)
/// and wrapped `{ data: { certificate }, error: { code, message } }` payloads cleanly.
#[derive(Debug, Deserialize)]
struct RemoteActivateResp {
    certificate: Option<String>,
    #[allow(dead_code)]
    license_id: Option<String>,
    code: Option<String>,
    message: Option<String>,
    data: Option<RemoteActivateData>,
    error: Option<RemoteErrorBody>,
}

impl RemoteActivateResp {
    fn extract_certificate(self) -> Option<String> {
        self.certificate.or_else(|| self.data.map(|d| d.certificate))
    }
    fn extract_error_code(&self) -> Option<&str> {
        self.error
            .as_ref()
            .and_then(|e| e.code.as_deref())
            .or(self.code.as_deref())
    }
    fn extract_error_message(&self) -> Option<String> {
        self.error
            .as_ref()
            .and_then(|e| e.message.clone())
            .or_else(|| self.message.clone())
    }
}

#[derive(Debug, Deserialize)]
struct RemoteErrorBody {
    code: Option<String>,
    message: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RemoteActivateData {
    certificate: String,
    #[allow(dead_code)]
    license_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ApplyOfflineTokenReq {
    pub token: String,
}

#[derive(Debug, Deserialize)]
pub struct ActivateExistingReq {
    pub license_key: String,
}

pub fn licensing_routes(state: LicenseApiState) -> Router {
    let public_onboarding = Router::new()
        .route("/auth/register", post(register_with_license))
        .route("/auth/onboard/business", post(register_with_license))
        .with_state(state.clone());

    let protected_license = Router::new()
        .route("/license/status", get(get_license_status))
        .route("/license/refresh", post(refresh_license))
        .route("/license/apply-token", post(apply_offline_token))
        .route("/license/activate-existing", post(activate_existing_company))
        .route_layer(middleware::from_fn_with_state(state.auth.clone(), require_auth))
        .with_state(state);

    Router::new().merge(public_onboarding).merge(protected_license)
}

/// Compute `max(last_seen_utc, latest pos_orders.opened_at, latest audit_logs.created_at)`
/// so winding the PC system clock backward cannot bypass offline expiry.
async fn compute_max_known_utc(db: &SqlitePool, company_id: &str, stored_last_seen: &str) -> chrono::DateTime<Utc> {
    let mut max_dt = parse_utc_timestamp(stored_last_seen).unwrap_or_else(|_| Utc::now());

    let latest_order: Option<String> = sqlx::query_scalar(
        "SELECT MAX(opened_at) FROM pos_orders WHERE business_id = ?",
    )
    .bind(company_id)
    .fetch_optional(db)
    .await
    .ok()
    .flatten();
    if let Some(ref ts) = latest_order {
        if let Ok(dt) = parse_utc_timestamp(ts) {
            if dt > max_dt {
                max_dt = dt;
            }
        }
    }

    let latest_audit: Option<String> = sqlx::query_scalar(
        "SELECT MAX(created_at) FROM audit_logs WHERE business_id = ?",
    )
    .bind(company_id)
    .fetch_optional(db)
    .await
    .ok()
    .flatten();
    if let Some(ref ts) = latest_audit {
        if let Ok(dt) = parse_utc_timestamp(ts) {
            if dt > max_dt {
                max_dt = dt;
            }
        }
    }

    max_dt
}

/// Evaluate the live license record for `company_id`, update `last_seen_utc` & transitioned status
/// in SQLite, and return the full response payload.
async fn evaluate_and_sync_company_license(
    db: &SqlitePool,
    company_id: &str,
    include_plain_key: bool,
) -> Result<(LicenseLifecycleStatus, LicenseStatusResponse), ApiError> {
    let now_utc = Utc::now();
    let now_iso = now_utc.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);

    let row = sqlx::query_as::<_, CompanyLicenseRow>(
        "SELECT * FROM company_licenses WHERE company_id = ? LIMIT 1",
    )
    .bind(company_id)
    .fetch_optional(db)
    .await
    .map_err(ApiError::from)?;

    let Some(lic) = row else {
        let status = if is_dev_license_bypass_enabled() {
            LicenseLifecycleStatus::Active
        } else {
            LicenseLifecycleStatus::Unlicensed
        };
        return Ok((
            status,
            LicenseStatusResponse {
                status: status.as_str().to_string(),
                license_number_masked: None,
                license_number: None,
                anon_company_id: None,
                plan_code: None,
                cycle_code: None,
                renewal_cycle_months: None,
                is_lifetime: false,
                activation_date: None,
                renewal_date: None,
                grace_deadline_at: None,
                grace_hours: DEFAULT_GRACE_HOURS,
                seconds_until_disconnect: 0,
                days_until_renewal: 0,
                cert_version: 0,
                last_verified_at: None,
                server_time_utc: now_iso,
                clock_rollback_warning: false,
                is_legacy_unlicensed: status == LicenseLifecycleStatus::Unlicensed,
                support_email: LICENSE_SUPPORT_EMAIL.to_string(),
                portal_url: LICENSE_PORTAL_URL.to_string(),
            },
        ));
    };

    let is_lifetime = lic.is_lifetime != 0 || lic.cycle_code.eq_ignore_ascii_case("lifetime");
    let renewal_dt = if is_lifetime {
        None
    } else {
        Some(
            parse_utc_timestamp(&lic.renewal_date).map_err(|e| {
                ApiError::internal(format!("Corrupt renewal_date in company_licenses: {}", e))
            })?,
        )
    };
    let max_known = compute_max_known_utc(db, company_id, &lic.last_seen_utc).await;
    let eval = evaluate_license_state_ext(
        &lic.status,
        is_lifetime,
        renewal_dt,
        lic.grace_hours,
        now_utc,
        max_known,
    );

    let next_last_seen = eval
        .updated_last_seen_utc
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let next_status_str = eval.status.as_str();
    let grace_deadline_opt = eval
        .grace_deadline_at
        .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
    let grace_deadline_db = grace_deadline_opt.clone().unwrap_or_default();

    // Persist monotonic watermark and any lifecycle transition (ACTIVE -> EXPIRED_GRACE -> DISCONNECTED)
    if next_status_str != lic.status || next_last_seen != lic.last_seen_utc {
        let _ = sqlx::query(
            "UPDATE company_licenses SET status = ?, grace_deadline_at = ?, last_seen_utc = ?, updated_at = datetime('now') WHERE company_id = ?",
        )
        .bind(next_status_str)
        .bind(&grace_deadline_db)
        .bind(&next_last_seen)
        .bind(company_id)
        .execute(db)
        .await;

        let _ = sqlx::query("UPDATE businesses SET license_status = ? WHERE id = ?")
            .bind(next_status_str)
            .bind(company_id)
            .execute(db)
            .await;
    }

    let resp = LicenseStatusResponse {
        status: next_status_str.to_string(),
        license_number_masked: Some(lic.license_number_masked),
        license_number: if include_plain_key {
            Some(lic.license_number_stored)
        } else {
            None
        },
        anon_company_id: Some(lic.anon_company_id),
        plan_code: Some(lic.plan_code),
        cycle_code: Some(if is_lifetime {
            "lifetime".to_string()
        } else if lic.cycle_code.trim().is_empty() {
            "annual".to_string()
        } else {
            lic.cycle_code
        }),
        renewal_cycle_months: if is_lifetime { None } else { lic.renewal_cycle_months.or(Some(12)) },
        is_lifetime,
        activation_date: Some(lic.activation_date),
        renewal_date: if is_lifetime || lic.renewal_date.trim().is_empty() {
            None
        } else {
            Some(lic.renewal_date)
        },
        grace_deadline_at: grace_deadline_opt,
        grace_hours: lic.grace_hours,
        seconds_until_disconnect: eval.seconds_until_disconnect,
        days_until_renewal: eval.days_until_renewal,
        cert_version: lic.cert_version,
        last_verified_at: lic.last_verified_at,
        server_time_utc: now_iso,
        clock_rollback_warning: eval.clock_rollback_warning,
        is_legacy_unlicensed: false,
        support_email: LICENSE_SUPPORT_EMAIL.to_string(),
        portal_url: LICENSE_PORTAL_URL.to_string(),
    };

    Ok((eval.status, resp))
}

/// Call `POST {LICENSE_API_URL}/wp-json/smeazy-licensing/v1/licenses/activate` and verify
/// the Ed25519 `SMZCERT1` signature locally (preserving backdated beta activation/renewal dates verbatim).
async fn call_remote_activate(
    state: &LicenseApiState,
    raw_license_key: &str,
    company_hash: &str,
) -> Result<ActivatedLicenseInput, ApiError> {
    let normalized = normalize_license_key(raw_license_key);
    if !is_valid_license_key_format(&normalized) {
        return Err(ApiError::bad_request(
            "Invalid License Number format. Expected SMZ-XXXX-XXXX-XXXX-XXXX (issued at smeazy.structellect.co.ke).",
        ));
    }

    let endpoint = format!("{}/wp-json/smeazy-licensing/v1/licenses/activate", state.license_api_url);
    let resp = state
        .http
        .post(&endpoint)
        .json(&json!({
            "license_key": normalized,
            "company_hash": company_hash,
            "app_version": env!("CARGO_PKG_VERSION"),
        }))
        .send()
        .await
        .map_err(|e| {
            tracing::warn!("License activation network error ({}): {}", endpoint, e);
            ApiError {
                status: StatusCode::BAD_GATEWAY,
                code: "LICENSE_SERVER_UNREACHABLE",
                message: format!(
                    "Could not reach the SMEazy Licensing Server ({}). An internet connection is required once during initial company registration. For help, contact {}.",
                    state.license_api_url, LICENSE_SUPPORT_EMAIL
                ),
            }
        })?;

    let status = resp.status();
    let parsed: RemoteActivateResp = resp.json().await.map_err(|_| {
        ApiError::internal("Invalid response received from SMEazy Licensing Server")
    })?;

    if !status.is_success() {
        let code = parsed
            .extract_error_code()
            .unwrap_or("LICENSE_ACTIVATION_FAILED");
        let msg = parsed
            .extract_error_message()
            .unwrap_or_else(|| format!("License activation failed (HTTP {})", status.as_u16()));

        return Err(match (status, code) {
            (StatusCode::CONFLICT, _) => ApiError::conflict(msg),
            (StatusCode::FORBIDDEN, _) => ApiError::forbidden(msg),
            (StatusCode::NOT_FOUND, _) => ApiError::not_found(msg),
            _ => ApiError::bad_request(msg),
        });
    }

    let cert_str = parsed
        .extract_certificate()
        .ok_or_else(|| ApiError::internal("Licensing server response missing signed certificate"))?;

    // Cryptographically verify the Ed25519 signature BEFORE accepting or committing anything!
    let verified = verify_certificate(&cert_str).map_err(|e| {
        ApiError::forbidden(format!(
            "License certificate cryptographic verification failed: {}",
            e
        ))
    })?;

    let (cycle_code, renewal_cycle_months, is_lifetime) = resolve_cycle_info(&verified);
    let renewal_dt = if is_lifetime {
        None
    } else {
        let ren_str = verified
            .renewal_at
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| ApiError::internal("Non-lifetime signed cert missing renewal_at"))?;
        Some(
            parse_utc_timestamp(ren_str)
                .map_err(|e| ApiError::internal(format!("Invalid renewal_at in signed cert: {}", e)))?,
        )
    };
    let grace_hours = if verified.grace_hours > 0 {
        verified.grace_hours
    } else {
        DEFAULT_GRACE_HOURS
    };
    let now_utc = Utc::now();
    // Evaluate true effective status immediately (crucial for backdated beta licenses!)
    let eval = evaluate_license_state_ext(
        &verified.status,
        is_lifetime,
        renewal_dt,
        grace_hours,
        now_utc,
        now_utc,
    );
    let grace_deadline = eval
        .grace_deadline_at
        .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .unwrap_or_default();
    let now_iso = now_utc.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);

    Ok(ActivatedLicenseInput {
        license_id: verified.license_id,
        license_number_masked: if verified.license_key_masked.is_empty() {
            mask_license_key(&normalized)
        } else {
            verified.license_key_masked
        },
        license_number_stored: normalized,
        anon_company_id: verified.anon_company_id,
        company_hash: company_hash.to_string(),
        plan_code: verified.plan_code,
        cycle_code,
        renewal_cycle_months,
        is_lifetime,
        activation_date: verified.activated_at,
        renewal_date: if is_lifetime {
            String::new()
        } else {
            verified.renewal_at.unwrap_or_default()
        },
        grace_deadline_at: grace_deadline,
        grace_hours,
        status: eval.status.as_str().to_string(),
        cert_version: verified.cert_version,
        signed_certificate: cert_str,
        last_seen_utc: now_iso.clone(),
        last_verified_at: now_iso,
    })
}

/// `POST /auth/register` and alias `POST /auth/onboard/business`.
/// Validates & activates the serialized License Number with Ed25519 signature verification
/// before committing the new company + owner + `company_licenses` row atomically.
pub async fn register_with_license(
    State(state): State<LicenseApiState>,
    Json(req): Json<RegisterRequest>,
) -> Result<(StatusCode, Json<ApiResponse<AuthResponse>>), ApiError> {
    // 1. Validate local registration inputs & email/username uniqueness BEFORE touching remote server
    state.iam.validate_register_preconditions(&req).await?;

    let license_key = req
        .license_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let activated = match license_key {
        Some(key) => {
            let stable_seed = Uuid::new_v4().to_string();
            let company_hash = derive_company_hash(
                &req.business_name,
                req.registration_no.as_deref(),
                &stable_seed,
            );
            Some(call_remote_activate(&state, key, &company_hash).await?)
        }
        None if is_dev_license_bypass_enabled() => {
            tracing::warn!("DEV ONLY: SMEAZY_LICENSE_BYPASS=true active — registering company without license key");
            None
        }
        None => {
            return Err(ApiError::bad_request(
                "A valid SMEazy POS License Number (SMZ-XXXX-XXXX-XXXX-XXXX) is required to register a new company. Find your License Number at https://smeazy.structellect.co.ke.",
            ));
        }
    };

    let res = state
        .iam
        .register_with_license(req, activated.clone())
        .await?;

    if let Some(ref biz) = res.business {
        smeazy_common::audit::audit(
            &state.db,
            smeazy_common::audit::AuditEntry::new(
                &biz.id,
                "auth.register",
                "auth",
                format!(
                    "Registered business '{}' with owner {}",
                    biz.name, res.user.username
                ),
            )
            .actor(res.user.id.clone())
            .entity(&biz.id, biz.name.clone()),
        )
        .await;

        if let Some(ref lic) = activated {
            smeazy_common::audit::audit(
                &state.db,
                smeazy_common::audit::AuditEntry::new(
                    &biz.id,
                    "license.activated",
                    "license",
                    format!(
                        "Activated SMEazy POS license {} (renews {})",
                        lic.license_number_masked, lic.renewal_date
                    ),
                )
                .actor(res.user.id.clone())
                .entity(&biz.id, lic.license_number_masked.clone())
                .meta(&json!({
                    "anon_company_id": lic.anon_company_id,
                    "activation_date": lic.activation_date,
                    "renewal_date": lic.renewal_date,
                    "cert_version": lic.cert_version,
                })),
            )
            .await;
        }
    }

    Ok(ApiResponse::created(res))
}

/// `GET /license/status` — always accessible even when `DISCONNECTED`.
pub async fn get_license_status(
    State(state): State<LicenseApiState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<LicenseStatusResponse>>), ApiError> {
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();
    let include_plain = smeazy_common::roles::is_manager_or_admin(&ctx);
    let (_st, resp) = evaluate_and_sync_company_license(&state.db, &bid, include_plain).await?;
    Ok(ApiResponse::ok(resp))
}

/// Persist a verified Ed25519 certificate update into `company_licenses` + `businesses`.
async fn persist_verified_certificate_update(
    db: &SqlitePool,
    company_id: &str,
    cert_str: &str,
    verified: &smeazy_common::licensing::SignedLicensePayload,
    from_online_refresh: bool,
) -> Result<(), ApiError> {
    let (cycle_code, renewal_cycle_months, is_lifetime) = resolve_cycle_info(verified);
    let grace_hours = if verified.grace_hours > 0 {
        verified.grace_hours
    } else {
        DEFAULT_GRACE_HOURS
    };
    let (renewal_db, renewal_biz_opt, grace_deadline_db) = if is_lifetime {
        (String::new(), None::<String>, String::new())
    } else {
        let ren_str = verified
            .renewal_at
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| ApiError::bad_request("Non-lifetime certificate missing renewal_at"))?;
        let renewal_dt = parse_utc_timestamp(ren_str)
            .map_err(|e| ApiError::bad_request(format!("Invalid renewal_at: {}", e)))?;
        let grace_iso = (renewal_dt + Duration::hours(grace_hours))
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        (ren_str.to_string(), Some(ren_str.to_string()), grace_iso)
    };
    let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);

    let mut tx = db.begin().await.map_err(ApiError::from)?;
    if from_online_refresh {
        sqlx::query(
            "UPDATE company_licenses
             SET status = ?, cycle_code = ?, renewal_cycle_months = ?, is_lifetime = ?,
                 activation_date = ?, renewal_date = ?, grace_deadline_at = ?,
                 grace_hours = ?, cert_version = ?, signed_certificate = ?,
                 last_verified_at = ?, last_seen_utc = CASE WHEN last_seen_utc < ? THEN ? ELSE last_seen_utc END,
                 updated_at = datetime('now')
             WHERE company_id = ?",
        )
        .bind(&verified.status)
        .bind(&cycle_code)
        .bind(renewal_cycle_months)
        .bind(if is_lifetime { 1i64 } else { 0i64 })
        .bind(&verified.activated_at)
        .bind(&renewal_db)
        .bind(&grace_deadline_db)
        .bind(grace_hours)
        .bind(verified.cert_version)
        .bind(cert_str)
        .bind(&now_iso)
        .bind(&now_iso)
        .bind(&now_iso)
        .bind(company_id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;
    } else {
        sqlx::query(
            "UPDATE company_licenses
             SET status = ?, cycle_code = ?, renewal_cycle_months = ?, is_lifetime = ?,
                 activation_date = ?, renewal_date = ?, grace_deadline_at = ?,
                 grace_hours = ?, cert_version = ?, signed_certificate = ?,
                 last_seen_utc = CASE WHEN last_seen_utc < ? THEN ? ELSE last_seen_utc END,
                 updated_at = datetime('now')
             WHERE company_id = ?",
        )
        .bind(&verified.status)
        .bind(&cycle_code)
        .bind(renewal_cycle_months)
        .bind(if is_lifetime { 1i64 } else { 0i64 })
        .bind(&verified.activated_at)
        .bind(&renewal_db)
        .bind(&grace_deadline_db)
        .bind(grace_hours)
        .bind(verified.cert_version)
        .bind(cert_str)
        .bind(&now_iso)
        .bind(&now_iso)
        .bind(company_id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;
    }

    sqlx::query(
        "UPDATE businesses SET license_status = ?, license_activation_date = ?, license_renewal_date = ? WHERE id = ?",
    )
    .bind(&verified.status)
    .bind(&verified.activated_at)
    .bind(&renewal_biz_opt)
    .bind(company_id)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::from)?;

    tx.commit().await.map_err(ApiError::from)?;
    Ok(())
}

/// Core online refresh helper used by both `POST /license/refresh` and the silent background heartbeat.
async fn refresh_company_license_online(
    state: &LicenseApiState,
    company_id: &str,
) -> Result<bool, ApiError> {
    let lic = sqlx::query_as::<_, CompanyLicenseRow>(
        "SELECT * FROM company_licenses WHERE company_id = ? LIMIT 1",
    )
    .bind(company_id)
    .fetch_optional(&state.db)
    .await
    .map_err(ApiError::from)?
    .ok_or_else(|| ApiError::not_found("No license record found for this company"))?;

    let endpoint = format!("{}/wp-json/smeazy-licensing/v1/licenses/status", state.license_api_url);
    let resp = state
        .http
        .post(&endpoint)
        .json(&json!({
            "license_id": lic.license_id,
            "anon_company_id": lic.anon_company_id,
            "cert_version": lic.cert_version,
        }))
        .send()
        .await
        .map_err(|_| {
            ApiError {
                status: StatusCode::BAD_GATEWAY,
                code: "LICENSE_SERVER_UNREACHABLE",
                message: format!(
                    "Unable to reach {} while offline. You can paste an Offline Renewal Code from your account instead.",
                    state.license_api_url
                ),
            }
        })?;

    if !resp.status().is_success() {
        return Err(ApiError::bad_request(format!(
            "Licensing server returned HTTP {}",
            resp.status().as_u16()
        )));
    }

    let parsed: RemoteActivateResp = resp
        .json()
        .await
        .map_err(|_| ApiError::internal("Invalid status response from licensing server"))?;
    let cert_str = parsed
        .extract_certificate()
        .ok_or_else(|| ApiError::internal("Missing signed certificate in refresh response"))?;

    let verified = verify_certificate(&cert_str)
        .map_err(|e| ApiError::forbidden(format!("Refreshed certificate failed Ed25519 check: {}", e)))?;

    if verified.anon_company_id != lic.anon_company_id {
        return Err(ApiError::forbidden(
            "Refreshed certificate belongs to a different company identifier",
        ));
    }

    let (_, _, new_is_lifetime) = resolve_cycle_info(&verified);
    let new_ren_str = verified.renewal_at.as_deref().unwrap_or("");
    let changed = verified.cert_version > lic.cert_version
        || new_ren_str != lic.renewal_date
        || new_is_lifetime != (lic.is_lifetime != 0)
        || verified.status != lic.status;

    if verified.cert_version >= lic.cert_version {
        persist_verified_certificate_update(&state.db, company_id, &cert_str, &verified, true).await?;
    }

    Ok(changed)
}

/// `POST /license/refresh` — pulls latest signed Ed25519 certificate online if available.
pub async fn refresh_license(
    State(state): State<LicenseApiState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<LicenseStatusResponse>>), ApiError> {
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();

    let updated = refresh_company_license_online(&state, &bid).await?;
    let include_plain = smeazy_common::roles::is_manager_or_admin(&ctx);
    let (_st, resp) = evaluate_and_sync_company_license(&state.db, &bid, include_plain).await?;

    if updated {
        smeazy_common::audit::audit(
            &state.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "license.refreshed",
                "license",
                format!(
                    "Refreshed SMEazy POS license online (status: {}, renews: {})",
                    resp.status,
                    resp.renewal_date.as_deref().unwrap_or("-")
                ),
            )
            .actor(ctx.user_id.to_string()),
        )
        .await;
    }

    Ok(ApiResponse::ok(resp))
}

/// `POST /license/apply-token` — applies a pasted offline `SMZCERT1...` renewal token completely offline.
pub async fn apply_offline_token(
    State(state): State<LicenseApiState>,
    Extension(ctx): Extension<TenantContext>,
    Json(req): Json<ApplyOfflineTokenReq>,
) -> Result<(StatusCode, Json<ApiResponse<LicenseStatusResponse>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden(
            "Only Cashiers, Admins, or Owners can apply an offline renewal certificate",
        ));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();

    let lic = sqlx::query_as::<_, CompanyLicenseRow>(
        "SELECT * FROM company_licenses WHERE company_id = ? LIMIT 1",
    )
    .bind(&bid)
    .fetch_optional(&state.db)
    .await
    .map_err(ApiError::from)?
    .ok_or_else(|| {
        ApiError::bad_request("Activate a License Number first before applying an offline renewal token")
    })?;

    let token_clean = req.token.trim();
    let verified = verify_certificate(token_clean).map_err(|e| {
        ApiError::bad_request(format!(
            "Offline renewal code could not be verified: {}",
            e
        ))
    })?;

    if verified.anon_company_id != lic.anon_company_id {
        return Err(ApiError::forbidden(
            "This offline renewal token belongs to a different company and cannot be applied here.",
        ));
    }

    let (_, _, new_is_lifetime) = resolve_cycle_info(&verified);
    if !new_is_lifetime {
        let current_ren = parse_utc_timestamp(&lic.renewal_date).unwrap_or_else(|_| Utc::now());
        let new_ren_str = verified
            .renewal_at
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| ApiError::bad_request("Renewal certificate missing renewal_at"))?;
        let new_ren = parse_utc_timestamp(new_ren_str)
            .map_err(|e| ApiError::bad_request(format!("Invalid renewal_at in token: {}", e)))?;

        if verified.cert_version <= lic.cert_version && new_ren <= current_ren {
            return Err(ApiError::bad_request(
                "This renewal certificate is not newer than the license already installed.",
            ));
        }
    } else if verified.cert_version <= lic.cert_version && lic.is_lifetime != 0 {
        return Err(ApiError::bad_request(
            "This lifetime certificate is not newer than the license already installed.",
        ));
    }

    persist_verified_certificate_update(&state.db, &bid, token_clean, &verified, false).await?;

    let (_st, resp) = evaluate_and_sync_company_license(&state.db, &bid, true).await?;

    let ren_display = if new_is_lifetime {
        "Never (Lifetime)".to_string()
    } else {
        verified.renewal_at.clone().unwrap_or_default()
    };

    smeazy_common::audit::audit(
        &state.db,
        smeazy_common::audit::AuditEntry::new(
            &bid,
            "license.offline_token_applied",
            "license",
            format!(
                "Applied offline renewal certificate v{} (new renewal date: {})",
                verified.cert_version, ren_display
            ),
        )
        .actor(ctx.user_id.to_string())
        .meta(&json!({
            "cert_version": verified.cert_version,
            "renewal_date": verified.renewal_at,
            "is_lifetime": new_is_lifetime,
        })),
    )
    .await;

    Ok(ApiResponse::ok(resp))
}

/// `POST /license/activate-existing` — Admin/Owner upgrade path for pre-existing unlicensed legacy databases.
pub async fn activate_existing_company(
    State(state): State<LicenseApiState>,
    Extension(ctx): Extension<TenantContext>,
    Json(req): Json<ActivateExistingReq>,
) -> Result<(StatusCode, Json<ApiResponse<LicenseStatusResponse>>), ApiError> {
    if !smeazy_common::roles::is_admin(&ctx) {
        return Err(ApiError::forbidden(
            "Only Business Owners or Admin Staff can activate a license on an existing company",
        ));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();

    let biz = state.iam.get_business(&bid).await?;
    let company_hash = derive_company_hash(&biz.name, biz.registration_no.as_deref(), &bid);
    let activated = call_remote_activate(&state, &req.license_key, &company_hash).await?;

    let mut tx = state.db.begin().await.map_err(ApiError::from)?;
    sqlx::query(
        "INSERT OR REPLACE INTO company_licenses (
            company_id, license_id, license_number_masked, license_number_stored,
            anon_company_id, company_hash, plan_code, cycle_code, renewal_cycle_months, is_lifetime,
            activation_date, renewal_date, grace_deadline_at, grace_hours, status, cert_version,
            signed_certificate, last_seen_utc, last_verified_at, updated_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))",
    )
    .bind(&bid)
    .bind(&activated.license_id)
    .bind(&activated.license_number_masked)
    .bind(&activated.license_number_stored)
    .bind(&activated.anon_company_id)
    .bind(&activated.company_hash)
    .bind(&activated.plan_code)
    .bind(&activated.cycle_code)
    .bind(activated.renewal_cycle_months)
    .bind(if activated.is_lifetime { 1i64 } else { 0i64 })
    .bind(&activated.activation_date)
    .bind(&activated.renewal_date)
    .bind(&activated.grace_deadline_at)
    .bind(activated.grace_hours)
    .bind(&activated.status)
    .bind(activated.cert_version)
    .bind(&activated.signed_certificate)
    .bind(&activated.last_seen_utc)
    .bind(&activated.last_verified_at)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::from)?;

    let biz_renewal_opt = if activated.is_lifetime || activated.renewal_date.trim().is_empty() {
        None::<String>
    } else {
        Some(activated.renewal_date.clone())
    };
    sqlx::query(
        "UPDATE businesses SET license_number_masked = ?, license_status = ?, license_activation_date = ?, license_renewal_date = ? WHERE id = ?",
    )
    .bind(&activated.license_number_masked)
    .bind(&activated.status)
    .bind(&activated.activation_date)
    .bind(&biz_renewal_opt)
    .bind(&bid)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::from)?;

    tx.commit().await.map_err(ApiError::from)?;

    smeazy_common::audit::audit(
        &state.db,
        smeazy_common::audit::AuditEntry::new(
            &bid,
            "license.activated_existing",
            "license",
            format!(
                "Activated SMEazy POS license {} on existing company (renews {})",
                activated.license_number_masked, activated.renewal_date
            ),
        )
        .actor(ctx.user_id.to_string()),
    )
    .await;

    let (_st, resp) = evaluate_and_sync_company_license(&state.db, &bid, true).await?;
    Ok(ApiResponse::ok(resp))
}

fn is_whitelisted_during_disconnect(method: &Method, path: &str) -> bool {
    if *method == Method::OPTIONS {
        return true;
    }
    if matches!(
        path,
        "/" | "/health"
            | "/discovery"
            | "/auth/login"
            | "/auth/pin-login"
            | "/auth/rfid-shift-tap"
            | "/auth/logout"
            | "/auth/register"
            | "/auth/onboard/business"
            | "/auth/me"
            | "/fiscal/digitax/webhook"
    ) {
        return true;
    }
    if path.starts_with("/license/") || path.starts_with("/internal/") {
        return true;
    }
    // Allow read-only metadata needed to render Settings -> License cleanly when DISCONNECTED
    if *method == Method::GET
        && matches!(
            path,
            "/settings" | "/auth/business" | "/auth/profile" | "/payment-config"
        )
    {
        return true;
    }
    false
}

/// Axum middleware enforcing offline-first company license state on every operational route.
/// - `ACTIVE` / `EXPIRED_GRACE`: allows request and injects `X-SMEazy-License-Status` header.
/// - `DISCONNECTED` / `SUSPENDED`: returns `HTTP 402 Payment Required` with renewal & support metadata.
pub async fn enforce_company_license(
    State(state): State<LicenseApiState>,
    req: Request,
    next: Next,
) -> Response {
    let method = req.method().clone();
    let path = req.uri().path().to_string();

    if is_whitelisted_during_disconnect(&method, &path) {
        return next.run(req).await;
    }

    let Some(business_id) =
        extract_verified_business_id(req.headers(), &state.auth.jwt_secret)
    else {
        // Unauthenticated requests fall through to route-level `require_auth` (401)
        return next.run(req).await;
    };

    match evaluate_and_sync_company_license(&state.db, &business_id, false).await {
        Ok((status, info)) => {
            if status.is_locked() {
                let code = if status == LicenseLifecycleStatus::Suspended {
                    "LICENSE_SUSPENDED"
                } else {
                    "LICENSE_DISCONNECTED"
                };
                let body = json!({
                    "success": false,
                    "code": code,
                    "status": info.status,
                    "renewal_date": info.renewal_date,
                    "grace_deadline_at": info.grace_deadline_at,
                    "support_email": LICENSE_SUPPORT_EMAIL,
                    "portal_url": LICENSE_PORTAL_URL,
                    "error": {
                        "code": code,
                        "message": format!(
                            "Your SMEazy POS license is {}. Please renew on your account at {} or contact {} for help.",
                            info.status, LICENSE_PORTAL_URL, LICENSE_SUPPORT_EMAIL
                        ),
                    }
                });
                let mut res = (StatusCode::PAYMENT_REQUIRED, Json(body)).into_response();
                if let Ok(hv) = HeaderValue::from_str(&info.status) {
                    res.headers_mut().insert("X-SMEazy-License-Status", hv);
                }
                return res;
            }

            let mut res = next.run(req).await;
            if let Ok(hv) = HeaderValue::from_str(&info.status) {
                res.headers_mut().insert("X-SMEazy-License-Status", hv);
            }
            res
        }
        Err(e) => {
            tracing::warn!("License middleware evaluation warning for {}: {}", business_id, e);
            next.run(req).await
        }
    }
}

/// Non-blocking silent background heartbeat: runs 30s after startup and every 12h thereafter.
/// Completely ignores network errors so offline venues never experience timeouts or error banners.
pub fn spawn_license_heartbeat_loop(state: LicenseApiState) {
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(12 * 3600));
        loop {
            interval.tick().await;
            let company_ids: Vec<String> =
                sqlx::query_scalar("SELECT company_id FROM company_licenses")
                    .fetch_all(&state.db)
                    .await
                    .unwrap_or_default();

            for cid in company_ids {
                // Always advance offline lifecycle / clock watermark even when offline
                let _ = evaluate_and_sync_company_license(&state.db, &cid, false).await;
                // Silently pull online renewal if internet happens to be reachable
                match refresh_company_license_online(&state, &cid).await {
                    Ok(true) => tracing::info!("Silent license heartbeat updated certificate for company {}", cid),
                    Ok(false) => {}
                    Err(_) => {} // Strictly silent when offline
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request as HttpRequest;
    use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
    use base64::Engine;
    use ed25519_dalek::{Signer, SigningKey};
    use smeazy_common::licensing::{SignedLicensePayload, CERT_PREFIX};
    use smeazy_common::test_support;
    use tower::ServiceExt;

    fn sign_test_cert(signing_key: &SigningKey, payload: &SignedLicensePayload) -> String {
        let json = serde_json::to_string(payload).unwrap();
        let payload_b64 = B64_URL.encode(json.as_bytes());
        let signing_input = format!("{}.{}", CERT_PREFIX, payload_b64);
        let sig = signing_key.sign(signing_input.as_bytes());
        format!("{}.{}", signing_input, B64_URL.encode(sig.to_bytes()))
    }

    async fn insert_company_license(
        db: &SqlitePool,
        company_id: &str,
        signing_key: &SigningKey,
        renewal_at: chrono::DateTime<Utc>,
        last_seen_utc: chrono::DateTime<Utc>,
        stored_status: &str,
    ) {
        let activated = renewal_at - Duration::days(365);
        let grace_deadline = renewal_at + Duration::hours(48);
        let payload = SignedLicensePayload {
            activated_at: activated.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            anon_company_id: "cmp_testcompany1".into(),
            cert_version: 1,
            cycle_code: Some("annual".into()),
            grace_hours: 48,
            is_lifetime: false,
            iss: "smeazy.structellect.co.ke".into(),
            issued_at: activated.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            license_id: Uuid::new_v4().to_string(),
            license_key_masked: "SMZ-7K4M-••••-••••-V5TN".into(),
            plan_code: "SMEAZY_POS_STANDARD".into(),
            product_slug: Some("smeazy-pos".into()),
            renewal_at: Some(renewal_at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)),
            status: stored_status.into(),
        };
        let cert = sign_test_cert(signing_key, &payload);

        sqlx::query(
            "INSERT OR REPLACE INTO company_licenses (
                company_id, license_id, license_number_masked, license_number_stored,
                anon_company_id, company_hash, plan_code, cycle_code, renewal_cycle_months, is_lifetime,
                activation_date, renewal_date, grace_deadline_at, grace_hours, status, cert_version,
                signed_certificate, last_seen_utc, last_verified_at
             ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(company_id)
        .bind(&payload.license_id)
        .bind(&payload.license_key_masked)
        .bind("SMZ-7K4M-9P2W-8X3Q-V5TN")
        .bind(&payload.anon_company_id)
        .bind("a".repeat(64))
        .bind(&payload.plan_code)
        .bind("annual")
        .bind(12_i64)
        .bind(0_i64)
        .bind(&payload.activated_at)
        .bind(payload.renewal_at.as_deref().unwrap_or(""))
        .bind(grace_deadline.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .bind(48_i64)
        .bind(stored_status)
        .bind(1_i64)
        .bind(&cert)
        .bind(last_seen_utc.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .bind(last_seen_utc.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .execute(db)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn middleware_enforces_active_grace_and_402_disconnected_while_whitelisting_license_routes() {
        let fx = test_support::TestFixture::new().await;
        let owner_id = fx.user_id.to_string();
        let tenant_id = fx.tenant_id.to_string();
        let business_id = fx.business_id.to_string();
        let jwt_secret = "test-jwt-secret-must-be-at-least-32-chars!!".to_string();
        let iam = Arc::new(IamService::new(fx.db.clone(), jwt_secret.clone()));
        let auth = AuthState { jwt_secret: Arc::new(jwt_secret.clone()) };
        let token = iam
            .issue_jwt(&owner_id, &tenant_id, Some(&business_id), "entrepreneur")
            .unwrap();

        let signing_key = SigningKey::from_bytes(&[9u8; 32]);
        std::env::set_var(
            "SMEAZY_LICENSE_PUBKEY_B64",
            B64_STD.encode(signing_key.verifying_key().to_bytes()),
        );

        let lic_state = LicenseApiState::new(fx.db.clone(), iam.clone(), auth.clone());
        let app = Router::new()
            .route("/pos/orders", get(|| async { (StatusCode::OK, "orders-ok") }))
            .merge(licensing_routes(lic_state.clone()))
            .layer(middleware::from_fn_with_state(lic_state.clone(), enforce_company_license));

        let now = Utc::now();

        // 1. ACTIVE (renews in +30 days) -> /pos/orders returns 200 OK with X-SMEazy-License-Status: ACTIVE
        insert_company_license(&fx.db, &business_id, &signing_key, now + Duration::days(30), now, "ACTIVE").await;
        let r1 = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .uri("/pos/orders")
                    .header("Authorization", format!("Bearer {}", token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r1.status(), StatusCode::OK);
        assert_eq!(r1.headers().get("X-SMEazy-License-Status").unwrap(), "ACTIVE");

        // 2. EXPIRED_GRACE (expired 12h ago, 36h remaining) -> /pos/orders STILL returns 200 OK with EXPIRED_GRACE
        insert_company_license(&fx.db, &business_id, &signing_key, now - Duration::hours(12), now, "ACTIVE").await;
        let r2 = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .uri("/pos/orders")
                    .header("Authorization", format!("Bearer {}", token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r2.status(), StatusCode::OK);
        assert_eq!(r2.headers().get("X-SMEazy-License-Status").unwrap(), "EXPIRED_GRACE");

        // 3. DISCONNECTED (expired 50h ago > 48h grace) -> /pos/orders BLOCKED with HTTP 402 Payment Required!
        insert_company_license(&fx.db, &business_id, &signing_key, now - Duration::hours(50), now, "ACTIVE").await;
        let r3 = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .uri("/pos/orders")
                    .header("Authorization", format!("Bearer {}", token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r3.status(), StatusCode::PAYMENT_REQUIRED);
        assert_eq!(r3.headers().get("X-SMEazy-License-Status").unwrap(), "DISCONNECTED");

        // 4. Whitelisted /license/status MUST remain 200 OK even when DISCONNECTED!
        let r4 = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .uri("/license/status")
                    .header("Authorization", format!("Bearer {}", token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r4.status(), StatusCode::OK);

        // 5. Apply Offline Renewal Token (+12 months ahead, cert_version = 2) -> restores ACTIVE immediately!
        let new_renewal = now + Duration::days(365);
        let renew_payload = SignedLicensePayload {
            activated_at: (now - Duration::days(365)).to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            anon_company_id: "cmp_testcompany1".into(),
            cert_version: 2,
            cycle_code: Some("annual".into()),
            grace_hours: 48,
            is_lifetime: false,
            iss: "smeazy.structellect.co.ke".into(),
            issued_at: now.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            license_id: Uuid::new_v4().to_string(),
            license_key_masked: "SMZ-7K4M-••••-••••-V5TN".into(),
            plan_code: "SMEAZY_POS_STANDARD".into(),
            product_slug: Some("smeazy-pos".into()),
            renewal_at: Some(new_renewal.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)),
            status: "ACTIVE".into(),
        };
        let offline_cert = sign_test_cert(&signing_key, &renew_payload);
        let r5 = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/license/apply-token")
                    .header("Authorization", format!("Bearer {}", token))
                    .header("Content-Type", "application/json")
                    .body(Body::from(json!({ "token": offline_cert }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r5.status(), StatusCode::OK);

        // 6. Operational route is unlocked again (200 OK, ACTIVE)!
        let r6 = app
            .oneshot(
                HttpRequest::builder()
                    .uri("/pos/orders")
                    .header("Authorization", format!("Bearer {}", token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r6.status(), StatusCode::OK);
        assert_eq!(r6.headers().get("X-SMEazy-License-Status").unwrap(), "ACTIVE");
    }

    #[tokio::test]
    async fn backdated_beta_certificate_preserves_past_dates_and_enforces_expiry_on_bind() {
        let fx = test_support::TestFixture::new().await;
        let owner_id = fx.user_id.to_string();
        let tenant_id = fx.tenant_id.to_string();
        let business_id = fx.business_id.to_string();
        let jwt_secret = "test-jwt-secret-must-be-at-least-32-chars!!".to_string();
        let iam = Arc::new(IamService::new(fx.db.clone(), jwt_secret.clone()));
        let auth = AuthState { jwt_secret: Arc::new(jwt_secret.clone()) };
        let token = iam
            .issue_jwt(&owner_id, &tenant_id, Some(&business_id), "entrepreneur")
            .unwrap();

        let signing_key = SigningKey::from_bytes(&[9u8; 32]);
        std::env::set_var(
            "SMEAZY_LICENSE_PUBKEY_B64",
            B64_STD.encode(signing_key.verifying_key().to_bytes()),
        );

        // Simulate a beta license backdated 13 months ago (so renewal_at was 30 days ago -> PAST GRACE!)
        let now = Utc::now();
        let past_renewal = now - Duration::days(30);
        insert_company_license(&fx.db, &business_id, &signing_key, past_renewal, now, "DISCONNECTED").await;

        let lic_state = LicenseApiState::new(fx.db.clone(), iam.clone(), auth.clone());
        let app = Router::new()
            .route("/pos/orders", get(|| async { (StatusCode::OK, "orders-ok") }))
            .merge(licensing_routes(lic_state.clone()))
            .layer(middleware::from_fn_with_state(lic_state.clone(), enforce_company_license));

        // Operational route MUST return 402 immediately because the backdated renewal + 48h grace has elapsed
        let res = app
            .oneshot(
                HttpRequest::builder()
                    .uri("/pos/orders")
                    .header("Authorization", format!("Bearer {}", token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::PAYMENT_REQUIRED);
        assert_eq!(res.headers().get("X-SMEazy-License-Status").unwrap(), "DISCONNECTED");
    }

    #[tokio::test]
    async fn lifetime_license_never_returns_402_even_ten_years_after_activation() {
        let fx = test_support::TestFixture::new().await;
        let owner_id = fx.user_id.to_string();
        let tenant_id = fx.tenant_id.to_string();
        let business_id = fx.business_id.to_string();
        let jwt_secret = "test-jwt-secret-must-be-at-least-32-chars!!".to_string();
        let iam = Arc::new(IamService::new(fx.db.clone(), jwt_secret.clone()));
        let auth = AuthState { jwt_secret: Arc::new(jwt_secret.clone()) };
        let token = iam
            .issue_jwt(&owner_id, &tenant_id, Some(&business_id), "entrepreneur")
            .unwrap();

        let signing_key = SigningKey::from_bytes(&[9u8; 32]);
        std::env::set_var(
            "SMEAZY_LICENSE_PUBKEY_B64",
            B64_STD.encode(signing_key.verifying_key().to_bytes()),
        );

        let now = Utc::now();
        let activated = now - Duration::days(3650);
        let payload = SignedLicensePayload {
            activated_at: activated.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            anon_company_id: "cmp_lifetime_biz".into(),
            cert_version: 1,
            cycle_code: Some("lifetime".into()),
            grace_hours: 48,
            is_lifetime: true,
            iss: "smeazy.structellect.co.ke".into(),
            issued_at: activated.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            license_id: Uuid::new_v4().to_string(),
            license_key_masked: "SMZ-LIFE-••••-••••-TIME".into(),
            plan_code: "SMEAZY_POS_LIFETIME".into(),
            product_slug: Some("smeazy-pos".into()),
            renewal_at: None,
            status: "ACTIVE".into(),
        };
        let cert = sign_test_cert(&signing_key, &payload);
        sqlx::query(
            "INSERT OR REPLACE INTO company_licenses (
                company_id, license_id, license_number_masked, license_number_stored,
                anon_company_id, company_hash, plan_code, cycle_code, renewal_cycle_months, is_lifetime,
                activation_date, renewal_date, grace_deadline_at, grace_hours, status, cert_version,
                signed_certificate, last_seen_utc, last_verified_at
             ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(&business_id)
        .bind(&payload.license_id)
        .bind(&payload.license_key_masked)
        .bind("SMZ-LIFE-TIME-9P2W-8X3Q")
        .bind(&payload.anon_company_id)
        .bind("b".repeat(64))
        .bind(&payload.plan_code)
        .bind("lifetime")
        .bind(None::<i64>)
        .bind(1_i64)
        .bind(&payload.activated_at)
        .bind("")
        .bind("")
        .bind(48_i64)
        .bind("ACTIVE")
        .bind(1_i64)
        .bind(&cert)
        .bind(now.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .bind(now.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .execute(&fx.db)
        .await
        .unwrap();

        let lic_state = LicenseApiState::new(fx.db.clone(), iam.clone(), auth.clone());
        let app = Router::new()
            .route("/pos/orders", get(|| async { (StatusCode::OK, "orders-ok") }))
            .merge(licensing_routes(lic_state.clone()))
            .layer(middleware::from_fn_with_state(lic_state.clone(), enforce_company_license));

        let res = app
            .oneshot(
                HttpRequest::builder()
                    .uri("/pos/orders")
                    .header("Authorization", format!("Bearer {}", token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers().get("X-SMEazy-License-Status").unwrap(), "ACTIVE");
    }
}
