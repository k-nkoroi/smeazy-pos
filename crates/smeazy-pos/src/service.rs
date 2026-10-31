use sqlx::SqlitePool;
use std::sync::Arc;
use uuid::Uuid;
use smeazy_common::{round_money, ApiError};
use smeazy_domain::TenantContext;
use chrono;
use super::models::*;
use smeazy_inventory::service::InventoryService;
use smeazy_accommodation::service::AccommodationService;

pub struct PosService {
    pub db: SqlitePool,
    pub inventory: Arc<InventoryService>,
    pub accommodation: Arc<AccommodationService>,
    /// Broadcast channel for kitchen screen updates
    pub kitchen_tx: tokio::sync::broadcast::Sender<String>,
}

impl PosService {
    pub fn new(db: SqlitePool, inventory: Arc<InventoryService>, accommodation: Arc<AccommodationService>) -> Self {
        let (kitchen_tx, _) = tokio::sync::broadcast::channel(256);
        Self { db, inventory, accommodation, kitchen_tx }
    }

    pub async fn create_order(&self, ctx: &TenantContext, req: CreateOrderReq) -> Result<PosOrder, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO pos_orders (id,business_id,table_id,table_name,guest_count,cashier_id,waitstaff_id,waitstaff_name,customer_name,customer_phone,status,total_amount,discount,notes) VALUES (?,?,?,?,?,?,?,?,?,?,'open',0,0,?)")
            .bind(&id).bind(&bid).bind(&req.table_id).bind(&req.table_name)
            .bind(req.guest_count.unwrap_or(1)).bind(ctx.user_id.to_string())
            .bind(&req.waitstaff_id).bind(&req.waitstaff_name)
            .bind(&req.customer_name).bind(&req.customer_phone).bind(&req.notes)
            .execute(&self.db).await.map_err(ApiError::from)?;
        self.get_order(&id).await
    }

    pub async fn get_order(&self, id: &str) -> Result<PosOrder, ApiError> {
        sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=?")
            .bind(id).fetch_one(&self.db).await.map_err(ApiError::from)
    }

    pub async fn get_order_with_items(&self, id: &str) -> Result<OrderWithItems, ApiError> {
        let order = self.get_order(id).await?;
        let items = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE order_id=? ORDER BY added_at")
            .bind(id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        let payments = sqlx::query_as::<_, PaymentRecord>("SELECT * FROM payment_records WHERE order_id=?")
            .bind(id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        Ok(OrderWithItems { order, items, payments })
    }

    pub async fn list_open_orders(&self, business_id: &str) -> Result<Vec<PosOrder>, ApiError> {
        sqlx::query_as::<_, PosOrder>(
            "SELECT * FROM pos_orders WHERE business_id=? AND status='open' ORDER BY opened_at DESC")
            .bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)
    }

    pub async fn add_item(&self, ctx: &TenantContext, order_id: &str, req: AddItemReq) -> Result<OrderItem, ApiError> {
        // Verify order belongs to this business
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let _order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=? AND status='open'")
            .bind(order_id).bind(&bid).fetch_one(&self.db).await
            .map_err(|_| ApiError::not_found("Order not found or already closed"))?;

        let unit_price = round_money(req.unit_price);
        let item_id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO pos_order_items (id,order_id,item_id,name,sku,quantity,unit_price,discount,status,notes) VALUES (?,?,?,?,?,?,?,0,'new',?)")
            .bind(&item_id).bind(order_id).bind(&req.item_id).bind(&req.name).bind(&req.sku)
            .bind(req.quantity).bind(unit_price).bind(&req.notes)
            .execute(&self.db).await.map_err(ApiError::from)?;

        // Update order total
        let line_total = round_money(unit_price * req.quantity as f64);
        sqlx::query("UPDATE pos_orders SET total_amount = ROUND(total_amount + ?, 2) WHERE id=?")
            .bind(line_total).bind(order_id).execute(&self.db).await.map_err(ApiError::from)?;

        // Autonomous check-in: if this item is an Accommodation-department Room,
        // mark it Occupied. No-op for any other item.
        if let Some(ref iid) = req.item_id {
            let _ = self.accommodation.mark_occupied_if_room(&bid, iid, order_id).await;
        }

        sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE id=?")
            .bind(&item_id).fetch_one(&self.db).await.map_err(ApiError::from)
    }

    pub async fn remove_item(&self, order_id: &str, item_id: &str) -> Result<(), ApiError> {
        let item = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE id=? AND order_id=?")
            .bind(item_id).bind(order_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        let line_total = round_money(item.unit_price * item.quantity as f64 - item.discount);
        sqlx::query("DELETE FROM pos_order_items WHERE id=?").bind(item_id).execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query("UPDATE pos_orders SET total_amount = ROUND(total_amount - ?, 2) WHERE id=?")
            .bind(line_total).bind(order_id).execute(&self.db).await.map_err(ApiError::from)?;
        Ok(())
    }

    /// Directly set a line item's quantity (click-to-edit on the bill), instead of
    /// re-adding the product repeatedly. Setting quantity to 0 or less removes the line.
    pub async fn update_item_quantity(&self, order_id: &str, item_id: &str, new_qty: i64) -> Result<Option<OrderItem>, ApiError> {
        let item = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE id=? AND order_id=?")
            .bind(item_id).bind(order_id).fetch_one(&self.db).await
            .map_err(|_| ApiError::not_found("Order item not found"))?;

        let order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=?")
            .bind(order_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        if order.status != "open" {
            return Err(ApiError::bad_request("Cannot edit items on a closed order"));
        }

        if new_qty <= 0 {
            self.remove_item(order_id, item_id).await?;
            return Ok(None);
        }

        let old_line_total = round_money(item.unit_price * item.quantity as f64 - item.discount);
        let new_line_total = round_money(item.unit_price * new_qty as f64 - item.discount);
        let delta = round_money(new_line_total - old_line_total);

        sqlx::query("UPDATE pos_order_items SET quantity=? WHERE id=?")
            .bind(new_qty).bind(item_id).execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query("UPDATE pos_orders SET total_amount = ROUND(total_amount + ?, 2) WHERE id=?")
            .bind(delta).bind(order_id).execute(&self.db).await.map_err(ApiError::from)?;

        let updated = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE id=?")
            .bind(item_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        Ok(Some(updated))
    }

    /// Set (or clear) a discount on a single order line. The discount is an
    /// absolute KES amount off that line's list total (unit_price × quantity),
    /// clamped to [0, line total]. The order's running total_amount is kept in
    /// step by applying the delta, so checkout maths (and every other place that
    /// reads total_amount) stays correct. Logged so per-item discounts show in
    /// the audit trail.
    pub async fn set_item_discount(&self, ctx: &TenantContext, order_id: &str, item_id: &str, req: SetItemDiscountReq) -> Result<OrderItem, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=?")
            .bind(order_id).bind(&bid).fetch_one(&self.db).await
            .map_err(|_| ApiError::not_found("Order not found"))?;
        if order.status != "open" { return Err(ApiError::bad_request("Cannot discount items on a closed order")); }

        let item = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE id=? AND order_id=?")
            .bind(item_id).bind(order_id).fetch_one(&self.db).await
            .map_err(|_| ApiError::not_found("Order item not found"))?;

        let line_list = round_money(item.unit_price * item.quantity as f64);
        let new_discount = round_money(req.discount.max(0.0).min(line_list));
        let delta = round_money(new_discount - item.discount); // increase in discount reduces the total

        sqlx::query("UPDATE pos_order_items SET discount=? WHERE id=?")
            .bind(new_discount).bind(item_id).execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query("UPDATE pos_orders SET total_amount = ROUND(total_amount - ?, 2) WHERE id=?")
            .bind(delta).bind(order_id).execute(&self.db).await.map_err(ApiError::from)?;

        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(&bid, "sale.item_discount", "order",
            format!("Discount KES {:.2} on {} × {} ({})", new_discount, item.quantity, item.name,
                order.table_name.clone().unwrap_or_else(|| "order".into())))
            .actor(ctx.user_id.to_string())
            .entity(order_id, order.table_name.clone().unwrap_or_else(|| order_id.to_string()))
            .meta(&serde_json::json!({ "item_id": item_id, "name": item.name, "discount": new_discount, "line_list": line_list }))).await;

        sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE id=?")
            .bind(item_id).fetch_one(&self.db).await.map_err(ApiError::from)
    }

    pub async fn update_item_status(&self, item_id: &str, req: UpdateItemStatusReq) -> Result<OrderItem, ApiError> {
        let dispatched_at = if req.status == "dispatched" { "datetime('now')" } else { "NULL" };
        sqlx::query(&format!("UPDATE pos_order_items SET status=?, dispatched_at={} WHERE id=?", dispatched_at))
            .bind(&req.status).bind(item_id).execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE id=?")
            .bind(item_id).fetch_one(&self.db).await.map_err(ApiError::from)
    }

    pub async fn apply_discount(&self, order_id: &str, req: ApplyDiscountReq) -> Result<PosOrder, ApiError> {
        sqlx::query("UPDATE pos_orders SET discount=? WHERE id=?")
            .bind(round_money(req.discount)).bind(order_id).execute(&self.db).await.map_err(ApiError::from)?;
        self.get_order(order_id).await
    }

    pub async fn update_waitstaff(&self, order_id: &str, req: UpdateWaitstaffReq) -> Result<PosOrder, ApiError> {
        sqlx::query("UPDATE pos_orders SET waitstaff_id=?, waitstaff_name=? WHERE id=?")
            .bind(&req.waitstaff_id).bind(&req.waitstaff_name).bind(order_id)
            .execute(&self.db).await.map_err(ApiError::from)?;
        self.get_order(order_id).await
    }

    pub async fn send_to_kitchen(&self, ctx: &TenantContext, order_id: &str, req: SendToKitchenReq) -> Result<serde_json::Value, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let order = self.get_order_with_items(order_id).await?;
        
        // Create kitchen order
        let kitchen_id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO kitchen_orders (id,order_id,business_id,table_name,waitstaff_name,status,notes) VALUES (?,?,?,?,?,'pending',?)")
            .bind(&kitchen_id).bind(order_id).bind(&bid)
            .bind(order.order.table_name.as_deref().unwrap_or("Takeaway"))
            .bind(&order.order.waitstaff_name).bind(&req.notes)
            .execute(&self.db).await.map_err(ApiError::from)?;

        // Add kitchen items for items that are 'new' status
        for item in order.items.iter().filter(|i| i.status == "new") {
            let kid = Uuid::new_v4().to_string();
            sqlx::query("INSERT INTO kitchen_order_items (id,kitchen_order_id,order_item_id,name,quantity,notes,status) VALUES (?,?,?,?,?,?,'new')")
                .bind(&kid).bind(&kitchen_id).bind(&item.id).bind(&item.name)
                .bind(item.quantity).bind(&item.notes)
                .execute(&self.db).await.map_err(ApiError::from)?;
        }

        // Mark order as sent to kitchen and update items to processing
        sqlx::query("UPDATE pos_orders SET kitchen_sent_at=datetime('now') WHERE id=?")
            .bind(order_id).execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query("UPDATE pos_order_items SET status='processing' WHERE order_id=? AND status='new'")
            .bind(order_id).execute(&self.db).await.map_err(ApiError::from)?;

        // Broadcast to kitchen screen
        let _ = self.kitchen_tx.send(kitchen_id.clone());

        Ok(serde_json::json!({ "kitchen_order_id": kitchen_id, "sent": true }))
    }

    /// Process checkout with split payments (manual confirmation, no external APIs).
    /// Computes VAT-inclusive breakdown and supports director subsidised rates.
    pub async fn checkout(&self, ctx: &TenantContext, order_id: &str, req: CheckoutReq) -> Result<CheckoutResult, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let order = self.get_order(order_id).await?;

        if order.status != "open" {
            return Err(ApiError::bad_request("Order is not open"));
        }

        // ── Director subsidised rates ──────────────────────────────────────────
        // directors_promo    → 100% discount (consumed free, still tracked)
        // directors_discount → sold at cost price (purchase price), no margin
        let gross = round_money(order.total_amount);
        let dtype = req.discount_type.as_deref();
        let total = round_money(match dtype {
            Some("directors_promo") => 0.0,
            Some("directors_discount") => {
                // Sum cost price of all order items with a linked inventory item.
                let items = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE order_id=?")
                    .bind(order_id).fetch_all(&self.db).await.map_err(ApiError::from)?;
                let mut cost_total = 0.0;
                for it in &items {
                    if let Some(ref iid) = it.item_id {
                        let cost: Option<f64> = sqlx::query_scalar("SELECT cost_price FROM inventory_items WHERE id=?")
                            .bind(iid).fetch_optional(&self.db).await.ok().flatten();
                        cost_total += cost.unwrap_or(0.0) * it.quantity as f64;
                    } else {
                        // No linked inventory (e.g. bar item without cost) — fall back to sale line.
                        cost_total += it.unit_price * it.quantity as f64;
                    }
                }
                cost_total
            }
            _ => gross - order.discount - req.discount.unwrap_or(0.0),
        });

        let total_paid = round_money(req.payments.iter().map(|p| p.amount).sum::<f64>());

        // Director promo needs no payment; otherwise a shortfall is either rejected
        // or, if the caller opted in and a customer is attached, opened as a tab.
        let is_shortfall = dtype != Some("directors_promo") && total_paid < total - 0.01;
        let allow_partial = req.allow_partial.unwrap_or(false);
        if is_shortfall && !allow_partial {
            return Err(ApiError::bad_request(format!("Insufficient payment. Total: {:.2}, Paid: {:.2}", total, total_paid)));
        }
        if is_shortfall && order.customer_id.is_none() {
            return Err(ApiError::bad_request("Attach a customer to this order before opening a partial-payment tab"));
        }
        let change_due = if is_shortfall { 0.0 } else { round_money((total_paid - total).max(0.0)) };
        let balance_due = if is_shortfall { round_money((total - total_paid).max(0.0)) } else { 0.0 };
        let order_status = if is_shortfall { "tab" } else { "paid" };

        // ── VAT-inclusive breakdown ────────────────────────────────────────────
        // Displayed prices already include VAT. Per business config (default 16%),
        // net = total * (1 - rate), vat = total * rate.
        let vat_rate: f64 = sqlx::query_scalar::<_, Option<String>>(
            "SELECT value FROM business_settings WHERE business_id=? AND key='vat_rate'")
            .bind(&bid).fetch_optional(&self.db).await.ok().flatten().flatten()
            .and_then(|v| v.parse::<f64>().ok()).unwrap_or(16.0) / 100.0;
        let vat_amount = round_money(total * vat_rate);
        let net_amount = round_money((total - vat_amount).max(0.0));

        // Record each payment
        let mut payment_records = Vec::new();
        for payment in &req.payments {
            let pid = Uuid::new_v4().to_string();
            let p_amount = round_money(payment.amount);
            sqlx::query("INSERT INTO payment_records (id,order_id,method,amount,reference,confirmed_by) VALUES (?,?,?,?,?,?)")
                .bind(&pid).bind(order_id).bind(&payment.method)
                .bind(p_amount).bind(&payment.reference).bind(ctx.user_id.to_string())
                .execute(&self.db).await.map_err(ApiError::from)?;
            payment_records.push(PaymentRecord {
                id: pid, order_id: order_id.to_string(), method: payment.method.clone(),
                amount: p_amount, reference: payment.reference.clone(),
                confirmed_at: chrono::Utc::now().to_rfc3339(),
            });
        }

        // Close order with VAT breakdown + discount type. A shortfall order is
        // served and closed for editing just like a fully paid one, but keeps
        // status='tab' and records the outstanding balance_due against the
        // attached customer until it's settled via pay_tab().
        sqlx::query("UPDATE pos_orders SET status=?, closed_at=CASE WHEN ?='paid' THEN datetime('now') ELSE closed_at END, total_amount=?, net_amount=?, vat_amount=?, discount_type=?, authorized_by=?, balance_due=? WHERE id=?")
            .bind(order_status).bind(order_status).bind(total).bind(net_amount).bind(vat_amount)
            .bind(&req.discount_type).bind(&req.authorized_by).bind(balance_due)
            .bind(order_id).execute(&self.db).await.map_err(ApiError::from)?;

        sqlx::query("UPDATE pos_order_items SET status='paid' WHERE order_id=?")
            .bind(order_id).execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query("UPDATE kitchen_orders SET status='completed', completed_at=datetime('now') WHERE order_id=?")
            .bind(order_id).execute(&self.db).await.map_err(ApiError::from)?;

        // Deduct inventory stock for linked items (sale movement) — goods are
        // served whether the balance is settled in full or carried as a tab.
        let items = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE order_id=?")
            .bind(order_id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        for item in &items {
            if let Some(ref iid) = item.item_id {
                let _ = self.inventory.deduct_stock_on_sale(iid, item.quantity as f64, order_id).await;
            }
        }

        // Revenue ledger entry (net of VAT is the business revenue; VAT is a liability)
        let ledger_id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO wallet_ledger (id,business_id,dc,amount,description,source_ref) VALUES (?,?,'credit',?,'POS Sale',?)")
            .bind(&ledger_id).bind(&bid).bind(total).bind(order_id)
            .execute(&self.db).await.map_err(ApiError::from)?;

        // ── Audit trail ────────────────────────────────────────────────────────
        let action = match dtype {
            Some("directors_promo") => "sale.directors_promo",
            Some("directors_discount") => "sale.directors_discount",
            _ if is_shortfall => "sale.tab_opened",
            _ => "sale.checkout",
        };
        let summary = match dtype {
            Some("directors_promo") => format!("Director's promotion (100% off) — {} settled free", order.table_name.clone().unwrap_or_else(|| "order".into())),
            Some("directors_discount") => format!("Director's discount (at cost KES {:.2}) — {}", total, order.table_name.clone().unwrap_or_else(|| "order".into())),
            _ if is_shortfall => format!("Tab opened for {} — KES {:.2} of {:.2} paid, KES {:.2} outstanding",
                order.customer_name.clone().unwrap_or_else(|| "customer".into()), total_paid, total, balance_due),
            _ => format!("Checkout KES {:.2} (net {:.2} + VAT {:.2})", total, net_amount, vat_amount),
        };
        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(&bid, action, "order", summary)
            .actor(ctx.user_id.to_string())
            .entity(order_id, order.table_name.clone().unwrap_or_else(|| order_id.to_string()))
            .meta(&serde_json::json!({ "gross": gross, "total": total, "net": net_amount, "vat": vat_amount, "discount_type": dtype, "authorized_by": req.authorized_by, "balance_due": balance_due, "customer_id": order.customer_id, "payments": req.payments.iter().map(|p| serde_json::json!({"method": p.method, "amount": p.amount})).collect::<Vec<_>>() }))).await;

        Ok(CheckoutResult { order_id: order_id.to_string(), total, net_amount, vat_amount, paid: total_paid, change_due, balance_due, status: order_status.to_string(), payments: payment_records })
    }

    /// Record a further payment against an order that was left as an open
    /// 'tab' (partially paid) — used to settle a customer's outstanding
    /// balance over time. Closes the order once the balance reaches zero.
    ///
    /// Overpayment rules:
    /// - Only the amount actually applied (never more than the remaining balance)
    ///   is recorded in `payment_records`.
    /// - For cash, if the tendered amount exceeds the balance, `change_due` is
    ///   computed as `tendered - applied` and returned.
    /// - For non-cash methods (`mpesa`, `card`), tendering above the balance is
    ///   rejected with a bad_request error.
    pub async fn pay_tab(&self, ctx: &TenantContext, order_id: &str, req: PayTabReq) -> Result<CheckoutResult, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        if req.payments.is_empty() {
            return Err(ApiError::bad_request("Enter at least one payment amount"));
        }
        for p in &req.payments {
            if !p.amount.is_finite() || round_money(p.amount) <= 0.0 {
                return Err(ApiError::bad_request("Payment amount must be a positive number"));
            }
        }

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        let order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=?")
            .bind(order_id).bind(&bid).fetch_one(&mut *tx).await
            .map_err(|_| ApiError::not_found("Order not found"))?;
        if order.status != "tab" {
            return Err(ApiError::bad_request("This order does not have an open tab"));
        }

        let mut remaining_balance = round_money(order.balance_due);
        if remaining_balance <= 0.01 {
            return Err(ApiError::bad_request("This tab has no remaining balance"));
        }

        let mut payment_records = Vec::new();
        let mut paid_now = 0.0;
        let mut change_due = 0.0;

        for payment in &req.payments {
            let tendered = round_money(payment.amount);
            let is_cash = payment.method.eq_ignore_ascii_case("cash");

            if !is_cash && tendered > remaining_balance + 0.01 {
                return Err(ApiError::bad_request(format!(
                    "Non-cash payment ({}) of KES {:.2} cannot exceed remaining balance of KES {:.2}",
                    payment.method, tendered, remaining_balance
                )));
            }

            let applied = if tendered >= remaining_balance - 0.01 {
                remaining_balance
            } else {
                tendered
            };
            let applied = round_money(applied);

            if is_cash && tendered > applied + 0.01 {
                change_due = round_money(change_due + round_money(tendered - applied));
            }

            if applied > 0.0 {
                let pid = Uuid::new_v4().to_string();
                sqlx::query("INSERT INTO payment_records (id,order_id,method,amount,reference,confirmed_by) VALUES (?,?,?,?,?,?)")
                    .bind(&pid).bind(order_id).bind(&payment.method).bind(applied).bind(&payment.reference).bind(ctx.user_id.to_string())
                    .execute(&mut *tx).await.map_err(ApiError::from)?;
                paid_now = round_money(paid_now + applied);
                remaining_balance = round_money(remaining_balance - applied);
                payment_records.push(PaymentRecord {
                    id: pid,
                    order_id: order_id.to_string(),
                    method: payment.method.clone(),
                    amount: applied,
                    reference: payment.reference.clone(),
                    confirmed_at: chrono::Utc::now().to_rfc3339(),
                });
            }
        }

        let new_balance = if remaining_balance <= 0.01 { 0.0 } else { remaining_balance };
        let new_status = if new_balance <= 0.01 { "paid" } else { "tab" };
        sqlx::query("UPDATE pos_orders SET balance_due=?, status=?, closed_at=CASE WHEN ?='paid' THEN datetime('now') ELSE closed_at END WHERE id=?")
            .bind(new_balance).bind(new_status).bind(new_status).bind(order_id)
            .execute(&mut *tx).await.map_err(ApiError::from)?;

        let (net_amount, vat_amount): (f64, f64) = sqlx::query_as("SELECT net_amount, vat_amount FROM pos_orders WHERE id=?")
            .bind(order_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;

        smeazy_common::audit::audit_tx(&mut tx, smeazy_common::audit::AuditEntry::new(&bid,
            if new_status == "paid" { "sale.tab_settled" } else { "sale.tab_payment" }, "order",
            format!("Tab payment of KES {:.2} for {}{}", paid_now,
                order.customer_name.clone().unwrap_or_else(|| "customer".into()),
                if new_status == "paid" { " — tab fully settled".to_string() } else { format!(" — KES {:.2} still outstanding", new_balance) }))
            .actor(ctx.user_id.to_string())
            .entity(order_id, order.table_name.clone().unwrap_or_else(|| order_id.to_string()))
            .meta(&serde_json::json!({ "paid_now": paid_now, "change_due": change_due, "new_balance": new_balance, "customer_id": order.customer_id }))).await.map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;

        Ok(CheckoutResult {
            order_id: order_id.to_string(),
            total: round_money(order.total_amount),
            net_amount: round_money(net_amount),
            vat_amount: round_money(vat_amount),
            paid: paid_now,
            change_due,
            balance_due: new_balance,
            status: new_status.to_string(),
            payments: payment_records,
        })
    }

    // ── Customers / tabs ────────────────────────────────────────────────────
    async fn with_balances(&self, customers: Vec<Customer>) -> Result<Vec<CustomerWithBalance>, ApiError> {
        let mut out = Vec::with_capacity(customers.len());
        for c in customers {
            let (balance, open_tabs): (Option<f64>, i64) = sqlx::query_as(
                "SELECT SUM(balance_due), COUNT(*) FROM pos_orders WHERE customer_id=? AND status='tab'")
                .bind(&c.id).fetch_one(&self.db).await.map_err(ApiError::from)?;
            out.push(CustomerWithBalance { customer: c, balance_due: round_money(balance.unwrap_or(0.0)), open_tabs });
        }
        Ok(out)
    }

    pub async fn search_customers(&self, business_id: &str, query: &str) -> Result<Vec<CustomerWithBalance>, ApiError> {
        let like = format!("%{}%", query.trim());
        let customers = sqlx::query_as::<_, Customer>(
            "SELECT * FROM customers WHERE business_id=? AND (name LIKE ? OR phone LIKE ?) ORDER BY name LIMIT 10")
            .bind(business_id).bind(&like).bind(&like)
            .fetch_all(&self.db).await.map_err(ApiError::from)?;
        self.with_balances(customers).await
    }

    pub async fn list_customers(&self, business_id: &str) -> Result<Vec<CustomerWithBalance>, ApiError> {
        let customers = sqlx::query_as::<_, Customer>("SELECT * FROM customers WHERE business_id=? ORDER BY name")
            .bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        self.with_balances(customers).await
    }

    pub async fn get_customer(&self, business_id: &str, id: &str) -> Result<CustomerDetail, ApiError> {
        let customer = sqlx::query_as::<_, Customer>("SELECT * FROM customers WHERE id=? AND business_id=?")
            .bind(id).bind(business_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        let orders = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE customer_id=? ORDER BY opened_at DESC LIMIT 100")
            .bind(id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        let balance: Option<f64> = sqlx::query_scalar("SELECT SUM(balance_due) FROM pos_orders WHERE customer_id=? AND status='tab'")
            .bind(id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        Ok(CustomerDetail { customer, balance_due: round_money(balance.unwrap_or(0.0)), orders })
    }

    pub async fn create_customer(&self, ctx: &TenantContext, req: CreateCustomerReq) -> Result<Customer, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let name = req.name.trim();
        if name.is_empty() { return Err(ApiError::bad_request("Customer name is required")); }
        let phone = req.phone.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let email = req.email.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let notes = req.notes.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);

        if let Some(ref p) = phone {
            let dup: Option<String> = sqlx::query_scalar("SELECT id FROM customers WHERE business_id=? AND phone=?")
                .bind(&bid).bind(p).fetch_optional(&self.db).await.map_err(ApiError::from)?;
            if dup.is_some() {
                return Err(ApiError::conflict("A customer with this phone number already exists"));
            }
        }

        let id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO customers (id,business_id,name,phone,email,notes) VALUES (?,?,?,?,?,?)")
            .bind(&id).bind(&bid).bind(name).bind(&phone).bind(&email).bind(&notes)
            .execute(&self.db).await.map_err(ApiError::from)?;
        let customer = sqlx::query_as::<_, Customer>("SELECT * FROM customers WHERE id=?")
            .bind(&id).fetch_one(&self.db).await.map_err(ApiError::from)?;

        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(
            &bid, "customer.create", "customer", format!("Created customer {}", customer.name))
            .actor(ctx.user_id.to_string())
            .entity(&customer.id, customer.name.clone())
            .meta(&serde_json::json!({ "phone": customer.phone, "email": customer.email, "notes": customer.notes }))).await;

        Ok(customer)
    }

    pub async fn update_customer(&self, ctx: &TenantContext, id: &str, req: UpdateCustomerReq) -> Result<Customer, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let name = req.name.trim();
        if name.is_empty() {
            return Err(ApiError::bad_request("Customer name is required"));
        }
        let existing = sqlx::query_as::<_, Customer>("SELECT * FROM customers WHERE id=? AND business_id=?")
            .bind(id).bind(&bid).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Customer not found"))?;

        let phone = req.phone.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let notes = req.notes.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);

        if let Some(ref p) = phone {
            let dup: Option<String> = sqlx::query_scalar("SELECT id FROM customers WHERE business_id=? AND phone=? AND id != ?")
                .bind(&bid).bind(p).bind(id).fetch_optional(&self.db).await.map_err(ApiError::from)?;
            if dup.is_some() {
                return Err(ApiError::conflict("Another customer already uses this phone number"));
            }
        }

        sqlx::query("UPDATE customers SET name=?, phone=?, notes=?, updated_at=datetime('now') WHERE id=? AND business_id=?")
            .bind(name).bind(&phone).bind(&notes).bind(id).bind(&bid)
            .execute(&self.db).await.map_err(ApiError::from)?;

        // Keep denormalised customer fields on linked orders in sync
        sqlx::query("UPDATE pos_orders SET customer_name=?, customer_phone=? WHERE customer_id=? AND business_id=?")
            .bind(name).bind(&phone).bind(id).bind(&bid)
            .execute(&self.db).await.map_err(ApiError::from)?;

        let updated = sqlx::query_as::<_, Customer>("SELECT * FROM customers WHERE id=?")
            .bind(id).fetch_one(&self.db).await.map_err(ApiError::from)?;

        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(
            &bid, "customer.update", "customer", format!("Updated customer {}", updated.name))
            .actor(ctx.user_id.to_string())
            .entity(&updated.id, updated.name.clone())
            .meta(&serde_json::json!({
                "old_name": existing.name,
                "new_name": updated.name,
                "old_phone": existing.phone,
                "new_phone": updated.phone,
                "notes": updated.notes,
            }))).await;

        Ok(updated)
    }

    /// Resolve a customer for an order: by explicit id, else by phone match,
    /// else by exact case-insensitive name match, else create a brand new one.
    async fn resolve_or_create_customer(&self, ctx: &TenantContext, business_id: &str, customer_id: Option<&str>, name: &str, phone: Option<&str>) -> Result<Customer, ApiError> {
        if let Some(cid) = customer_id {
            if let Some(c) = sqlx::query_as::<_, Customer>("SELECT * FROM customers WHERE id=? AND business_id=?")
                .bind(cid).bind(business_id).fetch_optional(&self.db).await.map_err(ApiError::from)? {
                return Ok(c);
            }
        }
        if let Some(p) = phone.map(|p| p.trim()).filter(|p| !p.is_empty()) {
            if let Some(c) = sqlx::query_as::<_, Customer>("SELECT * FROM customers WHERE business_id=? AND phone=?")
                .bind(business_id).bind(p).fetch_optional(&self.db).await.map_err(ApiError::from)? {
                if !name.is_empty() && c.name != name {
                    sqlx::query("UPDATE customers SET name=?, updated_at=datetime('now') WHERE id=?")
                        .bind(name).bind(&c.id).execute(&self.db).await.map_err(ApiError::from)?;
                    return sqlx::query_as::<_, Customer>("SELECT * FROM customers WHERE id=?").bind(&c.id).fetch_one(&self.db).await.map_err(ApiError::from);
                }
                return Ok(c);
            }
        }
        if let Some(c) = sqlx::query_as::<_, Customer>("SELECT * FROM customers WHERE business_id=? AND lower(name)=lower(?)")
            .bind(business_id).bind(name).fetch_optional(&self.db).await.map_err(ApiError::from)? {
            if let Some(p) = phone.map(|p| p.trim()).filter(|p| !p.is_empty()) {
                if c.phone.is_none() {
                    sqlx::query("UPDATE customers SET phone=?, updated_at=datetime('now') WHERE id=?")
                        .bind(p).bind(&c.id).execute(&self.db).await.map_err(ApiError::from)?;
                }
            }
            return Ok(c);
        }
        self.create_customer(ctx, CreateCustomerReq { name: name.to_string(), phone: phone.map(|s| s.to_string()), email: None, notes: None }).await
    }

    /// Attach a customer to an order — creating them on the fly if this is a
    /// new name. Called when the waiter confirms a name from the search-bar
    /// suggestions (or just finishes typing a new one).
    pub async fn attach_customer(&self, ctx: &TenantContext, order_id: &str, req: AttachCustomerReq) -> Result<PosOrder, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        if req.name.trim().is_empty() { return Err(ApiError::bad_request("Customer name is required")); }
        let customer = self.resolve_or_create_customer(ctx, &bid, req.customer_id.as_deref(), req.name.trim(), req.phone.as_deref()).await?;
        sqlx::query("UPDATE pos_orders SET customer_id=?, customer_name=?, customer_phone=? WHERE id=? AND business_id=?")
            .bind(&customer.id).bind(&customer.name).bind(&customer.phone).bind(order_id).bind(&bid)
            .execute(&self.db).await.map_err(ApiError::from)?;
        let order = self.get_order(order_id).await?;

        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(
            &bid, "order.attach_customer", "order", format!("Attached customer {} to order", customer.name))
            .actor(ctx.user_id.to_string())
            .entity(order_id, order.table_name.clone().unwrap_or_else(|| order_id.to_string()))
            .meta(&serde_json::json!({ "customer_id": customer.id, "customer_name": customer.name, "customer_phone": customer.phone }))).await;

        Ok(order)
    }

    pub async fn void_order(&self, ctx: &TenantContext, order_id: &str) -> Result<(), ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let result = sqlx::query("UPDATE pos_orders SET status='voided', closed_at=datetime('now') WHERE id=? AND business_id=? AND status='open'")
            .bind(order_id).bind(&bid).execute(&self.db).await.map_err(ApiError::from)?;
        if result.rows_affected() > 0 {
            // The order was cleared before payment — any Rooms tied to it were
            // never actually sold, so revert them to Ready.
            let _ = self.accommodation.revert_rooms_for_voided_order(&bid, order_id).await;
            smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(
                &bid, "order.void", "order", format!("Voided order #{}", Self::short_order_no(order_id)))
                .actor(ctx.user_id.to_string())
                .entity(order_id, format!("#{}", Self::short_order_no(order_id)))
                .meta(&serde_json::json!({ "order_id": order_id }))).await;
        }
        Ok(())
    }

    pub fn short_order_no(order_id: &str) -> String {
        let start = order_id.len().saturating_sub(6);
        order_id[start..].to_uppercase()
    }

    fn compute_payment_status_and_balance(status: &str, total_amount: f64, discount: f64, balance_due: f64, amount_paid: f64) -> (String, f64) {
        let amount_paid = round_money(amount_paid);
        match status {
            "voided" => ("voided".to_string(), 0.0),
            "cancelled" => ("cancelled".to_string(), 0.0),
            "paid" => ("paid".to_string(), 0.0),
            "tab" => {
                let eff_bal = round_money(balance_due.max(0.0));
                if eff_bal <= 0.01 {
                    ("paid".to_string(), 0.0)
                } else if amount_paid > 0.01 {
                    ("partial".to_string(), eff_bal)
                } else {
                    ("unpaid".to_string(), eff_bal)
                }
            }
            _ => {
                let net_total = round_money((total_amount - discount).max(0.0));
                let eff_bal = round_money((net_total - amount_paid).max(0.0));
                if net_total > 0.0 && eff_bal <= 0.01 {
                    ("paid".to_string(), 0.0)
                } else if amount_paid > 0.01 {
                    ("partial".to_string(), eff_bal)
                } else {
                    ("unpaid".to_string(), eff_bal)
                }
            }
        }
    }

    /// Server-side paginated and filtered list of all orders (newest first).
    /// Requires manager/admin/cashier permissions (`is_manager_or_admin`).
    pub async fn list_all_orders(&self, ctx: &TenantContext, q: ListOrdersQuery) -> Result<OrdersPageResponse, ApiError> {
        if !smeazy_common::roles::is_manager_or_admin(ctx) {
            return Err(ApiError::forbidden("Manager or cashier role required to view order history"));
        }
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();

        let page = q.page.unwrap_or(1).max(1);
        let limit = q.limit.unwrap_or(25).clamp(1, 200);

        let orders = sqlx::query_as::<_, PosOrder>(
            "SELECT * FROM pos_orders WHERE business_id=? ORDER BY opened_at DESC, id DESC")
            .bind(&bid).fetch_all(&self.db).await.map_err(ApiError::from)?;

        // Preload user display names for cashiers/waitstaff in this business
        let user_rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT u.id, COALESCE(NULLIF(TRIM(sr.full_name), ''), u.username)
             FROM users u
             LEFT JOIN staff_records sr ON sr.user_id = u.id")
            .fetch_all(&self.db).await.unwrap_or_default();
        let user_map: std::collections::HashMap<String, String> = user_rows.into_iter().collect();

        // Preload paid sums per order
        let paid_rows: Vec<(String, f64)> = sqlx::query_as(
            "SELECT p.order_id, COALESCE(SUM(p.amount), 0.0)
             FROM payment_records p
             JOIN pos_orders o ON o.id = p.order_id
             WHERE o.business_id = ?
             GROUP BY p.order_id")
            .bind(&bid).fetch_all(&self.db).await.unwrap_or_default();
        let paid_map: std::collections::HashMap<String, f64> = paid_rows.into_iter().collect();

        let start_date = q.start_date.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let end_date = q.end_date.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let status_filter = q.status.as_deref().map(str::trim).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"));
        let pay_status_filter = q.payment_status.as_deref().map(str::trim).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"));
        let table_filter = q.table.as_deref().map(str::trim).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"));
        let staff_filter = q.staff.as_deref().map(str::trim).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"));
        let search_filter = q.search.as_deref().map(str::trim).map(|s| s.trim_start_matches('#')).filter(|s| !s.is_empty());

        let mut filtered = Vec::new();
        for o in orders {
            let order_date = o.opened_at.get(0..10).unwrap_or("");
            if let Some(sd) = start_date {
                if order_date < sd { continue; }
            }
            if let Some(ed) = end_date {
                if order_date > ed { continue; }
            }

            let amount_paid = round_money(*paid_map.get(&o.id).unwrap_or(&0.0));
            let (payment_status, eff_balance) = Self::compute_payment_status_and_balance(
                &o.status, o.total_amount, o.discount, o.balance_due, amount_paid,
            );

            if let Some(sf) = status_filter {
                if sf.eq_ignore_ascii_case("partially_paid") || sf.eq_ignore_ascii_case("partial") {
                    if o.status != "partially_paid" && payment_status != "partial" {
                        continue;
                    }
                } else if !o.status.eq_ignore_ascii_case(sf) {
                    continue;
                }
            }

            if let Some(pf) = pay_status_filter {
                let pf_norm = if pf.eq_ignore_ascii_case("partially_paid") { "partial" } else { pf };
                if !payment_status.eq_ignore_ascii_case(pf_norm) {
                    continue;
                }
            }

            if let Some(tf) = table_filter {
                let tf_low = tf.to_lowercase();
                let matches_id = o.table_id.as_deref().map(|id| id.eq_ignore_ascii_case(tf)).unwrap_or(false);
                let matches_name = o.table_name.as_deref().map(|n| n.to_lowercase().contains(&tf_low)).unwrap_or(false);
                if !matches_id && !matches_name {
                    continue;
                }
            }

            let cashier_name = user_map.get(&o.cashier_id).cloned();
            if let Some(stf) = staff_filter {
                let stf_low = stf.to_lowercase();
                let matches_cashier_id = o.cashier_id.eq_ignore_ascii_case(stf);
                let matches_waiter_id = o.waitstaff_id.as_deref().map(|id| id.eq_ignore_ascii_case(stf)).unwrap_or(false);
                let matches_cashier_name = cashier_name.as_deref().map(|n| n.to_lowercase().contains(&stf_low)).unwrap_or(false);
                let matches_waiter_name = o.waitstaff_name.as_deref().map(|n| n.to_lowercase().contains(&stf_low)).unwrap_or(false);
                if !matches_cashier_id && !matches_waiter_id && !matches_cashier_name && !matches_waiter_name {
                    continue;
                }
            }

            let short_no = Self::short_order_no(&o.id);
            if let Some(q_str) = search_filter {
                let q_low = q_str.to_lowercase();
                let matches_short = short_no.to_lowercase().contains(&q_low);
                let matches_id = o.id.to_lowercase().contains(&q_low);
                let matches_cust = o.customer_name.as_deref().map(|c| c.to_lowercase().contains(&q_low)).unwrap_or(false);
                let matches_tbl = o.table_name.as_deref().map(|t| t.to_lowercase().contains(&q_low)).unwrap_or(false);
                if !matches_short && !matches_id && !matches_cust && !matches_tbl {
                    continue;
                }
            }

            filtered.push(OrderSummaryRow {
                id: o.id.clone(),
                order_number: format!("#{}", short_no),
                opened_at: o.opened_at,
                closed_at: o.closed_at,
                table_id: o.table_id,
                table_name: o.table_name,
                customer_id: o.customer_id,
                customer_name: o.customer_name,
                customer_phone: o.customer_phone,
                cashier_id: o.cashier_id,
                cashier_name,
                waitstaff_id: o.waitstaff_id,
                waitstaff_name: o.waitstaff_name,
                status: o.status,
                payment_status,
                total_amount: round_money(o.total_amount),
                discount: round_money(o.discount),
                amount_paid,
                balance_due: eff_balance,
            });
        }

        let total = filtered.len() as i64;
        let total_pages = ((total + limit - 1) / limit).max(1);
        let offset = ((page - 1) * limit) as usize;
        let items = filtered.into_iter().skip(offset).take(limit as usize).collect();

        Ok(OrdersPageResponse {
            items,
            total,
            page,
            limit,
            total_pages,
        })
    }

    /// Detailed view of a single order including items, VAT breakdown, discounts,
    /// payments with staff names, and chronological status history.
    pub async fn get_order_full_detail(&self, ctx: &TenantContext, order_id: &str) -> Result<OrderFullDetail, ApiError> {
        if !smeazy_common::roles::is_manager_or_admin(ctx) {
            return Err(ApiError::forbidden("Manager or cashier role required to view order details"));
        }
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();

        let order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=?")
            .bind(order_id).bind(&bid).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Order not found"))?;

        let (db_net, db_vat, discount_type, authorized_by): (f64, f64, Option<String>, Option<String>) = sqlx::query_as(
            "SELECT COALESCE(net_amount, 0.0), COALESCE(vat_amount, 0.0), discount_type, authorized_by FROM pos_orders WHERE id=?")
            .bind(order_id).fetch_one(&self.db).await.map_err(ApiError::from)?;

        let user_rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT u.id, COALESCE(NULLIF(TRIM(sr.full_name), ''), u.username)
             FROM users u
             LEFT JOIN staff_records sr ON sr.user_id = u.id")
            .fetch_all(&self.db).await.unwrap_or_default();
        let user_map: std::collections::HashMap<String, String> = user_rows.into_iter().collect();

        let cashier_name = user_map.get(&order.cashier_id).cloned();
        let authorized_by_name = authorized_by.as_ref().and_then(|uid| user_map.get(uid).cloned());

        let items = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE order_id=? ORDER BY added_at ASC")
            .bind(order_id).fetch_all(&self.db).await.map_err(ApiError::from)?;

        let raw_payments: Vec<(String, String, String, f64, Option<String>, Option<String>, String)> = sqlx::query_as(
            "SELECT id, order_id, method, amount, reference, confirmed_by, confirmed_at
             FROM payment_records WHERE order_id=? ORDER BY confirmed_at ASC")
            .bind(order_id).fetch_all(&self.db).await.map_err(ApiError::from)?;

        let mut payments = Vec::with_capacity(raw_payments.len());
        let mut amount_paid = 0.0;
        for (pid, oid, method, amount, reference, confirmed_by, confirmed_at) in raw_payments {
            let amt = round_money(amount);
            amount_paid = round_money(amount_paid + amt);
            let confirmed_by_name = confirmed_by.as_ref().and_then(|uid| user_map.get(uid).cloned());
            payments.push(PaymentDetailRecord {
                id: pid,
                order_id: oid,
                method,
                amount: amt,
                reference,
                confirmed_by,
                confirmed_by_name,
                confirmed_at,
            });
        }

        let (_pay_status, effective_balance) = Self::compute_payment_status_and_balance(
            &order.status, order.total_amount, order.discount, order.balance_due, amount_paid,
        );

        let (net_amount, vat_amount) = if db_net > 0.0 || db_vat > 0.0 || order.total_amount <= 0.0 {
            (round_money(db_net), round_money(db_vat))
        } else {
            let vat_rate: f64 = sqlx::query_scalar::<_, Option<String>>(
                "SELECT value FROM business_settings WHERE business_id=? AND key='vat_rate'")
                .bind(&bid).fetch_optional(&self.db).await.ok().flatten().flatten()
                .and_then(|v| v.parse::<f64>().ok()).unwrap_or(16.0) / 100.0;
            let eff_total = round_money((order.total_amount - order.discount).max(0.0));
            let v = round_money(eff_total * vat_rate);
            let n = round_money((eff_total - v).max(0.0));
            (n, v)
        };

        // Build chronological status history
        let mut status_history = Vec::new();
        status_history.push(OrderStatusEvent {
            timestamp: order.opened_at.clone(),
            event: "Order Opened".to_string(),
            actor: cashier_name.clone().or_else(|| Some(order.cashier_id.clone())),
            details: Some(format!("Opened on {}", order.table_name.as_deref().unwrap_or("Takeaway"))),
        });

        if let Some(ref k_at) = order.kitchen_sent_at {
            status_history.push(OrderStatusEvent {
                timestamp: k_at.clone(),
                event: "Sent to Kitchen".to_string(),
                actor: order.waitstaff_name.clone().or_else(|| cashier_name.clone()),
                details: None,
            });
        }

        for p in &payments {
            status_history.push(OrderStatusEvent {
                timestamp: p.confirmed_at.clone(),
                event: "Payment Recorded".to_string(),
                actor: p.confirmed_by_name.clone().or_else(|| p.confirmed_by.clone()),
                details: Some(format!(
                    "{} KES {:.2}{}",
                    p.method.to_uppercase(),
                    p.amount,
                    p.reference.as_deref().map(|r| format!(" ({})", r)).unwrap_or_default()
                )),
            });
        }

        let audit_rows: Vec<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT created_at, action, COALESCE(actor_name, actor_id), summary
             FROM audit_logs
             WHERE business_id=? AND entity_type='order' AND entity_id=?
             ORDER BY created_at ASC")
            .bind(&bid).bind(order_id).fetch_all(&self.db).await.unwrap_or_default();

        for (ts, action, actor_id, summary) in audit_rows {
            let actor = actor_id.as_ref().and_then(|uid| user_map.get(uid).cloned()).or(actor_id);
            status_history.push(OrderStatusEvent {
                timestamp: ts,
                event: action,
                actor,
                details: summary,
            });
        }

        status_history.sort_by(|a, b| a.timestamp.cmp(&b.timestamp));

        Ok(OrderFullDetail {
            order_number: format!("#{}", Self::short_order_no(&order.id)),
            order,
            cashier_name,
            net_amount,
            vat_amount,
            discount_type,
            authorized_by,
            authorized_by_name,
            amount_paid,
            effective_balance,
            items,
            payments,
            status_history,
        })
    }

    /// Log a receipt reprint in the audit log (who, when, which order) and return
    /// the current `OrderFullDetail` for rendering a COPY/DUPLICATE receipt.
    pub async fn reprint_order_receipt(&self, ctx: &TenantContext, order_id: &str) -> Result<OrderFullDetail, ApiError> {
        if !smeazy_common::roles::is_manager_or_admin(ctx) {
            return Err(ApiError::forbidden("Manager or cashier role required to reprint receipts"));
        }
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=?")
            .bind(order_id).bind(&bid).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Order not found"))?;

        let short_no = Self::short_order_no(order_id);
        let reprinted_at = chrono::Utc::now().to_rfc3339();
        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(
            &bid, "order.reprint_receipt", "order",
            format!("Reprinted COPY receipt for order #{}", short_no))
            .actor(ctx.user_id.to_string())
            .entity(order_id, format!("#{}", short_no))
            .meta(&serde_json::json!({
                "order_id": order_id,
                "order_number": format!("#{}", short_no),
                "reprinted_by": ctx.user_id.to_string(),
                "reprinted_at": reprinted_at,
                "status": order.status,
                "total_amount": order.total_amount,
                "balance_due": order.balance_due,
            }))).await;

        self.get_order_full_detail(ctx, order_id).await
    }
    
    pub async fn daily_summary(&self, business_id: &str, date: &str) -> Result<serde_json::Value, ApiError> {
        let row = sqlx::query_as::<_, (f64, i64, i64, i64)>(
            "SELECT COALESCE(SUM(total_amount),0), COUNT(*), COUNT(*) FILTER(WHERE status='paid'), COUNT(*) FILTER(WHERE status='voided')
             FROM pos_orders WHERE business_id=? AND DATE(opened_at)=?")
            .bind(business_id).bind(date).fetch_one(&self.db).await.map_err(ApiError::from)?;
        Ok(serde_json::json!({ "date": date, "total_revenue": row.0, "orders_total": row.1, "paid": row.2, "voided": row.3 }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use smeazy_common::test_support::TestFixture;

    fn make_pos_service(fx: &TestFixture) -> PosService {
        let inv = Arc::new(InventoryService::new(fx.db.clone()));
        let acc = Arc::new(AccommodationService::new(fx.db.clone()));
        PosService::new(fx.db.clone(), inv, acc)
    }

    #[tokio::test]
    async fn customer_create_attach_and_update_with_duplicate_phone_and_audit() {
        let fx = TestFixture::new().await;
        let svc = make_pos_service(&fx);
        let ctx = fx.cashier_ctx();

        let c1 = svc.create_customer(&ctx, CreateCustomerReq {
            name: "Alice Wanjiku".into(),
            phone: Some("0711000111".into()),
            email: None,
            notes: Some("VIP".into()),
        }).await.unwrap();
        assert_eq!(fx.audit_count("customer.create").await, 1);

        let c2 = svc.create_customer(&ctx, CreateCustomerReq {
            name: "Bob Otieno".into(),
            phone: Some("0722000222".into()),
            email: None,
            notes: None,
        }).await.unwrap();
        assert_eq!(fx.audit_count("customer.create").await, 2);

        // Duplicate phone on update must fail with CONFLICT
        let dup_err = svc.update_customer(&ctx, &c2.id, UpdateCustomerReq {
            name: "Bob Otieno".into(),
            phone: Some("0711000111".into()),
            notes: None,
        }).await.unwrap_err();
        assert_eq!(dup_err.code, "CONFLICT");

        // Empty name on update must fail with BAD_REQUEST
        let empty_err = svc.update_customer(&ctx, &c2.id, UpdateCustomerReq {
            name: "   ".into(),
            phone: Some("0722000222".into()),
            notes: None,
        }).await.unwrap_err();
        assert_eq!(empty_err.code, "BAD_REQUEST");

        // Valid update succeeds and writes audit log
        let updated = svc.update_customer(&ctx, &c1.id, UpdateCustomerReq {
            name: "Alice W. Mwangi".into(),
            phone: Some("0711999888".into()),
            notes: Some("Updated notes".into()),
        }).await.unwrap();
        assert_eq!(updated.name, "Alice W. Mwangi");
        assert_eq!(updated.phone.as_deref(), Some("0711999888"));
        assert_eq!(fx.audit_count("customer.update").await, 1);

        // Attach customer to order writes audit log
        let order = svc.create_order(&ctx, CreateOrderReq {
            table_id: None, table_name: Some("T1".into()), guest_count: Some(2),
            waitstaff_id: None, waitstaff_name: None, customer_name: None, customer_phone: None, notes: None,
        }).await.unwrap();
        svc.attach_customer(&ctx, &order.id, AttachCustomerReq {
            customer_id: Some(updated.id.clone()),
            name: updated.name.clone(),
            phone: updated.phone.clone(),
        }).await.unwrap();
        assert_eq!(fx.audit_count("order.attach_customer").await, 1);
    }

    #[tokio::test]
    async fn pay_tab_handles_cash_change_and_rejects_non_cash_overpayment() {
        let fx = TestFixture::new().await;
        let svc = make_pos_service(&fx);
        let ctx = fx.cashier_ctx();

        let order = svc.create_order(&ctx, CreateOrderReq {
            table_id: None, table_name: Some("T2".into()), guest_count: Some(1),
            waitstaff_id: None, waitstaff_name: None, customer_name: None, customer_phone: None, notes: None,
        }).await.unwrap();
        svc.attach_customer(&ctx, &order.id, AttachCustomerReq {
            customer_id: None,
            name: "Charlie Tab".into(),
            phone: Some("0733111222".into()),
        }).await.unwrap();
        svc.add_item(&ctx, &order.id, AddItemReq {
            item_id: None, name: "Nyama Choma".into(), sku: None, quantity: 1, unit_price: 850.0, notes: None,
        }).await.unwrap();

        // Open tab with KES 250 upfront -> balance_due = 600.0
        let tab_res = svc.checkout(&ctx, &order.id, CheckoutReq {
            payments: vec![ConfirmPaymentReq { method: "cash".into(), amount: 250.0, reference: None }],
            discount: None, discount_type: None, authorized_by: None, allow_partial: Some(true),
        }).await.unwrap();
        assert_eq!(tab_res.status, "tab");
        assert!((tab_res.balance_due - 600.0).abs() < 0.001);

        // Non-cash overpayment (M-Pesa KES 700 on KES 600 balance) must be rejected
        let mpesa_err = svc.pay_tab(&ctx, &order.id, PayTabReq {
            payments: vec![ConfirmPaymentReq { method: "mpesa".into(), amount: 700.0, reference: Some("QWE123".into()) }],
        }).await.unwrap_err();
        assert_eq!(mpesa_err.code, "BAD_REQUEST");

        // Cash overpayment (KES 1000 tendered on KES 600 balance) applies only 600 and returns 400 change
        let cash_res = svc.pay_tab(&ctx, &order.id, PayTabReq {
            payments: vec![ConfirmPaymentReq { method: "cash".into(), amount: 1000.0, reference: None }],
        }).await.unwrap();
        assert_eq!(cash_res.status, "paid");
        assert!((cash_res.paid - 600.0).abs() < 0.001);
        assert!((cash_res.change_due - 400.0).abs() < 0.001);
        assert!((cash_res.balance_due - 0.0).abs() < 0.001);
        assert_eq!(cash_res.payments.len(), 1);
        assert!((cash_res.payments[0].amount - 600.0).abs() < 0.001);

        // Verify payment_records in DB sum to exactly 850.0 (250 + 600), not 1250.0
        let total_recorded: f64 = sqlx::query_scalar("SELECT SUM(amount) FROM payment_records WHERE order_id=?")
            .bind(&order.id).fetch_one(&fx.db).await.unwrap();
        assert!((total_recorded - 850.0).abs() < 0.001);
    }

    #[tokio::test]
    async fn orders_history_filters_pagination_detail_and_reprint_audit() {
        let fx = TestFixture::new().await;
        let svc = make_pos_service(&fx);
        let cashier = fx.cashier_ctx();
        let waiter = fx.waitstaff_ctx();

        // 1. Paid order on Table 1
        let o1 = svc.create_order(&cashier, CreateOrderReq {
            table_id: None, table_name: Some("Table 1".into()), guest_count: Some(2),
            waitstaff_id: Some(waiter.user_id.to_string()), waitstaff_name: Some("Waiter One".into()),
            customer_name: None, customer_phone: None, notes: None,
        }).await.unwrap();
        svc.add_item(&cashier, &o1.id, AddItemReq {
            item_id: None, name: "Tusker".into(), sku: None, quantity: 2, unit_price: 300.0, notes: Some("Cold".into()),
        }).await.unwrap();
        svc.checkout(&cashier, &o1.id, CheckoutReq {
            payments: vec![ConfirmPaymentReq { method: "cash".into(), amount: 600.0, reference: None }],
            discount: None, discount_type: None, authorized_by: None, allow_partial: None,
        }).await.unwrap();

        // 2. Partial tab order on Table 2
        let o2 = svc.create_order(&cashier, CreateOrderReq {
            table_id: None, table_name: Some("Table 2".into()), guest_count: Some(1),
            waitstaff_id: None, waitstaff_name: None, customer_name: None, customer_phone: None, notes: None,
        }).await.unwrap();
        svc.attach_customer(&cashier, &o2.id, AttachCustomerReq {
            customer_id: None, name: "Diana Prince".into(), phone: Some("0744111222".into()),
        }).await.unwrap();
        svc.add_item(&cashier, &o2.id, AddItemReq {
            item_id: None, name: "Fish Fillet".into(), sku: None, quantity: 1, unit_price: 900.0, notes: None,
        }).await.unwrap();
        svc.checkout(&cashier, &o2.id, CheckoutReq {
            payments: vec![ConfirmPaymentReq { method: "mpesa".into(), amount: 400.0, reference: Some("MP123".into()) }],
            discount: None, discount_type: None, authorized_by: None, allow_partial: Some(true),
        }).await.unwrap();

        // 3. Voided order on Table 3
        let o3 = svc.create_order(&cashier, CreateOrderReq {
            table_id: None, table_name: Some("Table 3".into()), guest_count: Some(1),
            waitstaff_id: None, waitstaff_name: None, customer_name: None, customer_phone: None, notes: None,
        }).await.unwrap();
        svc.void_order(&cashier, &o3.id).await.unwrap();

        // Waitstaff is forbidden from dashboard orders history
        let forbidden = svc.list_all_orders(&waiter, ListOrdersQuery::default()).await.unwrap_err();
        assert_eq!(forbidden.code, "FORBIDDEN");

        // Cashier can list all 3 orders with pagination
        let page1 = svc.list_all_orders(&cashier, ListOrdersQuery {
            page: Some(1), limit: Some(2), ..Default::default()
        }).await.unwrap();
        assert_eq!(page1.total, 3);
        assert_eq!(page1.total_pages, 2);
        assert_eq!(page1.items.len(), 2);

        // Filter by payment_status = partial
        let partial = svc.list_all_orders(&cashier, ListOrdersQuery {
            payment_status: Some("partial".into()), ..Default::default()
        }).await.unwrap();
        assert_eq!(partial.total, 1);
        assert_eq!(partial.items[0].id, o2.id);
        assert!((partial.items[0].amount_paid - 400.0).abs() < 0.001);
        assert!((partial.items[0].balance_due - 500.0).abs() < 0.001);

        // Search by short order number
        let short_o1 = PosService::short_order_no(&o1.id);
        let searched = svc.list_all_orders(&cashier, ListOrdersQuery {
            search: Some(format!("#{}", short_o1)), ..Default::default()
        }).await.unwrap();
        assert_eq!(searched.total, 1);
        assert_eq!(searched.items[0].id, o1.id);

        // Order detail + Reprint receipt writes audit entry and updates status history
        let detail_before = svc.get_order_full_detail(&cashier, &o1.id).await.unwrap();
        assert_eq!(detail_before.items.len(), 1);
        assert_eq!(detail_before.payments.len(), 1);
        assert_eq!(fx.audit_count("order.reprint_receipt").await, 0);

        let reprinted = svc.reprint_order_receipt(&cashier, &o1.id).await.unwrap();
        assert_eq!(fx.audit_count("order.reprint_receipt").await, 1);
        assert!(reprinted.status_history.iter().any(|e| e.event == "order.reprint_receipt"));
    }
}
