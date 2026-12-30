//! Company-Scoped BYOK Fiscal API Routes, Offline Outbox Worker & DigiTax Svix Webhook Receiver.
//!
//! Security & Offline-First Guarantees:
//! - `api_key_enc` and `webhook_secret_enc` are AES-256-GCM encrypted at rest via `crate::crypto`,
//!   never returned to the frontend (only `has_api_key`, `api_key_masked`, `has_webhook_secret`),
//!   and strictly excluded from `SYNC_TABLES`, `sync_outbox`, and cloud backups.
//! - POS checkouts and refund approvals enqueue rows atomically inside SQLite without waiting on
//!   any network call. Background worker drains pending/queued entries with exponential backoff.

pub mod digitax;

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    middleware,
    routing::{get, post, put},
    Extension, Json, Router,
};
use chrono::{Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use smeazy_common::{
    fiscal::verify_svix_webhook_signature,
    middleware::{require_auth, AuthState},
    ApiError, ApiResponse,
};
use smeazy_domain::TenantContext;
use sqlx::SqlitePool;
use std::sync::Arc;
use tokio::sync::Mutex;

use crate::crypto::{decrypt_secret, encrypt_secret};
use digitax::{
    AuthHeaderMode, DigiTaxAdapter, FiscalAdapter, FiscalCredentials, FiscalItemSyncPayload,
};

const MAX_OUTBOX_ATTEMPTS: i64 = 8;
const BACKOFF_SECS: &[i64] = &[15, 30, 60, 120, 300, 600];

#[derive(Clone)]
pub struct FiscalApiState {
    pub db: SqlitePool,
    pub master_secret: Arc<String>,
    pub runtime_mode: Arc<String>,
    pub auth: AuthState,
    pub digitax: Arc<DigiTaxAdapter>,
    pub lock: Arc<Mutex<()>>,
}

impl FiscalApiState {
    pub fn new(
        db: SqlitePool,
        master_secret: String,
        runtime_mode: String,
        auth: AuthState,
    ) -> Self {
        Self {
            db,
            master_secret: Arc::new(master_secret),
            runtime_mode: Arc::new(runtime_mode),
            auth,
            digitax: Arc::new(DigiTaxAdapter::new()),
            lock: Arc::new(Mutex::new(())),
        }
    }
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct FiscalConfigRow {
    pub company_id: String,
    pub provider: String,
    pub environment: String,
    pub api_key_enc: Option<String>,
    pub api_key_masked: Option<String>,
    pub webhook_secret_enc: Option<String>,
    pub enabled: i64,
    pub kra_connection_ready: i64,
    pub auto_submit_on_checkout: i64,
    pub digitax_business_id: Option<String>,
    pub auth_header_mode: String,
    pub callback_url: Option<String>,
    pub default_catering_levy_pct: f64,
    pub default_service_charge_pct: f64,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct FiscalConfigPublic {
    pub company_id: String,
    pub provider: String,
    pub environment: String,
    pub enabled: bool,
    pub kra_connection_ready: bool,
    pub auto_submit_on_checkout: bool,
    pub digitax_business_id: Option<String>,
    pub has_api_key: bool,
    pub api_key_masked: Option<String>,
    pub auth_header_mode: String,
    pub callback_url: Option<String>,
    pub has_webhook_secret: bool,
    pub default_catering_levy_pct: f64,
    pub default_service_charge_pct: f64,
    pub pending_count: i64,
    pub submitted_count: i64,
    pub completed_count: i64,
    pub failed_count: i64,
    pub updated_at: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateFiscalConfigReq {
    pub provider: Option<String>,
    pub environment: Option<String>,
    pub enabled: Option<bool>,
    pub auto_submit_on_checkout: Option<bool>,
    pub digitax_business_id: Option<String>,
    pub api_key: Option<String>,
    pub clear_api_key: Option<bool>,
    pub auth_header_mode: Option<String>,
    pub callback_url: Option<String>,
    pub webhook_secret: Option<String>,
    pub clear_webhook_secret: Option<bool>,
    pub default_catering_levy_pct: Option<f64>,
    pub default_service_charge_pct: Option<f64>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct FiscalItemView {
    pub local_item_id: String,
    pub name: String,
    pub sku: String,
    pub sale_price: Option<f64>,
    pub item_class_code: String,
    pub tax_type: String,
    pub item_type_code: String,
    pub quantity_unit: String,
    pub package_unit: String,
    pub catering_levy_pct: f64,
    pub digitax_item_id: Option<String>,
    pub synced_at: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateFiscalItemReq {
    pub item_class_code: Option<String>,
    pub tax_type: Option<String>,
    pub item_type_code: Option<String>,
    pub quantity_unit: Option<String>,
    pub package_unit: Option<String>,
    pub catering_levy_pct: Option<f64>,
}

#[derive(Debug, Deserialize)]
pub struct ListOutboxQuery {
    pub status: Option<String>,
    pub limit: Option<i64>,
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct OutboxRow {
    pub id: String,
    pub business_id: String,
    pub local_sale_id: String,
    pub original_sale_id: Option<String>,
    pub doc_type: String,
    pub payload_json: String,
    pub submission_state: String,
    pub provider: String,
    pub trader_invoice_number: Option<String>,
    pub digitax_sale_id: Option<String>,
    pub offline_qr_url: Option<String>,
    pub etims_qr_url: Option<String>,
    pub kra_invoice_number: Option<String>,
    pub kra_receipt_number: Option<String>,
    #[allow(dead_code)]
    pub kra_receipt_signature: Option<String>,
    pub credit_note_reason_code: Option<String>,
    pub catering_levy_amount: f64,
    pub service_charge_amount: f64,
    pub error_message: Option<String>,
    pub attempts: i64,
    pub next_retry_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize)]
pub struct FiscalOutboxItemView {
    pub id: String,
    pub order_id: String,
    pub original_order_id: Option<String>,
    pub provider: String,
    pub doc_type: String,
    pub status: String,
    pub submission_state: String,
    pub trader_invoice_number: Option<String>,
    pub digitax_sale_id: Option<String>,
    pub offline_qr_url: Option<String>,
    pub etims_qr_url: Option<String>,
    pub kra_invoice_number: Option<String>,
    pub kra_receipt_number: Option<String>,
    pub credit_note_reason_code: Option<String>,
    pub catering_levy_amount: f64,
    pub service_charge_amount: f64,
    pub error_message: Option<String>,
    pub attempts: i64,
    pub next_retry_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize)]
pub struct OrderFiscalReceiptView {
    pub id: String,
    pub order_id: String,
    pub provider: String,
    pub doc_type: String,
    pub status: String,
    pub trader_invoice_number: Option<String>,
    pub offline_qr_url: Option<String>,
    pub etims_qr_url: Option<String>,
    pub kra_receipt_number: Option<String>,
    pub kra_invoice_number: Option<String>,
    pub catering_levy_amount: f64,
    pub service_charge_amount: f64,
    pub error_message: Option<String>,
}

fn mask_secret_key(raw: &str) -> String {
    let t = raw.trim();
    if t.len() <= 8 {
        "••••••••".to_string()
    } else {
        format!("{}••••{}", &t[..4], &t[t.len() - 4..])
    }
}

fn map_state_to_ui_status(submission_state: &str) -> &'static str {
    match submission_state {
        "local_pending" => "pending",
        "queued" | "submitting_to_kra" | "waiting_for_kra" => "submitted",
        "completed" => "completed",
        "action_required" => "failed",
        _ => "pending",
    }
}

fn row_to_outbox_view(r: OutboxRow) -> FiscalOutboxItemView {
    let ui_doc = if r.doc_type == "credit_note" { "credit_note" } else { "sale" };
    let order_id = r
        .local_sale_id
        .strip_prefix("cn:")
        .map(str::to_string)
        .unwrap_or_else(|| r.local_sale_id.clone());
    FiscalOutboxItemView {
        id: r.id,
        order_id,
        original_order_id: r.original_sale_id,
        provider: r.provider,
        doc_type: ui_doc.to_string(),
        status: map_state_to_ui_status(&r.submission_state).to_string(),
        submission_state: r.submission_state,
        trader_invoice_number: r.trader_invoice_number,
        digitax_sale_id: r.digitax_sale_id,
        offline_qr_url: r.offline_qr_url,
        etims_qr_url: r.etims_qr_url,
        kra_invoice_number: r.kra_invoice_number,
        kra_receipt_number: r.kra_receipt_number,
        credit_note_reason_code: r.credit_note_reason_code,
        catering_levy_amount: r.catering_levy_amount,
        service_charge_amount: r.service_charge_amount,
        error_message: r.error_message,
        attempts: r.attempts,
        next_retry_at: r.next_retry_at,
        created_at: r.created_at,
        updated_at: r.updated_at,
    }
}

pub fn fiscal_routes(state: FiscalApiState) -> Router {
    let public_webhook = Router::new()
        .route("/fiscal/digitax/webhook", post(receive_digitax_webhook))
        .with_state(state.clone());

    let protected = Router::new()
        .route("/fiscal/config", get(get_fiscal_config).put(update_fiscal_config))
        .route("/fiscal/test-connection", post(test_fiscal_connection))
        .route("/fiscal/items", get(list_fiscal_items))
        .route("/fiscal/items/sync-all", post(sync_all_fiscal_items))
        .route("/fiscal/items/:id", put(update_fiscal_item_map))
        .route("/fiscal/items/:id/sync", post(sync_single_fiscal_item))
        .route("/fiscal/outbox", get(list_fiscal_outbox))
        .route("/fiscal/outbox/process", post(process_fiscal_outbox_now))
        .route("/fiscal/outbox/retry-failed", post(retry_all_failed_outbox))
        .route("/fiscal/outbox/:id/retry", post(retry_single_outbox_entry))
        .route("/fiscal/orders/:order_id", get(get_order_fiscal_status))
        .route_layer(middleware::from_fn_with_state(state.auth.clone(), require_auth))
        .with_state(state);

    Router::new().merge(public_webhook).merge(protected)
}

async fn load_config_row(db: &SqlitePool, company_id: &str) -> Result<Option<FiscalConfigRow>, ApiError> {
    sqlx::query_as::<_, FiscalConfigRow>(
        "SELECT company_id, provider, environment, api_key_enc, api_key_masked,
                webhook_secret_enc, enabled, kra_connection_ready, auto_submit_on_checkout,
                digitax_business_id,
                COALESCE(auth_header_mode, 'bearer') AS auth_header_mode,
                callback_url,
                COALESCE(default_catering_levy_pct, 0.0) AS default_catering_levy_pct,
                COALESCE(default_service_charge_pct, 0.0) AS default_service_charge_pct,
                updated_at
         FROM company_fiscal_config
         WHERE company_id = ?",
    )
    .bind(company_id)
    .fetch_optional(db)
    .await
    .map_err(ApiError::from)
}

async fn outbox_counts(db: &SqlitePool, company_id: &str) -> (i64, i64, i64, i64) {
    let pending: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM fiscal_outbox WHERE business_id = ? AND submission_state = 'local_pending'",
    )
    .bind(company_id)
    .fetch_one(db)
    .await
    .unwrap_or(0);
    let submitted: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM fiscal_outbox WHERE business_id = ? AND submission_state IN ('queued', 'submitting_to_kra', 'waiting_for_kra')",
    )
    .bind(company_id)
    .fetch_one(db)
    .await
    .unwrap_or(0);
    let completed: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM fiscal_outbox WHERE business_id = ? AND submission_state = 'completed'",
    )
    .bind(company_id)
    .fetch_one(db)
    .await
    .unwrap_or(0);
    let failed: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM fiscal_outbox WHERE business_id = ? AND submission_state = 'action_required'",
    )
    .bind(company_id)
    .fetch_one(db)
    .await
    .unwrap_or(0);
    (pending, submitted, completed, failed)
}

fn build_credentials(
    row: &FiscalConfigRow,
    master_secret: &str,
) -> Result<FiscalCredentials, ApiError> {
    let enc = row
        .api_key_enc
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| ApiError::bad_request("DigiTax API key is not configured for this company"))?;
    let api_key = decrypt_secret(master_secret, enc)
        .map_err(|e| ApiError::internal(format!("Failed to decrypt local fiscal API key: {}", e)))?;
    Ok(FiscalCredentials {
        api_key,
        auth_header_mode: AuthHeaderMode::from_db_str(&row.auth_header_mode),
        environment: row.environment.clone(),
        digitax_business_id: row.digitax_business_id.clone(),
        callback_url: row.callback_url.clone(),
    })
}

async fn to_public_config(
    db: &SqlitePool,
    company_id: &str,
    row: Option<FiscalConfigRow>,
) -> FiscalConfigPublic {
    let (pending_count, submitted_count, completed_count, failed_count) =
        outbox_counts(db, company_id).await;
    match row {
        Some(r) => FiscalConfigPublic {
            company_id: r.company_id,
            provider: r.provider,
            environment: r.environment,
            enabled: r.enabled != 0,
            kra_connection_ready: r.kra_connection_ready != 0,
            auto_submit_on_checkout: r.auto_submit_on_checkout != 0,
            digitax_business_id: r.digitax_business_id,
            has_api_key: r.api_key_enc.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
            api_key_masked: r.api_key_masked,
            auth_header_mode: r.auth_header_mode,
            callback_url: r.callback_url,
            has_webhook_secret: r
                .webhook_secret_enc
                .as_deref()
                .map(|s| !s.is_empty())
                .unwrap_or(false),
            default_catering_levy_pct: r.default_catering_levy_pct,
            default_service_charge_pct: r.default_service_charge_pct,
            pending_count,
            submitted_count,
            completed_count,
            failed_count,
            updated_at: Some(r.updated_at),
        },
        None => FiscalConfigPublic {
            company_id: company_id.to_string(),
            provider: "none".to_string(),
            environment: "sandbox".to_string(),
            enabled: false,
            kra_connection_ready: false,
            auto_submit_on_checkout: true,
            digitax_business_id: None,
            has_api_key: false,
            api_key_masked: None,
            auth_header_mode: "bearer".to_string(),
            callback_url: None,
            has_webhook_secret: false,
            default_catering_levy_pct: 0.0,
            default_service_charge_pct: 0.0,
            pending_count,
            submitted_count,
            completed_count,
            failed_count,
            updated_at: None,
        },
    }
}

async fn get_fiscal_config(
    State(state): State<FiscalApiState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<FiscalConfigPublic>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Manager or admin role required for fiscal settings"));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();
    let row = load_config_row(&state.db, &bid).await?;
    Ok(ApiResponse::ok(to_public_config(&state.db, &bid, row).await))
}

async fn update_fiscal_config(
    State(state): State<FiscalApiState>,
    Extension(ctx): Extension<TenantContext>,
    Json(req): Json<UpdateFiscalConfigReq>,
) -> Result<(StatusCode, Json<ApiResponse<FiscalConfigPublic>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Manager or admin role required to update fiscal settings"));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();

    let existing = load_config_row(&state.db, &bid).await?;

    let provider = req
        .provider
        .as_deref()
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(|| {
            existing
                .as_ref()
                .map(|r| r.provider.clone())
                .unwrap_or_else(|| "digitax".to_string())
        });
    if !matches!(provider.as_str(), "none" | "digitax" | "risiti_direct") {
        return Err(ApiError::bad_request(
            "provider must be 'none', 'digitax', or 'risiti_direct'",
        ));
    }

    let environment = req
        .environment
        .as_deref()
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(|| {
            existing
                .as_ref()
                .map(|r| r.environment.clone())
                .unwrap_or_else(|| "sandbox".to_string())
        });
    if !matches!(environment.as_str(), "sandbox" | "production") {
        return Err(ApiError::bad_request("environment must be 'sandbox' or 'production'"));
    }

    let auth_header_mode = req
        .auth_header_mode
        .as_deref()
        .map(|s| AuthHeaderMode::from_db_str(s).as_db_str().to_string())
        .unwrap_or_else(|| {
            existing
                .as_ref()
                .map(|r| r.auth_header_mode.clone())
                .unwrap_or_else(|| "bearer".to_string())
        });

    let enabled = req
        .enabled
        .map(|b| if b && provider != "none" { 1i64 } else { 0i64 })
        .unwrap_or_else(|| {
            if provider == "none" {
                0
            } else {
                existing.as_ref().map(|r| r.enabled).unwrap_or(0)
            }
        });

    let auto_submit = req
        .auto_submit_on_checkout
        .map(|b| if b { 1i64 } else { 0i64 })
        .unwrap_or_else(|| {
            existing
                .as_ref()
                .map(|r| r.auto_submit_on_checkout)
                .unwrap_or(1)
        });

    let digitax_business_id = match req.digitax_business_id {
        Some(v) => {
            let clean = v.trim().to_string();
            if clean.is_empty() { None } else { Some(clean) }
        }
        None => existing.as_ref().and_then(|r| r.digitax_business_id.clone()),
    };

    let callback_url = match req.callback_url {
        Some(v) => {
            let clean = v.trim().to_string();
            if clean.is_empty() { None } else { Some(clean) }
        }
        None => existing.as_ref().and_then(|r| r.callback_url.clone()),
    };

    let default_catering_levy_pct = req
        .default_catering_levy_pct
        .unwrap_or_else(|| {
            existing
                .as_ref()
                .map(|r| r.default_catering_levy_pct)
                .unwrap_or(0.0)
        })
        .clamp(0.0, 25.0);

    let default_service_charge_pct = req
        .default_service_charge_pct
        .unwrap_or_else(|| {
            existing
                .as_ref()
                .map(|r| r.default_service_charge_pct)
                .unwrap_or(0.0)
        })
        .clamp(0.0, 30.0);

    let (api_key_enc, api_key_masked) = if req.clear_api_key.unwrap_or(false) {
        (None, None)
    } else if let Some(raw_key) = req.api_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let enc = encrypt_secret(state.master_secret.as_str(), raw_key).map_err(ApiError::internal)?;
        (Some(enc), Some(mask_secret_key(raw_key)))
    } else {
        (
            existing.as_ref().and_then(|r| r.api_key_enc.clone()),
            existing.as_ref().and_then(|r| r.api_key_masked.clone()),
        )
    };

    let webhook_secret_enc = if req.clear_webhook_secret.unwrap_or(false) {
        None
    } else if let Some(raw_sec) = req
        .webhook_secret
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(encrypt_secret(state.master_secret.as_str(), raw_sec).map_err(ApiError::internal)?)
    } else {
        existing.as_ref().and_then(|r| r.webhook_secret_enc.clone())
    };

    sqlx::query(
        "INSERT INTO company_fiscal_config (
            company_id, provider, environment, api_key_enc, api_key_masked,
            webhook_secret_enc, enabled, auto_submit_on_checkout,
            digitax_business_id, auth_header_mode, callback_url,
            default_catering_levy_pct, default_service_charge_pct, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(company_id) DO UPDATE SET
            provider = excluded.provider,
            environment = excluded.environment,
            api_key_enc = excluded.api_key_enc,
            api_key_masked = excluded.api_key_masked,
            webhook_secret_enc = excluded.webhook_secret_enc,
            enabled = excluded.enabled,
            auto_submit_on_checkout = excluded.auto_submit_on_checkout,
            digitax_business_id = excluded.digitax_business_id,
            auth_header_mode = excluded.auth_header_mode,
            callback_url = excluded.callback_url,
            default_catering_levy_pct = excluded.default_catering_levy_pct,
            default_service_charge_pct = excluded.default_service_charge_pct,
            updated_at = datetime('now')",
    )
    .bind(&bid)
    .bind(&provider)
    .bind(&environment)
    .bind(&api_key_enc)
    .bind(&api_key_masked)
    .bind(&webhook_secret_enc)
    .bind(enabled)
    .bind(auto_submit)
    .bind(&digitax_business_id)
    .bind(&auth_header_mode)
    .bind(&callback_url)
    .bind(default_catering_levy_pct)
    .bind(default_service_charge_pct)
    .execute(&state.db)
    .await
    .map_err(ApiError::from)?;

    smeazy_common::audit::audit(
        &state.db,
        smeazy_common::audit::AuditEntry::new(
            &bid,
            "fiscal.config_update",
            "fiscal_config",
            format!(
                "Updated eTIMS fiscal settings (provider={}, env={}, enabled={}, auth={})",
                provider,
                environment,
                enabled != 0,
                auth_header_mode
            ),
        )
        .actor(ctx.user_id.to_string())
        .entity(&bid, "company_fiscal_config")
        .meta(&json!({
            "provider": provider,
            "environment": environment,
            "enabled": enabled != 0,
            "auth_header_mode": auth_header_mode,
            "default_catering_levy_pct": default_catering_levy_pct,
            "default_service_charge_pct": default_service_charge_pct,
            "has_api_key": api_key_enc.is_some(),
            "has_webhook_secret": webhook_secret_enc.is_some(),
        })),
    )
    .await;

    let updated = load_config_row(&state.db, &bid).await?;
    Ok(ApiResponse::ok(to_public_config(&state.db, &bid, updated).await))
}

async fn test_fiscal_connection(
    State(state): State<FiscalApiState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Manager or admin role required"));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();

    let cfg = load_config_row(&state.db, &bid)
        .await?
        .ok_or_else(|| ApiError::bad_request("Save your DigiTax API configuration first"))?;
    if !cfg.provider.eq_ignore_ascii_case("digitax") {
        return Err(ApiError::bad_request("Select DigiTax Kenya as the active fiscal provider first"));
    }
    let creds = build_credentials(&cfg, state.master_secret.as_str())?;

    match state.digitax.test_connection(&creds).await {
        Ok(raw) => {
            sqlx::query(
                "UPDATE company_fiscal_config SET kra_connection_ready = 1, updated_at = datetime('now') WHERE company_id = ?",
            )
            .bind(&bid)
            .execute(&state.db)
            .await
            .ok();

            smeazy_common::audit::audit(
                &state.db,
                smeazy_common::audit::AuditEntry::new(
                    &bid,
                    "fiscal.test_connection",
                    "fiscal_config",
                    format!("Verified DigiTax Kenya v2 connection ({})", cfg.environment),
                )
                .actor(ctx.user_id.to_string()),
            )
            .await;

            Ok(ApiResponse::ok(json!({
                "ok": true,
                "provider": "digitax",
                "environment": cfg.environment,
                "message": "Connected to DigiTax Kenya v2 eTIMS API successfully.",
                "details": raw,
            })))
        }
        Err(err) => {
            sqlx::query(
                "UPDATE company_fiscal_config SET kra_connection_ready = 0, updated_at = datetime('now') WHERE company_id = ?",
            )
            .bind(&bid)
            .execute(&state.db)
            .await
            .ok();
            Err(ApiError::bad_request(err.message))
        }
    }
}

async fn list_fiscal_items(
    State(state): State<FiscalApiState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Vec<FiscalItemView>>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Manager or admin role required"));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();

    let rows = sqlx::query_as::<_, FiscalItemView>(
        "SELECT i.id AS local_item_id,
                i.name,
                i.sku,
                i.sale_price,
                COALESCE(m.item_class_code, '50202201') AS item_class_code,
                COALESCE(m.tax_type, 'B') AS tax_type,
                COALESCE(m.item_type_code, '2') AS item_type_code,
                COALESCE(m.quantity_unit, 'U') AS quantity_unit,
                COALESCE(m.package_unit, 'NT') AS package_unit,
                COALESCE(m.catering_levy_pct, COALESCE(c.default_catering_levy_pct, 0.0)) AS catering_levy_pct,
                m.digitax_item_id,
                m.synced_at
         FROM inventory_items i
         LEFT JOIN fiscal_item_map m ON m.local_item_id = i.id
         LEFT JOIN company_fiscal_config c ON c.company_id = i.business_id
         WHERE i.business_id = ? AND i.is_active = 1 AND i.item_type = 'product'
         ORDER BY i.name ASC",
    )
    .bind(&bid)
    .fetch_all(&state.db)
    .await
    .map_err(ApiError::from)?;

    Ok(ApiResponse::ok(rows))
}

async fn update_fiscal_item_map(
    State(state): State<FiscalApiState>,
    Extension(ctx): Extension<TenantContext>,
    Path(local_item_id): Path<String>,
    Json(req): Json<UpdateFiscalItemReq>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Manager or admin role required"));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();

    let exists: Option<String> = sqlx::query_scalar(
        "SELECT id FROM inventory_items WHERE id = ? AND business_id = ?",
    )
    .bind(&local_item_id)
    .bind(&bid)
    .fetch_optional(&state.db)
    .await
    .map_err(ApiError::from)?;
    if exists.is_none() {
        return Err(ApiError::not_found("Inventory item not found"));
    }

    let tax_type = req
        .tax_type
        .as_deref()
        .map(str::trim)
        .map(str::to_uppercase)
        .unwrap_or_else(|| "B".to_string());
    if !matches!(tax_type.as_str(), "A" | "B" | "C" | "D") {
        return Err(ApiError::bad_request("KRA tax_type must be A, B, C, or D"));
    }
    let item_class_code = req
        .item_class_code
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("50202201")
        .to_string();
    let item_type_code = req
        .item_type_code
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("2")
        .to_string();
    let quantity_unit = req
        .quantity_unit
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("U")
        .to_string();
    let package_unit = req
        .package_unit
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("NT")
        .to_string();
    let catering_levy_pct = req.catering_levy_pct.unwrap_or(0.0).clamp(0.0, 25.0);
    let external_id = format!("smz-item-{}", local_item_id);

    sqlx::query(
        "INSERT INTO fiscal_item_map (
            local_item_id, business_id, external_id, item_class_code, tax_type,
            item_type_code, quantity_unit, package_unit, catering_levy_pct, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(local_item_id) DO UPDATE SET
            item_class_code = excluded.item_class_code,
            tax_type = excluded.tax_type,
            item_type_code = excluded.item_type_code,
            quantity_unit = excluded.quantity_unit,
            package_unit = excluded.package_unit,
            catering_levy_pct = excluded.catering_levy_pct,
            updated_at = datetime('now')",
    )
    .bind(&local_item_id)
    .bind(&bid)
    .bind(&external_id)
    .bind(&item_class_code)
    .bind(&tax_type)
    .bind(&item_type_code)
    .bind(&quantity_unit)
    .bind(&package_unit)
    .bind(catering_levy_pct)
    .execute(&state.db)
    .await
    .map_err(ApiError::from)?;

    Ok(ApiResponse::ok(json!({
        "local_item_id": local_item_id,
        "item_class_code": item_class_code,
        "tax_type": tax_type,
        "item_type_code": item_type_code,
        "quantity_unit": quantity_unit,
        "package_unit": package_unit,
        "catering_levy_pct": catering_levy_pct,
    })))
}

async fn sync_item_internal(
    state: &FiscalApiState,
    creds: &FiscalCredentials,
    bid: &str,
    local_item_id: &str,
) -> Result<String, String> {
    let row: Option<(String, String, Option<f64>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, f64)> =
        sqlx::query_as(
            "SELECT i.name, i.sku, i.sale_price,
                    m.item_class_code, m.tax_type, m.item_type_code,
                    m.quantity_unit, m.package_unit,
                    COALESCE(m.catering_levy_pct, COALESCE(c.default_catering_levy_pct, 0.0))
             FROM inventory_items i
             LEFT JOIN fiscal_item_map m ON m.local_item_id = i.id
             LEFT JOIN company_fiscal_config c ON c.company_id = i.business_id
             WHERE i.id = ? AND i.business_id = ?",
        )
        .bind(local_item_id)
        .bind(bid)
        .fetch_optional(&state.db)
        .await
        .map_err(|e| format!("DB error loading item {}: {}", local_item_id, e))?;

    let Some((name, sku, sale_price, cls, tax, itype, qunit, punit, catering_pct)) = row else {
        return Err(format!("Item {} not found", local_item_id));
    };

    let payload = FiscalItemSyncPayload {
        local_item_id: local_item_id.to_string(),
        name: name.clone(),
        sku: if sku.trim().is_empty() { None } else { Some(sku) },
        unit_price: sale_price.unwrap_or(0.0).max(0.0),
        item_class_code: cls.unwrap_or_else(|| "50202201".to_string()),
        tax_type: tax.unwrap_or_else(|| "B".to_string()),
        item_type_code: itype.unwrap_or_else(|| "2".to_string()),
        quantity_unit: qunit.unwrap_or_else(|| "U".to_string()),
        package_unit: punit.unwrap_or_else(|| "NT".to_string()),
        catering_levy_pct: catering_pct,
    };

    let resp = state
        .digitax
        .sync_item(creds, &payload)
        .await
        .map_err(|e| e.message)?;

    let external_id = format!("smz-item-{}", local_item_id);
    sqlx::query(
        "INSERT INTO fiscal_item_map (
            local_item_id, business_id, external_id, digitax_item_id,
            item_class_code, tax_type, item_type_code, quantity_unit, package_unit,
            catering_levy_pct, synced_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
        ON CONFLICT(local_item_id) DO UPDATE SET
            digitax_item_id = excluded.digitax_item_id,
            synced_at = datetime('now'),
            updated_at = datetime('now')",
    )
    .bind(local_item_id)
    .bind(bid)
    .bind(&external_id)
    .bind(&resp.remote_item_id)
    .bind(&payload.item_class_code)
    .bind(&payload.tax_type)
    .bind(&payload.item_type_code)
    .bind(&payload.quantity_unit)
    .bind(&payload.package_unit)
    .bind(payload.catering_levy_pct)
    .execute(&state.db)
    .await
    .map_err(|e| format!("DB error saving digitax_item_id: {}", e))?;

    Ok(resp.remote_item_id)
}

async fn sync_single_fiscal_item(
    State(state): State<FiscalApiState>,
    Extension(ctx): Extension<TenantContext>,
    Path(local_item_id): Path<String>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Manager or admin role required"));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();

    let cfg = load_config_row(&state.db, &bid)
        .await?
        .ok_or_else(|| ApiError::bad_request("DigiTax fiscal config not found"))?;
    let creds = build_credentials(&cfg, state.master_secret.as_str())?;

    let dt_id = sync_item_internal(&state, &creds, &bid, &local_item_id)
        .await
        .map_err(ApiError::bad_request)?;

    Ok(ApiResponse::ok(json!({
        "local_item_id": local_item_id,
        "digitax_item_id": dt_id,
    })))
}

async fn sync_all_fiscal_items(
    State(state): State<FiscalApiState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Manager or admin role required"));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();

    let cfg = load_config_row(&state.db, &bid)
        .await?
        .ok_or_else(|| ApiError::bad_request("DigiTax fiscal config not found"))?;
    let creds = build_credentials(&cfg, state.master_secret.as_str())?;

    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM inventory_items
         WHERE business_id = ? AND is_active = 1 AND item_type = 'product'
         ORDER BY name ASC",
    )
    .bind(&bid)
    .fetch_all(&state.db)
    .await
    .map_err(ApiError::from)?;

    let mut synced = 0usize;
    let mut failed = 0usize;
    let mut errors = Vec::new();
    for id in ids {
        match sync_item_internal(&state, &creds, &bid, &id).await {
            Ok(_) => synced += 1,
            Err(e) => {
                failed += 1;
                if errors.len() < 15 {
                    errors.push(e);
                }
            }
        }
    }

    smeazy_common::audit::audit(
        &state.db,
        smeazy_common::audit::AuditEntry::new(
            &bid,
            "fiscal.sync_items",
            "fiscal_item_map",
            format!("Synced {} menu items to DigiTax Kenya ({} failed)", synced, failed),
        )
        .actor(ctx.user_id.to_string()),
    )
    .await;

    Ok(ApiResponse::ok(json!({
        "synced": synced,
        "failed": failed,
        "errors": errors,
    })))
}

async fn list_fiscal_outbox(
    State(state): State<FiscalApiState>,
    Extension(ctx): Extension<TenantContext>,
    Query(q): Query<ListOutboxQuery>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Manager or admin role required"));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();

    let limit = q.limit.unwrap_or(50).clamp(1, 200);
    let status_filter = q.status.as_deref().map(str::trim).unwrap_or("");
    let state_clause = match status_filter {
        "pending" => "AND submission_state = 'local_pending'",
        "submitted" => "AND submission_state IN ('queued', 'submitting_to_kra', 'waiting_for_kra')",
        "completed" => "AND submission_state = 'completed'",
        "failed" => "AND submission_state = 'action_required'",
        _ => "",
    };

    let sql = format!(
        "SELECT id, business_id, local_sale_id, original_sale_id, doc_type, payload_json,
                submission_state, COALESCE(provider, 'digitax') AS provider,
                trader_invoice_number, digitax_sale_id, offline_qr_url, etims_qr_url,
                kra_invoice_number, kra_receipt_number, kra_receipt_signature,
                credit_note_reason_code,
                COALESCE(catering_levy_amount, 0.0) AS catering_levy_amount,
                COALESCE(service_charge_amount, 0.0) AS service_charge_amount,
                error_message, attempts, next_retry_at, created_at, updated_at
         FROM fiscal_outbox
         WHERE business_id = ? {}
         ORDER BY created_at DESC
         LIMIT ?",
        state_clause
    );
    let rows = sqlx::query_as::<_, OutboxRow>(&sql)
        .bind(&bid)
        .bind(limit)
        .fetch_all(&state.db)
        .await
        .map_err(ApiError::from)?;

    let (pending_count, submitted_count, completed_count, failed_count) =
        outbox_counts(&state.db, &bid).await;
    let items: Vec<FiscalOutboxItemView> = rows.into_iter().map(row_to_outbox_view).collect();

    Ok(ApiResponse::ok(json!({
        "pending_count": pending_count,
        "submitted_count": submitted_count,
        "completed_count": completed_count,
        "failed_count": failed_count,
        "items": items,
    })))
}

async fn get_order_fiscal_status(
    State(state): State<FiscalApiState>,
    Extension(ctx): Extension<TenantContext>,
    Path(order_id): Path<String>,
) -> Result<(StatusCode, Json<ApiResponse<Option<OrderFiscalReceiptView>>>), ApiError> {
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();

    let row = sqlx::query_as::<_, OutboxRow>(
        "SELECT id, business_id, local_sale_id, original_sale_id, doc_type, payload_json,
                submission_state, COALESCE(provider, 'digitax') AS provider,
                trader_invoice_number, digitax_sale_id, offline_qr_url, etims_qr_url,
                kra_invoice_number, kra_receipt_number, kra_receipt_signature,
                credit_note_reason_code,
                COALESCE(catering_levy_amount, 0.0) AS catering_levy_amount,
                COALESCE(service_charge_amount, 0.0) AS service_charge_amount,
                error_message, attempts, next_retry_at, created_at, updated_at
         FROM fiscal_outbox
         WHERE business_id = ? AND local_sale_id = ? AND doc_type = 'invoice'
         LIMIT 1",
    )
    .bind(&bid)
    .bind(&order_id)
    .fetch_optional(&state.db)
    .await
    .map_err(ApiError::from)?;

    let view = row.map(|r| OrderFiscalReceiptView {
        id: r.id,
        order_id,
        provider: r.provider,
        doc_type: "sale".to_string(),
        status: map_state_to_ui_status(&r.submission_state).to_string(),
        trader_invoice_number: r.trader_invoice_number,
        offline_qr_url: r.offline_qr_url,
        etims_qr_url: r.etims_qr_url,
        kra_receipt_number: r.kra_receipt_number,
        kra_invoice_number: r.kra_invoice_number,
        catering_levy_amount: r.catering_levy_amount,
        service_charge_amount: r.service_charge_amount,
        error_message: r.error_message,
    });
    Ok(ApiResponse::ok(view))
}

/// Drain due DigiTax outbox rows for a specific business (or all businesses when `business_id` is None).
pub async fn process_outbox_batch(
    state: &FiscalApiState,
    business_id: Option<&str>,
    limit: i64,
) -> (usize, usize, usize) {
    let _guard = state.lock.lock().await;

    let rows: Vec<OutboxRow> = if let Some(bid) = business_id {
        sqlx::query_as(
            "SELECT id, business_id, local_sale_id, original_sale_id, doc_type, payload_json,
                    submission_state, COALESCE(provider, 'digitax') AS provider,
                    trader_invoice_number, digitax_sale_id, offline_qr_url, etims_qr_url,
                    kra_invoice_number, kra_receipt_number, kra_receipt_signature,
                    credit_note_reason_code,
                    COALESCE(catering_levy_amount, 0.0) AS catering_levy_amount,
                    COALESCE(service_charge_amount, 0.0) AS service_charge_amount,
                    error_message, attempts, next_retry_at, created_at, updated_at
             FROM fiscal_outbox
             WHERE business_id = ?
               AND COALESCE(provider, 'digitax') = 'digitax'
               AND submission_state IN ('local_pending', 'queued', 'waiting_for_kra')
               AND (next_retry_at IS NULL OR next_retry_at <= datetime('now'))
             ORDER BY created_at ASC
             LIMIT ?",
        )
        .bind(bid)
        .bind(limit)
        .fetch_all(&state.db)
        .await
        .unwrap_or_default()
    } else {
        sqlx::query_as(
            "SELECT id, business_id, local_sale_id, original_sale_id, doc_type, payload_json,
                    submission_state, COALESCE(provider, 'digitax') AS provider,
                    trader_invoice_number, digitax_sale_id, offline_qr_url, etims_qr_url,
                    kra_invoice_number, kra_receipt_number, kra_receipt_signature,
                    credit_note_reason_code,
                    COALESCE(catering_levy_amount, 0.0) AS catering_levy_amount,
                    COALESCE(service_charge_amount, 0.0) AS service_charge_amount,
                    error_message, attempts, next_retry_at, created_at, updated_at
             FROM fiscal_outbox
             WHERE COALESCE(provider, 'digitax') = 'digitax'
               AND submission_state IN ('local_pending', 'queued', 'waiting_for_kra')
               AND (next_retry_at IS NULL OR next_retry_at <= datetime('now'))
             ORDER BY created_at ASC
             LIMIT ?",
        )
        .bind(limit)
        .fetch_all(&state.db)
        .await
        .unwrap_or_default()
    };

    let mut processed = 0usize;
    let mut completed = 0usize;
    let mut failed = 0usize;

    for row in rows {
        let cfg = match load_config_row(&state.db, &row.business_id).await {
            Ok(Some(c)) if c.enabled != 0 && c.provider.eq_ignore_ascii_case("digitax") => c,
            _ => continue,
        };
        let creds = match build_credentials(&cfg, state.master_secret.as_str()) {
            Ok(c) => c,
            Err(_) => continue,
        };

        processed += 1;
        let result = if row.submission_state == "local_pending" {
            let mut payload: Value =
                serde_json::from_str(&row.payload_json).unwrap_or_else(|_| json!({}));

            // Best-effort auto-sync of any unmapped DigiTax items before submitting sale
            if row.doc_type == "invoice" {
                if let Some(arr) = payload.get_mut("items").and_then(|v| v.as_array_mut()) {
                    for it in arr.iter_mut() {
                        let has_dt_id = it
                            .get("digitax_item_id")
                            .and_then(|v| v.as_str())
                            .map(|s| !s.is_empty())
                            .unwrap_or(false);
                        if !has_dt_id {
                            if let Some(lid) = it
                                .get("local_item_id")
                                .and_then(|v| v.as_str())
                                .map(str::to_string)
                            {
                                // Check DB first in case item was synced since checkout
                                let existing_dt: Option<String> = sqlx::query_scalar(
                                    "SELECT digitax_item_id FROM fiscal_item_map WHERE local_item_id = ?",
                                )
                                .bind(&lid)
                                .fetch_optional(&state.db)
                                .await
                                .ok()
                                .flatten()
                                .flatten();
                                if let Some(dt_id) = existing_dt {
                                    it["digitax_item_id"] = json!(dt_id);
                                } else if let Ok(dt_id) =
                                    sync_item_internal(state, &creds, &row.business_id, &lid).await
                                {
                                    it["digitax_item_id"] = json!(dt_id);
                                }
                            }
                        }
                    }
                }
            }

            if row.doc_type == "credit_note" {
                state.digitax.submit_credit_note(&creds, &payload).await
            } else {
                state.digitax.submit_sale(&creds, &payload).await
            }
        } else if let Some(ref remote_id) = row.digitax_sale_id {
            state.digitax.get_sale_status(&creds, remote_id).await
        } else {
            continue;
        };

        let next_attempts = row.attempts + 1;
        match result {
            Ok(resp) => {
                if resp.is_completed {
                    completed += 1;
                    let qr_best = resp.etims_qr_url.clone().or_else(|| row.offline_qr_url.clone());
                    sqlx::query(
                        "UPDATE fiscal_outbox
                         SET submission_state = 'completed',
                             is_terminal = 1,
                             is_succeeded = 1,
                             digitax_sale_id = COALESCE(NULLIF(?, ''), digitax_sale_id),
                             etims_qr_url = COALESCE(?, etims_qr_url),
                             qr_code_data = COALESCE(?, qr_code_data),
                             kra_receipt_number = COALESCE(?, kra_receipt_number),
                             kra_invoice_number = COALESCE(?, kra_invoice_number),
                             kra_receipt_signature = COALESCE(?, kra_receipt_signature),
                             error_message = NULL,
                             next_retry_at = NULL,
                             attempts = ?,
                             updated_at = datetime('now')
                         WHERE id = ?",
                    )
                    .bind(&resp.remote_id)
                    .bind(&resp.etims_qr_url)
                    .bind(&qr_best)
                    .bind(&resp.kra_receipt_number)
                    .bind(&resp.kra_invoice_number)
                    .bind(&resp.kra_signature)
                    .bind(next_attempts)
                    .bind(&row.id)
                    .execute(&state.db)
                    .await
                    .ok();
                } else if resp.is_failed {
                    failed += 1;
                    sqlx::query(
                        "UPDATE fiscal_outbox
                         SET submission_state = 'action_required',
                             is_terminal = 1,
                             is_succeeded = 0,
                             digitax_sale_id = COALESCE(NULLIF(?, ''), digitax_sale_id),
                             error_message = ?,
                             next_retry_at = NULL,
                             attempts = ?,
                             updated_at = datetime('now')
                         WHERE id = ?",
                    )
                    .bind(&resp.remote_id)
                    .bind(&resp.error_message)
                    .bind(next_attempts)
                    .bind(&row.id)
                    .execute(&state.db)
                    .await
                    .ok();
                } else {
                    // Accepted / queued asynchronously by DigiTax OSCU — poll again in 20s unless webhook finishes first
                    let next_poll = (Utc::now() + Duration::seconds(20))
                        .format("%Y-%m-%d %H:%M:%S")
                        .to_string();
                    sqlx::query(
                        "UPDATE fiscal_outbox
                         SET submission_state = 'waiting_for_kra',
                             digitax_sale_id = COALESCE(NULLIF(?, ''), digitax_sale_id),
                             error_message = NULL,
                             next_retry_at = ?,
                             attempts = ?,
                             updated_at = datetime('now')
                         WHERE id = ?",
                    )
                    .bind(&resp.remote_id)
                    .bind(&next_poll)
                    .bind(next_attempts)
                    .bind(&row.id)
                    .execute(&state.db)
                    .await
                    .ok();
                }
            }
            Err(err) => {
                if !err.retryable || next_attempts >= MAX_OUTBOX_ATTEMPTS {
                    failed += 1;
                    sqlx::query(
                        "UPDATE fiscal_outbox
                         SET submission_state = 'action_required',
                             is_terminal = 1,
                             is_succeeded = 0,
                             error_message = ?,
                             next_retry_at = NULL,
                             attempts = ?,
                             updated_at = datetime('now')
                         WHERE id = ?",
                    )
                    .bind(&err.message)
                    .bind(next_attempts)
                    .bind(&row.id)
                    .execute(&state.db)
                    .await
                    .ok();
                } else {
                    let backoff_idx = (next_attempts as usize)
                        .saturating_sub(1)
                        .min(BACKOFF_SECS.len() - 1);
                    let delay = err
                        .retry_after_secs
                        .map(|s| s as i64)
                        .unwrap_or(BACKOFF_SECS[backoff_idx]);
                    let next_retry = (Utc::now() + Duration::seconds(delay))
                        .format("%Y-%m-%d %H:%M:%S")
                        .to_string();
                    sqlx::query(
                        "UPDATE fiscal_outbox
                         SET error_message = ?,
                             next_retry_at = ?,
                             attempts = ?,
                             updated_at = datetime('now')
                         WHERE id = ?",
                    )
                    .bind(&err.message)
                    .bind(&next_retry)
                    .bind(next_attempts)
                    .bind(&row.id)
                    .execute(&state.db)
                    .await
                    .ok();
                }
            }
        }
    }

    (processed, completed, failed)
}

async fn process_fiscal_outbox_now(
    State(state): State<FiscalApiState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Manager or admin role required"));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();
    let (processed, completed, failed) = process_outbox_batch(&state, Some(&bid), 25).await;
    Ok(ApiResponse::ok(json!({
        "processed": processed,
        "completed": completed,
        "failed": failed,
    })))
}

async fn retry_all_failed_outbox(
    State(state): State<FiscalApiState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Manager or admin role required"));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();

    sqlx::query(
        "UPDATE fiscal_outbox
         SET submission_state = 'local_pending', is_terminal = 0, attempts = 0,
             next_retry_at = NULL, error_message = NULL, updated_at = datetime('now')
         WHERE business_id = ? AND submission_state = 'action_required'",
    )
    .bind(&bid)
    .execute(&state.db)
    .await
    .map_err(ApiError::from)?;

    let (processed, completed, failed) = process_outbox_batch(&state, Some(&bid), 25).await;
    Ok(ApiResponse::ok(json!({
        "processed": processed,
        "completed": completed,
        "failed": failed,
    })))
}

async fn retry_single_outbox_entry(
    State(state): State<FiscalApiState>,
    Extension(ctx): Extension<TenantContext>,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Manager or admin role required"));
    }
    let bid = ctx
        .business_id
        .ok_or_else(|| ApiError::forbidden("No business context"))?
        .to_string();

    let res = sqlx::query(
        "UPDATE fiscal_outbox
         SET submission_state = 'local_pending', is_terminal = 0, attempts = 0,
             next_retry_at = NULL, error_message = NULL, updated_at = datetime('now')
         WHERE id = ? AND business_id = ?",
    )
    .bind(&id)
    .bind(&bid)
    .execute(&state.db)
    .await
    .map_err(ApiError::from)?;
    if res.rows_affected() == 0 {
        return Err(ApiError::not_found("Fiscal outbox record not found"));
    }

    let (processed, completed, failed) = process_outbox_batch(&state, Some(&bid), 5).await;
    Ok(ApiResponse::ok(json!({
        "processed": processed,
        "completed": completed,
        "failed": failed,
    })))
}

/// Optional public webhook receiver for DigiTax Kenya Standard Webhooks (Svix):
/// verifies `webhook-id`, `webhook-timestamp` (±5m), and `webhook-signature` (HMAC-SHA256)
/// over the exact raw request bytes, deduplicates via `fiscal_webhook_events`, and updates
/// `fiscal_outbox` (`sale.sync` / `credit_note.sync`) or `fiscal_item_map` (`item.sync`).
async fn receive_digitax_webhook(
    State(state): State<FiscalApiState>,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let hdr = |primary: &str, fallback: &str| -> String {
        headers
            .get(primary)
            .or_else(|| headers.get(fallback))
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .trim()
            .to_string()
    };

    let webhook_id = hdr("webhook-id", "svix-id");
    let webhook_ts = hdr("webhook-timestamp", "svix-timestamp");
    let webhook_sig = hdr("webhook-signature", "svix-signature");

    if webhook_id.is_empty() || webhook_ts.is_empty() || webhook_sig.is_empty() {
        return Err(ApiError::unauthorized(
            "Missing Standard Webhooks signature headers",
        ));
    }

    // Load all local companies with a configured DigiTax webhook secret and verify signature
    let secrets: Vec<(String, String)> = sqlx::query_as(
        "SELECT company_id, webhook_secret_enc
         FROM company_fiscal_config
         WHERE provider = 'digitax' AND webhook_secret_enc IS NOT NULL AND webhook_secret_enc != ''",
    )
    .fetch_all(&state.db)
    .await
    .map_err(ApiError::from)?;

    let now_secs = Utc::now().timestamp();
    let mut verified_company_id: Option<String> = None;
    for (cid, sec_enc) in secrets {
        if let Ok(plain_secret) = decrypt_secret(state.master_secret.as_str(), &sec_enc) {
            if verify_svix_webhook_signature(
                &plain_secret,
                &webhook_id,
                &webhook_ts,
                &webhook_sig,
                &raw_body,
                now_secs,
            )
            .is_ok()
            {
                verified_company_id = Some(cid);
                break;
            }
        }
    }

    let Some(company_id) = verified_company_id else {
        return Err(ApiError::unauthorized("Invalid DigiTax webhook signature"));
    };

    let payload: Value = serde_json::from_slice(&raw_body)
        .map_err(|_| ApiError::bad_request("Webhook body must be valid JSON"))?;
    let event_type = payload
        .get("event")
        .or_else(|| payload.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();

    // Idempotent deduplication via fiscal_webhook_events
    let dedupe = sqlx::query(
        "INSERT OR IGNORE INTO fiscal_webhook_events (delivery_id, event_type) VALUES (?, ?)",
    )
    .bind(&webhook_id)
    .bind(&event_type)
    .execute(&state.db)
    .await
    .map_err(ApiError::from)?;
    if dedupe.rows_affected() == 0 {
        return Ok((StatusCode::OK, Json(json!({ "ok": true, "duplicate": true }))));
    }

    let data = payload.get("data").filter(|v| v.is_object()).unwrap_or(&payload);

    if event_type.starts_with("sale.") || event_type.starts_with("credit_note.") {
        let parsed = DigiTaxAdapter::parse_sale_response(payload.clone());
        let trader_inv = data
            .get("trader_invoice_number")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if parsed.is_completed {
            sqlx::query(
                "UPDATE fiscal_outbox
                 SET submission_state = 'completed',
                     is_terminal = 1,
                     is_succeeded = 1,
                     digitax_sale_id = COALESCE(NULLIF(?, ''), digitax_sale_id),
                     etims_qr_url = COALESCE(?, etims_qr_url),
                     qr_code_data = COALESCE(?, qr_code_data),
                     kra_receipt_number = COALESCE(?, kra_receipt_number),
                     kra_invoice_number = COALESCE(?, kra_invoice_number),
                     kra_receipt_signature = COALESCE(?, kra_receipt_signature),
                     error_message = NULL,
                     next_retry_at = NULL,
                     updated_at = datetime('now')
                 WHERE business_id = ?
                   AND ((digitax_sale_id IS NOT NULL AND digitax_sale_id = ?)
                        OR (? IS NOT NULL AND trader_invoice_number = ?))",
            )
            .bind(&parsed.remote_id)
            .bind(&parsed.etims_qr_url)
            .bind(&parsed.etims_qr_url)
            .bind(&parsed.kra_receipt_number)
            .bind(&parsed.kra_invoice_number)
            .bind(&parsed.kra_signature)
            .bind(&company_id)
            .bind(&parsed.remote_id)
            .bind(trader_inv)
            .bind(trader_inv)
            .execute(&state.db)
            .await
            .ok();
        } else if parsed.is_failed {
            sqlx::query(
                "UPDATE fiscal_outbox
                 SET submission_state = 'action_required',
                     is_terminal = 1,
                     is_succeeded = 0,
                     error_message = ?,
                     next_retry_at = NULL,
                     updated_at = datetime('now')
                 WHERE business_id = ?
                   AND ((digitax_sale_id IS NOT NULL AND digitax_sale_id = ?)
                        OR (? IS NOT NULL AND trader_invoice_number = ?))",
            )
            .bind(&parsed.error_message)
            .bind(&company_id)
            .bind(&parsed.remote_id)
            .bind(trader_inv)
            .bind(trader_inv)
            .execute(&state.db)
            .await
            .ok();
        }
    } else if event_type.starts_with("item.") {
        if let Some(dt_id) = data.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            sqlx::query(
                "UPDATE fiscal_item_map SET synced_at = datetime('now'), updated_at = datetime('now')
                 WHERE business_id = ? AND digitax_item_id = ?",
            )
            .bind(&company_id)
            .bind(dt_id)
            .execute(&state.db)
            .await
            .ok();
        }
    }

    smeazy_common::audit::audit(
        &state.db,
        smeazy_common::audit::AuditEntry::new(
            &company_id,
            "fiscal.webhook_received",
            "fiscal_webhook",
            format!("Processed DigiTax webhook {} ({})", webhook_id, event_type),
        ),
    )
    .await;

    Ok((StatusCode::OK, Json(json!({ "ok": true, "event": event_type }))))
}

/// Spawn the background DigiTax outbox drainer (runs every 20 seconds; disabled in `LAN_CLIENT` mode).
pub fn spawn_fiscal_worker(state: FiscalApiState) {
    if state.runtime_mode.eq_ignore_ascii_case("LAN_CLIENT") {
        tracing::info!("⏸️  Fiscal background worker suppressed in LAN_CLIENT mode");
        return;
    }
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(20));
        loop {
            interval.tick().await;
            let (processed, completed, failed) = process_outbox_batch(&state, None, 15).await;
            if processed > 0 {
                tracing::info!(
                    "🧾 DigiTax fiscal worker: processed={} completed={} failed={}",
                    processed,
                    completed,
                    failed
                );
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::{is_sensitive_setting_key, sanitize_row_for_cloud_sync, SYNC_TABLES};
    use smeazy_common::sync_outbox::{is_forbidden_sync_table, sanitize_sync_value};

    #[test]
    fn digitax_secrets_and_config_tables_are_strictly_excluded_from_cloud_sync() {
        assert!(!SYNC_TABLES.iter().any(|(t, _)| *t == "company_fiscal_config"));
        assert!(!SYNC_TABLES.iter().any(|(t, _)| *t == "fiscal_webhook_events"));
        assert!(is_forbidden_sync_table("company_fiscal_config"));
        assert!(is_forbidden_sync_table("fiscal_webhook_events"));
        assert!(is_sensitive_setting_key("digitax_api_key"));
        assert!(is_sensitive_setting_key("digitax_webhook_secret"));

        let mut row = serde_json::Map::new();
        row.insert("company_id".into(), json!("biz_1"));
        row.insert("api_key_enc".into(), json!("enc:v1:secret"));
        row.insert("webhook_secret_enc".into(), json!("enc:v1:whsec"));
        assert!(!sanitize_row_for_cloud_sync("company_fiscal_config", &mut row));

        let mut payload = json!({
            "id": "ord_1",
            "api_key_enc": "enc:v1:secret",
            "webhook_secret_enc": "enc:v1:whsec",
            "digitax_api_key": "raw_key",
            "total": 1200.0
        });
        sanitize_sync_value(&mut payload);
        assert!(payload.get("api_key_enc").is_none());
        assert!(payload.get("webhook_secret_enc").is_none());
        assert!(payload.get("digitax_api_key").is_none());
        assert_eq!(payload["total"], 1200.0);
    }

    #[test]
    fn mask_secret_key_never_leaks_full_value() {
        let secret = "dt_live_998877665544332211";
        let masked = mask_secret_key(secret);
        assert_ne!(masked, secret);
        assert!(masked.starts_with("dt_l"));
        assert!(masked.ends_with("2211"));
        assert!(masked.contains("••••"));
    }
}
