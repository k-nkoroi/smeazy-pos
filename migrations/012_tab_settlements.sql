-- Migration 012 — Item-level paid state and idempotent tab settlements
PRAGMA foreign_keys=ON;

-- Track how many units of each order line item have been explicitly settled on a tab.
-- Defaults to 0 so all existing tabs created before this migration remain valid and
-- treat their items as unpaid while deriving the paid portion from payment_records.
ALTER TABLE pos_order_items ADD COLUMN paid_quantity INTEGER NOT NULL DEFAULT 0;

-- Idempotency table for tab settlements so a double-click or network retry with the
-- same idempotency_key cannot record payment twice.
CREATE TABLE IF NOT EXISTS tab_settlements (
  idempotency_key TEXT PRIMARY KEY,
  order_id        TEXT NOT NULL REFERENCES pos_orders(id) ON DELETE CASCADE,
  payment_id      TEXT NOT NULL REFERENCES payment_records(id) ON DELETE CASCADE,
  response_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tab_settlements_order ON tab_settlements(order_id);

