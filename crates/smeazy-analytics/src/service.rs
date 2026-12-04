use sqlx::SqlitePool;
use smeazy_common::ApiError;
use super::models::*;

pub struct AnalyticsService { pub db: SqlitePool }

impl AnalyticsService {
    pub fn new(db: SqlitePool) -> Self { Self { db } }

    fn date_range(q: &AnalyticsQuery) -> (String, String) {
        let end = q.end_date.clone().unwrap_or_else(|| chrono::Local::now().format("%Y-%m-%d").to_string());
        let start = q.start_date.clone().unwrap_or_else(|| {
            (chrono::Local::now() - chrono::Duration::days(30)).format("%Y-%m-%d").to_string()
        });
        (start, end)
    }

    pub async fn revenue_report(&self, business_id: &str, q: &AnalyticsQuery) -> Result<RevenueReport, ApiError> {
        let (start, end) = Self::date_range(q);
        let summary = sqlx::query_as::<_, RevenueSummary>(
            "SELECT DATE(opened_at) as period,
             COALESCE(SUM(total_amount + discount), 0) as gross_sales,
             COALESCE(SUM(total_amount - COALESCE(refunded_amount, 0)), 0) as net_sales,
             COUNT(*) as orders_count,
             COALESCE(SUM(COALESCE(refunded_amount, 0)), 0) as refunds,
             COALESCE(SUM(discount), 0) as discounts
             FROM pos_orders WHERE business_id=? AND status IN ('paid','refunded')
             AND DATE(opened_at) BETWEEN ? AND ?
             GROUP BY DATE(opened_at) ORDER BY period")
            .bind(business_id).bind(&start).bind(&end)
            .fetch_all(&self.db).await.map_err(ApiError::from)?;

        let totals_row: (f64, f64, i64, f64) = sqlx::query_as(
            "SELECT COALESCE(SUM(total_amount+discount),0), COALESCE(SUM(total_amount - COALESCE(refunded_amount, 0)),0), COUNT(*), COALESCE(SUM(discount),0)
             FROM pos_orders WHERE business_id=? AND status IN ('paid','refunded') AND DATE(opened_at) BETWEEN ? AND ?")
            .bind(business_id).bind(&start).bind(&end)
            .fetch_one(&self.db).await.map_err(ApiError::from)?;

        let total_orders = totals_row.2;
        let totals = RevenueTotals {
            gross_sales: totals_row.0, net_sales: totals_row.1,
            total_orders, total_discounts: totals_row.3,
            average_order_value: if total_orders > 0 { totals_row.1 / total_orders as f64 } else { 0.0 },
            period_start: start.clone(), period_end: end.clone(),
        };

        let comparison = if let Some(ref mode) = q.compare_period {
            let (cstart, cend) = if mode == "previous_year" {
                (format!("{}-{}", start[..4].parse::<i32>().unwrap_or(2025)-1, &start[5..]),
                 format!("{}-{}", end[..4].parse::<i32>().unwrap_or(2026)-1, &end[5..]))
            } else {
                let days = (chrono::NaiveDate::parse_from_str(&end, "%Y-%m-%d").unwrap_or_default()
                    - chrono::NaiveDate::parse_from_str(&start, "%Y-%m-%d").unwrap_or_default()).num_days();
                let cs = chrono::NaiveDate::parse_from_str(&start, "%Y-%m-%d")
                    .map(|d| d - chrono::Duration::days(days+1)).unwrap_or_default();
                let ce = chrono::NaiveDate::parse_from_str(&start, "%Y-%m-%d")
                    .map(|d| d - chrono::Duration::days(1)).unwrap_or_default();
                (cs.format("%Y-%m-%d").to_string(), ce.format("%Y-%m-%d").to_string())
            };
            Some(sqlx::query_as::<_, RevenueSummary>(
                "SELECT DATE(opened_at) as period, COALESCE(SUM(total_amount+discount),0) as gross_sales, COALESCE(SUM(total_amount),0) as net_sales, COUNT(*) as orders_count, 0.0 as refunds, COALESCE(SUM(discount),0) as discounts FROM pos_orders WHERE business_id=? AND status='paid' AND DATE(opened_at) BETWEEN ? AND ? GROUP BY DATE(opened_at) ORDER BY period")
                .bind(business_id).bind(&cstart).bind(&cend)
                .fetch_all(&self.db).await.map_err(ApiError::from)?)
        } else { None };

        Ok(RevenueReport { summary, totals, comparison })
    }

    pub async fn product_report(&self, business_id: &str, q: &AnalyticsQuery) -> Result<ProductReport, ApiError> {
        let (start, end) = Self::date_range(q);
        let items = sqlx::query_as::<_, ProductPerformance>(
            "SELECT oi.item_id, oi.name, COALESCE(oi.sku,'') as sku,
             c.name as category_name,
             CAST(SUM(oi.quantity) AS INTEGER) as items_sold,
             COALESCE(SUM(oi.quantity * oi.unit_price - oi.discount), 0) as net_sales,
             COUNT(DISTINCT oi.order_id) as orders_count
             FROM pos_order_items oi
             JOIN pos_orders o ON o.id = oi.order_id
             LEFT JOIN inventory_items inv ON inv.id = oi.item_id
             LEFT JOIN product_categories c ON c.id = inv.category_id
             WHERE o.business_id=? AND o.status='paid'
             AND DATE(o.opened_at) BETWEEN ? AND ?
             GROUP BY oi.name ORDER BY items_sold DESC LIMIT ? OFFSET ?")
            .bind(business_id).bind(&start).bind(&end)
            .bind(q.limit.unwrap_or(100)).bind(q.offset.unwrap_or(0))
            .fetch_all(&self.db).await.map_err(ApiError::from)?;

        let (total_sold, total_sales, total_orders): (i64, f64, i64) = sqlx::query_as(
            "SELECT CAST(COALESCE(SUM(oi.quantity),0) AS INTEGER), COALESCE(SUM(oi.quantity*oi.unit_price-oi.discount),0), COUNT(DISTINCT oi.order_id) FROM pos_order_items oi JOIN pos_orders o ON o.id=oi.order_id WHERE o.business_id=? AND o.status='paid' AND DATE(o.opened_at) BETWEEN ? AND ?")
            .bind(business_id).bind(&start).bind(&end)
            .fetch_one(&self.db).await.map_err(ApiError::from)?;

        Ok(ProductReport { items, total_items_sold: total_sold, total_net_sales: total_sales, total_orders })
    }

    pub async fn category_report(&self, business_id: &str, q: &AnalyticsQuery) -> Result<CategoryReport, ApiError> {
        let (start, end) = Self::date_range(q);
        let rows = sqlx::query_as::<_, (Option<String>, String, i64, f64, i64)>(
            "SELECT inv.category_id, COALESCE(c.name,'Uncategorized'),
             CAST(SUM(oi.quantity) AS INTEGER),
             COALESCE(SUM(oi.quantity*oi.unit_price-oi.discount),0),
             COUNT(DISTINCT oi.order_id)
             FROM pos_order_items oi
             JOIN pos_orders o ON o.id=oi.order_id
             LEFT JOIN inventory_items inv ON inv.id=oi.item_id
             LEFT JOIN product_categories c ON c.id=inv.category_id
             WHERE o.business_id=? AND o.status='paid' AND DATE(o.opened_at) BETWEEN ? AND ?
             GROUP BY inv.category_id ORDER BY 4 DESC")
            .bind(business_id).bind(&start).bind(&end)
            .fetch_all(&self.db).await.map_err(ApiError::from)?;

        let cats: Vec<CategoryPerformance> = rows.into_iter().map(|(id, name, sold, sales, orders)| CategoryPerformance {
            category_id: id, category_name: name, items_sold: sold, net_sales: sales, orders_count: orders,
        }).collect();
        let total_sales = cats.iter().map(|c| c.net_sales).sum();
        let total_sold = cats.iter().map(|c| c.items_sold).sum();
        Ok(CategoryReport { categories: cats, total_net_sales: total_sales, total_items_sold: total_sold })
    }

    /// Staff performance — sales attributed to assigned waitstaff
    pub async fn staff_report(&self, business_id: &str, q: &AnalyticsQuery) -> Result<StaffReport, ApiError> {
        let (start, end) = Self::date_range(q);
        let staff = sqlx::query_as::<_, StaffPerformance>(
            "SELECT COALESCE(o.waitstaff_name,'Unassigned') as staff_name,
             COUNT(DISTINCT o.id) as orders_count,
             COALESCE(SUM(o.total_amount),0) as net_sales,
             COALESCE(AVG(o.total_amount),0) as avg_order_value,
             CAST(COALESCE((SELECT SUM(oi.quantity) FROM pos_order_items oi WHERE oi.order_id IN
               (SELECT id FROM pos_orders o2 WHERE o2.business_id=o.business_id AND COALESCE(o2.waitstaff_name,'Unassigned')=COALESCE(o.waitstaff_name,'Unassigned') AND o2.status='paid' AND DATE(o2.opened_at) BETWEEN ? AND ?)
             ),0) AS INTEGER) as items_sold,
             CAST(COALESCE(SUM(o.guest_count),0) AS INTEGER) as total_guests
             FROM pos_orders o
             WHERE o.business_id=? AND o.status='paid' AND DATE(o.opened_at) BETWEEN ? AND ?
             GROUP BY COALESCE(o.waitstaff_name,'Unassigned')
             ORDER BY net_sales DESC")
            .bind(&start).bind(&end)
            .bind(business_id).bind(&start).bind(&end)
            .fetch_all(&self.db).await.map_err(ApiError::from)?;

        let total_net_sales = staff.iter().map(|s| s.net_sales).sum();
        let total_orders = staff.iter().map(|s| s.orders_count).sum();
        Ok(StaffReport { staff, total_net_sales, total_orders })
    }

    // ── CSV exports ─────────────────────────────────────────────────────────
    pub async fn export_revenue_csv(&self, business_id: &str, q: &AnalyticsQuery) -> Result<String, ApiError> {
        let report = self.revenue_report(business_id, q).await?;
        let mut wtr = csv::Writer::from_writer(Vec::new());
        wtr.write_record(&["date","gross_sales","net_sales","orders","discounts"]).ok();
        for row in &report.summary {
            let r: Vec<String> = vec![row.period.clone(), row.gross_sales.to_string(), row.net_sales.to_string(), row.orders_count.to_string(), row.discounts.to_string()];
            wtr.write_record(&r).ok();
        }
        String::from_utf8(wtr.into_inner().unwrap_or_default()).map_err(|e| ApiError::internal(e.to_string()))
    }

    pub async fn export_products_csv(&self, business_id: &str, q: &AnalyticsQuery) -> Result<String, ApiError> {
        let report = self.product_report(business_id, q).await?;
        let mut wtr = csv::Writer::from_writer(Vec::new());
        wtr.write_record(&["product","sku","category","items_sold","net_sales_kes","orders"]).ok();
        for p in &report.items {
            let r: Vec<String> = vec![p.name.clone(), p.sku.clone(), p.category_name.clone().unwrap_or_default(), p.items_sold.to_string(), p.net_sales.to_string(), p.orders_count.to_string()];
            wtr.write_record(&r).ok();
        }
        String::from_utf8(wtr.into_inner().unwrap_or_default()).map_err(|e| ApiError::internal(e.to_string()))
    }

    pub async fn export_categories_csv(&self, business_id: &str, q: &AnalyticsQuery) -> Result<String, ApiError> {
        let report = self.category_report(business_id, q).await?;
        let mut wtr = csv::Writer::from_writer(Vec::new());
        wtr.write_record(&["category","items_sold","net_sales_kes","orders"]).ok();
        for c in &report.categories {
            let r: Vec<String> = vec![c.category_name.clone(), c.items_sold.to_string(), c.net_sales.to_string(), c.orders_count.to_string()];
            wtr.write_record(&r).ok();
        }
        String::from_utf8(wtr.into_inner().unwrap_or_default()).map_err(|e| ApiError::internal(e.to_string()))
    }

    pub async fn export_staff_csv(&self, business_id: &str, q: &AnalyticsQuery) -> Result<String, ApiError> {
        let report = self.staff_report(business_id, q).await?;
        let mut wtr = csv::Writer::from_writer(Vec::new());
        wtr.write_record(&["staff","orders","net_sales_kes","avg_order_kes","items_sold","guests_served"]).ok();
        for s in &report.staff {
            let r: Vec<String> = vec![s.staff_name.clone(), s.orders_count.to_string(), s.net_sales.to_string(), format!("{:.2}", s.avg_order_value), s.items_sold.to_string(), s.total_guests.to_string()];
            wtr.write_record(&r).ok();
        }
        String::from_utf8(wtr.into_inner().unwrap_or_default()).map_err(|e| ApiError::internal(e.to_string()))
    }

    pub async fn service_requests_report(&self, _business_id: &str, q: &AnalyticsQuery) -> Result<ServiceRequestsAnalyticsReport, ApiError> {
        let (start, end) = Self::date_range(q);
        let totals: (i64, i64, i64, Option<f64>) = sqlx::query_as(
            "SELECT
                COUNT(*) as total_requests,
                CAST(COALESCE(SUM(CASE WHEN request_type='CALL_WAITER' THEN 1 ELSE 0 END), 0) AS INTEGER) as call_waiter_count,
                CAST(COALESCE(SUM(CASE WHEN request_type='REQUEST_BILL' THEN 1 ELSE 0 END), 0) AS INTEGER) as request_bill_count,
                AVG(CAST(response_time_seconds AS REAL)) as avg_response_seconds
             FROM table_service_requests
             WHERE SUBSTR(created_at, 1, 10) BETWEEN ? AND ?",
        )
        .bind(&start)
        .bind(&end)
        .fetch_one(&self.db)
        .await
        .map_err(ApiError::from)?;

        let per_table = sqlx::query_as::<_, TableResponseMetric>(
            "SELECT
                table_number,
                COUNT(*) as total_requests,
                CAST(COALESCE(SUM(CASE WHEN request_type='CALL_WAITER' THEN 1 ELSE 0 END), 0) AS INTEGER) as call_waiter_count,
                CAST(COALESCE(SUM(CASE WHEN request_type='REQUEST_BILL' THEN 1 ELSE 0 END), 0) AS INTEGER) as request_bill_count,
                AVG(CAST(response_time_seconds AS REAL)) as avg_response_seconds
             FROM table_service_requests
             WHERE SUBSTR(created_at, 1, 10) BETWEEN ? AND ?
             GROUP BY table_number
             ORDER BY total_requests DESC, table_number ASC",
        )
        .bind(&start)
        .bind(&end)
        .fetch_all(&self.db)
        .await
        .map_err(ApiError::from)?;

        let peak_hours = sqlx::query_as::<_, PeakHourMetric>(
            "SELECT
                COALESCE(STRFTIME('%H:00', created_at), SUBSTR(created_at, 12, 2) || ':00') as hour,
                COUNT(*) as requests_count
             FROM table_service_requests
             WHERE SUBSTR(created_at, 1, 10) BETWEEN ? AND ?
             GROUP BY hour
             ORDER BY hour ASC",
        )
        .bind(&start)
        .bind(&end)
        .fetch_all(&self.db)
        .await
        .map_err(ApiError::from)?;

        Ok(ServiceRequestsAnalyticsReport {
            total_requests: totals.0,
            call_waiter_count: totals.1,
            request_bill_count: totals.2,
            avg_response_seconds: totals.3,
            per_table,
            peak_hours,
        })
    }

    // ── Executive Insights Engine (v3.1.0) ───────────────────────────────────
    pub async fn executive_insights(&self, business_id: &str, q: &AnalyticsQuery) -> Result<ExecutiveInsightsReport, ApiError> {
        let (start, end) = Self::date_range(q);
        let r2 = smeazy_common::round_money;

        // Previous comparison window of equal duration
        let start_nd = chrono::NaiveDate::parse_from_str(&start, "%Y-%m-%d").unwrap_or_else(|_| chrono::Local::now().date_naive() - chrono::Duration::days(30));
        let end_nd = chrono::NaiveDate::parse_from_str(&end, "%Y-%m-%d").unwrap_or_else(|_| chrono::Local::now().date_naive());
        let span_days = (end_nd - start_nd).num_days().max(0);
        let prev_end = (start_nd - chrono::Duration::days(1)).format("%Y-%m-%d").to_string();
        let prev_start = (start_nd - chrono::Duration::days(span_days + 1)).format("%Y-%m-%d").to_string();

        // 1. Core current period totals
        let (gross_sales, net_sales, total_orders, total_discounts, total_refunds, total_guests): (f64, f64, i64, f64, f64, i64) = sqlx::query_as(
            "SELECT
                COALESCE(SUM(total_amount + discount), 0.0),
                COALESCE(SUM(total_amount - COALESCE(refunded_amount, 0.0)), 0.0),
                COUNT(*),
                COALESCE(SUM(discount), 0.0),
                COALESCE(SUM(COALESCE(refunded_amount, 0.0)), 0.0),
                CAST(COALESCE(SUM(guest_count), 0) AS INTEGER)
             FROM pos_orders
             WHERE business_id=? AND status IN ('paid','refunded') AND DATE(opened_at) BETWEEN ? AND ?",
        )
        .bind(business_id).bind(&start).bind(&end)
        .fetch_one(&self.db).await.map_err(ApiError::from)?;

        let estimated_cogs: f64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(oi.quantity * COALESCE(inv.cost_price, 0.0)), 0.0)
             FROM pos_order_items oi
             JOIN pos_orders o ON o.id = oi.order_id
             LEFT JOIN inventory_items inv ON inv.id = oi.item_id
             WHERE o.business_id=? AND o.status IN ('paid','refunded') AND DATE(o.opened_at) BETWEEN ? AND ?",
        )
        .bind(business_id).bind(&start).bind(&end)
        .fetch_one(&self.db).await.unwrap_or(0.0);

        let (prev_net_sales, prev_orders): (f64, i64) = sqlx::query_as(
            "SELECT COALESCE(SUM(total_amount - COALESCE(refunded_amount, 0.0)), 0.0), COUNT(*)
             FROM pos_orders
             WHERE business_id=? AND status IN ('paid','refunded') AND DATE(opened_at) BETWEEN ? AND ?",
        )
        .bind(business_id).bind(&prev_start).bind(&prev_end)
        .fetch_one(&self.db).await.unwrap_or((0.0, 0));

        let (open_tabs_balance, open_tabs_count): (f64, i64) = sqlx::query_as(
            "SELECT COALESCE(SUM(balance_due), 0.0), COUNT(*)
             FROM pos_orders WHERE business_id=? AND status='tab' AND balance_due > 0.01",
        )
        .bind(business_id).fetch_one(&self.db).await.unwrap_or((0.0, 0));

        let refund_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM refund_requests
             WHERE business_id=? AND status='approved' AND DATE(COALESCE(reviewed_at, requested_at)) BETWEEN ? AND ?",
        )
        .bind(business_id).bind(&start).bind(&end)
        .fetch_one(&self.db).await.unwrap_or(0);

        let gross_profit = r2(net_sales - estimated_cogs);
        let gross_margin_pct = if net_sales > 0.01 { r2((gross_profit / net_sales) * 100.0) } else { 0.0 };
        let aov = if total_orders > 0 { r2(net_sales / total_orders as f64) } else { 0.0 };
        let prev_aov = if prev_orders > 0 { r2(prev_net_sales / prev_orders as f64) } else { 0.0 };
        let revenue_per_guest = if total_guests > 0 { r2(net_sales / total_guests as f64) } else { 0.0 };
        let discount_rate_pct = if gross_sales > 0.01 { r2((total_discounts / gross_sales) * 100.0) } else { 0.0 };
        let refund_rate_pct = if gross_sales > 0.01 { r2((total_refunds / gross_sales) * 100.0) } else { 0.0 };
        let pct_delta = |cur: f64, prev: f64| -> Option<f64> {
            if prev > 0.01 { Some(r2(((cur - prev) / prev) * 100.0)) } else { None }
        };

        let kpis = ExecutiveKpis {
            period_start: start.clone(),
            period_end: end.clone(),
            gross_sales: r2(gross_sales),
            net_sales: r2(net_sales),
            estimated_cogs: r2(estimated_cogs),
            gross_profit,
            gross_margin_pct,
            total_orders,
            average_order_value: aov,
            total_guests,
            revenue_per_guest,
            total_discounts: r2(total_discounts),
            discount_rate_pct,
            total_refunds: r2(total_refunds),
            refund_count,
            refund_rate_pct,
            open_tabs_balance: r2(open_tabs_balance),
            open_tabs_count,
            prev_net_sales: r2(prev_net_sales),
            revenue_growth_pct: pct_delta(net_sales, prev_net_sales),
            prev_orders,
            orders_growth_pct: pct_delta(total_orders as f64, prev_orders as f64),
            prev_aov,
            aov_growth_pct: pct_delta(aov, prev_aov),
        };

        // 2. Daily trend with COGS & gross profit
        let daily_rows: Vec<(String, f64, f64, f64, f64, i64)> = sqlx::query_as(
            "SELECT
                DATE(opened_at) as d,
                COALESCE(SUM(total_amount + discount), 0.0),
                COALESCE(SUM(total_amount - COALESCE(refunded_amount, 0.0)), 0.0),
                COALESCE(SUM(discount), 0.0),
                COALESCE(SUM(COALESCE(refunded_amount, 0.0)), 0.0),
                COUNT(*)
             FROM pos_orders
             WHERE business_id=? AND status IN ('paid','refunded') AND DATE(opened_at) BETWEEN ? AND ?
             GROUP BY DATE(opened_at) ORDER BY d ASC",
        )
        .bind(business_id).bind(&start).bind(&end)
        .fetch_all(&self.db).await.map_err(ApiError::from)?;

        let daily_cogs_rows: Vec<(String, f64)> = sqlx::query_as(
            "SELECT DATE(o.opened_at) as d, COALESCE(SUM(oi.quantity * COALESCE(inv.cost_price, 0.0)), 0.0)
             FROM pos_order_items oi
             JOIN pos_orders o ON o.id = oi.order_id
             LEFT JOIN inventory_items inv ON inv.id = oi.item_id
             WHERE o.business_id=? AND o.status IN ('paid','refunded') AND DATE(o.opened_at) BETWEEN ? AND ?
             GROUP BY DATE(o.opened_at)",
        )
        .bind(business_id).bind(&start).bind(&end)
        .fetch_all(&self.db).await.unwrap_or_default();
        let cogs_by_day: std::collections::HashMap<String, f64> = daily_cogs_rows.into_iter().collect();

        let daily_trend: Vec<ExecutiveDailyPoint> = daily_rows.into_iter().map(|(date, gs, ns, disc, refu, cnt)| {
            let cogs = r2(*cogs_by_day.get(&date).unwrap_or(&0.0));
            ExecutiveDailyPoint {
                date,
                gross_sales: r2(gs),
                net_sales: r2(ns),
                estimated_cogs: cogs,
                gross_profit: r2(ns - cogs),
                discounts: r2(disc),
                refunds: r2(refu),
                orders_count: cnt,
            }
        }).collect();

        // 3. Hourly trading heatmap (convert SQLite UTC timestamp to localtime!)
        let hourly_rows: Vec<(String, f64, i64)> = sqlx::query_as(
            "SELECT
                STRFTIME('%H:00', opened_at, 'localtime') as hr,
                COALESCE(SUM(total_amount - COALESCE(refunded_amount, 0.0)), 0.0),
                COUNT(*)
             FROM pos_orders
             WHERE business_id=? AND status IN ('paid','refunded') AND DATE(opened_at) BETWEEN ? AND ?
             GROUP BY hr ORDER BY hr ASC",
        )
        .bind(business_id).bind(&start).bind(&end)
        .fetch_all(&self.db).await.unwrap_or_default();
        let hourly_heatmap: Vec<HourlyDemandPoint> = hourly_rows.into_iter().map(|(hour, sales, orders_count)| {
            HourlyDemandPoint {
                hour,
                sales: r2(sales),
                orders_count,
                avg_order_value: if orders_count > 0 { r2(sales / orders_count as f64) } else { 0.0 },
            }
        }).collect();

        // 4. Day-of-week trading pattern (0=Sun..6=Sat -> Mon..Sun)
        let dow_rows: Vec<(i64, f64, i64)> = sqlx::query_as(
            "SELECT
                CAST(STRFTIME('%w', opened_at, 'localtime') AS INTEGER) as dow,
                COALESCE(SUM(total_amount - COALESCE(refunded_amount, 0.0)), 0.0),
                COUNT(*)
             FROM pos_orders
             WHERE business_id=? AND status IN ('paid','refunded') AND DATE(opened_at) BETWEEN ? AND ?
             GROUP BY dow",
        )
        .bind(business_id).bind(&start).bind(&end)
        .fetch_all(&self.db).await.unwrap_or_default();
        let dow_map: std::collections::HashMap<i64, (f64, i64)> = dow_rows.into_iter().map(|(d, s, c)| (d, (s, c))).collect();
        let day_order = [(1, "Mon"), (2, "Tue"), (3, "Wed"), (4, "Thu"), (5, "Fri"), (6, "Sat"), (0, "Sun")];
        let weekday_pattern: Vec<WeekdayDemandPoint> = day_order.iter().map(|(idx, name)| {
            let (s, c) = dow_map.get(idx).copied().unwrap_or((0.0, 0));
            WeekdayDemandPoint {
                day_index: *idx,
                day_name: (*name).to_string(),
                sales: r2(s),
                orders_count: c,
                avg_order_value: if c > 0 { r2(s / c as f64) } else { 0.0 },
            }
        }).collect();

        // 5. Category profitability & revenue share
        let cat_rows: Vec<(String, i64, f64, f64, i64)> = sqlx::query_as(
            "SELECT
                COALESCE(c.name, 'Uncategorized'),
                CAST(COALESCE(SUM(oi.quantity), 0) AS INTEGER),
                COALESCE(SUM(oi.quantity * oi.unit_price - oi.discount), 0.0),
                COALESCE(SUM(oi.quantity * COALESCE(inv.cost_price, 0.0)), 0.0),
                COUNT(DISTINCT oi.order_id)
             FROM pos_order_items oi
             JOIN pos_orders o ON o.id = oi.order_id
             LEFT JOIN inventory_items inv ON inv.id = oi.item_id
             LEFT JOIN product_categories c ON c.id = inv.category_id
             WHERE o.business_id=? AND o.status IN ('paid','refunded') AND DATE(o.opened_at) BETWEEN ? AND ?
             GROUP BY COALESCE(c.name, 'Uncategorized')
             ORDER BY 3 DESC",
        )
        .bind(business_id).bind(&start).bind(&end)
        .fetch_all(&self.db).await.unwrap_or_default();
        let cat_total_rev: f64 = cat_rows.iter().map(|r| r.2).sum();
        let category_profitability: Vec<CategoryProfitability> = cat_rows.into_iter().map(|(name, sold, sales, cogs, orders)| {
            let gp = r2(sales - cogs);
            CategoryProfitability {
                category_name: name,
                items_sold: sold,
                net_sales: r2(sales),
                estimated_cogs: r2(cogs),
                gross_profit: gp,
                margin_pct: if sales > 0.01 { r2((gp / sales) * 100.0) } else { 0.0 },
                revenue_share_pct: if cat_total_rev > 0.01 { r2((sales / cat_total_rev) * 100.0) } else { 0.0 },
                orders_count: orders,
            }
        }).collect();

        // 6. Menu Engineering BCG Matrix (Stars, Plowhorses, Puzzles, Dogs)
        let prod_rows: Vec<(String, String, i64, f64, f64)> = sqlx::query_as(
            "SELECT
                oi.name,
                COALESCE(c.name, 'Uncategorized'),
                CAST(COALESCE(SUM(oi.quantity), 0) AS INTEGER),
                COALESCE(SUM(oi.quantity * oi.unit_price - oi.discount), 0.0),
                COALESCE(SUM(oi.quantity * COALESCE(inv.cost_price, 0.0)), 0.0)
             FROM pos_order_items oi
             JOIN pos_orders o ON o.id = oi.order_id
             LEFT JOIN inventory_items inv ON inv.id = oi.item_id
             LEFT JOIN product_categories c ON c.id = inv.category_id
             WHERE o.business_id=? AND o.status IN ('paid','refunded') AND DATE(o.opened_at) BETWEEN ? AND ?
             GROUP BY oi.name
             ORDER BY 4 DESC LIMIT 60",
        )
        .bind(business_id).bind(&start).bind(&end)
        .fetch_all(&self.db).await.unwrap_or_default();

        let avg_qty = if !prod_rows.is_empty() {
            prod_rows.iter().map(|p| p.2 as f64).sum::<f64>() / prod_rows.len() as f64
        } else { 0.0 };
        let avg_unit_margin = if !prod_rows.is_empty() {
            prod_rows.iter().map(|p| if p.2 > 0 { (p.3 - p.4) / p.2 as f64 } else { 0.0 }).sum::<f64>() / prod_rows.len() as f64
        } else { 0.0 };

        let menu_engineering: Vec<MenuEngineeringItem> = prod_rows.into_iter().map(|(name, cat, sold, sales, cogs)| {
            let profit = r2(sales - cogs);
            let unit_margin = if sold > 0 { r2(profit / sold as f64) } else { 0.0 };
            let margin_pct = if sales > 0.01 { r2((profit / sales) * 100.0) } else { 0.0 };
            let high_pop = (sold as f64) >= avg_qty;
            let high_prof = unit_margin >= avg_unit_margin;
            let classification = match (high_pop, high_prof) {
                (true, true) => "star",
                (true, false) => "plowhorse",
                (false, true) => "puzzle",
                (false, false) => "dog",
            }.to_string();
            MenuEngineeringItem {
                name,
                category_name: cat,
                items_sold: sold,
                net_sales: r2(sales),
                estimated_cogs: r2(cogs),
                total_profit: profit,
                unit_margin,
                margin_pct,
                classification,
            }
        }).collect();

        // 7. Payment Mix (positive customer payments in period)
        let pay_rows: Vec<(String, f64, i64)> = sqlx::query_as(
            "SELECT
                LOWER(pr.method),
                COALESCE(SUM(pr.amount), 0.0),
                COUNT(*)
             FROM payment_records pr
             JOIN pos_orders o ON o.id = pr.order_id
             WHERE o.business_id=? AND pr.amount > 0 AND DATE(pr.confirmed_at) BETWEEN ? AND ?
             GROUP BY LOWER(pr.method) ORDER BY 2 DESC",
        )
        .bind(business_id).bind(&start).bind(&end)
        .fetch_all(&self.db).await.unwrap_or_default();
        let total_pay: f64 = pay_rows.iter().map(|r| r.1).sum();
        let payment_mix: Vec<PaymentMixRow> = pay_rows.into_iter().map(|(method, amt, cnt)| {
            PaymentMixRow {
                method,
                total_amount: r2(amt),
                transactions_count: cnt,
                share_pct: if total_pay > 0.01 { r2((amt / total_pay) * 100.0) } else { 0.0 },
                avg_ticket: if cnt > 0 { r2(amt / cnt as f64) } else { 0.0 },
            }
        }).collect();

        // 8. Staff Performance Leaderboard
        let staff_rows: Vec<(String, i64, f64, f64, i64, i64, f64)> = sqlx::query_as(
            "SELECT
                COALESCE(o.waitstaff_name, 'Unassigned') as sname,
                COUNT(DISTINCT o.id),
                COALESCE(SUM(o.total_amount - COALESCE(o.refunded_amount, 0.0)), 0.0),
                COALESCE(AVG(o.total_amount - COALESCE(o.refunded_amount, 0.0)), 0.0),
                CAST(COALESCE((SELECT SUM(oi.quantity) FROM pos_order_items oi WHERE oi.order_id IN
                  (SELECT id FROM pos_orders o2 WHERE o2.business_id=o.business_id AND COALESCE(o2.waitstaff_name,'Unassigned')=COALESCE(o.waitstaff_name,'Unassigned') AND o2.status IN ('paid','refunded') AND DATE(o2.opened_at) BETWEEN ? AND ?)
                ), 0) AS INTEGER),
                CAST(COALESCE(SUM(o.guest_count), 0) AS INTEGER),
                COALESCE(SUM(o.discount), 0.0)
             FROM pos_orders o
             WHERE o.business_id=? AND o.status IN ('paid','refunded') AND DATE(o.opened_at) BETWEEN ? AND ?
             GROUP BY sname ORDER BY 3 DESC",
        )
        .bind(&start).bind(&end)
        .bind(business_id).bind(&start).bind(&end)
        .fetch_all(&self.db).await.unwrap_or_default();
        let staff_total_rev: f64 = staff_rows.iter().map(|r| r.2).sum();
        let staff_leaderboard: Vec<ExecutiveStaffMetric> = staff_rows.into_iter().map(|(name, orders, sales, avg_ord, sold, guests, disc)| {
            ExecutiveStaffMetric {
                staff_name: name,
                orders_count: orders,
                net_sales: r2(sales),
                avg_order_value: r2(avg_ord),
                items_sold: sold,
                total_guests: guests,
                revenue_per_guest: if guests > 0 { r2(sales / guests as f64) } else { 0.0 },
                revenue_share_pct: if staff_total_rev > 0.01 { r2((sales / staff_total_rev) * 100.0) } else { 0.0 },
                discounts_given: r2(disc),
            }
        }).collect();

        // 9. Operational Risk & Leakage Radar
        let (voided_orders_count, voided_orders_value): (i64, f64) = sqlx::query_as(
            "SELECT COUNT(*), COALESCE(SUM(total_amount), 0.0)
             FROM pos_orders WHERE business_id=? AND status='voided' AND DATE(opened_at) BETWEEN ? AND ?",
        )
        .bind(business_id).bind(&start).bind(&end)
        .fetch_one(&self.db).await.unwrap_or((0, 0.0));

        let (spoilage_events, spoilage_value): (i64, f64) = sqlx::query_as(
            "SELECT COUNT(*), COALESCE(SUM(ABS(m.delta_qty) * COALESCE(i.cost_price, i.sale_price, 0.0)), 0.0)
             FROM inventory_movements m
             JOIN inventory_items i ON i.id = m.item_id
             WHERE i.business_id=? AND m.movement_type='spoil' AND DATE(m.moved_at) BETWEEN ? AND ?",
        )
        .bind(business_id).bind(&start).bind(&end)
        .fetch_one(&self.db).await.unwrap_or((0, 0.0));

        let (pending_refunds_count, pending_refunds_value): (i64, f64) = sqlx::query_as(
            "SELECT COUNT(*), COALESCE(SUM(amount), 0.0)
             FROM refund_requests WHERE business_id=? AND status='pending'",
        )
        .bind(business_id).fetch_one(&self.db).await.unwrap_or((0, 0.0));

        let (approved_refunds_count, approved_refunds_value): (i64, f64) = sqlx::query_as(
            "SELECT COUNT(*), COALESCE(SUM(amount), 0.0)
             FROM refund_requests WHERE business_id=? AND status='approved' AND DATE(COALESCE(reviewed_at, requested_at)) BETWEEN ? AND ?",
        )
        .bind(business_id).bind(&start).bind(&end)
        .fetch_one(&self.db).await.unwrap_or((0, 0.0));

        let low_stock_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM inventory_items WHERE business_id=? AND is_active=1 AND track_inventory=1 AND quantity_on_hand <= reorder_level",
        )
        .bind(business_id).fetch_one(&self.db).await.unwrap_or(0);

        let cutoff = (chrono::Local::now() + chrono::Duration::days(14)).format("%Y-%m-%d").to_string();
        let expiring_soon_batches_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM inventory_batches WHERE business_id=? AND quantity > 0 AND expiry_date IS NOT NULL AND expiry_date <= ?",
        )
        .bind(business_id).bind(&cutoff)
        .fetch_one(&self.db).await.unwrap_or(0);

        let avg_qr_response_seconds: Option<f64> = sqlx::query_scalar(
            "SELECT AVG(CAST(response_time_seconds AS REAL)) FROM table_service_requests WHERE SUBSTR(created_at, 1, 10) BETWEEN ? AND ?",
        )
        .bind(&start).bind(&end)
        .fetch_one(&self.db).await.unwrap_or(None);

        let risk_radar = RiskLeakageSummary {
            voided_orders_count,
            voided_orders_value: r2(voided_orders_value),
            spoilage_events,
            spoilage_value: r2(spoilage_value),
            pending_refunds_count,
            pending_refunds_value: r2(pending_refunds_value),
            approved_refunds_count,
            approved_refunds_value: r2(approved_refunds_value),
            low_stock_count,
            expiring_soon_batches_count,
            avg_qr_response_seconds: avg_qr_response_seconds.map(r2),
        };

        // 10. Auto-generated Executive Takeaways
        let mut executive_takeaways = Vec::new();
        if let Some(g) = kpis.revenue_growth_pct {
            let dir = if g >= 0.0 { "up" } else { "down" };
            executive_takeaways.push(format!("Net sales are {} {:.1}% vs the prior period (KES {:.0} vs KES {:.0}).", dir, g.abs(), kpis.net_sales, kpis.prev_net_sales));
        }
        if let Some(peak_hr) = hourly_heatmap.iter().max_by(|a, b| a.sales.partial_cmp(&b.sales).unwrap_or(std::cmp::Ordering::Equal)) {
            executive_takeaways.push(format!("Peak trading hour is {} with KES {:.0} across {} orders.", peak_hr.hour, peak_hr.sales, peak_hr.orders_count));
        }
        if let Some(peak_day) = weekday_pattern.iter().filter(|d| d.orders_count > 0).max_by(|a, b| a.sales.partial_cmp(&b.sales).unwrap_or(std::cmp::Ordering::Equal)) {
            executive_takeaways.push(format!("Strongest trading day is {} (KES {:.0}, avg ticket KES {:.0}).", peak_day.day_name, peak_day.sales, peak_day.avg_order_value));
        }
        if let Some(top_star) = menu_engineering.iter().find(|m| m.classification == "star") {
            executive_takeaways.push(format!("Top Star menu item: {} ({} sold, {:.1}% margin, KES {:.0} profit).", top_star.name, top_star.items_sold, top_star.margin_pct, top_star.total_profit));
        }
        if let Some(top_staff) = staff_leaderboard.first() {
            executive_takeaways.push(format!("Top performing staff: {} generating {:.1}% of revenue (KES {:.0}, avg ticket KES {:.0}).", top_staff.staff_name, top_staff.revenue_share_pct, top_staff.net_sales, top_staff.avg_order_value));
        }
        if pending_refunds_count > 0 {
            executive_takeaways.push(format!("Watch: {} pending refund/reversal request(s) totaling KES {:.0} awaiting Admin review.", pending_refunds_count, pending_refunds_value));
        }
        if open_tabs_balance > 0.01 {
            executive_takeaways.push(format!("Receivables exposure: KES {:.0} outstanding across {} open customer tab(s).", open_tabs_balance, open_tabs_count));
        }
        if executive_takeaways.is_empty() {
            executive_takeaways.push("Record sales and transactions in this period to unlock automated executive insights.".to_string());
        }

        Ok(ExecutiveInsightsReport {
            kpis,
            daily_trend,
            hourly_heatmap,
            weekday_pattern,
            category_profitability,
            menu_engineering,
            payment_mix,
            staff_leaderboard,
            risk_radar,
            executive_takeaways,
        })
    }

    pub async fn export_executive_csv(&self, business_id: &str, q: &AnalyticsQuery) -> Result<String, ApiError> {
        let rep = self.executive_insights(business_id, q).await?;
        let mut wtr = csv::Writer::from_writer(Vec::new());
        wtr.write_record(&["SECTION", "METRIC", "VALUE", "DETAIL"]).ok();
        wtr.write_record(&["KPI", "Period", &format!("{} to {}", rep.kpis.period_start, rep.kpis.period_end), ""]).ok();
        wtr.write_record(&["KPI", "Gross Sales (KES)", &rep.kpis.gross_sales.to_string(), ""]).ok();
        wtr.write_record(&["KPI", "Net Sales (KES)", &rep.kpis.net_sales.to_string(), &rep.kpis.revenue_growth_pct.map(|g| format!("{:.1}% vs prev", g)).unwrap_or_default()]).ok();
        wtr.write_record(&["KPI", "Estimated COGS (KES)", &rep.kpis.estimated_cogs.to_string(), ""]).ok();
        wtr.write_record(&["KPI", "Gross Profit (KES)", &rep.kpis.gross_profit.to_string(), &format!("{:.1}% margin", rep.kpis.gross_margin_pct)]).ok();
        wtr.write_record(&["KPI", "Total Orders", &rep.kpis.total_orders.to_string(), &format!("AOV KES {:.2}", rep.kpis.average_order_value)]).ok();
        wtr.write_record(&["KPI", "Discounts (KES)", &rep.kpis.total_discounts.to_string(), &format!("{:.1}% of gross", rep.kpis.discount_rate_pct)]).ok();
        wtr.write_record(&["KPI", "Approved Refunds (KES)", &rep.kpis.total_refunds.to_string(), &format!("{} refunds", rep.kpis.refund_count)]).ok();
        wtr.write_record(&["KPI", "Open Tabs Exposure (KES)", &rep.kpis.open_tabs_balance.to_string(), &format!("{} tabs", rep.kpis.open_tabs_count)]).ok();
        for c in &rep.category_profitability {
            wtr.write_record(&["CATEGORY", &c.category_name, &c.net_sales.to_string(), &format!("Profit KES {:.2} ({:.1}% margin), {} sold", c.gross_profit, c.margin_pct, c.items_sold)]).ok();
        }
        for s in &rep.staff_leaderboard {
            wtr.write_record(&["STAFF", &s.staff_name, &s.net_sales.to_string(), &format!("{} orders, AOV KES {:.2}, {:.1}% share", s.orders_count, s.avg_order_value, s.revenue_share_pct)]).ok();
        }
        for p in &rep.payment_mix {
            wtr.write_record(&["PAYMENT", &p.method.to_uppercase(), &p.total_amount.to_string(), &format!("{} txns ({:.1}% share)", p.transactions_count, p.share_pct)]).ok();
        }
        for m in &rep.menu_engineering {
            wtr.write_record(&["MENU_MATRIX", &m.name, &m.classification.to_uppercase(), &format!("Sold {}, Rev KES {:.2}, Profit KES {:.2} ({:.1}%)", m.items_sold, m.net_sales, m.total_profit, m.margin_pct)]).ok();
        }
        String::from_utf8(wtr.into_inner().unwrap_or_default()).map_err(|e| ApiError::internal(e.to_string()))
    }
}
