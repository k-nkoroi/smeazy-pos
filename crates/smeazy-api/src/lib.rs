//! SMEazy POS API — Offline-First, SQLite-powered.
//!
//! Library crate so the same server runs as the Windows sidecar binary (src/main.rs)
//! and embedded inside the Android app (src-tauri calls `start_server_at`).

use std::sync::Arc;
use axum::{routing::get, Router};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use tower_http::cors::{Any, CorsLayer};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

mod health;
mod discovery;
mod sync;
mod members_proxy;
mod licensing;
mod internal;

use smeazy_common::middleware::AuthState;
use smeazy_iam::{routes::iam_routes, service::IamService};
use smeazy_pos::{routes::pos_routes, service::PosService};
use smeazy_inventory::{routes::inventory_routes, service::InventoryService};
use smeazy_tables::{routes::tables_routes, service::TablesService};
use smeazy_kitchen::{routes::kitchen_routes, service::KitchenService};
use smeazy_analytics::{routes::analytics_routes, service::AnalyticsService};
use smeazy_accommodation::{routes::accommodation_routes, service::AccommodationService};

/// Secrets that ship in the repo/installer. Anyone can read them, so they must never sign tokens.
const KNOWN_WEAK_SECRETS: &[&str] = &[
    "smeazy-pos-dev-secret-change-in-production!!",
    "smeazy-pos-embedded-2a8f4c1e9b7d3f6a5c2e8b4d7f1a3c6e",
];

/// JWT signing secret. Uses JWT_SECRET if it is set, long enough and not a published default.
/// Otherwise a random secret is generated once per install and kept in `jwt.secret` next to the
/// database. The server listens on the LAN for paired devices, so a guessable secret would let
/// anyone on the same Wi-Fi forge an admin token.
fn load_jwt_secret(db_path: &str) -> String {
    if let Ok(s) = std::env::var("JWT_SECRET") {
        if s.len() >= 32 && !KNOWN_WEAK_SECRETS.contains(&s.as_str()) { return s; }
        if !s.is_empty() { tracing::warn!("JWT_SECRET is a published default or too short, using a per-install secret instead"); }
    }
    let dir = std::path::Path::new(db_path).parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| std::path::Path::new("."));
    let file = dir.join("jwt.secret");
    if let Ok(existing) = std::fs::read_to_string(&file) {
        let existing = existing.trim().to_string();
        if existing.len() >= 32 { return existing; }
    }
    let secret = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    if let Err(e) = std::fs::write(&file, &secret) {
        tracing::warn!("Could not save {}: {} (using an in-memory secret for this run)", file.display(), e);
    }
    secret
}

/// Entry point for the sidecar binary: reads DATABASE_PATH and PORT from the environment.
pub async fn start_server() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    let db_path = std::env::var("DATABASE_PATH").unwrap_or_else(|_| "smeazy.db".into());
    let port    = std::env::var("PORT").unwrap_or_else(|_| "8000".into());
    start_server_at(db_path, port).await
}

/// Entry point for the embedded (Android) server. Runs until the process exits.
pub async fn start_server_at(db_path: String, port: String) -> anyhow::Result<()> {
    // try_init: a second init (or a host app that already set a subscriber) must not panic.
    let _ = tracing_subscriber::registry()
        .with(EnvFilter::try_from_default_env().unwrap_or_else(|_| "smeazy_api=info,tower_http=warn".parse().unwrap()))
        .with(tracing_subscriber::fmt::layer().compact())
        .try_init();

    tracing::info!("🚀 SMEazy POS starting (offline-first, SQLite)...");

    let jwt_secret = load_jwt_secret(&db_path);

    let opts = SqliteConnectOptions::new()
        .filename(&db_path).create_if_missing(true)
        .pragma("journal_mode", "WAL").pragma("foreign_keys", "ON");

    let db = SqlitePoolOptions::new().max_connections(10)
        .connect_with(opts).await.expect("Failed to open SQLite database");
    tracing::info!("✅ SQLite database ready at: {}", db_path);

    sqlx::migrate!("../../migrations").run(&db).await.expect("Failed to run migrations");
    tracing::info!("✅ Migrations applied (including QR table_service_requests)");

    let auth_state = AuthState { jwt_secret: Arc::new(jwt_secret.clone()) };

    let inventory_svc = Arc::new(InventoryService::new(db.clone()));
    let accommodation_svc = Arc::new(AccommodationService::new(db.clone()));
    let iam_svc       = Arc::new(IamService::new(db.clone(), jwt_secret.clone()));
    let pos_svc       = Arc::new(PosService::new(db.clone(), inventory_svc.clone(), accommodation_svc.clone()));
    let tables_svc    = Arc::new(TablesService::new(db.clone()));
    let kitchen_svc   = Arc::new(KitchenService::new(db.clone()));
    let analytics_svc = Arc::new(AnalyticsService::new(db.clone()));
    let sync_state    = sync::SyncState::new(db.clone());
    sync::spawn_auto_sync_loop(sync_state.clone());

    let license_state = licensing::LicenseApiState::new(db.clone(), iam_svc.clone(), auth_state.clone());
    licensing::spawn_license_heartbeat_loop(license_state.clone());

    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let internal_state = internal::InternalState::new(db.clone(), shutdown_tx);

    // Background scheduler: periodically flip Occupied rooms whose checkout time
    // (next 11am after check-in) has passed into Readying.
    {
        let sweep_svc = accommodation_svc.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(300)); // every 5 min
            loop {
                interval.tick().await;
                match sweep_svc.run_readying_sweep().await {
                    Ok(n) if n > 0 => tracing::info!("🛎️  Accommodation sweep: {} room(s) moved to Readying", n),
                    Ok(_) => {}
                    Err(e) => tracing::warn!("Accommodation readying sweep failed: {:?}", e),
                }
            }
        });
    }

    // Permissive CORS — offline desktop app (Tauri webview origin + localhost dev)
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any)
        .expose_headers([axum::http::header::HeaderName::from_static("x-smeazy-license-status")]);

    let app = Router::new()
        .route("/",       get(health::root))
        .route("/health", get(health::health_check))
        .merge(Router::new().route("/discovery", get(discovery::info))
            .with_state(discovery::DiscoveryState { db: db.clone(), port: port.clone() }))
        .merge(internal::internal_routes(internal_state))
        .merge(licensing::licensing_routes(license_state.clone()))
        .merge(iam_routes(iam_svc, auth_state.clone()))
        .merge(pos_routes(pos_svc, auth_state.clone()))
        .merge(inventory_routes(inventory_svc, auth_state.clone()))
        .merge(tables_routes(tables_svc, auth_state.clone()))
        .merge(kitchen_routes(kitchen_svc, auth_state.clone()))
        .merge(analytics_routes(analytics_svc, auth_state.clone()))
        .merge(accommodation_routes(accommodation_svc, auth_state.clone()))
        .merge(members_proxy::members_proxy_routes(auth_state.clone()))
        .merge(sync::sync_routes(sync_state, auth_state))
        .layer(axum::middleware::from_fn_with_state(license_state, licensing::enforce_company_license))
        .layer(cors)
        .layer(tower_http::trace::TraceLayer::new_for_http());

    // 0.0.0.0 so phones/tablets on the same Wi-Fi can reach this server (Network Pairing).
    // Set BIND_ADDR=127.0.0.1 to keep it local-only.
    let bind = std::env::var("BIND_ADDR").unwrap_or_else(|_| "0.0.0.0".into());
    let addr = format!("{}:{}", bind, port);
    tracing::info!("🌍 SMEazy POS API listening on http://{}", addr);
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        let _ = shutdown_rx.await;
    })
    .await?;

    // Final WAL checkpoint & clean pool shutdown on graceful exit
    let _ = sqlx::query("PRAGMA wal_checkpoint(TRUNCATE);").execute(&db).await;
    db.close().await;
    tracing::info!("✅ SMEazy POS API shut down cleanly.");
    Ok(())
}
