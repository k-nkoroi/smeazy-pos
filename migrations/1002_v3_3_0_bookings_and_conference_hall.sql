-- Migration 1002 — SMEazy POS v3.3.0
-- 1. Bookings table supporting both Accommodation Rooms and Conference Hall (KES 3,000 flat rate)
--    with date-range conflict prevention, remote WordPress web bookings (source='web', is_read=0),
--    and direct POS order check-in linkage.

PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS bookings (
  id             TEXT PRIMARY KEY,
  business_id    TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  booking_type   TEXT NOT NULL CHECK (booking_type IN ('room', 'conference_hall')),
  item_id        TEXT REFERENCES inventory_items(id) ON DELETE SET NULL,
  space_name     TEXT NOT NULL,
  booking_date   TEXT NOT NULL, -- YYYY-MM-DD (check-in / event date)
  end_date       TEXT NOT NULL, -- YYYY-MM-DD (inclusive last booked day/night; equals booking_date for 1 day/night)
  nights         INTEGER NOT NULL DEFAULT 1 CHECK (nights >= 1),
  rate_kes       REAL NOT NULL DEFAULT 0,
  customer_name  TEXT NOT NULL,
  customer_phone TEXT,
  customer_email TEXT,
  guests_count   INTEGER NOT NULL DEFAULT 1,
  notes          TEXT,
  status         TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('pending', 'confirmed', 'checked_in', 'completed', 'cancelled')),
  source         TEXT NOT NULL DEFAULT 'pos' CHECK (source IN ('pos', 'web')),
  is_read        INTEGER NOT NULL DEFAULT 1, -- 0 = unread remote web booking (triggers notification flag in POS)
  order_id       TEXT REFERENCES pos_orders(id) ON DELETE SET NULL,
  created_by     TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_bookings_biz_dates  ON bookings(business_id, booking_date, end_date);
CREATE INDEX IF NOT EXISTS idx_bookings_item_dates ON bookings(item_id, booking_date, end_date);
CREATE INDEX IF NOT EXISTS idx_bookings_unread     ON bookings(business_id, is_read, status);
