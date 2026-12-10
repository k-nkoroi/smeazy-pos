use chrono::{DateTime, Local, NaiveTime, TimeZone};
use sqlx::{Sqlite, SqlitePool, Transaction};
use uuid::Uuid;
use smeazy_common::{round_money, ApiError};
use smeazy_domain::TenantContext;
use super::models::*;

pub struct AccommodationService {
    pub db: SqlitePool,
}

impl AccommodationService {
    pub fn new(db: SqlitePool) -> Self {
        Self { db }
    }

    /// Parse SQLite `datetime('now')` (stored in UTC as `YYYY-MM-DD HH:MM:SS`) into local DateTime.
    fn parse_sqlite_utc_to_local(raw: &str) -> Option<DateTime<Local>> {
        let naive = chrono::NaiveDateTime::parse_from_str(raw.trim(), "%Y-%m-%d %H:%M:%S").ok()?;
        Some(naive.and_utc().with_timezone(&Local))
    }

    /// The next 11:00 local time strictly after `from`. If `from` is already before
    /// today's 11am, that's the threshold; otherwise it's tomorrow's 11am.
    fn next_11am_after(from: DateTime<Local>) -> DateTime<Local> {
        let today_11 = Local
            .from_local_datetime(&from.date_naive().and_time(NaiveTime::from_hms_opt(11, 0, 0).unwrap()))
            .single()
            .unwrap_or(from);
        if today_11 > from { today_11 } else { today_11 + chrono::Duration::days(1) }
    }

    /// Ensure the system-managed `Accommodation` category exists for this business.
    /// Accommodation category is strictly system-populated/modified via the Accommodation tab.
    pub async fn ensure_accommodation_category_tx(
        tx: &mut Transaction<'_, Sqlite>,
        business_id: &str,
    ) -> Result<String, ApiError> {
        let existing: Option<String> = sqlx::query_scalar(
            "SELECT id FROM product_categories
             WHERE business_id=? AND (department='Accommodation' OR LOWER(name)='accommodation')
             ORDER BY is_system DESC, is_active DESC, created_at ASC LIMIT 1",
        )
        .bind(business_id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(ApiError::from)?;

        if let Some(cat_id) = existing {
            sqlx::query(
                "UPDATE product_categories
                 SET department='Accommodation', is_system=1, is_active=1
                 WHERE id=? AND business_id=?",
            )
            .bind(&cat_id)
            .bind(business_id)
            .execute(&mut **tx)
            .await
            .map_err(ApiError::from)?;
            return Ok(cat_id);
        }

        let cat_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO product_categories (id,business_id,name,color,icon,sort_order,is_active,department,is_system)
             VALUES (?,?,'Accommodation','#0ea5e9','bed',900,1,'Accommodation',1)",
        )
        .bind(&cat_id)
        .bind(business_id)
        .execute(&mut **tx)
        .await
        .map_err(ApiError::from)?;
        Ok(cat_id)
    }

    fn row_to_public(r: RoomRow) -> RoomPublic {
        let next_readying_at = if r.status == STATUS_OCCUPIED {
            r.occupied_at
                .as_deref()
                .and_then(Self::parse_sqlite_utc_to_local)
                .map(|dt| Self::next_11am_after(dt).to_rfc3339())
        } else {
            None
        };
        RoomPublic {
            item_id: r.item_id,
            room_name: r.item_name,
            sku: r.item_sku,
            nightly_rate: round_money(r.nightly_rate.unwrap_or(0.0)),
            description: r.description,
            status: r.status,
            current_order_id: r.current_order_id,
            guest_label: r.guest_label,
            occupied_at: r.occupied_at,
            readying_at: r.readying_at,
            notes: r.notes,
            next_readying_at,
        }
    }

    async fn fetch_room_by_item_id(&self, business_id: &str, item_id: &str) -> Result<RoomPublic, ApiError> {
        let row = sqlx::query_as::<_, RoomRow>(
            "SELECT r.id, r.business_id, r.item_id, r.status, r.current_order_id, r.occupied_at,
                    r.readying_at, r.notes, r.updated_at,
                    i.name as item_name, i.sku as item_sku, i.sale_price as nightly_rate, i.description,
                    COALESCE(o.customer_name, o.table_name) as guest_label
             FROM accommodation_rooms r
             JOIN inventory_items i ON i.id = r.item_id
             JOIN product_categories c ON c.id = i.category_id
             LEFT JOIN pos_orders o ON o.id = r.current_order_id
             WHERE r.business_id=? AND r.item_id=? AND i.is_active=1 AND c.department='Accommodation'",
        )
        .bind(business_id)
        .bind(item_id)
        .fetch_optional(&self.db)
        .await
        .map_err(ApiError::from)?
        .ok_or_else(|| ApiError::not_found("Room not found"))?;
        Ok(Self::row_to_public(row))
    }

    /// List every active Accommodation room. Ensures any legacy Accommodation items
    /// have an `accommodation_rooms` row and `track_inventory = 0`.
    pub async fn list_rooms(&self, business_id: &str) -> Result<Vec<RoomPublic>, ApiError> {
        let item_ids = sqlx::query_scalar::<_, String>(
            "SELECT i.id FROM inventory_items i JOIN product_categories c ON c.id = i.category_id
             WHERE i.business_id=? AND i.is_active=1 AND c.department='Accommodation'",
        )
        .bind(business_id)
        .fetch_all(&self.db)
        .await
        .map_err(ApiError::from)?;

        for item_id in &item_ids {
            sqlx::query("INSERT OR IGNORE INTO accommodation_rooms (id,business_id,item_id,status) VALUES (?,?,?,'ready')")
                .bind(Uuid::new_v4().to_string())
                .bind(business_id)
                .bind(item_id)
                .execute(&self.db)
                .await
                .map_err(ApiError::from)?;
        }

        let rows = sqlx::query_as::<_, RoomRow>(
            "SELECT r.id, r.business_id, r.item_id, r.status, r.current_order_id, r.occupied_at,
                    r.readying_at, r.notes, r.updated_at,
                    i.name as item_name, i.sku as item_sku, i.sale_price as nightly_rate, i.description,
                    COALESCE(o.customer_name, o.table_name) as guest_label
             FROM accommodation_rooms r
             JOIN inventory_items i ON i.id = r.item_id
             JOIN product_categories c ON c.id = i.category_id
             LEFT JOIN pos_orders o ON o.id = r.current_order_id
             WHERE r.business_id=? AND i.is_active=1 AND c.department='Accommodation'
             ORDER BY i.name",
        )
        .bind(business_id)
        .fetch_all(&self.db)
        .await
        .map_err(ApiError::from)?;

        Ok(rows.into_iter().map(Self::row_to_public).collect())
    }

    /// Create a new Room via the Accommodation tab. Automatically ensures the system-managed
    /// `Accommodation` category exists, creates a non-stocked POS item (`track_inventory = 0`),
    /// and initializes the room as `ready`.
    pub async fn create_room(&self, ctx: &TenantContext, req: CreateRoomReq) -> Result<RoomPublic, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let name = req.name.trim().to_string();
        if name.is_empty() {
            return Err(ApiError::bad_request("Room name is required"));
        }
        if !req.nightly_rate.is_finite() || req.nightly_rate < 0.0 {
            return Err(ApiError::bad_request("Nightly rate must be 0 or greater"));
        }
        let rate = round_money(req.nightly_rate);
        let item_id = Uuid::new_v4().to_string();
        let sku = req
            .sku
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_uppercase())
            .unwrap_or_else(|| {
                let slug: String = name
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric())
                    .take(6)
                    .collect::<String>()
                    .to_uppercase();
                let short = &item_id[..4].to_uppercase();
                if slug.is_empty() { format!("RM-{short}") } else { format!("RM-{slug}-{short}") }
            });

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        let dup_sku: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM inventory_items WHERE business_id=? AND LOWER(sku)=LOWER(?) AND is_active=1)",
        )
        .bind(&bid)
        .bind(&sku)
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::from)?;
        if dup_sku {
            return Err(ApiError::conflict(format!("A room or item with code '{}' already exists", sku)));
        }

        let cat_id = Self::ensure_accommodation_category_tx(&mut tx, &bid).await?;
        let desc = req.description.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let notes = req.notes.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);

        sqlx::query(
            "INSERT INTO inventory_items
             (id,business_id,category_id,sku,name,description,item_type,quantity_on_hand,reorder_level,unit_of_measure,cost_price,sale_price,track_inventory,is_active,is_assembled,production_type)
             VALUES (?,?,?,?,?,?,'product',0,0,'night',0,?,0,1,0,'one_step')",
        )
        .bind(&item_id)
        .bind(&bid)
        .bind(&cat_id)
        .bind(&sku)
        .bind(&name)
        .bind(&desc)
        .bind(rate)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        sqlx::query(
            "INSERT INTO accommodation_rooms (id,business_id,item_id,status,notes) VALUES (?,?,?,'ready',?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&bid)
        .bind(&item_id)
        .bind(&notes)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        smeazy_common::audit::audit_tx(
            &mut tx,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "accommodation.room_create",
                "room",
                format!("Created room '{}' ({}) at KES {:.2}/night", name, sku, rate),
            )
            .actor(ctx.user_id.to_string())
            .entity(&item_id, &name)
            .meta(&serde_json::json!({ "sku": sku, "nightly_rate": rate, "description": desc })),
        )
        .await
        .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        self.fetch_room_by_item_id(&bid, &item_id).await
    }

    /// Edit a Room via the Accommodation tab (name, SKU, nightly rate, description, notes).
    pub async fn update_room(&self, ctx: &TenantContext, item_id: &str, req: UpdateRoomReq) -> Result<RoomPublic, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let existing = self.fetch_room_by_item_id(&bid, item_id).await?;

        let new_name = match req.name {
            Some(raw) => {
                let t = raw.trim().to_string();
                if t.is_empty() { return Err(ApiError::bad_request("Room name cannot be empty")); }
                Some(t)
            }
            None => None,
        };
        let new_sku = match req.sku {
            Some(raw) => {
                let t = raw.trim().to_uppercase();
                if t.is_empty() { return Err(ApiError::bad_request("Room code / SKU cannot be empty")); }
                Some(t)
            }
            None => None,
        };
        let new_rate = match req.nightly_rate {
            Some(r) => {
                if !r.is_finite() || r < 0.0 {
                    return Err(ApiError::bad_request("Nightly rate must be 0 or greater"));
                }
                Some(round_money(r))
            }
            None => None,
        };

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        if let Some(ref sku) = new_sku {
            let dup: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM inventory_items WHERE business_id=? AND LOWER(sku)=LOWER(?) AND id<>? AND is_active=1)",
            )
            .bind(&bid)
            .bind(sku)
            .bind(item_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(ApiError::from)?;
            if dup {
                return Err(ApiError::conflict(format!("Another item already uses SKU '{}'", sku)));
            }
        }

        sqlx::query(
            "UPDATE inventory_items
             SET name=COALESCE(?,name),
                 sku=COALESCE(?,sku),
                 sale_price=COALESCE(?,sale_price),
                 description=COALESCE(?,description),
                 track_inventory=0,
                 quantity_on_hand=0,
                 updated_at=datetime('now')
             WHERE id=? AND business_id=?",
        )
        .bind(&new_name)
        .bind(&new_sku)
        .bind(new_rate)
        .bind(&req.description)
        .bind(item_id)
        .bind(&bid)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        if req.notes.is_some() {
            let clean_notes = req.notes.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
            sqlx::query("UPDATE accommodation_rooms SET notes=?, updated_at=datetime('now') WHERE item_id=? AND business_id=?")
                .bind(&clean_notes)
                .bind(item_id)
                .bind(&bid)
                .execute(&mut *tx)
                .await
                .map_err(ApiError::from)?;
        }

        let label = new_name.as_deref().unwrap_or(&existing.room_name);
        smeazy_common::audit::audit_tx(
            &mut tx,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "accommodation.room_update",
                "room",
                format!(
                    "Updated room '{}' (rate KES {:.2}/night)",
                    label,
                    new_rate.unwrap_or(existing.nightly_rate)
                ),
            )
            .actor(ctx.user_id.to_string())
            .entity(item_id, label)
            .meta(&serde_json::json!({
                "old_name": existing.room_name,
                "new_name": label,
                "old_rate": existing.nightly_rate,
                "new_rate": new_rate.unwrap_or(existing.nightly_rate),
            })),
        )
        .await
        .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        self.fetch_room_by_item_id(&bid, item_id).await
    }

    /// Deactivate / remove a Room via the Accommodation tab. Refuses if room is currently occupied.
    pub async fn delete_room(&self, ctx: &TenantContext, item_id: &str) -> Result<(), ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let existing = self.fetch_room_by_item_id(&bid, item_id).await?;
        if existing.status == STATUS_OCCUPIED {
            return Err(ApiError::bad_request("Cannot remove an occupied room — check out or mark ready first"));
        }

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        sqlx::query("UPDATE inventory_items SET is_active=0, updated_at=datetime('now') WHERE id=? AND business_id=?")
            .bind(item_id)
            .bind(&bid)
            .execute(&mut *tx)
            .await
            .map_err(ApiError::from)?;

        smeazy_common::audit::audit_tx(
            &mut tx,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "accommodation.room_delete",
                "room",
                format!("Removed room '{}'", existing.room_name),
            )
            .actor(ctx.user_id.to_string())
            .entity(item_id, &existing.room_name),
        )
        .await
        .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        Ok(())
    }

    /// Mark room Ready — housekeeping completed and key is at reception.
    pub async fn set_ready(&self, ctx: &TenantContext, item_id: &str, notes: Option<&str>) -> Result<RoomPublic, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let clean_notes = notes.map(str::trim).filter(|s| !s.is_empty());
        sqlx::query("INSERT OR IGNORE INTO accommodation_rooms (id,business_id,item_id,status) VALUES (?,?,?,'ready')")
            .bind(Uuid::new_v4().to_string()).bind(&bid).bind(item_id)
            .execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query(
            "UPDATE accommodation_rooms
             SET status='ready', current_order_id=NULL, occupied_at=NULL, readying_at=NULL,
                 notes=COALESCE(?, notes), updated_at=datetime('now')
             WHERE item_id=? AND business_id=?",
        )
        .bind(clean_notes)
        .bind(item_id)
        .bind(&bid)
        .execute(&self.db)
        .await
        .map_err(ApiError::from)?;

        let name: String = sqlx::query_scalar("SELECT name FROM inventory_items WHERE id=?")
            .bind(item_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "accommodation.set_ready",
                "room",
                format!("{} marked Ready (cleaned & key at reception){}", name, clean_notes.map(|n| format!(" — {n}")).unwrap_or_default()),
            )
            .actor(ctx.user_id.to_string())
            .entity(item_id, name.clone()),
        ).await;

        self.fetch_room_by_item_id(&bid, item_id).await
    }

    /// Key Returned -> Readying. Called when a guest returns their key early (before 11:00 AM sweep)
    /// so housekeeping knows the room needs turnover before returning to Ready.
    pub async fn set_readying(&self, ctx: &TenantContext, item_id: &str, notes: Option<&str>) -> Result<RoomPublic, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let clean_notes = notes.map(str::trim).filter(|s| !s.is_empty());
        sqlx::query("INSERT OR IGNORE INTO accommodation_rooms (id,business_id,item_id,status) VALUES (?,?,?,'ready')")
            .bind(Uuid::new_v4().to_string()).bind(&bid).bind(item_id)
            .execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query(
            "UPDATE accommodation_rooms
             SET status='readying', current_order_id=NULL, readying_at=datetime('now'),
                 notes=COALESCE(?, notes), updated_at=datetime('now')
             WHERE item_id=? AND business_id=?",
        )
        .bind(clean_notes)
        .bind(item_id)
        .bind(&bid)
        .execute(&self.db)
        .await
        .map_err(ApiError::from)?;

        let name: String = sqlx::query_scalar("SELECT name FROM inventory_items WHERE id=?")
            .bind(item_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "accommodation.key_returned",
                "room",
                format!("{} moved to Readying (key returned){}", name, clean_notes.map(|n| format!(" — {n}")).unwrap_or_default()),
            )
            .actor(ctx.user_id.to_string())
            .entity(item_id, name.clone()),
        ).await;

        self.fetch_room_by_item_id(&bid, item_id).await
    }

    /// Manual check-in from the Accommodation board.
    pub async fn set_occupied(&self, ctx: &TenantContext, item_id: &str, notes: Option<&str>) -> Result<RoomPublic, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let clean_notes = notes.map(str::trim).filter(|s| !s.is_empty());
        sqlx::query("INSERT OR IGNORE INTO accommodation_rooms (id,business_id,item_id,status) VALUES (?,?,?,'ready')")
            .bind(Uuid::new_v4().to_string()).bind(&bid).bind(item_id)
            .execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query(
            "UPDATE accommodation_rooms
             SET status='occupied', occupied_at=datetime('now'), readying_at=NULL,
                 notes=COALESCE(?, notes), updated_at=datetime('now')
             WHERE item_id=? AND business_id=?",
        )
        .bind(clean_notes)
        .bind(item_id)
        .bind(&bid)
        .execute(&self.db)
        .await
        .map_err(ApiError::from)?;

        let name: String = sqlx::query_scalar("SELECT name FROM inventory_items WHERE id=?")
            .bind(item_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "accommodation.check_in",
                "room",
                format!("{} checked in (manual){}", name, clean_notes.map(|n| format!(" — {n}")).unwrap_or_default()),
            )
            .actor(ctx.user_id.to_string())
            .entity(item_id, name.clone()),
        ).await;

        self.fetch_room_by_item_id(&bid, item_id).await
    }

    /// Autonomous check-in trigger — called whenever an item is added to a POS
    /// order. No-op if the item isn't an Accommodation-department item.
    pub async fn mark_occupied_if_room(&self, business_id: &str, item_id: &str, order_id: &str) -> Result<(), ApiError> {
        let is_room: Option<String> = sqlx::query_scalar(
            "SELECT i.id FROM inventory_items i JOIN product_categories c ON c.id=i.category_id
             WHERE i.id=? AND i.business_id=? AND i.is_active=1 AND c.department='Accommodation'",
        )
        .bind(item_id).bind(business_id).fetch_optional(&self.db).await.map_err(ApiError::from)?;
        if is_room.is_none() { return Ok(()); }

        sqlx::query("INSERT OR IGNORE INTO accommodation_rooms (id,business_id,item_id,status) VALUES (?,?,?,'ready')")
            .bind(Uuid::new_v4().to_string()).bind(business_id).bind(item_id)
            .execute(&self.db).await.map_err(ApiError::from)?;
        sqlx::query(
            "UPDATE accommodation_rooms
             SET status='occupied', current_order_id=?, occupied_at=datetime('now'), readying_at=NULL, updated_at=datetime('now')
             WHERE item_id=? AND business_id=?",
        )
        .bind(order_id).bind(item_id).bind(business_id)
        .execute(&self.db).await.map_err(ApiError::from)?;

        let name: String = sqlx::query_scalar("SELECT name FROM inventory_items WHERE id=?")
            .bind(item_id).fetch_one(&self.db).await.map_err(ApiError::from)?;
        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(business_id, "accommodation.check_in", "room", format!("{} checked in (added to order)", name))
                .entity(item_id, name)
                .meta(&serde_json::json!({ "order_id": order_id })),
        ).await;
        Ok(())
    }

    /// Autonomous revert trigger — called when an order is voided before payment.
    /// Any rooms tied to that order (which was never sold) go back to Ready.
    pub async fn revert_rooms_for_voided_order(&self, business_id: &str, order_id: &str) -> Result<(), ApiError> {
        let room_items = sqlx::query_as::<_, (String, String)>(
            "SELECT r.item_id, i.name FROM accommodation_rooms r JOIN inventory_items i ON i.id=r.item_id
             WHERE r.business_id=? AND r.current_order_id=?",
        )
        .bind(business_id).bind(order_id).fetch_all(&self.db).await.map_err(ApiError::from)?;
        if room_items.is_empty() { return Ok(()); }

        sqlx::query(
            "UPDATE accommodation_rooms
             SET status='ready', current_order_id=NULL, occupied_at=NULL, readying_at=NULL, updated_at=datetime('now')
             WHERE business_id=? AND current_order_id=?",
        )
        .bind(business_id).bind(order_id).execute(&self.db).await.map_err(ApiError::from)?;

        for (item_id, name) in room_items {
            smeazy_common::audit::audit(
                &self.db,
                smeazy_common::audit::AuditEntry::new(business_id, "accommodation.revert_ready", "room", format!("{} reverted to Ready — order cleared before payment", name))
                    .entity(&item_id, name)
                    .meta(&serde_json::json!({ "order_id": order_id })),
            ).await;
        }
        Ok(())
    }

    /// Background scheduler tick — flips any Occupied room past its "next 11am
    /// after check-in" threshold into Readying.
    pub async fn run_readying_sweep(&self) -> Result<usize, ApiError> {
        let occupied = sqlx::query_as::<_, (String, String, String, String)>(
            "SELECT r.item_id, r.business_id, r.occupied_at, i.name
             FROM accommodation_rooms r JOIN inventory_items i ON i.id=r.item_id
             WHERE r.status='occupied' AND r.occupied_at IS NOT NULL AND i.is_active=1",
        )
        .fetch_all(&self.db).await.map_err(ApiError::from)?;

        let now = Local::now();
        let mut flipped = 0usize;
        for (item_id, business_id, occupied_at, name) in occupied {
            let Some(occupied_dt) = Self::parse_sqlite_utc_to_local(&occupied_at) else { continue };
            let threshold = Self::next_11am_after(occupied_dt);
            if now >= threshold {
                sqlx::query(
                    "UPDATE accommodation_rooms
                     SET status='readying', readying_at=datetime('now'), updated_at=datetime('now')
                     WHERE item_id=? AND business_id=?",
                )
                .bind(&item_id).bind(&business_id).execute(&self.db).await.map_err(ApiError::from)?;
                smeazy_common::audit::audit(
                    &self.db,
                    smeazy_common::audit::AuditEntry::new(&business_id, "accommodation.auto_readying", "room", format!("{} moved to Readying (past 11:00 AM checkout)", name))
                        .entity(&item_id, name),
                ).await;
                flipped += 1;
            }
        }
        Ok(flipped)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use smeazy_common::test_support::TestFixture;

    #[tokio::test]
    async fn room_crud_auto_system_category_and_lifecycle_transitions() {
        let fx = TestFixture::new().await;
        let svc = AccommodationService::new(fx.db.clone());
        let bid = fx.business_id.to_string();
        let admin = fx.admin_ctx();

        let room = svc.create_room(&admin, CreateRoomReq {
            name: "Cottage 1".into(),
            sku: Some("RM-101".into()),
            nightly_rate: 8500.0,
            description: Some("Garden view".into()),
            notes: Some("Fresh linen".into()),
        }).await.unwrap();

        assert_eq!(room.room_name, "Cottage 1");
        assert_eq!(room.sku.as_deref(), Some("RM-101"));
        assert!((room.nightly_rate - 8500.0).abs() < 0.001);
        assert_eq!(room.status, STATUS_READY);
        assert_eq!(fx.audit_count("accommodation.room_create").await, 1);

        // Verify system Accommodation category was created and room has track_inventory = 0, qty = 0
        let (is_system, dept): (i64, Option<String>) = sqlx::query_as(
            "SELECT is_system, department FROM product_categories WHERE business_id=? AND LOWER(name)='accommodation'",
        ).bind(&bid).fetch_one(&fx.db).await.unwrap();
        assert_eq!(is_system, 1);
        assert_eq!(dept.as_deref(), Some("Accommodation"));

        let (track_inv, qty): (i64, f64) = sqlx::query_as(
            "SELECT track_inventory, quantity_on_hand FROM inventory_items WHERE id=?",
        ).bind(&room.item_id).fetch_one(&fx.db).await.unwrap();
        assert_eq!(track_inv, 0);
        assert!((qty - 0.0).abs() < 0.001);

        // Check-in -> occupied
        let occ = svc.set_occupied(&admin, &room.item_id, Some("Walk-in guest")).await.unwrap();
        assert_eq!(occ.status, STATUS_OCCUPIED);
        assert!(occ.occupied_at.is_some());
        assert_eq!(fx.audit_count("accommodation.check_in").await, 1);

        // Cannot delete an occupied room
        let del_err = svc.delete_room(&admin, &room.item_id).await.unwrap_err();
        assert_eq!(del_err.code, "BAD_REQUEST");

        // Key returned -> readying
        let readying = svc.set_readying(&admin, &room.item_id, Some("Key dropped at desk")).await.unwrap();
        assert_eq!(readying.status, STATUS_READYING);
        assert!(readying.readying_at.is_some());
        assert_eq!(fx.audit_count("accommodation.key_returned").await, 1);

        // Housekeeping done -> ready
        let ready = svc.set_ready(&admin, &room.item_id, Some("Cleaned")).await.unwrap();
        assert_eq!(ready.status, STATUS_READY);
        assert_eq!(fx.audit_count("accommodation.set_ready").await, 1);

        // Edit room rate & name, then delete room
        let edited = svc.update_room(&admin, &room.item_id, UpdateRoomReq {
            name: Some("Cottage 1 Deluxe".into()),
            sku: None,
            nightly_rate: Some(9500.0),
            description: None,
            notes: None,
        }).await.unwrap();
        assert_eq!(edited.room_name, "Cottage 1 Deluxe");
        assert!((edited.nightly_rate - 9500.0).abs() < 0.001);
        assert_eq!(fx.audit_count("accommodation.room_update").await, 1);

        svc.delete_room(&admin, &room.item_id).await.unwrap();
        assert_eq!(fx.audit_count("accommodation.room_delete").await, 1);
        assert!(svc.list_rooms(&bid).await.unwrap().is_empty());
    }
}
