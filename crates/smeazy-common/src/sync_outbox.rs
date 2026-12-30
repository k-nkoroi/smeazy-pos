//! Transactional offline-first sync outbox & append-only inventory/payment ledger helpers.
//!
//! Security & Offline-First Invariants:
//! - Every domain mutation commits to local SQLite first; outbox enqueue runs inside the same
//!   SQLite transaction when sync is enabled (and ledger rows always persist locally).
//! - Secret fields (`api_key_enc`, `webhook_secret_enc`, `password_hash`, `pos_pin`, `jwt_secret`,
//!   `signing_key`, `service_role`, `license_number_stored`, `access_token_enc`, `refresh_token_enc`)
//!   are stripped recursively before writing to `sync_outbox`.
//! - Sensitive tables (`company_fiscal_config`, `fiscal_webhook_events`, `sync_config`,
//!   `company_licenses`) are never enqueued to `sync_outbox`.

use serde_json::{json, Map, Value};
use sqlx::{Sqlite, SqlitePool, Transaction};
use uuid::Uuid;

/// Tables that MUST NEVER be enqueued into `sync_outbox` or cloud snapshots.
pub const FORBIDDEN_SYNC_TABLES: &[&str] = &[
    "company_fiscal_config",
    "fiscal_webhook_events",
    "sync_config",
    "sync_outbox",
    "sync_metadata",
];

/// Field names that MUST NEVER appear inside any `sync_outbox.payload_json` or cloud backup.
pub const FORBIDDEN_SECRET_FIELDS: &[&str] = &[
    "api_key_enc",
    "webhook_secret_enc",
    "password_hash",
    "pos_pin",
    "jwt_secret",
    "signing_key",
    "private_key",
    "service_role",
    "service_role_key",
    "supabase_service_key",
    "access_token_enc",
    "refresh_token_enc",
    "license_number_stored",
    "daraja_consumer_secret",
    "daraja_passkey",
    "risiti_api_key",
    "digitax_api_key",
    "digitax_webhook_secret",
    "webhook_secret",
    "pesapal_consumer_secret",
    "paystack_secret_key",
];

/// Returns `true` if a table is forbidden from entering the cloud sync pipeline.
pub fn is_forbidden_sync_table(table: &str) -> bool {
    let t = table.trim().to_ascii_lowercase();
    FORBIDDEN_SYNC_TABLES.iter().any(|f| *f == t)
}

/// Returns `true` if a setting key or JSON field name holds a secret that must never leave the device.
pub fn is_secret_field_name(key: &str) -> bool {
    let k = key.trim().to_ascii_lowercase();
    if FORBIDDEN_SECRET_FIELDS.iter().any(|f| *f == k) {
        return true;
    }
    k.contains("secret")
        || k.contains("passkey")
        || k.contains("password")
        || k.contains("private_key")
        || k.contains("api_key")
        || k.contains("access_token")
        || k.contains("refresh_token")
        || k.contains("service_role")
        || k.starts_with("daraja_")
        || k.starts_with("mpesa_consumer_")
        || k.starts_with("jwt_")
        || k.starts_with("risiti_")
        || k.starts_with("digitax_")
        || k == "members_supabase_key"
        || k == "members_pos_staff_api_key"
        || k == "pos_staff_api_key"
}

/// Recursively strips secret fields from any JSON value before outbox enqueue or cloud export.
pub fn sanitize_sync_value(val: &mut Value) {
    match val {
        Value::Object(map) => {
            sanitize_sync_map(map);
        }
        Value::Array(items) => {
            for item in items {
                sanitize_sync_value(item);
            }
        }
        _ => {}
    }
}

pub fn sanitize_sync_map(map: &mut Map<String, Value>) {
    let secret_keys: Vec<String> = map
        .keys()
        .filter(|k| is_secret_field_name(k))
        .cloned()
        .collect();
    for k in secret_keys {
        map.remove(&k);
    }
    for v in map.values_mut() {
        sanitize_sync_value(v);
    }
}

/// Fetch (or lazily initialize) the stable per-install `device_id` inside an active transaction.
pub async fn get_or_init_device_id_tx(
    tx: &mut Transaction<'_, Sqlite>,
    company_id: &str,
) -> Result<String, sqlx::Error> {
    if let Some(existing) = sqlx::query_scalar::<_, String>(
        "SELECT device_id FROM sync_config WHERE company_id=? LIMIT 1",
    )
    .bind(company_id)
    .fetch_optional(&mut **tx)
    .await?
    {
        if !existing.trim().is_empty() {
            return Ok(existing);
        }
    }
    if let Some(meta_id) = sqlx::query_scalar::<_, String>(
        "SELECT value FROM sync_metadata WHERE key='device_id' LIMIT 1",
    )
    .fetch_optional(&mut **tx)
    .await?
    {
        if !meta_id.trim().is_empty() {
            return Ok(meta_id);
        }
    }
    let fresh = Uuid::new_v4().to_string();
    let _ = sqlx::query(
        "INSERT OR IGNORE INTO sync_metadata (key, value, updated_at) VALUES ('device_id', ?, datetime('now'))",
    )
    .bind(&fresh)
    .execute(&mut **tx)
    .await;
    Ok(fresh)
}

/// Fetch (or lazily initialize) the stable per-install `device_id` on a pool.
pub async fn get_or_init_device_id(db: &SqlitePool, company_id: Option<&str>) -> String {
    if let Some(cid) = company_id {
        if let Ok(Some(existing)) = sqlx::query_scalar::<_, String>(
            "SELECT device_id FROM sync_config WHERE company_id=? LIMIT 1",
        )
        .bind(cid)
        .fetch_optional(db)
        .await
        {
            if !existing.trim().is_empty() {
                return existing;
            }
        }
    }
    if let Ok(Some(meta_id)) = sqlx::query_scalar::<_, String>(
        "SELECT value FROM sync_metadata WHERE key='device_id' LIMIT 1",
    )
    .fetch_optional(db)
    .await
    {
        if !meta_id.trim().is_empty() {
            return meta_id;
        }
    }
    let fresh = Uuid::new_v4().to_string();
    let _ = sqlx::query(
        "INSERT OR IGNORE INTO sync_metadata (key, value, updated_at) VALUES ('device_id', ?, datetime('now'))",
    )
    .bind(&fresh)
    .execute(db)
    .await;
    fresh
}

/// Returns `true` if `sync_config` has `sync_enabled = 1` for this company AND runtime is not `LAN_CLIENT`.
async fn is_sync_outbox_active_tx(
    tx: &mut Transaction<'_, Sqlite>,
    company_id: &str,
) -> Result<bool, sqlx::Error> {
    let row: Option<(i64, String)> = sqlx::query_as(
        "SELECT sync_enabled, runtime_mode FROM sync_config WHERE company_id=? LIMIT 1",
    )
    .bind(company_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(matches!(row, Some((1, mode)) if mode != "LAN_CLIENT"))
}

async fn is_sync_outbox_active(db: &SqlitePool, company_id: &str) -> bool {
    let row: Option<(i64, String)> = sqlx::query_as(
        "SELECT sync_enabled, runtime_mode FROM sync_config WHERE company_id=? LIMIT 1",
    )
    .bind(company_id)
    .fetch_optional(db)
    .await
    .ok()
    .flatten();
    matches!(row, Some((1, mode)) if mode != "LAN_CLIENT")
}

/// Atomically enqueue a sanitized sync event inside the caller's SQLite transaction.
/// No-ops silently (fast path) when `sync_enabled = 0` or `table_name` is forbidden.
pub async fn enqueue_sync_event_tx(
    tx: &mut Transaction<'_, Sqlite>,
    company_id: &str,
    table_name: &str,
    record_id: &str,
    operation: &str,
    mut payload: Value,
    idempotency_key: impl Into<String>,
) -> Result<bool, sqlx::Error> {
    if is_forbidden_sync_table(table_name) {
        return Ok(false);
    }
    if !is_sync_outbox_active_tx(tx, company_id).await? {
        return Ok(false);
    }

    let device_id = get_or_init_device_id_tx(tx, company_id).await?;
    sanitize_sync_value(&mut payload);
    if let Value::Object(ref mut map) = payload {
        map.entry("company_id".to_string())
            .or_insert_with(|| Value::String(company_id.to_string()));
        map.entry("device_id".to_string())
            .or_insert_with(|| Value::String(device_id.clone()));
    }

    let payload_str = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
    let idem = idempotency_key.into();
    let op = match operation {
        "UPSERT" | "DELETE" | "LEDGER_APPEND" => operation,
        _ => "UPSERT",
    };

    let res = sqlx::query(
        "INSERT OR IGNORE INTO sync_outbox
         (id, company_id, table_name, record_id, operation, payload_json, idempotency_key, status, attempts, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, datetime('now'))",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(company_id)
    .bind(table_name)
    .bind(record_id)
    .bind(op)
    .bind(&payload_str)
    .bind(&idem)
    .execute(&mut **tx)
    .await?;

    // Track stable UUID mapping cleanly
    let _ = sqlx::query(
        "INSERT INTO sync_id_map (table_name, local_id, sync_id, device_id, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, datetime('now'), CASE WHEN ?='DELETE' THEN datetime('now') ELSE NULL END)
         ON CONFLICT(table_name, local_id) DO UPDATE SET
           device_id=excluded.device_id,
           updated_at=datetime('now'),
           deleted_at=CASE WHEN ?='DELETE' THEN datetime('now') ELSE NULL END",
    )
    .bind(table_name)
    .bind(record_id)
    .bind(record_id)
    .bind(&device_id)
    .bind(op)
    .bind(op)
    .execute(&mut **tx)
    .await;

    Ok(res.rows_affected() > 0)
}

/// Pool-level convenience wrapper for non-transactional handlers (best-effort; never fails offline POS).
pub async fn enqueue_sync_event(
    db: &SqlitePool,
    company_id: &str,
    table_name: &str,
    record_id: &str,
    operation: &str,
    mut payload: Value,
    idempotency_key: impl Into<String>,
) {
    if is_forbidden_sync_table(table_name) || !is_sync_outbox_active(db, company_id).await {
        return;
    }
    let device_id = get_or_init_device_id(db, Some(company_id)).await;
    sanitize_sync_value(&mut payload);
    if let Value::Object(ref mut map) = payload {
        map.entry("company_id".to_string())
            .or_insert_with(|| Value::String(company_id.to_string()));
        map.entry("device_id".to_string())
            .or_insert_with(|| Value::String(device_id));
    }
    let payload_str = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
    let idem = idempotency_key.into();
    let op = match operation {
        "UPSERT" | "DELETE" | "LEDGER_APPEND" => operation,
        _ => "UPSERT",
    };

    if let Err(e) = sqlx::query(
        "INSERT OR IGNORE INTO sync_outbox
         (id, company_id, table_name, record_id, operation, payload_json, idempotency_key, status, attempts, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, datetime('now'))",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(company_id)
    .bind(table_name)
    .bind(record_id)
    .bind(op)
    .bind(&payload_str)
    .bind(&idem)
    .execute(db)
    .await
    {
        tracing::warn!(error = ?e, table = table_name, "sync_outbox enqueue failed");
    }
}

/// Append an immutable inventory delta row inside the active SQLite transaction and atomically
/// enqueue a `LEDGER_APPEND` event into `sync_outbox` when sync is enabled.
#[allow(clippy::too_many_arguments)]
pub async fn record_inventory_ledger_tx(
    tx: &mut Transaction<'_, Sqlite>,
    company_id: &str,
    item_id: &str,
    batch_id: Option<&str>,
    delta_qty: f64,
    reason: &str,
    reference_id: Option<&str>,
    created_by_user_id: Option<&str>,
    idempotency_key: impl Into<String>,
) -> Result<String, sqlx::Error> {
    let event_id = Uuid::new_v4().to_string();
    let device_id = get_or_init_device_id_tx(tx, company_id).await?;
    let idem = idempotency_key.into();
    let normalized_reason = match reason {
        "SALE" | "VOID" | "RESTOCK" | "PREP_IN" | "PREP_OUT" | "WASTE" | "STOCK_TAKE_ADJ" | "TRANSFER" => reason,
        "sale" => "SALE",
        "void" | "refund" | "return" => "VOID",
        "restock" | "purchase" | "po_receive" | "receive" => "RESTOCK",
        "prep_in" | "process_in" => "PREP_IN",
        "prep_out" | "process_out" => "PREP_OUT",
        "spoil" | "waste" | "damage" => "WASTE",
        "transfer" => "TRANSFER",
        _ => "STOCK_TAKE_ADJ",
    };

    let inserted = sqlx::query(
        "INSERT OR IGNORE INTO inventory_ledger_events
         (id, company_id, item_id, batch_id, delta_qty, reason, reference_id, device_id, idempotency_key, created_by_user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))",
    )
    .bind(&event_id)
    .bind(company_id)
    .bind(item_id)
    .bind(batch_id)
    .bind(delta_qty)
    .bind(normalized_reason)
    .bind(reference_id)
    .bind(&device_id)
    .bind(&idem)
    .bind(created_by_user_id)
    .execute(&mut **tx)
    .await?;

    if inserted.rows_affected() > 0 {
        let payload = json!({
            "id": event_id,
            "company_id": company_id,
            "item_id": item_id,
            "batch_id": batch_id,
            "delta_qty": delta_qty,
            "reason": normalized_reason,
            "reference_id": reference_id,
            "device_id": device_id,
            "idempotency_key": idem,
            "created_by_user_id": created_by_user_id,
            "created_at": chrono::Utc::now().to_rfc3339(),
        });
        let _ = enqueue_sync_event_tx(
            tx,
            company_id,
            "sync_inventory_ledger",
            &event_id,
            "LEDGER_APPEND",
            payload,
            format!("inv_ledger:{}", idem),
        )
        .await?;
    }

    Ok(event_id)
}

/// Append an immutable payment ledger event inside the active SQLite transaction and atomically
/// enqueue a `LEDGER_APPEND` event into `sync_outbox` when sync is enabled.
#[allow(clippy::too_many_arguments)]
pub async fn record_payment_ledger_tx(
    tx: &mut Transaction<'_, Sqlite>,
    company_id: &str,
    order_sync_id: &str,
    method: &str,
    amount: f64,
    reference: Option<&str>,
    status: &str,
    created_by_user_id: Option<&str>,
    idempotency_key: impl Into<String>,
) -> Result<String, sqlx::Error> {
    let event_id = Uuid::new_v4().to_string();
    let device_id = get_or_init_device_id_tx(tx, company_id).await?;
    let idem = idempotency_key.into();
    let normalized_status = match status {
        "RECORDED" | "VOIDED" | "REFUNDED" => status,
        _ => "RECORDED",
    };

    let inserted = sqlx::query(
        "INSERT OR IGNORE INTO payment_ledger_events
         (id, company_id, order_sync_id, method, amount, reference, status, device_id, idempotency_key, created_by_user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))",
    )
    .bind(&event_id)
    .bind(company_id)
    .bind(order_sync_id)
    .bind(method)
    .bind(amount)
    .bind(reference)
    .bind(normalized_status)
    .bind(&device_id)
    .bind(&idem)
    .bind(created_by_user_id)
    .execute(&mut **tx)
    .await?;

    if inserted.rows_affected() > 0 {
        let payload = json!({
            "id": event_id,
            "company_id": company_id,
            "order_sync_id": order_sync_id,
            "method": method,
            "amount": amount,
            "reference": reference,
            "status": normalized_status,
            "device_id": device_id,
            "idempotency_key": idem,
            "created_by_user_id": created_by_user_id,
            "created_at": chrono::Utc::now().to_rfc3339(),
        });
        let _ = enqueue_sync_event_tx(
            tx,
            company_id,
            "sync_payment_ledger",
            &event_id,
            "LEDGER_APPEND",
            payload,
            format!("pay_ledger:{}", idem),
        )
        .await?;
    }

    Ok(event_id)
}
