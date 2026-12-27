-- SMEazy Digital Solutions — Off-Server Backup Mirror Schema (Cloudflare D1 / SQLite)
-- Mirrors WordPress `wp_smeazy_*` licensing tables (never stores plaintext license keys or Ed25519 private keys).

CREATE TABLE IF NOT EXISTS smeazy_agreement_versions (
  version_code TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  canonical_text TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 0,
  published_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS smeazy_orders (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL DEFAULT 0,
  order_type TEXT NOT NULL DEFAULT 'NEW_LICENSE',
  target_license_id TEXT,
  payment_provider TEXT NOT NULL,
  payment_ref TEXT NOT NULL UNIQUE,
  external_tracking_id TEXT,
  cycle_code TEXT NOT NULL DEFAULT 'annual',
  cycle_months INTEGER NOT NULL DEFAULT 12,
  is_lifetime INTEGER NOT NULL DEFAULT 0,
  regular_price_kes REAL NOT NULL DEFAULT 0,
  discount_kes REAL NOT NULL DEFAULT 0,
  offer_label TEXT,
  offer_valid_until TEXT,
  amount_kes REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'KES',
  status TEXT NOT NULL DEFAULT 'PENDING',
  verified_by_user_id INTEGER,
  verified_at TEXT,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS smeazy_agreement_acceptances (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  order_id TEXT NOT NULL UNIQUE,
  agreement_version TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  ip_address TEXT NOT NULL,
  user_agent TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS smeazy_licenses (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL DEFAULT 0,
  product_slug TEXT NOT NULL DEFAULT 'smeazy-pos',
  acceptance_id TEXT,
  order_id TEXT,
  license_key_hash TEXT NOT NULL UNIQUE,
  license_key_enc TEXT NOT NULL,
  license_key_masked TEXT NOT NULL,
  plan_code TEXT NOT NULL,
  cycle_code TEXT NOT NULL DEFAULT 'annual',
  renewal_cycle_months INTEGER NOT NULL DEFAULT 12,
  is_lifetime INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  activated_at TEXT,
  activation_date_locked INTEGER NOT NULL DEFAULT 0,
  renewal_at TEXT,
  grace_hours INTEGER NOT NULL DEFAULT 48,
  anon_company_id TEXT UNIQUE,
  company_hash TEXT UNIQUE,
  rebind_count INTEGER NOT NULL DEFAULT 0,
  last_rebound_at TEXT,
  last_heartbeat_at TEXT,
  cert_version INTEGER NOT NULL DEFAULT 1,
  provision_type TEXT NOT NULL DEFAULT 'PURCHASED',
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS smeazy_license_events (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor_user_id INTEGER,
  payload_json TEXT NOT NULL,
  ip_address TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_receipts (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS snapshot_registry (
  snapshot_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  storage_backend TEXT NOT NULL,
  r2_object_key TEXT,
  record_counts_json TEXT NOT NULL
);
