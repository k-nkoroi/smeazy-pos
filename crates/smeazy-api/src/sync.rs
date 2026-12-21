//! Full-database SQLite <-> Supabase PostgreSQL bidirectional sync engine (v3.1.0).
//!
//! Mirrors every SMEazy table via Supabase PostgREST so:
//! - Local offline-first POS terminals keep working seamlessly without internet.
//! - Whenever online, local SQLite pushes & pulls all tables to/from Supabase.
//! - Remote Windows, Android, or Web devices can bootstrap from Supabase Cloud
//!   and sign in remotely with their normal staff email/password or POS PIN.

use axum::{
    extract::State,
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

#[derive(Clone)]
pub struct SyncState {
    pub db: SqlitePool,
    pub client: reqwest::Client,
    /// Prevent overlapping sync runs (e.g. manual click while background tick runs).
    pub lock: Arc<Mutex<()>>,
}

impl SyncState {
    pub fn new(db: SqlitePool) -> Self {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            db,
            client,
            lock: Arc::new(Mutex::new(())),
        }
    }
}

/// Ordered parent-first so foreign key constraints are satisfied during push & pull.
/// Tuple: (table_name, conflict_primary_key_columns)
const SYNC_TABLES: &[(&str, &[&str])] = &[
    ("tenants", &["id"]),
    ("users", &["id"]),
    ("user_profiles", &["user_id"]),
    ("user_roles", &["id"]),
    ("businesses", &["id"]),
    ("company_licenses", &["company_id"]),
    ("staff_records", &["id"]),
    ("staff_roles", &["id"]),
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

#[derive(Debug, Clone)]
pub struct SupabaseConfig {
    pub url: String,
    pub api_key: String,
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
    pub auto_sync: Option<bool>,
}

fn normalize_supabase_url(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_string()
}

/// Load Supabase credentials from `business_settings` (preferring service key if configured, else anon key).
pub async fn load_supabase_config(db: &SqlitePool, business_id: Option<&str>) -> Option<SupabaseConfig> {
    let rows: Vec<(String, Option<String>)> = if let Some(bid) = business_id {
        sqlx::query_as("SELECT key, value FROM business_settings WHERE business_id=? AND key LIKE 'supabase_%'")
            .bind(bid)
            .fetch_all(db)
            .await
            .unwrap_or_default()
    } else {
        sqlx::query_as("SELECT key, value FROM business_settings WHERE key LIKE 'supabase_%'")
            .fetch_all(db)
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
        .get("supabase_service_key")
        .cloned()
        .or_else(|| map.get("supabase_anon_key").cloned())
        .or_else(|| std::env::var("SUPABASE_SERVICE_KEY").ok().filter(|s| !s.trim().is_empty()))
        .or_else(|| std::env::var("SUPABASE_ANON_KEY").ok().filter(|s| !s.trim().is_empty()))?;

    let auto_sync = map.get("supabase_auto_sync").map(|v| v == "true").unwrap_or(false);
    let interval_secs = map
        .get("supabase_sync_interval_secs")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(60)
        .clamp(15, 3600);

    Some(SupabaseConfig {
        url: normalize_supabase_url(&url),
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
            .map(|r| Value::Object(sqlite_row_to_json(r)))
            .collect();
        let on_conflict = pk_cols.join(",");
        let endpoint = format!("{}/rest/v1/{}?on_conflict={}", cfg.url, table, on_conflict);

        let mut table_err: Option<String> = None;
        let mut pushed_for_table = 0usize;

        for chunk in json_rows.chunks(200) {
            let resp = state
                .client
                .post(&endpoint)
                .header("apikey", &cfg.api_key)
                .header("Authorization", format!("Bearer {}", cfg.api_key))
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
                .header("Authorization", format!("Bearer {}", cfg.api_key))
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
                    .map(|c| format!("{}=excluded.{}", c, c))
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
    let cfg = load_supabase_config(&st.db, bid.as_deref()).await;
    let meta = get_sync_meta(&st.db).await;

    Ok(ApiResponse::ok(json!({
        "configured": cfg.is_some(),
        "supabase_url": cfg.as_ref().map(|c| c.url.clone()),
        "auto_sync": cfg.as_ref().map(|c| c.auto_sync).unwrap_or(false),
        "interval_secs": cfg.as_ref().map(|c| c.interval_secs).unwrap_or(60),
        "tables_count": SYNC_TABLES.len(),
        "last_push_at": meta.get("last_push_at").cloned(),
        "last_push_rows": meta.get("last_push_rows").and_then(|s| s.parse::<usize>().ok()).unwrap_or(0),
        "last_pull_at": meta.get("last_pull_at").cloned(),
        "last_pull_rows": meta.get("last_pull_rows").and_then(|s| s.parse::<usize>().ok()).unwrap_or(0),
        "last_error": meta.get("last_error").filter(|s| !s.is_empty()).cloned(),
    })))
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
    let saved = load_supabase_config(&st.db, bid.as_deref()).await;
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
        .ok_or_else(|| ApiError::bad_request("Supabase API key is required"))?;

    let endpoint = format!("{}/rest/v1/businesses?select=id,name&limit=5", url);
    let resp = st
        .client
        .get(&endpoint)
        .header("apikey", &key)
        .header("Authorization", format!("Bearer {}", key))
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
    let cfg = load_supabase_config(&st.db, Some(&bid))
        .await
        .ok_or_else(|| ApiError::bad_request("Configure Supabase URL & Key in Settings first"))?;

    let _guard = st.lock.lock().await;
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
    let cfg = load_supabase_config(&st.db, Some(&bid))
        .await
        .ok_or_else(|| ApiError::bad_request("Configure Supabase URL & Key in Settings first"))?;

    let _guard = st.lock.lock().await;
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
    let cfg = load_supabase_config(&st.db, Some(&bid))
        .await
        .ok_or_else(|| ApiError::bad_request("Configure Supabase URL & Key in Settings first"))?;

    let _guard = st.lock.lock().await;
    let push_res = if smeazy_common::roles::is_manager_or_admin(&ctx) {
        Some(push_all_tables(&st, &cfg).await)
    } else {
        None
    };
    let pull_res = pull_all_tables(&st, &cfg).await;

    smeazy_common::audit::audit(
        &st.db,
        smeazy_common::audit::AuditEntry::new(
            &bid,
            "sync.full",
            "sync",
            format!(
                "Full Supabase sync: pushed {} rows, pulled {} rows",
                push_res.as_ref().map(|r| r.total_rows).unwrap_or(0),
                pull_res.total_rows
            ),
        )
        .actor(ctx.user_id.to_string()),
    )
    .await;

    Ok(ApiResponse::ok(json!({
        "push": push_res,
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
        .ok_or_else(|| ApiError::bad_request("Supabase Anon or Service Key is required"))?
        .to_string();

    let cfg = SupabaseConfig {
        url: url.clone(),
        api_key: key.clone(),
        auto_sync: req.auto_sync.unwrap_or(true),
        interval_secs: 60,
    };

    // Quick connectivity check before pulling
    let check = st
        .client
        .get(format!("{}/rest/v1/businesses?select=id,name&limit=1", url))
        .header("apikey", &key)
        .header("Authorization", format!("Bearer {}", key))
        .send()
        .await
        .map_err(|e| ApiError::bad_request(format!("Cannot reach Supabase: {}", e)))?;

    if !check.status().is_success() {
        let code = check.status();
        let txt = check.text().await.unwrap_or_default();
        return Err(ApiError::bad_request(format!(
            "Supabase rejected the connection (HTTP {}). Ensure the URL/key are valid and supabase/full_schema.sql has been applied. ({})",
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
            "Connected to Supabase, but no business data was found yet. Push from your primary SMEazy POS terminal (Settings → Supabase Cloud Sync) first.",
        ));
    };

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

/// Spawns a non-blocking background auto-sync loop that pushes & pulls when enabled.
pub fn spawn_auto_sync_loop(state: SyncState) {
    tokio::spawn(async move {
        let mut last_run = std::time::Instant::now()
            .checked_sub(std::time::Duration::from_secs(3600))
            .unwrap_or_else(std::time::Instant::now);
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(15));
        loop {
            ticker.tick().await;
            let Some(cfg) = load_supabase_config(&state.db, None).await else {
                continue;
            };
            if !cfg.auto_sync {
                continue;
            }
            if last_run.elapsed().as_secs() < cfg.interval_secs {
                continue;
            }
            last_run = std::time::Instant::now();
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
        .route("/sync/test", post(test_connection))
        .route("/sync/push", post(push_sync))
        .route("/sync/pull", post(pull_sync))
        .route("/sync/full", post(full_sync))
        .route_layer(middleware::from_fn_with_state(auth, require_auth))
        .with_state(state);

    Router::new().merge(public).merge(protected)
}
