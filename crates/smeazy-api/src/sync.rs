//! Full-database SQLite <-> Supabase PostgreSQL bidirectional sync engine (v3.1.0).
//!
//! Mirrors every SMEazy table via Supabase PostgREST so:
//! - Local offline-first POS terminals keep working seamlessly without internet.
//! - Whenever online, local SQLite pushes & pulls all tables to/from Supabase.
//! - Remote Windows, Android, or Web devices can bootstrap from Supabase Cloud
//!   and sign in remotely with their normal staff email/password or POS PIN.

use axum::{
    extract::{Query, State},
    http::StatusCode,
    middleware,
    routing::{get, post},
    Extension, Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use smeazy_common::{
    middleware::{require_auth, AuthState},
    ApiError, ApiResponse,
};
use smeazy_domain::TenantContext;
use sqlx::{Column, Row, SqlitePool, TypeInfo, ValueRef};
use std::sync::Arc;
use tokio::sync::Mutex;

use crate::crypto::encrypt_secret;
use crate::sync_engine::{
    drain_outbox_batch, ensure_sync_config_row, get_public_sync_config,
    pull_incremental_from_cloud, reject_if_service_role_key, resolve_valid_access_token,
    restore_cloud_backup, run_cloud_backup_now, sign_in_supabase_auth, SyncConfigRow,
    SyncOutboxRow, SyncSnapshotRow,
};

#[derive(Clone)]
pub struct SyncState {
    pub db: SqlitePool,
    pub db_path: Arc<String>,
    pub master_secret: Arc<String>,
    pub runtime_mode: Arc<String>,
    pub client: reqwest::Client,
    /// Prevent overlapping sync runs (e.g. manual click while background tick runs).
    pub lock: Arc<Mutex<()>>,
}

impl SyncState {
    pub fn new(db: SqlitePool, db_path: String, master_secret: String, runtime_mode: String) -> Self {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            db,
            db_path: Arc::new(db_path),
            master_secret: Arc::new(master_secret),
            runtime_mode: Arc::new(runtime_mode),
            client,
            lock: Arc::new(Mutex::new(())),
        }
    }
}

/// Ordered parent-first so foreign key constraints are satisfied during push & pull.
/// Tuple: (table_name, conflict_primary_key_columns)
pub(crate) const SYNC_TABLES: &[(&str, &[&str])] = &[
    ("tenants", &["id"]),
    ("users", &["id"]),
    ("user_profiles", &["user_id"]),
    ("user_roles", &["id"]),
    ("businesses", &["id"]),
    ("company_licenses", &["company_id"]),
    ("staff_records", &["id"]),
    ("staff_roles", &["id"]),
    ("staff_rfid_tags", &["id"]),
    ("staff_shifts", &["id"]),
    ("registers", &["id"]),
    ("register_categories", &["id"]),
    ("product_categories", &["id"]),
    ("inventory_items", &["id"]),
    ("recipe_components", &["id"]),
    ("suppliers", &["id"]),
    ("requisitions", &["id"]),
    ("requisition_lines", &["id"]),
    ("inventory_batches", &["id"]),
    ("inventory_movements", &["id"]),
    ("stock_takes", &["id"]),
    ("stock_take_lines", &["id"]),
    ("floor_tables", &["id"]),
    ("customers", &["id"]),
    ("pos_orders", &["id"]),
    ("pos_order_items", &["id"]),
    ("payment_records", &["id"]),
    ("tab_settlements", &["idempotency_key"]),
    ("refund_requests", &["id"]),
    ("kitchen_orders", &["id"]),
    ("kitchen_order_items", &["id"]),
    ("accommodation_rooms", &["id"]),
    ("event_venues", &["id"]),
    ("bookings", &["id"]),
    ("business_settings", &["business_id", "key"]),
    ("receipt_templates", &["id"]),
    ("wallet_ledger", &["id"]),
    ("audit_logs", &["id"]),
    ("table_service_requests", &["id"]),
];

/// Returns true if a `business_settings.key` stores a secret/credential that MUST NEVER be pushed to cloud snapshots.
pub fn is_sensitive_setting_key(key: &str) -> bool {
    let k = key.trim().to_ascii_lowercase();
    k.contains("secret")
        || k.contains("passkey")
        || k.contains("password")
        || k.contains("private_key")
        || k.contains("api_key")
        || k.contains("access_token")
        || k.starts_with("daraja_")
        || k.starts_with("mpesa_consumer_")
        || k.starts_with("jwt_")
        || k.starts_with("risiti_")
        || k.starts_with("digitax_")
        || k == "supabase_service_key"
        || k == "members_supabase_key"
        || k == "members_pos_staff_api_key"
        || k == "pos_staff_api_key"
}

/// Sanitize a SQLite row before pushing to Supabase Cloud.
/// Returns `false` if the entire row must be withheld from cloud sync (e.g. secret `business_settings` rows).
///
/// STRICT ZERO-SECRETS GUARANTEE:
/// - `company_fiscal_config` and `fiscal_webhook_events` are excluded from `SYNC_TABLES`.
/// - `users.password_hash` is scrubbed to `""` (never pushed).
/// - `staff_records.pos_pin` is scrubbed to `null` (never pushed).
/// - `company_licenses.license_number_stored` is scrubbed to `""` (masked key only).
/// - All secret `business_settings` rows (Daraja/M-Pesa passkeys, Risiti API keys, JWT secrets,
///   Supabase service keys, Members bridge keys) are withheld from cloud sync.
pub fn sanitize_row_for_cloud_sync(table: &str, row: &mut Map<String, Value>) -> bool {
    match table {
        "company_fiscal_config" | "fiscal_webhook_events" => return false,
        "users" => {
            row.insert("password_hash".to_string(), Value::String(String::new()));
        }
        "staff_records" => {
            row.insert("pos_pin".to_string(), Value::Null);
        }
        "staff_rfid_tags" => {
            row.insert("token_hash".to_string(), Value::Null);
        }
        "company_licenses" => {
            row.insert("license_number_stored".to_string(), Value::String(String::new()));
        }
        "business_settings" => {
            let key = row.get("key").and_then(|v| v.as_str()).unwrap_or("");
            if is_sensitive_setting_key(key) {
                return false;
            }
        }
        _ => {}
    }
    // Belt-and-suspenders scrub on any unknown table row
    row.remove("api_key_enc");
    row.remove("webhook_secret_enc");
    true
}

#[derive(Debug, Clone)]
pub struct SupabaseConfig {
    pub url: String,
    /// Publishable / Anon key used exclusively for the `apikey` header (NEVER service_role).
    pub api_key: String,
    /// Authenticated user Bearer JWT when signed in via Supabase Auth (falls back to `api_key` only for legacy setups).
    pub bearer_token: String,
    pub auto_sync: bool,
    pub interval_secs: u64,
}

#[derive(Debug, Serialize)]
pub struct SyncTableReport {
    pub table: String,
    pub rows: usize,
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SyncRunResult {
    pub direction: String,
    pub tables_synced: usize,
    pub total_rows: usize,
    pub errors: Vec<String>,
    pub details: Vec<SyncTableReport>,
    pub timestamp: String,
}

#[derive(Debug, Deserialize)]
pub struct SupabaseCredentialsReq {
    pub supabase_url: Option<String>,
    pub supabase_key: Option<String>,
    pub supabase_anon_key: Option<String>,
    pub auth_email: Option<String>,
    pub auth_password: Option<String>,
    pub auto_sync: Option<bool>,
    pub runtime_mode: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateSyncConfigReq {
    pub supabase_url: Option<String>,
    pub supabase_anon_key: Option<String>,
    pub sync_enabled: Option<bool>,
    pub runtime_mode: Option<String>,
    pub device_name: Option<String>,
    pub auth_email: Option<String>,
    pub auth_password: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct RestoreBackupReq {
    pub storage_path: String,
    pub expected_sha256: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct OutboxQuery {
    pub status: Option<String>,
    pub limit: Option<i64>,
}

fn normalize_supabase_url(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_string()
}

/// Load Supabase credentials from `sync_config` (preferred, authenticated JWT) or legacy `business_settings`.
/// NEVER loads or uses `supabase_service_key` / `service_role`.
pub async fn load_supabase_config_ext(
    state: &SyncState,
    business_id: Option<&str>,
) -> Option<SupabaseConfig> {
    // 1. Prefer v4.2.0 `sync_config` with authenticated user JWT
    let sc_row: Option<SyncConfigRow> = if let Some(bid) = business_id {
        sqlx::query_as("SELECT * FROM sync_config WHERE company_id=? LIMIT 1")
            .bind(bid)
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten()
    } else {
        sqlx::query_as("SELECT * FROM sync_config WHERE supabase_url IS NOT NULL LIMIT 1")
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten()
    };

    if let Some(ref sc) = sc_row {
        if let (Some(ref u), Some(ref k)) = (&sc.supabase_url, &sc.supabase_anon_key) {
            if !u.trim().is_empty() && !k.trim().is_empty() && reject_if_service_role_key(k).is_ok() {
                let bearer = resolve_valid_access_token(&state.db, &state.client, &state.master_secret, sc)
                    .await
                    .unwrap_or_else(|_| k.trim().to_string());
                return Some(SupabaseConfig {
                    url: normalize_supabase_url(u),
                    api_key: k.trim().to_string(),
                    bearer_token: bearer,
                    auto_sync: sc.sync_enabled != 0 && sc.runtime_mode != "LAN_CLIENT",
                    interval_secs: 45,
                });
            }
        }
    }

    // 2. Fallback to legacy `business_settings` (anon key only — NEVER service_role!)
    let rows: Vec<(String, Option<String>)> = if let Some(bid) = business_id {
        sqlx::query_as("SELECT key, value FROM business_settings WHERE business_id=? AND key LIKE 'supabase_%'")
            .bind(bid)
            .fetch_all(&state.db)
            .await
            .unwrap_or_default()
    } else {
        sqlx::query_as("SELECT key, value FROM business_settings WHERE key LIKE 'supabase_%'")
            .fetch_all(&state.db)
            .await
            .unwrap_or_default()
    };

    let mut map = std::collections::HashMap::new();
    for (k, v) in rows {
        if let Some(val) = v {
            if !val.trim().is_empty() {
                map.insert(k, val.trim().to_string());
            }
        }
    }

    let url = map
        .get("supabase_url")
        .cloned()
        .or_else(|| std::env::var("SUPABASE_URL").ok().filter(|s| !s.trim().is_empty()))?;

    let api_key = map
        .get("supabase_anon_key")
        .cloned()
        .or_else(|| std::env::var("SUPABASE_ANON_KEY").ok().filter(|s| !s.trim().is_empty()))?;

    if reject_if_service_role_key(&api_key).is_err() {
        tracing::error!("Refusing to use a Supabase service_role key inside SMEazy POS");
        return None;
    }

    let auto_sync = map.get("supabase_auto_sync").map(|v| v == "true").unwrap_or(false);
    let interval_secs = map
        .get("supabase_sync_interval_secs")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(60)
        .clamp(15, 3600);

    Some(SupabaseConfig {
        url: normalize_supabase_url(&url),
        bearer_token: api_key.clone(),
        api_key,
        auto_sync,
        interval_secs,
    })
}

async fn set_sync_meta(db: &SqlitePool, key: &str, value: &str) {
    let _ = sqlx::query(
        "INSERT INTO sync_metadata (key, value, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')",
    )
    .bind(key)
    .bind(value)
    .execute(db)
    .await;
}

async fn get_sync_meta(db: &SqlitePool) -> std::collections::HashMap<String, String> {
    sqlx::query_as::<_, (String, String)>("SELECT key, value FROM sync_metadata")
        .fetch_all(db)
        .await
        .unwrap_or_default()
        .into_iter()
        .collect()
}

/// Convert a dynamic SQLite row into a serde_json Map suitable for Supabase PostgREST.
fn sqlite_row_to_json(row: &sqlx::sqlite::SqliteRow) -> Map<String, Value> {
    let mut map = Map::new();
    for (idx, col) in row.columns().iter().enumerate() {
        let name = col.name().to_string();
        let val = match row.try_get_raw(idx) {
            Ok(raw) if raw.is_null() => Value::Null,
            Ok(raw) => {
                let ti = raw.type_info();
                match ti.name() {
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
                    "BOOLEAN" => row
                        .try_get::<bool, _>(idx)
                        .map(|b| Value::from(if b { 1 } else { 0 }))
                        .unwrap_or(Value::Null),
                    _ => {
                        if let Ok(s) = row.try_get::<String, _>(idx) {
                            Value::String(s)
                        } else if let Ok(i) = row.try_get::<i64, _>(idx) {
                            Value::from(i)
                        } else if let Ok(f) = row.try_get::<f64, _>(idx) {
                            serde_json::Number::from_f64(f)
                                .map(Value::Number)
                                .unwrap_or(Value::Null)
                        } else {
                            Value::Null
                        }
                    }
                }
            }
            Err(_) => Value::Null,
        };
        map.insert(name, val);
    }
    map
}

/// Push all local SQLite tables to Supabase PostgREST using idempotent upserts.
pub async fn push_all_tables(state: &SyncState, cfg: &SupabaseConfig) -> SyncRunResult {
    let mut total_rows = 0usize;
    let mut tables_synced = 0usize;
    let mut errors = Vec::new();
    let mut details = Vec::new();

    for (table, pk_cols) in SYNC_TABLES {
        let query_sql = format!("SELECT * FROM {}", table);
        let rows = match sqlx::query(&query_sql).fetch_all(&state.db).await {
            Ok(r) => r,
            Err(e) => {
                let msg = format!("{}: local read failed ({})", table, e);
                errors.push(msg.clone());
                details.push(SyncTableReport { table: (*table).to_string(), rows: 0, error: Some(msg) });
                continue;
            }
        };

        if rows.is_empty() {
            tables_synced += 1;
            details.push(SyncTableReport { table: (*table).to_string(), rows: 0, error: None });
            continue;
        }

        let json_rows: Vec<Value> = rows
            .iter()
            .filter_map(|r| {
                let mut obj = sqlite_row_to_json(r);
                if sanitize_row_for_cloud_sync(table, &mut obj) {
                    Some(Value::Object(obj))
                } else {
                    None
                }
            })
            .collect();
        if json_rows.is_empty() {
            tables_synced += 1;
            details.push(SyncTableReport { table: (*table).to_string(), rows: 0, error: None });
            continue;
        }
        let on_conflict = pk_cols.join(",");
        let endpoint = format!("{}/rest/v1/{}?on_conflict={}", cfg.url, table, on_conflict);

        let mut table_err: Option<String> = None;
        let mut pushed_for_table = 0usize;

        for chunk in json_rows.chunks(200) {
            let resp = state
                .client
                .post(&endpoint)
                .header("apikey", &cfg.api_key)
                .header("Authorization", format!("Bearer {}", cfg.bearer_token))
                .header("Content-Type", "application/json")
                .header("Prefer", "resolution=merge-duplicates,return=minimal")
                .json(chunk)
                .send()
                .await;

            match resp {
                Ok(r) if r.status().is_success() => {
                    pushed_for_table += chunk.len();
                }
                Ok(r) => {
                    let status = r.status();
                    let body = r.text().await.unwrap_or_default();
                    table_err = Some(format!("{}: HTTP {} — {}", table, status, body.chars().take(240).collect::<String>()));
                    break;
                }
                Err(e) => {
                    table_err = Some(format!("{}: network error — {}", table, e));
                    break;
                }
            }
        }

        if let Some(err) = table_err {
            errors.push(err.clone());
            details.push(SyncTableReport { table: (*table).to_string(), rows: pushed_for_table, error: Some(err) });
        } else {
            tables_synced += 1;
            total_rows += pushed_for_table;
            details.push(SyncTableReport { table: (*table).to_string(), rows: pushed_for_table, error: None });
        }
    }

    let now = chrono::Utc::now().to_rfc3339();
    set_sync_meta(&state.db, "last_push_at", &now).await;
    set_sync_meta(&state.db, "last_push_rows", &total_rows.to_string()).await;
    if errors.is_empty() {
        set_sync_meta(&state.db, "last_error", "").await;
    } else {
        set_sync_meta(&state.db, "last_error", &errors[0]).await;
    }

    SyncRunResult {
        direction: "push".to_string(),
        tables_synced,
        total_rows,
        errors,
        details,
        timestamp: now,
    }
}

/// Pull all tables from Supabase PostgREST and upsert them cleanly into local SQLite.
pub async fn pull_all_tables(state: &SyncState, cfg: &SupabaseConfig) -> SyncRunResult {
    let mut total_rows = 0usize;
    let mut tables_synced = 0usize;
    let mut errors = Vec::new();
    let mut details = Vec::new();

    // Fetch all remote rows first before touching local SQLite so network errors leave DB untouched.
    let mut fetched: Vec<(&str, &[&str], Vec<Map<String, Value>>)> = Vec::new();

    for (table, pk_cols) in SYNC_TABLES {
        let mut table_rows: Vec<Map<String, Value>> = Vec::new();
        let mut offset = 0usize;
        let page_size = 1000usize;
        let mut table_err: Option<String> = None;

        loop {
            let endpoint = format!("{}/rest/v1/{}?select=*", cfg.url, table);
            let range_header = format!("{}-{}", offset, offset + page_size - 1);
            let resp = state
                .client
                .get(&endpoint)
                .header("apikey", &cfg.api_key)
                .header("Authorization", format!("Bearer {}", cfg.bearer_token))
                .header("Range", range_header)
                .send()
                .await;

            match resp {
                Ok(r) if r.status().is_success() => {
                    let page: Vec<Value> = match r.json().await {
                        Ok(v) => v,
                        Err(e) => {
                            table_err = Some(format!("{}: JSON parse error — {}", table, e));
                            break;
                        }
                    };
                    let got = page.len();
                    for item in page {
                        if let Value::Object(map) = item {
                            table_rows.push(map);
                        }
                    }
                    if got < page_size {
                        break;
                    }
                    offset += page_size;
                }
                Ok(r) => {
                    let status = r.status();
                    let body = r.text().await.unwrap_or_default();
                    table_err = Some(format!("{}: HTTP {} — {}", table, status, body.chars().take(240).collect::<String>()));
                    break;
                }
                Err(e) => {
                    table_err = Some(format!("{}: network error — {}", table, e));
                    break;
                }
            }
        }

        if let Some(err) = table_err {
            errors.push(err.clone());
            details.push(SyncTableReport { table: (*table).to_string(), rows: 0, error: Some(err) });
        } else {
            fetched.push((*table, *pk_cols, table_rows));
        }
    }

    // Apply upserts on a dedicated connection with foreign_keys temporarily disabled so out-of-order rows never fail.
    if let Ok(mut conn) = state.db.acquire().await {
        let _ = sqlx::query("PRAGMA foreign_keys = OFF").execute(&mut *conn).await;

        for (table, pk_cols, rows) in fetched {
            if rows.is_empty() {
                tables_synced += 1;
                details.push(SyncTableReport { table: table.to_string(), rows: 0, error: None });
                continue;
            }

            // Discover local SQLite columns for this table so unknown remote columns are safely ignored.
            let pragma_sql = format!("PRAGMA table_info({})", table);
            let local_cols: Vec<String> = sqlx::query(&pragma_sql)
                .fetch_all(&mut *conn)
                .await
                .unwrap_or_default()
                .into_iter()
                .filter_map(|r| r.try_get::<String, _>("name").ok())
                .collect();

            if local_cols.is_empty() {
                continue;
            }

            let mut applied = 0usize;
            let mut table_err: Option<String> = None;

            for map in &rows {
                // Never allow cloud pull to overwrite local sensitive settings
                if table == "business_settings" {
                    let key = map.get("key").and_then(|v| v.as_str()).unwrap_or("");
                    if is_sensitive_setting_key(key) {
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
                let update_clauses: Vec<String> = col_names
                    .iter()
                    .filter(|c| !pk_cols.contains(c))
                    .map(|c| {
                        // Preserve local credentials if cloud snapshot contains scrubbed/empty values
                        if (table == "users" && *c == "password_hash")
                            || (table == "company_licenses" && *c == "license_number_stored")
                        {
                            format!(
                                "{0}=CASE WHEN excluded.{0} IS NOT NULL AND excluded.{0} != '' THEN excluded.{0} ELSE {1}.{0} END",
                                c, table
                            )
                        } else if table == "staff_records" && *c == "pos_pin" {
                            format!(
                                "pos_pin=CASE WHEN excluded.pos_pin IS NOT NULL AND excluded.pos_pin != '' THEN excluded.pos_pin ELSE staff_records.pos_pin END"
                            )
                        } else if table == "staff_rfid_tags" && *c == "token_hash" {
                            format!(
                                "token_hash=CASE WHEN excluded.token_hash IS NOT NULL AND excluded.token_hash != '' THEN excluded.token_hash ELSE staff_rfid_tags.token_hash END"
                            )
                        } else {
                            format!("{}=excluded.{}", c, c)
                        }
                    })
                    .collect();

                let sql = if update_clauses.is_empty() {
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
                        update_clauses.join(", ")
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

                if let Err(e) = q.execute(&mut *conn).await {
                    table_err = Some(format!("{}: local upsert failed ({})", table, e));
                    break;
                }
                applied += 1;
            }

            if let Some(err) = table_err {
                errors.push(err.clone());
                details.push(SyncTableReport { table: table.to_string(), rows: applied, error: Some(err) });
            } else {
                tables_synced += 1;
                total_rows += applied;
                details.push(SyncTableReport { table: table.to_string(), rows: applied, error: None });
            }
        }

        let _ = sqlx::query("PRAGMA foreign_keys = ON").execute(&mut *conn).await;
    }

    let now = chrono::Utc::now().to_rfc3339();
    set_sync_meta(&state.db, "last_pull_at", &now).await;
    set_sync_meta(&state.db, "last_pull_rows", &total_rows.to_string()).await;
    if errors.is_empty() {
        set_sync_meta(&state.db, "last_error", "").await;
    } else {
        set_sync_meta(&state.db, "last_error", &errors[0]).await;
    }

    SyncRunResult {
        direction: "pull".to_string(),
        tables_synced,
        total_rows,
        errors,
        details,
        timestamp: now,
    }
}

// ── HTTP Handlers ────────────────────────────────────────────────────────────

pub async fn sync_status(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    let bid = ctx.business_id.map(|b| b.to_string());
    let cfg = load_supabase_config_ext(&st, bid.as_deref()).await;
    let meta = get_sync_meta(&st.db).await;
    let sc_pub = if let Some(ref b) = bid {
        get_public_sync_config(&st.db, b, &st.runtime_mode).await.ok()
    } else {
        None
    };

    Ok(ApiResponse::ok(json!({
        "configured": cfg.is_some() || sc_pub.as_ref().map(|s| s.supabase_url.is_some() && s.has_anon_key).unwrap_or(false),
        "supabase_url": sc_pub.as_ref().and_then(|s| s.supabase_url.clone()).or_else(|| cfg.as_ref().map(|c| c.url.clone())),
        "auto_sync": sc_pub.as_ref().map(|s| s.sync_enabled).unwrap_or_else(|| cfg.as_ref().map(|c| c.auto_sync).unwrap_or(false)),
        "interval_secs": cfg.as_ref().map(|c| c.interval_secs).unwrap_or(45),
        "tables_count": SYNC_TABLES.len(),
        "runtime_mode": sc_pub.as_ref().map(|s| s.runtime_mode.clone()).unwrap_or_else(|| st.runtime_mode.to_string()),
        "device_id": sc_pub.as_ref().map(|s| s.device_id.clone()),
        "device_name": sc_pub.as_ref().map(|s| s.device_name.clone()),
        "auth_email": sc_pub.as_ref().and_then(|s| s.auth_email.clone()),
        "authenticated": sc_pub.as_ref().map(|s| s.authenticated).unwrap_or(false),
        "auth_expired": sc_pub.as_ref().map(|s| s.auth_expired).unwrap_or(false),
        "pending_outbox_count": sc_pub.as_ref().map(|s| s.pending_outbox_count).unwrap_or(0),
        "failed_outbox_count": sc_pub.as_ref().map(|s| s.failed_outbox_count).unwrap_or(0),
        "synced_outbox_count": sc_pub.as_ref().map(|s| s.synced_outbox_count).unwrap_or(0),
        "last_pull_cursor": sc_pub.as_ref().map(|s| s.last_pull_cursor).unwrap_or(0),
        "last_push_at": sc_pub.as_ref().and_then(|s| s.last_push_at.clone()).or_else(|| meta.get("last_push_at").cloned()),
        "last_push_rows": meta.get("last_push_rows").and_then(|s| s.parse::<usize>().ok()).unwrap_or(0),
        "last_pull_at": sc_pub.as_ref().and_then(|s| s.last_pull_at.clone()).or_else(|| meta.get("last_pull_at").cloned()),
        "last_pull_rows": meta.get("last_pull_rows").and_then(|s| s.parse::<usize>().ok()).unwrap_or(0),
        "last_backup_at": sc_pub.as_ref().and_then(|s| s.last_backup_at.clone()),
        "last_backup_size_bytes": sc_pub.as_ref().and_then(|s| s.last_backup_size_bytes),
        "last_error": sc_pub.as_ref().and_then(|s| s.last_error.clone()).or_else(|| meta.get("last_error").filter(|s| !s.is_empty()).cloned()),
    })))
}

pub async fn get_sync_config_handler(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let pub_cfg = get_public_sync_config(&st.db, &bid, &st.runtime_mode)
        .await
        .map_err(ApiError::from)?;
    Ok(ApiResponse::ok(serde_json::to_value(pub_cfg).unwrap_or_else(|_| json!({}))))
}

pub async fn update_sync_config_handler(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
    Json(req): Json<UpdateSyncConfigReq>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Only operational managers and admins can configure Cloud Sync"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let existing = ensure_sync_config_row(&st.db, &bid, &st.runtime_mode)
        .await
        .map_err(ApiError::from)?;

    let next_url = req
        .supabase_url
        .as_deref()
        .map(normalize_supabase_url)
        .filter(|s| !s.is_empty())
        .or(existing.supabase_url.clone());

    let next_anon = match req.supabase_anon_key.as_deref().map(str::trim) {
        Some(k) if !k.is_empty() => {
            reject_if_service_role_key(k).map_err(ApiError::bad_request)?;
            Some(k.to_string())
        }
        _ => existing.supabase_anon_key.clone(),
    };

    let next_mode = match req.runtime_mode.as_deref() {
        Some(m @ ("HOST_SERVER" | "LAN_CLIENT" | "STANDALONE_MOBILE")) => m.to_string(),
        _ => existing.runtime_mode.clone(),
    };
    let next_device_name = req
        .device_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or(existing.device_name.clone());
    let next_enabled = req
        .sync_enabled
        .map(|b| if b && next_mode != "LAN_CLIENT" { 1i64 } else { 0i64 })
        .unwrap_or(if next_mode == "LAN_CLIENT" { 0 } else { existing.sync_enabled });

    let mut next_email = req
        .auth_email
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or(existing.auth_email.clone());
    let mut next_user_id = existing.auth_user_id.clone();
    let mut next_access_enc = existing.access_token_enc.clone();
    let mut next_refresh_enc = existing.refresh_token_enc.clone();
    let mut next_expires = existing.access_token_expires_at.clone();

    // If an email + password was supplied, sign in via Supabase Auth immediately and store tokens encrypted!
    if let (Some(ref email), Some(ref pass)) = (
        next_email.as_deref(),
        req.auth_password.as_deref().filter(|p| !p.is_empty()),
    ) {
        let u = next_url
            .as_deref()
            .ok_or_else(|| ApiError::bad_request("Supabase Project URL is required to sign in"))?;
        let k = next_anon
            .as_deref()
            .ok_or_else(|| ApiError::bad_request("Supabase Publishable / Anon Key is required to sign in"))?;
        let (uid, access_tok, refresh_tok, exp_at) =
            sign_in_supabase_auth(&st.client, u, k, email, pass)
                .await
                .map_err(ApiError::bad_request)?;
        next_email = Some(email.to_string());
        next_user_id = Some(uid);
        next_access_enc = Some(encrypt_secret(&st.master_secret, &access_tok).map_err(ApiError::internal)?);
        next_refresh_enc = if !refresh_tok.is_empty() {
            Some(encrypt_secret(&st.master_secret, &refresh_tok).map_err(ApiError::internal)?)
        } else {
            None
        };
        next_expires = Some(exp_at);
    }

    sqlx::query(
        "UPDATE sync_config
         SET device_name=?, runtime_mode=?, supabase_url=?, supabase_anon_key=?, sync_enabled=?,
             auth_email=?, auth_user_id=?, access_token_enc=?, refresh_token_enc=?,
             access_token_expires_at=?, last_error=NULL, updated_at=datetime('now')
         WHERE company_id=?",
    )
    .bind(&next_device_name)
    .bind(&next_mode)
    .bind(&next_url)
    .bind(&next_anon)
    .bind(next_enabled)
    .bind(&next_email)
    .bind(&next_user_id)
    .bind(&next_access_enc)
    .bind(&next_refresh_enc)
    .bind(&next_expires)
    .bind(&bid)
    .execute(&st.db)
    .await
    .map_err(ApiError::from)?;

    // Mirror non-secret URL/anon key into business_settings so QR TableAlertsWidget stays aligned
    if let Some(ref u) = next_url {
        let _ = sqlx::query(
            "INSERT INTO business_settings (business_id, key, value, updated_at) VALUES (?, 'supabase_url', ?, datetime('now'))
             ON CONFLICT(business_id, key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')",
        )
        .bind(&bid)
        .bind(u)
        .execute(&st.db)
        .await;
    }
    if let Some(ref k) = next_anon {
        let _ = sqlx::query(
            "INSERT INTO business_settings (business_id, key, value, updated_at) VALUES (?, 'supabase_anon_key', ?, datetime('now'))
             ON CONFLICT(business_id, key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')",
        )
        .bind(&bid)
        .bind(k)
        .execute(&st.db)
        .await;
    }

    smeazy_common::audit::audit(
        &st.db,
        smeazy_common::audit::AuditEntry::new(
            &bid,
            "sync.config_update",
            "sync",
            format!(
                "Updated Cloud Sync config (mode={}, enabled={}, auth_email={})",
                next_mode,
                next_enabled != 0,
                next_email.as_deref().unwrap_or("none")
            ),
        )
        .actor(ctx.user_id.to_string()),
    )
    .await;

    let pub_cfg = get_public_sync_config(&st.db, &bid, &st.runtime_mode)
        .await
        .map_err(ApiError::from)?;
    Ok(ApiResponse::ok(serde_json::to_value(pub_cfg).unwrap_or_else(|_| json!({}))))
}

pub async fn disconnect_sync_handler(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Only operational managers and admins can disconnect Cloud Sync"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let _ = sqlx::query(
        "UPDATE sync_config
         SET sync_enabled=0, access_token_enc=NULL, refresh_token_enc=NULL,
             access_token_expires_at=NULL, last_error=NULL, updated_at=datetime('now')
         WHERE company_id=?",
    )
    .bind(&bid)
    .execute(&st.db)
    .await;

    smeazy_common::audit::audit(
        &st.db,
        smeazy_common::audit::AuditEntry::new(&bid, "sync.disconnect", "sync", "Disconnected Supabase Cloud Sync")
            .actor(ctx.user_id.to_string()),
    )
    .await;

    Ok(ApiResponse::ok(json!({ "disconnected": true })))
}

pub async fn list_outbox_handler(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
    Query(q): Query<OutboxQuery>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let limit = q.limit.unwrap_or(50).clamp(1, 200);
    let rows: Vec<SyncOutboxRow> = if let Some(ref st_filter) = q.status.as_deref().filter(|s| !s.is_empty() && *s != "ALL") {
        sqlx::query_as(
            "SELECT * FROM sync_outbox WHERE company_id=? AND status=? ORDER BY created_at DESC LIMIT ?",
        )
        .bind(&bid)
        .bind(st_filter)
        .bind(limit)
        .fetch_all(&st.db)
        .await
        .map_err(ApiError::from)?
    } else {
        sqlx::query_as(
            "SELECT * FROM sync_outbox WHERE company_id=? ORDER BY CASE status WHEN 'FAILED' THEN 0 WHEN 'PENDING' THEN 1 ELSE 2 END, created_at DESC LIMIT ?",
        )
        .bind(&bid)
        .bind(limit)
        .fetch_all(&st.db)
        .await
        .map_err(ApiError::from)?
    };
    let pub_cfg = get_public_sync_config(&st.db, &bid, &st.runtime_mode)
        .await
        .map_err(ApiError::from)?;
    Ok(ApiResponse::ok(json!({
        "pending_count": pub_cfg.pending_outbox_count,
        "failed_count": pub_cfg.failed_outbox_count,
        "synced_count": pub_cfg.synced_outbox_count,
        "items": rows,
    })))
}

pub async fn retry_failed_outbox_handler(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Manager or admin role required"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let res = sqlx::query(
        "UPDATE sync_outbox SET status='PENDING', next_retry_at=NULL, last_error=NULL
         WHERE company_id=? AND (status='FAILED' OR next_retry_at IS NOT NULL)",
    )
    .bind(&bid)
    .execute(&st.db)
    .await
    .map_err(ApiError::from)?;
    Ok(ApiResponse::ok(json!({ "requeued": res.rows_affected() })))
}

pub async fn push_outbox_now_handler(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let _guard = st.lock.lock().await;
    let outbox_rep = drain_outbox_batch(&st.db, &st.client, &st.master_secret, &bid).await;
    Ok(ApiResponse::ok(serde_json::to_value(outbox_rep).unwrap_or_else(|_| json!({}))))
}

pub async fn pull_incremental_now_handler(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let _guard = st.lock.lock().await;
    let pull_rep = pull_incremental_from_cloud(&st.db, &st.client, &st.master_secret, &bid).await;
    Ok(ApiResponse::ok(serde_json::to_value(pull_rep).unwrap_or_else(|_| json!({}))))
}

pub async fn backup_now_handler(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Only operational managers and admins can run Cloud Backups"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let _guard = st.lock.lock().await;
    let snap = run_cloud_backup_now(&st.db, &st.client, &st.master_secret, &bid)
        .await
        .map_err(ApiError::bad_request)?;
    smeazy_common::audit::audit(
        &st.db,
        smeazy_common::audit::AuditEntry::new(
            &bid,
            "sync.backup",
            "sync",
            format!("Uploaded gzipped cloud backup {} ({} bytes)", snap.storage_path, snap.size_bytes),
        )
        .actor(ctx.user_id.to_string()),
    )
    .await;
    Ok(ApiResponse::ok(serde_json::to_value(snap).unwrap_or_else(|_| json!({}))))
}

pub async fn list_backups_handler(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    // Best-effort refresh remote snapshot registry into local list if authenticated
    if let Ok(Some(sc)) = sqlx::query_as::<_, SyncConfigRow>(
        "SELECT * FROM sync_config WHERE company_id=? LIMIT 1",
    )
    .bind(&bid)
    .fetch_optional(&st.db)
    .await
    {
        if let (Some(ref u), Some(ref k)) = (&sc.supabase_url, &sc.supabase_anon_key) {
            if let Ok(tok) = resolve_valid_access_token(&st.db, &st.client, &st.master_secret, &sc).await {
                if let Ok(resp) = st
                    .client
                    .get(format!(
                        "{}/rest/v1/sync_snapshots?company_id=eq.{}&order=created_at.desc&limit=30",
                        u.trim_end_matches('/'),
                        bid
                    ))
                    .header("apikey", k.trim())
                    .header("Authorization", format!("Bearer {}", tok))
                    .send()
                    .await
                {
                    if resp.status().is_success() {
                        if let Ok(remote_list) = resp.json::<Vec<Value>>().await {
                            for item in remote_list {
                                if let (Some(id), Some(path), Some(sha), Some(sz)) = (
                                    item.get("id").and_then(|v| v.as_str()),
                                    item.get("storage_path").and_then(|v| v.as_str()),
                                    item.get("sha256").and_then(|v| v.as_str()),
                                    item.get("size_bytes").and_then(|v| v.as_i64()),
                                ) {
                                    let _ = sqlx::query(
                                        "INSERT OR IGNORE INTO sync_snapshots
                                         (id, company_id, device_id, storage_path, sha256, schema_version, size_bytes, row_counts_json, created_at)
                                         VALUES (?, ?, COALESCE(?, 'remote'), ?, ?, COALESCE(?, '4.2.0'), ?, COALESCE(?, '{}'), COALESCE(?, datetime('now')))",
                                    )
                                    .bind(id)
                                    .bind(&bid)
                                    .bind(item.get("device_id").and_then(|v| v.as_str()))
                                    .bind(path)
                                    .bind(sha)
                                    .bind(item.get("schema_version").and_then(|v| v.as_str()))
                                    .bind(sz)
                                    .bind(item.get("row_counts_json").map(|v| v.to_string()))
                                    .bind(item.get("created_at").and_then(|v| v.as_str()))
                                    .execute(&st.db)
                                    .await;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let list: Vec<SyncSnapshotRow> = sqlx::query_as(
        "SELECT * FROM sync_snapshots WHERE company_id=? ORDER BY created_at DESC LIMIT 30",
    )
    .bind(&bid)
    .fetch_all(&st.db)
    .await
    .map_err(ApiError::from)?;
    Ok(ApiResponse::ok(json!({ "backups": list })))
}

pub async fn restore_backup_handler(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
    Json(req): Json<RestoreBackupReq>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::is_admin(&ctx) {
        return Err(ApiError::forbidden("Only Admin or Owner accounts can restore a cloud backup"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let _guard = st.lock.lock().await;
    let res = restore_cloud_backup(
        &st.db,
        &st.db_path,
        &st.client,
        &st.master_secret,
        &bid,
        &req.storage_path,
        req.expected_sha256.as_deref(),
    )
    .await
    .map_err(ApiError::bad_request)?;

    smeazy_common::audit::audit(
        &st.db,
        smeazy_common::audit::AuditEntry::new(
            &bid,
            "sync.restore",
            "sync",
            format!("Restored cloud backup {} (pre-restore safety copy created)", req.storage_path),
        )
        .actor(ctx.user_id.to_string()),
    )
    .await;

    Ok(ApiResponse::ok(res))
}

pub async fn test_connection(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
    body: Option<Json<SupabaseCredentialsReq>>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Only operational managers and admins can test Supabase sync"));
    }
    let bid = ctx.business_id.map(|b| b.to_string());
    let saved = load_supabase_config_ext(&st, bid.as_deref()).await;
    let req = body.map(|b| b.0);

    let url = req
        .as_ref()
        .and_then(|r| r.supabase_url.clone())
        .filter(|s| !s.trim().is_empty())
        .map(|s| normalize_supabase_url(&s))
        .or_else(|| saved.as_ref().map(|c| c.url.clone()))
        .ok_or_else(|| ApiError::bad_request("Supabase URL is required"))?;

    let key = req
        .as_ref()
        .and_then(|r| r.supabase_key.clone().or_else(|| r.supabase_anon_key.clone()))
        .filter(|s| !s.trim().is_empty())
        .or_else(|| saved.as_ref().map(|c| c.api_key.clone()))
        .ok_or_else(|| ApiError::bad_request("Supabase Publishable / Anon Key is required"))?;
    reject_if_service_role_key(&key).map_err(ApiError::bad_request)?;

    let bearer = if let (Some(em), Some(pw)) = (
        req.as_ref().and_then(|r| r.auth_email.as_deref()).filter(|s| !s.trim().is_empty()),
        req.as_ref().and_then(|r| r.auth_password.as_deref()).filter(|s| !s.is_empty()),
    ) {
        let (_, access_tok, _, _) = sign_in_supabase_auth(&st.client, &url, &key, em, pw)
            .await
            .map_err(ApiError::bad_request)?;
        access_tok
    } else {
        saved.as_ref().map(|c| c.bearer_token.clone()).unwrap_or_else(|| key.clone())
    };

    let endpoint = format!("{}/rest/v1/businesses?select=id,name&limit=5", url);
    let resp = st
        .client
        .get(&endpoint)
        .header("apikey", &key)
        .header("Authorization", format!("Bearer {}", bearer))
        .send()
        .await
        .map_err(|e| ApiError::bad_request(format!("Could not reach Supabase: {}", e)))?;

    if !resp.status().is_success() {
        let code = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(ApiError::bad_request(format!(
            "Supabase returned HTTP {} — make sure you ran supabase/full_schema.sql in the SQL Editor. ({})",
            code,
            txt.chars().take(200).collect::<String>()
        )));
    }

    let businesses: Vec<Value> = resp.json().await.unwrap_or_default();
    Ok(ApiResponse::ok(json!({
        "connected": true,
        "schema_ready": true,
        "remote_businesses": businesses.len(),
        "businesses": businesses,
    })))
}

pub async fn push_sync(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<SyncRunResult>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Only operational managers and admins can push to Supabase"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let cfg = load_supabase_config_ext(&st, Some(&bid))
        .await
        .ok_or_else(|| ApiError::bad_request("Configure Supabase URL & Key in Settings first"))?;

    let _guard = st.lock.lock().await;
    let _outbox = drain_outbox_batch(&st.db, &st.client, &st.master_secret, &bid).await;
    let res = push_all_tables(&st, &cfg).await;

    smeazy_common::audit::audit(
        &st.db,
        smeazy_common::audit::AuditEntry::new(
            &bid,
            "sync.push",
            "sync",
            format!(
                "Pushed {} rows across {}/{} tables to Supabase ({} error(s))",
                res.total_rows,
                res.tables_synced,
                SYNC_TABLES.len(),
                res.errors.len()
            ),
        )
        .actor(ctx.user_id.to_string()),
    )
    .await;

    Ok(ApiResponse::ok(res))
}

pub async fn pull_sync(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<SyncRunResult>>), ApiError> {
    if !smeazy_common::roles::can_view_analytics(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to pull from Supabase"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let cfg = load_supabase_config_ext(&st, Some(&bid))
        .await
        .ok_or_else(|| ApiError::bad_request("Configure Supabase URL & Key in Settings first"))?;

    let _guard = st.lock.lock().await;
    let _inc = pull_incremental_from_cloud(&st.db, &st.client, &st.master_secret, &bid).await;
    let res = pull_all_tables(&st, &cfg).await;

    smeazy_common::audit::audit(
        &st.db,
        smeazy_common::audit::AuditEntry::new(
            &bid,
            "sync.pull",
            "sync",
            format!(
                "Pulled {} rows across {}/{} tables from Supabase ({} error(s))",
                res.total_rows,
                res.tables_synced,
                SYNC_TABLES.len(),
                res.errors.len()
            ),
        )
        .actor(ctx.user_id.to_string()),
    )
    .await;

    Ok(ApiResponse::ok(res))
}

pub async fn full_sync(
    State(st): State<SyncState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    if !smeazy_common::roles::can_view_analytics(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to run full Supabase sync"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let cfg = load_supabase_config_ext(&st, Some(&bid))
        .await
        .ok_or_else(|| ApiError::bad_request("Configure Supabase URL & Key in Settings first"))?;

    let _guard = st.lock.lock().await;
    let outbox_res = if smeazy_common::roles::is_manager_or_admin(&ctx) {
        Some(drain_outbox_batch(&st.db, &st.client, &st.master_secret, &bid).await)
    } else {
        None
    };
    let push_res = if smeazy_common::roles::is_manager_or_admin(&ctx) {
        Some(push_all_tables(&st, &cfg).await)
    } else {
        None
    };
    let inc_pull = pull_incremental_from_cloud(&st.db, &st.client, &st.master_secret, &bid).await;
    let pull_res = pull_all_tables(&st, &cfg).await;

    smeazy_common::audit::audit(
        &st.db,
        smeazy_common::audit::AuditEntry::new(
            &bid,
            "sync.full",
            "sync",
            format!(
                "Full Supabase sync: pushed {} rows, pulled {} rows (outbox accepted {}, delta applied {})",
                push_res.as_ref().map(|r| r.total_rows).unwrap_or(0),
                pull_res.total_rows,
                outbox_res.as_ref().map(|r| r.accepted).unwrap_or(0),
                inc_pull.applied
            ),
        )
        .actor(ctx.user_id.to_string()),
    )
    .await;

    Ok(ApiResponse::ok(json!({
        "outbox": outbox_res,
        "push": push_res,
        "incremental_pull": inc_pull,
        "pull": pull_res,
    })))
}

/// Public cloud bootstrap endpoint for remote devices (Windows / Android / Web)
/// choosing "Connect via Supabase Cloud" before signing in.
/// Pulls the business database from Supabase into this device's SQLite and enables auto-sync.
pub async fn bootstrap_from_supabase(
    State(st): State<SyncState>,
    Json(req): Json<SupabaseCredentialsReq>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>), ApiError> {
    let url = req
        .supabase_url
        .as_deref()
        .map(normalize_supabase_url)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad_request("Supabase Project URL is required"))?;
    let key = req
        .supabase_key
        .as_deref()
        .or(req.supabase_anon_key.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad_request("Supabase Publishable / Anon Key is required"))?
        .to_string();
    reject_if_service_role_key(&key).map_err(ApiError::bad_request)?;

    let mut auth_uid: Option<String> = None;
    let mut access_tok_opt: Option<String> = None;
    let mut refresh_tok_opt: Option<String> = None;
    let mut expires_at_opt: Option<String> = None;
    if let (Some(em), Some(pw)) = (
        req.auth_email.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        req.auth_password.as_deref().filter(|s| !s.is_empty()),
    ) {
        let (uid, atok, rtok, exp) = sign_in_supabase_auth(&st.client, &url, &key, em, pw)
            .await
            .map_err(ApiError::bad_request)?;
        auth_uid = Some(uid);
        access_tok_opt = Some(atok);
        refresh_tok_opt = if !rtok.is_empty() { Some(rtok) } else { None };
        expires_at_opt = Some(exp);
    }

    let bearer = access_tok_opt.clone().unwrap_or_else(|| key.clone());
    let cfg = SupabaseConfig {
        url: url.clone(),
        api_key: key.clone(),
        bearer_token: bearer.clone(),
        auto_sync: req.auto_sync.unwrap_or(true),
        interval_secs: 45,
    };

    // Quick connectivity check before pulling
    let check = st
        .client
        .get(format!("{}/rest/v1/businesses?select=id,name&limit=1", url))
        .header("apikey", &key)
        .header("Authorization", format!("Bearer {}", bearer))
        .send()
        .await
        .map_err(|e| ApiError::bad_request(format!("Cannot reach Supabase: {}", e)))?;

    if !check.status().is_success() {
        let code = check.status();
        let txt = check.text().await.unwrap_or_default();
        return Err(ApiError::bad_request(format!(
            "Supabase rejected the connection (HTTP {}). Ensure the URL/key & Auth credentials are valid and supabase/sync_schema.sql has been applied. ({})",
            code,
            txt.chars().take(180).collect::<String>()
        )));
    }

    let _guard = st.lock.lock().await;
    let pull_res = pull_all_tables(&st, &cfg).await;

    // Fetch the primary synced business so the client can store it and proceed directly to login
    let biz: Option<(String, String, String, Option<String>)> = sqlx::query_as(
        "SELECT id, name, industry_package, logo_url FROM businesses WHERE is_archived=0 ORDER BY rowid LIMIT 1",
    )
    .fetch_optional(&st.db)
    .await
    .unwrap_or(None);

    let Some((bid, name, industry_package, logo_url)) = biz else {
        return Err(ApiError::bad_request(
            "Connected to Supabase, but no business data was found yet. Push from your primary SMEazy POS terminal (Settings -> Connection & Cloud Sync) first.",
        ));
    };

    // Persist v4.2.0 sync_config row with encrypted Supabase Auth tokens (never service_role!)
    let mode = req
        .runtime_mode
        .as_deref()
        .filter(|m| matches!(*m, "HOST_SERVER" | "LAN_CLIENT" | "STANDALONE_MOBILE"))
        .unwrap_or(&st.runtime_mode);
    let _ = ensure_sync_config_row(&st.db, &bid, mode).await;
    let access_enc = access_tok_opt
        .as_deref()
        .and_then(|t| encrypt_secret(&st.master_secret, t).ok());
    let refresh_enc = refresh_tok_opt
        .as_deref()
        .and_then(|t| encrypt_secret(&st.master_secret, t).ok());
    let _ = sqlx::query(
        "UPDATE sync_config
         SET runtime_mode=?, supabase_url=?, supabase_anon_key=?, sync_enabled=?,
             auth_email=COALESCE(?, auth_email), auth_user_id=COALESCE(?, auth_user_id),
             access_token_enc=COALESCE(?, access_token_enc),
             refresh_token_enc=COALESCE(?, refresh_token_enc),
             access_token_expires_at=COALESCE(?, access_token_expires_at),
             last_pull_at=?, last_error=NULL, updated_at=datetime('now')
         WHERE company_id=?",
    )
    .bind(mode)
    .bind(&url)
    .bind(&key)
    .bind(if cfg.auto_sync && mode != "LAN_CLIENT" { 1i64 } else { 0i64 })
    .bind(req.auth_email.as_deref().map(str::trim).filter(|s| !s.is_empty()))
    .bind(&auth_uid)
    .bind(&access_enc)
    .bind(&refresh_enc)
    .bind(&expires_at_opt)
    .bind(chrono::Utc::now().to_rfc3339())
    .bind(&bid)
    .execute(&st.db)
    .await;

    // Save Supabase credentials & enable auto-sync locally for this device
    for (k, v) in [
        ("supabase_url", url.as_str()),
        ("supabase_anon_key", key.as_str()),
        ("supabase_auto_sync", if cfg.auto_sync { "true" } else { "false" }),
    ] {
        let _ = sqlx::query(
            "INSERT INTO business_settings (business_id, key, value, updated_at) VALUES (?, ?, ?, datetime('now'))
             ON CONFLICT(business_id, key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')",
        )
        .bind(&bid)
        .bind(k)
        .bind(v)
        .execute(&st.db)
        .await;
    }

    smeazy_common::audit::audit(
        &st.db,
        smeazy_common::audit::AuditEntry::new(
            &bid,
            "sync.bootstrap",
            "sync",
            format!(
                "Remote device bootstrapped from Supabase Cloud ({} rows across {} tables)",
                pull_res.total_rows, pull_res.tables_synced
            ),
        ),
    )
    .await;

    Ok(ApiResponse::ok(json!({
        "business": {
            "id": bid,
            "name": name,
            "industry_package": industry_package,
            "logo_url": logo_url,
        },
        "sync": pull_res,
    })))
}

/// Spawns a non-blocking background auto-sync loop that drains `sync_outbox` and pulls deltas.
/// Strictly disabled on `LAN_CLIENT` so only the Host Server or Standalone device syncs.
pub fn spawn_auto_sync_loop(state: SyncState) {
    if state.runtime_mode.as_str() == "LAN_CLIENT" {
        tracing::info!("☁️  Supabase auto-sync disabled in LAN_CLIENT mode (Host Server manages sync)");
        return;
    }
    tokio::spawn(async move {
        let mut last_full_run = std::time::Instant::now()
            .checked_sub(std::time::Duration::from_secs(3600))
            .unwrap_or_else(std::time::Instant::now);
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(20));
        loop {
            ticker.tick().await;
            // 1. Drain v4.2.0 transactional outbox & pull incremental cursor deltas for any enabled company
            let enabled_companies: Vec<String> = sqlx::query_scalar(
                "SELECT company_id FROM sync_config WHERE sync_enabled=1 AND runtime_mode != 'LAN_CLIENT'",
            )
            .fetch_all(&state.db)
            .await
            .unwrap_or_default();

            if !enabled_companies.is_empty() {
                if let Ok(_guard) = state.lock.try_lock() {
                    for cid in enabled_companies {
                        let p = drain_outbox_batch(&state.db, &state.client, &state.master_secret, &cid).await;
                        if p.accepted > 0 {
                            tracing::debug!("☁️  Outbox pushed {} events for {}", p.accepted, cid);
                        }
                        if last_full_run.elapsed().as_secs() >= 45 {
                            let _ = pull_incremental_from_cloud(&state.db, &state.client, &state.master_secret, &cid).await;
                        }
                    }
                }
            }

            // 2. Keep legacy full-table mirror ticking cleanly if enabled
            let Some(cfg) = load_supabase_config_ext(&state, None).await else {
                continue;
            };
            if !cfg.auto_sync {
                continue;
            }
            if last_full_run.elapsed().as_secs() < cfg.interval_secs {
                continue;
            }
            last_full_run = std::time::Instant::now();
            if let Ok(_guard) = state.lock.try_lock() {
                let push = push_all_tables(&state, &cfg).await;
                let pull = pull_all_tables(&state, &cfg).await;
                if push.errors.is_empty() && pull.errors.is_empty() {
                    tracing::debug!(
                        "☁️  Supabase auto-sync OK (pushed {}, pulled {})",
                        push.total_rows,
                        pull.total_rows
                    );
                } else {
                    tracing::warn!(
                        "☁️  Supabase auto-sync warning: push_err={:?}, pull_err={:?}",
                        push.errors.first(),
                        pull.errors.first()
                    );
                }
            }
        }
    });
}

pub fn sync_routes(state: SyncState, auth: AuthState) -> Router {
    let public = Router::new()
        .route("/sync/bootstrap", post(bootstrap_from_supabase))
        .with_state(state.clone());

    let protected = Router::new()
        .route("/sync/status", get(sync_status))
        .route("/sync/config", get(get_sync_config_handler).put(update_sync_config_handler))
        .route("/sync/disconnect", post(disconnect_sync_handler))
        .route("/sync/outbox", get(list_outbox_handler))
        .route("/sync/retry-failed", post(retry_failed_outbox_handler))
        .route("/sync/push-now", post(push_outbox_now_handler))
        .route("/sync/pull-now", post(pull_incremental_now_handler))
        .route("/sync/backup-now", post(backup_now_handler))
        .route("/sync/backups", get(list_backups_handler))
        .route("/sync/restore", post(restore_backup_handler))
        .route("/sync/test", post(test_connection))
        .route("/sync/push", post(push_sync))
        .route("/sync/pull", post(pull_sync))
        .route("/sync/full", post(full_sync))
        .route_layer(middleware::from_fn_with_state(auth, require_auth))
        .with_state(state);

    Router::new().merge(public).merge(protected)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloud_sync_sanitization_strips_all_secrets_and_never_includes_fiscal_config() {
        // 1. Secret / deferred fiscal tables MUST NEVER appear in SYNC_TABLES
        assert!(
            !SYNC_TABLES.iter().any(|(t, _)| *t == "company_fiscal_config"
                || *t == "fiscal_webhook_events"
                || *t == "fiscal_item_map"
                || *t == "fiscal_outbox"),
            "Secret or deferred fiscal tables must never be listed in SYNC_TABLES"
        );

        // 2. users.password_hash MUST be scrubbed to ""
        let mut user_row = Map::new();
        user_row.insert("id".into(), json!("u-1"));
        user_row.insert("email".into(), json!("owner@venue.co.ke"));
        user_row.insert("password_hash".into(), json!("$argon2id$v=19$m=19456,t=2,p=1$secret$hash"));
        assert!(sanitize_row_for_cloud_sync("users", &mut user_row));
        assert_eq!(user_row.get("password_hash").and_then(|v| v.as_str()), Some(""));

        // 3. staff_records.pos_pin MUST be scrubbed to null
        let mut staff_row = Map::new();
        staff_row.insert("id".into(), json!("s-1"));
        staff_row.insert("pos_pin".into(), json!("4321"));
        assert!(sanitize_row_for_cloud_sync("staff_records", &mut staff_row));
        assert!(staff_row.get("pos_pin").unwrap().is_null());

        // 4. company_licenses.license_number_stored MUST be scrubbed to ""
        let mut lic_row = Map::new();
        lic_row.insert("company_id".into(), json!("b-1"));
        lic_row.insert("license_number_masked".into(), json!("SMZ-7K4M-••••-••••-V5TN"));
        lic_row.insert("license_number_stored".into(), json!("SMZ-7K4M-9P2W-8X3Q-V5TN"));
        assert!(sanitize_row_for_cloud_sync("company_licenses", &mut lic_row));
        assert_eq!(lic_row.get("license_number_stored").and_then(|v| v.as_str()), Some(""));

        // 5. Sensitive business_settings MUST be completely withheld
        for secret_key in [
            "daraja_consumer_secret",
            "mpesa_passkey",
            "supabase_service_key",
            "jwt_secret",
            "risiti_api_key",
            "risiti_webhook_secret",
            "members_pos_staff_api_key",
        ] {
            let mut row = Map::new();
            row.insert("business_id".into(), json!("b-1"));
            row.insert("key".into(), json!(secret_key));
            row.insert("value".into(), json!("SUPER_SECRET_VALUE"));
            assert!(
                !sanitize_row_for_cloud_sync("business_settings", &mut row),
                "Secret business_settings key '{}' MUST be withheld from cloud sync",
                secret_key
            );
        }

        // 6. Non-secret operational settings (e.g. vat_rate, clock_timezone) pass cleanly
        let mut ok_row = Map::new();
        ok_row.insert("business_id".into(), json!("b-1"));
        ok_row.insert("key".into(), json!("vat_rate"));
        ok_row.insert("value".into(), json!("16"));
        assert!(sanitize_row_for_cloud_sync("business_settings", &mut ok_row));
    }
}
