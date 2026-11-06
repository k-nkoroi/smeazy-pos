//! Public pairing endpoint. A second device (phone, tablet, another PC) calls
//! GET /discovery on the main PC to confirm it is a SMEazy server and to learn
//! which business it hosts. It returns only what a joining device needs to show
//! the login screen: business id, name, logo. No staff, no sales, no tokens.

use axum::{extract::State, Json};
use serde_json::{json, Value};
use sqlx::SqlitePool;

#[derive(Clone)]
pub struct DiscoveryState {
    pub db: SqlitePool,
    pub port: String,
}

/// Best-effort LAN address of this machine. Connecting a UDP socket sends no
/// packets, it only makes the OS pick the outbound interface, whose address we read.
fn lan_ip() -> Option<String> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("192.0.2.1:80").ok()?; // TEST-NET-1, never routed
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_loopback() || ip.is_unspecified() { None } else { Some(ip.to_string()) }
}

pub async fn info(State(st): State<DiscoveryState>) -> Json<Value> {
    let biz: Option<(String, String, String, Option<String>)> = sqlx::query_as(
        "SELECT id, name, industry_package, logo_url FROM businesses \
         WHERE is_archived = 0 ORDER BY rowid LIMIT 1",
    )
    .fetch_optional(&st.db)
    .await
    .unwrap_or(None);

    let business = biz.map(|(id, name, industry_package, logo_url)| {
        json!({ "id": id, "name": name, "industry_package": industry_package, "logo_url": logo_url })
    });

    Json(json!({
        "app": "smeazy-pos",
        "version": env!("CARGO_PKG_VERSION"),
        "port": st.port,
        "addresses": lan_ip().into_iter().collect::<Vec<_>>(),
        "business": business,
    }))
}
