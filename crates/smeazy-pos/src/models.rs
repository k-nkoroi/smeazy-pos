use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct PosOrder {
    pub id: String, pub business_id: String,
    pub table_id: Option<String>, pub table_name: Option<String>,
    pub guest_count: i64, pub cashier_id: String,
    pub waitstaff_id: Option<String>, pub waitstaff_name: Option<String>,
    pub customer_name: Option<String>, pub customer_phone: Option<String>,
    pub customer_id: Option<String>,
    pub status: String, pub total_amount: f64, pub discount: f64,
    pub balance_due: f64,
    #[serde(default)]
    pub refunded_amount: f64,
    pub notes: Option<String>, pub opened_at: String,
    pub closed_at: Option<String>, pub kitchen_sent_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct OrderItem {
    pub id: String, pub order_id: String,
    pub item_id: Option<String>, pub name: String,
    pub sku: Option<String>, pub quantity: i64,
    #[serde(default)]
    pub paid_quantity: i64,
    pub unit_price: f64, pub discount: f64,
    pub status: String, pub notes: Option<String>,
    pub added_at: String, pub dispatched_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct PaymentRecord {
    pub id: String, pub order_id: String,
    pub method: String, pub amount: f64,
    pub reference: Option<String>, pub confirmed_at: String,
}

#[derive(Debug, Serialize)]
pub struct OrderWithItems {
    #[serde(flatten)] pub order: PosOrder,
    pub items: Vec<OrderItem>,
    pub payments: Vec<PaymentRecord>,
}

// ── Orders history & detail (Phase 3) ─────────────────────────────────────────
#[derive(Debug, Default, Clone, Deserialize)]
pub struct ListOrdersQuery {
    pub page: Option<i64>,
    pub limit: Option<i64>,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub status: Option<String>,
    pub payment_status: Option<String>,
    pub table: Option<String>,
    pub staff: Option<String>,
    pub search: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OrderSummaryRow {
    pub id: String,
    pub order_number: String,
    pub opened_at: String,
    pub closed_at: Option<String>,
    pub table_id: Option<String>,
    pub table_name: Option<String>,
    pub customer_id: Option<String>,
    pub customer_name: Option<String>,
    pub customer_phone: Option<String>,
    pub cashier_id: String,
    pub cashier_name: Option<String>,
    pub waitstaff_id: Option<String>,
    pub waitstaff_name: Option<String>,
    pub status: String,
    pub payment_status: String,
    pub total_amount: f64,
    pub discount: f64,
    pub amount_paid: f64,
    pub balance_due: f64,
}

#[derive(Debug, Serialize)]
pub struct OrdersPageResponse {
    pub items: Vec<OrderSummaryRow>,
    pub total: i64,
    pub page: i64,
    pub limit: i64,
    pub total_pages: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PaymentDetailRecord {
    pub id: String,
    pub order_id: String,
    pub method: String,
    pub amount: f64,
    pub reference: Option<String>,
    pub confirmed_by: Option<String>,
    pub confirmed_by_name: Option<String>,
    pub confirmed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrderStatusEvent {
    pub timestamp: String,
    pub event: String,
    pub actor: Option<String>,
    pub details: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct OrderFullDetail {
    #[serde(flatten)]
    pub order: PosOrder,
    pub order_number: String,
    pub cashier_name: Option<String>,
    pub net_amount: f64,
    pub vat_amount: f64,
    pub discount_type: Option<String>,
    pub authorized_by: Option<String>,
    pub authorized_by_name: Option<String>,
    pub amount_paid: f64,
    pub effective_balance: f64,
    pub items: Vec<OrderItem>,
    pub payments: Vec<PaymentDetailRecord>,
    pub status_history: Vec<OrderStatusEvent>,
}

#[derive(Debug, Deserialize)]
pub struct CreateOrderReq {
    pub table_id: Option<String>,
    pub table_name: Option<String>,
    pub guest_count: Option<i64>,
    pub waitstaff_id: Option<String>,
    pub waitstaff_name: Option<String>,
    pub customer_name: Option<String>,
    pub customer_phone: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct AddItemReq {
    pub item_id: Option<String>,
    pub name: String,
    pub sku: Option<String>,
    pub quantity: i64,
    pub unit_price: f64,
    pub notes: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateItemQuantityReq { pub quantity: i64 }

#[derive(Debug, Deserialize)]
pub struct UpdateItemStatusReq {
    pub status: String,   // "new" | "processing" | "dispatched"
}

#[derive(Debug, Clone, Deserialize)]
pub struct ConfirmPaymentReq {
    pub method: String,      // "cash" | "mpesa" | "card"
    pub amount: f64,
    pub reference: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CheckoutReq {
    pub payments: Vec<ConfirmPaymentReq>,
    pub discount: Option<f64>,
    /// Director rate: None | "directors_promo" (100% off) | "directors_discount" (at cost)
    pub discount_type: Option<String>,
    /// User id of the admin/manager authorising a director rate.
    pub authorized_by: Option<String>,
    /// If true and the payments don't cover the total, the shortfall is opened
    /// as a customer tab (order status='tab') instead of being rejected. The
    /// order must already have a customer attached (see AttachCustomerReq).
    pub allow_partial: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct CheckoutResult {
    pub order_id: String,
    pub total: f64,
    pub net_amount: f64,
    pub vat_amount: f64,
    pub paid: f64,
    pub change_due: f64,
    pub balance_due: f64,
    pub status: String,
    pub payments: Vec<PaymentRecord>,
}

// ── Customers / tabs ──────────────────────────────────────────────────────────
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct Customer {
    pub id: String, pub business_id: String, pub name: String,
    pub phone: Option<String>, pub email: Option<String>, pub notes: Option<String>,
    pub created_at: String, pub updated_at: String,
}

#[derive(Debug, Serialize)]
pub struct CustomerWithBalance {
    #[serde(flatten)] pub customer: Customer,
    pub balance_due: f64,
    pub open_tabs: i64,
}

#[derive(Debug, Serialize)]
pub struct CustomerDetail {
    #[serde(flatten)] pub customer: Customer,
    pub balance_due: f64,
    pub orders: Vec<PosOrder>,
}

#[derive(Debug, Deserialize)]
pub struct CreateCustomerReq {
    pub name: String, pub phone: Option<String>, pub email: Option<String>, pub notes: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateCustomerReq {
    pub name: String,
    pub phone: Option<String>,
    pub notes: Option<String>,
}

/// Attach a (possibly new) customer to an order. As the waiter types a name into
/// the search bar, the frontend calls the search endpoint for live suggestions;
/// picking one sends its id here, otherwise just the typed name/phone is sent
/// and a new customer is created on demand.
#[derive(Debug, Deserialize)]
pub struct AttachCustomerReq {
    pub customer_id: Option<String>,
    pub name: String,
    pub phone: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct PayTabReq { pub payments: Vec<ConfirmPaymentReq> }

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SettleItemSelection {
    pub item_id: String,
    pub quantity: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SettleTabReq {
    /// Mode A: select specific items (or partial quantities) to settle.
    /// Mutually exclusive with `custom_amount`.
    pub items: Option<Vec<SettleItemSelection>>,
    /// Mode B: enter a custom amount to settle.
    /// Mutually exclusive with `items`.
    pub custom_amount: Option<f64>,
    /// Optional cash tendered amount when settling selected items with cash.
    pub tendered_amount: Option<f64>,
    /// Payment method: "cash" | "mpesa" | "card"
    pub method: String,
    pub reference: Option<String>,
    /// Client-generated idempotency key to prevent double-submission.
    pub idempotency_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TabDetail {
    #[serde(flatten)]
    pub order: PosOrder,
    pub order_number: String,
    pub customer: Option<Customer>,
    pub cashier_name: Option<String>,
    pub net_amount: f64,
    pub vat_amount: f64,
    pub amount_paid: f64,
    pub items_settled_value: f64,
    pub unallocated_paid_amount: f64,
    pub items: Vec<OrderItem>,
    pub payments: Vec<PaymentDetailRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TabSettlementResult {
    pub order_id: String,
    pub mode: String,
    pub amount_due: f64,
    pub paid_now: f64,
    pub change_due: f64,
    pub balance_due: f64,
    pub status: String,
    pub payment: PaymentDetailRecord,
    pub tab: TabDetail,
}

#[derive(Debug, Deserialize)]
pub struct ApplyDiscountReq { pub discount: f64 }
/// Per-line-item discount, as an absolute KES amount off that line's list total
/// (unit_price × quantity). The frontend converts a percentage into an amount
/// before sending. Setting it to 0 clears the line's discount.
#[derive(Debug, Deserialize)]
pub struct SetItemDiscountReq { pub discount: f64 }
#[derive(Debug, Deserialize)]
pub struct UpdateWaitstaffReq { pub waitstaff_id: String, pub waitstaff_name: String }
#[derive(Debug, Deserialize)]
pub struct SendToKitchenReq { pub notes: Option<String> }

#[derive(Debug, Deserialize)]
pub struct InitiateMpesaStkReq {
    pub phone: String,
    pub amount: Option<f64>,
    pub account_reference: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct MpesaStkResult {
    pub order_id: String,
    pub checkout_request_id: String,
    pub merchant_request_id: String,
    pub phone: String,
    pub amount: f64,
    pub shortcode: String,
    pub status: String,
    pub message: String,
}

// ── Refund / Transaction Reversal Requests (v3.1.0) ──────────────────────────
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct RefundRequestRow {
    pub id: String,
    pub business_id: String,
    pub order_id: String,
    pub payment_id: Option<String>,
    pub request_type: String,
    pub amount: f64,
    pub refund_method: String,
    pub reason: String,
    pub restock_items: i64,
    pub status: String,
    pub requested_by: String,
    pub requested_by_name: Option<String>,
    pub requested_at: String,
    pub reviewed_by: Option<String>,
    pub reviewed_by_name: Option<String>,
    pub reviewed_at: Option<String>,
    pub review_notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RefundRequestView {
    #[serde(flatten)]
    pub request: RefundRequestRow,
    pub order_number: String,
    pub table_name: Option<String>,
    pub customer_name: Option<String>,
    pub order_total: f64,
    pub order_status: String,
    pub order_refunded_amount: f64,
}

#[derive(Debug, Serialize)]
pub struct RefundRequestsListResponse {
    pub items: Vec<RefundRequestView>,
    pub pending_count: i64,
    pub approved_total: f64,
}

#[derive(Debug, Default, Deserialize)]
pub struct ListRefundRequestsQuery {
    pub status: Option<String>,
    pub order_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateRefundRequestReq {
    pub order_id: String,
    pub payment_id: Option<String>,
    /// 'refund' | 'partial_refund' | 'reversal' | 'void_paid' | 'adjustment'
    pub request_type: String,
    pub amount: f64,
    /// 'cash' | 'mpesa' | 'card' | 'tab_credit'
    pub refund_method: Option<String>,
    pub reason: String,
    pub restock_items: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
pub struct ReviewRefundRequestReq {
    pub review_notes: Option<String>,
}
