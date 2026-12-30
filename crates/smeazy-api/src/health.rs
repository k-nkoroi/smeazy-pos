use axum::{extract::State, Json};
use serde_json::{json, Value};
use sqlx::SqlitePool;

#[derive(Clone)]
pub struct HealthState {
    pub db: SqlitePool,
    pub runtime_mode: String,
    pub port: String,
}

pub async fn root() -> Json<Value> {
    Json(json!({
        "name": "SMEazy API",
        "version": env!("CARGO_PKG_VERSION"),
        "status": "running",
        "mode": "offline-sqlite"
    }))
}

pub async fn health_check(State(st): State<HealthState>) -> Json<Value> {
    let biz: Option<(String, String, String, Option<String>)> = sqlx::query_as(
        "SELECT id, name, industry_package, logo_url FROM businesses
         WHERE is_archived = 0 ORDER BY rowid LIMIT 1",
    )
    .fetch_optional(&st.db)
    .await
    .ok()
    .flatten();

    let business = biz.map(|(id, name, industry_package, logo_url)| {
        json!({
            "id": id,
            "name": name,
            "industry_package": industry_package,
            "logo_url": logo_url,
        })
    });

    Json(json!({
        "app": "smeazy-pos",
        "status": "healthy",
        "version": env!("CARGO_PKG_VERSION"),
        "runtime_mode": st.runtime_mode,
        "port": st.port,
        "db": "sqlite (offline-first)",
        "business": business,
        "modules": ["iam", "pos", "inventory", "tables", "kitchen", "analytics", "accommodation", "sync", "fiscal"],
        "features": ["floor_plan", "split_payments", "kitchen_screen", "csv_import_export", "split_csv_import_export", "product_categories", "zero_port_ipc", "sync_outbox", "cloud_backup", "staff_rfid_shifts", "digitax_etims"]
    }))
}
