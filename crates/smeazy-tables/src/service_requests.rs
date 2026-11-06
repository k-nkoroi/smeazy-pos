use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use smeazy_common::{audit, ApiError};
use sqlx::{FromRow, SqlitePool};

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct LocalTableServiceRequest {
    pub id: String,
    pub table_number: i32,
    pub request_type: String,
    pub payment_method: Option<String>,
    pub status: String,
    pub customer_note: Option<String>,
    pub created_at: String,
    pub acknowledged_at: Option<String>,
    pub completed_at: Option<String>,
    pub handled_by_user_id: Option<String>,
    pub response_time_seconds: Option<i64>,
    pub synced_from_supabase: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpsertTableRequestPayload {
    pub id: String,
    pub table_number: i32,
    pub request_type: String,
    pub payment_method: Option<String>,
    pub status: String,
    pub customer_note: Option<String>,
    pub created_at: String,
    pub acknowledged_at: Option<String>,
    pub completed_at: Option<String>,
    #[serde(default)]
    pub handled_by_user_id: Option<String>,
    #[serde(default)]
    pub business_id: Option<String>,
}

/// Logs or updates a table service request in the local SQLite database
/// and computes the waiter response time in seconds if acknowledged.
pub async fn log_table_request_to_sqlite(
    pool: &SqlitePool,
    payload: UpsertTableRequestPayload,
) -> Result<(), ApiError> {
    let response_time_seconds = match (&payload.acknowledged_at, &payload.created_at) {
        (Some(ack_str), created_str) => {
            if let (Ok(ack_dt), Ok(created_dt)) = (
                DateTime::parse_from_rfc3339(ack_str),
                DateTime::parse_from_rfc3339(created_str),
            ) {
                Some((ack_dt.with_timezone(&Utc) - created_dt.with_timezone(&Utc)).num_seconds().max(0))
            } else {
                None
            }
        }
        _ => None,
    };

    sqlx::query(
        r#"
        INSERT INTO table_service_requests (
            id, table_number, request_type, payment_method, status,
            customer_note, created_at, acknowledged_at, completed_at,
            handled_by_user_id, response_time_seconds, synced_from_supabase
        )
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 1)
        ON CONFLICT(id) DO UPDATE SET
            status = excluded.status,
            acknowledged_at = COALESCE(excluded.acknowledged_at, table_service_requests.acknowledged_at),
            completed_at = COALESCE(excluded.completed_at, table_service_requests.completed_at),
            handled_by_user_id = COALESCE(excluded.handled_by_user_id, table_service_requests.handled_by_user_id),
            response_time_seconds = COALESCE(excluded.response_time_seconds, table_service_requests.response_time_seconds)
        "#,
    )
    .bind(&payload.id)
    .bind(payload.table_number)
    .bind(&payload.request_type)
    .bind(&payload.payment_method)
    .bind(&payload.status)
    .bind(&payload.customer_note)
    .bind(&payload.created_at)
    .bind(&payload.acknowledged_at)
    .bind(&payload.completed_at)
    .bind(&payload.handled_by_user_id)
    .bind(response_time_seconds)
    .execute(pool)
    .await
    .map_err(ApiError::from)?;

    let detail = format!(
        "Table #{} {} [{}]{}",
        payload.table_number,
        payload.request_type,
        payload.status,
        payload.payment_method.as_deref().map(|m| format!(" via {}", m)).unwrap_or_default()
    );
    let bid = if let Some(ref b) = payload.business_id {
        b.clone()
    } else {
        sqlx::query_scalar::<_, String>("SELECT id FROM businesses LIMIT 1")
            .fetch_optional(pool)
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| "default".to_string())
    };
    let mut entry = audit::AuditEntry::new(
        bid,
        "table.service_request",
        "table_service_request",
        detail,
    )
    .entity(&payload.id, format!("Table #{}", payload.table_number));
    if let Some(ref uid) = payload.handled_by_user_id {
        entry = entry.actor(uid);
    }
    audit::audit(pool, entry).await;

    Ok(())
}

/// Lists recent local table service requests from SQLite.
pub async fn list_table_requests_from_sqlite(
    pool: &SqlitePool,
    status: Option<&str>,
    limit: i64,
) -> Result<Vec<LocalTableServiceRequest>, ApiError> {
    let lim = limit.clamp(1, 500);
    let rows = if let Some(s) = status {
        sqlx::query_as::<_, LocalTableServiceRequest>(
            r#"
            SELECT id, table_number, request_type, payment_method, status,
                   customer_note, created_at, acknowledged_at, completed_at,
                   handled_by_user_id, response_time_seconds, synced_from_supabase
            FROM table_service_requests
            WHERE status = ?1
            ORDER BY created_at DESC
            LIMIT ?2
            "#,
        )
        .bind(s)
        .bind(lim)
        .fetch_all(pool)
        .await
    } else {
        sqlx::query_as::<_, LocalTableServiceRequest>(
            r#"
            SELECT id, table_number, request_type, payment_method, status,
                   customer_note, created_at, acknowledged_at, completed_at,
                   handled_by_user_id, response_time_seconds, synced_from_supabase
            FROM table_service_requests
            ORDER BY created_at DESC
            LIMIT ?1
            "#,
        )
        .bind(lim)
        .fetch_all(pool)
        .await
    }
    .map_err(ApiError::from)?;

    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use smeazy_common::test_support::TestFixture;

    #[tokio::test]
    async fn log_acknowledge_and_complete_table_service_request() {
        let fx = TestFixture::new().await;
        let req_id = uuid::Uuid::new_v4().to_string();

        // 1. Incoming CALL_WAITER alert
        log_table_request_to_sqlite(
            &fx.db,
            UpsertTableRequestPayload {
                id: req_id.clone(),
                table_number: 4,
                request_type: "CALL_WAITER".into(),
                payment_method: None,
                status: "PENDING".into(),
                customer_note: Some("Need extra napkins".into()),
                created_at: "2026-11-03T10:00:00Z".into(),
                acknowledged_at: None,
                completed_at: None,
                handled_by_user_id: None,
                business_id: Some(fx.business_id.to_string()),
            },
        )
        .await
        .unwrap();

        let pending = list_table_requests_from_sqlite(&fx.db, Some("PENDING"), 10).await.unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].table_number, 4);
        assert_eq!(pending[0].response_time_seconds, None);

        // 2. Staff acknowledges 42 seconds later
        log_table_request_to_sqlite(
            &fx.db,
            UpsertTableRequestPayload {
                id: req_id.clone(),
                table_number: 4,
                request_type: "CALL_WAITER".into(),
                payment_method: None,
                status: "ACKNOWLEDGED".into(),
                customer_note: Some("Need extra napkins".into()),
                created_at: "2026-11-03T10:00:00Z".into(),
                acknowledged_at: Some("2026-11-03T10:00:42Z".into()),
                completed_at: None,
                handled_by_user_id: Some(fx.user_id.to_string()),
                business_id: Some(fx.business_id.to_string()),
            },
        )
        .await
        .unwrap();

        let all = list_table_requests_from_sqlite(&fx.db, None, 10).await.unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].status, "ACKNOWLEDGED");
        assert_eq!(all[0].response_time_seconds, Some(42));
        assert_eq!(all[0].handled_by_user_id.as_deref(), Some(fx.user_id.to_string().as_str()));
        assert!(fx.audit_count("table.service_request").await >= 2);
    }
}

