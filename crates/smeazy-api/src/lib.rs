//! SMEazy POS API — Offline-First, Cross-Platform SQLite Core (v4.2.0).
//!
//! Cleanly separates:
//! - `init_app_state(config)` — SQLite WAL + `busy_timeout` + `foreign_keys` + migrations + services
//! - `build_router(state, shutdown_tx)` — full Axum Router (all routes, RBAC, 402 licensing guard)
//! - `spawn_background_workers(state)` — accommodation sweep, license heartbeat, sync outbox
//! - `dispatch_in_memory(router, req)` — zero-port Tauri IPC invocation via `tower::ServiceExt::oneshot()`
//!   used by Standalone Android (NO sidecar binary, NO TCP port 8000!)
//! - `start_http_server(config)` — TCP HTTP listener on `0.0.0.0:{PORT}` for Windows sidecar &
//!   headless Linux Mini PC / Raspberry Pi hosts.

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{HeaderName, HeaderValue, Method, Request},
    routing::get,
    Router,
};
use base64::{engine::general_purpose::STANDARD as B64_STD, Engine as _};
use http_body_util::BodyExt;
use serde::{Deserialize, Serialize};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::SqlitePool;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use tower::ServiceExt;
use tower_http::cors::{Any, CorsLayer};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

pub mod crypto;
mod discovery;
pub mod fiscal;
mod health;
mod internal;
pub mod licensing;
mod members_proxy;
pub mod sync;
pub mod sync_engine;

use smeazy_accommodation::{routes::accommodation_routes, service::AccommodationService};
use smeazy_analytics::{routes::analytics_routes, service::AnalyticsService};
use smeazy_common::middleware::AuthState;
use smeazy_iam::{routes::iam_routes, service::IamService};
use smeazy_inventory::{routes::inventory_routes, service::InventoryService};
use smeazy_kitchen::{routes::kitchen_routes, service::KitchenService};
use smeazy_pos::{routes::pos_routes, service::PosService};
use smeazy_tables::{routes::tables_routes, service::TablesService};

/// Secrets that ship in the repo/installer. Anyone can read them, so they must never sign tokens.
const KNOWN_WEAK_SECRETS: &[&str] = &[
    "smeazy-pos-dev-secret-change-in-production!!",
    "smeazy-pos-embedded-2a8f4c1e9b7d3f6a5c2e8b4d7f1a3c6e",
];

/// Configuration for initializing the SMEazy POS backend in either TCP Host mode or Zero-Port IPC mode.
#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub db_path: String,
    pub port: String,
    pub bind_addr: String,
    /// `HOST_SERVER`, `LAN_CLIENT`, or `STANDALONE_MOBILE`
    pub runtime_mode: String,
    pub enable_background_workers: bool,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            db_path: std::env::var("DATABASE_PATH").unwrap_or_else(|_| "smeazy.db".into()),
            port: std::env::var("PORT").unwrap_or_else(|_| "8000".into()),
            bind_addr: std::env::var("BIND_ADDR").unwrap_or_else(|_| "0.0.0.0".into()),
            runtime_mode: std::env::var("SMEAZY_RUNTIME_MODE")
                .unwrap_or_else(|_| "HOST_SERVER".into()),
            enable_background_workers: true,
        }
    }
}

/// Complete initialized backend state shared between HTTP Host mode and Zero-Port Mobile IPC mode.
#[derive(Clone)]
pub struct AppState {
    pub db: SqlitePool,
    pub db_path: String,
    pub jwt_secret: Arc<String>,
    pub port: String,
    pub runtime_mode: String,
    pub auth_state: AuthState,
    pub iam_svc: Arc<IamService>,
    pub pos_svc: Arc<PosService>,
    pub inventory_svc: Arc<InventoryService>,
    pub tables_svc: Arc<TablesService>,
    pub kitchen_svc: Arc<KitchenService>,
    pub analytics_svc: Arc<AnalyticsService>,
    pub accommodation_svc: Arc<AccommodationService>,
    pub sync_state: sync::SyncState,
    pub license_state: licensing::LicenseApiState,
    pub fiscal_state: fiscal::FiscalApiState,
}

/// Request envelope for zero-port in-process Tauri IPC dispatch (`local_api_request`).
#[derive(Debug, Clone, Deserialize)]
pub struct InMemoryHttpRequest {
    pub method: String,
    pub path: String,
    pub query: Option<String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    pub body: Option<String>,
    #[serde(default)]
    pub body_is_base64: bool,
}

/// Response envelope returned over Tauri IPC without touching any TCP socket.
#[derive(Debug, Clone, Serialize)]
pub struct InMemoryHttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: String,
    pub is_base64: bool,
}

/// JWT signing secret. Uses `JWT_SECRET` if it is set, long enough, and not a published default.
/// Otherwise generates a random secret once per install and persists it in `jwt.secret` next to `smeazy.db`.
fn load_jwt_secret(db_path: &str) -> String {
    if let Ok(s) = std::env::var("JWT_SECRET") {
        if s.len() >= 32 && !KNOWN_WEAK_SECRETS.contains(&s.as_str()) {
            return s;
        }
        if !s.is_empty() {
            tracing::warn!(
                "JWT_SECRET is a published default or too short, using a per-install secret instead"
            );
        }
    }
    let dir = std::path::Path::new(db_path)
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| std::path::Path::new("."));
    let file = dir.join("jwt.secret");
    if let Ok(existing) = std::fs::read_to_string(&file) {
        let existing = existing.trim().to_string();
        if existing.len() >= 32 {
            return existing;
        }
    }
    let secret = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    if let Err(e) = std::fs::write(&file, &secret) {
        tracing::warn!(
            "Could not save {}: {} (using an in-memory secret for this run)",
            file.display(),
            e
        );
    }
    secret
}

/// Initialize SQLite (WAL + `busy_timeout` + foreign keys), apply all embedded migrations,
/// and construct all domain services & states without binding any TCP port.
pub async fn init_app_state(config: ServerConfig) -> anyhow::Result<AppState> {
    let _ = tracing_subscriber::registry()
        .with(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "smeazy_api=info,tower_http=warn".parse().unwrap()),
        )
        .with(tracing_subscriber::fmt::layer().compact())
        .try_init();

    tracing::info!(
        "🚀 SMEazy POS v{} initializing (mode={}, db={})",
        env!("CARGO_PKG_VERSION"),
        config.runtime_mode,
        config.db_path
    );

    let jwt_secret = load_jwt_secret(&config.db_path);

    let opts = SqliteConnectOptions::new()
        .filename(&config.db_path)
        .create_if_missing(true)
        .busy_timeout(Duration::from_secs(5))
        .pragma("journal_mode", "WAL")
        .pragma("foreign_keys", "ON");

    let db = SqlitePoolOptions::new()
        .max_connections(10)
        .connect_with(opts)
        .await
        .map_err(|e| anyhow::anyhow!("Failed to open SQLite database at {}: {}", config.db_path, e))?;

    sqlx::migrate!("../../migrations")
        .run(&db)
        .await
        .map_err(|e| anyhow::anyhow!("Failed to apply SQLite migrations: {}", e))?;
    tracing::info!("✅ SQLite ready & migrations applied at {}", config.db_path);

    let auth_state = AuthState {
        jwt_secret: Arc::new(jwt_secret.clone()),
    };

    let inventory_svc = Arc::new(InventoryService::new(db.clone()));
    let accommodation_svc = Arc::new(AccommodationService::new(db.clone()));
    let iam_svc = Arc::new(IamService::new(db.clone(), jwt_secret.clone()));
    let pos_svc = Arc::new(PosService::new(
        db.clone(),
        inventory_svc.clone(),
        accommodation_svc.clone(),
    ));
    let tables_svc = Arc::new(TablesService::new(db.clone()));
    let kitchen_svc = Arc::new(KitchenService::new(db.clone()));
    let analytics_svc = Arc::new(AnalyticsService::new(db.clone()));
    let sync_state = sync::SyncState::new(
        db.clone(),
        config.db_path.clone(),
        jwt_secret.clone(),
        config.runtime_mode.clone(),
    );
    let license_state =
        licensing::LicenseApiState::new(db.clone(), iam_svc.clone(), auth_state.clone());
    let fiscal_state = fiscal::FiscalApiState::new(
        db.clone(),
        jwt_secret.clone(),
        config.runtime_mode.clone(),
        auth_state.clone(),
    );

    Ok(AppState {
        db,
        db_path: config.db_path,
        jwt_secret: Arc::new(jwt_secret),
        port: config.port,
        runtime_mode: config.runtime_mode,
        auth_state,
        iam_svc,
        pos_svc,
        inventory_svc,
        tables_svc,
        kitchen_svc,
        analytics_svc,
        accommodation_svc,
        sync_state,
        license_state,
        fiscal_state,
    })
}

/// Start background workers (accommodation sweep, license heartbeat, sync outbox).
/// Automatically suppresses Supabase sync workers in `LAN_CLIENT` mode.
pub fn spawn_background_workers(state: &AppState) {
    sync::spawn_auto_sync_loop(state.sync_state.clone());
    licensing::spawn_license_heartbeat_loop(state.license_state.clone());
    fiscal::spawn_fiscal_worker(state.fiscal_state.clone());

    let sweep_svc = state.accommodation_svc.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(300));
        loop {
            interval.tick().await;
            match sweep_svc.run_readying_sweep().await {
                Ok(n) if n > 0 => {
                    tracing::info!("🛎️  Accommodation sweep: {} room(s) moved to Readying", n)
                }
                Ok(_) => {}
                Err(e) => tracing::warn!("Accommodation readying sweep failed: {:?}", e),
            }
        }
    });
}

/// Build the complete Axum `Router` (all domain routes, RBAC, `402` company license guard, CORS).
/// Usable identically by both TCP `axum::serve` and zero-port `dispatch_in_memory` (`oneshot`).
pub fn build_router(
    state: &AppState,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
) -> Router {
    let (tx, _unused_rx) = match shutdown_tx {
        Some(tx) => (tx, None),
        None => {
            let (t, r) = tokio::sync::oneshot::channel::<()>();
            (t, Some(r))
        }
    };
    let internal_state = internal::InternalState::new(state.db.clone(), tx);

    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any)
        .expose_headers([HeaderName::from_static("x-smeazy-license-status")]);

    let health_state = health::HealthState {
        db: state.db.clone(),
        runtime_mode: state.runtime_mode.clone(),
        port: state.port.clone(),
    };

    Router::new()
        .route("/", get(health::root))
        .route("/health", get(health::health_check).with_state(health_state))
        .merge(
            Router::new()
                .route("/discovery", get(discovery::info))
                .with_state(discovery::DiscoveryState {
                    db: state.db.clone(),
                    port: state.port.clone(),
                }),
        )
        .merge(internal::internal_routes(internal_state))
        .merge(licensing::licensing_routes(state.license_state.clone()))
        .merge(iam_routes(state.iam_svc.clone(), state.auth_state.clone()))
        .merge(pos_routes(state.pos_svc.clone(), state.auth_state.clone()))
        .merge(inventory_routes(
            state.inventory_svc.clone(),
            state.auth_state.clone(),
        ))
        .merge(tables_routes(
            state.tables_svc.clone(),
            state.auth_state.clone(),
        ))
        .merge(kitchen_routes(
            state.kitchen_svc.clone(),
            state.auth_state.clone(),
        ))
        .merge(analytics_routes(
            state.analytics_svc.clone(),
            state.auth_state.clone(),
        ))
        .merge(accommodation_routes(
            state.accommodation_svc.clone(),
            state.auth_state.clone(),
        ))
        .merge(members_proxy::members_proxy_routes(state.auth_state.clone()))
        .merge(sync::sync_routes(
            state.sync_state.clone(),
            state.auth_state.clone(),
        ))
        .merge(fiscal::fiscal_routes(state.fiscal_state.clone()))
        .layer(axum::middleware::from_fn_with_state(
            state.license_state.clone(),
            licensing::enforce_company_license,
        ))
        .layer(cors)
        .layer(tower_http::trace::TraceLayer::new_for_http())
}

/// Dispatch an HTTP request directly into the in-process Axum `Router` via `tower::ServiceExt::oneshot()`.
/// Zero open TCP sockets — powers `STANDALONE_MOBILE` Tauri IPC on Android!
pub async fn dispatch_in_memory(
    router: &Router,
    req: InMemoryHttpRequest,
) -> Result<InMemoryHttpResponse, String> {
    let method: Method = req
        .method
        .trim()
        .to_uppercase()
        .parse()
        .map_err(|_| format!("Invalid HTTP method '{}'", req.method))?;

    let clean_path = if req.path.starts_with('/') {
        req.path.clone()
    } else {
        format!("/{}", req.path)
    };
    let uri = match req.query.as_deref().map(str::trim).filter(|q| !q.is_empty()) {
        Some(q) => format!("{}?{}", clean_path, q.trim_start_matches('?')),
        None => clean_path,
    };

    let body_bytes: Vec<u8> = match req.body {
        Some(b) if req.body_is_base64 => B64_STD
            .decode(b.as_bytes())
            .map_err(|e| format!("Invalid base64 request body: {}", e))?,
        Some(b) => b.into_bytes(),
        None => Vec::new(),
    };

    let mut builder = Request::builder().method(method).uri(&uri);
    for (k, v) in &req.headers {
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            builder = builder.header(hn, hv);
        }
    }

    let mut http_req = builder
        .body(Body::from(body_bytes))
        .map_err(|e| format!("Failed constructing in-memory HTTP request: {}", e))?;

    // Attach synthetic loopback ConnectInfo so loopback-checked extractors work safely
    http_req
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::new(
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            0,
        )));

    let resp = router
        .clone()
        .oneshot(http_req)
        .await
        .map_err(|e| format!("In-memory router dispatch error: {}", e))?;

    let status = resp.status().as_u16();
    let mut resp_headers = HashMap::new();
    for (k, v) in resp.headers() {
        if let Ok(val_str) = v.to_str() {
            resp_headers.insert(k.as_str().to_ascii_lowercase(), val_str.to_string());
        }
    }

    let collected = resp
        .into_body()
        .collect()
        .await
        .map_err(|e| format!("Failed reading in-memory response body: {}", e))?
        .to_bytes();

    let content_type = resp_headers
        .get("content-type")
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let is_binary = content_type.starts_with("application/octet-stream")
        || content_type.starts_with("application/gzip")
        || content_type.starts_with("application/pdf")
        || content_type.starts_with("image/");

    if !is_binary {
        if let Ok(utf8) = String::from_utf8(collected.to_vec()) {
            return Ok(InMemoryHttpResponse {
                status,
                headers: resp_headers,
                body: utf8,
                is_base64: false,
            });
        }
    }

    Ok(InMemoryHttpResponse {
        status,
        headers: resp_headers,
        body: B64_STD.encode(&collected),
        is_base64: true,
    })
}

/// Start the TCP HTTP server (`0.0.0.0:{PORT}`) for Windows Desktop Sidecar & Headless Linux/RPi Host.
pub async fn start_http_server(config: ServerConfig) -> anyhow::Result<()> {
    let bind_addr = config.bind_addr.clone();
    let port = config.port.clone();
    let enable_workers = config.enable_background_workers;

    let state = init_app_state(config).await?;
    if enable_workers {
        spawn_background_workers(&state);
    }

    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let app = build_router(&state, Some(shutdown_tx));

    let addr = format!("{}:{}", bind_addr, port);
    tracing::info!("🌍 SMEazy POS API listening on http://{}", addr);
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        let _ = shutdown_rx.await;
    })
    .await?;

    let _ = sqlx::query("PRAGMA wal_checkpoint(TRUNCATE);")
        .execute(&state.db)
        .await;
    state.db.close().await;
    tracing::info!("✅ SMEazy POS API shut down cleanly.");
    Ok(())
}

/// Entry point for the sidecar / headless Linux binary: reads DATABASE_PATH, PORT, BIND_ADDR.
pub async fn start_server() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    start_http_server(ServerConfig::default()).await
}

/// Backwards-compatible wrapper binding a specific DB path and port.
pub async fn start_server_at(db_path: String, port: String) -> anyhow::Result<()> {
    let mut cfg = ServerConfig::default();
    cfg.db_path = db_path;
    cfg.port = port;
    start_http_server(cfg).await
}

#[cfg(test)]
mod ipc_tests {
    use super::*;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use chrono::Duration;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::{json, Value};
    use smeazy_common::licensing::SignedLicensePayload;

    #[tokio::test]
    async fn zero_port_ipc_router_serves_health_auth_order_and_402_lockout() {
        let tmp_dir = std::env::temp_dir().join(format!("smeazy-ipc-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_file = tmp_dir.join("smeazy-test.db");

        let cfg = ServerConfig {
            db_path: db_file.to_string_lossy().to_string(),
            port: "0".into(),
            bind_addr: "127.0.0.1".into(),
            runtime_mode: "STANDALONE_MOBILE".into(),
            enable_background_workers: false,
        };
        let state = init_app_state(cfg).await.unwrap();
        let router = build_router(&state, None);

        // 1. GET /health works purely over in-memory oneshot() with zero TCP sockets
        let h_resp = dispatch_in_memory(
            &router,
            InMemoryHttpRequest {
                method: "GET".into(),
                path: "/health".into(),
                query: None,
                headers: HashMap::new(),
                body: None,
                body_is_base64: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(h_resp.status, 200);
        let h_json: Value = serde_json::from_str(&h_resp.body).unwrap();
        assert_eq!(h_json["status"], "healthy");
        assert_eq!(h_json["runtime_mode"], "STANDALONE_MOBILE");

        // 2. Seed a tenant/business/owner + login via in-memory POST /auth/login
        let reg = state
            .iam_svc
            .register(smeazy_iam::models::RegisterRequest {
                business_name: "IPC Mobile Venue".into(),
                registration_no: None,
                industry_package: None,
                logo_url: None,
                username: "mobileowner".into(),
                email: "owner@mobile.co.ke".into(),
                password: "Password123!".into(),
                license_key: None,
                account_type: None,
                activate_solopreneur: None,
            })
            .await
            .unwrap();
        let bid = reg.business.unwrap().id.clone();

        let login_resp = dispatch_in_memory(
            &router,
            InMemoryHttpRequest {
                method: "POST".into(),
                path: "/auth/login".into(),
                query: None,
                headers: HashMap::from([("content-type".into(), "application/json".into())]),
                body: Some(
                    json!({ "email": "owner@mobile.co.ke", "password": "Password123!" }).to_string(),
                ),
                body_is_base64: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(login_resp.status, 200);
        let login_json: Value = serde_json::from_str(&login_resp.body).unwrap();
        let token = login_json["data"]["token"].as_str().unwrap().to_string();

        // 3. Create an order over zero-port IPC (`POST /pos/orders`)
        let order_resp = dispatch_in_memory(
            &router,
            InMemoryHttpRequest {
                method: "POST".into(),
                path: "/pos/orders".into(),
                query: None,
                headers: HashMap::from([
                    ("content-type".into(), "application/json".into()),
                    ("authorization".into(), format!("Bearer {}", token)),
                ]),
                body: Some(json!({ "table_name": "Garden 1" }).to_string()),
                body_is_base64: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(order_resp.status, 201);

        // 4. Insert an expired-past-grace Ed25519 license -> operational route MUST return 402
        //    while /license/status stays 200!
        let signing_key = SigningKey::from_bytes(&[9u8; 32]);
        std::env::set_var(
            "SMEAZY_LICENSE_PUBKEY_B64",
            B64_STD.encode(signing_key.verifying_key().to_bytes()),
        );
        let now = chrono::Utc::now();
        let renewal_at = now - Duration::days(10);
        let grace_deadline = renewal_at + Duration::hours(48);
        let expired_payload = SignedLicensePayload {
            activated_at: (now - Duration::days(400)).to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            anon_company_id: "cmp_ipcmobile01".into(),
            cert_version: 1,
            cycle_code: Some("annual".into()),
            grace_hours: 48,
            is_lifetime: false,
            iss: "smeazy.structellect.co.ke".into(),
            issued_at: now.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            license_id: "lic-expired-ipc".into(),
            license_key_masked: "SMZ-EXPD-••••-••••-0001".into(),
            plan_code: "SMEAZY_POS_STANDARD".into(),
            product_slug: Some("smeazy-pos".into()),
            renewal_at: Some(renewal_at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)),
            status: "ACTIVE".into(),
        };
        let payload_bytes = serde_json::to_vec(&expired_payload).unwrap();
        let sig = signing_key.sign(&payload_bytes);
        let cert = format!(
            "SMZCERT1.{}.{}",
            URL_SAFE_NO_PAD.encode(&payload_bytes),
            URL_SAFE_NO_PAD.encode(sig.to_bytes())
        );

        sqlx::query(
            "INSERT OR REPLACE INTO company_licenses
             (company_id, license_id, license_number_masked, license_number_stored, anon_company_id,
              company_hash, plan_code, cycle_code, renewal_cycle_months, is_lifetime, activation_date,
              renewal_date, grace_deadline_at, grace_hours, status, signed_certificate, cert_version, last_seen_utc)
             VALUES (?, 'lic-expired-ipc', 'SMZ-EXPD-••••-••••-0001', '', 'cmp_ipcmobile01', ?,
              'SMEAZY_POS_STANDARD', 'annual', 12, 0, ?, ?, ?, 48, 'ACTIVE', ?, 1, ?)",
        )
        .bind(&bid)
        .bind("a".repeat(64))
        .bind(&expired_payload.activated_at)
        .bind(expired_payload.renewal_at.as_deref().unwrap_or(""))
        .bind(grace_deadline.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .bind(&cert)
        .bind(now.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .execute(&state.db)
        .await
        .unwrap();

        let blocked = dispatch_in_memory(
            &router,
            InMemoryHttpRequest {
                method: "POST".into(),
                path: "/pos/orders".into(),
                query: None,
                headers: HashMap::from([
                    ("content-type".into(), "application/json".into()),
                    ("authorization".into(), format!("Bearer {}", token)),
                ]),
                body: Some(json!({ "table_name": "Blocked Table" }).to_string()),
                body_is_base64: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(blocked.status, 402);

        let lic_ok = dispatch_in_memory(
            &router,
            InMemoryHttpRequest {
                method: "GET".into(),
                path: "/license/status".into(),
                query: None,
                headers: HashMap::from([("authorization".into(), format!("Bearer {}", token))]),
                body: None,
                body_is_base64: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(lic_ok.status, 200);

        state.db.close().await;
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
