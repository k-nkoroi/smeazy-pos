-- Migration 1000 — SMEazy POS v3.1.0
-- Refund / Reversal approval workflow, order refund tracking, and Supabase full-sync metadata.
-- Numbered 1000 because 999_create_table_service_requests.sql already shipped in v3.0.0.

PRAGMA foreign_keys=ON;

-- Track cumulative approved refunds directly on pos_orders so revenue reports,
-- order history, and receipts reflect adjustments accurately.
ALTER TABLE pos_orders ADD COLUMN refunded_amount REAL NOT NULL DEFAULT 0;

-- Refund / transaction reversal / adjustment requests.
-- Cashiers and up (except Executives) submit requests; Admins / Owners authorize them.
CREATE TABLE IF NOT EXISTS refund_requests (
  id                TEXT PRIMARY KEY,
  business_id       TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  order_id          TEXT NOT NULL REFERENCES pos_orders(id) ON DELETE CASCADE,
  payment_id        TEXT REFERENCES payment_records(id) ON DELETE SET NULL,
  request_type      TEXT NOT NULL CHECK (request_type IN ('refund', 'partial_refund', 'reversal', 'void_paid', 'adjustment')),
  amount            REAL NOT NULL CHECK (amount > 0),
  refund_method     TEXT NOT NULL DEFAULT 'cash' CHECK (refund_method IN ('cash', 'mpesa', 'card', 'tab_credit')),
  reason            TEXT NOT NULL,
  restock_items     INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  requested_by      TEXT NOT NULL REFERENCES users(id),
  requested_by_name TEXT,
  requested_at      TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_by       TEXT REFERENCES users(id),
  reviewed_by_name  TEXT,
  reviewed_at       TEXT,
  review_notes      TEXT
);

CREATE INDEX IF NOT EXISTS idx_refund_requests_business ON refund_requests(business_id, status, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_refund_requests_order    ON refund_requests(order_id);

-- Metadata for full SQLite <-> Supabase bidirectional database sync.
CREATE TABLE IF NOT EXISTS sync_metadata (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
