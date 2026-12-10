use axum::{extract::{Path, State}, Extension, Json, http::StatusCode};
use std::sync::Arc;
use smeazy_common::{ApiError, ApiResponse};
use smeazy_domain::TenantContext;
use super::{models::*, service::KitchenService};
pub type KitchenState = Arc<KitchenService>;

pub async fn list_active(State(s): State<KitchenState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<Vec<KitchenOrderWithItems>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.list_active_orders(&bid).await?))
}
pub async fn acknowledge(State(s): State<KitchenState>, Extension(ctx): Extension<TenantContext>, Path(id): Path<String>) -> Result<(StatusCode, Json<ApiResponse<KitchenOrder>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let order = s.acknowledge_order(&bid, &id).await?;
    smeazy_common::audit::audit(
        &s.db,
        smeazy_common::audit::AuditEntry::new(&bid, "kitchen.acknowledge", "kitchen", format!("Acknowledged kitchen ticket for {}", order.table_name))
            .actor(ctx.user_id.to_string())
            .entity(&order.id, &order.table_name),
    ).await;
    Ok(ApiResponse::ok(order))
}
pub async fn dispatch_item(State(s): State<KitchenState>, Extension(ctx): Extension<TenantContext>, Path(item_id): Path<String>) -> Result<(StatusCode, Json<ApiResponse<KitchenItem>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let item = s.dispatch_item(&item_id).await?;
    smeazy_common::audit::audit(
        &s.db,
        smeazy_common::audit::AuditEntry::new(&bid, "kitchen.dispatch_item", "kitchen", format!("Dispatched {} × {}", item.quantity, item.name))
            .actor(ctx.user_id.to_string())
            .entity(&item.kitchen_order_id, &item.name)
            .meta(&serde_json::json!({ "kitchen_item_id": item.id, "order_item_id": item.order_item_id })),
    ).await;
    Ok(ApiResponse::ok(item))
}
