use axum::{extract::{Path, Query, State}, Extension, Json, http::StatusCode};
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

// ── Dynamic Event / Conference Venues (v4.0.0) ───────────────────────────────

pub async fn list_venues(
    State(s): State<AccommodationState>,
    Extension(ctx): Extension<TenantContext>,
    Query(filter): Query<VenuesFilter>,
) -> Result<(StatusCode, Json<ApiResponse<Vec<EventVenuePublic>>>), ApiError> {
    if !smeazy_common::roles::is_pos_staff_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to view event venues"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.list_venues(&bid, filter).await?))
}

pub async fn create_venue(
    State(s): State<AccommodationState>,
    Extension(ctx): Extension<TenantContext>,
    Json(req): Json<CreateVenueReq>,
) -> Result<(StatusCode, Json<ApiResponse<EventVenuePublic>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to create event venues"));
    }
    Ok(ApiResponse::created(s.create_venue(&ctx, req).await?))
}

pub async fn update_venue(
    State(s): State<AccommodationState>,
    Extension(ctx): Extension<TenantContext>,
    Path(id): Path<String>,
    Json(req): Json<UpdateVenueReq>,
) -> Result<(StatusCode, Json<ApiResponse<EventVenuePublic>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to edit event venues"));
    }
    Ok(ApiResponse::ok(s.update_venue(&ctx, &id, req).await?))
}

pub async fn set_venue_status(
    State(s): State<AccommodationState>,
    Extension(ctx): Extension<TenantContext>,
    Path(id): Path<String>,
    Json(req): Json<SetVenueStatusReq>,
) -> Result<(StatusCode, Json<ApiResponse<EventVenuePublic>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) {
        return Err(ApiError::forbidden("Only Storekeeper role and above can update venue status"));
    }
    Ok(ApiResponse::ok(s.set_venue_status(&ctx, &id, req).await?))
}

pub async fn delete_venue(
    State(s): State<AccommodationState>,
    Extension(ctx): Extension<TenantContext>,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_manager_or_admin(&ctx) {
        return Err(ApiError::forbidden("Only operational managers and admins can deactivate or remove event venues"));
    }
    s.delete_venue(&ctx, &id).await?;
    Ok(ApiResponse::ok(serde_json::json!({ "deleted": true })))
}

// ── Bookings (Rooms + Dynamic Event Venues) ──────────────────────────────────

pub async fn list_bookings(
    State(s): State<AccommodationState>,
    Extension(ctx): Extension<TenantContext>,
    Query(filter): Query<BookingsFilter>,
) -> Result<(StatusCode, Json<ApiResponse<BookingsListResponse>>), ApiError> {
    if !smeazy_common::roles::is_pos_staff_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to view bookings"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.list_bookings(&bid, filter).await?))
}

pub async fn unread_bookings_count(
    State(s): State<AccommodationState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_pos_staff_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    let count = s.unread_bookings_count(&bid).await?;
    Ok(ApiResponse::ok(serde_json::json!({ "unread_count": count })))
}

pub async fn get_availability(
    State(s): State<AccommodationState>,
    Extension(ctx): Extension<TenantContext>,
    Query(q): Query<AvailabilityQuery>,
) -> Result<(StatusCode, Json<ApiResponse<AvailabilityResponse>>), ApiError> {
    if !smeazy_common::roles::is_pos_staff_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission"));
    }
    let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
    Ok(ApiResponse::ok(s.get_availability(&bid, q).await?))
}

pub async fn create_booking(
    State(s): State<AccommodationState>,
    Extension(ctx): Extension<TenantContext>,
    Json(req): Json<CreateBookingReq>,
) -> Result<(StatusCode, Json<ApiResponse<BookingPublic>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to create bookings"));
    }
    Ok(ApiResponse::created(s.create_booking(&ctx, req).await?))
}

pub async fn update_booking(
    State(s): State<AccommodationState>,
    Extension(ctx): Extension<TenantContext>,
    Path(id): Path<String>,
    Json(req): Json<UpdateBookingReq>,
) -> Result<(StatusCode, Json<ApiResponse<BookingPublic>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to edit bookings"));
    }
    Ok(ApiResponse::ok(s.update_booking(&ctx, &id, req).await?))
}

pub async fn check_in_booking(
    State(s): State<AccommodationState>,
    Extension(ctx): Extension<TenantContext>,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<ApiResponse<CheckInBookingResponse>>), ApiError> {
    if !smeazy_common::roles::is_pos_staff_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to check in bookings"));
    }
    Ok(ApiResponse::ok(s.check_in_booking(&ctx, &id).await?))
}

pub async fn acknowledge_booking(
    State(s): State<AccommodationState>,
    Extension(ctx): Extension<TenantContext>,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<ApiResponse<BookingPublic>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to acknowledge bookings"));
    }
    Ok(ApiResponse::ok(s.acknowledge_booking(&ctx, &id).await?))
}

pub async fn acknowledge_all_bookings(
    State(s): State<AccommodationState>,
    Extension(ctx): Extension<TenantContext>,
) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to acknowledge bookings"));
    }
    let count = s.acknowledge_all_bookings(&ctx).await?;
    Ok(ApiResponse::ok(serde_json::json!({ "acknowledged": count })))
}

pub async fn cancel_booking(
    State(s): State<AccommodationState>,
    Extension(ctx): Extension<TenantContext>,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<ApiResponse<BookingPublic>>), ApiError> {
    if !smeazy_common::roles::is_storekeeper_or_above(&ctx) {
        return Err(ApiError::forbidden("Insufficient permission to cancel bookings"));
    }
    Ok(ApiResponse::ok(s.cancel_booking(&ctx, &id).await?))
}
