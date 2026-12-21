//! Loopback-only internal control endpoints for the Tauri desktop shell:
//! - `POST /internal/shutdown`     — WAL checkpoint (`TRUNCATE`) + graceful Axum/SQLite shutdown
//! - `GET  /internal/license-cert` — Returns the local company's signed `SMZCERT1` certificate
//!   so the Tauri updater can call the license-gated update API without opening SQLite directly.
//!
//! Security invariants:
//! - Disabled completely (`404 Not Found`) unless `INTERNAL_SHUTDOWN_TOKEN` env var is set
//!   by the parent Tauri desktop process at spawn time.
//! - Rejects any non-loopback peer IP (`403 Forbidden`).
//! - Verifies `X-Shutdown-Token` in constant time (`401 Unauthorized` on mismatch).

use axum::{
    extract::{ConnectInfo, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde_json::json;
use smeazy_common::licensing::DEFAULT_LICENSE_API_URL;
use sqlx::SqlitePool;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;

#[derive(Clone)]
pub struct InternalState {
    pub db: SqlitePool,
    pub shutdown_token: Option<String>,
    pub shutdown_tx: Arc<Mutex<Option<oneshot::Sender<()>>>>,
    pub license_api_url: String,
}

impl InternalState {
    pub fn new(db: SqlitePool, shutdown_tx: oneshot::Sender<()>) -> Self {
        let shutdown_token = std::env::var("INTERNAL_SHUTDOWN_TOKEN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| s.len() >= 16);
        let license_api_url = std::env::var("LICENSE_API_URL")
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_LICENSE_API_URL.to_string());

        Self {
            db,
            shutdown_token,
            shutdown_tx: Arc::new(Mutex::new(Some(shutdown_tx))),
            license_api_url,
        }
    }
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn verify_internal_request(
    state: &InternalState,
    peer: SocketAddr,
    headers: &HeaderMap,
) -> Result<(), (StatusCode, Json<serde_json::Value>)> {
    let Some(expected) = state.shutdown_token.as_deref() else {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Internal desktop control endpoints are disabled." })),
        ));
    };

    if !peer.ip().is_loopback() {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Internal endpoints accept loopback connections only." })),
        ));
    }

    let provided = headers
        .get("x-shutdown-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    if provided.is_empty() || !constant_time_eq(provided.as_bytes(), expected.as_bytes()) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Invalid or missing X-Shutdown-Token." })),
        ));
    }

    Ok(())
}

async fn handle_shutdown(
    State(state): State<InternalState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Err(err_resp) = verify_internal_request(&state, peer, &headers) {
        return err_resp.into_response();
    }

    tracing::info!("🛑 Graceful sidecar shutdown requested by Tauri host ({})", peer);

    // Flush SQLite WAL cleanly before closing the listener
    let wal_ok = sqlx::query("PRAGMA wal_checkpoint(TRUNCATE);")
        .execute(&state.db)
        .await
        .is_ok();

    if let Ok(mut guard) = state.shutdown_tx.lock() {
        if let Some(tx) = guard.take() {
            let _ = tx.send(());
        }
    }

    (
        StatusCode::OK,
        Json(json!({
            "shutting_down": true,
            "wal_checkpointed": wal_ok
        })),
    )
        .into_response()
}

#[derive(sqlx::FromRow)]
struct InternalLicenseRow {
    license_id: String,
    anon_company_id: String,
    status: String,
    signed_certificate: String,
    plan_code: String,
}

async fn handle_license_cert(
    State(state): State<InternalState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Err(err_resp) = verify_internal_request(&state, peer, &headers) {
        return err_resp.into_response();
    }

    let row: Option<InternalLicenseRow> = sqlx::query_as(
        "SELECT license_id, anon_company_id, status, signed_certificate, plan_code
         FROM company_licenses
         ORDER BY updated_at DESC
         LIMIT 1",
    )
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();

    match row {
        Some(r) => (
            StatusCode::OK,
            Json(json!({
                "has_license": true,
                "license_id": r.license_id,
                "anon_company_id": r.anon_company_id,
                "status": r.status,
                "plan_code": r.plan_code,
                "signed_certificate": r.signed_certificate,
                "license_api_url": state.license_api_url
            })),
        )
            .into_response(),
        None => (
            StatusCode::OK,
            Json(json!({
                "has_license": false,
                "signed_certificate": null,
                "license_api_url": state.license_api_url
            })),
        )
            .into_response(),
    }
}

pub fn internal_routes(state: InternalState) -> Router {
    Router::new()
        .route("/internal/shutdown", post(handle_shutdown))
        .route("/internal/license-cert", get(handle_license_cert))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use smeazy_common::test_support;
    use std::net::{IpAddr, Ipv4Addr};
    use tower::ServiceExt;

    #[tokio::test]
    async fn shutdown_rejects_missing_or_wrong_token_and_non_loopback_and_accepts_valid() {
        let fx = test_support::TestFixture::new().await;
        let (tx, mut rx) = oneshot::channel::<()>();
        let token = "valid-test-shutdown-token-0123456789".to_string();
        let state = InternalState {
            db: fx.db.clone(),
            shutdown_token: Some(token.clone()),
            shutdown_tx: Arc::new(Mutex::new(Some(tx))),
            license_api_url: DEFAULT_LICENSE_API_URL.to_string(),
        };
        let app = internal_routes(state);

        let loopback = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51234);
        let remote = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 50)), 51234);

        // 1. Non-loopback IP -> 403 Forbidden
        let mut req_remote = Request::builder()
            .method("POST")
            .uri("/internal/shutdown")
            .header("x-shutdown-token", &token)
            .body(Body::empty())
            .unwrap();
        req_remote.extensions_mut().insert(ConnectInfo(remote));
        let r1 = app.clone().oneshot(req_remote).await.unwrap();
        assert_eq!(r1.status(), StatusCode::FORBIDDEN);
        assert!(rx.try_recv().is_err());

        // 2. Wrong token -> 401 Unauthorized
        let mut req_bad = Request::builder()
            .method("POST")
            .uri("/internal/shutdown")
            .header("x-shutdown-token", "wrong-token-value-000000")
            .body(Body::empty())
            .unwrap();
        req_bad.extensions_mut().insert(ConnectInfo(loopback));
        let r2 = app.clone().oneshot(req_bad).await.unwrap();
        assert_eq!(r2.status(), StatusCode::UNAUTHORIZED);
        assert!(rx.try_recv().is_err());

        // 3. Loopback + valid token -> 200 OK & shutdown channel signaled
        let mut req_ok = Request::builder()
            .method("POST")
            .uri("/internal/shutdown")
            .header("x-shutdown-token", &token)
            .body(Body::empty())
            .unwrap();
        req_ok.extensions_mut().insert(ConnectInfo(loopback));
        let r3 = app.clone().oneshot(req_ok).await.unwrap();
        assert_eq!(r3.status(), StatusCode::OK);
        assert!(rx.try_recv().is_ok());
    }

    #[tokio::test]
    async fn shutdown_is_disabled_when_env_token_absent() {
        let fx = test_support::TestFixture::new().await;
        let (tx, _rx) = oneshot::channel::<()>();
        let state = InternalState {
            db: fx.db.clone(),
            shutdown_token: None,
            shutdown_tx: Arc::new(Mutex::new(Some(tx))),
            license_api_url: DEFAULT_LICENSE_API_URL.to_string(),
        };
        let app = internal_routes(state);
        let loopback = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51234);
        let mut req = Request::builder()
            .method("POST")
            .uri("/internal/shutdown")
            .body(Body::empty())
            .unwrap();
        req.extensions_mut().insert(ConnectInfo(loopback));
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }
}
