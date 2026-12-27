-- ============================================================================
-- SMEazy POS v4.1.0 — Supabase Database 1 Clean Reset & Recreate Script
--
-- USE THIS WHEN:
--   Upgrading an older Supabase Project 1 database causes table structure,
--   column type, or constraint conflicts that block SMEazy POS Push / Sync.
--
-- SAFETY NOTE:
--   Because SMEazy POS is 100% offline-first, your LOCAL SQLite database
--   (smeazy.db on the main POS PC) holds your complete source-of-truth data.
--   1. Make a quick backup copy of smeazy.db on the main POS PC (just in case).
--   2. Run this entire script in Supabase Project 1 -> SQL Editor -> Run.
--   3. Open SMEazy POS -> Settings -> Cloud Sync -> click "Push to Cloud" / "Sync Now".
--      All 38 non-secret tables upload cleanly (company_fiscal_config & secrets NEVER leave the POS).
-- ============================================================================

DROP FUNCTION IF EXISTS public.create_public_web_booking(TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.create_public_web_booking(TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, INTEGER, TEXT);
DROP FUNCTION IF EXISTS public.get_public_booked_dates(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.get_public_booked_dates(TEXT, TEXT, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.get_public_booking_catalog(TEXT);
DROP FUNCTION IF EXISTS public.get_public_businesses();

-- Drop all mirrored tables in reverse foreign-key dependency order
DROP TABLE IF EXISTS public.fiscal_outbox CASCADE;
DROP TABLE IF EXISTS public.fiscal_item_map CASCADE;
DROP TABLE IF EXISTS public.table_service_requests CASCADE;
DROP TABLE IF EXISTS public.audit_logs CASCADE;
DROP TABLE IF EXISTS public.wallet_ledger CASCADE;
DROP TABLE IF EXISTS public.receipt_templates CASCADE;
DROP TABLE IF EXISTS public.business_settings CASCADE;
DROP TABLE IF EXISTS public.bookings CASCADE;
DROP TABLE IF EXISTS public.event_venues CASCADE;
DROP TABLE IF EXISTS public.accommodation_rooms CASCADE;
DROP TABLE IF EXISTS public.kitchen_order_items CASCADE;
DROP TABLE IF EXISTS public.kitchen_orders CASCADE;
DROP TABLE IF EXISTS public.refund_requests CASCADE;
DROP TABLE IF EXISTS public.tab_settlements CASCADE;
DROP TABLE IF EXISTS public.payment_records CASCADE;
DROP TABLE IF EXISTS public.pos_order_items CASCADE;
DROP TABLE IF EXISTS public.pos_orders CASCADE;
DROP TABLE IF EXISTS public.customers CASCADE;
DROP TABLE IF EXISTS public.floor_tables CASCADE;
DROP TABLE IF EXISTS public.stock_take_lines CASCADE;
DROP TABLE IF EXISTS public.stock_takes CASCADE;
DROP TABLE IF EXISTS public.inventory_movements CASCADE;
DROP TABLE IF EXISTS public.inventory_batches CASCADE;
DROP TABLE IF EXISTS public.requisition_lines CASCADE;
DROP TABLE IF EXISTS public.requisitions CASCADE;
DROP TABLE IF EXISTS public.suppliers CASCADE;
DROP TABLE IF EXISTS public.recipe_components CASCADE;
DROP TABLE IF EXISTS public.inventory_items CASCADE;
DROP TABLE IF EXISTS public.product_categories CASCADE;
DROP TABLE IF EXISTS public.register_categories CASCADE;
DROP TABLE IF EXISTS public.registers CASCADE;
DROP TABLE IF EXISTS public.staff_shifts CASCADE;
DROP TABLE IF EXISTS public.staff_rfid_tags CASCADE;
DROP TABLE IF EXISTS public.staff_roles CASCADE;
DROP TABLE IF EXISTS public.staff_records CASCADE;
DROP TABLE IF EXISTS public.company_licenses CASCADE;
DROP TABLE IF EXISTS public.businesses CASCADE;
DROP TABLE IF EXISTS public.user_roles CASCADE;
DROP TABLE IF EXISTS public.user_profiles CASCADE;
DROP TABLE IF EXISTS public.users CASCADE;
DROP TABLE IF EXISTS public.tenants CASCADE;
-- ============================================================================
-- SMEazy POS v3.3.0 — Full Supabase PostgreSQL Cloud Mirror Schema
-- Run this once in the Supabase SQL Editor (https://supabase.com/dashboard).
-- Mirrors every local SQLite table 1-to-1 (35 tables) so:
--   1. Local POS terminals can bidirectionally sync their entire database.
--   2. Remote Executive devices pull read-only JSON snapshots from anywhere.
--   3. The WordPress `SMEazy Bookings` plugin queries live room & Conference Hall
--      availability and submits remote bookings (source='web', is_read=0) that
--      populate the POS Bookings Calendar with an unread notification flag.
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
  password_hash  TEXT NOT NULL DEFAULT '',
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
  id                      TEXT PRIMARY KEY,
  tenant_id               TEXT NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  primary_user_id         TEXT NOT NULL REFERENCES public.users(id),
  name                    TEXT NOT NULL,
  registration_no         TEXT,
  industry_package        TEXT NOT NULL DEFAULT 'hospitality',
  logo_url                TEXT,
  license_number_masked   TEXT,
  license_status          TEXT,
  license_activation_date TEXT,
  license_renewal_date    TEXT,
  is_archived             INTEGER NOT NULL DEFAULT 0,
  created_at              TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at              TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.company_licenses (
  company_id             TEXT PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  license_id             TEXT NOT NULL,
  license_number_masked  TEXT NOT NULL,
  license_number_stored  TEXT NOT NULL,
  anon_company_id        TEXT NOT NULL,
  company_hash           TEXT NOT NULL,
  plan_code              TEXT NOT NULL DEFAULT 'SMEAZY_POS_STANDARD',
  cycle_code             TEXT NOT NULL DEFAULT 'annual',
  renewal_cycle_months   INTEGER DEFAULT 12,
  is_lifetime            INTEGER NOT NULL DEFAULT 0,
  activation_date        TEXT NOT NULL,
  renewal_date           TEXT NOT NULL,
  grace_deadline_at      TEXT NOT NULL,
  grace_hours            INTEGER NOT NULL DEFAULT 48,
  status                 TEXT NOT NULL,
  cert_version           INTEGER NOT NULL DEFAULT 1,
  signed_certificate     TEXT NOT NULL,
  last_seen_utc          TEXT NOT NULL,
  last_verified_at       TEXT,
  updated_at             TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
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


CREATE TABLE IF NOT EXISTS public.staff_rfid_tags (
  id             TEXT PRIMARY KEY,
  business_id    TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id        TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  card_uid       TEXT NOT NULL,
  chip_type      TEXT NOT NULL DEFAULT 'MIFARE_CLASSIC_1K',
  token_hash     TEXT,
  label          TEXT,
  status         TEXT NOT NULL DEFAULT 'ACTIVE',
  provisioned_by TEXT,
  provisioned_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  revoked_at     TEXT,
  revoked_by     TEXT,
  last_tapped_at TEXT,
  updated_at     TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.staff_shifts (
  id               TEXT PRIMARY KEY,
  business_id      TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id          TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  staff_name       TEXT NOT NULL,
  role_type        TEXT NOT NULL DEFAULT 'operational_staff',
  department       TEXT,
  rfid_tag_id      TEXT REFERENCES public.staff_rfid_tags(id) ON DELETE SET NULL,
  rfid_uid         TEXT,
  clock_in_at      TEXT NOT NULL,
  clock_out_at     TEXT,
  duration_minutes INTEGER,
  clock_in_method  TEXT NOT NULL DEFAULT 'rfid',
  clock_out_method TEXT,
  status           TEXT NOT NULL DEFAULT 'open',
  notes            TEXT,
  created_by       TEXT,
  closed_by        TEXT,
  updated_at       TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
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

CREATE TABLE IF NOT EXISTS public.bookings (
  id             TEXT PRIMARY KEY,
  business_id    TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  booking_type   TEXT NOT NULL CHECK (booking_type IN ('room', 'conference_hall')),
  item_id        TEXT REFERENCES public.inventory_items(id) ON DELETE SET NULL,
  space_name     TEXT NOT NULL,
  booking_date   TEXT NOT NULL,
  end_date       TEXT NOT NULL,
  nights         INTEGER NOT NULL DEFAULT 1 CHECK (nights >= 1),
  rate_kes       DOUBLE PRECISION NOT NULL DEFAULT 0,
  customer_name  TEXT NOT NULL,
  customer_phone TEXT,
  customer_email TEXT,
  guests_count   INTEGER NOT NULL DEFAULT 1,
  notes          TEXT,
  status         TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('pending', 'confirmed', 'checked_in', 'completed', 'cancelled')),
  source         TEXT NOT NULL DEFAULT 'pos' CHECK (source IN ('pos', 'web')),
  is_read        INTEGER NOT NULL DEFAULT 1,
  order_id       TEXT REFERENCES public.pos_orders(id) ON DELETE SET NULL,
  created_by     TEXT,
  created_at     TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at     TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_bookings_biz_dates  ON public.bookings(business_id, booking_date, end_date);
CREATE INDEX IF NOT EXISTS idx_bookings_item_dates ON public.bookings(item_id, booking_date, end_date);
CREATE INDEX IF NOT EXISTS idx_bookings_unread     ON public.bookings(business_id, is_read, status);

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

CREATE TABLE IF NOT EXISTS public.event_venues (
  id            TEXT PRIMARY KEY,
  business_id   TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  item_id       TEXT REFERENCES public.inventory_items(id) ON DELETE SET NULL,
  name          TEXT NOT NULL,
  code          TEXT NOT NULL,
  description   TEXT,
  capacity_pax  INTEGER NOT NULL DEFAULT 50,
  pricing_unit  TEXT NOT NULL DEFAULT 'FULL_DAY',
  rate_kes      DOUBLE PRECISION NOT NULL DEFAULT 0,
  deposit_pct   DOUBLE PRECISION NOT NULL DEFAULT 0,
  amenities     TEXT NOT NULL DEFAULT '[]',
  status        TEXT NOT NULL DEFAULT 'READY',
  image_url     TEXT,
  is_active     INTEGER NOT NULL DEFAULT 1,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  notes         TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.fiscal_item_map (
  local_item_id            TEXT PRIMARY KEY REFERENCES public.inventory_items(id) ON DELETE CASCADE,
  business_id              TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  external_id              TEXT NOT NULL UNIQUE,
  risiti_item_id           TEXT,
  item_class_code          TEXT NOT NULL DEFAULT '50202201',
  tax_type                 TEXT NOT NULL DEFAULT 'B',
  item_type_code           TEXT NOT NULL DEFAULT '2',
  quantity_unit            TEXT NOT NULL DEFAULT 'U',
  package_unit             TEXT NOT NULL DEFAULT 'NT',
  synced_at                TEXT,
  updated_at               TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS public.fiscal_outbox (
  id                       TEXT PRIMARY KEY,
  business_id              TEXT NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  local_sale_id            TEXT NOT NULL UNIQUE,
  original_sale_id         TEXT,
  doc_type                 TEXT NOT NULL DEFAULT 'invoice',
  external_id              TEXT NOT NULL UNIQUE,
  idempotency_key          TEXT NOT NULL UNIQUE,
  payload_json             TEXT NOT NULL,
  risiti_invoice_id        TEXT,
  last_request_id          TEXT,
  submission_state         TEXT NOT NULL DEFAULT 'local_pending',
  is_terminal              INTEGER NOT NULL DEFAULT 0,
  is_succeeded             INTEGER NOT NULL DEFAULT 0,
  next_retry_at            TEXT,
  submission_transport     TEXT,
  is_simulated             INTEGER NOT NULL DEFAULT 0,
  kra_invoice_number       TEXT,
  kra_receipt_number       TEXT,
  kra_receipt_signature    TEXT,
  qr_code_data             TEXT,
  error_message            TEXT,
  attempts                 INTEGER NOT NULL DEFAULT 0,
  created_at               TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at               TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
);

-- Idempotent upgrade columns for existing v3.x / v4.0 Supabase deployments
ALTER TABLE public.users ALTER COLUMN password_hash SET DEFAULT '';
ALTER TABLE public.product_categories ADD COLUMN IF NOT EXISTS is_system INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.inventory_items ADD COLUMN IF NOT EXISTS purchase_cost DOUBLE PRECISION;
ALTER TABLE public.inventory_items ADD COLUMN IF NOT EXISTS units_per_cost DOUBLE PRECISION NOT NULL DEFAULT 1;
ALTER TABLE public.stock_takes ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'counter';
ALTER TABLE public.accommodation_rooms ADD COLUMN IF NOT EXISTS readying_at TEXT;
ALTER TABLE public.accommodation_rooms ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS license_number_masked TEXT;
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS license_status TEXT;
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS license_activation_date TEXT;
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS license_renewal_date TEXT;
ALTER TABLE public.company_licenses ADD COLUMN IF NOT EXISTS cycle_code TEXT NOT NULL DEFAULT 'annual';
ALTER TABLE public.company_licenses ADD COLUMN IF NOT EXISTS renewal_cycle_months INTEGER DEFAULT 12;
ALTER TABLE public.company_licenses ADD COLUMN IF NOT EXISTS is_lifetime INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.receipt_templates ADD COLUMN IF NOT EXISTS logo_width_px INTEGER NOT NULL DEFAULT 64;
ALTER TABLE public.bookings ADD COLUMN IF NOT EXISTS venue_id TEXT;
ALTER TABLE public.bookings ADD COLUMN IF NOT EXISTS venue_name_snapshot TEXT;
ALTER TABLE public.bookings ADD COLUMN IF NOT EXISTS pricing_unit TEXT;

-- Enable RLS & grant PostgREST sync access across all mirrored tables
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'tenants','users','user_profiles','user_roles','businesses','company_licenses',
    'staff_records','staff_roles','staff_rfid_tags','staff_shifts','registers','register_categories',
    'product_categories','inventory_items','recipe_components','suppliers',
    'requisitions','requisition_lines','inventory_batches','inventory_movements',
    'stock_takes','stock_take_lines','floor_tables','customers','pos_orders',
    'pos_order_items','payment_records','tab_settlements','refund_requests',
    'kitchen_orders','kitchen_order_items','accommodation_rooms','event_venues','bookings',
    'business_settings','receipt_templates','wallet_ledger','audit_logs',
    'table_service_requests','fiscal_item_map','fiscal_outbox'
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

-- ── PUBLIC WORDPRESS BOOKING RPCs (Zero PII, Atomic Double-Booking Protection) ──

CREATE OR REPLACE FUNCTION public.get_public_businesses()
RETURNS TABLE(id TEXT, name TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT b.id, b.name
  FROM public.businesses b
  WHERE COALESCE(b.is_archived, 0) = 0
  ORDER BY b.created_at ASC;
$$;

CREATE OR REPLACE FUNCTION public.get_public_booking_catalog(p_business_id TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_biz RECORD;
  v_rooms JSONB;
  v_venues JSONB;
BEGIN
  IF p_business_id IS NULL OR btrim(p_business_id) = '' THEN
    SELECT id, name INTO v_biz FROM public.businesses WHERE COALESCE(is_archived, 0) = 0 ORDER BY created_at ASC LIMIT 1;
  ELSE
    SELECT id, name INTO v_biz FROM public.businesses WHERE id = p_business_id LIMIT 1;
  END IF;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'No active business found in Supabase yet — run Push/Sync from SMEazy POS first.');
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', v.id,
    'item_id', v.item_id,
    'name', v.name,
    'code', v.code,
    'capacity_pax', v.capacity_pax,
    'pricing_unit', v.pricing_unit,
    'rate_kes', COALESCE(v.rate_kes, 0),
    'deposit_pct', COALESCE(v.deposit_pct, 0),
    'description', COALESCE(v.description, ''),
    'amenities', COALESCE(v.amenities, '[]'),
    'status', COALESCE(v.status, 'READY')
  ) ORDER BY v.sort_order ASC, v.name ASC), '[]'::jsonb)
  INTO v_venues
  FROM public.event_venues v
  WHERE v.business_id = v_biz.id
    AND v.is_active = 1
    AND COALESCE(v.status, 'READY') <> 'MAINTENANCE';

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'item_id', i.id,
    'name', i.name,
    'sku', i.sku,
    'nightly_rate', COALESCE(i.sale_price, 0),
    'description', COALESCE(i.description, ''),
    'status', COALESCE(r.status, 'ready')
  ) ORDER BY i.name ASC), '[]'::jsonb)
  INTO v_rooms
  FROM public.inventory_items i
  JOIN public.product_categories c ON c.id = i.category_id
  LEFT JOIN public.accommodation_rooms r ON r.item_id = i.id AND r.business_id = i.business_id
  WHERE i.business_id = v_biz.id
    AND i.is_active = 1
    AND (
      LOWER(COALESCE(c.department, '')) = 'accommodation'
      OR LOWER(COALESCE(c.name, '')) IN ('accommodation', 'accomodation')
    );

  RETURN jsonb_build_object(
    'ok', true,
    'business_id', v_biz.id,
    'business_name', v_biz.name,
    'venues', v_venues,
    'rooms', v_rooms
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_public_booked_dates(
  p_business_id TEXT,
  p_booking_type TEXT,
  p_item_id TEXT DEFAULT NULL,
  p_start_date TEXT DEFAULT NULL,
  p_end_date TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_start DATE := COALESCE(NULLIF(btrim(p_start_date), '')::DATE, CURRENT_DATE);
  v_end   DATE := COALESCE(NULLIF(btrim(p_end_date), '')::DATE, CURRENT_DATE + 120);
  v_type  TEXT := CASE WHEN LOWER(btrim(COALESCE(p_booking_type, ''))) IN ('venue','event_venue','conference_hall') THEN 'conference_hall' ELSE LOWER(btrim(COALESCE(p_booking_type, ''))) END;
  v_dates TEXT[];
BEGIN
  IF v_type NOT IN ('room', 'conference_hall') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Invalid booking_type');
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT to_char(gs::DATE, 'YYYY-MM-DD')
    FROM (
      SELECT generate_series(
        GREATEST(b.booking_date::DATE, v_start),
        LEAST(b.end_date::DATE, v_end),
        interval '1 day'
      ) AS gs
      FROM public.bookings b
      WHERE b.business_id = p_business_id
        AND b.booking_type = v_type
        AND b.status IN ('pending', 'confirmed', 'checked_in')
        AND (
          (v_type = 'room' AND b.item_id = p_item_id)
          OR (v_type = 'conference_hall' AND (b.venue_id = p_item_id OR b.item_id = p_item_id))
        )
        AND b.booking_date::DATE <= v_end
        AND b.end_date::DATE >= v_start

      UNION

      SELECT CURRENT_DATE::TIMESTAMP AS gs
      FROM public.accommodation_rooms r
      WHERE v_type = 'room'
        AND r.business_id = p_business_id
        AND r.item_id = p_item_id
        AND r.status = 'occupied'
        AND CURRENT_DATE BETWEEN v_start AND v_end
    ) sub
    ORDER BY 1
  ) INTO v_dates;

  RETURN jsonb_build_object(
    'ok', true,
    'booking_type', v_type,
    'item_id', p_item_id,
    'booked_dates', to_jsonb(COALESCE(v_dates, ARRAY[]::TEXT[]))
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.create_public_web_booking(
  p_business_id TEXT,
  p_booking_type TEXT,
  p_item_id TEXT,
  p_booking_date TEXT,
  p_nights INTEGER,
  p_customer_name TEXT,
  p_customer_phone TEXT,
  p_customer_email TEXT DEFAULT NULL,
  p_guests_count INTEGER DEFAULT 1,
  p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_type         TEXT := CASE WHEN LOWER(btrim(COALESCE(p_booking_type, ''))) IN ('venue','event_venue','conference_hall') THEN 'conference_hall' ELSE LOWER(btrim(COALESCE(p_booking_type, ''))) END;
  v_start        DATE;
  v_nights       INTEGER := GREATEST(1, LEAST(30, COALESCE(p_nights, 1)));
  v_end          DATE;
  v_start_iso    TEXT;
  v_end_iso      TEXT;
  v_item_id      TEXT := NULLIF(btrim(COALESCE(p_item_id, '')), '');
  v_venue_id     TEXT := NULL;
  v_space_name   TEXT;
  v_pricing_unit TEXT := 'NIGHTLY';
  v_rate_kes     DOUBLE PRECISION;
  v_conflict     INTEGER;
  v_room_occ     INTEGER;
  v_id           TEXT;
  v_ref          TEXT;
  v_now          TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS');
BEGIN
  IF v_type NOT IN ('room', 'conference_hall') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BAD_REQUEST', 'message', 'Select either an Accommodation Room or an Event Venue.');
  END IF;
  IF btrim(COALESCE(p_customer_name, '')) = '' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BAD_REQUEST', 'message', 'Full name is required.');
  END IF;
  IF btrim(COALESCE(p_customer_phone, '')) = '' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BAD_REQUEST', 'message', 'Phone number is required.');
  END IF;

  BEGIN
    v_start := btrim(p_booking_date)::DATE;
  EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BAD_REQUEST', 'message', 'Invalid booking date format (expected YYYY-MM-DD).');
  END;

  IF v_start < CURRENT_DATE THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BAD_REQUEST', 'message', 'Cannot book a date in the past.');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(p_business_id || ':' || v_type || ':' || COALESCE(v_item_id, 'venue')));

  IF v_type = 'conference_hall' THEN
    SELECT v.id, v.item_id, v.name, v.pricing_unit,
           CASE WHEN v.pricing_unit = 'PER_EVENT' THEN COALESCE(v.rate_kes, 0) ELSE COALESCE(v.rate_kes, 0) * v_nights END
    INTO v_venue_id, v_item_id, v_space_name, v_pricing_unit, v_rate_kes
    FROM public.event_venues v
    WHERE v.business_id = p_business_id
      AND v.is_active = 1
      AND COALESCE(v.status, 'READY') <> 'MAINTENANCE'
      AND (v.id = v_item_id OR v.item_id = v_item_id)
    LIMIT 1;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND', 'message', 'Selected event venue is no longer available.');
    END IF;

    v_end := CASE WHEN v_pricing_unit IN ('HOURLY', 'HALF_DAY') THEN v_start ELSE v_start + (v_nights - 1) END;
    v_start_iso := to_char(v_start, 'YYYY-MM-DD');
    v_end_iso := to_char(v_end, 'YYYY-MM-DD');

    SELECT COUNT(*) INTO v_conflict
    FROM public.bookings
    WHERE business_id = p_business_id
      AND booking_type = 'conference_hall'
      AND (venue_id = v_venue_id OR (v_item_id IS NOT NULL AND item_id = v_item_id))
      AND status IN ('pending', 'confirmed', 'checked_in')
      AND booking_date <= v_end_iso
      AND end_date >= v_start_iso;

    IF v_conflict > 0 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'CONFLICT', 'message', v_space_name || ' is already booked on the selected date. Please pick another date or venue.');
    END IF;
  ELSE
    v_end := v_start + (v_nights - 1);
    v_start_iso := to_char(v_start, 'YYYY-MM-DD');
    v_end_iso := to_char(v_end, 'YYYY-MM-DD');

    IF v_item_id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BAD_REQUEST', 'message', 'Please choose a room.');
    END IF;

    SELECT i.name, COALESCE(i.sale_price, 0) * v_nights
    INTO v_space_name, v_rate_kes
    FROM public.inventory_items i
    JOIN public.product_categories c ON c.id = i.category_id
    WHERE i.id = v_item_id
      AND i.business_id = p_business_id
      AND i.is_active = 1
      AND (
        LOWER(COALESCE(c.department, '')) = 'accommodation'
        OR LOWER(COALESCE(c.name, '')) IN ('accommodation', 'accomodation')
      );

    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND', 'message', 'Selected room is no longer available.');
    END IF;

    SELECT COUNT(*) INTO v_conflict
    FROM public.bookings
    WHERE business_id = p_business_id
      AND booking_type = 'room'
      AND item_id = v_item_id
      AND status IN ('pending', 'confirmed', 'checked_in')
      AND booking_date <= v_end_iso
      AND end_date >= v_start_iso;

    IF v_conflict > 0 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'CONFLICT', 'message', v_space_name || ' is already booked for the selected date(s). Please pick another date or room.');
    END IF;

    IF CURRENT_DATE BETWEEN v_start AND v_end THEN
      SELECT COUNT(*) INTO v_room_occ
      FROM public.accommodation_rooms
      WHERE business_id = p_business_id AND item_id = v_item_id AND status = 'occupied';
      IF v_room_occ > 0 THEN
        RETURN jsonb_build_object('ok', false, 'code', 'CONFLICT', 'message', v_space_name || ' is currently occupied today. Please select another room or future date.');
      END IF;
    END IF;
  END IF;

  v_id := gen_random_uuid()::TEXT;
  v_ref := 'BK-' || UPPER(SUBSTRING(REPLACE(v_id, '-', '') FROM 1 FOR 8));

  INSERT INTO public.bookings (
    id, business_id, booking_type, item_id, venue_id, space_name, venue_name_snapshot, pricing_unit,
    booking_date, end_date, nights, rate_kes,
    customer_name, customer_phone, customer_email, guests_count, notes, status, source, is_read,
    created_by, created_at, updated_at
  ) VALUES (
    v_id, p_business_id, v_type, v_item_id, v_venue_id, v_space_name, v_space_name, v_pricing_unit,
    v_start_iso, v_end_iso, v_nights, ROUND(v_rate_kes::NUMERIC, 2),
    btrim(p_customer_name), btrim(p_customer_phone), NULLIF(btrim(COALESCE(p_customer_email, '')), ''),
    GREATEST(1, COALESCE(p_guests_count, 1)), NULLIF(btrim(COALESCE(p_notes, '')), ''),
    'pending', 'web', 0, 'wordpress_web', v_now, v_now
  );

  RETURN jsonb_build_object(
    'ok', true,
    'booking_id', v_id,
    'reference', v_ref,
    'space_name', v_space_name,
    'venue_id', v_venue_id,
    'pricing_unit', v_pricing_unit,
    'booking_date', v_start_iso,
    'end_date', v_end_iso,
    'nights', v_nights,
    'rate_kes', ROUND(v_rate_kes::NUMERIC, 2),
    'status', 'pending'
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_public_businesses() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_booking_catalog(TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_booked_dates(TEXT, TEXT, TEXT, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_public_web_booking(TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, INTEGER, TEXT) TO anon, authenticated;

-- Reload PostgREST schema cache so SMEazy POS sync sees new columns/tables immediately
NOTIFY pgrst, 'reload schema';
