use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct RevenueSummary {
    pub period: String, pub gross_sales: f64, pub net_sales: f64,
    pub orders_count: i64, pub refunds: f64, pub discounts: f64,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct ProductPerformance {
    pub item_id: Option<String>, pub name: String, pub sku: String,
    pub category_name: Option<String>,
    pub items_sold: i64, pub net_sales: f64, pub orders_count: i64,
}

#[derive(Debug, Serialize)]
pub struct CategoryPerformance {
    pub category_id: Option<String>, pub category_name: String,
    pub items_sold: i64, pub net_sales: f64, pub orders_count: i64,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct StaffPerformance {
    pub staff_name: String,
    pub orders_count: i64,
    pub net_sales: f64,
    pub avg_order_value: f64,
    pub items_sold: i64,
    pub total_guests: i64,
}

#[derive(Debug, Deserialize)]
pub struct AnalyticsQuery {
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub compare_period: Option<String>,
    pub category_id: Option<String>,
    pub product_id: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct RevenueReport {
    pub summary: Vec<RevenueSummary>,
    pub totals: RevenueTotals,
    pub comparison: Option<Vec<RevenueSummary>>,
}

#[derive(Debug, Serialize)]
pub struct RevenueTotals {
    pub gross_sales: f64, pub net_sales: f64, pub total_orders: i64,
    pub average_order_value: f64, pub total_discounts: f64,
    pub period_start: String, pub period_end: String,
}

#[derive(Debug, Serialize)]
pub struct ProductReport {
    pub items: Vec<ProductPerformance>,
    pub total_items_sold: i64, pub total_net_sales: f64, pub total_orders: i64,
}

#[derive(Debug, Serialize)]
pub struct CategoryReport {
    pub categories: Vec<CategoryPerformance>,
    pub total_net_sales: f64, pub total_items_sold: i64,
}

#[derive(Debug, Serialize)]
pub struct StaffReport {
    pub staff: Vec<StaffPerformance>,
    pub total_net_sales: f64, pub total_orders: i64,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct TableResponseMetric {
    pub table_number: i32,
    pub total_requests: i64,
    pub call_waiter_count: i64,
    pub request_bill_count: i64,
    pub avg_response_seconds: Option<f64>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct PeakHourMetric {
    pub hour: String,
    pub requests_count: i64,
}

#[derive(Debug, Serialize)]
pub struct ServiceRequestsAnalyticsReport {
    pub total_requests: i64,
    pub call_waiter_count: i64,
    pub request_bill_count: i64,
    pub avg_response_seconds: Option<f64>,
    pub per_table: Vec<TableResponseMetric>,
    pub peak_hours: Vec<PeakHourMetric>,
}

// ── Executive Insights Dashboard (v3.1.0) ────────────────────────────────────
#[derive(Debug, Serialize)]
pub struct ExecutiveKpis {
    pub period_start: String,
    pub period_end: String,
    pub gross_sales: f64,
    pub net_sales: f64,
    pub estimated_cogs: f64,
    pub gross_profit: f64,
    pub gross_margin_pct: f64,
    pub total_orders: i64,
    pub average_order_value: f64,
    pub total_guests: i64,
    pub revenue_per_guest: f64,
    pub total_discounts: f64,
    pub discount_rate_pct: f64,
    pub total_refunds: f64,
    pub refund_count: i64,
    pub refund_rate_pct: f64,
    pub open_tabs_balance: f64,
    pub open_tabs_count: i64,
    pub prev_net_sales: f64,
    pub revenue_growth_pct: Option<f64>,
    pub prev_orders: i64,
    pub orders_growth_pct: Option<f64>,
    pub prev_aov: f64,
    pub aov_growth_pct: Option<f64>,
}

#[derive(Debug, Serialize)]
pub struct ExecutiveDailyPoint {
    pub date: String,
    pub gross_sales: f64,
    pub net_sales: f64,
    pub estimated_cogs: f64,
    pub gross_profit: f64,
    pub discounts: f64,
    pub refunds: f64,
    pub orders_count: i64,
}

#[derive(Debug, Serialize)]
pub struct HourlyDemandPoint {
    pub hour: String,
    pub sales: f64,
    pub orders_count: i64,
    pub avg_order_value: f64,
}

#[derive(Debug, Serialize)]
pub struct WeekdayDemandPoint {
    pub day_index: i64,
    pub day_name: String,
    pub sales: f64,
    pub orders_count: i64,
    pub avg_order_value: f64,
}

#[derive(Debug, Serialize)]
pub struct CategoryProfitability {
    pub category_name: String,
    pub items_sold: i64,
    pub net_sales: f64,
    pub estimated_cogs: f64,
    pub gross_profit: f64,
    pub margin_pct: f64,
    pub revenue_share_pct: f64,
    pub orders_count: i64,
}

#[derive(Debug, Serialize)]
pub struct MenuEngineeringItem {
    pub name: String,
    pub category_name: String,
    pub items_sold: i64,
    pub net_sales: f64,
    pub estimated_cogs: f64,
    pub total_profit: f64,
    pub unit_margin: f64,
    pub margin_pct: f64,
    /// Hospitality BCG Matrix: "star" | "plowhorse" | "puzzle" | "dog"
    pub classification: String,
}

#[derive(Debug, Serialize)]
pub struct PaymentMixRow {
    pub method: String,
    pub total_amount: f64,
    pub transactions_count: i64,
    pub share_pct: f64,
    pub avg_ticket: f64,
}

#[derive(Debug, Serialize)]
pub struct ExecutiveStaffMetric {
    pub staff_name: String,
    pub orders_count: i64,
    pub net_sales: f64,
    pub avg_order_value: f64,
    pub items_sold: i64,
    pub total_guests: i64,
    pub revenue_per_guest: f64,
    pub revenue_share_pct: f64,
    pub discounts_given: f64,
}

#[derive(Debug, Serialize)]
pub struct RiskLeakageSummary {
    pub voided_orders_count: i64,
    pub voided_orders_value: f64,
    pub spoilage_events: i64,
    pub spoilage_value: f64,
    pub pending_refunds_count: i64,
    pub pending_refunds_value: f64,
    pub approved_refunds_count: i64,
    pub approved_refunds_value: f64,
    pub low_stock_count: i64,
    pub expiring_soon_batches_count: i64,
    pub avg_qr_response_seconds: Option<f64>,
}

#[derive(Debug, Serialize)]
pub struct ExecutiveInsightsReport {
    pub kpis: ExecutiveKpis,
    pub daily_trend: Vec<ExecutiveDailyPoint>,
    pub hourly_heatmap: Vec<HourlyDemandPoint>,
    pub weekday_pattern: Vec<WeekdayDemandPoint>,
    pub category_profitability: Vec<CategoryProfitability>,
    pub menu_engineering: Vec<MenuEngineeringItem>,
    pub payment_mix: Vec<PaymentMixRow>,
    pub staff_leaderboard: Vec<ExecutiveStaffMetric>,
    pub risk_radar: RiskLeakageSummary,
    pub executive_takeaways: Vec<String>,
}
