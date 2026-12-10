-- Migration 1001 — SMEazy POS v3.2.0
-- 1. System-managed Accommodation category flag & enhanced room lifecycle fields (readying_at, notes).
-- 2. Ingredients Cost + Per Unit -> CoG/Unit persistence (purchase_cost, units_per_cost).
-- 3. Scoped Stock Takes ('counter' vs 'kitchen') so Counter updates products directly and
--    Kitchen updates ingredients -> cascades through recipes -> updates Kitchen products.

PRAGMA foreign_keys=ON;

-- System-managed flag for categories (e.g. Accommodation managed strictly via Accommodation tab)
ALTER TABLE product_categories ADD COLUMN is_system INTEGER NOT NULL DEFAULT 0;

UPDATE product_categories
SET is_system = 1, department = 'Accommodation'
WHERE department = 'Accommodation' OR LOWER(name) = 'accommodation';

-- Ingredients: persist purchase Cost and Per Unit quantity so CoG/Unit = purchase_cost / units_per_cost
ALTER TABLE inventory_items ADD COLUMN purchase_cost REAL;
ALTER TABLE inventory_items ADD COLUMN units_per_cost REAL NOT NULL DEFAULT 1;

-- Backfill existing ingredients: copy cost_price -> purchase_cost (units_per_cost = 1) and clear sale_price
UPDATE inventory_items
SET purchase_cost = COALESCE(purchase_cost, cost_price),
    sale_price = NULL
WHERE item_type = 'assembly';

-- Accommodation rooms do NOT track inventory quantity and never appear in stock takes
UPDATE inventory_items
SET track_inventory = 0,
    quantity_on_hand = 0,
    reorder_level = 0
WHERE category_id IN (
  SELECT id FROM product_categories WHERE department = 'Accommodation' OR LOWER(name) = 'accommodation'
);

-- Enhanced room housekeeping / key-returned tracking
ALTER TABLE accommodation_rooms ADD COLUMN readying_at TEXT;
ALTER TABLE accommodation_rooms ADD COLUMN notes TEXT;

-- Scoped stock takes: 'counter' (direct sellable products) | 'kitchen' (ingredients -> recipes -> kitchen products)
ALTER TABLE stock_takes ADD COLUMN scope TEXT NOT NULL DEFAULT 'counter';
