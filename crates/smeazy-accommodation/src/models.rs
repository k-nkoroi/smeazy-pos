use serde::{Deserialize, Serialize};

/// Room status lifecycle:
///   ready     — cleaned, key at reception, room is available to book
///   occupied  — guest checked in (auto via POS order item or manual check-in)
///   readying  — key returned by guest (manual) OR past 11:00 AM checkout sweep; housekeeping needed
pub const STATUS_READY: &str = "ready";
pub const STATUS_OCCUPIED: &str = "occupied";
pub const STATUS_READYING: &str = "readying";

pub const BOOKING_TYPE_ROOM: &str = "room";
/// Stored in SQLite `bookings.booking_type` for event/conference venue reservations
/// (API accepts both `"venue"` and `"conference_hall"` seamlessly).
pub const BOOKING_TYPE_CONFERENCE_HALL: &str = "conference_hall";
pub const BOOKING_TYPE_VENUE_ALIAS: &str = "venue";

pub const EVENTS_DEPARTMENT: &str = "Events";
pub const EVENTS_CATEGORY_NAME: &str = "Events & Venues";

pub const VENUE_STATUS_READY: &str = "READY";
pub const VENUE_STATUS_BOOKED: &str = "BOOKED";
pub const VENUE_STATUS_READYING: &str = "READYING";
pub const VENUE_STATUS_MAINTENANCE: &str = "MAINTENANCE";

pub const VALID_PRICING_UNITS: &[&str] = &["HOURLY", "HALF_DAY", "FULL_DAY", "PER_EVENT"];
pub const VALID_VENUE_STATUSES: &[&str] = &[
    VENUE_STATUS_READY,
    VENUE_STATUS_BOOKED,
    VENUE_STATUS_READYING,
    VENUE_STATUS_MAINTENANCE,
];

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
pub struct ActiveBookingBrief {
    pub id: String,
    pub customer_name: String,
    pub customer_phone: Option<String>,
    pub booking_date: String,
    pub end_date: String,
    pub nights: i64,
    pub status: String,
    pub source: String,
    pub order_id: Option<String>,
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
    /// Active reservation covering today (if any) so POS and Reception never double-book.
    pub today_booking: Option<ActiveBookingBrief>,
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

// ── Dynamic Event / Conference Venues (v4.0.0) ───────────────────────────────

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct EventVenueRow {
    pub id: String,
    pub business_id: String,
    pub item_id: Option<String>,
    pub name: String,
    pub code: String,
    pub description: Option<String>,
    pub capacity_pax: i64,
    pub pricing_unit: String,
    pub rate_kes: f64,
    pub deposit_pct: f64,
    pub amenities: String,
    pub status: String,
    pub image_url: Option<String>,
    pub is_active: i64,
    pub sort_order: i64,
    pub notes: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Clone)]
pub struct EventVenuePublic {
    pub id: String,
    pub business_id: String,
    pub item_id: Option<String>,
    pub name: String,
    pub code: String,
    pub description: Option<String>,
    pub capacity_pax: i64,
    pub pricing_unit: String,
    pub rate_kes: f64,
    pub deposit_pct: f64,
    pub amenities: Vec<String>,
    pub status: String,
    pub image_url: Option<String>,
    pub is_active: bool,
    pub sort_order: i64,
    pub notes: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub today_booking: Option<ActiveBookingBrief>,
}

#[derive(Debug, Deserialize, Default)]
pub struct VenuesFilter {
    pub status: Option<String>,
    pub include_inactive: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct CreateVenueReq {
    pub name: String,
    pub code: Option<String>,
    pub description: Option<String>,
    pub capacity_pax: Option<i64>,
    pub pricing_unit: Option<String>,
    pub rate_kes: f64,
    pub deposit_pct: Option<f64>,
    pub amenities: Option<Vec<String>>,
    pub status: Option<String>,
    pub image_url: Option<String>,
    pub sort_order: Option<i64>,
    pub notes: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct UpdateVenueReq {
    pub name: Option<String>,
    pub code: Option<String>,
    pub description: Option<String>,
    pub capacity_pax: Option<i64>,
    pub pricing_unit: Option<String>,
    pub rate_kes: Option<f64>,
    pub deposit_pct: Option<f64>,
    pub amenities: Option<Vec<String>>,
    pub image_url: Option<String>,
    pub is_active: Option<bool>,
    pub sort_order: Option<i64>,
    pub notes: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SetVenueStatusReq {
    pub status: String,
    pub notes: Option<String>,
}

// ── Bookings (Accommodation Rooms & Dynamic Event Venues) ────────────────────

#[derive(Debug, Clone, sqlx::FromRow, Serialize)]
pub struct BookingPublic {
    pub id: String,
    pub business_id: String,
    pub booking_type: String,
    pub item_id: Option<String>,
    pub venue_id: Option<String>,
    pub space_name: String,
    pub venue_name_snapshot: Option<String>,
    pub pricing_unit: Option<String>,
    pub booking_date: String,
    pub end_date: String,
    pub nights: i64,
    pub rate_kes: f64,
    pub customer_name: String,
    pub customer_phone: Option<String>,
    pub customer_email: Option<String>,
    pub guests_count: i64,
    pub notes: Option<String>,
    pub status: String,
    pub source: String,
    pub is_read: i64,
    pub order_id: Option<String>,
    pub created_by: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize, Default)]
pub struct BookingsFilter {
    pub month: Option<String>,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub booking_type: Option<String>,
    pub venue_id: Option<String>,
    pub status: Option<String>,
    pub include_cancelled: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct BookingsListResponse {
    pub items: Vec<BookingPublic>,
    pub unread_count: i64,
    pub venues: Vec<EventVenuePublic>,
}

#[derive(Debug, Deserialize)]
pub struct AvailabilityQuery {
    pub booking_type: String,
    pub item_id: Option<String>,
    pub venue_id: Option<String>,
    pub month: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct AvailabilityResponse {
    pub booking_type: String,
    pub item_id: Option<String>,
    pub venue_id: Option<String>,
    pub space_name: String,
    pub pricing_unit: Option<String>,
    pub rate_kes: f64,
    pub booked_dates: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateBookingReq {
    pub booking_type: String,
    pub item_id: Option<String>,
    pub venue_id: Option<String>,
    pub booking_date: String,
    pub nights: Option<i64>,
    pub rate_override_kes: Option<f64>,
    pub customer_name: String,
    pub customer_phone: Option<String>,
    pub customer_email: Option<String>,
    pub guests_count: Option<i64>,
    pub notes: Option<String>,
    pub status: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct UpdateBookingReq {
    pub item_id: Option<String>,
    pub venue_id: Option<String>,
    pub booking_date: Option<String>,
    pub nights: Option<i64>,
    pub rate_override_kes: Option<f64>,
    pub customer_name: Option<String>,
    pub customer_phone: Option<String>,
    pub customer_email: Option<String>,
    pub guests_count: Option<i64>,
    pub notes: Option<String>,
    pub status: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct CheckInBookingResponse {
    pub booking: BookingPublic,
    pub order_id: String,
}
