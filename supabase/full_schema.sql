-- ============================================================================
-- SMEazy POS v3.2.0 — Full Supabase PostgreSQL Cloud Mirror Schema
-- Run this once in the Supabase SQL Editor (https://supabase.com/dashboard).
-- Mirrors every local SQLite table 1-to-1 so:
--   1. Local POS terminals can bidirectionally sync their entire database.
--   2. Remote devices (Windows / Android / Web) can connect via Supabase Cloud
--      and sign in remotely from anywhere, independent of LAN Network Pairing.
--   3. Customer QR Table Service & Digital Menu continue working seamlessly.
-- ============================================================================

-- ── CORE TENANT & IAM ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.tenants (
  id          TEXT PRIMARY KEY,
  slug        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  plan_tier   TEXT NOT NULL DEFAULT 'free',
  is_active   INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at  TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.users (
  id             TEXT PRIMARY KEY,
  username       TEXT NOT NULL UNIQUE,
  email          TEXT NOT NULL UNIQUE,
  password_hash  TEXT NOT NULL,
  sys_admin      INTEGER NOT NULL DEFAULT 0,
  business_staff INTEGER NOT NULL DEFAULT 0,
  display_name   TEXT,
  created_at     TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at     TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.user_profiles (
  user_id      TEXT PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  full_name    TEXT,
  phone        TEXT,
  avatar_url   TEXT,
  bio          TEXT,
  updated_at   TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.user_roles (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  tenant_id  TEXT NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  role_type  TEXT NOT NULL,
  scope      TEXT NOT NULL DEFAULT '{}',
  granted_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS public.businesses (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  primary_user_id   TEXT NOT NULL REFERENCES public.users(id),
  name              TEXT NOT NULL,
  registration_no   TEXT,
  industry_package  TEXT NOT NULL DEFAULT 'hospitality',
  logo_url          TEXT,
  is_archived       INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at        TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.staff_records (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  business_id      TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  department       TEXT,
  employment_type  TEXT NOT NULL DEFAULT 'permanent',
  base_salary      DOUBLE PRECISION,
  hire_date        TEXT NOT NULL,
  role_type        TEXT NOT NULL DEFAULT 'operational_staff',
  pos_pin          TEXT,
  full_name        TEXT,
  phone            TEXT,
  is_active        INTEGER NOT NULL DEFAULT 1,
  UNIQUE(user_id, business_id)
);

CREATE TABLE IF NOT EXISTS public.staff_roles (
  id            TEXT PRIMARY KEY,
  staff_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  business_id   TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  role_type     TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(staff_user_id, business_id, role_type)
);

CREATE TABLE IF NOT EXISTS public.registers (
  id           TEXT PRIMARY KEY,
  business_id  TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  description  TEXT,
  is_active    INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.register_categories (
  id           TEXT PRIMARY KEY,
  register_id  TEXT NOT NULL REFERENCES public.registers(id) ON DELETE CASCADE,
  department   TEXT NOT NULL,
  UNIQUE(register_id, department)
);

-- ── INVENTORY & SUPPLY CHAIN ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.product_categories (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  color       TEXT NOT NULL DEFAULT '#6366f1',
  icon        TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  is_active   INTEGER NOT NULL DEFAULT 1,
  department  TEXT,
  is_system   INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(business_id, name)
);

CREATE TABLE IF NOT EXISTS public.inventory_items (
  id                TEXT PRIMARY KEY,
  business_id       TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  category_id       TEXT REFERENCES public.product_categories(id) ON DELETE SET NULL,
  sku               TEXT NOT NULL,
  name              TEXT NOT NULL,
  description       TEXT,
  item_type         TEXT NOT NULL DEFAULT 'product',
  quantity_on_hand  DOUBLE PRECISION NOT NULL DEFAULT 0,
  reorder_level     DOUBLE PRECISION NOT NULL DEFAULT 5,
  unit_of_measure   TEXT NOT NULL DEFAULT 'unit',
  cost_price        DOUBLE PRECISION,
  purchase_cost     DOUBLE PRECISION,
  units_per_cost    DOUBLE PRECISION NOT NULL DEFAULT 1,
  sale_price        DOUBLE PRECISION,
  image_url         TEXT,
  tags              TEXT,
  track_inventory   INTEGER NOT NULL DEFAULT 1,
  is_active         INTEGER NOT NULL DEFAULT 1,
  legacy_pos_id     TEXT,
  is_assembled      INTEGER NOT NULL DEFAULT 0,
  production_type   TEXT NOT NULL DEFAULT 'one_step',
  wip_quantity      DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at        TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(business_id, sku)
);

CREATE TABLE IF NOT EXISTS public.recipe_components (
  id              TEXT PRIMARY KEY,
  business_id     TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_id      TEXT NOT NULL REFERENCES public.inventory_items(id) ON DELETE CASCADE,
  ingredient_id   TEXT NOT NULL REFERENCES public.inventory_items(id) ON DELETE CASCADE,
  quantity        DOUBLE PRECISION NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(product_id, ingredient_id)
);

CREATE TABLE IF NOT EXISTS public.suppliers (
  id           TEXT PRIMARY KEY,
  business_id  TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  contact_name TEXT,
  phone        TEXT,
  email        TEXT,
  address      TEXT,
  notes        TEXT,
  is_active    INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.requisitions (
  id              TEXT PRIMARY KEY,
  business_id     TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  ref_number      TEXT NOT NULL,
  raised_by       TEXT NOT NULL REFERENCES public.users(id),
  raiser_name     TEXT,
  status          TEXT NOT NULL DEFAULT 'draft',
  notes           TEXT,
  supplier_id     TEXT REFERENCES public.suppliers(id),
  supplier_name   TEXT,
  created_at      TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  submitted_at    TEXT,
  received_at     TEXT
);

CREATE TABLE IF NOT EXISTS public.requisition_lines (
  id              TEXT PRIMARY KEY,
  requisition_id  TEXT NOT NULL REFERENCES public.requisitions(id) ON DELETE CASCADE,
  item_id         TEXT REFERENCES public.inventory_items(id),
  item_name       TEXT NOT NULL,
  item_sku        TEXT,
  unit_of_measure TEXT NOT NULL DEFAULT 'unit',
  requested_qty   DOUBLE PRECISION NOT NULL DEFAULT 0,
  received_qty    DOUBLE PRECISION NOT NULL DEFAULT 0,
  unit_cost       DOUBLE PRECISION,
  notes           TEXT,
  received_at     TEXT
);

CREATE TABLE IF NOT EXISTS public.inventory_batches (
  id                  TEXT PRIMARY KEY,
  business_id         TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  item_id             TEXT NOT NULL REFERENCES public.inventory_items(id) ON DELETE CASCADE,
  batch_number        TEXT NOT NULL,
  quantity            DOUBLE PRECISION NOT NULL DEFAULT 0,
  expiry_date         TEXT,
  source              TEXT NOT NULL DEFAULT 'manual',
  requisition_line_id TEXT REFERENCES public.requisition_lines(id),
  notes               TEXT,
  received_at         TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  created_at          TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at          TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(business_id, batch_number)
);

CREATE TABLE IF NOT EXISTS public.inventory_movements (
  id            TEXT PRIMARY KEY,
  item_id       TEXT NOT NULL REFERENCES public.inventory_items(id),
  order_id      TEXT,
  movement_type TEXT NOT NULL DEFAULT 'adjustment',
  delta_qty     DOUBLE PRECISION NOT NULL,
  moved_by      TEXT REFERENCES public.users(id),
  moved_at      TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  notes         TEXT
);

CREATE TABLE IF NOT EXISTS public.stock_takes (
  id             TEXT PRIMARY KEY,
  business_id    TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  performed_by   TEXT NOT NULL REFERENCES public.users(id),
  performer_name TEXT,
  status         TEXT NOT NULL DEFAULT 'draft',
  scope          TEXT NOT NULL DEFAULT 'counter',
  notes          TEXT,
  started_at     TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  completed_at   TEXT
);

CREATE TABLE IF NOT EXISTS public.stock_take_lines (
  id              TEXT PRIMARY KEY,
  stock_take_id   TEXT NOT NULL REFERENCES public.stock_takes(id) ON DELETE CASCADE,
  item_id         TEXT NOT NULL REFERENCES public.inventory_items(id),
  item_name       TEXT NOT NULL,
  item_sku        TEXT NOT NULL,
  category_name   TEXT,
  expected_qty    DOUBLE PRECISION NOT NULL DEFAULT 0,
  counted_qty     DOUBLE PRECISION,
  variance        DOUBLE PRECISION,
  unit_of_measure TEXT NOT NULL DEFAULT 'unit',
  reorder_level   DOUBLE PRECISION NOT NULL DEFAULT 5,
  sale_price      DOUBLE PRECISION
);

-- ── FLOOR, CUSTOMERS, POS, KITCHEN, REFUNDS ─────────────────────────────────
CREATE TABLE IF NOT EXISTS public.floor_tables (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  area_name   TEXT NOT NULL DEFAULT 'Main Hall',
  table_name  TEXT NOT NULL,
  capacity    INTEGER NOT NULL DEFAULT 4,
  pos_x       INTEGER NOT NULL DEFAULT 0,
  pos_y       INTEGER NOT NULL DEFAULT 0,
  shape       TEXT NOT NULL DEFAULT 'rect',
  is_active   INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(business_id, table_name)
);

CREATE TABLE IF NOT EXISTS public.customers (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  phone       TEXT,
  email       TEXT,
  notes       TEXT,
  created_at  TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at  TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.pos_orders (
  id              TEXT PRIMARY KEY,
  business_id     TEXT NOT NULL REFERENCES public.businesses(id),
  table_id        TEXT REFERENCES public.floor_tables(id),
  table_name      TEXT,
  guest_count     INTEGER NOT NULL DEFAULT 1,
  cashier_id      TEXT NOT NULL REFERENCES public.users(id),
  waitstaff_id    TEXT REFERENCES public.users(id),
  waitstaff_name  TEXT,
  customer_name   TEXT,
  customer_phone  TEXT,
  customer_id     TEXT REFERENCES public.customers(id),
  status          TEXT NOT NULL DEFAULT 'open',
  total_amount    DOUBLE PRECISION NOT NULL DEFAULT 0,
  discount        DOUBLE PRECISION NOT NULL DEFAULT 0,
  balance_due     DOUBLE PRECISION NOT NULL DEFAULT 0,
  refunded_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  vat_amount      DOUBLE PRECISION NOT NULL DEFAULT 0,
  net_amount      DOUBLE PRECISION NOT NULL DEFAULT 0,
  discount_type   TEXT,
  authorized_by   TEXT,
  notes           TEXT,
  opened_at       TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  closed_at       TEXT,
  kitchen_sent_at TEXT
);

CREATE TABLE IF NOT EXISTS public.pos_order_items (
  id            TEXT PRIMARY KEY,
  order_id      TEXT NOT NULL REFERENCES public.pos_orders(id) ON DELETE CASCADE,
  item_id       TEXT REFERENCES public.inventory_items(id),
  name          TEXT NOT NULL,
  sku           TEXT,
  quantity      INTEGER NOT NULL DEFAULT 1,
  paid_quantity INTEGER NOT NULL DEFAULT 0,
  unit_price    DOUBLE PRECISION NOT NULL DEFAULT 0,
  discount      DOUBLE PRECISION NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'new',
  notes         TEXT,
  added_at      TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  dispatched_at TEXT
);

CREATE TABLE IF NOT EXISTS public.payment_records (
  id             TEXT PRIMARY KEY,
  order_id       TEXT NOT NULL REFERENCES public.pos_orders(id),
  method         TEXT NOT NULL,
  amount         DOUBLE PRECISION NOT NULL,
  reference      TEXT,
  confirmed_by   TEXT REFERENCES public.users(id),
  confirmed_at   TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.tab_settlements (
  idempotency_key TEXT PRIMARY KEY,
  order_id        TEXT NOT NULL REFERENCES public.pos_orders(id) ON DELETE CASCADE,
  payment_id      TEXT NOT NULL REFERENCES public.payment_records(id) ON DELETE CASCADE,
  response_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.refund_requests (
  id                TEXT PRIMARY KEY,
  business_id       TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  order_id          TEXT NOT NULL REFERENCES public.pos_orders(id) ON DELETE CASCADE,
  payment_id        TEXT REFERENCES public.payment_records(id) ON DELETE SET NULL,
  request_type      TEXT NOT NULL,
  amount            DOUBLE PRECISION NOT NULL,
  refund_method     TEXT NOT NULL DEFAULT 'cash',
  reason            TEXT NOT NULL,
  restock_items     INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'pending',
  requested_by      TEXT NOT NULL REFERENCES public.users(id),
  requested_by_name TEXT,
  requested_at      TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  reviewed_by       TEXT REFERENCES public.users(id),
  reviewed_by_name  TEXT,
  reviewed_at       TEXT,
  review_notes      TEXT
);

CREATE TABLE IF NOT EXISTS public.kitchen_orders (
  id              TEXT PRIMARY KEY,
  order_id        TEXT NOT NULL REFERENCES public.pos_orders(id),
  business_id     TEXT NOT NULL REFERENCES public.businesses(id),
  table_name      TEXT NOT NULL,
  waitstaff_name  TEXT,
  status          TEXT NOT NULL DEFAULT 'pending',
  priority        INTEGER NOT NULL DEFAULT 0,
  notes           TEXT,
  sent_at         TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  acknowledged_at TEXT,
  completed_at    TEXT
);

CREATE TABLE IF NOT EXISTS public.kitchen_order_items (
  id               TEXT PRIMARY KEY,
  kitchen_order_id TEXT NOT NULL REFERENCES public.kitchen_orders(id) ON DELETE CASCADE,
  order_item_id    TEXT REFERENCES public.pos_order_items(id),
  name             TEXT NOT NULL,
  quantity         INTEGER NOT NULL DEFAULT 1,
  notes            TEXT,
  status           TEXT NOT NULL DEFAULT 'new',
  dispatched_at    TEXT
);

CREATE TABLE IF NOT EXISTS public.accommodation_rooms (
  id               TEXT PRIMARY KEY,
  business_id      TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  item_id          TEXT NOT NULL REFERENCES public.inventory_items(id) ON DELETE CASCADE,
  status           TEXT NOT NULL DEFAULT 'ready',
  current_order_id TEXT REFERENCES public.pos_orders(id),
  occupied_at      TEXT,
  readying_at      TEXT,
  notes            TEXT,
  updated_at       TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(item_id)
);

-- ── SETTINGS, TEMPLATES, LEDGER, LOGS, QR SERVICE ───────────────────────────
CREATE TABLE IF NOT EXISTS public.business_settings (
  business_id  TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  key          TEXT NOT NULL,
  value        TEXT,
  updated_at   TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  PRIMARY KEY (business_id, key)
);

CREATE TABLE IF NOT EXISTS public.receipt_templates (
  id            TEXT PRIMARY KEY,
  business_id   TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  template_type TEXT NOT NULL DEFAULT 'receipt',
  is_default    INTEGER NOT NULL DEFAULT 0,
  font_family   TEXT NOT NULL DEFAULT 'mono',
  font_weight   TEXT NOT NULL DEFAULT 'normal',
  font_size     TEXT NOT NULL DEFAULT 'sm',
  header_text   TEXT,
  footer_text   TEXT,
  show_logo     INTEGER NOT NULL DEFAULT 1,
  show_vat_note INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at    TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.wallet_ledger (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES public.businesses(id),
  dc          TEXT NOT NULL,
  amount      DOUBLE PRECISION NOT NULL,
  currency    TEXT NOT NULL DEFAULT 'KES',
  description TEXT,
  source_ref  TEXT,
  status      TEXT NOT NULL DEFAULT 'settled',
  created_at  TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.audit_logs (
  id           TEXT PRIMARY KEY,
  business_id  TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  actor_id     TEXT REFERENCES public.users(id),
  actor_name   TEXT,
  actor_role   TEXT,
  action       TEXT NOT NULL,
  entity_type  TEXT NOT NULL,
  entity_id    TEXT,
  entity_label TEXT,
  summary      TEXT NOT NULL,
  metadata     TEXT,
  ip_address   TEXT,
  created_at   TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.table_service_requests (
  id                    TEXT PRIMARY KEY,
  table_number          INTEGER NOT NULL,
  request_type          TEXT NOT NULL,
  payment_method        TEXT,
  status                TEXT NOT NULL DEFAULT 'PENDING',
  customer_note         TEXT,
  created_at            TEXT NOT NULL,
  acknowledged_at       TEXT,
  completed_at          TEXT,
  handled_by_user_id    TEXT,
  response_time_seconds INTEGER,
  synced_from_supabase  INTEGER NOT NULL DEFAULT 1
);

-- Idempotent upgrade columns for existing v3.1.x Supabase deployments
ALTER TABLE public.product_categories ADD COLUMN IF NOT EXISTS is_system INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.inventory_items ADD COLUMN IF NOT EXISTS purchase_cost DOUBLE PRECISION;
ALTER TABLE public.inventory_items ADD COLUMN IF NOT EXISTS units_per_cost DOUBLE PRECISION NOT NULL DEFAULT 1;
ALTER TABLE public.stock_takes ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'counter';
ALTER TABLE public.accommodation_rooms ADD COLUMN IF NOT EXISTS readying_at TEXT;
ALTER TABLE public.accommodation_rooms ADD COLUMN IF NOT EXISTS notes TEXT;

-- Enable RLS & grant PostgREST sync access across all mirrored tables
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'tenants','users','user_profiles','user_roles','businesses',
    'staff_records','staff_roles','registers','register_categories',
    'product_categories','inventory_items','recipe_components','suppliers',
    'requisitions','requisition_lines','inventory_batches','inventory_movements',
    'stock_takes','stock_take_lines','floor_tables','customers','pos_orders',
    'pos_order_items','payment_records','tab_settlements','refund_requests',
    'kitchen_orders','kitchen_order_items','accommodation_rooms',
    'business_settings','receipt_templates','wallet_ledger','audit_logs',
    'table_service_requests'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS "Allow SMEazy POS sync" ON public.%I;', tbl);
    EXECUTE format(
      'CREATE POLICY "Allow SMEazy POS sync" ON public.%I FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);',
      tbl
    );
  END LOOP;
END $$;
