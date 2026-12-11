use chrono::{Datelike, DateTime, Duration, Local, NaiveDate, NaiveTime, TimeZone};
use sqlx::{Sqlite, SqlitePool, Transaction};
use std::collections::{BTreeSet, HashMap};
use uuid::Uuid;
use smeazy_common::{round_money, ApiError};
use smeazy_domain::TenantContext;
use super::models::*;

const POS_WALKIN_MARKER: &str = "[POS walk-in]";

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

    fn today_date() -> NaiveDate {
        Local::now().date_naive()
    }

    fn today_iso() -> String {
        Self::today_date().format("%Y-%m-%d").to_string()
    }

    fn parse_iso_date(raw: &str) -> Result<NaiveDate, ApiError> {
        let trimmed = raw.trim();
        NaiveDate::parse_from_str(trimmed, "%Y-%m-%d")
            .map_err(|_| ApiError::bad_request(format!("Invalid date '{}' — expected YYYY-MM-DD", raw)))
    }

    fn compute_end_date(start: NaiveDate, nights: i64) -> NaiveDate {
        start + Duration::days((nights.max(1) - 1) as i64)
    }

    /// The next 11:00 local time strictly after `from`. If `from` is already before
    /// today's 11am, that's the threshold; otherwise it's tomorrow's 11am.
    fn next_11am_after(from: DateTime<Local>) -> DateTime<Local> {
        let today_11 = Local
            .from_local_datetime(&from.date_naive().and_time(NaiveTime::from_hms_opt(11, 0, 0).unwrap()))
            .single()
            .unwrap_or(from);
        if today_11 > from { today_11 } else { today_11 + Duration::days(1) }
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

    /// Ensure the system-managed `Conference & Events` category and `Conference Hall` POS item
    /// (flat rate KES 3,000, non-stocked) exist for this business.
    pub async fn ensure_conference_hall_item_tx(
        tx: &mut Transaction<'_, Sqlite>,
        business_id: &str,
    ) -> Result<String, ApiError> {
        let existing_cat: Option<String> = sqlx::query_scalar(
            "SELECT id FROM product_categories
             WHERE business_id=? AND (department=? OR LOWER(name)=LOWER(?))
             ORDER BY is_system DESC, is_active DESC, created_at ASC LIMIT 1",
        )
        .bind(business_id)
        .bind(EVENTS_DEPARTMENT)
        .bind(EVENTS_CATEGORY_NAME)
        .fetch_optional(&mut **tx)
        .await
        .map_err(ApiError::from)?;

        let cat_id = if let Some(cid) = existing_cat {
            sqlx::query(
                "UPDATE product_categories
                 SET department=?, is_system=1, is_active=1
                 WHERE id=? AND business_id=?",
            )
            .bind(EVENTS_DEPARTMENT)
            .bind(&cid)
            .bind(business_id)
            .execute(&mut **tx)
            .await
            .map_err(ApiError::from)?;
            cid
        } else {
            let cid = Uuid::new_v4().to_string();
            sqlx::query(
                "INSERT INTO product_categories (id,business_id,name,color,icon,sort_order,is_active,department,is_system)
                 VALUES (?,?,?,'#8b5cf6','building',905,1,?,1)",
            )
            .bind(&cid)
            .bind(business_id)
            .bind(EVENTS_CATEGORY_NAME)
            .bind(EVENTS_DEPARTMENT)
            .execute(&mut **tx)
            .await
            .map_err(ApiError::from)?;
            cid
        };

        let existing_item: Option<String> = sqlx::query_scalar(
            "SELECT id FROM inventory_items
             WHERE business_id=? AND (UPPER(sku)=? OR (category_id=? AND LOWER(name)=LOWER(?)))
             ORDER BY is_active DESC, created_at ASC LIMIT 1",
        )
        .bind(business_id)
        .bind(CONFERENCE_HALL_SKU)
        .bind(&cat_id)
        .bind(CONFERENCE_HALL_NAME)
        .fetch_optional(&mut **tx)
        .await
        .map_err(ApiError::from)?;

        if let Some(iid) = existing_item {
            sqlx::query(
                "UPDATE inventory_items
                 SET category_id=?, name=?, sku=?, sale_price=?, track_inventory=0, quantity_on_hand=0,
                     unit_of_measure='day', is_active=1, updated_at=datetime('now')
                 WHERE id=? AND business_id=?",
            )
            .bind(&cat_id)
            .bind(CONFERENCE_HALL_NAME)
            .bind(CONFERENCE_HALL_SKU)
            .bind(CONFERENCE_HALL_FLAT_RATE)
            .bind(&iid)
            .bind(business_id)
            .execute(&mut **tx)
            .await
            .map_err(ApiError::from)?;
            return Ok(iid);
        }

        let item_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO inventory_items
             (id,business_id,category_id,sku,name,description,item_type,quantity_on_hand,reorder_level,unit_of_measure,cost_price,sale_price,track_inventory,is_active,is_assembled,production_type)
             VALUES (?,?,?,?,?,'Full-day Conference Hall hire (flat rate KES 3,000)','product',0,0,'day',0,?,0,1,0,'one_step')",
        )
        .bind(&item_id)
        .bind(business_id)
        .bind(&cat_id)
        .bind(CONFERENCE_HALL_SKU)
        .bind(CONFERENCE_HALL_NAME)
        .bind(CONFERENCE_HALL_FLAT_RATE)
        .execute(&mut **tx)
        .await
        .map_err(ApiError::from)?;

        Ok(item_id)
    }

    pub async fn ensure_conference_hall_item(&self, business_id: &str) -> Result<String, ApiError> {
        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        let id = Self::ensure_conference_hall_item_tx(&mut tx, business_id).await?;
        tx.commit().await.map_err(ApiError::from)?;
        Ok(id)
    }

    fn row_to_public(r: RoomRow, today_booking: Option<ActiveBookingBrief>) -> RoomPublic {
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
            today_booking,
        }
    }

    async fn fetch_today_room_bookings(&self, business_id: &str) -> Result<HashMap<String, ActiveBookingBrief>, ApiError> {
        let today = Self::today_iso();
        let rows = sqlx::query_as::<_, BookingPublic>(
            "SELECT * FROM bookings
             WHERE business_id=? AND booking_type='room' AND item_id IS NOT NULL
               AND status IN ('pending','confirmed','checked_in')
               AND booking_date <= ? AND end_date >= ?
             ORDER BY CASE status WHEN 'checked_in' THEN 0 WHEN 'confirmed' THEN 1 ELSE 2 END, created_at ASC",
        )
        .bind(business_id)
        .bind(&today)
        .bind(&today)
        .fetch_all(&self.db)
        .await
        .map_err(ApiError::from)?;

        let mut map = HashMap::new();
        for b in rows {
            if let Some(iid) = b.item_id {
                map.entry(iid).or_insert(ActiveBookingBrief {
                    id: b.id,
                    customer_name: b.customer_name,
                    customer_phone: b.customer_phone,
                    booking_date: b.booking_date,
                    end_date: b.end_date,
                    nights: b.nights,
                    status: b.status,
                    source: b.source,
                    order_id: b.order_id,
                });
            }
        }
        Ok(map)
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
        let today_map = self.fetch_today_room_bookings(business_id).await.unwrap_or_default();
        let tb = today_map.get(&row.item_id).cloned();
        Ok(Self::row_to_public(row, tb))
    }

    /// List every active Accommodation room. Ensures any legacy Accommodation items
    /// have an `accommodation_rooms` row and attaches today's active booking if present.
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

        let today_map = self.fetch_today_room_bookings(business_id).await.unwrap_or_default();
        Ok(rows
            .into_iter()
            .map(|r| {
                let tb = today_map.get(&r.item_id).cloned();
                Self::row_to_public(r, tb)
            })
            .collect())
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

        if let Some(ref label) = new_name {
            let _ = sqlx::query(
                "UPDATE bookings SET space_name=?, updated_at=datetime('now')
                 WHERE business_id=? AND item_id=? AND status IN ('pending','confirmed','checked_in')",
            )
            .bind(label)
            .bind(&bid)
            .bind(item_id)
            .execute(&mut *tx)
            .await;
        }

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
        let prev_order: Option<String> = sqlx::query_scalar(
            "SELECT current_order_id FROM accommodation_rooms WHERE item_id=? AND business_id=?",
        )
        .bind(item_id)
        .bind(&bid)
        .fetch_optional(&self.db)
        .await
        .map_err(ApiError::from)?
        .flatten();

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

        // Mark any checked-in booking for this room (today or linked to the previous order) as completed
        if let Some(oid) = prev_order {
            let _ = sqlx::query(
                "UPDATE bookings SET status='completed', updated_at=datetime('now')
                 WHERE business_id=? AND item_id=? AND order_id=? AND status='checked_in'",
            )
            .bind(&bid).bind(item_id).bind(oid)
            .execute(&self.db).await;
        } else {
            let today = Self::today_iso();
            let _ = sqlx::query(
                "UPDATE bookings SET status='completed', updated_at=datetime('now')
                 WHERE business_id=? AND item_id=? AND status='checked_in' AND booking_date <= ? AND end_date >= ?",
            )
            .bind(&bid).bind(item_id).bind(&today).bind(&today)
            .execute(&self.db).await;
        }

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
        let prev_order: Option<String> = sqlx::query_scalar(
            "SELECT current_order_id FROM accommodation_rooms WHERE item_id=? AND business_id=?",
        )
        .bind(item_id)
        .bind(&bid)
        .fetch_optional(&self.db)
        .await
        .map_err(ApiError::from)?
        .flatten();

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

        if let Some(oid) = prev_order {
            let _ = sqlx::query(
                "UPDATE bookings SET status='completed', updated_at=datetime('now')
                 WHERE business_id=? AND item_id=? AND order_id=? AND status='checked_in'",
            )
            .bind(&bid).bind(item_id).bind(oid)
            .execute(&self.db).await;
        }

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
    /// Prevents double-booking if the room is already Occupied or Readying.
    pub async fn set_occupied(&self, ctx: &TenantContext, item_id: &str, notes: Option<&str>) -> Result<RoomPublic, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let clean_notes = notes.map(str::trim).filter(|s| !s.is_empty());

        sqlx::query("INSERT OR IGNORE INTO accommodation_rooms (id,business_id,item_id,status) VALUES (?,?,?,'ready')")
            .bind(Uuid::new_v4().to_string()).bind(&bid).bind(item_id)
            .execute(&self.db).await.map_err(ApiError::from)?;

        let existing = self.fetch_room_by_item_id(&bid, item_id).await?;
        if existing.status == STATUS_OCCUPIED {
            let who = existing.guest_label.as_deref().map(|g| format!(" ({g})")).unwrap_or_default();
            return Err(ApiError::conflict(format!(
                "{} is already Occupied{} — cannot double-book. Log Key Returned & Ready first.",
                existing.room_name, who
            )));
        }
        if existing.status == STATUS_READYING {
            return Err(ApiError::conflict(format!(
                "{} is currently Readying (housekeeping) — confirm Ready before checking in a new guest.",
                existing.room_name
            )));
        }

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

        let name = existing.room_name;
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

    /// Pre-insert guard called by `PosService::add_item` BEFORE adding a line item to an order.
    /// Prevents double-booking Accommodation Rooms (occupied by another order, readying, or reserved
    /// today for another guest) AND Conference Hall (already booked today for another guest/order).
    /// Adding extra nights/days onto the *same* open order is permitted seamlessly.
    pub async fn validate_space_available_for_order(
        &self,
        business_id: &str,
        item_id: &str,
        order_id: &str,
    ) -> Result<(), ApiError> {
        let meta: Option<(String, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT i.name, i.sku, c.department
             FROM inventory_items i
             LEFT JOIN product_categories c ON c.id = i.category_id
             WHERE i.id=? AND i.business_id=? AND i.is_active=1",
        )
        .bind(item_id)
        .bind(business_id)
        .fetch_optional(&self.db)
        .await
        .map_err(ApiError::from)?;

        let Some((item_name, item_sku, dept)) = meta else {
            return Ok(());
        };

        let today = Self::today_iso();

        // 1. Accommodation Room check
        if dept.as_deref() == Some("Accommodation") {
            let room_state: Option<(String, Option<String>, Option<String>)> = sqlx::query_as(
                "SELECT r.status, r.current_order_id, COALESCE(o.customer_name, o.table_name)
                 FROM accommodation_rooms r
                 LEFT JOIN pos_orders o ON o.id = r.current_order_id
                 WHERE r.business_id=? AND r.item_id=?",
            )
            .bind(business_id)
            .bind(item_id)
            .fetch_optional(&self.db)
            .await
            .map_err(ApiError::from)?;

            if let Some((status, current_order_id, guest_label)) = room_state {
                if status == STATUS_OCCUPIED {
                    if current_order_id.as_deref() == Some(order_id) {
                        // Adding extra nights to the SAME guest's open order is allowed!
                        return Ok(());
                    }
                    let who = guest_label.as_deref().map(|g| format!(" by {g}")).unwrap_or_default();
                    return Err(ApiError::conflict(format!(
                        "{} is already occupied{} — cannot double-book. Mark key returned & Ready on the Accommodation board first.",
                        item_name, who
                    )));
                }
                if status == STATUS_READYING {
                    return Err(ApiError::conflict(format!(
                        "{} is currently Readying (housekeeping) — mark Ready on the Accommodation board before booking.",
                        item_name
                    )));
                }
            }

            // Also guard against stepping on another guest's confirmed/pending reservation for today
            let conflicting_booking: Option<(String, String, String)> = sqlx::query_as(
                "SELECT customer_name, booking_date, end_date FROM bookings
                 WHERE business_id=? AND booking_type='room' AND item_id=?
                   AND status IN ('pending','confirmed','checked_in')
                   AND booking_date <= ? AND end_date >= ?
                   AND COALESCE(order_id, '') <> ?
                 LIMIT 1",
            )
            .bind(business_id)
            .bind(item_id)
            .bind(&today)
            .bind(&today)
            .bind(order_id)
            .fetch_optional(&self.db)
            .await
            .map_err(ApiError::from)?;

            if let Some((cust, bdate, edate)) = conflicting_booking {
                let range = if bdate == edate { bdate } else { format!("{bdate} to {edate}") };
                return Err(ApiError::conflict(format!(
                    "{} is reserved today for {} ({}). Check them in from the Bookings tab instead of double-booking.",
                    item_name, cust, range
                )));
            }
            return Ok(());
        }

        // 2. Conference Hall check
        let is_conference = dept.as_deref() == Some(EVENTS_DEPARTMENT)
            || item_sku.as_deref().map(|s| s.eq_ignore_ascii_case(CONFERENCE_HALL_SKU)).unwrap_or(false);
        if is_conference {
            let conflicting_hall: Option<(String, String)> = sqlx::query_as(
                "SELECT customer_name, booking_date FROM bookings
                 WHERE business_id=? AND booking_type='conference_hall'
                   AND status IN ('pending','confirmed','checked_in')
                   AND booking_date <= ? AND end_date >= ?
                   AND COALESCE(order_id, '') <> ?
                 LIMIT 1",
            )
            .bind(business_id)
            .bind(&today)
            .bind(&today)
            .bind(order_id)
            .fetch_optional(&self.db)
            .await
            .map_err(ApiError::from)?;

            if let Some((cust, bdate)) = conflicting_hall {
                return Err(ApiError::conflict(format!(
                    "{} is already booked on {} for {} — cannot double-book.",
                    item_name, bdate, cust
                )));
            }

            let other_open_order: Option<String> = sqlx::query_scalar(
                "SELECT COALESCE(o.customer_name, o.table_name, 'another open order')
                 FROM pos_order_items oi
                 JOIN pos_orders o ON o.id = oi.order_id
                 WHERE o.business_id=? AND o.status='open' AND o.id <> ? AND oi.item_id=?
                 LIMIT 1",
            )
            .bind(business_id)
            .bind(order_id)
            .bind(item_id)
            .fetch_optional(&self.db)
            .await
            .map_err(ApiError::from)?;

            if let Some(other_label) = other_open_order {
                return Err(ApiError::conflict(format!(
                    "{} is already booked on {} — cannot double-book.",
                    item_name, other_label
                )));
            }
        }

        Ok(())
    }

    /// Autonomous check-in trigger — called whenever an item is added to a POS order.
    /// - Accommodation Room: marks it `occupied`, and creates/links a walk-in booking on the
    ///   Bookings Calendar so availability is synchronized across POS & WordPress.
    /// - Conference Hall: creates/links a same-day `checked_in` booking at KES 3,000 flat rate.
    /// - No-op for all other items.
    pub async fn mark_occupied_if_room(&self, business_id: &str, item_id: &str, order_id: &str) -> Result<(), ApiError> {
        let meta: Option<(String, Option<String>, Option<f64>, Option<String>)> = sqlx::query_as(
            "SELECT i.name, i.sku, i.sale_price, c.department
             FROM inventory_items i
             LEFT JOIN product_categories c ON c.id = i.category_id
             WHERE i.id=? AND i.business_id=? AND i.is_active=1",
        )
        .bind(item_id)
        .bind(business_id)
        .fetch_optional(&self.db)
        .await
        .map_err(ApiError::from)?;

        let Some((item_name, item_sku, sale_price, dept)) = meta else {
            return Ok(());
        };

        let today = Self::today_iso();
        let order_guest: Option<(Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT customer_name, customer_phone, table_name FROM pos_orders WHERE id=? AND business_id=?",
        )
        .bind(order_id)
        .bind(business_id)
        .fetch_optional(&self.db)
        .await
        .map_err(ApiError::from)?;
        let guest_name = order_guest
            .as_ref()
            .and_then(|(c, _, t)| c.clone().or_else(|| t.clone()))
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "Walk-in Guest".to_string());
        let guest_phone = order_guest.and_then(|(_, p, _)| p);

        if dept.as_deref() == Some("Accommodation") {
            sqlx::query("INSERT OR IGNORE INTO accommodation_rooms (id,business_id,item_id,status) VALUES (?,?,?,'ready')")
                .bind(Uuid::new_v4().to_string()).bind(business_id).bind(item_id)
                .execute(&self.db).await.map_err(ApiError::from)?;

            let already_same_order: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM accommodation_rooms WHERE business_id=? AND item_id=? AND status='occupied' AND current_order_id=?)",
            )
            .bind(business_id)
            .bind(item_id)
            .bind(order_id)
            .fetch_one(&self.db)
            .await
            .unwrap_or(false);

            if !already_same_order {
                sqlx::query(
                    "UPDATE accommodation_rooms
                     SET status='occupied', current_order_id=?, occupied_at=datetime('now'), readying_at=NULL, updated_at=datetime('now')
                     WHERE item_id=? AND business_id=?",
                )
                .bind(order_id).bind(item_id).bind(business_id)
                .execute(&self.db).await.map_err(ApiError::from)?;

                smeazy_common::audit::audit(
                    &self.db,
                    smeazy_common::audit::AuditEntry::new(business_id, "accommodation.check_in", "room", format!("{} checked in (added to order)", item_name))
                        .entity(item_id, &item_name)
                        .meta(&serde_json::json!({ "order_id": order_id })),
                ).await;
            }

            // Ensure a bookings entry exists for this order so the calendar stays 100% accurate
            let total_nights: i64 = sqlx::query_scalar(
                "SELECT COALESCE(SUM(quantity), 1) FROM pos_order_items WHERE order_id=? AND item_id=?",
            )
            .bind(order_id)
            .bind(item_id)
            .fetch_one(&self.db)
            .await
            .unwrap_or(1)
            .max(1);
            let start_dt = Self::today_date();
            let end_iso = Self::compute_end_date(start_dt, total_nights).format("%Y-%m-%d").to_string();
            let rate = round_money(sale_price.unwrap_or(0.0) * total_nights as f64);

            let existing_booking: Option<String> = sqlx::query_scalar(
                "SELECT id FROM bookings WHERE business_id=? AND item_id=? AND order_id=? AND status='checked_in' LIMIT 1",
            )
            .bind(business_id)
            .bind(item_id)
            .bind(order_id)
            .fetch_optional(&self.db)
            .await
            .map_err(ApiError::from)?;

            if let Some(bid_row) = existing_booking {
                let _ = sqlx::query(
                    "UPDATE bookings SET nights=?, end_date=?, rate_kes=?, updated_at=datetime('now') WHERE id=?",
                )
                .bind(total_nights)
                .bind(&end_iso)
                .bind(rate)
                .bind(&bid_row)
                .execute(&self.db)
                .await;
            } else {
                let _ = sqlx::query(
                    "INSERT INTO bookings
                     (id,business_id,booking_type,item_id,space_name,booking_date,end_date,nights,rate_kes,customer_name,customer_phone,guests_count,notes,status,source,is_read,order_id)
                     VALUES (?,?,'room',?,?,?,?,?,?,?,?,1,?,'checked_in','pos',1,?)",
                )
                .bind(Uuid::new_v4().to_string())
                .bind(business_id)
                .bind(item_id)
                .bind(&item_name)
                .bind(&today)
                .bind(&end_iso)
                .bind(total_nights)
                .bind(rate)
                .bind(&guest_name)
                .bind(&guest_phone)
                .bind(POS_WALKIN_MARKER)
                .bind(order_id)
                .execute(&self.db)
                .await;
            }
            return Ok(());
        }

        let is_conference = dept.as_deref() == Some(EVENTS_DEPARTMENT)
            || item_sku.as_deref().map(|s| s.eq_ignore_ascii_case(CONFERENCE_HALL_SKU)).unwrap_or(false);
        if is_conference {
            let existing_booking: Option<String> = sqlx::query_scalar(
                "SELECT id FROM bookings WHERE business_id=? AND booking_type='conference_hall' AND order_id=? AND status='checked_in' LIMIT 1",
            )
            .bind(business_id)
            .bind(order_id)
            .fetch_optional(&self.db)
            .await
            .map_err(ApiError::from)?;

            if existing_booking.is_none() {
                let days: i64 = sqlx::query_scalar(
                    "SELECT COALESCE(SUM(quantity), 1) FROM pos_order_items WHERE order_id=? AND item_id=?",
                )
                .bind(order_id)
                .bind(item_id)
                .fetch_one(&self.db)
                .await
                .unwrap_or(1)
                .max(1);
                let end_iso = Self::compute_end_date(Self::today_date(), days).format("%Y-%m-%d").to_string();
                let rate = round_money(CONFERENCE_HALL_FLAT_RATE * days as f64);

                let _ = sqlx::query(
                    "INSERT INTO bookings
                     (id,business_id,booking_type,item_id,space_name,booking_date,end_date,nights,rate_kes,customer_name,customer_phone,guests_count,notes,status,source,is_read,order_id)
                     VALUES (?,?,'conference_hall',?,?,?,?,?,?,?,?,1,?,'checked_in','pos',1,?)",
                )
                .bind(Uuid::new_v4().to_string())
                .bind(business_id)
                .bind(item_id)
                .bind(&item_name)
                .bind(&today)
                .bind(&end_iso)
                .bind(days)
                .bind(rate)
                .bind(&guest_name)
                .bind(&guest_phone)
                .bind(POS_WALKIN_MARKER)
                .bind(order_id)
                .execute(&self.db)
                .await;

                smeazy_common::audit::audit(
                    &self.db,
                    smeazy_common::audit::AuditEntry::new(
                        business_id,
                        "booking.check_in",
                        "booking",
                        format!("{} booked & checked in via POS order for {}", item_name, guest_name),
                    )
                    .entity(item_id, &item_name)
                    .meta(&serde_json::json!({ "order_id": order_id, "rate_kes": rate })),
                ).await;
            }
        }
        Ok(())
    }

    /// Revert any linked Room or Conference Hall booking when a line item is removed from an open order.
    pub async fn revert_space_for_removed_item(&self, business_id: &str, item_id: &str, order_id: &str) -> Result<(), ApiError> {
        let _ = sqlx::query(
            "UPDATE accommodation_rooms SET status='ready', current_order_id=NULL, occupied_at=NULL, readying_at=NULL, updated_at=datetime('now')
             WHERE business_id=? AND item_id=? AND current_order_id=?",
        )
        .bind(business_id)
        .bind(item_id)
        .bind(order_id)
        .execute(&self.db)
        .await;

        let _ = sqlx::query(
            "UPDATE bookings
             SET status = CASE WHEN source='pos' AND COALESCE(notes,'') LIKE ? THEN 'cancelled' ELSE 'confirmed' END,
                 order_id = NULL,
                 updated_at = datetime('now')
             WHERE business_id=? AND item_id=? AND order_id=? AND status='checked_in'",
        )
        .bind(format!("%{POS_WALKIN_MARKER}%"))
        .bind(business_id)
        .bind(item_id)
        .bind(order_id)
        .execute(&self.db)
        .await;

        Ok(())
    }

    /// Autonomous revert trigger — called when an order is voided before payment.
    /// Any rooms tied to that order go back to Ready, and linked bookings revert cleanly.
    pub async fn revert_rooms_for_voided_order(&self, business_id: &str, order_id: &str) -> Result<(), ApiError> {
        let room_items = sqlx::query_as::<_, (String, String)>(
            "SELECT r.item_id, i.name FROM accommodation_rooms r JOIN inventory_items i ON i.id=r.item_id
             WHERE r.business_id=? AND r.current_order_id=?",
        )
        .bind(business_id).bind(order_id).fetch_all(&self.db).await.map_err(ApiError::from)?;

        if !room_items.is_empty() {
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
        }

        // Revert any bookings checked in under this voided order
        let _ = sqlx::query(
            "UPDATE bookings
             SET status = CASE WHEN source='pos' AND COALESCE(notes,'') LIKE ? THEN 'cancelled' ELSE 'confirmed' END,
                 order_id = NULL,
                 updated_at = datetime('now')
             WHERE business_id=? AND order_id=? AND status='checked_in'",
        )
        .bind(format!("%{POS_WALKIN_MARKER}%"))
        .bind(business_id)
        .bind(order_id)
        .execute(&self.db)
        .await;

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
                     SET status='readying', current_order_id=NULL, readying_at=datetime('now'), updated_at=datetime('now')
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

    // ── Bookings Calendar & Reservations (Rooms + Conference Hall) ───────────

    /// Check date-range conflicts atomically inside a transaction.
    async fn assert_booking_available_tx(
        tx: &mut Transaction<'_, Sqlite>,
        business_id: &str,
        booking_type: &str,
        item_id: Option<&str>,
        start_iso: &str,
        end_iso: &str,
        exclude_booking_id: Option<&str>,
    ) -> Result<(), ApiError> {
        let excl = exclude_booking_id.unwrap_or("");
        if booking_type == BOOKING_TYPE_CONFERENCE_HALL {
            let conflict: Option<(String, String, String)> = sqlx::query_as(
                "SELECT customer_name, booking_date, end_date FROM bookings
                 WHERE business_id=? AND booking_type='conference_hall'
                   AND status IN ('pending','confirmed','checked_in')
                   AND id <> ?
                   AND booking_date <= ? AND end_date >= ?
                 LIMIT 1",
            )
            .bind(business_id)
            .bind(excl)
            .bind(end_iso)
            .bind(start_iso)
            .fetch_optional(&mut **tx)
            .await
            .map_err(ApiError::from)?;

            if let Some((cust, bdate, edate)) = conflict {
                let range = if bdate == edate { bdate } else { format!("{bdate} to {edate}") };
                return Err(ApiError::conflict(format!(
                    "Conference Hall is already booked on {} by {} — choose another date.",
                    range, cust
                )));
            }
            return Ok(());
        }

        let iid = item_id.ok_or_else(|| ApiError::bad_request("Please select a room for this booking"))?;
        let conflict: Option<(String, String, String, String)> = sqlx::query_as(
            "SELECT space_name, customer_name, booking_date, end_date FROM bookings
             WHERE business_id=? AND booking_type='room' AND item_id=?
               AND status IN ('pending','confirmed','checked_in')
               AND id <> ?
               AND booking_date <= ? AND end_date >= ?
             LIMIT 1",
        )
        .bind(business_id)
        .bind(iid)
        .bind(excl)
        .bind(end_iso)
        .bind(start_iso)
        .fetch_optional(&mut **tx)
        .await
        .map_err(ApiError::from)?;

        if let Some((space, cust, bdate, edate)) = conflict {
            let range = if bdate == edate { bdate } else { format!("{bdate} to {edate}") };
            return Err(ApiError::conflict(format!(
                "{} is already booked for {} by {} — choose another room or date.",
                space, range, cust
            )));
        }

        // If the requested range includes today and the room was manually marked Occupied without a booking row, block double-booking!
        let today = Self::today_iso();
        if start_iso <= today.as_str() && end_iso >= today.as_str() {
            let room_occ: Option<(String, String)> = sqlx::query_as(
                "SELECT r.status, i.name FROM accommodation_rooms r
                 JOIN inventory_items i ON i.id = r.item_id
                 WHERE r.business_id=? AND r.item_id=? AND r.status='occupied'",
            )
            .bind(business_id)
            .bind(iid)
            .fetch_optional(&mut **tx)
            .await
            .map_err(ApiError::from)?;

            if let Some((_, rname)) = room_occ {
                return Err(ApiError::conflict(format!(
                    "{} is currently Occupied today — cannot double-book for today's date.",
                    rname
                )));
            }
        }

        Ok(())
    }

    pub async fn unread_bookings_count(&self, business_id: &str) -> Result<i64, ApiError> {
        sqlx::query_scalar(
            "SELECT COUNT(*) FROM bookings
             WHERE business_id=? AND is_read=0 AND status <> 'cancelled'",
        )
        .bind(business_id)
        .fetch_one(&self.db)
        .await
        .map_err(ApiError::from)
    }

    pub async fn list_bookings(
        &self,
        business_id: &str,
        filter: BookingsFilter,
    ) -> Result<BookingsListResponse, ApiError> {
        let hall_item_id = self.ensure_conference_hall_item(business_id).await?;

        let (start_bound, end_bound) = if let Some(ref m) = filter.month {
            let trimmed = m.trim();
            if trimmed.len() == 7 {
                let first = NaiveDate::parse_from_str(&format!("{trimmed}-01"), "%Y-%m-%d")
                    .map_err(|_| ApiError::bad_request("month must be YYYY-MM"))?;
                let next_month = if first.month() == 12 {
                    NaiveDate::from_ymd_opt(first.year() + 1, 1, 1).unwrap()
                } else {
                    NaiveDate::from_ymd_opt(first.year(), first.month() + 1, 1).unwrap()
                };
                let last = next_month - Duration::days(1);
                (
                    Some(first.format("%Y-%m-%d").to_string()),
                    Some(last.format("%Y-%m-%d").to_string()),
                )
            } else {
                (filter.start_date.clone(), filter.end_date.clone())
            }
        } else {
            (filter.start_date.clone(), filter.end_date.clone())
        };

        let include_cancelled = if filter.include_cancelled.unwrap_or(false) { 1i64 } else { 0i64 };
        let btype = filter.booking_type.as_deref().filter(|s| !s.trim().is_empty());
        let status = filter.status.as_deref().filter(|s| !s.trim().is_empty());

        let items = sqlx::query_as::<_, BookingPublic>(
            "SELECT * FROM bookings
             WHERE business_id=?
               AND (? IS NULL OR booking_type=?)
               AND (? IS NULL OR status=?)
               AND (? = 1 OR status <> 'cancelled' OR ? IS NOT NULL)
               AND (? IS NULL OR end_date >= ?)
               AND (? IS NULL OR booking_date <= ?)
             ORDER BY is_read ASC, booking_date ASC, created_at DESC",
        )
        .bind(business_id)
        .bind(btype).bind(btype)
        .bind(status).bind(status)
        .bind(include_cancelled).bind(status)
        .bind(&start_bound).bind(&start_bound)
        .bind(&end_bound).bind(&end_bound)
        .fetch_all(&self.db)
        .await
        .map_err(ApiError::from)?;

        let unread_count = self.unread_bookings_count(business_id).await?;
        Ok(BookingsListResponse {
            items,
            unread_count,
            conference_hall_item_id: hall_item_id,
            conference_hall_rate: CONFERENCE_HALL_FLAT_RATE,
        })
    }

    pub async fn get_availability(
        &self,
        business_id: &str,
        q: AvailabilityQuery,
    ) -> Result<AvailabilityResponse, ApiError> {
        let hall_item_id = self.ensure_conference_hall_item(business_id).await?;
        let btype = q.booking_type.trim().to_lowercase();
        if btype != BOOKING_TYPE_ROOM && btype != BOOKING_TYPE_CONFERENCE_HALL {
            return Err(ApiError::bad_request("booking_type must be 'room' or 'conference_hall'"));
        }

        let (item_id, space_name, rate_kes) = if btype == BOOKING_TYPE_CONFERENCE_HALL {
            (Some(hall_item_id), CONFERENCE_HALL_NAME.to_string(), CONFERENCE_HALL_FLAT_RATE)
        } else {
            let iid = q.item_id.clone().ok_or_else(|| ApiError::bad_request("item_id is required for room availability"))?;
            let room = self.fetch_room_by_item_id(business_id, &iid).await?;
            (Some(room.item_id), room.room_name, room.nightly_rate)
        };

        let (range_start, range_end) = if let Some(ref m) = q.month {
            let first = NaiveDate::parse_from_str(&format!("{}-01", m.trim()), "%Y-%m-%d")
                .map_err(|_| ApiError::bad_request("month must be YYYY-MM"))?;
            let next_month = if first.month() == 12 {
                NaiveDate::from_ymd_opt(first.year() + 1, 1, 1).unwrap()
            } else {
                NaiveDate::from_ymd_opt(first.year(), first.month() + 1, 1).unwrap()
            };
            (first, next_month - Duration::days(1))
        } else {
            let today = Self::today_date();
            (today, today + Duration::days(90))
        };

        let start_iso = range_start.format("%Y-%m-%d").to_string();
        let end_iso = range_end.format("%Y-%m-%d").to_string();

        let rows: Vec<(String, String)> = if btype == BOOKING_TYPE_CONFERENCE_HALL {
            sqlx::query_as(
                "SELECT booking_date, end_date FROM bookings
                 WHERE business_id=? AND booking_type='conference_hall'
                   AND status IN ('pending','confirmed','checked_in')
                   AND booking_date <= ? AND end_date >= ?",
            )
            .bind(business_id)
            .bind(&end_iso)
            .bind(&start_iso)
            .fetch_all(&self.db)
            .await
            .map_err(ApiError::from)?
        } else {
            sqlx::query_as(
                "SELECT booking_date, end_date FROM bookings
                 WHERE business_id=? AND booking_type='room' AND item_id=?
                   AND status IN ('pending','confirmed','checked_in')
                   AND booking_date <= ? AND end_date >= ?",
            )
            .bind(business_id)
            .bind(item_id.as_deref().unwrap_or(""))
            .bind(&end_iso)
            .bind(&start_iso)
            .fetch_all(&self.db)
            .await
            .map_err(ApiError::from)?
        };

        let mut dates = BTreeSet::new();
        for (bs, be) in rows {
            if let (Ok(s), Ok(e)) = (Self::parse_iso_date(&bs), Self::parse_iso_date(&be)) {
                let mut cur = s.max(range_start);
                let stop = e.min(range_end);
                while cur <= stop {
                    dates.insert(cur.format("%Y-%m-%d").to_string());
                    cur += Duration::days(1);
                }
            }
        }

        // If a Room is manually occupied today without a booking row, mark today unavailable too
        if btype == BOOKING_TYPE_ROOM {
            if let Some(ref iid) = item_id {
                let is_occ: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM accommodation_rooms WHERE business_id=? AND item_id=? AND status='occupied')",
                )
                .bind(business_id)
                .bind(iid)
                .fetch_one(&self.db)
                .await
                .unwrap_or(false);
                let today = Self::today_date();
                if is_occ && today >= range_start && today <= range_end {
                    dates.insert(today.format("%Y-%m-%d").to_string());
                }
            }
        }

        Ok(AvailabilityResponse {
            booking_type: btype,
            item_id,
            space_name,
            rate_kes,
            booked_dates: dates.into_iter().collect(),
        })
    }

    pub async fn create_booking(&self, ctx: &TenantContext, req: CreateBookingReq) -> Result<BookingPublic, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let btype = req.booking_type.trim().to_lowercase();
        if btype != BOOKING_TYPE_ROOM && btype != BOOKING_TYPE_CONFERENCE_HALL {
            return Err(ApiError::bad_request("booking_type must be 'room' or 'conference_hall'"));
        }
        let customer_name = req.customer_name.trim().to_string();
        if customer_name.is_empty() {
            return Err(ApiError::bad_request("Guest / Customer name is required"));
        }
        let start_date = Self::parse_iso_date(&req.booking_date)?;
        let nights = req.nights.unwrap_or(1);
        if nights < 1 || nights > 60 {
            return Err(ApiError::bad_request("Duration must be between 1 and 60 days/nights"));
        }
        let start_iso = start_date.format("%Y-%m-%d").to_string();
        let end_iso = Self::compute_end_date(start_date, nights).format("%Y-%m-%d").to_string();
        let guests_count = req.guests_count.unwrap_or(1).max(1);
        let status = match req.status.as_deref() {
            Some("pending") => "pending",
            _ => "confirmed",
        };
        let phone = req.customer_phone.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let email = req.customer_email.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let notes = req.notes.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        let (item_id, space_name, rate_kes) = if btype == BOOKING_TYPE_CONFERENCE_HALL {
            let hall_id = Self::ensure_conference_hall_item_tx(&mut tx, &bid).await?;
            (Some(hall_id), CONFERENCE_HALL_NAME.to_string(), round_money(CONFERENCE_HALL_FLAT_RATE * nights as f64))
        } else {
            let iid = req
                .item_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| ApiError::bad_request("Please select an Accommodation room"))?
                .to_string();
            let room_row: Option<(String, Option<f64>)> = sqlx::query_as(
                "SELECT i.name, i.sale_price
                 FROM inventory_items i
                 JOIN product_categories c ON c.id = i.category_id
                 WHERE i.id=? AND i.business_id=? AND i.is_active=1 AND c.department='Accommodation'",
            )
            .bind(&iid)
            .bind(&bid)
            .fetch_optional(&mut *tx)
            .await
            .map_err(ApiError::from)?;
            let (rname, nightly) = room_row.ok_or_else(|| ApiError::not_found("Selected room not found"))?;
            (Some(iid), rname, round_money(nightly.unwrap_or(0.0) * nights as f64))
        };

        Self::assert_booking_available_tx(&mut tx, &bid, &btype, item_id.as_deref(), &start_iso, &end_iso, None).await?;

        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO bookings
             (id,business_id,booking_type,item_id,space_name,booking_date,end_date,nights,rate_kes,customer_name,customer_phone,customer_email,guests_count,notes,status,source,is_read,created_by)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pos',1,?)",
        )
        .bind(&id)
        .bind(&bid)
        .bind(&btype)
        .bind(&item_id)
        .bind(&space_name)
        .bind(&start_iso)
        .bind(&end_iso)
        .bind(nights)
        .bind(rate_kes)
        .bind(&customer_name)
        .bind(&phone)
        .bind(&email)
        .bind(guests_count)
        .bind(&notes)
        .bind(status)
        .bind(ctx.user_id.to_string())
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        smeazy_common::audit::audit_tx(
            &mut tx,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "booking.create",
                "booking",
                format!(
                    "Booked {} for {} ({} — {} day/night(s), KES {:.2})",
                    space_name, customer_name, start_iso, nights, rate_kes
                ),
            )
            .actor(ctx.user_id.to_string())
            .entity(&id, &space_name)
            .meta(&serde_json::json!({
                "booking_type": btype,
                "item_id": item_id,
                "booking_date": start_iso,
                "end_date": end_iso,
                "nights": nights,
                "rate_kes": rate_kes,
                "customer_name": customer_name,
            })),
        )
        .await
        .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        self.get_booking(&bid, &id).await
    }

    pub async fn get_booking(&self, business_id: &str, id: &str) -> Result<BookingPublic, ApiError> {
        sqlx::query_as::<_, BookingPublic>("SELECT * FROM bookings WHERE id=? AND business_id=?")
            .bind(id)
            .bind(business_id)
            .fetch_optional(&self.db)
            .await
            .map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Booking not found"))
    }

    pub async fn update_booking(&self, ctx: &TenantContext, id: &str, req: UpdateBookingReq) -> Result<BookingPublic, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let existing = self.get_booking(&bid, id).await?;
        if existing.status == "cancelled" || existing.status == "completed" {
            return Err(ApiError::bad_request("Cannot edit a cancelled or completed booking"));
        }

        let start_iso = match req.booking_date {
            Some(ref d) => Self::parse_iso_date(d)?.format("%Y-%m-%d").to_string(),
            None => existing.booking_date.clone(),
        };
        let nights = req.nights.unwrap_or(existing.nights);
        if nights < 1 || nights > 60 {
            return Err(ApiError::bad_request("Duration must be between 1 and 60 days/nights"));
        }
        let start_date = Self::parse_iso_date(&start_iso)?;
        let end_iso = Self::compute_end_date(start_date, nights).format("%Y-%m-%d").to_string();

        let customer_name = match req.customer_name {
            Some(ref n) => {
                let t = n.trim().to_string();
                if t.is_empty() { return Err(ApiError::bad_request("Customer name cannot be empty")); }
                t
            }
            None => existing.customer_name.clone(),
        };
        let guests_count = req.guests_count.unwrap_or(existing.guests_count).max(1);
        let status = match req.status.as_deref() {
            Some("pending") => "pending".to_string(),
            Some("confirmed") => "confirmed".to_string(),
            Some("completed") => "completed".to_string(),
            Some("cancelled") => "cancelled".to_string(),
            _ => existing.status.clone(),
        };

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        let (item_id, space_name, rate_kes) = if existing.booking_type == BOOKING_TYPE_CONFERENCE_HALL {
            let hall_id = Self::ensure_conference_hall_item_tx(&mut tx, &bid).await?;
            (Some(hall_id), CONFERENCE_HALL_NAME.to_string(), round_money(CONFERENCE_HALL_FLAT_RATE * nights as f64))
        } else {
            let iid = req.item_id.clone().or(existing.item_id.clone())
                .ok_or_else(|| ApiError::bad_request("Room item_id is required"))?;
            let room_row: Option<(String, Option<f64>)> = sqlx::query_as(
                "SELECT i.name, i.sale_price
                 FROM inventory_items i JOIN product_categories c ON c.id = i.category_id
                 WHERE i.id=? AND i.business_id=? AND i.is_active=1 AND c.department='Accommodation'",
            )
            .bind(&iid).bind(&bid).fetch_optional(&mut *tx).await.map_err(ApiError::from)?;
            let (rname, nightly) = room_row.ok_or_else(|| ApiError::not_found("Selected room not found"))?;
            (Some(iid), rname, round_money(nightly.unwrap_or(0.0) * nights as f64))
        };

        if status != "cancelled" && status != "completed" {
            Self::assert_booking_available_tx(&mut tx, &bid, &existing.booking_type, item_id.as_deref(), &start_iso, &end_iso, Some(id)).await?;
        }

        let phone = req.customer_phone.or(existing.customer_phone);
        let email = req.customer_email.or(existing.customer_email);
        let notes = req.notes.or(existing.notes);

        sqlx::query(
            "UPDATE bookings
             SET item_id=?, space_name=?, booking_date=?, end_date=?, nights=?, rate_kes=?,
                 customer_name=?, customer_phone=?, customer_email=?, guests_count=?, notes=?,
                 status=?, is_read=1, updated_at=datetime('now')
             WHERE id=? AND business_id=?",
        )
        .bind(&item_id)
        .bind(&space_name)
        .bind(&start_iso)
        .bind(&end_iso)
        .bind(nights)
        .bind(rate_kes)
        .bind(&customer_name)
        .bind(&phone)
        .bind(&email)
        .bind(guests_count)
        .bind(&notes)
        .bind(&status)
        .bind(id)
        .bind(&bid)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        smeazy_common::audit::audit_tx(
            &mut tx,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "booking.update",
                "booking",
                format!("Updated booking for {} ({} — {})", space_name, customer_name, start_iso),
            )
            .actor(ctx.user_id.to_string())
            .entity(id, &space_name),
        )
        .await
        .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        self.get_booking(&bid, id).await
    }

    /// Check in a booking directly into an open POS order!
    /// - Accommodation Room: verifies room is Ready, marks Occupied atomically, opens POS order with room × nights.
    /// - Conference Hall: opens POS order with Conference Hall × days at KES 3,000/day flat rate.
    pub async fn check_in_booking(&self, ctx: &TenantContext, id: &str) -> Result<CheckInBookingResponse, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let existing = self.get_booking(&bid, id).await?;

        if existing.status == "cancelled" || existing.status == "completed" {
            return Err(ApiError::bad_request("Cannot check in a cancelled or completed booking"));
        }
        if existing.status == "checked_in" {
            if let Some(oid) = existing.order_id.clone() {
                return Ok(CheckInBookingResponse { booking: existing, order_id: oid });
            }
        }

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;

        let (item_id, item_name, item_sku, unit_price) = if existing.booking_type == BOOKING_TYPE_CONFERENCE_HALL {
            let hall_id = Self::ensure_conference_hall_item_tx(&mut tx, &bid).await?;
            (hall_id, CONFERENCE_HALL_NAME.to_string(), Some(CONFERENCE_HALL_SKU.to_string()), CONFERENCE_HALL_FLAT_RATE)
        } else {
            let iid = existing.item_id.clone()
                .ok_or_else(|| ApiError::bad_request("Booking is not linked to a room"))?;

            let room_meta: Option<(String, Option<String>, Option<f64>)> = sqlx::query_as(
                "SELECT i.name, i.sku, i.sale_price
                 FROM inventory_items i JOIN product_categories c ON c.id = i.category_id
                 WHERE i.id=? AND i.business_id=? AND i.is_active=1 AND c.department='Accommodation'",
            )
            .bind(&iid).bind(&bid).fetch_optional(&mut *tx).await.map_err(ApiError::from)?;
            let (rname, rsku, rrate) = room_meta.ok_or_else(|| ApiError::not_found("Room no longer exists"))?;

            sqlx::query("INSERT OR IGNORE INTO accommodation_rooms (id,business_id,item_id,status) VALUES (?,?,?,'ready')")
                .bind(Uuid::new_v4().to_string()).bind(&bid).bind(&iid)
                .execute(&mut *tx).await.map_err(ApiError::from)?;

            let cur_status: String = sqlx::query_scalar(
                "SELECT status FROM accommodation_rooms WHERE business_id=? AND item_id=?",
            )
            .bind(&bid).bind(&iid).fetch_one(&mut *tx).await.map_err(ApiError::from)?;

            if cur_status == STATUS_OCCUPIED {
                return Err(ApiError::conflict(format!(
                    "{} is already Occupied — mark key returned & Ready before checking in this reservation.",
                    rname
                )));
            }
            if cur_status == STATUS_READYING {
                return Err(ApiError::conflict(format!(
                    "{} is still Readying (housekeeping) — confirm Ready before checking in {}.",
                    rname, existing.customer_name
                )));
            }
            let per_night = if existing.nights > 0 && existing.rate_kes > 0.0 {
                round_money(existing.rate_kes / existing.nights as f64)
            } else {
                round_money(rrate.unwrap_or(0.0))
            };
            (iid, rname, rsku, per_night)
        };

        let qty = existing.nights.max(1);
        let line_total = round_money(unit_price * qty as f64);
        let order_id = Uuid::new_v4().to_string();
        let order_label = format!("{} — {}", item_name, existing.customer_name);

        sqlx::query(
            "INSERT INTO pos_orders
             (id,business_id,table_id,table_name,guest_count,cashier_id,customer_name,customer_phone,status,total_amount,discount,notes)
             VALUES (?,?,NULL,?,?,?,?,?,'open',?,0,?)",
        )
        .bind(&order_id)
        .bind(&bid)
        .bind(&order_label)
        .bind(existing.guests_count.max(1))
        .bind(ctx.user_id.to_string())
        .bind(&existing.customer_name)
        .bind(&existing.customer_phone)
        .bind(line_total)
        .bind(&existing.notes)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        sqlx::query(
            "INSERT INTO pos_order_items (id,order_id,item_id,name,sku,quantity,unit_price,discount,status,notes)
             VALUES (?,?,?,?,?,?,?,0,'new',?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&order_id)
        .bind(&item_id)
        .bind(&item_name)
        .bind(&item_sku)
        .bind(qty)
        .bind(unit_price)
        .bind(format!("Booking {} ({})", existing.booking_date, existing.source.to_uppercase()))
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        if existing.booking_type == BOOKING_TYPE_ROOM {
            sqlx::query(
                "UPDATE accommodation_rooms
                 SET status='occupied', current_order_id=?, occupied_at=datetime('now'), readying_at=NULL, updated_at=datetime('now')
                 WHERE item_id=? AND business_id=?",
            )
            .bind(&order_id)
            .bind(&item_id)
            .bind(&bid)
            .execute(&mut *tx)
            .await
            .map_err(ApiError::from)?;
        }

        sqlx::query(
            "UPDATE bookings
             SET status='checked_in', order_id=?, item_id=?, is_read=1, updated_at=datetime('now')
             WHERE id=? AND business_id=?",
        )
        .bind(&order_id)
        .bind(&item_id)
        .bind(id)
        .bind(&bid)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        smeazy_common::audit::audit_tx(
            &mut tx,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "booking.check_in",
                "booking",
                format!(
                    "Checked in {} booking for {} (KES {:.2}) → opened POS order",
                    item_name, existing.customer_name, line_total
                ),
            )
            .actor(ctx.user_id.to_string())
            .entity(id, &item_name)
            .meta(&serde_json::json!({ "order_id": order_id, "booking_type": existing.booking_type, "rate_kes": line_total })),
        )
        .await
        .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        let updated = self.get_booking(&bid, id).await?;
        Ok(CheckInBookingResponse { booking: updated, order_id })
    }

    pub async fn acknowledge_booking(&self, ctx: &TenantContext, id: &str) -> Result<BookingPublic, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let existing = self.get_booking(&bid, id).await?;
        let next_status = if existing.status == "pending" { "confirmed" } else { existing.status.as_str() };
        sqlx::query("UPDATE bookings SET is_read=1, status=?, updated_at=datetime('now') WHERE id=? AND business_id=?")
            .bind(next_status)
            .bind(id)
            .bind(&bid)
            .execute(&self.db)
            .await
            .map_err(ApiError::from)?;

        smeazy_common::audit::audit(
            &self.db,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "booking.acknowledge",
                "booking",
                format!("Acknowledged {} booking for {} ({})", existing.space_name, existing.customer_name, existing.booking_date),
            )
            .actor(ctx.user_id.to_string())
            .entity(id, &existing.space_name),
        ).await;

        self.get_booking(&bid, id).await
    }

    pub async fn acknowledge_all_bookings(&self, ctx: &TenantContext) -> Result<u64, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let res = sqlx::query(
            "UPDATE bookings SET is_read=1, updated_at=datetime('now') WHERE business_id=? AND is_read=0",
        )
        .bind(&bid)
        .execute(&self.db)
        .await
        .map_err(ApiError::from)?;
        let count = res.rows_affected();
        if count > 0 {
            smeazy_common::audit::audit(
                &self.db,
                smeazy_common::audit::AuditEntry::new(
                    &bid,
                    "booking.acknowledge",
                    "booking",
                    format!("Marked {} new web booking notification(s) as read", count),
                )
                .actor(ctx.user_id.to_string()),
            ).await;
        }
        Ok(count)
    }

    pub async fn cancel_booking(&self, ctx: &TenantContext, id: &str) -> Result<BookingPublic, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let existing = self.get_booking(&bid, id).await?;
        let mut tx = self.db.begin().await.map_err(ApiError::from)?;

        sqlx::query(
            "UPDATE bookings SET status='cancelled', is_read=1, updated_at=datetime('now') WHERE id=? AND business_id=?",
        )
        .bind(id)
        .bind(&bid)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        // If this booking was checked into a room and linked to an open order, free the room back to Ready
        if existing.booking_type == BOOKING_TYPE_ROOM {
            if let (Some(ref iid), Some(ref oid)) = (&existing.item_id, &existing.order_id) {
                let _ = sqlx::query(
                    "UPDATE accommodation_rooms
                     SET status='ready', current_order_id=NULL, occupied_at=NULL, readying_at=NULL, updated_at=datetime('now')
                     WHERE business_id=? AND item_id=? AND current_order_id=?",
                )
                .bind(&bid)
                .bind(iid)
                .bind(oid)
                .execute(&mut *tx)
                .await;
            }
        }

        smeazy_common::audit::audit_tx(
            &mut tx,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "booking.cancel",
                "booking",
                format!("Cancelled {} booking for {} ({})", existing.space_name, existing.customer_name, existing.booking_date),
            )
            .actor(ctx.user_id.to_string())
            .entity(id, &existing.space_name),
        )
        .await
        .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        self.get_booking(&bid, id).await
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

        // Double-booking an already occupied room must fail with 409 CONFLICT
        let double_err = svc.set_occupied(&admin, &room.item_id, Some("Second guest")).await.unwrap_err();
        assert_eq!(double_err.code, "CONFLICT");

        // Adding occupied room to another POS order must fail with 409 CONFLICT
        let order_conflict = svc.validate_space_available_for_order(&bid, &room.item_id, "order-other").await.unwrap_err();
        assert_eq!(order_conflict.code, "CONFLICT");

        // Cannot delete an occupied room
        let del_err = svc.delete_room(&admin, &room.item_id).await.unwrap_err();
        assert_eq!(del_err.code, "BAD_REQUEST");

        // Key returned -> readying (still blocked from booking until housekeeping confirms Ready)
        let readying = svc.set_readying(&admin, &room.item_id, Some("Key dropped at desk")).await.unwrap();
        assert_eq!(readying.status, STATUS_READYING);
        assert!(readying.readying_at.is_some());
        assert_eq!(fx.audit_count("accommodation.key_returned").await, 1);

        let readying_err = svc.validate_space_available_for_order(&bid, &room.item_id, "order-next").await.unwrap_err();
        assert_eq!(readying_err.code, "CONFLICT");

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

    #[tokio::test]
    async fn bookings_conference_hall_rooms_double_booking_and_checkin() {
        let fx = TestFixture::new().await;
        let svc = AccommodationService::new(fx.db.clone());
        let bid = fx.business_id.to_string();
        let admin = fx.admin_ctx();

        // 1. Conference Hall booking at flat rate KES 3,000
        let ch = svc.create_booking(&admin, CreateBookingReq {
            booking_type: BOOKING_TYPE_CONFERENCE_HALL.into(),
            item_id: None,
            booking_date: "2026-12-20".into(),
            nights: Some(1),
            customer_name: "Adira Corporate Retreat".into(),
            customer_phone: Some("254712345678".into()),
            customer_email: Some("events@adira.co.ke".into()),
            guests_count: Some(40),
            notes: Some("Projector needed".into()),
            status: None,
        }).await.unwrap();

        assert_eq!(ch.space_name, CONFERENCE_HALL_NAME);
        assert!((ch.rate_kes - 3000.0).abs() < 0.001);
        assert_eq!(ch.end_date, "2026-12-20");

        // Double-booking Conference Hall on same date fails with CONFLICT
        let dup_ch = svc.create_booking(&admin, CreateBookingReq {
            booking_type: BOOKING_TYPE_CONFERENCE_HALL.into(),
            item_id: None,
            booking_date: "2026-12-20".into(),
            nights: Some(1),
            customer_name: "Another Group".into(),
            customer_phone: None,
            customer_email: None,
            guests_count: None,
            notes: None,
            status: None,
        }).await.unwrap_err();
        assert_eq!(dup_ch.code, "CONFLICT");

        // Check in Conference Hall -> creates open POS order for KES 3,000
        let ch_in = svc.check_in_booking(&admin, &ch.id).await.unwrap();
        assert_eq!(ch_in.booking.status, "checked_in");
        assert_eq!(ch_in.booking.order_id.as_deref(), Some(ch_in.order_id.as_str()));
        let order_total: f64 = sqlx::query_scalar("SELECT total_amount FROM pos_orders WHERE id=?")
            .bind(&ch_in.order_id).fetch_one(&fx.db).await.unwrap();
        assert!((order_total - 3000.0).abs() < 0.001);

        // 2. Room booking + date overlap protection + check-in marks room Occupied
        let room = svc.create_room(&admin, CreateRoomReq {
            name: "Suite 2".into(),
            sku: Some("RM-202".into()),
            nightly_rate: 6000.0,
            description: None,
            notes: None,
        }).await.unwrap();

        let rb = svc.create_booking(&admin, CreateBookingReq {
            booking_type: BOOKING_TYPE_ROOM.into(),
            item_id: Some(room.item_id.clone()),
            booking_date: "2026-12-22".into(),
            nights: Some(2), // 22nd & 23rd
            customer_name: "Grace Wanjiku".into(),
            customer_phone: Some("254700112233".into()),
            customer_email: None,
            guests_count: Some(2),
            notes: None,
            status: None,
        }).await.unwrap();
        assert_eq!(rb.end_date, "2026-12-23");
        assert!((rb.rate_kes - 12000.0).abs() < 0.001);

        // Overlapping booking starting on 23rd fails
        let overlap = svc.create_booking(&admin, CreateBookingReq {
            booking_type: BOOKING_TYPE_ROOM.into(),
            item_id: Some(room.item_id.clone()),
            booking_date: "2026-12-23".into(),
            nights: Some(1),
            customer_name: "Peter Otieno".into(),
            customer_phone: None,
            customer_email: None,
            guests_count: None,
            notes: None,
            status: None,
        }).await.unwrap_err();
        assert_eq!(overlap.code, "CONFLICT");

        // Availability calendar reports both 2026-12-22 and 2026-12-23
        let avail = svc.get_availability(&bid, AvailabilityQuery {
            booking_type: BOOKING_TYPE_ROOM.into(),
            item_id: Some(room.item_id.clone()),
            month: Some("2026-12".into()),
        }).await.unwrap();
        assert_eq!(avail.booked_dates, vec!["2026-12-22".to_string(), "2026-12-23".to_string()]);

        // Check-in room booking marks room Occupied & prevents another order from double-booking it,
        // while allowing adding an extra night on the SAME order!
        let checked = svc.check_in_booking(&admin, &rb.id).await.unwrap();
        let room_after = svc.fetch_room_by_item_id(&bid, &room.item_id).await.unwrap();
        assert_eq!(room_after.status, STATUS_OCCUPIED);
        assert!(svc.validate_space_available_for_order(&bid, &room.item_id, &checked.order_id).await.is_ok());
        assert_eq!(
            svc.validate_space_available_for_order(&bid, &room.item_id, "different-order-id").await.unwrap_err().code,
            "CONFLICT"
        );

        // 3. Simulated remote web booking (source='web', is_read=0) raises unread notification count
        let web_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO bookings (id,business_id,booking_type,item_id,space_name,booking_date,end_date,nights,rate_kes,customer_name,status,source,is_read)
             VALUES (?,?,'room',?,?,'2026-12-28','2026-12-28',1,6000.0,'Web Visitor','pending','web',0)",
        )
        .bind(&web_id).bind(&bid).bind(&room.item_id).bind(&room.room_name)
        .execute(&fx.db).await.unwrap();

        assert_eq!(svc.unread_bookings_count(&bid).await.unwrap(), 1);
        let acked = svc.acknowledge_booking(&admin, &web_id).await.unwrap();
        assert_eq!(acked.is_read, 1);
        assert_eq!(acked.status, "confirmed");
        assert_eq!(svc.unread_bookings_count(&bid).await.unwrap(), 0);
    }
}
