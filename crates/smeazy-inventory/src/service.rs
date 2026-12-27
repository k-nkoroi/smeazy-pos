use sqlx::{Sqlite, SqlitePool, Transaction};
use uuid::Uuid;
use smeazy_common::{round_money, ApiError};
use smeazy_domain::TenantContext;
use super::models::*;

const ITEM_SELECT_COLS: &str = "i.*, c.name as category_name, c.department as category_department,
    (SELECT COUNT(*) FROM recipe_components rc WHERE rc.product_id = i.id AND rc.business_id = i.business_id) as recipe_count,
    CASE
      WHEN i.item_type = 'product'
       AND (c.department = 'Kitchen' OR LOWER(COALESCE(c.name, '')) = 'kitchen')
       AND (SELECT COUNT(*) FROM recipe_components rc WHERE rc.product_id = i.id AND rc.business_id = i.business_id) = 0
      THEN 1 ELSE 0
    END as is_unmanaged";

pub struct InventoryService { pub db: SqlitePool }

impl InventoryService {
    pub fn new(db: SqlitePool) -> Self { Self { db } }

    async fn is_system_space_category(&self, business_id: &str, category_id: &str) -> Result<bool, ApiError> {
        let matched: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM product_categories
             WHERE id=? AND business_id=? AND (department IN ('Accommodation','Events') OR is_system=1 OR LOWER(name) IN ('accommodation','conference & events')))",
        )
        .bind(category_id).bind(business_id)
        .fetch_one(&self.db).await.map_err(ApiError::from)?;
        Ok(matched)
    }

    // ── Categories ──────────────────────────────────────────────────────────
    pub async fn list_categories(&self, business_id: &str) -> Result<Vec<Category>, ApiError> {
        self.list_categories_with_opts(business_id, false).await
    }

    pub async fn list_categories_with_opts(&self, business_id: &str, include_inactive: bool) -> Result<Vec<Category>, ApiError> {
        let sql = if include_inactive {
            "SELECT * FROM product_categories WHERE business_id=? ORDER BY is_active DESC, sort_order, name"
        } else {
            "SELECT * FROM product_categories WHERE business_id=? AND is_active=1 ORDER BY sort_order, name"
        };
        sqlx::query_as::<_, Category>(sql)
            .bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)
    }

    pub async fn update_category(&self, id: &str, business_id: &str, req: UpdateCategoryReq) -> Result<Category, ApiError> {
        let existing = sqlx::query_as::<_, Category>("SELECT * FROM product_categories WHERE id=? AND business_id=?")
            .bind(id).bind(business_id).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Category not found"))?;

        if existing.is_system != 0 || existing.department.as_deref() == Some("Accommodation") || existing.name.eq_ignore_ascii_case("accommodation") {
            return Err(ApiError::bad_request("The Accommodation category is system-managed via the Accommodation tab and cannot be edited here"));
        }

        if let Some(ref d) = req.department {
            if d.eq_ignore_ascii_case("accommodation") {
                return Err(ApiError::bad_request("Accommodation categories are system-managed via the Accommodation tab"));
            }
        }
        let clean_name = match req.name {
            Some(ref n) => {
                let t = n.trim().to_string();
                if t.is_empty() { return Err(ApiError::bad_request("Category name cannot be empty")); }
                if t.eq_ignore_ascii_case("accommodation") {
                    return Err(ApiError::bad_request("The name 'Accommodation' is reserved for the Accommodation tab"));
                }
                let dup: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM product_categories WHERE business_id=? AND LOWER(name)=LOWER(?) AND id<>?)",
                )
                .bind(business_id).bind(&t).bind(id)
                .fetch_one(&self.db).await.map_err(ApiError::from)?;
                if dup { return Err(ApiError::conflict(format!("Category '{}' already exists", t))); }
                Some(t)
            }
            None => None,
        };

        let next_dept: Option<String> = if req.clear_department == Some(true) {
            None
        } else if let Some(ref d) = req.department {
            let trimmed = d.trim();
            if trimmed.is_empty() { None } else { Some(trimmed.to_string()) }
        } else {
            existing.department.clone()
        };

        sqlx::query(
            "UPDATE product_categories
             SET name=COALESCE(?,name),
                 color=COALESCE(?,color),
                 department=?,
                 sort_order=COALESCE(?,sort_order),
                 is_active=COALESCE(?,is_active)
             WHERE id=? AND business_id=?",
        )
        .bind(&clean_name)
        .bind(&req.color)
        .bind(&next_dept)
        .bind(req.sort_order)
        .bind(req.is_active.map(|b| if b { 1i64 } else { 0i64 }))
        .bind(id).bind(business_id)
        .execute(&self.db).await.map_err(ApiError::from)?;

        let cat = sqlx::query_as::<_, Category>("SELECT * FROM product_categories WHERE id=?")
            .bind(id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        smeazy_common::sync_outbox::enqueue_sync_event(
            &self.db,
            business_id,
            "sync_categories",
            &cat.id,
            "UPSERT",
            serde_json::json!({
                "id": cat.id,
                "company_id": business_id,
                "name": cat.name,
                "color": cat.color,
                "department": cat.department,
                "sort_order": cat.sort_order,
                "is_active": cat.is_active,
            }),
            format!("cat:{}:upd:{}", cat.id, Uuid::new_v4().simple()),
        )
        .await;
        Ok(cat)
    }

    pub async fn create_category(&self, business_id: &str, req: CreateCategoryReq) -> Result<Category, ApiError> {
        let name = req.name.trim().to_string();
        if name.is_empty() { return Err(ApiError::bad_request("Category name is required")); }
        let dept = req.department.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        if name.eq_ignore_ascii_case("accommodation") || dept.as_deref().map(|d| d.eq_ignore_ascii_case("accommodation")).unwrap_or(false) {
            return Err(ApiError::bad_request("The Accommodation category is strictly system-managed via the Accommodation tab"));
        }
        let dup: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM product_categories WHERE business_id=? AND LOWER(name)=LOWER(?))",
        )
        .bind(business_id).bind(&name)
        .fetch_one(&self.db).await.map_err(ApiError::from)?;
        if dup { return Err(ApiError::conflict(format!("Category '{}' already exists", name))); }

        let id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO product_categories (id,business_id,name,color,icon,sort_order,is_active,department,is_system) VALUES (?,?,?,?,?,?,1,?,0)")
            .bind(&id).bind(business_id).bind(&name)
            .bind(req.color.as_deref().unwrap_or("#6366f1"))
            .bind(&req.icon).bind(req.sort_order.unwrap_or(0))
            .bind(&dept)
            .execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query_as::<_, Category>("SELECT * FROM product_categories WHERE id=?")
            .bind(&id).fetch_one(&self.db).await.map_err(ApiError::from)
    }

    /// Permanently delete a custom category, unassigning its items (category_id -> NULL) atomically.
    /// System-managed Accommodation category cannot be deleted.
    pub async fn delete_category(&self, id: &str, business_id: &str, actor_id: &str) -> Result<(String, u64), ApiError> {
        let existing = sqlx::query_as::<_, Category>("SELECT * FROM product_categories WHERE id=? AND business_id=?")
            .bind(id).bind(business_id).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Category not found"))?;
        if existing.is_system != 0 || existing.department.as_deref() == Some("Accommodation") || existing.name.eq_ignore_ascii_case("accommodation") {
            return Err(ApiError::bad_request("The Accommodation category is system-managed and cannot be deleted"));
        }

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        let unassigned = sqlx::query("UPDATE inventory_items SET category_id=NULL, updated_at=datetime('now') WHERE category_id=? AND business_id=?")
            .bind(id).bind(business_id).execute(&mut *tx).await.map_err(ApiError::from)?.rows_affected();
        sqlx::query("DELETE FROM product_categories WHERE id=? AND business_id=?")
            .bind(id).bind(business_id).execute(&mut *tx).await.map_err(ApiError::from)?;
        smeazy_common::audit::audit_tx(
            &mut tx,
            smeazy_common::audit::AuditEntry::new(
                business_id,
                "inventory.category_delete",
                "category",
                format!("Deleted category '{}' ({} item(s) unassigned)", existing.name, unassigned),
            )
            .actor(actor_id)
            .entity(id, &existing.name)
            .meta(&serde_json::json!({ "unassigned_items": unassigned })),
        ).await.map_err(ApiError::from)?;
        tx.commit().await.map_err(ApiError::from)?;
        Ok((existing.name, unassigned))
    }

    // ── Items ───────────────────────────────────────────────────────────────
    pub async fn list_items(&self, business_id: &str, category_id: Option<&str>) -> Result<Vec<InventoryItem>, ApiError> {
        self.list_items_filtered_ext(business_id, category_id, None, false).await
    }

    /// List items, optionally filtered by category and/or item_type ('assembly' | 'product').
    pub async fn list_items_filtered(&self, business_id: &str, category_id: Option<&str>, item_type: Option<&str>) -> Result<Vec<InventoryItem>, ApiError> {
        self.list_items_filtered_ext(business_id, category_id, item_type, false).await
    }

    pub async fn list_items_filtered_ext(
        &self,
        business_id: &str,
        category_id: Option<&str>,
        item_type: Option<&str>,
        exclude_accommodation: bool,
    ) -> Result<Vec<InventoryItem>, ApiError> {
        let excl_flag = if exclude_accommodation { 1i64 } else { 0i64 };
        let sql = format!(
            "SELECT {ITEM_SELECT_COLS}
             FROM inventory_items i LEFT JOIN product_categories c ON c.id=i.category_id
             WHERE i.business_id=? AND i.is_active=1
               AND (? IS NULL OR i.category_id = ?)
               AND (? IS NULL OR i.item_type = ?)
               AND (? = 0 OR (COALESCE(c.department, '') NOT IN ('Accommodation', 'Events') AND LOWER(COALESCE(c.name, '')) NOT IN ('accommodation', 'conference & events') AND COALESCE(c.is_system, 0) = 0))
             ORDER BY c.sort_order, i.name"
        );
        sqlx::query_as::<_, InventoryItem>(&sql)
            .bind(business_id)
            .bind(category_id).bind(category_id)
            .bind(item_type).bind(item_type)
            .bind(excl_flag)
            .fetch_all(&self.db).await.map_err(ApiError::from)
    }

    pub async fn get_item(&self, id: &str) -> Result<InventoryItem, ApiError> {
        let sql = format!(
            "SELECT {ITEM_SELECT_COLS}
             FROM inventory_items i LEFT JOIN product_categories c ON c.id=i.category_id
             WHERE i.id=?"
        );
        sqlx::query_as::<_, InventoryItem>(&sql)
            .bind(id).fetch_one(&self.db).await.map_err(ApiError::from)
    }

    pub async fn create_item(&self, business_id: &str, req: CreateItemReq) -> Result<InventoryItem, ApiError> {
        if let Some(ref cid) = req.category_id {
            if self.is_system_space_category(business_id, cid).await? {
                return Err(ApiError::bad_request("Accommodation rooms and Conference spaces are system-managed via the Accommodation & Bookings tabs"));
            }
        }
        let id = Uuid::new_v4().to_string();
        let sku = req.sku.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
            .unwrap_or_else(|| format!("SKU-{}", &id[..8].to_uppercase()));
        let item_type = req.item_type.as_deref().unwrap_or("product");
        let production_type = match req.production_type.as_deref() { Some("staged") => "staged", _ => "one_step" };

        // Ingredients (item_type == 'assembly') have NO sale price; calculate CoG/Unit = purchase_cost / units_per_cost
        let (sale_price, cost_price, purchase_cost, units_per_cost) = if item_type == "assembly" {
            let upc = req.units_per_cost.unwrap_or(1.0);
            if !upc.is_finite() || upc <= 0.0 {
                return Err(ApiError::bad_request("Per Unit quantity must be greater than 0"));
            }
            let p_cost = req.purchase_cost.or(req.cost_price);
            if let Some(c) = p_cost {
                if !c.is_finite() || c < 0.0 {
                    return Err(ApiError::bad_request("Cost cannot be negative"));
                }
            }
            let cog_unit = p_cost.map(|c| round_money(c / upc));
            (None, cog_unit, p_cost.map(round_money), upc)
        } else {
            (req.sale_price, req.cost_price, req.purchase_cost.or(req.cost_price), req.units_per_cost.unwrap_or(1.0).max(0.0001))
        };

        sqlx::query(
            "INSERT INTO inventory_items
             (id,business_id,category_id,sku,name,description,item_type,quantity_on_hand,reorder_level,unit_of_measure,cost_price,purchase_cost,units_per_cost,sale_price,image_url,tags,track_inventory,is_active,production_type)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)",
        )
        .bind(&id).bind(business_id).bind(&req.category_id).bind(&sku).bind(req.name.trim())
        .bind(&req.description).bind(item_type)
        .bind(req.quantity.unwrap_or(0.0)).bind(req.reorder_level.unwrap_or(5.0))
        .bind(req.unit_of_measure.as_deref().unwrap_or("unit"))
        .bind(cost_price).bind(purchase_cost).bind(units_per_cost).bind(sale_price)
        .bind(&req.image_url).bind(&req.tags)
        .bind(if req.track_inventory.unwrap_or(true) { 1 } else { 0 })
        .bind(production_type)
        .execute(&self.db).await.map_err(ApiError::from)?;
        self.get_item(&id).await
    }

    pub async fn update_item(&self, id: &str, business_id: &str, req: UpdateItemReq) -> Result<InventoryItem, ApiError> {
        let existing = self.get_item(id).await?;
        if existing.business_id != business_id {
            return Err(ApiError::not_found("Item not found"));
        }
        if matches!(existing.category_department.as_deref(), Some("Accommodation") | Some("Events")) {
            return Err(ApiError::bad_request("Accommodation rooms and Conference spaces must be managed from the Accommodation & Bookings tabs"));
        }
        if let Some(ref cid) = req.category_id {
            if self.is_system_space_category(business_id, cid).await? {
                return Err(ApiError::bad_request("Items cannot be moved into system-managed Accommodation or Conference categories"));
            }
        }

        let production_type = match req.production_type.as_deref() { Some("staged") => Some("staged"), Some(_) => Some("one_step"), None => None };
        if production_type == Some("one_step") && existing.production_type == "staged" && existing.wip_quantity > 0.0001 {
            return Err(ApiError::bad_request(format!("Cannot switch item from staged to one-step while {} unit(s) are still in processing", existing.wip_quantity)));
        }

        let (sale_price, cost_price, purchase_cost, units_per_cost) = if existing.item_type == "assembly" {
            let upc = req.units_per_cost.unwrap_or(if existing.units_per_cost > 0.0 { existing.units_per_cost } else { 1.0 });
            if !upc.is_finite() || upc <= 0.0 {
                return Err(ApiError::bad_request("Per Unit quantity must be greater than 0"));
            }
            let next_pc = req.purchase_cost.or(req.cost_price).or(existing.purchase_cost).or(existing.cost_price);
            if let Some(c) = next_pc {
                if !c.is_finite() || c < 0.0 {
                    return Err(ApiError::bad_request("Cost cannot be negative"));
                }
            }
            let cog_unit = next_pc.map(|c| round_money(c / upc));
            (None, cog_unit, next_pc.map(round_money), Some(upc))
        } else {
            (req.sale_price, req.cost_price, req.purchase_cost, req.units_per_cost)
        };

        let clean_sku = req.sku.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let clean_name = req.name.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let clean_unit = req.unit_of_measure.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);

        sqlx::query(
            "UPDATE inventory_items
             SET sku=COALESCE(?,sku),
                 name=COALESCE(?,name),
                 category_id=COALESCE(?,category_id),
                 description=COALESCE(?,description),
                 unit_of_measure=COALESCE(?,unit_of_measure),
                 cost_price=COALESCE(?,cost_price),
                 purchase_cost=COALESCE(?,purchase_cost),
                 units_per_cost=COALESCE(?,units_per_cost),
                 sale_price=CASE WHEN item_type='assembly' THEN NULL ELSE COALESCE(?,sale_price) END,
                 reorder_level=COALESCE(?,reorder_level),
                 track_inventory=COALESCE(?,track_inventory),
                 is_active=COALESCE(?,is_active),
                 image_url=COALESCE(?,image_url),
                 tags=COALESCE(?,tags),
                 production_type=COALESCE(?,production_type),
                 updated_at=datetime('now')
             WHERE id=? AND business_id=?",
        )
        .bind(&clean_sku)
        .bind(&clean_name)
        .bind(&req.category_id)
        .bind(&req.description)
        .bind(&clean_unit)
        .bind(cost_price)
        .bind(purchase_cost)
        .bind(units_per_cost)
        .bind(sale_price)
        .bind(req.reorder_level)
        .bind(req.track_inventory.map(|b| if b { 1i64 } else { 0i64 }))
        .bind(req.is_active.map(|b| if b { 1i64 } else { 0i64 }))
        .bind(&req.image_url)
        .bind(&req.tags)
        .bind(production_type)
        .bind(id)
        .bind(business_id)
        .execute(&self.db)
        .await
        .map_err(ApiError::from)?;
        self.get_item(id).await
    }

    /// Quick sale/cost price change from the Inventory list, logged with its
    /// before→after values so the audit trail shows exactly who changed a price
    /// and by how much. At least one of sale_price / cost_price must be given.
    pub async fn update_price(&self, ctx: &TenantContext, item_id: &str, req: UpdatePriceReq) -> Result<InventoryItem, ApiError> {
        if req.sale_price.is_none() && req.cost_price.is_none() {
            return Err(ApiError::bad_request("No price supplied"));
        }
        if let Some(p) = req.sale_price { if p < 0.0 { return Err(ApiError::bad_request("Sale price cannot be negative")); } }
        if let Some(p) = req.cost_price { if p < 0.0 { return Err(ApiError::bad_request("Cost price cannot be negative")); } }
        let bid = ctx.business_id.map(|b| b.to_string()).unwrap_or_default();
        let before = self.get_item(item_id).await?;
        if before.business_id != bid { return Err(ApiError::not_found("Item not found")); }
        if before.item_type == "assembly" && req.sale_price.is_some() {
            return Err(ApiError::bad_request("Ingredients do not have a sale price"));
        }

        if before.item_type == "assembly" {
            if let Some(c) = req.cost_price {
                sqlx::query("UPDATE inventory_items SET cost_price=?, purchase_cost=?, units_per_cost=1, sale_price=NULL, updated_at=datetime('now') WHERE id=? AND business_id=?")
                    .bind(round_money(c)).bind(round_money(c)).bind(item_id).bind(&bid)
                    .execute(&self.db).await.map_err(ApiError::from)?;
            }
        } else {
            sqlx::query("UPDATE inventory_items SET sale_price=COALESCE(?,sale_price), cost_price=COALESCE(?,cost_price), updated_at=datetime('now') WHERE id=? AND business_id=?")
                .bind(req.sale_price).bind(req.cost_price).bind(item_id).bind(&bid)
                .execute(&self.db).await.map_err(ApiError::from)?;
        }
        let after = self.get_item(item_id).await?;

        let mut parts: Vec<String> = Vec::new();
        if req.sale_price.is_some() && before.sale_price != after.sale_price {
            parts.push(format!("sale {}→{}", before.sale_price.map(|p| p.to_string()).unwrap_or_else(|| "—".into()), after.sale_price.map(|p| p.to_string()).unwrap_or_else(|| "—".into())));
        }
        if req.cost_price.is_some() && before.cost_price != after.cost_price {
            parts.push(format!("cost {}→{}", before.cost_price.map(|p| p.to_string()).unwrap_or_else(|| "—".into()), after.cost_price.map(|p| p.to_string()).unwrap_or_else(|| "—".into())));
        }
        let summary = if parts.is_empty() { format!("Price confirmed on {}", after.name) } else { format!("Price updated on {} ({})", after.name, parts.join(", ")) };
        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(&bid, "inventory.price_update", "inventory_item", summary)
            .actor(ctx.user_id.to_string()).entity(item_id, after.name.clone())
            .meta(&serde_json::json!({ "old_sale": before.sale_price, "new_sale": after.sale_price, "old_cost": before.cost_price, "new_cost": after.cost_price }))).await;
        smeazy_common::sync_outbox::enqueue_sync_event(
            &self.db,
            &bid,
            "sync_products",
            &after.id,
            "UPSERT",
            serde_json::json!({
                "id": after.id,
                "company_id": bid,
                "category_id": after.category_id,
                "sku": after.sku,
                "name": after.name,
                "item_type": after.item_type,
                "sale_price": after.sale_price,
                "cost_price": after.cost_price,
                "reorder_level": after.reorder_level,
                "unit_of_measure": after.unit_of_measure,
                "is_active": after.is_active,
            }),
            format!("prod:{}:price:{}", after.id, Uuid::new_v4().simple()),
        )
        .await;
        Ok(after)
    }

    pub async fn adjust_stock(&self, ctx: &TenantContext, item_id: &str, req: AdjustStockReq) -> Result<InventoryItem, ApiError> {
        let bid = ctx.business_id.map(|b| b.to_string()).unwrap_or_default();
        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        sqlx::query("UPDATE inventory_items SET quantity_on_hand = quantity_on_hand + ?, updated_at=datetime('now') WHERE id=? AND business_id=?")
            .bind(req.delta).bind(item_id).bind(&bid)
            .execute(&mut *tx).await.map_err(ApiError::from)?;
        let mov_id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO inventory_movements (id,item_id,movement_type,delta_qty,moved_by,notes) VALUES (?,?,'adjustment',?,?,?)")
            .bind(&mov_id).bind(item_id).bind(req.delta)
            .bind(ctx.user_id.to_string()).bind(&req.reason)
            .execute(&mut *tx).await.map_err(ApiError::from)?;
        let ledger_reason = if req.delta >= 0.0 { "RESTOCK" } else { "STOCK_TAKE_ADJ" };
        smeazy_common::sync_outbox::record_inventory_ledger_tx(
            &mut tx,
            &bid,
            item_id,
            None,
            req.delta,
            ledger_reason,
            Some(&mov_id),
            Some(&ctx.user_id.to_string()),
            format!("adj:{}", mov_id),
        )
        .await
        .map_err(ApiError::from)?;
        // A negative manual adjustment draws down batches FEFO too, so the Expiry
        // overlay stays consistent with the item's real stock level.
        if req.delta < 0.0 {
            Self::consume_batches_fefo_tx(&mut tx, &bid, item_id, -req.delta).await.map_err(ApiError::from)?;
        }
        tx.commit().await.map_err(ApiError::from)?;
        let item = self.get_item(item_id).await?;
        if item.item_type == "assembly" {
            let _ = self.sync_recipe_product_quantities(&bid).await;
        }
        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(&bid, "stock.adjustment", "inventory_item", format!("Manual stock adjustment {:+} on {}", req.delta, item.name))
            .actor(ctx.user_id.to_string()).entity(item_id, item.name.clone())
            .meta(&serde_json::json!({ "delta": req.delta, "reason": req.reason, "new_qty": item.quantity_on_hand }))).await;
        Ok(item)
    }

    /// Record spoilage — reduces stock and logs a 'spoil' movement + audit.
    /// Cashiers are permitted to record spoils. For assembled products the
    /// underlying ingredients are depleted instead of the product's own stock.
    pub async fn record_spoil(&self, ctx: &TenantContext, item_id: &str, quantity: f64, reason: Option<&str>) -> Result<InventoryItem, ApiError> {
        if quantity <= 0.0 { return Err(ApiError::bad_request("Spoil quantity must be positive")); }
        let bid = ctx.business_id.map(|b| b.to_string()).unwrap_or_default();

        // Assembled product spoilage depletes ingredients; direct products deplete own stock.
        let depleted = self.deplete_ingredients(&bid, item_id, quantity, "spoil", None).await?;
        if !depleted {
            let mut tx = self.db.begin().await.map_err(ApiError::from)?;
            sqlx::query("UPDATE inventory_items SET quantity_on_hand = quantity_on_hand - ?, updated_at=datetime('now') WHERE id=? AND business_id=?")
                .bind(quantity).bind(item_id).bind(&bid)
                .execute(&mut *tx).await.map_err(ApiError::from)?;
            let mov_id = Uuid::new_v4().to_string();
            sqlx::query("INSERT INTO inventory_movements (id,item_id,movement_type,delta_qty,moved_by,notes) VALUES (?,?,'spoil',?,?,?)")
                .bind(&mov_id).bind(item_id).bind(-quantity)
                .bind(ctx.user_id.to_string()).bind(reason)
                .execute(&mut *tx).await.map_err(ApiError::from)?;
            smeazy_common::sync_outbox::record_inventory_ledger_tx(
                &mut tx,
                &bid,
                item_id,
                None,
                -quantity,
                "WASTE",
                Some(&mov_id),
                Some(&ctx.user_id.to_string()),
                format!("spoil:{}", mov_id),
            )
            .await
            .map_err(ApiError::from)?;
            Self::consume_batches_fefo_tx(&mut tx, &bid, item_id, quantity).await.map_err(ApiError::from)?;
            tx.commit().await.map_err(ApiError::from)?;
        }
        let item = self.get_item(item_id).await?;
        if depleted || item.item_type == "assembly" {
            let _ = self.sync_recipe_product_quantities(&bid).await;
        }
        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(&bid, "stock.spoil", "inventory_item", format!("Spoilage of {} × {}{}", quantity, item.name, if depleted { " (ingredients depleted)" } else { "" }))
            .actor(ctx.user_id.to_string()).entity(item_id, item.name.clone())
            .meta(&serde_json::json!({ "quantity": quantity, "reason": reason, "assembled": depleted, "new_qty": item.quantity_on_hand }))).await;
        Ok(item)
    }

    pub async fn low_stock_alerts(&self, business_id: &str) -> Result<Vec<LowStockAlert>, ApiError> {
        // Excludes Accommodation rooms (non-stocked), one-step assembled products
        // (derived from ingredient stock), and unmanaged Kitchen products (no recipe).
        let sql = format!(
            "SELECT {ITEM_SELECT_COLS}
             FROM inventory_items i LEFT JOIN product_categories c ON c.id=i.category_id
             WHERE i.business_id=? AND i.is_active=1 AND i.track_inventory=1
               AND COALESCE(c.department, '') NOT IN ('Accommodation', 'Events')
               AND LOWER(COALESCE(c.name, '')) NOT IN ('accommodation', 'conference & events')
               AND NOT (
                 i.item_type = 'product'
                 AND (c.department = 'Kitchen' OR LOWER(COALESCE(c.name, '')) = 'kitchen')
                 AND (SELECT COUNT(*) FROM recipe_components rc WHERE rc.product_id = i.id AND rc.business_id = i.business_id) = 0
               )
               AND (i.is_assembled=0 OR i.production_type='staged')
               AND i.quantity_on_hand <= i.reorder_level
             ORDER BY i.quantity_on_hand ASC"
        );
        let rows = sqlx::query_as::<_, InventoryItem>(&sql)
            .bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        Ok(rows.into_iter().map(|r| LowStockAlert {
            item_id: r.id, sku: r.sku, name: r.name,
            on_hand: r.quantity_on_hand, reorder: r.reorder_level,
            category_name: r.category_name, unit_of_measure: r.unit_of_measure,
            cost_price: r.cost_price,
        }).collect())
    }

    /// Recalculate and persist `quantity_on_hand` for every active one-step recipe-linked
    /// product from its current ingredient stock (`floor(min(max(0, ing_qty) / recipe_qty))`).
    /// Called atomically on Kitchen stock take completion, recipe updates, and ingredient stock changes.
    pub async fn sync_recipe_product_quantities_tx(
        tx: &mut Transaction<'_, Sqlite>,
        business_id: &str,
    ) -> Result<usize, sqlx::Error> {
        let product_ids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT rc.product_id
             FROM recipe_components rc
             JOIN inventory_items p ON p.id = rc.product_id
             WHERE rc.business_id=? AND p.business_id=? AND p.is_active=1 AND p.item_type='product' AND p.production_type='one_step'",
        )
        .bind(business_id)
        .bind(business_id)
        .fetch_all(&mut **tx)
        .await?;

        let mut updated = 0usize;
        for pid in product_ids {
            let comps: Vec<(f64, f64)> = sqlx::query_as(
                "SELECT rc.quantity, i.quantity_on_hand
                 FROM recipe_components rc
                 JOIN inventory_items i ON i.id = rc.ingredient_id
                 WHERE rc.product_id=? AND rc.business_id=? AND i.is_active=1",
            )
            .bind(&pid)
            .bind(business_id)
            .fetch_all(&mut **tx)
            .await?;

            if comps.is_empty() { continue; }
            let buildable = comps
                .iter()
                .filter(|(req_q, _)| *req_q > 0.0)
                .map(|(req_q, on_hand)| (on_hand.max(0.0) / req_q).floor())
                .fold(f64::INFINITY, f64::min);
            let qty = if buildable.is_finite() { buildable.max(0.0) } else { 0.0 };

            sqlx::query(
                "UPDATE inventory_items
                 SET quantity_on_hand=?, is_assembled=1, updated_at=datetime('now')
                 WHERE id=? AND business_id=?",
            )
            .bind(qty)
            .bind(&pid)
            .bind(business_id)
            .execute(&mut **tx)
            .await?;
            updated += 1;
        }
        Ok(updated)
    }

    pub async fn sync_recipe_product_quantities(&self, business_id: &str) -> Result<usize, ApiError> {
        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        let n = Self::sync_recipe_product_quantities_tx(&mut tx, business_id).await.map_err(ApiError::from)?;
        tx.commit().await.map_err(ApiError::from)?;
        Ok(n)
    }

    pub async fn deduct_stock_on_sale(&self, item_id: &str, quantity: f64, order_id: &str) -> Result<(), ApiError> {
        // Resolve the business for this item so we can check for a recipe.
        let bid: Option<String> = sqlx::query_scalar("SELECT business_id FROM inventory_items WHERE id=?")
            .bind(item_id).fetch_optional(&self.db).await.map_err(ApiError::from)?;
        if let Some(ref bid) = bid {
            // If the product is assembled, deplete its ingredients instead of its own stock.
            let depleted = self.deplete_ingredients(bid, item_id, quantity, "sale", Some(order_id)).await?;
            if depleted { return Ok(()); }
        }
        // Direct-stock product (e.g. bar item): deduct its own stock atomically with append-only ledger + FEFO batches.
        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        let updated = sqlx::query("UPDATE inventory_items SET quantity_on_hand = quantity_on_hand - ?, updated_at=datetime('now') WHERE id=? AND track_inventory=1")
            .bind(quantity).bind(item_id).execute(&mut *tx).await.map_err(ApiError::from)?;
        if updated.rows_affected() > 0 {
            let mov_id = Uuid::new_v4().to_string();
            sqlx::query("INSERT INTO inventory_movements (id,item_id,order_id,movement_type,delta_qty) VALUES (?,?,?,'sale',?)")
                .bind(&mov_id).bind(item_id).bind(order_id).bind(-quantity)
                .execute(&mut *tx).await.map_err(ApiError::from)?;
            if let Some(ref bid) = bid {
                smeazy_common::sync_outbox::record_inventory_ledger_tx(
                    &mut tx,
                    bid,
                    item_id,
                    None,
                    -quantity,
                    "SALE",
                    Some(order_id),
                    None,
                    format!("sale:{}:{}:{}", order_id, item_id, mov_id),
                )
                .await
                .map_err(ApiError::from)?;
                Self::consume_batches_fefo_tx(&mut tx, bid, item_id, quantity).await.map_err(ApiError::from)?;
            }
        }
        tx.commit().await.map_err(ApiError::from)?;
        Ok(())
    }

    /// Keep the batch overlay in step with real stock: whenever stock leaves an
    /// item (a sale, a spoil, an ingredient depletion, a staged-production
    /// start, a stock take negative variance, or a negative manual adjustment),
    /// draw the quantity down from its open batches earliest-expiry-first (FEFO).
    pub async fn consume_batches_fefo(&self, business_id: &str, item_id: &str, quantity: f64) {
        let mut remaining = quantity;
        if remaining <= 0.0 { return; }
        let batches = sqlx::query_as::<_, (String, f64)>(
            "SELECT id, quantity FROM inventory_batches WHERE business_id=? AND item_id=? AND quantity > 0 ORDER BY (expiry_date IS NULL), expiry_date, received_at")
            .bind(business_id).bind(item_id).fetch_all(&self.db).await.unwrap_or_default();
        for (batch_id, batch_qty) in batches {
            if remaining <= 0.0001 { break; }
            let take = remaining.min(batch_qty);
            let _ = sqlx::query("UPDATE inventory_batches SET quantity = quantity - ?, updated_at=datetime('now') WHERE id=?")
                .bind(take).bind(&batch_id).execute(&self.db).await;
            remaining -= take;
        }
    }

    /// Transactional variant of `consume_batches_fefo` so callers running inside
    /// a `sqlx::Transaction` draw down batches atomically with the stock update.
    pub async fn consume_batches_fefo_tx(tx: &mut Transaction<'_, Sqlite>, business_id: &str, item_id: &str, quantity: f64) -> Result<(), sqlx::Error> {
        let mut remaining = quantity;
        if remaining <= 0.0 { return Ok(()); }
        let batches = sqlx::query_as::<_, (String, f64)>(
            "SELECT id, quantity FROM inventory_batches WHERE business_id=? AND item_id=? AND quantity > 0 ORDER BY (expiry_date IS NULL), expiry_date, received_at")
            .bind(business_id).bind(item_id).fetch_all(&mut **tx).await?;
        for (batch_id, batch_qty) in batches {
            if remaining <= 0.0001 { break; }
            let take = remaining.min(batch_qty);
            sqlx::query("UPDATE inventory_batches SET quantity = quantity - ?, updated_at=datetime('now') WHERE id=?")
                .bind(take).bind(&batch_id).execute(&mut **tx).await?;
            remaining -= take;
        }
        Ok(())
    }

    // ── CSV import/export ───────────────────────────────────────────────────
    pub async fn import_csv(&self, business_id: &str, csv_content: &str) -> Result<ImportResult, ApiError> {
        let mut rdr = csv::Reader::from_reader(csv_content.as_bytes());
        let headers = rdr.headers().map_err(|e| ApiError::bad_request(format!("Invalid CSV: {e}")))?.clone();
        let is_woocommerce = headers.iter().any(|h| h == "Regular price" || h == "Categories");
        let mut imported = 0usize; let mut updated = 0usize; let mut skipped = 0usize; let mut errors: Vec<String> = Vec::new();

        for (idx, result) in rdr.records().enumerate() {
            let record = match result { Ok(r) => r, Err(e) => { errors.push(format!("Row {}: {}", idx+2, e)); skipped += 1; continue; } };
            let get = |field: &str| -> Option<String> {
                headers.iter().position(|h| h == field).and_then(|i| record.get(i)).filter(|s| !s.is_empty()).map(|s| s.to_string())
            };
            let (name, category_name, sale_price, cost_price, stock_qty, reorder_level, image_url, tags, legacy_id, sku_hint, item_type_hint) = if is_woocommerce {
                let name = match get("Name") { Some(n) => n, None => { skipped += 1; continue; } };
                (name, get("Categories"),
                 get("Regular price").and_then(|s| s.parse::<f64>().ok()),
                 get("Cost").and_then(|s| s.parse::<f64>().ok()),
                 get("Stock").and_then(|s| s.parse::<f64>().ok()),
                 get("Low stock amount").and_then(|s| s.parse::<f64>().ok()),
                 get("Images"), get("Tags"), get("ID"), get("SKU"), None)
            } else {
                let name = match get("name") { Some(n) => n, None => { skipped += 1; continue; } };
                (name, get("category"),
                 get("sale_price").and_then(|s| s.parse::<f64>().ok()),
                 get("cost_price").and_then(|s| s.parse::<f64>().ok()),
                 get("stock_qty").and_then(|s| s.parse::<f64>().ok()),
                 get("reorder_level").and_then(|s| s.parse::<f64>().ok()),
                 get("image_url"), get("tags"), get("legacy_id"), get("sku"), get("item_type"))
            };
            if name.trim().is_empty() { skipped += 1; continue; }

            let category_id = if let Some(cat_name) = &category_name {
                if !cat_name.is_empty() {
                    let existing = sqlx::query_scalar::<_, String>(
                        "SELECT id FROM product_categories WHERE business_id=? AND name=?")
                        .bind(business_id).bind(cat_name).fetch_optional(&self.db).await.map_err(ApiError::from)?;
                    if let Some(cid) = existing { Some(cid) } else {
                        let cid = Uuid::new_v4().to_string();
                        sqlx::query("INSERT OR IGNORE INTO product_categories (id,business_id,name,color,sort_order,is_active) VALUES (?,?,?,'#6366f1',0,1)")
                            .bind(&cid).bind(business_id).bind(cat_name)
                            .execute(&self.db).await.map_err(ApiError::from)?;
                        Some(cid)
                    }
                } else { None }
            } else { None };

            let sku = match sku_hint {
                Some(s) if !s.trim().is_empty() => s.trim().to_string(),
                _ => {
                    let words: Vec<&str> = name.split_whitespace().collect();
                    let prefix: String = words.iter().take(3).map(|w| &w[..w.len().min(3)]).collect::<Vec<_>>().join("").to_uppercase();
                    format!("{}-{}", prefix, &Uuid::new_v4().to_string()[..6].to_uppercase())
                }
            };
            // Products are the default for CSV import; a row can opt into 'assembly'
            // (ingredient) via an optional item_type column.
            let item_type = match item_type_hint.as_deref() {
                Some("assembly") => "assembly",
                _ => "product",
            };

            // Match existing items by SKU (not name) so re-importing the same
            // catalogue updates prices/stock instead of silently skipping or duplicating.
            let existing = sqlx::query_as::<_, (String, f64)>(
                "SELECT id, quantity_on_hand FROM inventory_items WHERE business_id=? AND sku=?")
                .bind(business_id).bind(&sku).fetch_optional(&self.db).await.map_err(ApiError::from)?;

            if let Some((item_id, old_qty)) = existing {
                // ── UPDATE existing item (prices, stock levels, category, etc.) ──
                let new_qty = stock_qty.unwrap_or(old_qty);
                match sqlx::query(
                    "UPDATE inventory_items SET name=?, category_id=COALESCE(?,category_id), quantity_on_hand=?,
                     reorder_level=COALESCE(?,reorder_level), cost_price=COALESCE(?,cost_price), sale_price=COALESCE(?,sale_price),
                     image_url=COALESCE(?,image_url), tags=COALESCE(?,tags), legacy_pos_id=COALESCE(?,legacy_pos_id),
                     updated_at=datetime('now') WHERE id=?")
                    .bind(&name).bind(&category_id).bind(new_qty)
                    .bind(reorder_level).bind(cost_price).bind(sale_price)
                    .bind(&image_url).bind(&tags).bind(&legacy_id)
                    .bind(&item_id)
                    .execute(&self.db).await
                {
                    Ok(_) => {
                        updated += 1;
                        // Preserve the transaction-driven stock audit trail: log the
                        // net stock-level change from this import as a movement.
                        let delta = new_qty - old_qty;
                        if delta.abs() > 0.0001 {
                            let _ = sqlx::query("INSERT INTO inventory_movements (id,item_id,movement_type,delta_qty,notes) VALUES (?,?,'adjustment',?,?)")
                                .bind(Uuid::new_v4().to_string()).bind(&item_id).bind(delta).bind("CSV import stock sync")
                                .execute(&self.db).await;
                        }
                    }
                    Err(e) => { errors.push(format!("'{}': {}", name, e)); skipped += 1; }
                }
            } else {
                // ── INSERT new item ──
                let item_id = Uuid::new_v4().to_string();
                match sqlx::query("INSERT INTO inventory_items (id,business_id,category_id,sku,name,item_type,quantity_on_hand,reorder_level,cost_price,sale_price,image_url,tags,track_inventory,is_active,legacy_pos_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1,1,?)")
                    .bind(&item_id).bind(business_id).bind(&category_id).bind(&sku).bind(&name).bind(item_type)
                    .bind(stock_qty.unwrap_or(0.0)).bind(reorder_level.unwrap_or(5.0))
                    .bind(cost_price).bind(sale_price).bind(&image_url).bind(&tags).bind(&legacy_id)
                    .execute(&self.db).await {
                    Ok(_) => imported += 1,
                    Err(e) => { errors.push(format!("'{}': {}", name, e)); skipped += 1; }
                }
            }
        }
        Ok(ImportResult { imported, updated, skipped, errors })
    }

    pub async fn export_csv(&self, business_id: &str) -> Result<String, ApiError> {
        let items = self.list_items_filtered_ext(business_id, None, None, true).await?;
        let mut wtr = csv::Writer::from_writer(Vec::new());
        wtr.write_record(&["id","sku","name","category","sale_price","cost_price","stock_qty","reorder_level","unit","image_url","tags","is_active"]).ok();
        for item in &items {
            let row: Vec<String> = vec![
                item.id.clone(), item.sku.clone(), item.name.clone(),
                item.category_name.clone().unwrap_or_default(),
                item.sale_price.map(|p| p.to_string()).unwrap_or_default(),
                item.cost_price.map(|p| p.to_string()).unwrap_or_default(),
                item.quantity_on_hand.to_string(),
                item.reorder_level.to_string(),
                item.unit_of_measure.clone(),
                item.image_url.clone().unwrap_or_default(),
                item.tags.clone().unwrap_or_default(),
                if item.is_active == 1 { "1".into() } else { "0".into() },
            ];
            wtr.write_record(&row).ok();
        }
        let data = wtr.into_inner().map_err(|e| ApiError::internal(format!("CSV write error: {e}")))?;
        String::from_utf8(data).map_err(|e| ApiError::internal(format!("UTF-8 error: {e}")))
    }

    // ── Stock takes ─────────────────────────────────────────────────────────
    /// Backward-compatible wrapper (defaults to 'counter' scope).
    pub async fn start_stock_take(&self, business_id: &str, user_id: &str, performer_name: &str, notes: Option<String>) -> Result<StockTakeWithLines, ApiError> {
        self.start_stock_take_scoped(business_id, user_id, performer_name, "counter", notes).await
    }

    /// Start a scoped stock take:
    /// - `counter`: counts direct sellable products (Bar/Counter/Floor); excludes Accommodation rooms and Kitchen items.
    /// - `kitchen`: counts raw Kitchen ingredients (`item_type = 'assembly'`); completing updates ingredients
    ///              and automatically cascades through recipes to recalculate Kitchen products.
    pub async fn start_stock_take_scoped(
        &self,
        business_id: &str,
        user_id: &str,
        performer_name: &str,
        raw_scope: &str,
        notes: Option<String>,
    ) -> Result<StockTakeWithLines, ApiError> {
        let scope = match raw_scope.trim().to_lowercase().as_str() {
            "kitchen" => "kitchen",
            "counter" | "" => "counter",
            other => return Err(ApiError::bad_request(format!("Invalid stock take scope '{}' (use 'counter' or 'kitchen')", other))),
        };

        let items: Vec<InventoryItem> = if scope == "kitchen" {
            self.list_items_filtered_ext(business_id, None, Some("assembly"), true).await?
        } else {
            // Counter stock take: direct-stock sellable products, strictly excluding Accommodation rooms and Kitchen category/department
            let all_products = self.list_items_filtered_ext(business_id, None, Some("product"), true).await?;
            all_products
                .into_iter()
                .filter(|item| {
                    let is_kitchen = item.category_department.as_deref().map(|d| d.eq_ignore_ascii_case("kitchen")).unwrap_or(false)
                        || item.category_name.as_deref().map(|n| n.eq_ignore_ascii_case("kitchen")).unwrap_or(false);
                    let is_system_space = item.category_department.as_deref().map(|d| d.eq_ignore_ascii_case("accommodation") || d.eq_ignore_ascii_case("events")).unwrap_or(false)
                        || item.category_name.as_deref().map(|n| n.eq_ignore_ascii_case("accommodation") || n.eq_ignore_ascii_case("conference & events")).unwrap_or(false);
                    !is_kitchen && !is_system_space && item.track_inventory != 0 && (item.is_assembled == 0 || item.production_type == "staged")
                })
                .collect()
        };

        let st_id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO stock_takes (id,business_id,performed_by,performer_name,status,scope,notes) VALUES (?,?,?,?,'draft',?,?)")
            .bind(&st_id).bind(business_id).bind(user_id).bind(performer_name).bind(scope).bind(&notes)
            .execute(&self.db).await.map_err(ApiError::from)?;

        for item in &items {
            sqlx::query("INSERT INTO stock_take_lines (id,stock_take_id,item_id,item_name,item_sku,category_name,expected_qty,unit_of_measure,reorder_level,sale_price) VALUES (?,?,?,?,?,?,?,?,?,?)")
                .bind(Uuid::new_v4().to_string()).bind(&st_id).bind(&item.id).bind(&item.name).bind(&item.sku)
                .bind(&item.category_name).bind(item.quantity_on_hand)
                .bind(&item.unit_of_measure).bind(item.reorder_level).bind(item.sale_price)
                .execute(&self.db).await.map_err(ApiError::from)?;
        }
        self.get_stock_take(&st_id).await
    }

    pub async fn update_count_line(&self, line_id: &str, counted: f64) -> Result<StockTakeLine, ApiError> {
        let expected: f64 = sqlx::query_scalar("SELECT expected_qty FROM stock_take_lines WHERE id=?")
            .bind(line_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        sqlx::query("UPDATE stock_take_lines SET counted_qty=?, variance=? WHERE id=?")
            .bind(counted).bind(counted - expected).bind(line_id)
            .execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query_as::<_, StockTakeLine>("SELECT * FROM stock_take_lines WHERE id=?")
            .bind(line_id).fetch_one(&self.db).await.map_err(ApiError::from)
    }

    pub async fn update_count_line_checked(&self, business_id: &str, line_id: &str, counted: f64) -> Result<StockTakeLine, ApiError> {
        if !counted.is_finite() || counted < 0.0 {
            return Err(ApiError::bad_request("Counted quantity must be 0 or greater"));
        }
        let check: Option<(String, String)> = sqlx::query_as(
            "SELECT st.business_id, st.status
             FROM stock_take_lines stl JOIN stock_takes st ON st.id = stl.stock_take_id
             WHERE stl.id=?",
        )
        .bind(line_id).fetch_optional(&self.db).await.map_err(ApiError::from)?;
        let (owner_bid, status) = check.ok_or_else(|| ApiError::not_found("Stock take line not found"))?;
        if owner_bid != business_id {
            return Err(ApiError::not_found("Stock take line not found"));
        }
        if status != "draft" {
            return Err(ApiError::bad_request("Cannot edit counts on a completed stock take"));
        }
        self.update_count_line(line_id, counted).await
    }

    pub async fn complete_stock_take(&self, st_id: &str, business_id: &str) -> Result<StockTakeWithLines, ApiError> {
        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        let take = sqlx::query_as::<_, StockTake>("SELECT * FROM stock_takes WHERE id=? AND business_id=?")
            .bind(st_id).bind(business_id).fetch_optional(&mut *tx).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Stock take not found"))?;
        if take.status != "draft" {
            return Err(ApiError::bad_request("This stock take has already been completed"));
        }
        let lines = sqlx::query_as::<_, StockTakeLine>("SELECT * FROM stock_take_lines WHERE stock_take_id=?")
            .bind(st_id).fetch_all(&mut *tx).await.map_err(ApiError::from)?;
        for line in &lines {
            if let Some(counted) = line.counted_qty {
                let variance = line.variance.unwrap_or(counted - line.expected_qty);
                sqlx::query("UPDATE inventory_items SET quantity_on_hand=?, updated_at=datetime('now') WHERE id=? AND business_id=?")
                    .bind(counted).bind(&line.item_id).bind(business_id)
                    .execute(&mut *tx).await.map_err(ApiError::from)?;
                sqlx::query("INSERT INTO inventory_movements (id,item_id,movement_type,delta_qty,notes) VALUES (?,?,'stock_take',?,?)")
                    .bind(Uuid::new_v4().to_string()).bind(&line.item_id).bind(variance)
                    .bind(format!("{} stock take {}", take.scope, st_id)).execute(&mut *tx).await.map_err(ApiError::from)?;
                if variance.abs() > 0.0001 {
                    smeazy_common::sync_outbox::record_inventory_ledger_tx(
                        &mut tx,
                        business_id,
                        &line.item_id,
                        None,
                        variance,
                        "STOCK_TAKE_ADJ",
                        Some(st_id),
                        Some(&take.performed_by),
                        format!("stocktake:{}:{}", st_id, line.item_id),
                    )
                    .await
                    .map_err(ApiError::from)?;
                }
                if variance < -0.0001 {
                    Self::consume_batches_fefo_tx(&mut tx, business_id, &line.item_id, -variance)
                        .await.map_err(ApiError::from)?;
                }
            }
        }
        // Kitchen stock take updates ingredients -> automatically cascades through recipes -> updates Kitchen products!
        let synced_kitchen_products = if take.scope == "kitchen" {
            Some(Self::sync_recipe_product_quantities_tx(&mut tx, business_id).await.map_err(ApiError::from)?)
        } else {
            None
        };

        sqlx::query("UPDATE stock_takes SET status='completed', completed_at=datetime('now') WHERE id=? AND business_id=?")
            .bind(st_id).bind(business_id).execute(&mut *tx).await.map_err(ApiError::from)?;
        tx.commit().await.map_err(ApiError::from)?;
        let mut res = self.get_stock_take(st_id).await?;
        res.synced_kitchen_products = synced_kitchen_products;
        Ok(res)
    }

    pub async fn get_stock_take(&self, st_id: &str) -> Result<StockTakeWithLines, ApiError> {
        let take = sqlx::query_as::<_, StockTake>("SELECT * FROM stock_takes WHERE id=?")
            .bind(st_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        let lines = sqlx::query_as::<_, StockTakeLine>("SELECT * FROM stock_take_lines WHERE stock_take_id=? ORDER BY item_name")
            .bind(st_id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        Ok(StockTakeWithLines { take, lines, synced_kitchen_products: None })
    }

    pub async fn list_stock_takes(&self, business_id: &str) -> Result<Vec<StockTake>, ApiError> {
        sqlx::query_as::<_, StockTake>("SELECT * FROM stock_takes WHERE business_id=? ORDER BY started_at DESC")
            .bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)
    }

    /// Delete a pending ('draft') stock take and its lines. Refuses to delete completed stock takes.
    pub async fn delete_stock_take(&self, st_id: &str, business_id: &str) -> Result<(StockTake, i64), ApiError> {
        let take = sqlx::query_as::<_, StockTake>("SELECT * FROM stock_takes WHERE id=? AND business_id=?")
            .bind(st_id).bind(business_id).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Stock take not found"))?;
        if take.status != "draft" {
            return Err(ApiError::bad_request("Only pending draft stock takes can be deleted. Completed stock takes are preserved for auditing."));
        }
        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        let line_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM stock_take_lines WHERE stock_take_id=?")
            .bind(st_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;
        sqlx::query("DELETE FROM stock_take_lines WHERE stock_take_id=?")
            .bind(st_id).execute(&mut *tx).await.map_err(ApiError::from)?;
        sqlx::query("DELETE FROM stock_takes WHERE id=? AND business_id=?")
            .bind(st_id).bind(business_id).execute(&mut *tx).await.map_err(ApiError::from)?;
        tx.commit().await.map_err(ApiError::from)?;
        Ok((take, line_count))
    }

    // ── Suppliers ───────────────────────────────────────────────────────────
    pub async fn list_suppliers(&self, business_id: &str) -> Result<Vec<Supplier>, ApiError> {
        sqlx::query_as::<_, Supplier>("SELECT * FROM suppliers WHERE business_id=? AND is_active=1 ORDER BY name")
            .bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)
    }

    pub async fn create_supplier(&self, business_id: &str, req: CreateSupplierReq) -> Result<Supplier, ApiError> {
        let id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO suppliers (id,business_id,name,contact_name,phone,email,address,notes,is_active) VALUES (?,?,?,?,?,?,?,?,1)")
            .bind(&id).bind(business_id).bind(&req.name).bind(&req.contact_name)
            .bind(&req.phone).bind(&req.email).bind(&req.address).bind(&req.notes)
            .execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query_as::<_, Supplier>("SELECT * FROM suppliers WHERE id=?")
            .bind(&id).fetch_one(&self.db).await.map_err(ApiError::from)
    }

    pub async fn update_supplier(&self, id: &str, business_id: &str, req: UpdateSupplierReq) -> Result<Supplier, ApiError> {
        sqlx::query("UPDATE suppliers SET name=COALESCE(?,name), contact_name=COALESCE(?,contact_name), phone=COALESCE(?,phone), email=COALESCE(?,email), address=COALESCE(?,address), notes=COALESCE(?,notes), is_active=COALESCE(?,is_active) WHERE id=? AND business_id=?")
            .bind(&req.name).bind(&req.contact_name).bind(&req.phone).bind(&req.email)
            .bind(&req.address).bind(&req.notes)
            .bind(req.is_active.map(|b| if b { 1i64 } else { 0i64 }))
            .bind(id).bind(business_id)
            .execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query_as::<_, Supplier>("SELECT * FROM suppliers WHERE id=?")
            .bind(id).fetch_one(&self.db).await.map_err(ApiError::from)
    }

    // ── Requisitions ────────────────────────────────────────────────────────
    pub async fn create_requisition(&self, business_id: &str, user_id: &str, raiser_name: &str, req: CreateRequisitionReq) -> Result<RequisitionWithLines, ApiError> {
        let req_id = Uuid::new_v4().to_string();
        let ref_num = format!("PO-{}-{}", chrono::Utc::now().format("%Y%m%d"), &req_id[..4].to_uppercase());
        // Resolve supplier name if supplier_id given
        let supplier_name: Option<String> = if let Some(ref sid) = req.supplier_id {
            sqlx::query_scalar("SELECT name FROM suppliers WHERE id=?")
                .bind(sid).fetch_optional(&self.db).await.map_err(ApiError::from)?
        } else { None };
        sqlx::query("INSERT INTO requisitions (id,business_id,ref_number,raised_by,raiser_name,supplier_id,supplier_name,status,notes) VALUES (?,?,?,?,?,?,?,'draft',?)")
            .bind(&req_id).bind(business_id).bind(&ref_num)
            .bind(user_id).bind(raiser_name).bind(&req.supplier_id).bind(&supplier_name).bind(&req.notes)
            .execute(&self.db).await.map_err(ApiError::from)?;
        for line in &req.lines {
            sqlx::query("INSERT INTO requisition_lines (id,requisition_id,item_id,item_name,item_sku,unit_of_measure,requested_qty,received_qty,unit_cost,notes) VALUES (?,?,?,?,?,?,?,0,?,?)")
                .bind(Uuid::new_v4().to_string()).bind(&req_id).bind(&line.item_id).bind(&line.item_name)
                .bind(&line.item_sku).bind(line.unit_of_measure.as_deref().unwrap_or("unit"))
                .bind(line.requested_qty).bind(line.unit_cost).bind(&line.notes)
                .execute(&self.db).await.map_err(ApiError::from)?;
        }
        self.get_requisition(&req_id).await
    }

    pub async fn get_requisition(&self, req_id: &str) -> Result<RequisitionWithLines, ApiError> {
        let req = sqlx::query_as::<_, Requisition>("SELECT * FROM requisitions WHERE id=?")
            .bind(req_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        let lines = sqlx::query_as::<_, RequisitionLine>("SELECT * FROM requisition_lines WHERE requisition_id=?")
            .bind(req_id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        Ok(RequisitionWithLines { req, lines })
    }

    pub async fn list_requisitions(&self, business_id: &str) -> Result<Vec<Requisition>, ApiError> {
        sqlx::query_as::<_, Requisition>("SELECT * FROM requisitions WHERE business_id=? ORDER BY created_at DESC")
            .bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)
    }

    pub async fn submit_requisition(&self, req_id: &str) -> Result<Requisition, ApiError> {
        sqlx::query("UPDATE requisitions SET status='submitted', submitted_at=datetime('now') WHERE id=? AND status='draft'")
            .bind(req_id).execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query_as::<_, Requisition>("SELECT * FROM requisitions WHERE id=?")
            .bind(req_id).fetch_one(&self.db).await.map_err(ApiError::from)
    }

    pub async fn receive_line(&self, ctx: &TenantContext, line_id: &str, qty: f64, expiry_date: Option<&str>) -> Result<RequisitionLine, ApiError> {
        if !qty.is_finite() || qty <= 0.0 {
            return Err(ApiError::bad_request("Received quantity must be positive"));
        }
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let mut tx = self.db.begin().await.map_err(ApiError::from)?;

        let existing = sqlx::query_as::<_, RequisitionLine>("SELECT * FROM requisition_lines WHERE id=?")
            .bind(line_id).fetch_optional(&mut *tx).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Requisition line not found"))?;

        let req_bid: Option<String> = sqlx::query_scalar("SELECT business_id FROM requisitions WHERE id=?")
            .bind(&existing.requisition_id).fetch_optional(&mut *tx).await.map_err(ApiError::from)?;
        if req_bid.as_deref() != Some(bid.as_str()) {
            return Err(ApiError::not_found("Requisition line not found"));
        }

        if existing.received_at.is_some() {
            return Err(ApiError::conflict("This requisition line has already been received"));
        }

        let res = sqlx::query("UPDATE requisition_lines SET received_qty=?, received_at=datetime('now') WHERE id=? AND received_at IS NULL")
            .bind(qty).bind(line_id).execute(&mut *tx).await.map_err(ApiError::from)?;
        if res.rows_affected() == 0 {
            return Err(ApiError::conflict("This requisition line has already been received"));
        }

        let line = sqlx::query_as::<_, RequisitionLine>("SELECT * FROM requisition_lines WHERE id=?")
            .bind(line_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;

        if let Some(ref iid) = line.item_id {
            sqlx::query("UPDATE inventory_items SET quantity_on_hand = quantity_on_hand + ?, updated_at=datetime('now') WHERE id=?")
                .bind(qty).bind(iid).execute(&mut *tx).await.map_err(ApiError::from)?;
            sqlx::query("INSERT INTO inventory_movements (id,item_id,movement_type,delta_qty,moved_by,notes) VALUES (?,?,'purchase',?,?,?)")
                .bind(Uuid::new_v4().to_string()).bind(iid).bind(qty)
                .bind(ctx.user_id.to_string()).bind(format!("Requisition line {}", line_id))
                .execute(&mut *tx).await.map_err(ApiError::from)?;
            let (total, received): (i64, i64) = sqlx::query_as(
                "SELECT COUNT(*), COUNT(received_at) FROM requisition_lines WHERE requisition_id=?")
                .bind(&line.requisition_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;
            let new_status = if received == total { "received" } else { "partially_received" };
            sqlx::query("UPDATE requisitions SET status=?, received_at=CASE WHEN ?='received' THEN datetime('now') ELSE received_at END WHERE id=?")
                .bind(new_status).bind(new_status).bind(&line.requisition_id)
                .execute(&mut *tx).await.map_err(ApiError::from)?;

            let batch_id = Uuid::new_v4().to_string();
            let batch_number = Self::generate_batch_number();
            sqlx::query("INSERT INTO inventory_batches (id,business_id,item_id,batch_number,quantity,expiry_date,source,requisition_line_id,notes) VALUES (?,?,?,?,?,?,'restock',?,NULL)")
                .bind(&batch_id).bind(&bid).bind(iid).bind(&batch_number).bind(qty)
                .bind(expiry_date.filter(|s| !s.is_empty())).bind(line_id)
                .execute(&mut *tx).await.map_err(ApiError::from)?;

            let item_type: Option<String> = sqlx::query_scalar("SELECT item_type FROM inventory_items WHERE id=?")
                .bind(iid).fetch_optional(&mut *tx).await.map_err(ApiError::from)?;
            if item_type.as_deref() == Some("assembly") {
                Self::sync_recipe_product_quantities_tx(&mut tx, &bid).await.map_err(ApiError::from)?;
            }
        }

        smeazy_common::audit::audit_tx(&mut tx, smeazy_common::audit::AuditEntry::new(
            &bid, "requisition.receive_line", "requisition_line",
            format!("Received {} × {} on PO", qty, line.item_name))
            .actor(ctx.user_id.to_string())
            .entity(line_id, line.item_name.clone())
            .meta(&serde_json::json!({
                "requisition_id": line.requisition_id,
                "item_id": line.item_id,
                "received_qty": qty,
                "expiry_date": expiry_date,
            }))).await.map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        Ok(line)
    }

    // ── Inventory batches ───────────────────────────────────────────────────
    fn generate_batch_number() -> String {
        format!("BATCH-{}-{}", chrono::Utc::now().format("%Y%m%d"), &Uuid::new_v4().to_string()[..6].to_uppercase())
    }

    pub async fn create_batch(&self, business_id: &str, item_id: &str, quantity: f64, expiry_date: Option<&str>, source: &str, requisition_line_id: Option<&str>, notes: Option<&str>) -> Result<InventoryBatch, ApiError> {
        let id = Uuid::new_v4().to_string();
        let batch_number = Self::generate_batch_number();
        sqlx::query("INSERT INTO inventory_batches (id,business_id,item_id,batch_number,quantity,expiry_date,source,requisition_line_id,notes) VALUES (?,?,?,?,?,?,?,?,?)")
            .bind(&id).bind(business_id).bind(item_id).bind(&batch_number).bind(quantity)
            .bind(expiry_date.filter(|s| !s.is_empty())).bind(source).bind(requisition_line_id).bind(notes)
            .execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query_as::<_, InventoryBatch>("SELECT * FROM inventory_batches WHERE id=?")
            .bind(&id).fetch_one(&self.db).await.map_err(ApiError::from)
    }

    /// Manually record a batch from the Inventory list (e.g. stock that arrived
    /// outside a purchase order, or backfilling batch records for existing stock).
    pub async fn create_batch_manual(&self, ctx: &TenantContext, item_id: &str, req: CreateBatchReq) -> Result<InventoryBatch, ApiError> {
        if req.quantity <= 0.0 { return Err(ApiError::bad_request("Batch quantity must be positive")); }
        let bid = ctx.business_id.map(|b| b.to_string()).unwrap_or_default();
        let item_exists: Option<String> = sqlx::query_scalar("SELECT id FROM inventory_items WHERE id=? AND business_id=?")
            .bind(item_id).bind(&bid).fetch_optional(&self.db).await.map_err(ApiError::from)?;
        let item_id = item_exists.ok_or_else(|| ApiError::not_found("Item not found"))?;
        let batch = self.create_batch(&bid, &item_id, req.quantity, req.expiry_date.as_deref(), "manual", None, req.notes.as_deref()).await?;
        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(&bid, "inventory.batch_create", "inventory_batch", format!("Recorded batch {} ({} units)", batch.batch_number, batch.quantity))
            .actor(ctx.user_id.to_string()).entity(&batch.id, batch.batch_number.clone())
            .meta(&serde_json::json!({ "item_id": item_id, "quantity": batch.quantity, "expiry_date": batch.expiry_date }))).await;
        Ok(batch)
    }

    pub async fn list_batches(&self, business_id: &str, item_id: &str) -> Result<Vec<InventoryBatch>, ApiError> {
        sqlx::query_as::<_, InventoryBatch>(
            "SELECT * FROM inventory_batches WHERE business_id=? AND item_id=? ORDER BY (expiry_date IS NULL), expiry_date, received_at DESC")
            .bind(business_id).bind(item_id).fetch_all(&self.db).await.map_err(ApiError::from)
    }

    /// Batches expiring within `days` days (or already expired), across the
    /// whole business — used for an expiry alert list. Excludes depleted batches.
    pub async fn expiring_batches(&self, business_id: &str, days: i64) -> Result<Vec<InventoryBatch>, ApiError> {
        sqlx::query_as::<_, InventoryBatch>(
            "SELECT * FROM inventory_batches WHERE business_id=? AND quantity > 0 AND expiry_date IS NOT NULL AND date(expiry_date) <= date('now', ?) ORDER BY expiry_date")
            .bind(business_id).bind(format!("+{} days", days.max(0)))
            .fetch_all(&self.db).await.map_err(ApiError::from)
    }

    pub async fn update_batch(&self, ctx: &TenantContext, batch_id: &str, req: UpdateBatchReq) -> Result<InventoryBatch, ApiError> {
        let bid = ctx.business_id.map(|b| b.to_string()).unwrap_or_default();
        sqlx::query("UPDATE inventory_batches SET expiry_date=COALESCE(?,expiry_date), quantity=COALESCE(?,quantity), notes=COALESCE(?,notes), updated_at=datetime('now') WHERE id=? AND business_id=?")
            .bind(&req.expiry_date).bind(req.quantity).bind(&req.notes).bind(batch_id).bind(&bid)
            .execute(&self.db).await.map_err(ApiError::from)?;
        let batch = sqlx::query_as::<_, InventoryBatch>("SELECT * FROM inventory_batches WHERE id=? AND business_id=?")
            .bind(batch_id).bind(&bid).fetch_one(&self.db).await.map_err(ApiError::from)?;
        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(&bid, "inventory.batch_update", "inventory_batch", format!("Updated batch {}", batch.batch_number))
            .actor(ctx.user_id.to_string()).entity(&batch.id, batch.batch_number.clone())
            .meta(&serde_json::json!({ "quantity": batch.quantity, "expiry_date": batch.expiry_date, "notes": batch.notes }))).await;
        Ok(batch)
    }
}

impl InventoryService {
    // ── Recipes / Bill of Materials ───────────────────────────────────────────
    pub async fn get_recipe(&self, business_id: &str, product_id: &str) -> Result<ProductRecipe, ApiError> {
        let product = sqlx::query_as::<_, (String, i64)>(
            "SELECT name, is_assembled FROM inventory_items WHERE id=? AND business_id=?")
            .bind(product_id).bind(business_id).fetch_optional(&self.db).await.map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Product not found"))?;

        let rows = sqlx::query_as::<_, (String, String, String, String, f64, f64)>(
            "SELECT rc.id, rc.ingredient_id, i.name, i.unit_of_measure, rc.quantity, i.quantity_on_hand
             FROM recipe_components rc JOIN inventory_items i ON i.id = rc.ingredient_id
             WHERE rc.product_id=? AND rc.business_id=? ORDER BY i.name")
            .bind(product_id).bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)?;

        let components: Vec<RecipeComponent> = rows.into_iter().map(|(id, ing_id, name, unit, qty, on_hand)| RecipeComponent {
            id, ingredient_id: ing_id, ingredient_name: name, ingredient_unit: unit, quantity: qty, ingredient_on_hand: on_hand,
        }).collect();

        // Buildable = min over components of floor(on_hand / per-unit qty)
        let buildable_qty = components.iter()
            .filter(|c| c.quantity > 0.0)
            .map(|c| (c.ingredient_on_hand / c.quantity).floor())
            .fold(f64::INFINITY, f64::min);
        let buildable_qty = if buildable_qty.is_finite() { buildable_qty } else { 0.0 };

        Ok(ProductRecipe {
            product_id: product_id.to_string(), product_name: product.0,
            is_assembled: product.1 != 0, components, buildable_qty,
        })
    }

    pub async fn set_recipe(&self, ctx: &TenantContext, product_id: &str, req: SetRecipeReq) -> Result<ProductRecipe, ApiError> {
        let bid = ctx.business_id.map(|b| b.to_string()).unwrap_or_default();
        let current: Option<(String, f64)> = sqlx::query_as(
            "SELECT production_type, wip_quantity FROM inventory_items WHERE id=? AND business_id=?")
            .bind(product_id).bind(&bid).fetch_optional(&self.db).await.map_err(ApiError::from)?;
        let (current_pt, current_wip) = current.ok_or_else(|| ApiError::not_found("Product not found"))?;
        if !req.is_assembled && current_pt == "staged" && current_wip > 0.0001 {
            return Err(ApiError::bad_request(format!(
                "Cannot switch item from staged to one-step while {} unit(s) are still in processing",
                current_wip
            )));
        }

        // Validate all ingredients exist and are assembly items in this business.
        for c in &req.components {
            let ok: Option<String> = sqlx::query_scalar("SELECT item_type FROM inventory_items WHERE id=? AND business_id=?")
                .bind(&c.ingredient_id).bind(&bid).fetch_optional(&self.db).await.map_err(ApiError::from)?;
            match ok.as_deref() {
                Some("assembly") => {}
                Some(_) => return Err(ApiError::bad_request("Recipe components must be assembly (ingredient) items")),
                None => return Err(ApiError::bad_request("Ingredient not found")),
            }
            if c.quantity <= 0.0 { return Err(ApiError::bad_request("Component quantity must be positive")); }
        }
        // Mark the product assembled or not. Dropping the recipe altogether also
        // resets production_type back to one_step — "staged" only makes sense
        // when there's a recipe to stage the ingredients from.
        sqlx::query("UPDATE inventory_items SET is_assembled=?, production_type=CASE WHEN ?=0 THEN 'one_step' ELSE production_type END, updated_at=datetime('now') WHERE id=? AND business_id=?")
            .bind(if req.is_assembled { 1i64 } else { 0 }).bind(if req.is_assembled { 1i64 } else { 0 }).bind(product_id).bind(&bid)
            .execute(&self.db).await.map_err(ApiError::from)?;
        // Replace components.
        sqlx::query("DELETE FROM recipe_components WHERE product_id=? AND business_id=?")
            .bind(product_id).bind(&bid).execute(&self.db).await.map_err(ApiError::from)?;
        for c in &req.components {
            sqlx::query("INSERT OR IGNORE INTO recipe_components (id,business_id,product_id,ingredient_id,quantity) VALUES (?,?,?,?,?)")
                .bind(Uuid::new_v4().to_string()).bind(&bid).bind(product_id).bind(&c.ingredient_id).bind(c.quantity)
                .execute(&self.db).await.map_err(ApiError::from)?;
        }
        // Immediately sync buildable quantity for one-step recipe products
        let _ = self.sync_recipe_product_quantities(&bid).await;
        let recipe = self.get_recipe(&bid, product_id).await?;
        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(&bid, "recipe.update", "recipe", format!("Set recipe for {} ({} ingredients)", recipe.product_name, recipe.components.len()))
            .actor(ctx.user_id.to_string()).entity(product_id, recipe.product_name.clone())).await;
        Ok(recipe)
    }

    /// Bulk "delete" — safe soft-delete (deactivate). Items with sales, stock-take,
    /// or requisition history can't be hard-deleted without corrupting the audit
    /// trail, so this deactivates them instead: they drop out of the active list,
    /// the POS, and low-stock alerts, but historical records stay intact.
    pub async fn bulk_deactivate_items(&self, ctx: &TenantContext, ids: &[String]) -> Result<BulkDeleteResult, ApiError> {
        if ids.is_empty() { return Err(ApiError::bad_request("No items selected")); }
        let bid = ctx.business_id.map(|b| b.to_string()).unwrap_or_default();
        let mut deactivated = Vec::new();
        for id in ids {
            let item = self.get_item(id).await.ok();
            if matches!(item.as_ref().and_then(|i| i.category_department.as_deref()), Some("Accommodation") | Some("Events")) {
                continue;
            }
            let res = sqlx::query("UPDATE inventory_items SET is_active=0, updated_at=datetime('now') WHERE id=? AND business_id=?")
                .bind(id).bind(&bid).execute(&self.db).await.map_err(ApiError::from)?;
            if res.rows_affected() > 0 { deactivated.push(id.clone()); }
        }
        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(&bid, "inventory.bulk_delete", "inventory_item", format!("Deleted {} item(s)", deactivated.len()))
            .actor(ctx.user_id.to_string())
            .meta(&serde_json::json!({ "ids": deactivated }))).await;
        Ok(BulkDeleteResult { deactivated: deactivated.len(), ids: deactivated })
    }

    /// Deplete ingredient stock for a One-step assembled product being sold or
    /// spoiled. Returns true if ingredients were depleted this way, false if the
    /// caller should instead deduct the product's own stock directly — which is
    /// the right thing both for plain direct-stock products AND for a Staged
    /// kitchen item (its ingredients were already deducted back when the batch
    /// was put into production; selling/spoiling it now consumes the already-
    /// processed quantity_on_hand, not the raw ingredients a second time).
    pub async fn deplete_ingredients(&self, business_id: &str, product_id: &str, units: f64, movement: &str, order_id: Option<&str>) -> Result<bool, ApiError> {
        let row: Option<(i64, String)> = sqlx::query_as(
            "SELECT is_assembled, production_type FROM inventory_items WHERE id=? AND business_id=?")
            .bind(product_id).bind(business_id).fetch_optional(&self.db).await.map_err(ApiError::from)?;
        let is_one_step_assembled = match row { Some((1, pt)) => pt == "one_step", _ => false };
        if !is_one_step_assembled { return Ok(false); }

        let components = sqlx::query_as::<_, (String, f64)>(
            "SELECT ingredient_id, quantity FROM recipe_components WHERE product_id=? AND business_id=?")
            .bind(product_id).bind(business_id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        for (ing_id, per_unit) in components {
            let consumed = per_unit * units;
            sqlx::query("UPDATE inventory_items SET quantity_on_hand = quantity_on_hand - ?, updated_at=datetime('now') WHERE id=? AND track_inventory=1")
                .bind(consumed).bind(&ing_id).execute(&self.db).await.map_err(ApiError::from)?;
            sqlx::query("INSERT INTO inventory_movements (id,item_id,order_id,movement_type,delta_qty,notes) VALUES (?,?,?,?,?,?)")
                .bind(Uuid::new_v4().to_string()).bind(&ing_id).bind(order_id).bind(movement).bind(-consumed)
                .bind(format!("Ingredient depletion for assembled product ({} units)", units))
                .execute(&self.db).await.map_err(ApiError::from)?;
            self.consume_batches_fefo(business_id, &ing_id, consumed).await;
        }
        let _ = self.sync_recipe_product_quantities(business_id).await;
        Ok(true)
    }

    // ── Staged kitchen production ─────────────────────────────────────────────
    /// Put a batch of a Staged item into production: deducts its recipe's
    /// ingredients right away and moves the produced quantity into wip_quantity
    /// inside a single database transaction so any failure rolls everything back.
    pub async fn process_batch(&self, ctx: &TenantContext, product_id: &str, req: ProcessBatchReq) -> Result<InventoryItem, ApiError> {
        if !smeazy_common::roles::is_storekeeper_or_above(ctx) {
            return Err(ApiError::forbidden("Only storekeepers and above can start batch processing"));
        }
        if !req.quantity.is_finite() || req.quantity <= 0.0 {
            return Err(ApiError::bad_request("Quantity to process must be positive"));
        }
        let bid = ctx.business_id.map(|b| b.to_string()).unwrap_or_default();
        let mut tx = self.db.begin().await.map_err(ApiError::from)?;

        let row: Option<(i64, String, String)> = sqlx::query_as("SELECT is_assembled, production_type, name FROM inventory_items WHERE id=? AND business_id=?")
            .bind(product_id).bind(&bid).fetch_optional(&mut *tx).await.map_err(ApiError::from)?;
        let (is_staged, item_name) = match row {
            Some((1, pt, name)) => (pt == "staged", name),
            Some((_, _, name)) => (false, name),
            None => return Err(ApiError::not_found("Item not found")),
        };
        if !is_staged { return Err(ApiError::bad_request("Only a Staged item with a recipe can be put into production")); }

        let components = sqlx::query_as::<_, (String, f64)>(
            "SELECT ingredient_id, quantity FROM recipe_components WHERE product_id=? AND business_id=?")
            .bind(product_id).bind(&bid).fetch_all(&mut *tx).await.map_err(ApiError::from)?;
        if components.is_empty() { return Err(ApiError::bad_request("This item has no recipe components to consume")); }

        for (ing_id, per_unit) in &components {
            let consumed = per_unit * req.quantity;
            let on_hand: f64 = sqlx::query_scalar("SELECT quantity_on_hand FROM inventory_items WHERE id=?")
                .bind(ing_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;
            if on_hand < consumed - 0.0001 {
                return Err(ApiError::bad_request(format!("Not enough ingredient stock to process {} units", req.quantity)));
            }
            sqlx::query("UPDATE inventory_items SET quantity_on_hand = quantity_on_hand - ?, updated_at=datetime('now') WHERE id=?")
                .bind(consumed).bind(ing_id).execute(&mut *tx).await.map_err(ApiError::from)?;
            sqlx::query("INSERT INTO inventory_movements (id,item_id,movement_type,delta_qty,moved_by,notes) VALUES (?,?,'kitchen_process_start',?,?,?)")
                .bind(Uuid::new_v4().to_string()).bind(ing_id).bind(-consumed)
                .bind(ctx.user_id.to_string())
                .bind(format!("Put into production for staged item ({} units)", req.quantity))
                .execute(&mut *tx).await.map_err(ApiError::from)?;
            Self::consume_batches_fefo_tx(&mut tx, &bid, ing_id, consumed).await.map_err(ApiError::from)?;
        }

        sqlx::query("UPDATE inventory_items SET wip_quantity = wip_quantity + ?, updated_at=datetime('now') WHERE id=?")
            .bind(req.quantity).bind(product_id).execute(&mut *tx).await.map_err(ApiError::from)?;

        let new_wip: f64 = sqlx::query_scalar("SELECT wip_quantity FROM inventory_items WHERE id=?")
            .bind(product_id).fetch_one(&mut *tx).await.map_err(ApiError::from)?;

        // Keep one-step kitchen products sharing these ingredients synced too
        Self::sync_recipe_product_quantities_tx(&mut tx, &bid).await.map_err(ApiError::from)?;

        smeazy_common::audit::audit_tx(&mut tx, smeazy_common::audit::AuditEntry::new(&bid, "kitchen.process_start", "inventory_item", format!("Started processing {} × {} (ingredients deducted)", req.quantity, item_name))
            .actor(ctx.user_id.to_string()).entity(product_id, item_name)
            .meta(&serde_json::json!({ "quantity": req.quantity, "wip_quantity": new_wip }))).await.map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        self.get_item(product_id).await
    }

    /// Mark units that were in the "processing" stage as finished — moves them
    /// from wip_quantity into quantity_on_hand (ready-to-eat, sellable stock).
    pub async fn complete_processing(&self, ctx: &TenantContext, product_id: &str, req: CompleteProcessingReq) -> Result<InventoryItem, ApiError> {
        if !smeazy_common::roles::is_storekeeper_or_above(ctx) {
            return Err(ApiError::forbidden("Only storekeepers and above can complete batch processing"));
        }
        if !req.quantity.is_finite() || req.quantity <= 0.0 {
            return Err(ApiError::bad_request("Quantity to complete must be positive"));
        }
        let bid = ctx.business_id.map(|b| b.to_string()).unwrap_or_default();
        let wip: Option<f64> = sqlx::query_scalar("SELECT wip_quantity FROM inventory_items WHERE id=? AND business_id=? AND production_type='staged'")
            .bind(product_id).bind(&bid).fetch_optional(&self.db).await.map_err(ApiError::from)?;
        let wip = wip.ok_or_else(|| ApiError::not_found("Staged item not found"))?;
        if req.quantity > wip + 0.0001 {
            return Err(ApiError::bad_request(format!("Only {} unit(s) are in processing", wip)));
        }
        sqlx::query("UPDATE inventory_items SET wip_quantity = wip_quantity - ?, quantity_on_hand = quantity_on_hand + ?, updated_at=datetime('now') WHERE id=?")
            .bind(req.quantity).bind(req.quantity).bind(product_id).execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query("INSERT INTO inventory_movements (id,item_id,movement_type,delta_qty,moved_by,notes) VALUES (?,?,'kitchen_process_complete',?,?,?)")
            .bind(Uuid::new_v4().to_string()).bind(product_id).bind(req.quantity)
            .bind(ctx.user_id.to_string())
            .bind(format!("Finished processing {} units — now ready to sell", req.quantity))
            .execute(&self.db).await.map_err(ApiError::from)?;

        let item = self.get_item(product_id).await?;
        smeazy_common::audit::audit(&self.db, smeazy_common::audit::AuditEntry::new(&bid, "kitchen.process_complete", "inventory_item", format!("Finished processing {} × {} — now ready-to-sell", req.quantity, item.name))
            .actor(ctx.user_id.to_string()).entity(product_id, item.name.clone())
            .meta(&serde_json::json!({ "quantity": req.quantity, "on_hand": item.quantity_on_hand, "wip_remaining": item.wip_quantity }))).await;
        Ok(item)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use smeazy_common::test_support::TestFixture;

    fn item_req(name: &str, item_type: &str, qty: f64, production_type: Option<&str>) -> CreateItemReq {
        CreateItemReq {
            sku: None,
            name: name.to_string(),
            category_id: None,
            description: None,
            item_type: Some(item_type.to_string()),
            quantity: Some(qty),
            reorder_level: Some(5.0),
            unit_of_measure: Some("unit".to_string()),
            cost_price: Some(50.0),
            purchase_cost: None,
            units_per_cost: None,
            sale_price: Some(100.0),
            image_url: None,
            tags: None,
            track_inventory: Some(true),
            production_type: production_type.map(|s| s.to_string()),
        }
    }

    #[tokio::test]
    async fn expiring_batches_excludes_zero_quantity_and_logs_audit() {
        let fx = TestFixture::new().await;
        let svc = InventoryService::new(fx.db.clone());
        let bid = fx.business_id.to_string();
        let ctx = fx.storekeeper_ctx();

        let item = svc.create_item(&bid, item_req("Milk", "product", 20.0, None)).await.unwrap();
        let b1 = svc.create_batch_manual(&ctx, &item.id, CreateBatchReq {
            quantity: 10.0,
            expiry_date: Some("2020-01-01".into()),
            notes: Some("early".into()),
        }).await.unwrap();
        let b2 = svc.create_batch_manual(&ctx, &item.id, CreateBatchReq {
            quantity: 10.0,
            expiry_date: Some("2020-01-05".into()),
            notes: Some("later".into()),
        }).await.unwrap();

        assert_eq!(fx.audit_count("inventory.batch_create").await, 2);

        // Consume all 10 units of b1 via FEFO
        svc.consume_batches_fefo(&bid, &item.id, 10.0).await;

        let expiring = svc.expiring_batches(&bid, 14).await.unwrap();
        assert_eq!(expiring.len(), 1);
        assert_eq!(expiring[0].id, b2.id);

        // Update b2 notes and verify audit log
        svc.update_batch(&ctx, &b2.id, UpdateBatchReq {
            expiry_date: None,
            quantity: None,
            notes: Some("updated note".into()),
        }).await.unwrap();
        assert_eq!(fx.audit_count("inventory.batch_update").await, 1);
        let _ = b1;
    }

    #[tokio::test]
    async fn complete_stock_take_draws_down_batches_fefo_on_negative_variance() {
        let fx = TestFixture::new().await;
        let svc = InventoryService::new(fx.db.clone());
        let bid = fx.business_id.to_string();
        let ctx = fx.admin_ctx();

        let item = svc.create_item(&bid, item_req("Tusker", "product", 15.0, None)).await.unwrap();
        let b_early = svc.create_batch_manual(&ctx, &item.id, CreateBatchReq {
            quantity: 6.0,
            expiry_date: Some("2026-11-01".into()),
            notes: None,
        }).await.unwrap();
        let b_late = svc.create_batch_manual(&ctx, &item.id, CreateBatchReq {
            quantity: 9.0,
            expiry_date: Some("2026-12-01".into()),
            notes: None,
        }).await.unwrap();

        let st = svc.start_stock_take(&bid, &fx.user_id.to_string(), "Admin", None).await.unwrap();
        let line = st.lines.iter().find(|l| l.item_id == item.id).unwrap();
        // Expected 15, counted 7 -> variance -8 (consumes all 6 from b_early + 2 from b_late)
        svc.update_count_line(&line.id, 7.0).await.unwrap();
        svc.complete_stock_take(&st.take.id, &bid).await.unwrap();

        let batches = svc.list_batches(&bid, &item.id).await.unwrap();
        let early_after = batches.iter().find(|b| b.id == b_early.id).unwrap();
        let late_after = batches.iter().find(|b| b.id == b_late.id).unwrap();
        assert!((early_after.quantity - 0.0).abs() < 0.001);
        assert!((late_after.quantity - 7.0).abs() < 0.001);
    }

    #[tokio::test]
    async fn receive_line_creates_batch_logs_audit_and_rejects_duplicate_receipt() {
        let fx = TestFixture::new().await;
        let svc = InventoryService::new(fx.db.clone());
        let bid = fx.business_id.to_string();
        let ctx = fx.storekeeper_ctx();

        let item = svc.create_item(&bid, item_req("Flour", "assembly", 0.0, None)).await.unwrap();
        let po = svc.create_requisition(&bid, &fx.user_id.to_string(), "Storekeeper", CreateRequisitionReq {
            supplier_id: None,
            notes: None,
            lines: vec![CreateRequisitionLine {
                item_id: Some(item.id.clone()),
                item_name: item.name.clone(),
                item_sku: Some(item.sku.clone()),
                unit_of_measure: Some("kg".into()),
                requested_qty: 25.0,
                unit_cost: Some(80.0),
                notes: None,
            }],
        }).await.unwrap();

        let line_id = &po.lines[0].id;
        let received = svc.receive_line(&ctx, line_id, 25.0, Some("2027-03-01")).await.unwrap();
        assert_eq!(received.received_qty, 25.0);
        assert!(received.received_at.is_some());
        assert_eq!(fx.audit_count("requisition.receive_line").await, 1);

        let updated_item = svc.get_item(&item.id).await.unwrap();
        assert!((updated_item.quantity_on_hand - 25.0).abs() < 0.001);
        let batches = svc.list_batches(&bid, &item.id).await.unwrap();
        assert_eq!(batches.len(), 1);
        assert!((batches[0].quantity - 25.0).abs() < 0.001);

        // Second receive on the same line must be rejected and must not change stock or batches
        let dup_err = svc.receive_line(&ctx, line_id, 25.0, Some("2027-03-01")).await.unwrap_err();
        assert_eq!(dup_err.code, "CONFLICT");
        let after_dup = svc.get_item(&item.id).await.unwrap();
        assert!((after_dup.quantity_on_hand - 25.0).abs() < 0.001);
        assert_eq!(svc.list_batches(&bid, &item.id).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn staged_production_transaction_rollback_roles_and_set_recipe_guard() {
        let fx = TestFixture::new().await;
        let svc = InventoryService::new(fx.db.clone());
        let bid = fx.business_id.to_string();
        let admin = fx.admin_ctx();
        let storekeeper = fx.storekeeper_ctx();
        let waitstaff = fx.waitstaff_ctx();

        let beef = svc.create_item(&bid, item_req("Minced Beef", "assembly", 10.0, None)).await.unwrap();
        let pastry = svc.create_item(&bid, item_req("Pastry Sheet", "assembly", 5.0, None)).await.unwrap();
        let samosa = svc.create_item(&bid, item_req("Beef Samosa", "product", 0.0, Some("staged"))).await.unwrap();

        svc.set_recipe(&admin, &samosa.id, SetRecipeReq {
            is_assembled: true,
            components: vec![
                RecipeComponentInput { ingredient_id: beef.id.clone(), quantity: 1.0 },
                RecipeComponentInput { ingredient_id: pastry.id.clone(), quantity: 1.0 },
            ],
        }).await.unwrap();

        // Waitstaff is forbidden from starting processing
        let role_err = svc.process_batch(&waitstaff, &samosa.id, ProcessBatchReq { quantity: 2.0 }).await.unwrap_err();
        assert_eq!(role_err.code, "FORBIDDEN");

        // Requesting 8 units when Beef has 10 and Pastry has 5 must fail and roll back Beef deduction
        let stock_err = svc.process_batch(&storekeeper, &samosa.id, ProcessBatchReq { quantity: 8.0 }).await.unwrap_err();
        assert_eq!(stock_err.code, "BAD_REQUEST");
        let beef_after_fail = svc.get_item(&beef.id).await.unwrap();
        assert!((beef_after_fail.quantity_on_hand - 10.0).abs() < 0.001);

        // Process 4 units with storekeeper role
        let after_start = svc.process_batch(&storekeeper, &samosa.id, ProcessBatchReq { quantity: 4.0 }).await.unwrap();
        assert!((after_start.wip_quantity - 4.0).abs() < 0.001);
        assert_eq!(fx.audit_count("kitchen.process_start").await, 1);

        // Cannot switch from staged to one-step while wip_quantity > 0
        let guard_err = svc.set_recipe(&admin, &samosa.id, SetRecipeReq {
            is_assembled: false,
            components: vec![],
        }).await.unwrap_err();
        assert_eq!(guard_err.code, "BAD_REQUEST");
        assert!(guard_err.message.contains("processing"));

        // Waitstaff is forbidden from completing processing
        let comp_role_err = svc.complete_processing(&waitstaff, &samosa.id, CompleteProcessingReq { quantity: 2.0 }).await.unwrap_err();
        assert_eq!(comp_role_err.code, "FORBIDDEN");

        // Complete all 4 units with storekeeper role
        let after_done = svc.complete_processing(&storekeeper, &samosa.id, CompleteProcessingReq { quantity: 4.0 }).await.unwrap();
        assert!((after_done.wip_quantity - 0.0).abs() < 0.001);
        assert!((after_done.quantity_on_hand - 4.0).abs() < 0.001);
        assert_eq!(fx.audit_count("kitchen.process_complete").await, 1);

        // Now that wip_quantity == 0, switching back to one-step succeeds
        let switched = svc.set_recipe(&admin, &samosa.id, SetRecipeReq {
            is_assembled: false,
            components: vec![],
        }).await.unwrap();
        assert!(!switched.is_assembled);
    }

    #[tokio::test]
    async fn ingredient_cog_per_unit_and_disallows_sale_price() {
        let fx = TestFixture::new().await;
        let svc = InventoryService::new(fx.db.clone());
        let bid = fx.business_id.to_string();
        let admin = fx.admin_ctx();

        let mut req = item_req("Cooking Oil", "assembly", 10.0, None);
        req.purchase_cost = Some(1200.0);
        req.units_per_cost = Some(5.0);
        req.sale_price = Some(999.0); // must be ignored/stripped for ingredients
        req.unit_of_measure = Some("L".into());

        let ing = svc.create_item(&bid, req).await.unwrap();
        assert_eq!(ing.item_type, "assembly");
        assert_eq!(ing.sale_price, None);
        assert!((ing.purchase_cost.unwrap() - 1200.0).abs() < 0.001);
        assert!((ing.units_per_cost - 5.0).abs() < 0.001);
        assert!((ing.cost_price.unwrap() - 240.0).abs() < 0.001);

        // Quick-price update with sale_price on an ingredient must fail
        let price_err = svc.update_price(&admin, &ing.id, UpdatePriceReq {
            sale_price: Some(500.0),
            cost_price: None,
        }).await.unwrap_err();
        assert_eq!(price_err.code, "BAD_REQUEST");

        // Updating purchase_cost / units_per_cost recalculates CoG/Unit
        let updated = svc.update_item(&ing.id, &bid, UpdateItemReq {
            sku: None, name: None, category_id: None, description: None,
            cost_price: None, purchase_cost: Some(1500.0), units_per_cost: Some(6.0),
            unit_of_measure: None, sale_price: Some(700.0), reorder_level: None,
            track_inventory: None, is_active: None, image_url: None, tags: None,
            production_type: None,
        }).await.unwrap();
        assert_eq!(updated.sale_price, None);
        assert!((updated.cost_price.unwrap() - 250.0).abs() < 0.001);
    }

    #[tokio::test]
    async fn categories_deactivate_delete_clear_department_and_protect_accommodation() {
        let fx = TestFixture::new().await;
        let svc = InventoryService::new(fx.db.clone());
        let bid = fx.business_id.to_string();

        // Creating an Accommodation category via Inventory must be rejected
        let acc_err = svc.create_category(&bid, CreateCategoryReq {
            name: "Accommodation".into(), color: None, icon: None, sort_order: None,
            department: Some("Accommodation".into()),
        }).await.unwrap_err();
        assert_eq!(acc_err.code, "BAD_REQUEST");

        // Create a custom category with department, then clear department, deactivate, reactivate, and delete
        let cat = svc.create_category(&bid, CreateCategoryReq {
            name: "Cocktails".into(), color: Some("#ec4899".into()), icon: None, sort_order: Some(1),
            department: Some("Bar".into()),
        }).await.unwrap();
        assert_eq!(cat.department.as_deref(), Some("Bar"));
        assert_eq!(cat.is_active, 1);

        let cleared = svc.update_category(&cat.id, &bid, UpdateCategoryReq {
            name: None, color: None, department: None, clear_department: Some(true),
            sort_order: None, is_active: Some(false),
        }).await.unwrap();
        assert_eq!(cleared.department, None);
        assert_eq!(cleared.is_active, 0);

        // Active-only list excludes deactivated category; include_inactive returns it
        assert!(svc.list_categories(&bid).await.unwrap().iter().all(|c| c.id != cat.id));
        assert!(svc.list_categories_with_opts(&bid, true).await.unwrap().iter().any(|c| c.id == cat.id));

        // Attach a product to the category and delete the category -> product stays active with category_id = NULL
        let mut p_req = item_req("Mojito", "product", 10.0, None);
        p_req.category_id = Some(cat.id.clone());
        let mojito = svc.create_item(&bid, p_req).await.unwrap();

        let (deleted_name, unassigned) = svc.delete_category(&cat.id, &bid, &fx.user_id.to_string()).await.unwrap();
        assert_eq!(deleted_name, "Cocktails");
        assert_eq!(unassigned, 1);
        assert_eq!(fx.audit_count("inventory.category_delete").await, 1);
        assert_eq!(svc.get_item(&mojito.id).await.unwrap().category_id, None);
    }

    #[tokio::test]
    async fn scoped_stock_takes_counter_vs_kitchen_and_unmanaged_kitchen_items() {
        let fx = TestFixture::new().await;
        let svc = InventoryService::new(fx.db.clone());
        let bid = fx.business_id.to_string();
        let admin = fx.admin_ctx();

        let bar_cat = svc.create_category(&bid, CreateCategoryReq {
            name: "Beers".into(), color: None, icon: None, sort_order: None, department: Some("Bar".into()),
        }).await.unwrap();
        let kitchen_cat = svc.create_category(&bid, CreateCategoryReq {
            name: "Grill".into(), color: None, icon: None, sort_order: None, department: Some("Kitchen".into()),
        }).await.unwrap();

        // System Accommodation category + room item (must never appear in stock takes or inventory UI list)
        let acc_cat_id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO product_categories (id,business_id,name,color,sort_order,is_active,department,is_system) VALUES (?,?,'Accommodation','#6366f1',99,1,'Accommodation',1)")
            .bind(&acc_cat_id).bind(&bid).execute(&fx.db).await.unwrap();
        let room_id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO inventory_items (id,business_id,category_id,sku,name,item_type,quantity_on_hand,reorder_level,unit_of_measure,cost_price,sale_price,track_inventory,is_active,is_assembled,production_type) VALUES (?,?,?,'ROOM-101','Ocean Suite','product',0,0,'night',0,15000,0,1,0,'one_step')")
            .bind(&room_id).bind(&bid).bind(&acc_cat_id).execute(&fx.db).await.unwrap();

        // Counter product
        let mut beer_req = item_req("Pilsner", "product", 20.0, None);
        beer_req.category_id = Some(bar_cat.id.clone());
        let beer = svc.create_item(&bid, beer_req).await.unwrap();

        // Kitchen ingredient + 2 Kitchen products (one linked to recipe, one unlinked/unmanaged)
        let beef = svc.create_item(&bid, item_req("Beef Cuts", "assembly", 10.0, None)).await.unwrap();

        let mut nyama_req = item_req("Nyama Choma", "product", 0.0, None);
        nyama_req.category_id = Some(kitchen_cat.id.clone());
        let nyama = svc.create_item(&bid, nyama_req).await.unwrap();

        let mut stew_req = item_req("Unlinked Stew", "product", 0.0, None);
        stew_req.category_id = Some(kitchen_cat.id.clone());
        let stew = svc.create_item(&bid, stew_req).await.unwrap();

        // Link recipe to Nyama Choma (2 kg Beef per portion -> 10 / 2 = 5 portions)
        svc.set_recipe(&admin, &nyama.id, SetRecipeReq {
            is_assembled: true,
            components: vec![RecipeComponentInput { ingredient_id: beef.id.clone(), quantity: 2.0 }],
        }).await.unwrap();

        let nyama_after_recipe = svc.get_item(&nyama.id).await.unwrap();
        let stew_check = svc.get_item(&stew.id).await.unwrap();
        assert_eq!(nyama_after_recipe.is_unmanaged, 0);
        assert_eq!(nyama_after_recipe.recipe_count, 1);
        assert!((nyama_after_recipe.quantity_on_hand - 5.0).abs() < 0.001);
        assert_eq!(stew_check.is_unmanaged, 1);
        assert_eq!(stew_check.recipe_count, 0);

        // Inventory UI list with exclude_accommodation=true omits Ocean Suite
        let visible_products = svc.list_items_filtered_ext(&bid, None, Some("product"), true).await.unwrap();
        assert!(visible_products.iter().all(|i| i.id != room_id));

        // Counter stock take includes ONLY direct counter products (Pilsner), NOT kitchen products, ingredients, or rooms
        let counter_st = svc.start_stock_take_scoped(&bid, &fx.user_id.to_string(), "Admin", "counter", None).await.unwrap();
        assert_eq!(counter_st.take.scope, "counter");
        assert_eq!(counter_st.lines.len(), 1);
        assert_eq!(counter_st.lines[0].item_id, beer.id);

        // Kitchen stock take includes ONLY ingredients (Beef Cuts) and cascades to Nyama Choma on completion
        let kitchen_st = svc.start_stock_take_scoped(&bid, &fx.user_id.to_string(), "Admin", "kitchen", None).await.unwrap();
        assert_eq!(kitchen_st.take.scope, "kitchen");
        assert_eq!(kitchen_st.lines.len(), 1);
        assert_eq!(kitchen_st.lines[0].item_id, beef.id);

        svc.update_count_line(&kitchen_st.lines[0].id, 24.0).await.unwrap();
        let completed = svc.complete_stock_take(&kitchen_st.take.id, &bid).await.unwrap();
        assert_eq!(completed.take.status, "completed");

        let beef_after = svc.get_item(&beef.id).await.unwrap();
        let nyama_after = svc.get_item(&nyama.id).await.unwrap();
        assert!((beef_after.quantity_on_hand - 24.0).abs() < 0.001);
        assert!((nyama_after.quantity_on_hand - 12.0).abs() < 0.001); // floor(24 / 2) = 12
    }
}
