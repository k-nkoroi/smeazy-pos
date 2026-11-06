use axum::{middleware, routing::{delete, get, post, put}, Router};
use smeazy_common::middleware::{require_auth, AuthState};
use super::{handlers::*, service::PosService};
use std::sync::Arc;
pub fn pos_routes(svc: Arc<PosService>, auth: AuthState) -> Router {
    Router::new()
        .route("/pos/orders",                             get(list_orders).post(create_order))
        .route("/pos/orders/:id",                         get(get_order))
        .route("/pos/orders/:id/items",                   post(add_item))
        .route("/pos/orders/:id/items/:item_id",          delete(remove_item))
        .route("/pos/orders/:id/items/:item_id/quantity", put(update_item_quantity))
        .route("/pos/orders/:id/items/:item_id/discount", post(set_item_discount))
        .route("/pos/orders/:id/void",                    post(void_order))
        .route("/pos/orders/:id/discount",                post(apply_discount))
        .route("/pos/orders/:id/waitstaff",               put(update_waitstaff))
        .route("/pos/orders/:id/customer",                put(attach_customer))
        .route("/pos/orders/:id/kitchen",                 post(send_to_kitchen))
        .route("/pos/orders/:id/checkout",                post(checkout))
        .route("/pos/orders/:id/pay",                     post(pay_tab))
        .route("/pos/orders/:id/tab",                     get(get_tab_detail))
        .route("/pos/orders/:id/settle",                  post(settle_tab))
        .route("/pos/orders/:id/mpesa-stk",               post(initiate_mpesa_stk))
        .route("/pos/items/:item_id/status",              put(update_item_status))
        .route("/pos/summary",                            get(daily_summary))
        .route("/orders",                                 get(list_all_orders))
        .route("/orders/:id",                             get(get_order_full_detail))
        .route("/orders/:id/reprint",                     post(reprint_order_receipt))
        .route("/customers",                              get(list_or_search_customers).post(create_customer))
        .route("/customers/:id",                          get(get_customer).put(update_customer))
        .route_layer(middleware::from_fn_with_state(auth, require_auth))
        .with_state(svc)
}
