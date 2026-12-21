use axum::{middleware, routing::{get, patch, post, put}, Router};
use smeazy_common::middleware::{require_auth, AuthState};
use super::{handlers::*, service::AccommodationService};
use std::sync::Arc;

pub fn accommodation_routes(svc: Arc<AccommodationService>, auth: AuthState) -> Router {
    Router::new()
        .route("/accommodation/rooms",                   get(list_rooms).post(create_room))
        .route("/accommodation/rooms/:item_id",          put(update_room).delete(delete_room))
        .route("/accommodation/rooms/:item_id/ready",    put(set_ready))
        .route("/accommodation/rooms/:item_id/readying", put(set_readying))
        .route("/accommodation/rooms/:item_id/occupied", put(set_occupied))
        .route("/venues",                                get(list_venues).post(create_venue))
        .route("/venues/:id",                            put(update_venue).delete(delete_venue))
        .route("/venues/:id/status",                     patch(set_venue_status).put(set_venue_status))
        .route("/bookings",                              get(list_bookings).post(create_booking))
        .route("/bookings/unread-count",                 get(unread_bookings_count))
        .route("/bookings/availability",                 get(get_availability))
        .route("/bookings/acknowledge-all",              post(acknowledge_all_bookings))
        .route("/bookings/:id",                          put(update_booking))
        .route("/bookings/:id/check-in",                 post(check_in_booking))
        .route("/bookings/:id/acknowledge",              post(acknowledge_booking))
        .route("/bookings/:id/cancel",                   post(cancel_booking))
        .route_layer(middleware::from_fn_with_state(auth, require_auth))
        .with_state(svc)
}
