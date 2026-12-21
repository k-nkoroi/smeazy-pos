-- Migration 1004 — SMEazy POS v4.0.0
-- Replaces the hardcoded flat-rate Conference Hall with first-class dynamic manageable Event Venues
-- (mirroring Accommodation Rooms) while preserving every historical booking record intact.

PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS event_venues (
  id            TEXT PRIMARY KEY,
  business_id   TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  item_id       TEXT REFERENCES inventory_items(id) ON DELETE SET NULL,
  name          TEXT NOT NULL,
  code          TEXT NOT NULL,
  description   TEXT,
  capacity_pax  INTEGER NOT NULL DEFAULT 50 CHECK (capacity_pax >= 1),
  pricing_unit  TEXT NOT NULL DEFAULT 'FULL_DAY' CHECK (pricing_unit IN ('HOURLY','HALF_DAY','FULL_DAY','PER_EVENT')),
  rate_kes      REAL NOT NULL DEFAULT 0 CHECK (rate_kes >= 0),
  deposit_pct   REAL NOT NULL DEFAULT 0 CHECK (deposit_pct >= 0 AND deposit_pct <= 100),
  amenities     TEXT NOT NULL DEFAULT '[]',
  status        TEXT NOT NULL DEFAULT 'READY' CHECK (status IN ('READY','BOOKED','READYING','MAINTENANCE')),
  image_url     TEXT,
  is_active     INTEGER NOT NULL DEFAULT 1,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  notes         TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_event_venues_biz ON event_venues(business_id, is_active, sort_order);
CREATE INDEX IF NOT EXISTS idx_event_venues_item ON event_venues(business_id, item_id);

-- Extend bookings with explicit venue_id, snapshot name, and pricing_unit without touching historical rows
ALTER TABLE bookings ADD COLUMN venue_id TEXT REFERENCES event_venues(id) ON DELETE SET NULL;
ALTER TABLE bookings ADD COLUMN venue_name_snapshot TEXT;
ALTER TABLE bookings ADD COLUMN pricing_unit TEXT;

CREATE INDEX IF NOT EXISTS idx_bookings_venue_dates ON bookings(venue_id, booking_date, end_date);

-- Automatically migrate any existing legacy CONF-HALL / Events inventory items into editable event_venues rows
-- preserving the business's exact prior rate without breaking any existing bookings.
INSERT INTO event_venues (
  id, business_id, item_id, name, code, description, capacity_pax, pricing_unit, rate_kes,
  deposit_pct, amenities, status, is_active, sort_order
)
SELECT
  'venue-' || i.id,
  i.business_id,
  i.id,
  i.name,
  COALESCE(NULLIF(TRIM(i.sku), ''), 'CONF-HALL'),
  COALESCE(i.description, 'Migrated event venue'),
  60,
  'FULL_DAY',
  COALESCE(i.sale_price, 3000.0),
  0,
  '["Seating","Audio/Visual"]',
  'READY',
  i.is_active,
  0
FROM inventory_items i
LEFT JOIN product_categories c ON c.id = i.category_id
WHERE (UPPER(COALESCE(i.sku, '')) = 'CONF-HALL' OR COALESCE(c.department, '') = 'Events')
  AND NOT EXISTS (
    SELECT 1 FROM event_venues v WHERE v.business_id = i.business_id AND v.item_id = i.id
  );

-- Link historical conference_hall bookings to their migrated event_venues row and preserve snapshot names
UPDATE bookings
SET venue_id = (
      SELECT v.id FROM event_venues v
      WHERE v.business_id = bookings.business_id
        AND (v.item_id = bookings.item_id OR bookings.item_id IS NULL)
      ORDER BY v.sort_order ASC, v.created_at ASC
      LIMIT 1
    ),
    venue_name_snapshot = COALESCE(venue_name_snapshot, space_name),
    pricing_unit = COALESCE(pricing_unit, 'FULL_DAY')
WHERE booking_type = 'conference_hall' AND venue_id IS NULL;
