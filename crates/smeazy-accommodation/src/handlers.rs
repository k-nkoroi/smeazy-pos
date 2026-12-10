use axum::{extract::{Path, State}, Extension, Json, http::StatusCode};
use std::sync::Arc;
use smeazy_common::{ApiError, ApiResponse};
use smeazy_domain::TenantContext;
use super::{models::*, service::AccommodationService};
pub type AccommodationState = Arc<AccommodationService>;

pub async fn list_rooms(State(s): State<AccommodationState>, Extension(ctx): Extension<TenantContext>) -> Result<(StatusCode, Json<ApiResponse<Vec<RoomPublic>>>), ApiError> {
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.list_rooms(&bid).await?))
}

pub async fn create_room(State(s): State<AccommodationState>, Extension(ctx): Extension<TenantContext>, Json(req): Json<CreateRoomReq>) -> Result<(StatusCode, Json<ApiResponse<RoomPublic>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to create accommodation rooms"));
    }
    Ok(ApiResponse::created(s.create_room(&ctx, req).await?))
}

pub async fn update_room(State(s): State<AccommodationState>, Extension(ctx): Extension<TenantContext>, Path(item_id): Path<String>, Json(req): Json<UpdateRoomReq>) -> Result<(StatusCode, Json<ApiResponse<RoomPublic>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to edit accommodation rooms"));
    }
    Ok(ApiResponse::ok(s.update_room(&ctx, &item_id, req).await?))
}

pub async fn delete_room(State(s): State<AccommodationState>, Extension(ctx): Extension<TenantContext>, Path(item_id): Path<String>) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Only operational managers and admins can remove rooms"));
    }
    s.delete_room(&ctx, &item_id).await?;
    Ok(ApiResponse::ok(serde_json::json!({ "deleted": true })))
}

pub async fn set_ready(State(s): State<AccommodationState>, Extension(ctx): Extension<TenantContext>, Path(item_id): Path<String>, Json(req): Json<SetRoomStatusReq>) -> Result<(StatusCode, Json<ApiResponse<RoomPublic>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) {
        return Err(ApiError::forbidden("Only Storekeeper role and above can confirm a room is Ready"));
    }
    Ok(ApiResponse::ok(s.set_ready(&ctx, &item_id, req.notes.as_deref()).await?))
}

pub async fn set_readying(State(s): State<AccommodationState>, Extension(ctx): Extension<TenantContext>, Path(item_id): Path<String>, Json(req): Json<SetRoomStatusReq>) -> Result<(StatusCode, Json<ApiResponse<RoomPublic>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) {
        return Err(ApiError::forbidden("Only Storekeeper role and above can log key return / start readying"));
    }
    Ok(ApiResponse::ok(s.set_readying(&ctx, &item_id, req.notes.as_deref()).await?))
}

pub async fn set_occupied(State(s): State<AccommodationState>, Extension(ctx): Extension<TenantContext>, Path(item_id): Path<String>, Json(req): Json<SetRoomStatusReq>) -> Result<(StatusCode, Json<ApiResponse<RoomPublic>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) {
        return Err(ApiError::forbidden("Only Storekeeper role and above can check in a room manually"));
    }
    Ok(ApiResponse::ok(s.set_occupied(&ctx, &item_id, req.notes.as_deref()).await?))
}
