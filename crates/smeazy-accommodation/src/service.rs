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

    fn normalize_booking_type(raw: &str) -> Result<&'static str, ApiError> {
        match raw.trim().to_lowercase().as_str() {
            "room" => Ok(BOOKING_TYPE_ROOM),
            "venue" | "event_venue" | "conference_hall" => Ok(BOOKING_TYPE_CONFERENCE_HALL),
            _ => Err(ApiError::bad_request("booking_type must be 'room' or 'venue'")),
        }
    }

    fn normalize_pricing_unit(raw: Option<&str>) -> Result<String, ApiError> {
        let u = raw.unwrap_or("FULL_DAY").trim().to_uppercase();
        if !VALID_PRICING_UNITS.contains(&u.as_str()) {
            return Err(ApiError::bad_request(format!(
                "Invalid pricing_unit '{}' — expected HOURLY, HALF_DAY, FULL_DAY, or PER_EVENT",
                u
            )));
        }
        Ok(u)
    }

    fn normalize_venue_status(raw: &str) -> Result<String, ApiError> {
        let s = raw.trim().to_uppercase();
        if !VALID_VENUE_STATUSES.contains(&s.as_str()) {
            return Err(ApiError::bad_request(format!(
                "Invalid venue status '{}' — expected READY, BOOKED, READYING, or MAINTENANCE",
                s
            )));
        }
        Ok(s)
    }

    fn unit_of_measure_for_pricing_unit(pricing_unit: &str) -> &'static str {
        match pricing_unit {
            "HOURLY" => "hour",
            "HALF_DAY" => "half-day",
            "PER_EVENT" => "event",
            _ => "day",
        }
    }

    fn parse_amenities(raw: &str) -> Vec<String> {
        let t = raw.trim();
        if t.is_empty() {
            return Vec::new();
        }
        if let Ok(v) = serde_json::from_str::<Vec<String>>(t) {
            return v
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
        }
        t.split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    }

    fn next_11am_after(from: DateTime<Local>) -> DateTime<Local> {
        let today_11 = Local
            .from_local_datetime(&from.date_naive().and_time(NaiveTime::from_hms_opt(11, 0, 0).unwrap()))
            .single()
            .unwrap_or(from);
        if today_11 > from { today_11 } else { today_11 + Duration::days(1) }
    }

    /// Ensure the system-managed `Accommodation` category exists for this business.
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

    /// Ensure the system-managed `Events & Venues` (`department = 'Events'`) category exists.
    pub async fn ensure_events_category_tx(
        tx: &mut Transaction<'_, Sqlite>,
        business_id: &str,
    ) -> Result<String, ApiError> {
        let existing_cat: Option<String> = sqlx::query_scalar(
            "SELECT id FROM product_categories
             WHERE business_id=? AND (department=? OR LOWER(name) IN ('conference & events','events & venues'))
             ORDER BY is_system DESC, is_active DESC, created_at ASC LIMIT 1",
        )
        .bind(business_id)
        .bind(EVENTS_DEPARTMENT)
        .fetch_optional(&mut **tx)
        .await
        .map_err(ApiError::from)?;

        if let Some(cid) = existing_cat {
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
            return Ok(cid);
        }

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
        Ok(cid)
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

    fn venue_row_to_public(r: EventVenueRow, today_booking: Option<ActiveBookingBrief>) -> EventVenuePublic {
        EventVenuePublic {
            id: r.id,
            business_id: r.business_id,
            item_id: r.item_id,
            name: r.name,
            code: r.code,
            description: r.description,
            capacity_pax: r.capacity_pax,
            pricing_unit: r.pricing_unit,
            rate_kes: round_money(r.rate_kes),
            deposit_pct: round_money(r.deposit_pct),
            amenities: Self::parse_amenities(&r.amenities),
            status: r.status,
            image_url: r.image_url,
            is_active: r.is_active != 0,
            sort_order: r.sort_order,
            notes: r.notes,
            created_at: r.created_at,
            updated_at: r.updated_at,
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

    async fn fetch_today_venue_bookings(&self, business_id: &str) -> Result<HashMap<String, ActiveBookingBrief>, ApiError> {
        let today = Self::today_iso();
        let rows = sqlx::query_as::<_, BookingPublic>(
            "SELECT * FROM bookings
             WHERE business_id=? AND booking_type='conference_hall'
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
            if let Some(vid) = b.venue_id.or(b.item_id) {
                map.entry(vid).or_insert(ActiveBookingBrief {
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

    // ── Dynamic Event Venues CRUD (v4.0.0) ───────────────────────────────────

    async fn fetch_venue_by_id(&self, business_id: &str, venue_id: &str) -> Result<EventVenuePublic, ApiError> {
        let row = sqlx::query_as::<_, EventVenueRow>(
            "SELECT * FROM event_venues WHERE id=? AND business_id=? LIMIT 1",
        )
        .bind(venue_id)
        .bind(business_id)
        .fetch_optional(&self.db)
        .await
        .map_err(ApiError::from)?
        .ok_or_else(|| ApiError::not_found("Event venue not found"))?;
        let today_map = self.fetch_today_venue_bookings(business_id).await.unwrap_or_default();
        let tb = today_map
            .get(&row.id)
            .or_else(|| row.item_id.as_ref().and_then(|iid| today_map.get(iid)))
            .cloned();
        Ok(Self::venue_row_to_public(row, tb))
    }

    pub async fn list_venues(
        &self,
        business_id: &str,
        filter: VenuesFilter,
    ) -> Result<Vec<EventVenuePublic>, ApiError> {
        let include_inactive = if filter.include_inactive.unwrap_or(false) { 1i64 } else { 0i64 };
        let status_filter = filter
            .status
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_uppercase());

        let rows = sqlx::query_as::<_, EventVenueRow>(
            "SELECT * FROM event_venues
             WHERE business_id=?
               AND (? = 1 OR is_active = 1)
               AND (? IS NULL OR status = ?)
             ORDER BY sort_order ASC, name ASC",
        )
        .bind(business_id)
        .bind(include_inactive)
        .bind(&status_filter)
        .bind(&status_filter)
        .fetch_all(&self.db)
        .await
        .map_err(ApiError::from)?;

        let today_map = self.fetch_today_venue_bookings(business_id).await.unwrap_or_default();
        Ok(rows
            .into_iter()
            .map(|r| {
                let tb = today_map
                    .get(&r.id)
                    .or_else(|| r.item_id.as_ref().and_then(|iid| today_map.get(iid)))
                    .cloned();
                Self::venue_row_to_public(r, tb)
            })
            .collect())
    }

    pub async fn create_venue(
        &self,
        ctx: &TenantContext,
        req: CreateVenueReq,
    ) -> Result<EventVenuePublic, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let name = req.name.trim().to_string();
        if name.is_empty() {
            return Err(ApiError::bad_request("Venue name is required"));
        }
        if !req.rate_kes.is_finite() || req.rate_kes < 0.0 {
            return Err(ApiError::bad_request("Venue rate must be 0 or greater"));
        }
        let rate = round_money(req.rate_kes);
        let capacity = req.capacity_pax.unwrap_or(50);
        if capacity < 1 {
            return Err(ApiError::bad_request("Venue capacity must be at least 1 guest"));
        }
        let pricing_unit = Self::normalize_pricing_unit(req.pricing_unit.as_deref())?;
        let status = match req.status.as_deref() {
            Some(s) if !s.trim().is_empty() => Self::normalize_venue_status(s)?,
            _ => VENUE_STATUS_READY.to_string(),
        };
        let deposit_pct = req.deposit_pct.unwrap_or(0.0);
        if !deposit_pct.is_finite() || !(0.0..=100.0).contains(&deposit_pct) {
            return Err(ApiError::bad_request("Deposit percentage must be between 0 and 100"));
        }

        let venue_id = Uuid::new_v4().to_string();
        let item_id = Uuid::new_v4().to_string();
        let code = req
            .code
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
                let short = &venue_id[..4].to_uppercase();
                if slug.is_empty() { format!("VEN-{short}") } else { format!("VEN-{slug}-{short}") }
            });

        let desc = req.description.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let image_url = req.image_url.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let notes = req.notes.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let amenities_vec: Vec<String> = req
            .amenities
            .unwrap_or_default()
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let amenities_json = serde_json::to_string(&amenities_vec).unwrap_or_else(|_| "[]".into());
        let sort_order = req.sort_order.unwrap_or(0);

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        let dup_code: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM event_venues WHERE business_id=? AND LOWER(code)=LOWER(?) AND is_active=1)",
        )
        .bind(&bid)
        .bind(&code)
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::from)?;
        if dup_code {
            return Err(ApiError::conflict(format!("An active event venue with code '{}' already exists", code)));
        }

        let cat_id = Self::ensure_events_category_tx(&mut tx, &bid).await?;
        let uom = Self::unit_of_measure_for_pricing_unit(&pricing_unit);

        sqlx::query(
            "INSERT INTO inventory_items
             (id,business_id,category_id,sku,name,description,item_type,quantity_on_hand,reorder_level,unit_of_measure,cost_price,sale_price,track_inventory,is_active,is_assembled,production_type)
             VALUES (?,?,?,?,?,?,'product',0,0,?,0,?,0,1,0,'one_step')",
        )
        .bind(&item_id)
        .bind(&bid)
        .bind(&cat_id)
        .bind(&code)
        .bind(&name)
        .bind(&desc)
        .bind(uom)
        .bind(rate)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        sqlx::query(
            "INSERT INTO event_venues
             (id,business_id,item_id,name,code,description,capacity_pax,pricing_unit,rate_kes,deposit_pct,amenities,status,image_url,is_active,sort_order,notes)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)",
        )
        .bind(&venue_id)
        .bind(&bid)
        .bind(&item_id)
        .bind(&name)
        .bind(&code)
        .bind(&desc)
        .bind(capacity)
        .bind(&pricing_unit)
        .bind(rate)
        .bind(round_money(deposit_pct))
        .bind(&amenities_json)
        .bind(&status)
        .bind(&image_url)
        .bind(sort_order)
        .bind(&notes)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        smeazy_common::audit::audit_tx(
            &mut tx,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "venue.create",
                "venue",
                format!(
                    "Created event venue '{}' ({}, {} pax) at KES {:.2} ({})",
                    name, code, capacity, rate, pricing_unit
                ),
            )
            .actor(ctx.user_id.to_string())
            .entity(&venue_id, &name)
            .meta(&serde_json::json!({
                "code": code,
                "capacity_pax": capacity,
                "pricing_unit": pricing_unit,
                "rate_kes": rate,
                "deposit_pct": round_money(deposit_pct),
                "amenities": amenities_vec,
                "status": status,
            })),
        )
        .await
        .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        self.fetch_venue_by_id(&bid, &venue_id).await
    }

    pub async fn update_venue(
        &self,
        ctx: &TenantContext,
        venue_id: &str,
        req: UpdateVenueReq,
    ) -> Result<EventVenuePublic, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let existing = self.fetch_venue_by_id(&bid, venue_id).await?;

        let new_name = match req.name {
            Some(raw) => {
                let t = raw.trim().to_string();
                if t.is_empty() { return Err(ApiError::bad_request("Venue name cannot be empty")); }
                t
            }
            None => existing.name.clone(),
        };
        let new_code = match req.code {
            Some(raw) => {
                let t = raw.trim().to_uppercase();
                if t.is_empty() { return Err(ApiError::bad_request("Venue code cannot be empty")); }
                t
            }
            None => existing.code.clone(),
        };
        let new_capacity = req.capacity_pax.unwrap_or(existing.capacity_pax);
        if new_capacity < 1 {
            return Err(ApiError::bad_request("Venue capacity must be at least 1 guest"));
        }
        let new_pricing_unit = match req.pricing_unit.as_deref() {
            Some(u) => Self::normalize_pricing_unit(Some(u))?,
            None => existing.pricing_unit.clone(),
        };
        let new_rate = match req.rate_kes {
            Some(r) => {
                if !r.is_finite() || r < 0.0 {
                    return Err(ApiError::bad_request("Venue rate must be 0 or greater"));
                }
                round_money(r)
            }
            None => existing.rate_kes,
        };
        let new_deposit = match req.deposit_pct {
            Some(d) => {
                if !d.is_finite() || !(0.0..=100.0).contains(&d) {
                    return Err(ApiError::bad_request("Deposit percentage must be between 0 and 100"));
                }
                round_money(d)
            }
            None => existing.deposit_pct,
        };
        let new_amenities = req.amenities.map(|list| {
            list.into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
        }).unwrap_or_else(|| existing.amenities.clone());
        let amenities_json = serde_json::to_string(&new_amenities).unwrap_or_else(|_| "[]".into());
        let new_desc = req.description.or_else(|| existing.description.clone());
        let new_image = req.image_url.or_else(|| existing.image_url.clone());
        let new_active = req.is_active.unwrap_or(existing.is_active);
        let new_sort = req.sort_order.unwrap_or(existing.sort_order);
        let new_notes = req.notes.or_else(|| existing.notes.clone());

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        if new_active {
            let dup: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM event_venues WHERE business_id=? AND LOWER(code)=LOWER(?) AND id<>? AND is_active=1)",
            )
            .bind(&bid)
            .bind(&new_code)
            .bind(venue_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(ApiError::from)?;
            if dup {
                return Err(ApiError::conflict(format!("Another active venue already uses code '{}'", new_code)));
            }
        }

        sqlx::query(
            "UPDATE event_venues
             SET name=?, code=?, description=?, capacity_pax=?, pricing_unit=?, rate_kes=?,
                 deposit_pct=?, amenities=?, image_url=?, is_active=?, sort_order=?, notes=?,
                 updated_at=datetime('now')
             WHERE id=? AND business_id=?",
        )
        .bind(&new_name)
        .bind(&new_code)
        .bind(&new_desc)
        .bind(new_capacity)
        .bind(&new_pricing_unit)
        .bind(new_rate)
        .bind(new_deposit)
        .bind(&amenities_json)
        .bind(&new_image)
        .bind(if new_active { 1i64 } else { 0i64 })
        .bind(new_sort)
        .bind(&new_notes)
        .bind(venue_id)
        .bind(&bid)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        if let Some(ref iid) = existing.item_id {
            let uom = Self::unit_of_measure_for_pricing_unit(&new_pricing_unit);
            let _ = sqlx::query(
                "UPDATE inventory_items
                 SET name=?, sku=?, description=?, sale_price=?, unit_of_measure=?,
                     track_inventory=0, quantity_on_hand=0, is_active=?, updated_at=datetime('now')
                 WHERE id=? AND business_id=?",
            )
            .bind(&new_name)
            .bind(&new_code)
            .bind(&new_desc)
            .bind(new_rate)
            .bind(uom)
            .bind(if new_active { 1i64 } else { 0i64 })
            .bind(iid)
            .bind(&bid)
            .execute(&mut *tx)
            .await;
        }

        smeazy_common::audit::audit_tx(
            &mut tx,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "venue.update",
                "venue",
                format!(
                    "Updated event venue '{}' ({} -> {} pax, KES {:.2} -> {:.2} {})",
                    new_name, existing.capacity_pax, new_capacity, existing.rate_kes, new_rate, new_pricing_unit
                ),
            )
            .actor(ctx.user_id.to_string())
            .entity(venue_id, &new_name)
            .meta(&serde_json::json!({
                "before": {
                    "name": existing.name,
                    "code": existing.code,
                    "capacity_pax": existing.capacity_pax,
                    "pricing_unit": existing.pricing_unit,
                    "rate_kes": existing.rate_kes,
                    "is_active": existing.is_active,
                },
                "after": {
                    "name": new_name,
                    "code": new_code,
                    "capacity_pax": new_capacity,
                    "pricing_unit": new_pricing_unit,
                    "rate_kes": new_rate,
                    "is_active": new_active,
                }
            })),
        )
        .await
        .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        self.fetch_venue_by_id(&bid, venue_id).await
    }

    pub async fn set_venue_status(
        &self,
        ctx: &TenantContext,
        venue_id: &str,
        req: SetVenueStatusReq,
    ) -> Result<EventVenuePublic, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let existing = self.fetch_venue_by_id(&bid, venue_id).await?;
        let next_status = Self::normalize_venue_status(&req.status)?;
        let clean_notes = req.notes.as_deref().map(str::trim).filter(|s| !s.is_empty());

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        sqlx::query(
            "UPDATE event_venues
             SET status=?, notes=COALESCE(?, notes), updated_at=datetime('now')
             WHERE id=? AND business_id=?",
        )
        .bind(&next_status)
        .bind(clean_notes)
        .bind(venue_id)
        .bind(&bid)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::from)?;

        if next_status == VENUE_STATUS_READY || next_status == VENUE_STATUS_READYING {
            let today = Self::today_iso();
            let _ = sqlx::query(
                "UPDATE bookings SET status='completed', updated_at=datetime('now')
                 WHERE business_id=? AND venue_id=? AND status='checked_in' AND booking_date <= ? AND end_date >= ?",
            )
            .bind(&bid)
            .bind(venue_id)
            .bind(&today)
            .bind(&today)
            .execute(&mut *tx)
            .await;
        }

        smeazy_common::audit::audit_tx(
            &mut tx,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "venue.status_change",
                "venue",
                format!(
                    "{} status changed {} -> {}{}",
                    existing.name,
                    existing.status,
                    next_status,
                    clean_notes.map(|n| format!(" — {n}")).unwrap_or_default()
                ),
            )
            .actor(ctx.user_id.to_string())
            .entity(venue_id, &existing.name)
            .meta(&serde_json::json!({ "old_status": existing.status, "new_status": next_status })),
        )
        .await
        .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        self.fetch_venue_by_id(&bid, venue_id).await
    }

    /// Soft-delete / deactivate a venue if referenced by historical bookings (so past records stay intact).
    pub async fn delete_venue(&self, ctx: &TenantContext, venue_id: &str) -> Result<(), ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let existing = self.fetch_venue_by_id(&bid, venue_id).await?;

        let has_checked_in: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM bookings WHERE business_id=? AND venue_id=? AND status='checked_in')",
        )
        .bind(&bid)
        .bind(venue_id)
        .fetch_one(&self.db)
        .await
        .map_err(ApiError::from)?;
        if has_checked_in {
            return Err(ApiError::bad_request("Cannot remove a venue with an active checked-in event — complete or cancel the booking first"));
        }

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        // Always soft-deactivate to guarantee historical booking snapshots & POS order items remain intact
        sqlx::query("UPDATE event_venues SET is_active=0, updated_at=datetime('now') WHERE id=? AND business_id=?")
            .bind(venue_id)
            .bind(&bid)
            .execute(&mut *tx)
            .await
            .map_err(ApiError::from)?;

        if let Some(ref iid) = existing.item_id {
            let _ = sqlx::query("UPDATE inventory_items SET is_active=0, updated_at=datetime('now') WHERE id=? AND business_id=?")
                .bind(iid)
                .bind(&bid)
                .execute(&mut *tx)
                .await;
        }

        smeazy_common::audit::audit_tx(
            &mut tx,
            smeazy_common::audit::AuditEntry::new(
                &bid,
                "venue.delete",
                "venue",
                format!("Deactivated event venue '{}' ({})", existing.name, existing.code),
            )
            .actor(ctx.user_id.to_string())
            .entity(venue_id, &existing.name),
        )
        .await
        .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        Ok(())
    }

    // ── Accommodation Rooms CRUD & Lifecycle ─────────────────────────────────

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
                format!("Updated room '{}' (rate KES {:.2}/night)", label, new_rate.unwrap_or(existing.nightly_rate)),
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
    /// Prevents double-booking Accommodation Rooms AND Dynamic Event Venues on the same date/order.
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

        let Some((item_name, _item_sku, dept)) = meta else {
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

        // 2. Dynamic Event Venue check (scoped per-venue by item_id / venue_id!)
        if dept.as_deref() == Some(EVENTS_DEPARTMENT) {
            let venue_row: Option<(String, String)> = sqlx::query_as(
                "SELECT id, status FROM event_venues WHERE business_id=? AND item_id=? AND is_active=1 LIMIT 1",
            )
            .bind(business_id)
            .bind(item_id)
            .fetch_optional(&self.db)
            .await
            .map_err(ApiError::from)?;

            if let Some((vid, vstatus)) = venue_row {
                if vstatus == VENUE_STATUS_MAINTENANCE {
                    return Err(ApiError::conflict(format!(
                        "{} is currently under Maintenance — set it Ready in Venues Manager first.",
                        item_name
                    )));
                }
                let conflicting_venue: Option<(String, String)> = sqlx::query_as(
                    "SELECT customer_name, booking_date FROM bookings
                     WHERE business_id=? AND booking_type='conference_hall'
                       AND (venue_id=? OR item_id=?)
                       AND status IN ('pending','confirmed','checked_in')
                       AND booking_date <= ? AND end_date >= ?
                       AND COALESCE(order_id, '') <> ?
                     LIMIT 1",
                )
                .bind(business_id)
                .bind(&vid)
                .bind(item_id)
                .bind(&today)
                .bind(&today)
                .bind(order_id)
                .fetch_optional(&self.db)
                .await
                .map_err(ApiError::from)?;

                if let Some((cust, bdate)) = conflicting_venue {
                    return Err(ApiError::conflict(format!(
                        "{} is already booked on {} for {} — cannot double-book.",
                        item_name, bdate, cust
                    )));
                }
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

        let Some((item_name, _item_sku, sale_price, dept)) = meta else {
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

            let total_nights: i64 = sqlx::query_scalar(
                "SELECT COALESCE(SUM(quantity), 1) FROM pos_order_items WHERE order_id=? AND item_id=?",
            )
            .bind(order_id)
            .bind(item_id)
            .fetch_one(&self.db)
            .await
            .unwrap_or(1)
            .max(1);
            let end_iso = Self::compute_end_date(Self::today_date(), total_nights).format("%Y-%m-%d").to_string();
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

        if dept.as_deref() == Some(EVENTS_DEPARTMENT) {
            let venue_info: Option<(String, String, f64)> = sqlx::query_as(
                "SELECT id, pricing_unit, rate_kes FROM event_venues WHERE business_id=? AND item_id=? AND is_active=1 LIMIT 1",
            )
            .bind(business_id)
            .bind(item_id)
            .fetch_optional(&self.db)
            .await
            .map_err(ApiError::from)?;

            let (venue_id, pricing_unit, unit_rate) = match venue_info {
                Some((vid, pu, rk)) => (Some(vid), Some(pu), rk),
                None => (None, Some("FULL_DAY".to_string()), sale_price.unwrap_or(0.0)),
            };

            let qty: i64 = sqlx::query_scalar(
                "SELECT COALESCE(SUM(quantity), 1) FROM pos_order_items WHERE order_id=? AND item_id=?",
            )
            .bind(order_id)
            .bind(item_id)
            .fetch_one(&self.db)
            .await
            .unwrap_or(1)
            .max(1);
            let days_span = if pricing_unit.as_deref() == Some("HOURLY") || pricing_unit.as_deref() == Some("HALF_DAY") {
                1
            } else {
                qty
            };
            let end_iso = Self::compute_end_date(Self::today_date(), days_span).format("%Y-%m-%d").to_string();
            let rate = round_money(unit_rate * qty as f64);

            let existing_booking: Option<String> = sqlx::query_scalar(
                "SELECT id FROM bookings WHERE business_id=? AND booking_type='conference_hall' AND item_id=? AND order_id=? AND status='checked_in' LIMIT 1",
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
                .bind(qty)
                .bind(&end_iso)
                .bind(rate)
                .bind(&bid_row)
                .execute(&self.db)
                .await;
            } else {
                let _ = sqlx::query(
                    "INSERT INTO bookings
                     (id,business_id,booking_type,item_id,venue_id,space_name,venue_name_snapshot,pricing_unit,booking_date,end_date,nights,rate_kes,customer_name,customer_phone,guests_count,notes,status,source,is_read,order_id)
                     VALUES (?,?,'conference_hall',?,?,?,?,?,?,?,?,?,?,?,1,?,'checked_in','pos',1,?)",
                )
                .bind(Uuid::new_v4().to_string())
                .bind(business_id)
                .bind(item_id)
                .bind(&venue_id)
                .bind(&item_name)
                .bind(&item_name)
                .bind(&pricing_unit)
                .bind(&today)
                .bind(&end_iso)
                .bind(qty)
                .bind(rate)
                .bind(&guest_name)
                .bind(&guest_phone)
                .bind(POS_WALKIN_MARKER)
                .bind(order_id)
                .execute(&self.db)
                .await;

                if let Some(ref vid) = venue_id {
                    let _ = sqlx::query("UPDATE event_venues SET status='BOOKED', updated_at=datetime('now') WHERE id=? AND business_id=?")
                        .bind(vid)
                        .bind(business_id)
                        .execute(&self.db)
                        .await;
                }

                smeazy_common::audit::audit(
                    &self.db,
                    smeazy_common::audit::AuditEntry::new(
                        business_id,
                        "booking.check_in",
                        "booking",
                        format!("{} booked & checked in via POS order for {}", item_name, guest_name),
                    )
                    .entity(item_id, &item_name)
                    .meta(&serde_json::json!({ "order_id": order_id, "venue_id": venue_id, "rate_kes": rate })),
                ).await;
            }
        }
        Ok(())
    }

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
            "UPDATE event_venues SET status='READY', updated_at=datetime('now')
             WHERE business_id=? AND item_id=? AND status='BOOKED'",
        )
        .bind(business_id)
        .bind(item_id)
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

        let _ = sqlx::query(
            "UPDATE event_venues SET status='READY', updated_at=datetime('now')
             WHERE business_id=? AND id IN (SELECT venue_id FROM bookings WHERE business_id=? AND order_id=? AND venue_id IS NOT NULL)",
        )
        .bind(business_id)
        .bind(business_id)
        .bind(order_id)
        .execute(&self.db)
        .await;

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

    // ── Bookings Calendar & Reservations (Rooms + Dynamic Event Venues) ──────

    async fn resolve_venue_tx(
        tx: &mut Transaction<'_, Sqlite>,
        business_id: &str,
        venue_id: Option<&str>,
        item_id: Option<&str>,
    ) -> Result<EventVenueRow, ApiError> {
        if let Some(vid) = venue_id.map(str::trim).filter(|s| !s.is_empty()) {
            return sqlx::query_as::<_, EventVenueRow>(
                "SELECT * FROM event_venues WHERE id=? AND business_id=? AND is_active=1 LIMIT 1",
            )
            .bind(vid)
            .bind(business_id)
            .fetch_optional(&mut **tx)
            .await
            .map_err(ApiError::from)?
            .ok_or_else(|| ApiError::not_found("Selected event venue not found or inactive"));
        }
        if let Some(iid) = item_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(v) = sqlx::query_as::<_, EventVenueRow>(
                "SELECT * FROM event_venues WHERE item_id=? AND business_id=? AND is_active=1 LIMIT 1",
            )
            .bind(iid)
            .bind(business_id)
            .fetch_optional(&mut **tx)
            .await
            .map_err(ApiError::from)?
            {
                return Ok(v);
            }
        }
        Err(ApiError::bad_request(
            "Please select an Event Venue (create venues in Bookings -> Venues Manager first)",
        ))
    }

    async fn assert_booking_available_tx(
        tx: &mut Transaction<'_, Sqlite>,
        business_id: &str,
        booking_type: &str,
        item_id: Option<&str>,
        venue_id: Option<&str>,
        start_iso: &str,
        end_iso: &str,
        exclude_booking_id: Option<&str>,
    ) -> Result<(), ApiError> {
        let excl = exclude_booking_id.unwrap_or("");
        if booking_type == BOOKING_TYPE_CONFERENCE_HALL {
            let vid = venue_id.ok_or_else(|| ApiError::bad_request("Please select an event venue"))?;
            let conflict: Option<(String, String, String, String)> = sqlx::query_as(
                "SELECT COALESCE(venue_name_snapshot, space_name), customer_name, booking_date, end_date
                 FROM bookings
                 WHERE business_id=? AND booking_type='conference_hall'
                   AND (venue_id=? OR (? IS NOT NULL AND item_id=?))
                   AND status IN ('pending','confirmed','checked_in')
                   AND id <> ?
                   AND booking_date <= ? AND end_date >= ?
                 LIMIT 1",
            )
            .bind(business_id)
            .bind(vid)
            .bind(item_id)
            .bind(item_id)
            .bind(excl)
            .bind(end_iso)
            .bind(start_iso)
            .fetch_optional(&mut **tx)
            .await
            .map_err(ApiError::from)?;

            if let Some((vname, cust, bdate, edate)) = conflict {
                let range = if bdate == edate { bdate } else { format!("{bdate} to {edate}") };
                return Err(ApiError::conflict(format!(
                    "{} is already booked on {} by {} — choose another venue or date.",
                    vname, range, cust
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
        let venues = self
            .list_venues(business_id, VenuesFilter { status: None, include_inactive: Some(false) })
            .await?;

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
        let btype = match filter.booking_type.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(raw) => Some(Self::normalize_booking_type(raw)?),
            None => None,
        };
        let venue_filter = filter.venue_id.as_deref().filter(|s| !s.trim().is_empty());
        let status = filter.status.as_deref().filter(|s| !s.trim().is_empty());

        let items = sqlx::query_as::<_, BookingPublic>(
            "SELECT * FROM bookings
             WHERE business_id=?
               AND (? IS NULL OR booking_type=?)
               AND (? IS NULL OR venue_id=?)
               AND (? IS NULL OR status=?)
               AND (? = 1 OR status <> 'cancelled' OR ? IS NOT NULL)
               AND (? IS NULL OR end_date >= ?)
               AND (? IS NULL OR booking_date <= ?)
             ORDER BY is_read ASC, booking_date ASC, created_at DESC",
        )
        .bind(business_id)
        .bind(btype).bind(btype)
        .bind(venue_filter).bind(venue_filter)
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
            venues,
        })
    }

    pub async fn get_availability(
        &self,
        business_id: &str,
        q: AvailabilityQuery,
    ) -> Result<AvailabilityResponse, ApiError> {
        let btype = Self::normalize_booking_type(&q.booking_type)?;

        let (item_id, venue_id, space_name, pricing_unit, rate_kes) = if btype == BOOKING_TYPE_CONFERENCE_HALL {
            let mut tx = self.db.begin().await.map_err(ApiError::from)?;
            let v = Self::resolve_venue_tx(&mut tx, business_id, q.venue_id.as_deref(), q.item_id.as_deref()).await?;
            tx.commit().await.map_err(ApiError::from)?;
            (v.item_id, Some(v.id), v.name, Some(v.pricing_unit), round_money(v.rate_kes))
        } else {
            let iid = q.item_id.clone().ok_or_else(|| ApiError::bad_request("item_id is required for room availability"))?;
            let room = self.fetch_room_by_item_id(business_id, &iid).await?;
            (Some(room.item_id), None, room.room_name, Some("NIGHTLY".into()), room.nightly_rate)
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
                   AND (venue_id=? OR (? IS NOT NULL AND item_id=?))
                   AND status IN ('pending','confirmed','checked_in')
                   AND booking_date <= ? AND end_date >= ?",
            )
            .bind(business_id)
            .bind(venue_id.as_deref().unwrap_or(""))
            .bind(item_id.as_deref())
            .bind(item_id.as_deref())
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
            booking_type: btype.to_string(),
            item_id,
            venue_id,
            space_name,
            pricing_unit,
            rate_kes,
            booked_dates: dates.into_iter().collect(),
        })
    }

    pub async fn create_booking(&self, ctx: &TenantContext, req: CreateBookingReq) -> Result<BookingPublic, ApiError> {
        let bid = ctx.business_id.ok_or_else(|| ApiError::forbidden("No business context"))?.to_string();
        let btype = Self::normalize_booking_type(&req.booking_type)?;
        let customer_name = req.customer_name.trim().to_string();
        if customer_name.is_empty() {
            return Err(ApiError::bad_request("Guest / Customer name is required"));
        }
        let start_date = Self::parse_iso_date(&req.booking_date)?;
        let duration_units = req.nights.unwrap_or(1);
        if duration_units < 1 || duration_units > 60 {
            return Err(ApiError::bad_request("Duration must be between 1 and 60 units"));
        }
        let start_iso = start_date.format("%Y-%m-%d").to_string();
        let guests_count = req.guests_count.unwrap_or(1).max(1);
        let status = match req.status.as_deref() {
            Some("pending") => "pending",
            _ => "confirmed",
        };
        let phone = req.customer_phone.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let email = req.customer_email.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let notes = req.notes.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);

        let mut tx = self.db.begin().await.map_err(ApiError::from)?;
        let (item_id, venue_id, space_name, pricing_unit, calculated_rate, end_iso) = if btype == BOOKING_TYPE_CONFERENCE_HALL {
            let v = Self::resolve_venue_tx(&mut tx, &bid, req.venue_id.as_deref(), req.item_id.as_deref()).await?;
            if v.status == VENUE_STATUS_MAINTENANCE {
                return Err(ApiError::conflict(format!("{} is currently under Maintenance and cannot be booked", v.name)));
            }
            let days_span = if v.pricing_unit == "HOURLY" || v.pricing_unit == "HALF_DAY" { 1 } else { duration_units };
            let end_d = Self::compute_end_date(start_date, days_span).format("%Y-%m-%d").to_string();
            let calc = if v.pricing_unit == "PER_EVENT" {
                round_money(v.rate_kes)
            } else {
                round_money(v.rate_kes * duration_units as f64)
            };
            (v.item_id, Some(v.id), v.name, Some(v.pricing_unit), calc, end_d)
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
            let end_d = Self::compute_end_date(start_date, duration_units).format("%Y-%m-%d").to_string();
            (Some(iid), None, rname, Some("NIGHTLY".to_string()), round_money(nightly.unwrap_or(0.0) * duration_units as f64), end_d)
        };

        let (rate_kes, rate_overridden) = match req.rate_override_kes {
            Some(ov) => {
                if !smeazy_common::roles::is_manager_or_admin(ctx) {
                    return Err(ApiError::forbidden("Only Managers, Cashiers, or Admins can override a booking rate"));
                }
                if !ov.is_finite() || ov < 0.0 {
                    return Err(ApiError::bad_request("Rate override must be 0 or greater"));
                }
                (round_money(ov), (ov - calculated_rate).abs() > 0.01)
            }
            None => (calculated_rate, false),
        };

        Self::assert_booking_available_tx(&mut tx, &bid, btype, item_id.as_deref(), venue_id.as_deref(), &start_iso, &end_iso, None).await?;

        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO bookings
             (id,business_id,booking_type,item_id,venue_id,space_name,venue_name_snapshot,pricing_unit,booking_date,end_date,nights,rate_kes,customer_name,customer_phone,customer_email,guests_count,notes,status,source,is_read,created_by)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pos',1,?)",
        )
        .bind(&id)
        .bind(&bid)
        .bind(btype)
        .bind(&item_id)
        .bind(&venue_id)
        .bind(&space_name)
        .bind(&space_name)
        .bind(&pricing_unit)
        .bind(&start_iso)
        .bind(&end_iso)
        .bind(duration_units)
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
                    "Booked {} for {} ({} — {} unit(s), KES {:.2}{})",
                    space_name,
                    customer_name,
                    start_iso,
                    duration_units,
                    rate_kes,
                    if rate_overridden { format!(" [overridden from KES {:.2}]", calculated_rate) } else { String::new() }
                ),
            )
            .actor(ctx.user_id.to_string())
            .entity(&id, &space_name)
            .meta(&serde_json::json!({
                "booking_type": btype,
                "item_id": item_id,
                "venue_id": venue_id,
                "pricing_unit": pricing_unit,
                "booking_date": start_iso,
                "end_date": end_iso,
                "nights": duration_units,
                "calculated_rate_kes": calculated_rate,
                "rate_kes": rate_kes,
                "rate_overridden": rate_overridden,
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
        let duration_units = req.nights.unwrap_or(existing.nights);
        if duration_units < 1 || duration_units > 60 {
            return Err(ApiError::bad_request("Duration must be between 1 and 60 units"));
        }
        let start_date = Self::parse_iso_date(&start_iso)?;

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
        let (item_id, venue_id, space_name, pricing_unit, calculated_rate, end_iso) = if existing.booking_type == BOOKING_TYPE_CONFERENCE_HALL {
            let target_vid = req.venue_id.as_deref().or(existing.venue_id.as_deref());
            let target_iid = req.item_id.as_deref().or(existing.item_id.as_deref());
            let v = Self::resolve_venue_tx(&mut tx, &bid, target_vid, target_iid).await?;
            let days_span = if v.pricing_unit == "HOURLY" || v.pricing_unit == "HALF_DAY" { 1 } else { duration_units };
            let end_d = Self::compute_end_date(start_date, days_span).format("%Y-%m-%d").to_string();
            let calc = if v.pricing_unit == "PER_EVENT" {
                round_money(v.rate_kes)
            } else {
                round_money(v.rate_kes * duration_units as f64)
            };
            (v.item_id, Some(v.id), v.name, Some(v.pricing_unit), calc, end_d)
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
            let end_d = Self::compute_end_date(start_date, duration_units).format("%Y-%m-%d").to_string();
            (Some(iid), None, rname, Some("NIGHTLY".to_string()), round_money(nightly.unwrap_or(0.0) * duration_units as f64), end_d)
        };

        let rate_kes = match req.rate_override_kes {
            Some(ov) => {
                if !smeazy_common::roles::is_manager_or_admin(ctx) {
                    return Err(ApiError::forbidden("Only Managers, Cashiers, or Admins can override a booking rate"));
                }
                if !ov.is_finite() || ov < 0.0 {
                    return Err(ApiError::bad_request("Rate override must be 0 or greater"));
                }
                round_money(ov)
            }
            None => calculated_rate,
        };

        if status != "cancelled" && status != "completed" {
            Self::assert_booking_available_tx(&mut tx, &bid, &existing.booking_type, item_id.as_deref(), venue_id.as_deref(), &start_iso, &end_iso, Some(id)).await?;
        }

        let phone = req.customer_phone.or(existing.customer_phone);
        let email = req.customer_email.or(existing.customer_email);
        let notes = req.notes.or(existing.notes);

        sqlx::query(
            "UPDATE bookings
             SET item_id=?, venue_id=?, space_name=?, venue_name_snapshot=?, pricing_unit=?,
                 booking_date=?, end_date=?, nights=?, rate_kes=?,
                 customer_name=?, customer_phone=?, customer_email=?, guests_count=?, notes=?,
                 status=?, is_read=1, updated_at=datetime('now')
             WHERE id=? AND business_id=?",
        )
        .bind(&item_id)
        .bind(&venue_id)
        .bind(&space_name)
        .bind(&space_name)
        .bind(&pricing_unit)
        .bind(&start_iso)
        .bind(&end_iso)
        .bind(duration_units)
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
                format!("Updated booking for {} ({} — {}, KES {:.2})", space_name, customer_name, start_iso, rate_kes),
            )
            .actor(ctx.user_id.to_string())
            .entity(id, &space_name),
        )
        .await
        .map_err(ApiError::from)?;

        tx.commit().await.map_err(ApiError::from)?;
        self.get_booking(&bid, id).await
    }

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

        let (item_id, item_name, item_sku, unit_price, qty) = if existing.booking_type == BOOKING_TYPE_CONFERENCE_HALL {
            let v = Self::resolve_venue_tx(&mut tx, &bid, existing.venue_id.as_deref(), existing.item_id.as_deref()).await?;
            let iid = v.item_id.clone().ok_or_else(|| ApiError::internal("Venue missing linked POS item"))?;
            let q = if v.pricing_unit == "PER_EVENT" { 1 } else { existing.nights.max(1) };
            let up = if q > 0 && existing.rate_kes > 0.0 {
                round_money(existing.rate_kes / q as f64)
            } else {
                round_money(v.rate_kes)
            };
            sqlx::query("UPDATE event_venues SET status='BOOKED', updated_at=datetime('now') WHERE id=? AND business_id=?")
                .bind(&v.id)
                .bind(&bid)
                .execute(&mut *tx)
                .await
                .map_err(ApiError::from)?;
            (iid, v.name, Some(v.code), up, q)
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
            let q = existing.nights.max(1);
            let per_night = if q > 0 && existing.rate_kes > 0.0 {
                round_money(existing.rate_kes / q as f64)
            } else {
                round_money(rrate.unwrap_or(0.0))
            };
            (iid, rname, rsku, per_night, q)
        };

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
            .meta(&serde_json::json!({ "order_id": order_id, "booking_type": existing.booking_type, "venue_id": existing.venue_id, "rate_kes": line_total })),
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
        } else if let Some(ref vid) = existing.venue_id {
            let _ = sqlx::query(
                "UPDATE event_venues SET status='READY', updated_at=datetime('now') WHERE id=? AND business_id=? AND status='BOOKED'",
            )
            .bind(vid)
            .bind(&bid)
            .execute(&mut *tx)
            .await;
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
        assert_eq!(room.status, STATUS_READY);
        assert_eq!(fx.audit_count("accommodation.room_create").await, 1);

        let occ = svc.set_occupied(&admin, &room.item_id, Some("Walk-in guest")).await.unwrap();
        assert_eq!(occ.status, STATUS_OCCUPIED);
        assert_eq!(svc.set_occupied(&admin, &room.item_id, None).await.unwrap_err().code, "CONFLICT");
        assert_eq!(svc.validate_space_available_for_order(&bid, &room.item_id, "order-other").await.unwrap_err().code, "CONFLICT");

        let readying = svc.set_readying(&admin, &room.item_id, Some("Key returned")).await.unwrap();
        assert_eq!(readying.status, STATUS_READYING);
        let ready = svc.set_ready(&admin, &room.item_id, Some("Cleaned")).await.unwrap();
        assert_eq!(ready.status, STATUS_READY);

        svc.delete_room(&admin, &room.item_id).await.unwrap();
        assert!(svc.list_rooms(&bid).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn dynamic_event_venues_crud_per_venue_overlap_and_checkin() {
        let fx = TestFixture::new().await;
        let svc = AccommodationService::new(fx.db.clone());
        let bid = fx.business_id.to_string();
        let admin = fx.admin_ctx();

        // 1. Create two distinct dynamic venues with custom rates & pricing units
        let hall = svc.create_venue(&admin, CreateVenueReq {
            name: "Baobab Conference Hall".into(),
            code: Some("VEN-BAOBAB".into()),
            description: Some("AC hall with projector & PA".into()),
            capacity_pax: Some(60),
            pricing_unit: Some("FULL_DAY".into()),
            rate_kes: 18500.0,
            deposit_pct: Some(30.0),
            amenities: Some(vec!["Projector".into(), "PA System".into(), "Wi-Fi".into()]),
            status: None,
            image_url: None,
            sort_order: Some(1),
            notes: None,
        }).await.unwrap();

        let lawn = svc.create_venue(&admin, CreateVenueReq {
            name: "Garden Lawn".into(),
            code: Some("VEN-LAWN".into()),
            description: Some("Outdoor wedding & corporate lawn".into()),
            capacity_pax: Some(200),
            pricing_unit: Some("PER_EVENT".into()),
            rate_kes: 45000.0,
            deposit_pct: Some(50.0),
            amenities: Some(vec!["Tents".into(), "Stage Power".into()]),
            status: None,
            image_url: None,
            sort_order: Some(2),
            notes: None,
        }).await.unwrap();

        assert_eq!(fx.audit_count("venue.create").await, 2);
        assert_eq!(hall.capacity_pax, 60);
        assert!((hall.rate_kes - 18500.0).abs() < 0.001);

        // 2. Book Baobab Hall on 2026-12-20 -> calculates rate from venue config (not flat 3000!)
        let b1 = svc.create_booking(&admin, CreateBookingReq {
            booking_type: "venue".into(),
            item_id: None,
            venue_id: Some(hall.id.clone()),
            booking_date: "2026-12-20".into(),
            nights: Some(2),
            rate_override_kes: None,
            customer_name: "Adira Summit".into(),
            customer_phone: Some("254712345678".into()),
            customer_email: None,
            guests_count: Some(55),
            notes: None,
            status: None,
        }).await.unwrap();
        assert!((b1.rate_kes - 37000.0).abs() < 0.001);
        assert_eq!(b1.venue_id.as_deref(), Some(hall.id.as_str()));
        assert_eq!(b1.end_date, "2026-12-21");

        // 3. Double-booking Baobab Hall on overlapping date 2026-12-21 MUST fail with 409 CONFLICT
        let dup = svc.create_booking(&admin, CreateBookingReq {
            booking_type: "venue".into(),
            item_id: None,
            venue_id: Some(hall.id.clone()),
            booking_date: "2026-12-21".into(),
            nights: Some(1),
            rate_override_kes: None,
            customer_name: "Second Group".into(),
            customer_phone: None,
            customer_email: None,
            guests_count: None,
            notes: None,
            status: None,
        }).await.unwrap_err();
        assert_eq!(dup.code, "CONFLICT");

        // 4. Booking Garden Lawn on the SAME date 2026-12-20 SUCCEEDS (per-venue isolation!)
        let b2 = svc.create_booking(&admin, CreateBookingReq {
            booking_type: "venue".into(),
            item_id: None,
            venue_id: Some(lawn.id.clone()),
            booking_date: "2026-12-20".into(),
            nights: Some(1),
            rate_override_kes: None,
            customer_name: "Mwangi Wedding".into(),
            customer_phone: None,
            customer_email: None,
            guests_count: Some(180),
            notes: None,
            status: None,
        }).await.unwrap();
        assert!((b2.rate_kes - 45000.0).abs() < 0.001);

        // 5. Check in Baobab Hall -> marks venue BOOKED & opens POS order for KES 37,000
        let ch_in = svc.check_in_booking(&admin, &b1.id).await.unwrap();
        let order_total: f64 = sqlx::query_scalar("SELECT total_amount FROM pos_orders WHERE id=?")
            .bind(&ch_in.order_id).fetch_one(&fx.db).await.unwrap();
        assert!((order_total - 37000.0).abs() < 0.001);
        let hall_after = svc.fetch_venue_by_id(&bid, &hall.id).await.unwrap();
        assert_eq!(hall_after.status, VENUE_STATUS_BOOKED);

        // 6. Edit Lawn rate + status transition + soft-delete (historical booking b2 remains intact!)
        let updated_lawn = svc.update_venue(&admin, &lawn.id, UpdateVenueReq {
            rate_kes: Some(50000.0),
            capacity_pax: Some(220),
            ..Default::default()
        }).await.unwrap();
        assert!((updated_lawn.rate_kes - 50000.0).abs() < 0.001);
        assert_eq!(fx.audit_count("venue.update").await, 1);

        let maint = svc.set_venue_status(&admin, &lawn.id, SetVenueStatusReq {
            status: "MAINTENANCE".into(),
            notes: Some("Lawn re-turfing".into()),
        }).await.unwrap();
        assert_eq!(maint.status, VENUE_STATUS_MAINTENANCE);
        assert_eq!(fx.audit_count("venue.status_change").await, 1);

        svc.delete_venue(&admin, &lawn.id).await.unwrap();
        assert_eq!(fx.audit_count("venue.delete").await, 1);
        // Historical booking b2 still retains its original KES 45,000 and snapshot name
        let hist = svc.get_booking(&bid, &b2.id).await.unwrap();
        assert_eq!(hist.venue_name_snapshot.as_deref(), Some("Garden Lawn"));
        assert!((hist.rate_kes - 45000.0).abs() < 0.001);
    }
}
