//! Zero-CORS HTTP proxy for Datastream 2 (Members' Loyalty Cloud).
//!
//! Why: Tauri Desktop/Android WebViews enforce browser CORS preflight checks
//! on cross-origin requests with custom headers (`x-pos-staff-key`, etc.). If
//! a Supabase Edge Function isn't deployed yet or rejects `OPTIONS`, browsers
//! collapse the failure into a generic `TypeError: Failed to fetch`.
//!
//! Routing Members Cloud requests from authenticated POS staff through this
//! local Rust proxy eliminates CORS preflight failures completely and surfaces
//! exact HTTP status codes and actionable error messages.

use axum::{
    extract::State,
    http::StatusCode,
    middleware,
    routing::post,
    Extension, Json, Router,
};
use serde::{Deserialize, Serialize};
use smeazy_common::{
    middleware::{require_auth, AuthState},
    ApiError, ApiResponse,
};
use smeazy_domain::TenantContext;
use std::collections::HashMap;

#[derive(Clone)]
pub struct MembersProxyState {
    pub client: reqwest::Client,
}

impl MembersProxyState {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(25))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self { client }
    }
}

#[derive(Debug, Deserialize)]
pub struct MembersProxyReq {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    pub body: Option<serde_json::Value>,
}

#[derive(Debug, Serialize)]
pub struct MembersProxyRes {
    pub status: u16,
    pub body: String,
}

fn is_allowed_members_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    let is_https = trimmed.starts_with("https://");
    let is_local = trimmed.starts_with("http://localhost:")
        || trimmed.starts_with("http://127.0.0.1:");
    if !is_https && !is_local {
        return false;
    }
    trimmed.contains("/v1/")
        || trimmed.contains("/functions/v1/")
        || trimmed.contains("/auth/v1/")
}

async fn proxy_members_request(
    State(state): State<MembersProxyState>,
    Extension(ctx): Extension<TenantContext>,
    Json(req): Json<MembersProxyReq>,
) -> Result<(StatusCode, Json<ApiResponse<MembersProxyRes>>), ApiError> {
    if !smeazy_common::roles::is_pos_staff_or_above(&ctx) {
        return Err(ApiError::forbidden(
            "Only authenticated POS staff can access Members Cloud endpoints",
        ));
    }

    let url = req.url.trim();
    if !is_allowed_members_url(url) {
        return Err(ApiError::bad_request(
            "Members Cloud proxy only permits HTTPS Supabase/API Gateway /v1/ endpoints",
        ));
    }

    let method = match req.method.trim().to_uppercase().as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "PATCH" => reqwest::Method::PATCH,
        "DELETE" => reqwest::Method::DELETE,
        other => {
            return Err(ApiError::bad_request(format!(
                "Unsupported HTTP method '{}'",
                other
            )))
        }
    };

    let mut builder = state.client.request(method, url);
    for (k, v) in &req.headers {
        let lower = k.to_lowercase();
        if lower == "host" || lower == "content-length" {
            continue;
        }
        builder = builder.header(k, v);
    }

    if let Some(body) = req.body {
        builder = builder.json(&body);
    }

    let resp = builder.send().await.map_err(|e| {
        ApiError::internal(format!(
            "Could not reach Members Cloud ({}). Check internet connection & 2nd Supabase URL. Details: {}",
            url, e
        ))
    })?;

    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();

    Ok(ApiResponse::ok(MembersProxyRes { status, body: text }))
}

pub fn members_proxy_routes(auth: AuthState) -> Router {
    let state = MembersProxyState::new();
    Router::new()
        .route("/members-cloud/proxy", post(proxy_members_request))
        .route_layer(middleware::from_fn_with_state(auth, require_auth))
        .with_state(state)
}
