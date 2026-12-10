use axum::{extract::{Path, Query, State}, Extension, Json, http::StatusCode};
use serde::Deserialize;
use std::sync::Arc;
use smeazy_common::{ApiError, ApiResponse};
use smeazy_domain::TenantContext;
use super::{
    models::*,
    service::TablesService,
    service_requests::{
        list_table_requests_from_sqlite, log_table_request_to_sqlite,
        LocalTableServiceRequest, UpsertTableRequestPayload,
    },
};
pub type TablesState = Arc<TablesService>;

#[derive(Deserialize, Default)]
pub struct ServiceRequestsQuery {
    pub status: Option<String>,
    pub limit: Option<i64>,
}

pub async fn list_tables(State(s): State<TablesState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<Vec<TableWithStatus>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.list_tables_with_status(&bid).await?))
}
pub async fn create_table(State(s): State<TablesState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<CreateTableReq>) -> Result<(StatusCode, Json<ApiResponse<FloorTable>>), ApiError> {
    if !smeazy_common::roles::is_pos_staff_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to create tables"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let created = s.create_table(&bid, req).await?;
    smeazy_common::audit::audit(
        &s.db,
        smeazy_common::audit::AuditEntry::new(&bid, "table.created", "table", format!("Created table '{}' in {}", created.table_name, created.area_name))
            .actor(ctx.user_id.to_string())
            .entity(&created.id, &created.table_name),
    ).await;
    Ok(ApiResponse::created(created))
}
pub async fn update_table(State(s): State<TablesState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>, Json(req): Json<UpdateTableReq>) -> Result<(StatusCode, Json<ApiResponse<FloorTable>>), ApiError> {
    if !smeazy_common::roles::is_pos_staff_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to update tables"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let actor = ctx.user_id.to_string();
    Ok(ApiResponse::ok(s.update_table(&id, &bid, Some(&actor), req).await?))
}
pub async fn delete_table(State(s): State<TablesState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to delete tables"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    s.delete_table(&id, &bid).await?;
    smeazy_common::audit::audit(
        &s.db,
        smeazy_common::audit::AuditEntry::new(&bid, "table.deleted", "table", format!("Removed table {}", id))
            .actor(ctx.user_id.to_string())
            .entity(&id, &id),
    ).await;
    Ok(ApiResponse::ok(serde_json::json!({"deleted": true})))
}
pub async fn transfer_table(State(s): State<TablesState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<TransferTableReq>) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_pos_staff_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to transfer tables"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let actor = ctx.user_id.to_string();
    s.transfer_table(&bid, Some(&actor), req).await?;
    Ok(ApiResponse::ok(serde_json::json!({"transferred": true})))
}
pub async fn merge_tables(State(s): State<TablesState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<MergeTablesReq>) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_pos_staff_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to merge tables"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let actor = ctx.user_id.to_string();
    s.merge_tables(&bid, Some(&actor), req).await?;
    Ok(ApiResponse::ok(serde_json::json!({"merged": true})))
}

pub async fn upsert_service_request(
    State(s): State<TablesState>,
    Extension(ctx): Extension<TenantContext>,
    Json(mut payload): Json<UpsertTableRequestPayload>,
) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if payload.business_id.is_none() {
        payload.business_id = ctx.business_id.map(|b| b.to_string());
    }
    if payload.handled_by_user_id.is_none() && payload.status != "PENDING" {
        payload.handled_by_user_id = Some(ctx.user_id.to_string());
    }
    log_table_request_to_sqlite(&s.db, payload).await?;
    Ok(ApiResponse::ok(serde_json::json!({"logged": true})))
}

pub async fn list_service_requests(
    State(s): State<TablesState>,
    Query(q): Query<ServiceRequestsQuery>,
) -> Result<(StatusCode, Json<ApiResponse<Vec<LocalTableServiceRequest>>>), ApiError> {
    let rows = list_table_requests_from_sqlite(
        &s.db,
        q.status.as_deref(),
        q.limit.unwrap_or(100),
    )
    .await?;
    Ok(ApiResponse::ok(rows))
}
