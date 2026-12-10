use serde::{Deserialize, Serialize};

/// Room status lifecycle:
///   ready     — cleaned, key at reception, room is available to book
///   occupied  — guest checked in (auto via POS order item or manual check-in)
///   readying  — key returned by guest (manual) OR past 11:00 AM checkout sweep; housekeeping needed
pub const STATUS_READY: &str = "ready";
pub const STATUS_OCCUPIED: &str = "occupied";
pub const STATUS_READYING: &str = "readying";

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct RoomRow {
    pub id: String,
    pub business_id: String,
    pub item_id: String,
    pub status: String,
    pub current_order_id: Option<String>,
    pub occupied_at: Option<String>,
    pub readying_at: Option<String>,
    pub notes: Option<String>,
    pub updated_at: String,
    // joined from inventory_items & pos_orders
    pub item_name: String,
    pub item_sku: Option<String>,
    pub nightly_rate: Option<f64>,
    pub description: Option<String>,
    pub guest_label: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
pub struct RoomPublic {
    pub item_id: String,
    pub room_name: String,
    pub sku: Option<String>,
    pub nightly_rate: f64,
    pub description: Option<String>,
    pub status: String,
    pub current_order_id: Option<String>,
    pub guest_label: Option<String>,
    pub occupied_at: Option<String>,
    pub readying_at: Option<String>,
    pub notes: Option<String>,
    /// When this room is expected to move from occupied -> readying (11:00 AM local time).
    pub next_readying_at: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateRoomReq {
    pub name: String,
    pub sku: Option<String>,
    pub nightly_rate: f64,
    pub description: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateRoomReq {
    pub name: Option<String>,
    pub sku: Option<String>,
    pub nightly_rate: Option<f64>,
    pub description: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct SetRoomStatusReq {
    /// Optional housekeeping or reception note, e.g. "Key returned to reception by Jane"
    pub notes: Option<String>,
}
