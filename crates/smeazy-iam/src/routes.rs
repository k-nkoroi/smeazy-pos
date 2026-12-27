use super::{handlers::*, service::IamService, shifts::*};
use axum::{
    middleware,
    routing::{get, post, put},
    Router,
};
use smeazy_common::middleware::{require_auth, AuthState};
use std::sync::Arc;

pub fn iam_routes(svc: Arc<IamService>, auth: AuthState) -> Router {
    let public = Router::new()
        .route("/auth/login", post(login))
        .route("/auth/pin-login", post(pin_login))
        .route("/auth/rfid-shift-tap", post(public_rfid_shift_tap))
        .route("/auth/logout", post(logout))
        .with_state(svc.clone());
    let protected = Router::new()
        .route("/auth/me", get(me))
        .route("/auth/verify-pin", post(verify_pin))
        .route("/auth/staff", get(list_staff_pos))
        .route("/auth/profile", get(get_profile).put(update_profile))
        .route("/auth/business", get(get_business).put(update_business))
        .route("/staff", get(list_staff).post(create_staff))
        .route("/staff/:uid", put(update_staff))
        .route("/staff/:uid/reset-pin", post(reset_pin))
        .route("/staff/:uid/rfid/prepare", post(prepare_staff_rfid))
        .route("/staff/:uid/rfid/bind", post(bind_staff_rfid))
        .route("/staff/rfid/tags", get(list_staff_rfid_tags))
        .route("/staff/rfid/tags/:id/revoke", post(revoke_staff_rfid_tag))
        .route("/shifts", get(list_shifts))
        .route("/shifts/active", get(list_active_shifts))
        .route("/shifts/rfid-tap", post(rfid_shift_tap))
        .route("/shifts/manual-clock-in", post(manual_clock_in))
        .route("/shifts/:id/manual-clock-out", post(manual_clock_out))
        .route("/shifts/export", get(export_shifts_csv))
        .route("/registers", get(list_registers).post(create_register))
        .route("/registers/:id", put(update_register))
        .route("/audit-logs", get(list_audit))
        .route("/audit-logs/export", get(export_audit))
        .route("/settings", get(get_settings).put(update_settings))
        .route("/payment-config", get(payment_config))
        .route(
            "/members-config",
            get(get_members_config).put(update_members_config),
        )
        .route(
            "/settings/receipt-templates",
            get(list_receipt_templates).post(create_receipt_template),
        )
        .route(
            "/settings/receipt-templates/:id",
            put(update_receipt_template).delete(delete_receipt_template),
        )
        .route_layer(middleware::from_fn_with_state(auth, require_auth))
        .with_state(svc);
    Router::new().merge(public).merge(protected)
}
