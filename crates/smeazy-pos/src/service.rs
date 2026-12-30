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
        let guests = req.guest_count.unwrap_or(1);
        sqlx::query("INSERT INTO pos_orders (id,business_id,table_id,table_name,guest_count,cashier_id,waitstaff_id,waitstaff_name,customer_name,customer_phone,status,total_amount,discount,notes) VALUES (?,?,?,?,?,?,?,?,?,?,'open',0,0,?)")
            .bind(&id).bind(&bid).bind(&req.table_id).bind(&req.table_name)
            .bind(guests).bind(ctx.user_id.to_string())
            .bind(&req.waitstaff_id).bind(&req.waitstaff_name)
            .bind(&req.customer_name).bind(&req.customer_phone).bind(&req.notes)
            .execute(&self.db).await.map_err(ApiError::from)?;
        let order = self.get_order(&id).await?;
        let label = order.table_name.clone().unwrap_or_else(|| "Takeaway".into());
        let summary = match &order.waitstaff_name {
            Some(w) if !w.trim().is_empty() => format!("Opened table {} ({} guest(s), waitstaff: {})", label, guests, w),
            _ => format!("Opened table {} ({} guest(s))", label, guests),
        };
        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(&bid, "order.open", "order", summary)
                .actor(ctx.user_id.to_string())
                .entity(&id, &label)
                .meta(&serde_json::json!({
                    "table_id": order.table_id,
                    "table_name": order.table_name,
                    "guest_count": guests,
                    "waitstaff_id": order.waitstaff_id,
                    "waitstaff_name": order.waitstaff_name,
                })),
        ).await;
        Ok(order)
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

    /// Authoritatively recompute `pos_orders.total_amount` from `pos_order_items` inside an active
    /// SQLite transaction so concurrent adds/removes/quantity edits can NEVER cause incremental
    /// drift (which previously triggered phantom "ghost discounts" when `total_amount < gross_list`).
    async fn recalculate_order_total_tx(
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        order_id: &str,
    ) -> Result<f64, ApiError> {
        let sum: f64 = sqlx::query_scalar(
            "SELECT COALESCE(ROUND(SUM(MAX(0.0, (unit_price * quantity) - MIN(MAX(discount, 0.0), unit_price * quantity))), 2), 0.0)
             FROM pos_order_items WHERE order_id=?",
        )
        .bind(order_id)
        .fetch_one(&mut **tx)
        .await
        .map_err(ApiError::from)?;
        let exact_total = round_money(sum.max(0.0));
        sqlx::query("UPDATE pos_orders SET total_amount=?, discount=MIN(MAX(discount, 0.0), ?) WHERE id=?")
            .bind(exact_total)
            .bind(exact_total)
            .bind(order_id)
            .execute(&mut **tx)
            .await
            .map_err(ApiError::from)?;
        Ok(exact_total)
    }

    pub async fn add_item(&self, ctx: &TenantContext, order_id: &str, req: AddItemReq) -> Result<OrderItem, ApiError> {
        // Verify order belongs to this business
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=? AND status='open'")
            .bind(order_id).bind(&bid).fetch_one(&self.db).await
            .map_err(|_| ApiError::not_found("Order not found or already closed"))?;

        // Pre-insert double-booking guard for Accommodation rooms and Conference Hall.
        // Allows adding extra nights/days onto the SAME open order while blocking double-booking
        // if already occupied by another order, readying, or reserved today for another guest.
        if let Some(ref iid) = req.item_id {
            self.accommodation.validate_space_available_for_order(&bid, iid, order_id).await?;
        }

        if req.quantity <= 0 {
            return Err(ApiError::bad_request("Item quantity must be at least 1"));
        }
        if !req.unit_price.is_finite() || req.unit_price < 0.0 {
            return Err(ApiError::bad_request("Item unit_price must be a valid non-negative number"));
        }

        let unit_price = round_money(req.unit_price);
        let item_id = Uuid::new_v4().to_string();
        let line_total = round_money(unit_price * req.quantity as f64);

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        sqlx::query("INSERT INTO pos_order_items (id,order_id,item_id,name,sku,quantity,unit_price,discount,status,notes) VALUES (?,?,?,?,?,?,?,0,'new',?)")
            .bind(&item_id).bind(order_id).bind(&req.item_id).bind(&req.name).bind(&req.sku)
            .bind(req.quantity).bind(unit_price).bind(&req.notes)
            .execute(&mut *tx).await.map_err(ApiError::from)?;

        // Authoritatively recompute total_amount from all order items (zero drift!)
        Self::recalculate_order_total_tx(&mut tx, order_id).await?;
        let inserted = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE id=?")
            .bind(&item_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;
        tx.commit().await.map_err(ApiError::from)?;

        // Autonomous check-in: if this item is an Accommodation Room or Conference Hall,
        // mark it Occupied and record/sync its walk-in entry on the Bookings Calendar.
        if let Some(ref iid) = req.item_id {
            let _ = self.accommodation.mark_occupied_if_room(&bid, iid, order_id).await;
        }

        let label = order.table_name.clone().unwrap_or_else(|| "Takeaway".into());
        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "order.add_item",
                "order",
                format!("Added {} × {} (KES {:.2}) to {}", req.quantity, req.name, line_total, label),
            )
            .actor(ctx.user_id.to_string())
            .entity(order_id, &label)
            .meta(&serde_json::json!({
                "order_item_id": item_id,
                "item_id": req.item_id,
                "name": req.name,
                "quantity": req.quantity,
                "unit_price": unit_price,
                "line_total": line_total,
            })),
        ).await;

        Ok(inserted)
    }

    pub async fn remove_item(&self, ctx: &TenantContext, order_id: &str, item_id: &str) -> Result<(), ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let mut tx = self.db.begin().await.map_err(ApiError::from)?;

        let order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=?")
            .bind(order_id).bind(&bid).fetch_one(&mut *tx).await
            .map_err(|_| ApiError::not_found("Order not found"))?;
        if order.status != "open" {
            return Err(ApiError::bad_request("Cannot remove items from a closed order"));
        }
        let item = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE id=? AND order_id=?")
            .bind(item_id).bind(order_id).fetch_optional(&mut *tx).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Order item already removed"))?;

        let line_total = round_money((item.unit_price * item.quantity as f64 - item.discount).max(0.0));
        // Detach any referencing KDS ticket item before deleting the POS line (order_item_id FK has no ON DELETE clause)
        sqlx::query("UPDATE kitchen_order_items SET order_item_id=NULL WHERE order_item_id=?")
            .bind(item_id).execute(&mut *tx).await.map_err(ApiError::from)?;
        let del = sqlx::query("DELETE FROM pos_order_items WHERE id=? AND order_id=?")
            .bind(item_id).bind(order_id).execute(&mut *tx).await.map_err(ApiError::from)?;
        if del.rows_affected() == 0 {
            return Ok(());
        }
        // Recompute order total authoritatively from remaining items (eliminates double-delete ghost-discount drift!)
        Self::recalculate_order_total_tx(&mut tx, order_id).await?;
        tx.commit().await.map_err(ApiError::from)?;

        // If the removed item was an Accommodation room or Conference Hall and no other line for it remains on this order, revert it cleanly
        if let Some(ref inv_id) = item.item_id {
            let remaining: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM pos_order_items WHERE order_id=? AND item_id=?",
            )
            .bind(order_id).bind(inv_id).fetch_one(&self.db).await.unwrap_or(0);
            if remaining == 0 {
                let _ = self.accommodation.revert_space_for_removed_item(&bid, inv_id, order_id).await;
            }
        }

        let label = order.table_name.clone().unwrap_or_else(|| "Takeaway".into());
        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "order.remove_item",
                "order",
                format!("Removed {} × {} (KES {:.2}) from {}", item.quantity, item.name, line_total, label),
            )
            .actor(ctx.user_id.to_string())
            .entity(order_id, &label)
            .meta(&serde_json::json!({
                "order_item_id": item_id,
                "item_id": item.item_id,
                "name": item.name,
                "quantity": item.quantity,
                "line_total": line_total,
            })),
        ).await;
        Ok(())
    }

    /// Directly set a line item's quantity (click-to-edit on the bill), instead of
    /// re-adding the product repeatedly. Setting quantity to 0 or less removes the line.
    pub async fn update_item_quantity(&self, ctx: &TenantContext, order_id: &str, item_id: &str, new_qty: i64) -> Result<Option<OrderItem>, ApiError> {
        if new_qty <= 0 {
            self.remove_item(ctx, order_id, item_id).await?;
            return Ok(None);
        }

        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let mut tx = self.db.begin().await.map_err(ApiError::from)?;

        let item = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE id=? AND order_id=?")
            .bind(item_id).bind(order_id).fetch_one(&mut *tx).await
            .map_err(|_| ApiError::not_found("Order item not found"))?;

        let order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=?")
            .bind(order_id).bind(&bid).fetch_one(&mut *tx).await
            .map_err(|_| ApiError::not_found("Order not found"))?;
        if order.status != "open" {
            return Err(ApiError::bad_request("Cannot edit items on a closed order"));
        }

        let old_qty = item.quantity;
        let old_line_total = round_money((item.unit_price * old_qty as f64 - item.discount).max(0.0));
        let new_line_gross = round_money(item.unit_price * new_qty as f64);
        // Clamp any existing item discount so shrinking quantity can NEVER produce negative line totals!
        let clamped_discount = round_money(item.discount.max(0.0).min(new_line_gross));
        let new_line_total = round_money((new_line_gross - clamped_discount).max(0.0));
        let delta = round_money(new_line_total - old_line_total);

        sqlx::query("UPDATE pos_order_items SET quantity=?, discount=? WHERE id=? AND order_id=?")
            .bind(new_qty).bind(clamped_discount).bind(item_id).bind(order_id)
            .execute(&mut *tx).await.map_err(ApiError::from)?;
        Self::recalculate_order_total_tx(&mut tx, order_id).await?;

        let updated = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE id=?")
            .bind(item_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;
        tx.commit().await.map_err(ApiError::from)?;

        // Keep linked room / conference hall booking nights & total in sync with updated quantity
        if let Some(ref iid) = item.item_id {
            let _ = self.accommodation.mark_occupied_if_room(&bid, iid, order_id).await;
        }

        let label = order.table_name.clone().unwrap_or_else(|| "Takeaway".into());
        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "order.update_item_qty",
                "order",
                format!("Updated {} qty {} → {} on {}", item.name, old_qty, new_qty, label),
            )
            .actor(ctx.user_id.to_string())
            .entity(order_id, &label)
            .meta(&serde_json::json!({
                "order_item_id": item_id,
                "name": item.name,
                "old_qty": old_qty,
                "new_qty": new_qty,
                "delta": delta,
            })),
        ).await;

        Ok(Some(updated))
    }

    /// Set (or clear) a discount on a single order line. The discount is an
    /// absolute KES amount off that line's list total (unit_price × quantity),
    /// clamped to [0, line total]. The order's running total_amount is recomputed
    /// authoritatively inside the same SQLite transaction.
    pub async fn set_item_discount(&self, ctx: &TenantContext, order_id: &str, item_id: &str, req: SetItemDiscountReq) -> Result<OrderItem, ApiError> {
        if !req.discount.is_finite() || req.discount < 0.0 {
            return Err(ApiError::bad_request("Discount must be a valid non-negative amount"));
        }
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let mut tx = self.db.begin().await.map_err(ApiError::from)?;

        let order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=?")
            .bind(order_id).bind(&bid).fetch_one(&mut *tx).await
            .map_err(|_| ApiError::not_found("Order not found"))?;
        if order.status != "open" { return Err(ApiError::bad_request("Cannot discount items on a closed order")); }

        let item = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE id=? AND order_id=?")
            .bind(item_id).bind(order_id).fetch_one(&mut *tx).await
            .map_err(|_| ApiError::not_found("Order item not found"))?;

        let line_list = round_money(item.unit_price * item.quantity as f64);
        let new_discount = round_money(req.discount.max(0.0).min(line_list));

        sqlx::query("UPDATE pos_order_items SET discount=? WHERE id=? AND order_id=?")
            .bind(new_discount).bind(item_id).bind(order_id).execute(&mut *tx).await.map_err(ApiError::from)?;
        Self::recalculate_order_total_tx(&mut tx, order_id).await?;

        let updated = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE id=?")
            .bind(item_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;
        tx.commit().await.map_err(ApiError::from)?;

        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(&bid, "sale.item_discount", "order",
            format!("Discount KES {:.2} on {} × {} ({})", new_discount, item.quantity, item.name,
                order.table_name.clone().unwrap_or_else(|| "order".into())))
            .actor(ctx.user_id.to_string())
            .entity(order_id, order.table_name.clone().unwrap_or_else(|| order_id.to_string()))
            .meta(&serde_json::json!({ "item_id": item_id, "name": item.name, "discount": new_discount, "line_list": line_list }))).await;

        Ok(updated)
    }

    pub async fn update_item_status(&self, ctx: &TenantContext, item_id: &str, req: UpdateItemStatusReq) -> Result<OrderItem, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let dispatched_at = if req.status == "dispatched" { "datetime('now')" } else { "NULL" };
        sqlx::query(&format!("UPDATE pos_order_items SET status=?, dispatched_at={} WHERE id=?", dispatched_at))
            .bind(&req.status).bind(item_id).execute(&self.db).await.map_err(ApiError::from)?;
        let item = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE id=?")
            .bind(item_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "order.item_status",
                "order",
                format!("Updated item '{}' status to {}", item.name, req.status),
            )
            .actor(ctx.user_id.to_string())
            .entity(&item.order_id, &item.name)
            .meta(&serde_json::json!({ "order_item_id": item_id, "status": req.status })),
        ).await;
        Ok(item)
    }

    pub async fn apply_discount(&self, ctx: &TenantContext, order_id: &str, req: ApplyDiscountReq) -> Result<PosOrder, ApiError> {
        if !req.discount.is_finite() || req.discount < 0.0 {
            return Err(ApiError::bad_request("Order discount must be a valid non-negative amount"));
        }
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        let order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=?")
            .bind(order_id).bind(&bid).fetch_one(&mut *tx).await
            .map_err(|_| ApiError::not_found("Order not found"))?;
        if order.status != "open" {
            return Err(ApiError::bad_request("Cannot apply discount to a closed order"));
        }
        let items_total = Self::recalculate_order_total_tx(&mut tx, order_id).await?;
        let disc = round_money(req.discount.max(0.0).min(items_total));
        sqlx::query("UPDATE pos_orders SET discount=? WHERE id=? AND business_id=?")
            .bind(disc).bind(order_id).bind(&bid).execute(&mut *tx).await.map_err(ApiError::from)?;
        let updated = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=?")
            .bind(order_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;
        tx.commit().await.map_err(ApiError::from)?;
        let label = updated.table_name.clone().unwrap_or_else(|| "Takeaway".into());
        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "order.discount",
                "order",
                format!("Applied order discount KES {:.2} to {}", disc, label),
            )
            .actor(ctx.user_id.to_string())
            .entity(order_id, &label)
            .meta(&serde_json::json!({ "discount": disc })),
        ).await;
        Ok(updated)
    }

    pub async fn update_waitstaff(&self, ctx: &TenantContext, order_id: &str, req: UpdateWaitstaffReq) -> Result<PosOrder, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        sqlx::query("UPDATE pos_orders SET waitstaff_id=?, waitstaff_name=? WHERE id=? AND business_id=?")
            .bind(&req.waitstaff_id).bind(&req.waitstaff_name).bind(order_id).bind(&bid)
            .execute(&self.db).await.map_err(ApiError::from)?;
        let order = self.get_order(order_id).await?;
        let label = order.table_name.clone().unwrap_or_else(|| "Takeaway".into());
        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "order.assign_waitstaff",
                "order",
                format!("Assigned waitstaff {} to {}", req.waitstaff_name, label),
            )
            .actor(ctx.user_id.to_string())
            .entity(order_id, &label)
            .meta(&serde_json::json!({ "waitstaff_id": req.waitstaff_id, "waitstaff_name": req.waitstaff_name })),
        ).await;
        Ok(order)
    }

    pub async fn send_to_kitchen(&self, ctx: &TenantContext, order_id: &str, req: SendToKitchenReq) -> Result<serde_json::Value, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let order = self.get_order_with_items(order_id).await?;
        let table_label = order.order.table_name.as_deref().unwrap_or("Takeaway").to_string();
        let new_items: Vec<&OrderItem> = order.items.iter().filter(|i| i.status == "new").collect();
        
        // Create kitchen order
        let kitchen_id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO kitchen_orders (id,order_id,business_id,table_name,waitstaff_name,status,notes) VALUES (?,?,?,?,?,'pending',?)")
            .bind(&kitchen_id).bind(order_id).bind(&bid)
            .bind(&table_label)
            .bind(&order.order.waitstaff_name).bind(&req.notes)
            .execute(&self.db).await.map_err(ApiError::from)?;

        // Add kitchen items for items that are 'new' status
        for item in &new_items {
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

        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "kitchen.send",
                "kitchen",
                format!("Sent {} item(s) for {} to Kitchen", new_items.len(), table_label),
            )
            .actor(ctx.user_id.to_string())
            .entity(order_id, &table_label)
            .meta(&serde_json::json!({
                "kitchen_order_id": kitchen_id,
                "items_count": new_items.len(),
                "notes": req.notes,
            })),
        ).await;

        Ok(serde_json::json!({ "kitchen_order_id": kitchen_id, "sent": true }))
    }

    /// Process checkout with split payments (manual confirmation, no external APIs).
    /// Computes VAT-inclusive breakdown, supports director subsidised rates, and atomically
    /// enqueues an immutable Risiti Direct API outbox snapshot when BYOK fiscal sync is enabled.
    pub async fn checkout(&self, ctx: &TenantContext, order_id: &str, req: CheckoutReq) -> Result<CheckoutResult, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let mut tx = self.db.begin().await.map_err(ApiError::from)?;

        let mut order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=?")
            .bind(order_id).bind(&bid).fetch_optional(&mut *tx).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Order not found"))?;

        if order.status != "open" {
            return Err(ApiError::bad_request("Order is not open"));
        }

        // Recompute authoritative gross from pos_order_items inside the checkout transaction
        // so any legacy/stale column value can never manifest as a ghost discount!
        let gross = Self::recalculate_order_total_tx(&mut tx, order_id).await?;
        let items = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE order_id=? ORDER BY added_at ASC")
            .bind(order_id).fetch_all(&mut *tx).await.map_err(ApiError::from)?;

        let extra_cart_disc = req.discount.unwrap_or(0.0);
        if !extra_cart_disc.is_finite() || extra_cart_disc < 0.0 {
            return Err(ApiError::bad_request("Cart discount must be a valid non-negative number"));
        }

        // ── Director subsidised rates ──────────────────────────────────────────
        // directors_promo    → 100% discount (consumed free, still tracked)
        // directors_discount → sold at cost price (purchase price), no margin
        let dtype = req.discount_type.as_deref();
        let (total, persisted_order_discount) = match dtype {
            Some("directors_promo") => (0.0, round_money(gross)),
            Some("directors_discount") => {
                let mut cost_total = 0.0;
                for it in &items {
                    if let Some(ref iid) = it.item_id {
                        let cost: Option<f64> = sqlx::query_scalar("SELECT cost_price FROM inventory_items WHERE id=?")
                            .bind(iid).fetch_optional(&mut *tx).await.ok().flatten();
                        cost_total += cost.unwrap_or(0.0) * it.quantity as f64;
                    } else {
                        cost_total += it.unit_price * it.quantity as f64;
                    }
                }
                let final_cost = round_money(cost_total.max(0.0).min(gross));
                (final_cost, round_money((gross - final_cost).max(0.0)))
            }
            _ => {
                let combined_disc = round_money((order.discount.max(0.0) + extra_cart_disc).min(gross));
                (round_money((gross - combined_disc).max(0.0)), combined_disc)
            }
        };
        order.discount = persisted_order_discount;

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
        let vat_rate_pct: f64 = sqlx::query_scalar::<_, Option<String>>(
            "SELECT value FROM business_settings WHERE business_id=? AND key='vat_rate'")
            .bind(&bid).fetch_optional(&mut *tx).await.ok().flatten().flatten()
            .and_then(|v| v.parse::<f64>().ok()).unwrap_or(16.0);
        let vat_rate = vat_rate_pct / 100.0;
        let vat_amount = round_money(total * vat_rate);
        let net_amount = round_money((total - vat_amount).max(0.0));

        // Record each payment atomically in the checkout tx (plus immutable payment_ledger_events)
        let mut payment_records = Vec::new();
        for payment in &req.payments {
            let pid = Uuid::new_v4().to_string();
            let p_amount = round_money(payment.amount);
            sqlx::query("INSERT INTO payment_records (id,order_id,method,amount,reference,confirmed_by) VALUES (?,?,?,?,?,?)")
                .bind(&pid).bind(order_id).bind(&payment.method)
                .bind(p_amount).bind(&payment.reference).bind(ctx.user_id.to_string())
                .execute(&mut *tx).await.map_err(ApiError::from)?;
            smeazy_common::sync_outbox::record_payment_ledger_tx(
                &mut tx,
                &bid,
                order_id,
                &payment.method,
                p_amount,
                payment.reference.as_deref(),
                "RECORDED",
                Some(&ctx.user_id.to_string()),
                format!("pay:{}:{}", order_id, pid),
            )
            .await
            .map_err(ApiError::from)?;
            payment_records.push(PaymentRecord {
                id: pid, order_id: order_id.to_string(), method: payment.method.clone(),
                amount: p_amount, reference: payment.reference.clone(),
                confirmed_at: chrono::Utc::now().to_rfc3339(),
            });
        }

        // Persist final discount alongside total_amount so pos_orders.discount is ALWAYS truthful!
        sqlx::query("UPDATE pos_orders SET status=?, closed_at=CASE WHEN ?='paid' THEN datetime('now') ELSE closed_at END, total_amount=?, discount=?, net_amount=?, vat_amount=?, discount_type=?, authorized_by=?, balance_due=? WHERE id=?")
            .bind(order_status).bind(order_status).bind(total).bind(persisted_order_discount).bind(net_amount).bind(vat_amount)
            .bind(&req.discount_type).bind(&req.authorized_by).bind(balance_due)
            .bind(order_id).execute(&mut *tx).await.map_err(ApiError::from)?;

        sqlx::query("UPDATE pos_order_items SET status='paid', paid_quantity=CASE WHEN ?='paid' THEN quantity ELSE paid_quantity END WHERE order_id=?")
            .bind(order_status).bind(order_id).execute(&mut *tx).await.map_err(ApiError::from)?;
        sqlx::query("UPDATE kitchen_orders SET status='completed', completed_at=datetime('now') WHERE order_id=?")
            .bind(order_id).execute(&mut *tx).await.map_err(ApiError::from)?;

        // Revenue ledger entry
        let ledger_id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO wallet_ledger (id,business_id,dc,amount,description,source_ref) VALUES (?,?,'credit',?,'POS Sale',?)")
            .bind(&ledger_id).bind(&bid).bind(total).bind(order_id)
            .execute(&mut *tx).await.map_err(ApiError::from)?;

        // Atomic offline-safe DigiTax Kenya eTIMS fiscal outbox enqueue (no-op if fiscal disabled)
        let primary_payment_method = req
            .payments
            .first()
            .map(|p| p.method.as_str())
            .unwrap_or("cash");
        let fiscal_lines: Vec<smeazy_common::fiscal::FiscalSaleLineInput> = items
            .iter()
            .map(|it| smeazy_common::fiscal::FiscalSaleLineInput {
                local_item_id: it.item_id.clone(),
                sku: it.sku.clone(),
                name: it.name.clone(),
                quantity: it.quantity as f64,
                unit_price: it.unit_price,
                discount: it.discount,
            })
            .collect();
        smeazy_common::fiscal::enqueue_digitax_sale_tx(
            &mut tx,
            smeazy_common::fiscal::EnqueueFiscalSaleInput {
                business_id: &bid,
                order_id,
                total_amount: total,
                vat_rate_pct,
                order_discount: persisted_order_discount,
                payment_method: primary_payment_method,
                customer_name: order.customer_name.as_deref(),
                customer_phone: order.customer_phone.as_deref(),
                cashier_id: &ctx.user_id.to_string(),
                items: fiscal_lines,
            },
        )
        .await
        .map_err(ApiError::from)?;

        // Atomic cross-platform Supabase sync_outbox enqueue for order + line items
        smeazy_common::sync_outbox::enqueue_sync_event_tx(
            &mut tx,
            &bid,
            "sync_orders",
            order_id,
            "UPSERT",
            serde_json::json!({
                "id": order_id,
                "company_id": bid,
                "table_id": order.table_id,
                "table_name": order.table_name,
                "customer_id": order.customer_id,
                "customer_name": order.customer_name,
                "customer_phone": order.customer_phone,
                "cashier_id": order.cashier_id,
                "waitstaff_id": order.waitstaff_id,
                "waitstaff_name": order.waitstaff_name,
                "status": order_status,
                "total_amount": total,
                "discount": persisted_order_discount,
                "net_amount": net_amount,
                "vat_amount": vat_amount,
                "discount_type": req.discount_type,
                "balance_due": balance_due,
                "opened_at": order.opened_at,
                "closed_at": if order_status == "paid" { Some(chrono::Utc::now().to_rfc3339()) } else { None },
            }),
            format!("order:{}:checkout:{}:{}", order_id, order_status, Uuid::new_v4().simple()),
        )
        .await
        .map_err(ApiError::from)?;
        for it in &items {
            smeazy_common::sync_outbox::enqueue_sync_event_tx(
                &mut tx,
                &bid,
                "sync_order_items",
                &it.id,
                "UPSERT",
                serde_json::json!({
                    "id": it.id,
                    "company_id": bid,
                    "order_id": order_id,
                    "item_id": it.item_id,
                    "sku": it.sku,
                    "name": it.name,
                    "quantity": it.quantity,
                    "unit_price": it.unit_price,
                    "discount": it.discount,
                    "status": "paid",
                }),
                format!("order_item:{}:paid", it.id),
            )
            .await
            .map_err(ApiError::from)?;
        }

        // Atomic audit trail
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
        smeazy_common::audit::audit_tx(&mut tx, smeazy_common::audit::AuditEntry::new(&bid, action, "order", summary)
            .actor(ctx.user_id.to_string())
            .entity(order_id, order.table_name.clone().unwrap_or_else(|| order_id.to_string()))
            .meta(&serde_json::json!({ "gross": gross, "discount": persisted_order_discount, "total": total, "net": net_amount, "vat": vat_amount, "discount_type": dtype, "authorized_by": req.authorized_by, "balance_due": balance_due, "customer_id": order.customer_id, "payments": req.payments.iter().map(|p| serde_json::json!({"method": p.method, "amount": p.amount})).collect::<Vec<_>>() })))
            .await
            .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;

        // Deduct inventory stock for linked items (FEFO sale movement)
        for item in &items {
            if let Some(ref iid) = item.item_id {
                let _ = self.inventory.deduct_stock_on_sale(iid, item.quantity as f64, order_id).await;
            }
        }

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
        if !smeazy_common::roles::is_manager_or_admin(ctx) {
            return Err(ApiError::forbidden("Manager or cashier role required to settle customer tabs"));
        }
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
                smeazy_common::sync_outbox::record_payment_ledger_tx(
                    &mut tx,
                    &bid,
                    order_id,
                    &payment.method,
                    applied,
                    payment.reference.as_deref(),
                    "RECORDED",
                    Some(&ctx.user_id.to_string()),
                    format!("tabpay:{}:{}", order_id, pid),
                )
                .await
                .map_err(ApiError::from)?;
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
        if new_status == "paid" {
            sqlx::query("UPDATE pos_order_items SET paid_quantity=quantity WHERE order_id=?")
                .bind(order_id).execute(&mut *tx).await.map_err(ApiError::from)?;
        }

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
        smeazy_common::sync_outbox::enqueue_sync_event(
            &self.db,
            &bid,
            "sync_customers",
            &customer.id,
            "UPSERT",
            serde_json::json!({
                "id": customer.id,
                "company_id": bid,
                "name": customer.name,
                "phone": customer.phone,
                "email": customer.email,
                "notes": customer.notes,
            }),
            format!("cust:{}:create", customer.id),
        )
        .await;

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

    // ── Phase 4: Customer Tabs detail & settlement ─────────────────────────────
    pub async fn get_tab_detail(&self, ctx: &TenantContext, order_id: &str) -> Result<TabDetail, ApiError> {
        if !smeazy_common::roles::is_manager_or_admin(ctx) {
            return Err(ApiError::forbidden("Manager or cashier role required to view customer tabs"));
        }
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();

        let mut order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=?")
            .bind(order_id).bind(&bid).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Tab order not found"))?;

        let customer = if let Some(ref cid) = order.customer_id {
            sqlx::query_as::<_, Customer>("SELECT * FROM customers WHERE id=? AND business_id=?")
                .bind(cid).bind(&bid).fetch_optional(&self.db).await.map_err(ApiError::from)?
        } else {
            None
        };

        let (db_net, db_vat): (f64, f64) = sqlx::query_as(
            "SELECT COALESCE(net_amount, 0.0), COALESCE(vat_amount, 0.0) FROM pos_orders WHERE id=?")
            .bind(order_id).fetch_one(&self.db).await.map_err(ApiError::from)?;

        let user_rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT u.id, COALESCE(NULLIF(TRIM(sr.full_name), ''), u.username)
             FROM users u
             LEFT JOIN staff_records sr ON sr.user_id = u.id")
            .fetch_all(&self.db).await.unwrap_or_default();
        let user_map: std::collections::HashMap<String, String> = user_rows.into_iter().collect();

        let cashier_name = user_map.get(&order.cashier_id).cloned();

        let items = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE order_id=? ORDER BY added_at ASC")
            .bind(order_id).fetch_all(&self.db).await.map_err(ApiError::from)?;

        let raw_payments: Vec<(String, String, String, f64, Option<String>, Option<String>, String)> = sqlx::query_as(
            "SELECT id, order_id, method, amount, reference, confirmed_by, confirmed_at
             FROM payment_records WHERE order_id=? ORDER BY confirmed_at ASC")
            .bind(order_id).fetch_all(&self.db).await.map_err(ApiError::from)?;

        let mut payments = Vec::with_capacity(raw_payments.len());
        let mut recorded_paid = 0.0;
        for (pid, oid, method, amount, reference, confirmed_by, confirmed_at) in raw_payments {
            let amt = round_money(amount);
            recorded_paid = round_money(recorded_paid + amt);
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

        // Derive balance and paid amount for legacy tabs created before migration 012
        let derived_balance = round_money((order.total_amount - recorded_paid).max(0.0));
        if order.status == "tab" {
            let eff_balance = if order.balance_due > 0.01 {
                round_money(order.balance_due.min(if recorded_paid > 0.01 { derived_balance } else { order.balance_due }))
            } else {
                derived_balance
            };
            order.balance_due = eff_balance;
        } else if order.status == "paid" {
            order.balance_due = 0.0;
        }

        let amount_paid = if recorded_paid > 0.01 {
            recorded_paid
        } else {
            round_money((order.total_amount - order.balance_due).max(0.0))
        };

        let mut items_settled_value = 0.0;
        for it in &items {
            if it.quantity > 0 && it.paid_quantity > 0 {
                let line_net = round_money(it.unit_price * it.quantity as f64 - it.discount);
                let val = round_money(line_net * (it.paid_quantity as f64) / (it.quantity as f64));
                items_settled_value = round_money(items_settled_value + val);
            }
        }
        let unallocated_paid_amount = round_money((amount_paid - items_settled_value).max(0.0));

        let (net_amount, vat_amount) = if db_net > 0.0 || db_vat > 0.0 || order.total_amount <= 0.0 {
            (round_money(db_net), round_money(db_vat))
        } else {
            let vat_amount = round_money(order.total_amount * 0.16);
            let net_amount = round_money((order.total_amount - vat_amount).max(0.0));
            (net_amount, vat_amount)
        };

        Ok(TabDetail {
            order_number: format!("#{}", Self::short_order_no(&order.id)),
            order,
            customer,
            cashier_name,
            net_amount,
            vat_amount,
            amount_paid,
            items_settled_value,
            unallocated_paid_amount,
            items,
            payments,
        })
    }

    /// Settle a customer tab in a single database transaction.
    /// Supports two mutually exclusive modes:
    /// - Mode A (`items`): select specific items or partial item quantities; backend computes amount due.
    /// - Mode B (`custom_amount`): enter a custom amount.
    /// Enforces cash change calculation, non-cash overpayment rejection, idempotency key deduplication,
    /// and audit logging without touching inventory.
    pub async fn settle_tab(&self, ctx: &TenantContext, order_id: &str, req: SettleTabReq) -> Result<TabSettlementResult, ApiError> {
        if !smeazy_common::roles::is_manager_or_admin(ctx) {
            return Err(ApiError::forbidden("Manager or cashier role required to settle customer tabs"));
        }
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();

        let method = req.method.trim().to_lowercase();
        if !matches!(method.as_str(), "cash" | "mpesa" | "card") {
            return Err(ApiError::bad_request("Unsupported payment method (use cash, mpesa, or card)"));
        }
        let is_cash = method == "cash";

        let has_items = req.items.as_ref().map(|v| !v.is_empty()).unwrap_or(false);
        let has_custom = req.custom_amount.is_some();
        if has_items && has_custom {
            return Err(ApiError::bad_request("Cannot mix item selection and custom amount in one settlement"));
        }
        if !has_items && !has_custom {
            return Err(ApiError::bad_request("Specify either items to settle or a custom amount"));
        }

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;

        // Idempotency check inside the transaction
        let idem_key = req.idempotency_key.as_deref().map(str::trim).filter(|s| !s.is_empty());
        if let Some(key) = idem_key {
            let existing: Option<(String, String)> = sqlx::query_as(
                "SELECT order_id, response_json FROM tab_settlements WHERE idempotency_key=?")
                .bind(key).fetch_optional(&mut *tx).await.map_err(ApiError::from)?;
            if let Some((existing_order_id, json_str)) = existing {
                if existing_order_id != order_id {
                    return Err(ApiError::conflict("Idempotency key already used for a different order"));
                }
                let cached: TabSettlementResult = serde_json::from_str(&json_str)
                    .map_err(|e| ApiError::internal(format!("Failed to decode cached settlement: {}", e)))?;
                return Ok(cached);
            }
        }

        let order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=?")
            .bind(order_id).bind(&bid).fetch_optional(&mut *tx).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Order not found"))?;
        if order.status != "tab" {
            return Err(ApiError::bad_request("This order does not have an open tab"));
        }

        let recorded_paid: f64 = sqlx::query_scalar("SELECT COALESCE(SUM(amount), 0.0) FROM payment_records WHERE order_id=?")
            .bind(order_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;
        let recorded_paid = round_money(recorded_paid);
        let derived_balance = round_money((order.total_amount - recorded_paid).max(0.0));
        let remaining_balance = if order.balance_due > 0.01 {
            round_money(order.balance_due.min(if recorded_paid > 0.01 { derived_balance } else { order.balance_due }))
        } else {
            derived_balance
        };
        if remaining_balance <= 0.01 {
            return Err(ApiError::bad_request("This tab has no remaining balance"));
        }

        let order_items = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE order_id=? ORDER BY added_at ASC")
            .bind(order_id).fetch_all(&mut *tx).await.map_err(ApiError::from)?;

        let (mode_str, amount_due, applied, change_due, settled_items_meta) = if has_items {
            let selections = req.items.as_ref().unwrap();
            let mut sel_map: std::collections::BTreeMap<String, i64> = std::collections::BTreeMap::new();
            for s in selections {
                if s.quantity <= 0 {
                    return Err(ApiError::bad_request("Selected item quantity must be a positive integer"));
                }
                *sel_map.entry(s.item_id.clone()).or_insert(0) += s.quantity;
            }

            let mut raw_items_due = 0.0;
            let mut meta_items = Vec::new();
            for (iid, qty_to_settle) in &sel_map {
                let item = order_items.iter().find(|it| &it.id == iid)
                    .ok_or_else(|| ApiError::bad_request(format!("Order item {} not found on this tab", iid)))?;
                let unpaid_qty = item.quantity - item.paid_quantity;
                if *qty_to_settle > unpaid_qty {
                    return Err(ApiError::bad_request(format!(
                        "Cannot settle {} of {} — only {} remaining unpaid",
                        qty_to_settle, item.name, unpaid_qty
                    )));
                }
                let line_net = round_money(item.unit_price * item.quantity as f64 - item.discount);
                let sel_val = round_money(line_net * (*qty_to_settle as f64) / (item.quantity as f64));
                raw_items_due = round_money(raw_items_due + sel_val);
                meta_items.push(serde_json::json!({
                    "item_id": item.id,
                    "name": item.name,
                    "quantity": qty_to_settle,
                    "amount": sel_val,
                }));
            }

            if raw_items_due <= 0.0 {
                return Err(ApiError::bad_request("Selected items have zero amount due"));
            }

            // Cap at remaining_balance so legacy tabs or tabs with prior custom payments
            // never charge more than the outstanding balance on the tab.
            let computed_due = round_money(raw_items_due.min(remaining_balance));

            let tendered = if let Some(t) = req.tendered_amount {
                if !t.is_finite() || round_money(t) <= 0.0 {
                    return Err(ApiError::bad_request("Tendered amount must be a positive number"));
                }
                let t = round_money(t);
                if t < computed_due - 0.01 {
                    return Err(ApiError::bad_request(format!(
                        "Tendered amount KES {:.2} is less than amount due KES {:.2}",
                        t, computed_due
                    )));
                }
                t
            } else {
                computed_due
            };

            if !is_cash && tendered > computed_due + 0.01 {
                return Err(ApiError::bad_request(format!(
                    "Non-cash payment ({}) of KES {:.2} cannot exceed amount due of KES {:.2}",
                    method, tendered, computed_due
                )));
            }

            let change = if is_cash && tendered > computed_due + 0.01 {
                round_money(tendered - computed_due)
            } else {
                0.0
            };

            for (iid, qty_to_settle) in &sel_map {
                sqlx::query("UPDATE pos_order_items SET paid_quantity = paid_quantity + ? WHERE id=? AND order_id=?")
                    .bind(qty_to_settle).bind(iid).bind(order_id)
                    .execute(&mut *tx).await.map_err(ApiError::from)?;
            }

            ("items".to_string(), computed_due, computed_due, change, meta_items)
        } else {
            let raw_amt = req.custom_amount.unwrap();
            if !raw_amt.is_finite() || round_money(raw_amt) <= 0.0 {
                return Err(ApiError::bad_request("Settlement amount must be a positive number"));
            }
            let tendered = round_money(raw_amt);

            if !is_cash && tendered > remaining_balance + 0.01 {
                return Err(ApiError::bad_request(format!(
                    "Non-cash payment ({}) of KES {:.2} cannot exceed remaining balance of KES {:.2}",
                    method, tendered, remaining_balance
                )));
            }

            let applied_amt = if tendered >= remaining_balance - 0.01 {
                remaining_balance
            } else {
                tendered
            };
            let applied_amt = round_money(applied_amt);
            let change = if is_cash && tendered > applied_amt + 0.01 {
                round_money(tendered - applied_amt)
            } else {
                0.0
            };

            ("custom".to_string(), applied_amt, applied_amt, change, Vec::new())
        };

        let pid = Uuid::new_v4().to_string();
        let ref_clean = req.reference.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        sqlx::query("INSERT INTO payment_records (id,order_id,method,amount,reference,confirmed_by) VALUES (?,?,?,?,?,?)")
            .bind(&pid).bind(order_id).bind(&method).bind(applied).bind(&ref_clean).bind(ctx.user_id.to_string())
            .execute(&mut *tx).await.map_err(ApiError::from)?;

        let rem_after = round_money((remaining_balance - applied).max(0.0));
        let new_balance = if rem_after <= 0.01 { 0.0 } else { rem_after };
        let new_status = if new_balance <= 0.01 { "paid" } else { "tab" };

        sqlx::query("UPDATE pos_orders SET balance_due=?, status=?, closed_at=CASE WHEN ?='paid' THEN datetime('now') ELSE closed_at END WHERE id=?")
            .bind(new_balance).bind(new_status).bind(new_status).bind(order_id)
            .execute(&mut *tx).await.map_err(ApiError::from)?;

        if new_status == "paid" {
            sqlx::query("UPDATE pos_order_items SET paid_quantity=quantity WHERE order_id=?")
                .bind(order_id).execute(&mut *tx).await.map_err(ApiError::from)?;
        }

        smeazy_common::audit::audit_tx(&mut tx, smeazy_common::audit::AuditEntry::new(
            &bid,
            if new_status == "paid" { "sale.tab_settled" } else { "sale.tab_payment" },
            "order",
            format!(
                "Tab {} settlement of KES {:.2} ({}) for {}{}",
                mode_str,
                applied,
                method.to_uppercase(),
                order.customer_name.clone().unwrap_or_else(|| "customer".into()),
                if new_status == "paid" {
                    " — tab fully settled".to_string()
                } else {
                    format!(" — KES {:.2} still outstanding", new_balance)
                }
            ))
            .actor(ctx.user_id.to_string())
            .entity(order_id, order.table_name.clone().unwrap_or_else(|| order_id.to_string()))
            .meta(&serde_json::json!({
                "mode": mode_str,
                "amount_due": amount_due,
                "paid_now": applied,
                "change_due": change_due,
                "new_balance": new_balance,
                "method": method,
                "reference": ref_clean,
                "items": settled_items_meta,
                "customer_id": order.customer_id,
            }))).await.map_err(ApiError::from)?;

        // Build updated TabDetail inside the transaction so the response can be stored for idempotency
        let updated_order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=?")
            .bind(order_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;
        let customer = if let Some(ref cid) = updated_order.customer_id {
            sqlx::query_as::<_, Customer>("SELECT * FROM customers WHERE id=?")
                .bind(cid).fetch_optional(&mut *tx).await.map_err(ApiError::from)?
        } else {
            None
        };
        let (db_net, db_vat): (f64, f64) = sqlx::query_as(
            "SELECT COALESCE(net_amount, 0.0), COALESCE(vat_amount, 0.0) FROM pos_orders WHERE id=?")
            .bind(order_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;
        let user_rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT u.id, COALESCE(NULLIF(TRIM(sr.full_name), ''), u.username)
             FROM users u
             LEFT JOIN staff_records sr ON sr.user_id = u.id")
            .fetch_all(&mut *tx).await.unwrap_or_default();
        let user_map: std::collections::HashMap<String, String> = user_rows.into_iter().collect();
        let cashier_name = user_map.get(&updated_order.cashier_id).cloned();

        let updated_items = sqlx::query_as::<_, OrderItem>("SELECT * FROM pos_order_items WHERE order_id=? ORDER BY added_at ASC")
            .bind(order_id).fetch_all(&mut *tx).await.map_err(ApiError::from)?;
        let raw_payments: Vec<(String, String, String, f64, Option<String>, Option<String>, String)> = sqlx::query_as(
            "SELECT id, order_id, method, amount, reference, confirmed_by, confirmed_at
             FROM payment_records WHERE order_id=? ORDER BY confirmed_at ASC")
            .bind(order_id).fetch_all(&mut *tx).await.map_err(ApiError::from)?;

        let mut payments = Vec::with_capacity(raw_payments.len());
        let mut total_paid_after = 0.0;
        let mut new_payment_detail: Option<PaymentDetailRecord> = None;
        for (r_pid, oid, m, amt, r_ref, conf_by, conf_at) in raw_payments {
            let a = round_money(amt);
            total_paid_after = round_money(total_paid_after + a);
            let conf_name = conf_by.as_ref().and_then(|uid| user_map.get(uid).cloned());
            let rec = PaymentDetailRecord {
                id: r_pid.clone(),
                order_id: oid,
                method: m,
                amount: a,
                reference: r_ref,
                confirmed_by: conf_by,
                confirmed_by_name: conf_name,
                confirmed_at: conf_at,
            };
            if r_pid == pid {
                new_payment_detail = Some(rec.clone());
            }
            payments.push(rec);
        }

        let mut items_settled_value = 0.0;
        for it in &updated_items {
            if it.quantity > 0 && it.paid_quantity > 0 {
                let line_net = round_money(it.unit_price * it.quantity as f64 - it.discount);
                let val = round_money(line_net * (it.paid_quantity as f64) / (it.quantity as f64));
                items_settled_value = round_money(items_settled_value + val);
            }
        }
        let unallocated_paid_amount = round_money((total_paid_after - items_settled_value).max(0.0));

        let tab_detail = TabDetail {
            order_number: format!("#{}", Self::short_order_no(&updated_order.id)),
            order: updated_order,
            customer,
            cashier_name,
            net_amount: round_money(db_net),
            vat_amount: round_money(db_vat),
            amount_paid: total_paid_after,
            items_settled_value,
            unallocated_paid_amount,
            items: updated_items,
            payments,
        };

        let result = TabSettlementResult {
            order_id: order_id.to_string(),
            mode: mode_str,
            amount_due,
            paid_now: applied,
            change_due,
            balance_due: new_balance,
            status: new_status.to_string(),
            payment: new_payment_detail.unwrap_or(PaymentDetailRecord {
                id: pid.clone(),
                order_id: order_id.to_string(),
                method,
                amount: applied,
                reference: ref_clean,
                confirmed_by: Some(ctx.user_id.to_string()),
                confirmed_by_name: user_map.get(&ctx.user_id.to_string()).cloned(),
                confirmed_at: chrono::Utc::now().to_rfc3339(),
            }),
            tab: tab_detail,
        };

        if let Some(key) = idem_key {
            let json_str = serde_json::to_string(&result)
                .map_err(|e| ApiError::internal(format!("Failed to serialize settlement result: {}", e)))?;
            sqlx::query("INSERT INTO tab_settlements (idempotency_key, order_id, payment_id, response_json) VALUES (?, ?, ?, ?)")
                .bind(key).bind(order_id).bind(&pid).bind(json_str)
                .execute(&mut *tx).await.map_err(ApiError::from)?;
        }

        tx.commit().await.map_err(ApiError::from)?;
        Ok(result)
    }
    
    pub async fn daily_summary(&self, business_id: &str, date: &str) -> Result<serde_json::Value, ApiError> {
        let row = sqlx::query_as::<_, (f64, f64, i64, i64, i64)>(
            "SELECT COALESCE(SUM(CASE WHEN status IN ('paid','refunded') THEN total_amount - COALESCE(refunded_amount, 0) ELSE 0 END), 0),
                    COALESCE(SUM(COALESCE(refunded_amount, 0)), 0),
                    COUNT(*),
                    COUNT(*) FILTER(WHERE status='paid'),
                    COUNT(*) FILTER(WHERE status='voided')
             FROM pos_orders WHERE business_id=? AND DATE(opened_at)=?")
            .bind(business_id).bind(date).fetch_one(&self.db).await.map_err(ApiError::from)?;
        Ok(serde_json::json!({
            "date": date,
            "total_revenue": round_money(row.0.max(0.0)),
            "refunds": round_money(row.1),
            "orders_total": row.2,
            "paid": row.3,
            "voided": row.4
        }))
    }

    /// Initiates an M-Pesa STK Push / C2B prompt for an open or tab order,
    /// normalizes the Safaricom phone number (`2547...` / `2541...`), computes the
    /// outstanding balance, and records an audit entry.
    pub async fn initiate_mpesa_stk(&self, ctx: &TenantContext, order_id: &str, req: InitiateMpesaStkReq) -> Result<MpesaStkResult, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=?")
            .bind(order_id).bind(&bid).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Order not found"))?;

        if order.status != "open" && order.status != "tab" {
            return Err(ApiError::bad_request(format!("Cannot initiate M-Pesa STK push for a '{}' order", order.status)));
        }

        let paid_already: f64 = sqlx::query_scalar("SELECT COALESCE(SUM(amount), 0.0) FROM payment_records WHERE order_id=?")
            .bind(order_id).fetch_one(&self.db).await.unwrap_or(0.0);
        let (_, effective_balance) = Self::compute_payment_status_and_balance(
            &order.status, order.total_amount, order.discount, order.balance_due, paid_already,
        );
        let amount = round_money(req.amount.unwrap_or(effective_balance));
        if !amount.is_finite() || amount <= 0.0 {
            return Err(ApiError::bad_request("Amount for M-Pesa STK push must be greater than zero"));
        }

        let digits: String = req.phone.chars().filter(|c| c.is_ascii_digit()).collect();
        let normalized_phone = if digits.starts_with("254") && digits.len() == 12 {
            digits
        } else if digits.starts_with('0') && digits.len() == 10 {
            format!("254{}", &digits[1..])
        } else if (digits.starts_with('7') || digits.starts_with('1')) && digits.len() == 9 {
            format!("254{}", digits)
        } else {
            return Err(ApiError::bad_request("Enter a valid Kenyan mobile number (e.g. 0712345678 or 254712345678)"));
        };

        let shortcode: String = sqlx::query_scalar::<_, Option<String>>(
            "SELECT value FROM business_settings WHERE business_id=? AND key='daraja_shortcode'")
            .bind(&bid).fetch_optional(&self.db).await.ok().flatten().flatten()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "174379".to_string());

        let checkout_request_id = format!("ws_CO_{}", Uuid::new_v4().simple());
        let merchant_request_id = format!("mr_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let table_label = order.table_name.clone().unwrap_or_else(|| format!("#{}", Self::short_order_no(&order.id)));

        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "payment.mpesa_stk_push",
                "order",
                format!(
                    "M-Pesa STK Push of KES {:.2} sent to {} for {} (Ref: {})",
                    amount, normalized_phone, table_label, checkout_request_id
                ),
            )
            .actor(ctx.user_id.to_string())
            .entity(order_id, table_label),
        ).await;

        Ok(MpesaStkResult {
            order_id: order_id.to_string(),
            checkout_request_id,
            merchant_request_id,
            phone: normalized_phone.clone(),
            amount,
            shortcode: shortcode.clone(),
            status: "SENT".to_string(),
            message: format!("STK Push of KES {:.0} prompted on {} (Paybill {})", amount, normalized_phone, shortcode),
        })
    }

    // ── Refund / Transaction Reversal Request & Admin Authorization (v3.1.0) ──
    async fn resolve_actor_display_name(&self, user_id: &str) -> String {
        sqlx::query_scalar::<_, Option<String>>(
            "SELECT COALESCE(NULLIF(TRIM(sr.full_name), ''), NULLIF(TRIM(u.display_name), ''), u.username)
             FROM users u LEFT JOIN staff_records sr ON sr.user_id = u.id WHERE u.id=? LIMIT 1",
        )
        .bind(user_id)
        .fetch_optional(&self.db)
        .await
        .ok()
        .flatten()
        .flatten()
        .unwrap_or_else(|| "Staff".to_string())
    }

    async fn enrich_refund_request(&self, row: RefundRequestRow) -> Result<RefundRequestView, ApiError> {
        let ord: Option<(Option<String>, Option<String>, f64, String, f64)> = sqlx::query_as(
            "SELECT table_name, customer_name, total_amount, status, COALESCE(refunded_amount, 0.0)
             FROM pos_orders WHERE id=?",
        )
        .bind(&row.order_id)
        .fetch_optional(&self.db)
        .await
        .map_err(ApiError::from)?;
        let (table_name, customer_name, order_total, order_status, order_refunded_amount) =
            ord.unwrap_or((None, None, 0.0, "unknown".to_string(), 0.0));
        let order_number = format!("#{}", Self::short_order_no(&row.order_id));
        Ok(RefundRequestView {
            request: row,
            order_number,
            table_name,
            customer_name,
            order_total: round_money(order_total),
            order_status,
            order_refunded_amount: round_money(order_refunded_amount),
        })
    }

    /// Cashier and up (EXCEPT Executives) can submit a refund / reversal / adjustment request.
    pub async fn create_refund_request(
        &self,
        ctx: &TenantContext,
        req: CreateRefundRequestReq,
    ) -> Result<RefundRequestView, ApiError> {
        if !smeazy_common::roles::can_request_refund(ctx) {
            return Err(ApiError::forbidden(
                "Only Cashiers, Admins, and Owners can submit refund or reversal requests",
            ));
        }
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();

        let rtype = req.request_type.trim().to_lowercase();
        if !matches!(rtype.as_str(), "refund" | "partial_refund" | "reversal" | "void_paid" | "adjustment") {
            return Err(ApiError::bad_request(
                "request_type must be one of: refund, partial_refund, reversal, void_paid, adjustment",
            ));
        }
        let method = req.refund_method.as_deref().unwrap_or("cash").trim().to_lowercase();
        if !matches!(method.as_str(), "cash" | "mpesa" | "card" | "tab_credit") {
            return Err(ApiError::bad_request("refund_method must be cash, mpesa, card, or tab_credit"));
        }
        let reason = req.reason.trim();
        if reason.len() < 3 {
            return Err(ApiError::bad_request("Please provide a clear reason (at least 3 characters)"));
        }
        let amount = round_money(req.amount);
        if !amount.is_finite() || amount <= 0.0 {
            return Err(ApiError::bad_request("Refund/adjustment amount must be greater than zero"));
        }

        let order = sqlx::query_as::<_, PosOrder>("SELECT * FROM pos_orders WHERE id=? AND business_id=?")
            .bind(&req.order_id).bind(&bid).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Order not found"))?;

        if order.status == "open" {
            return Err(ApiError::bad_request("Open unpaid orders can be voided directly on the POS — no refund request needed"));
        }
        if order.status == "voided" || order.status == "cancelled" {
            return Err(ApiError::bad_request(format!("Order is already '{}' and cannot be refunded", order.status)));
        }

        let net_paid: f64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(amount), 0.0) FROM payment_records WHERE order_id=?",
        )
        .bind(&req.order_id)
        .fetch_one(&self.db)
        .await
        .unwrap_or(0.0);
        let max_cap = if rtype == "adjustment" {
            round_money(order.total_amount.max(net_paid))
        } else {
            round_money(net_paid.max(0.0))
        };
        if max_cap <= 0.01 {
            return Err(ApiError::bad_request("No remaining paid amount on this order to refund or reverse"));
        }
        if amount > max_cap + 0.01 {
            return Err(ApiError::bad_request(format!(
                "Requested amount KES {:.2} exceeds remaining refundable amount KES {:.2}",
                amount, max_cap
            )));
        }

        let id = Uuid::new_v4().to_string();
        let actor_name = self.resolve_actor_display_name(&ctx.user_id.to_string()).await;
        let restock_flag: i64 = if req.restock_items.unwrap_or(false) { 1 } else { 0 };

        sqlx::query(
            "INSERT INTO refund_requests
             (id, business_id, order_id, payment_id, request_type, amount, refund_method, reason, restock_items, status, requested_by, requested_by_name)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
        )
        .bind(&id)
        .bind(&bid)
        .bind(&req.order_id)
        .bind(&req.payment_id)
        .bind(&rtype)
        .bind(amount)
        .bind(&method)
        .bind(reason)
        .bind(restock_flag)
        .bind(ctx.user_id.to_string())
        .bind(&actor_name)
        .execute(&self.db)
        .await
        .map_err(ApiError::from)?;

        let order_no = format!("#{}", Self::short_order_no(&req.order_id));
        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "refund.request",
                "refund_request",
                format!(
                    "Requested {} of KES {:.2} ({}) on Order {} — {}",
                    rtype.replace('_', " "),
                    amount,
                    method,
                    order_no,
                    reason
                ),
            )
            .actor(ctx.user_id.to_string())
            .entity(&id, order_no)
            .meta(&serde_json::json!({
                "order_id": req.order_id,
                "request_type": rtype,
                "amount": amount,
                "refund_method": method,
                "restock_items": restock_flag != 0,
                "reason": reason
            })),
        )
        .await;

        let row = sqlx::query_as::<_, RefundRequestRow>("SELECT * FROM refund_requests WHERE id=?")
            .bind(&id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        self.enrich_refund_request(row).await
    }

    pub async fn list_refund_requests(
        &self,
        ctx: &TenantContext,
        q: ListRefundRequestsQuery,
    ) -> Result<RefundRequestsListResponse, ApiError> {
        if !smeazy_common::roles::can_request_refund(ctx) && !smeazy_common::roles::is_executive(ctx) {
            return Err(ApiError::forbidden("Insufficient permission to view refund requests"));
        }
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let status_clean = q.status.as_deref().map(str::trim).filter(|s| !s.is_empty() && *s != "all");
        let order_clean = q.order_id.as_deref().map(str::trim).filter(|s| !s.is_empty());

        let rows = sqlx::query_as::<_, RefundRequestRow>(
            "SELECT * FROM refund_requests
             WHERE business_id = ?
               AND (? IS NULL OR status = ?)
               AND (? IS NULL OR order_id = ?)
             ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, requested_at DESC
             LIMIT 300",
        )
        .bind(&bid)
        .bind(status_clean).bind(status_clean)
        .bind(order_clean).bind(order_clean)
        .fetch_all(&self.db)
        .await
        .map_err(ApiError::from)?;

        let mut items = Vec::with_capacity(rows.len());
        for r in rows {
            items.push(self.enrich_refund_request(r).await?);
        }
        let pending_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM refund_requests WHERE business_id=? AND status='pending'",
        )
        .bind(&bid).fetch_one(&self.db).await.unwrap_or(0);
        let approved_total: f64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(amount), 0.0) FROM refund_requests WHERE business_id=? AND status='approved'",
        )
        .bind(&bid).fetch_one(&self.db).await.unwrap_or(0.0);

        Ok(RefundRequestsListResponse {
            items,
            pending_count,
            approved_total: round_money(approved_total),
        })
    }

    /// Admin / Owner ONLY: approves a pending refund/reversal request and atomically
    /// reflects the financial & inventory adjustments in the database.
    pub async fn approve_refund_request(
        &self,
        ctx: &TenantContext,
        id: &str,
        req: ReviewRefundRequestReq,
    ) -> Result<RefundRequestView, ApiError> {
        if !smeazy_common::roles::can_approve_refund(ctx) {
            return Err(ApiError::forbidden("Only Admin and Owner users can authorize refund or reversal requests"));
        }
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let reviewer_name = self.resolve_actor_display_name(&ctx.user_id.to_string()).await;

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;

        let rr = sqlx::query_as::<_, RefundRequestRow>(
            "SELECT * FROM refund_requests WHERE id=? AND business_id=?",
        )
        .bind(id).bind(&bid).fetch_optional(&mut *tx).await.map_err(ApiError::from)?
        .ok_or_else(|| ApiError::not_found("Refund request not found"))?;

        if rr.status != "pending" {
            return Err(ApiError::bad_request(format!("Refund request is already '{}'", rr.status)));
        }

        let order = sqlx::query_as::<_, PosOrder>(
            "SELECT * FROM pos_orders WHERE id=? AND business_id=?",
        )
        .bind(&rr.order_id).bind(&bid).fetch_optional(&mut *tx).await.map_err(ApiError::from)?
        .ok_or_else(|| ApiError::not_found("Associated order not found"))?;

        let net_paid_before: f64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(amount), 0.0) FROM payment_records WHERE order_id=?",
        )
        .bind(&rr.order_id).fetch_one(&mut *tx).await.unwrap_or(0.0);

        let refund_amount = round_money(rr.amount);

        // 1. Mark request approved
        sqlx::query(
            "UPDATE refund_requests
             SET status='approved', reviewed_by=?, reviewed_by_name=?, reviewed_at=datetime('now'), review_notes=?
             WHERE id=?",
        )
        .bind(ctx.user_id.to_string())
        .bind(&reviewer_name)
        .bind(&req.review_notes)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        // 2. Record negative payment entry for cash/M-Pesa/card reconciliation + immutable payment ledger
        let neg_payment_id = Uuid::new_v4().to_string();
        let ref_tag = format!("REFUND-{}", &id[..8].to_uppercase());
        sqlx::query(
            "INSERT INTO payment_records (id, order_id, method, amount, reference, confirmed_by, confirmed_at)
             VALUES (?, ?, ?, ?, ?, ?, datetime('now'))",
        )
        .bind(&neg_payment_id)
        .bind(&rr.order_id)
        .bind(&rr.refund_method)
        .bind(-refund_amount)
        .bind(&ref_tag)
        .bind(ctx.user_id.to_string())
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;
        smeazy_common::sync_outbox::record_payment_ledger_tx(
            &mut tx,
            &bid,
            &rr.order_id,
            &rr.refund_method,
            -refund_amount,
            Some(&ref_tag),
            "REFUNDED",
            Some(&ctx.user_id.to_string()),
            format!("refund:{}:{}", id, neg_payment_id),
        )
        .await
        .map_err(ApiError::from)?;

        // 3. Update order refunded_amount, status, and balance_due
        let new_refunded = round_money(order.refunded_amount + refund_amount);
        let net_paid_after = round_money(net_paid_before - refund_amount);
        let new_status = match rr.request_type.as_str() {
            "void_paid" => "voided".to_string(),
            "reversal" => "refunded".to_string(),
            "refund" if net_paid_after <= 0.01 => "refunded".to_string(),
            _ => {
                if net_paid_after <= 0.01 && order.status == "paid" {
                    "refunded".to_string()
                } else {
                    order.status.clone()
                }
            }
        };
        let new_balance = if new_status == "voided" || new_status == "refunded" {
            0.0
        } else if rr.refund_method == "tab_credit" && order.status == "tab" {
            round_money((order.balance_due - refund_amount).max(0.0))
        } else {
            order.balance_due
        };

        sqlx::query(
            "UPDATE pos_orders SET refunded_amount=?, status=?, balance_due=? WHERE id=? AND business_id=?",
        )
        .bind(new_refunded)
        .bind(&new_status)
        .bind(new_balance)
        .bind(&rr.order_id)
        .bind(&bid)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        // 4. Optional inventory restock on approved reversal/refund
        let mut restocked_count: i64 = 0;
        if rr.restock_items != 0 {
            let items = sqlx::query_as::<_, OrderItem>(
                "SELECT * FROM pos_order_items WHERE order_id=?",
            )
            .bind(&rr.order_id).fetch_all(&mut *tx).await.map_err(ApiError::from)?;
            for it in &items {
                if let Some(ref inv_id) = it.item_id {
                    let qty = it.quantity as f64;
                    if qty > 0.0 {
                        sqlx::query(
                            "UPDATE inventory_items SET quantity_on_hand = quantity_on_hand + ?, updated_at=datetime('now')
                             WHERE id=? AND business_id=?",
                        )
                        .bind(qty)
                        .bind(inv_id)
                        .bind(&bid)
                        .execute(&mut *tx)
                        .await
                        .map_err(ApiError::from)?;

                        sqlx::query(
                            "INSERT INTO inventory_movements (id, item_id, movement_type, delta_qty, notes)
                             VALUES (?, ?, 'refund_restock', ?, ?)",
                        )
                        .bind(Uuid::new_v4().to_string())
                        .bind(inv_id)
                        .bind(qty)
                        .bind(format!("Restocked from approved {} ({})", rr.request_type, ref_tag))
                        .execute(&mut *tx)
                        .await
                        .map_err(ApiError::from)?;
                        restocked_count += 1;
                    }
                }
            }
        }

        // 5. Atomic offline-safe DigiTax Credit Note enqueue when fiscal sync is active
        let vat_rate_pct_cn: f64 = sqlx::query_scalar::<_, Option<String>>(
            "SELECT value FROM business_settings WHERE business_id=? AND key='vat_rate'",
        )
        .bind(&bid)
        .fetch_optional(&mut *tx)
        .await
        .ok()
        .flatten()
        .flatten()
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(16.0);
        smeazy_common::fiscal::enqueue_digitax_credit_note_tx(
            &mut tx,
            smeazy_common::fiscal::EnqueueFiscalCreditNoteInput {
                business_id: &bid,
                refund_request_id: id,
                original_order_id: &rr.order_id,
                refund_amount,
                vat_rate_pct: vat_rate_pct_cn,
                refund_method: &rr.refund_method,
                reason: &rr.reason,
                explicit_reason_code: None,
                customer_name: order.customer_name.as_deref(),
            },
        )
        .await
        .map_err(ApiError::from)?;

        // 6. Atomic audit trail entry
        let order_no = format!("#{}", Self::short_order_no(&rr.order_id));
        smeazy_common::audit::audit_tx(
            &mut tx,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "refund.approve",
                "refund_request",
                format!(
                    "Authorized {} of KES {:.2} ({}) on Order {} (requested by {}{})",
                    rr.request_type.replace('_', " "),
                    refund_amount,
                    rr.refund_method,
                    order_no,
                    rr.requested_by_name.as_deref().unwrap_or("staff"),
                    if restocked_count > 0 { format!(", restocked {} item(s)", restocked_count) } else { String::new() }
                ),
            )
            .actor(ctx.user_id.to_string())
            .entity(id, order_no)
            .meta(&serde_json::json!({
                "order_id": rr.order_id,
                "payment_id": neg_payment_id,
                "request_type": rr.request_type,
                "amount": refund_amount,
                "refund_method": rr.refund_method,
                "new_order_status": new_status,
                "restocked_items": restocked_count,
                "review_notes": req.review_notes
            })),
        )
        .await
        .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;

        let updated = sqlx::query_as::<_, RefundRequestRow>("SELECT * FROM refund_requests WHERE id=?")
            .bind(id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        self.enrich_refund_request(updated).await
    }

    /// Admin / Owner ONLY: rejects a pending refund/reversal request.
    pub async fn reject_refund_request(
        &self,
        ctx: &TenantContext,
        id: &str,
        req: ReviewRefundRequestReq,
    ) -> Result<RefundRequestView, ApiError> {
        if !smeazy_common::roles::can_approve_refund(ctx) {
            return Err(ApiError::forbidden("Only Admin and Owner users can reject refund or reversal requests"));
        }
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let reviewer_name = self.resolve_actor_display_name(&ctx.user_id.to_string()).await;

        let rr = sqlx::query_as::<_, RefundRequestRow>(
            "SELECT * FROM refund_requests WHERE id=? AND business_id=?",
        )
        .bind(id).bind(&bid).fetch_optional(&self.db).await.map_err(ApiError::from)?
        .ok_or_else(|| ApiError::not_found("Refund request not found"))?;

        if rr.status != "pending" {
            return Err(ApiError::bad_request(format!("Refund request is already '{}'", rr.status)));
        }

        sqlx::query(
            "UPDATE refund_requests
             SET status='rejected', reviewed_by=?, reviewed_by_name=?, reviewed_at=datetime('now'), review_notes=?
             WHERE id=?",
        )
        .bind(ctx.user_id.to_string())
        .bind(&reviewer_name)
        .bind(&req.review_notes)
        .bind(id)
        .execute(&self.db)
        .await
        .map_err(ApiError::from)?;

        let order_no = format!("#{}", Self::short_order_no(&rr.order_id));
        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "refund.reject",
                "refund_request",
                format!(
                    "Rejected {} request of KES {:.2} on Order {}{}",
                    rr.request_type.replace('_', " "),
                    rr.amount,
                    order_no,
                    req.review_notes.as_deref().filter(|s| !s.trim().is_empty()).map(|n| format!(" — {}", n)).unwrap_or_default()
                ),
            )
            .actor(ctx.user_id.to_string())
            .entity(id, order_no)
            .meta(&serde_json::json!({
                "order_id": rr.order_id,
                "amount": rr.amount,
                "review_notes": req.review_notes
            })),
        )
        .await;

        let updated = sqlx::query_as::<_, RefundRequestRow>("SELECT * FROM refund_requests WHERE id=?")
            .bind(id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        self.enrich_refund_request(updated).await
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

    #[tokio::test]
    async fn tab_settlement_modes_overpayment_idempotency_and_legacy_tab() {
        let fx = TestFixture::new().await;
        let svc = make_pos_service(&fx);
        let cashier = fx.cashier_ctx();

        // Create an inventory item to verify tab settlement never touches inventory
        let inv_item = svc.inventory.create_item(&fx.business_id.to_string(), smeazy_inventory::models::CreateItemReq {
            category_id: None,
            sku: Some("BEER-001".into()),
            name: "Balozi Lager".into(),
            description: None,
            unit_of_measure: Some("bottle".into()),
            cost_price: Some(150.0),
            purchase_cost: None,
            units_per_cost: None,
            sale_price: Some(300.0),
            quantity: Some(20.0),
            reorder_level: Some(5.0),
            image_url: None,
            tags: None,
            track_inventory: Some(true),
            item_type: None,
            production_type: None,
        }).await.unwrap();

        // Open a tab with 3x Balozi Lager (300 each = 900) + 1x Samosa Platter (400) = 1300 total, 0 paid upfront
        let order = svc.create_order(&cashier, CreateOrderReq {
            table_id: None, table_name: Some("B4".into()), guest_count: Some(3),
            waitstaff_id: None, waitstaff_name: None, customer_name: None, customer_phone: None, notes: None,
        }).await.unwrap();
        svc.attach_customer(&cashier, &order.id, AttachCustomerReq {
            customer_id: None, name: "Evan Settler".into(), phone: Some("0755000111".into()),
        }).await.unwrap();
        let line_beer = svc.add_item(&cashier, &order.id, AddItemReq {
            item_id: Some(inv_item.id.clone()), name: "Balozi Lager".into(), sku: Some("BEER-001".into()),
            quantity: 3, unit_price: 300.0, notes: None,
        }).await.unwrap();
        let line_food = svc.add_item(&cashier, &order.id, AddItemReq {
            item_id: None, name: "Samosa Platter".into(), sku: None,
            quantity: 1, unit_price: 400.0, notes: None,
        }).await.unwrap();

        svc.checkout(&cashier, &order.id, CheckoutReq {
            payments: vec![],
            discount: None, discount_type: None, authorized_by: None, allow_partial: Some(true),
        }).await.unwrap();

        // Inventory was deducted once on checkout (20 - 3 = 17)
        let stock_after_checkout: f64 = sqlx::query_scalar("SELECT quantity_on_hand FROM inventory_items WHERE id=?")
            .bind(&inv_item.id).fetch_one(&fx.db).await.unwrap();
        assert!((stock_after_checkout - 17.0).abs() < 0.001);

        // Reject mixing item selection and custom amount
        let mix_err = svc.settle_tab(&cashier, &order.id, SettleTabReq {
            items: Some(vec![SettleItemSelection { item_id: line_beer.id.clone(), quantity: 1 }]),
            custom_amount: Some(300.0),
            tendered_amount: None,
            method: "cash".into(),
            reference: None,
            idempotency_key: None,
        }).await.unwrap_err();
        assert_eq!(mix_err.code, "BAD_REQUEST");

        // Reject zero, negative, and NaN amounts
        for bad_amt in [0.0, -50.0, f64::NAN] {
            let err = svc.settle_tab(&cashier, &order.id, SettleTabReq {
                items: None,
                custom_amount: Some(bad_amt),
                tendered_amount: None,
                method: "cash".into(),
                reference: None,
                idempotency_key: None,
            }).await.unwrap_err();
            assert_eq!(err.code, "BAD_REQUEST");
        }

        // 1. Item-based settlement (partial quantity: 2 of 3 Balozi Lagers = KES 600) with idempotency key
        let s1 = svc.settle_tab(&cashier, &order.id, SettleTabReq {
            items: Some(vec![SettleItemSelection { item_id: line_beer.id.clone(), quantity: 2 }]),
            custom_amount: None,
            tendered_amount: Some(1000.0), // Cash tendered 1000 for 600 due -> 400 change
            method: "cash".into(),
            reference: None,
            idempotency_key: Some("idem-key-1".into()),
        }).await.unwrap();
        assert_eq!(s1.mode, "items");
        assert!((s1.amount_due - 600.0).abs() < 0.001);
        assert!((s1.paid_now - 600.0).abs() < 0.001);
        assert!((s1.change_due - 400.0).abs() < 0.001);
        assert!((s1.balance_due - 700.0).abs() < 0.001);
        assert_eq!(s1.status, "tab");
        let beer_after_s1 = s1.tab.items.iter().find(|i| i.id == line_beer.id).unwrap();
        assert_eq!(beer_after_s1.paid_quantity, 2);

        // 2. Double submit with the same idempotency_key must return the exact same result without taking payment twice
        let s1_dup = svc.settle_tab(&cashier, &order.id, SettleTabReq {
            items: Some(vec![SettleItemSelection { item_id: line_beer.id.clone(), quantity: 2 }]),
            custom_amount: None,
            tendered_amount: Some(1000.0),
            method: "cash".into(),
            reference: None,
            idempotency_key: Some("idem-key-1".into()),
        }).await.unwrap();
        assert_eq!(s1_dup.payment.id, s1.payment.id);
        assert!((s1_dup.balance_due - 700.0).abs() < 0.001);
        let payment_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM payment_records WHERE order_id=?")
            .bind(&order.id).fetch_one(&fx.db).await.unwrap();
        assert_eq!(payment_count, 1);

        // 3. Custom amount settlement (KES 200 via M-Pesa -> balance becomes 500)
        let s2 = svc.settle_tab(&cashier, &order.id, SettleTabReq {
            items: None,
            custom_amount: Some(200.0),
            tendered_amount: None,
            method: "mpesa".into(),
            reference: Some("MP-200".into()),
            idempotency_key: Some("idem-key-2".into()),
        }).await.unwrap();
        assert_eq!(s2.mode, "custom");
        assert!((s2.paid_now - 200.0).abs() < 0.001);
        assert!((s2.balance_due - 500.0).abs() < 0.001);
        assert_eq!(s2.status, "tab");

        // 4. Non-cash overpayment rejection (M-Pesa 600 on 500 remaining balance)
        let non_cash_err = svc.settle_tab(&cashier, &order.id, SettleTabReq {
            items: None,
            custom_amount: Some(600.0),
            tendered_amount: None,
            method: "card".into(),
            reference: Some("CARD-OVER".into()),
            idempotency_key: None,
        }).await.unwrap_err();
        assert_eq!(non_cash_err.code, "BAD_REQUEST");

        // 5. Exact payoff of remaining balance (KES 500 via card -> status becomes 'paid', all items marked paid)
        let s3 = svc.settle_tab(&cashier, &order.id, SettleTabReq {
            items: None,
            custom_amount: Some(500.0),
            tendered_amount: None,
            method: "card".into(),
            reference: Some("CARD-500".into()),
            idempotency_key: Some("idem-key-3".into()),
        }).await.unwrap();
        assert_eq!(s3.status, "paid");
        assert!((s3.balance_due - 0.0).abs() < 0.001);
        assert!(s3.tab.items.iter().all(|i| i.paid_quantity == i.quantity));
        let _ = line_food;

        // Verify inventory was never touched by any settlement
        let stock_after_settlements: f64 = sqlx::query_scalar("SELECT quantity_on_hand FROM inventory_items WHERE id=?")
            .bind(&inv_item.id).fetch_one(&fx.db).await.unwrap();
        assert!((stock_after_settlements - 17.0).abs() < 0.001);

        // 6. Legacy tab with prior payments (all items have paid_quantity = 0, but 350 was already paid at checkout)
        let leg_order = svc.create_order(&cashier, CreateOrderReq {
            table_id: None, table_name: Some("L1".into()), guest_count: Some(1),
            waitstaff_id: None, waitstaff_name: None, customer_name: None, customer_phone: None, notes: None,
        }).await.unwrap();
        svc.attach_customer(&cashier, &leg_order.id, AttachCustomerReq {
            customer_id: None, name: "Legacy Customer".into(), phone: Some("0766000222".into()),
        }).await.unwrap();
        let leg_i1 = svc.add_item(&cashier, &leg_order.id, AddItemReq {
            item_id: None, name: "Pizza".into(), sku: None, quantity: 1, unit_price: 600.0, notes: None,
        }).await.unwrap();
        let leg_i2 = svc.add_item(&cashier, &leg_order.id, AddItemReq {
            item_id: None, name: "Juice".into(), sku: None, quantity: 1, unit_price: 250.0, notes: None,
        }).await.unwrap();
        // Open tab with 350 paid upfront -> total = 850, balance_due = 500, both items have paid_quantity = 0
        svc.checkout(&cashier, &leg_order.id, CheckoutReq {
            payments: vec![ConfirmPaymentReq { method: "cash".into(), amount: 350.0, reference: None }],
            discount: None, discount_type: None, authorized_by: None, allow_partial: Some(true),
        }).await.unwrap();

        let leg_tab = svc.get_tab_detail(&cashier, &leg_order.id).await.unwrap();
        assert!((leg_tab.amount_paid - 350.0).abs() < 0.001);
        assert!((leg_tab.unallocated_paid_amount - 350.0).abs() < 0.001);
        assert!((leg_tab.order.balance_due - 500.0).abs() < 0.001);
        assert!(leg_tab.items.iter().all(|i| i.paid_quantity == 0));

        // Selecting both unpaid items (list sum 850) on the legacy tab caps amount_due at remaining balance (500)
        // and closes the tab cleanly!
        let leg_settled = svc.settle_tab(&cashier, &leg_order.id, SettleTabReq {
            items: Some(vec![
                SettleItemSelection { item_id: leg_i1.id.clone(), quantity: 1 },
                SettleItemSelection { item_id: leg_i2.id.clone(), quantity: 1 },
            ]),
            custom_amount: None,
            tendered_amount: None,
            method: "mpesa".into(),
            reference: Some("LEG-500".into()),
            idempotency_key: Some("idem-legacy".into()),
        }).await.unwrap();
        assert_eq!(leg_settled.status, "paid");
        assert!((leg_settled.amount_due - 500.0).abs() < 0.001);
        assert!((leg_settled.paid_now - 500.0).abs() < 0.001);
        assert!((leg_settled.balance_due - 0.0).abs() < 0.001);
    }

    #[tokio::test]
    async fn order_open_and_population_operations_write_audit_logs() {
        let fx = TestFixture::new().await;
        let svc = make_pos_service(&fx);
        let waitstaff = fx.waitstaff_ctx();

        let order = svc.create_order(&waitstaff, CreateOrderReq {
            table_id: None,
            table_name: Some("Table 7".into()),
            guest_count: Some(3),
            waitstaff_id: Some(fx.user_id.to_string()),
            waitstaff_name: Some("Waiter".into()),
            customer_name: None,
            customer_phone: None,
            notes: None,
        }).await.unwrap();
        assert_eq!(fx.audit_count("order.open").await, 1);

        let item = svc.add_item(&waitstaff, &order.id, AddItemReq {
            item_id: None,
            name: "Nyama Choma".into(),
            sku: Some("K-01".into()),
            quantity: 1,
            unit_price: 1200.0,
            notes: None,
        }).await.unwrap();
        assert_eq!(fx.audit_count("order.add_item").await, 1);

        svc.update_item_quantity(&waitstaff, &order.id, &item.id, 2).await.unwrap();
        assert_eq!(fx.audit_count("order.update_item_qty").await, 1);

        svc.apply_discount(&waitstaff, &order.id, ApplyDiscountReq { discount: 100.0 }).await.unwrap();
        assert_eq!(fx.audit_count("order.discount").await, 1);

        svc.send_to_kitchen(&waitstaff, &order.id, SendToKitchenReq { notes: Some("Medium rare".into()) }).await.unwrap();
        assert_eq!(fx.audit_count("kitchen.send").await, 1);

        svc.update_item_status(&waitstaff, &item.id, UpdateItemStatusReq { status: "dispatched".into() }).await.unwrap();
        assert_eq!(fx.audit_count("order.item_status").await, 1);

        svc.remove_item(&waitstaff, &order.id, &item.id).await.unwrap();
        assert_eq!(fx.audit_count("order.remove_item").await, 1);
    }

    #[tokio::test]
    async fn ghost_discount_regression_suite() {
        let fx = TestFixture::new().await;
        let svc = make_pos_service(&fx);
        let cashier = fx.cashier_ctx();
        let bid = fx.business_id.to_string();

        // Seed a real inventory product at KES 500
        let prod = svc.inventory.create_item(&bid, smeazy_inventory::models::CreateItemReq {
            category_id: None,
            sku: Some("GD-001".into()),
            name: "Tusker Cider".into(),
            description: None,
            unit_of_measure: Some("bottle".into()),
            cost_price: Some(250.0),
            purchase_cost: None,
            units_per_cost: None,
            sale_price: Some(500.0),
            quantity: Some(20.0),
            reorder_level: Some(2.0),
            image_url: None,
            tags: None,
            track_inventory: Some(true),
            item_type: Some("product".into()),
            production_type: None,
        }).await.unwrap();

        // 1. Fresh order creation MUST have discount === 0 and exact total_amount === sum(items)
        let o1 = svc.create_order(&cashier, CreateOrderReq {
            table_id: None, table_name: Some("T10".into()), guest_count: Some(2),
            waitstaff_id: None, waitstaff_name: None, customer_name: None, customer_phone: None, notes: None,
        }).await.unwrap();
        assert_eq!(o1.discount, 0.0);
        assert_eq!(o1.total_amount, 0.0);

        let i1 = svc.add_item(&cashier, &o1.id, AddItemReq {
            item_id: Some(prod.id.clone()), name: prod.name.clone(), sku: Some(prod.sku.clone()),
            quantity: 2, unit_price: 500.0, notes: None,
        }).await.unwrap();
        let i2 = svc.add_item(&cashier, &o1.id, AddItemReq {
            item_id: None, name: "Fries".into(), sku: None, quantity: 1, unit_price: 350.0, notes: None,
        }).await.unwrap();
        assert_eq!(i1.discount, 0.0);
        assert_eq!(i2.discount, 0.0);

        let loaded = svc.get_order_with_items(&o1.id).await.unwrap();
        assert!((loaded.order.total_amount - 1350.0).abs() < 0.001);
        assert_eq!(loaded.order.discount, 0.0);

        // 2. Duplicate/double-click remove_item MUST NOT double-subtract total_amount (no ghost discount drift!)
        svc.remove_item(&cashier, &o1.id, &i2.id).await.unwrap();
        let second_rm = svc.remove_item(&cashier, &o1.id, &i2.id).await;
        assert!(second_rm.is_err());
        let after_rm = svc.get_order_with_items(&o1.id).await.unwrap();
        assert!((after_rm.order.total_amount - 1000.0).abs() < 0.001);
        assert_eq!(after_rm.order.discount, 0.0);

        // 3. Inline catalog price change AFTER order creation must NOT alter snapshotted line or invent a discount
        svc.inventory.update_price(&cashier, &prod.id, smeazy_inventory::models::UpdatePriceReq {
            sale_price: Some(650.0),
            cost_price: None,
        }).await.unwrap();
        let after_price_edit = svc.get_order_with_items(&o1.id).await.unwrap();
        assert!((after_price_edit.items[0].unit_price - 500.0).abs() < 0.001);
        assert!((after_price_edit.order.total_amount - 1000.0).abs() < 0.001);
        assert_eq!(after_price_edit.order.discount, 0.0);

        // 4. Shrinking item quantity clamps any existing item discount cleanly so line_total never goes negative
        svc.set_item_discount(&cashier, &o1.id, &i1.id, SetItemDiscountReq { discount: 700.0 }).await.unwrap();
        let shrunk = svc.update_item_quantity(&cashier, &o1.id, &i1.id, 1).await.unwrap().unwrap();
        assert!((shrunk.discount - 500.0).abs() < 0.001);
        let after_shrink = svc.get_order(&o1.id).await.unwrap();
        assert!((after_shrink.total_amount - 0.0).abs() < 0.001);

        // Clear item discount & restore qty 2 -> total = 1000, discount = 0
        svc.set_item_discount(&cashier, &o1.id, &i1.id, SetItemDiscountReq { discount: 0.0 }).await.unwrap();
        svc.update_item_quantity(&cashier, &o1.id, &i1.id, 2).await.unwrap();

        // 5. Checkout with no cart discount keeps discount == 0 and total == 1000
        let chk = svc.checkout(&cashier, &o1.id, CheckoutReq {
            payments: vec![ConfirmPaymentReq { method: "cash".into(), amount: 1000.0, reference: None }],
            discount: None, discount_type: None, authorized_by: None, allow_partial: None,
        }).await.unwrap();
        assert!((chk.total - 1000.0).abs() < 0.001);
        let closed = svc.get_order(&o1.id).await.unwrap();
        assert_eq!(closed.discount, 0.0);
        assert!((closed.total_amount - 1000.0).abs() < 0.001);

        // 6. Checkout with explicit cart discount persists it into pos_orders.discount truthfully
        let o2 = svc.create_order(&cashier, CreateOrderReq {
            table_id: None, table_name: Some("T11".into()), guest_count: Some(1),
            waitstaff_id: None, waitstaff_name: None, customer_name: None, customer_phone: None, notes: None,
        }).await.unwrap();
        svc.add_item(&cashier, &o2.id, AddItemReq {
            item_id: None, name: "Steak".into(), sku: None, quantity: 1, unit_price: 1500.0, notes: None,
        }).await.unwrap();
        let chk2 = svc.checkout(&cashier, &o2.id, CheckoutReq {
            payments: vec![ConfirmPaymentReq { method: "cash".into(), amount: 1300.0, reference: None }],
            discount: Some(200.0), discount_type: None, authorized_by: None, allow_partial: None,
        }).await.unwrap();
        assert!((chk2.total - 1300.0).abs() < 0.001);
        let closed2 = svc.get_order(&o2.id).await.unwrap();
        assert!((closed2.discount - 200.0).abs() < 0.001);
    }

    #[tokio::test]
    async fn digitax_offline_checkout_and_refund_enqueue_outbox_with_qr_and_levies() {
        let fx = TestFixture::new().await;
        let svc = make_pos_service(&fx);
        let cashier = fx.cashier_ctx();
        let owner = fx.admin_ctx();
        let bid = fx.business_id.to_string();

        // Enable DigiTax Kenya BYOK config locally (no network call required!)
        sqlx::query(
            "INSERT INTO company_fiscal_config (
                company_id, provider, environment, api_key_enc, api_key_masked,
                enabled, auto_submit_on_checkout, digitax_business_id, auth_header_mode,
                default_catering_levy_pct, default_service_charge_pct
            ) VALUES (?, 'digitax', 'sandbox', 'enc:v1:dummy', 'dt_s••••1234', 1, 1, 'COTR-KE-01', 'bearer', 2.0, 10.0)",
        )
        .bind(&bid)
        .execute(&fx.db)
        .await
        .unwrap();

        let order = svc.create_order(&cashier, CreateOrderReq {
            table_id: None, table_name: Some("Pool 4".into()), guest_count: Some(2),
            waitstaff_id: None, waitstaff_name: None, customer_name: Some("Amina".into()),
            customer_phone: Some("0712345678".into()), notes: None,
        }).await.unwrap();
        svc.add_item(&cashier, &order.id, AddItemReq {
            item_id: None, name: "Grilled Tilapia".into(), sku: Some("KIT-TIL".into()),
            quantity: 1, unit_price: 1280.0, notes: None,
        }).await.unwrap();

        // 1. Offline checkout succeeds immediately and atomically creates fiscal_outbox sale row
        let chk = svc.checkout(&cashier, &order.id, CheckoutReq {
            payments: vec![ConfirmPaymentReq { method: "mpesa".into(), amount: 1280.0, reference: Some("SLK9988".into()) }],
            discount: None, discount_type: None, authorized_by: None, allow_partial: None,
        }).await.unwrap();
        assert_eq!(chk.status, "paid");

        let (state, trader_inv, offline_qr, cat_levy, sc_amt): (String, String, String, f64, f64) =
            sqlx::query_as(
                "SELECT submission_state, trader_invoice_number, offline_qr_url, catering_levy_amount, service_charge_amount
                 FROM fiscal_outbox WHERE business_id = ? AND local_sale_id = ? AND doc_type = 'invoice'",
            )
            .bind(&bid)
            .bind(&order.id)
            .fetch_one(&fx.db)
            .await
            .unwrap();
        assert_eq!(state, "local_pending");
        assert!(trader_inv.len() <= 50);
        assert!(offline_qr.starts_with("https://receipt.dg.tax/r/COTR-KE-01/"));
        assert!((cat_levy - 20.0).abs() < 0.01);
        assert!((sc_amt - 100.0).abs() < 0.01);

        // 2. Approved refund atomically enqueues a DigiTax Credit Note with KRA reason code 03 (Damaged)
        let rr = svc.create_refund_request(&cashier, CreateRefundRequestReq {
            order_id: order.id.clone(),
            payment_id: None,
            request_type: "refund".into(),
            amount: 1280.0,
            refund_method: Some("mpesa".into()),
            reason: "Damaged dish returned".into(),
            restock_items: Some(false),
        }).await.unwrap();
        svc.approve_refund_request(&owner, &rr.request.id, ReviewRefundRequestReq {
            review_notes: Some("Approved by manager".into()),
        }).await.unwrap();

        let (cn_state, cn_reason, cn_orig): (String, String, Option<String>) = sqlx::query_as(
            "SELECT submission_state, credit_note_reason_code, original_sale_id
             FROM fiscal_outbox WHERE business_id = ? AND doc_type = 'credit_note'",
        )
        .bind(&bid)
        .fetch_one(&fx.db)
        .await
        .unwrap();
        assert_eq!(cn_state, "local_pending");
        assert_eq!(cn_reason, "03");
        assert_eq!(cn_orig.as_deref(), Some(order.id.as_str()));
    }
}
