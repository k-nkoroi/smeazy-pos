-- ============================================================================
-- SMEazy POS v4.2.0 — Cross-Platform Zero-Port Sync Outbox, Append-Only Ledgers
-- & Cloud Backup Metadata (Offline-First, Multi-Device Convergence)
-- ============================================================================

-- 1. Per-company cloud sync configuration (never synced to cloud; tokens stored encrypted)
CREATE TABLE IF NOT EXISTS sync_config (
  company_id               TEXT PRIMARY KEY,
  device_id                TEXT NOT NULL,
  device_name              TEXT NOT NULL DEFAULT '',
  runtime_mode             TEXT NOT NULL DEFAULT 'HOST_SERVER'
                           CHECK (runtime_mode IN ('HOST_SERVER', 'LAN_CLIENT', 'STANDALONE_MOBILE')),
  supabase_url             TEXT,
  supabase_anon_key        TEXT,
  sync_enabled             INTEGER NOT NULL DEFAULT 0,
  auth_email               TEXT,
  auth_user_id             TEXT,
  access_token_enc         TEXT,
  refresh_token_enc        TEXT,
  access_token_expires_at  TEXT,
  last_pull_cursor         INTEGER NOT NULL DEFAULT 0,
  last_pull_at             TEXT,
  last_push_at             TEXT,
  last_backup_at           TEXT,
  last_backup_size_bytes   INTEGER,
  last_error               TEXT,
  updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 2. Transactional outbox queue (commits atomically with local SQLite writes)
CREATE TABLE IF NOT EXISTS sync_outbox (
  id              TEXT PRIMARY KEY,
  company_id      TEXT NOT NULL,
  table_name      TEXT NOT NULL,
  record_id       TEXT NOT NULL,
  operation       TEXT NOT NULL CHECK (operation IN ('UPSERT', 'DELETE', 'LEDGER_APPEND')),
  payload_json    TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SYNCED', 'FAILED')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_retry_at   TEXT,
  last_error      TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  synced_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_sync_outbox_queue   ON sync_outbox(status, next_retry_at, created_at);
CREATE INDEX IF NOT EXISTS idx_sync_outbox_company ON sync_outbox(company_id, status);

-- 3. Immutable append-only inventory ledger (prevents multi-device offline stock clobbering)
CREATE TABLE IF NOT EXISTS inventory_ledger_events (
  id                 TEXT PRIMARY KEY,
  company_id         TEXT NOT NULL,
  item_id            TEXT NOT NULL,
  batch_id           TEXT,
  delta_qty          REAL NOT NULL,
  reason             TEXT NOT NULL CHECK (reason IN (
                       'SALE', 'VOID', 'RESTOCK', 'PREP_IN', 'PREP_OUT',
                       'WASTE', 'STOCK_TAKE_ADJ', 'TRANSFER'
                     )),
  reference_id       TEXT,
  device_id          TEXT NOT NULL,
  idempotency_key    TEXT NOT NULL UNIQUE,
  created_by_user_id TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_inv_ledger_company_item ON inventory_ledger_events(company_id, item_id, created_at);

-- 4. Immutable append-only payment ledger (prevents multi-device offline revenue clobbering)
CREATE TABLE IF NOT EXISTS payment_ledger_events (
  id                 TEXT PRIMARY KEY,
  company_id         TEXT NOT NULL,
  order_sync_id      TEXT NOT NULL,
  method             TEXT NOT NULL,
  amount             REAL NOT NULL,
  reference          TEXT,
  status             TEXT NOT NULL CHECK (status IN ('RECORDED', 'VOIDED', 'REFUNDED')),
  device_id          TEXT NOT NULL,
  idempotency_key    TEXT NOT NULL UNIQUE,
  created_by_user_id TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pay_ledger_company_order ON payment_ledger_events(company_id, order_sync_id, created_at);

-- 5. Stable UUID sync identity & soft-delete metadata map
CREATE TABLE IF NOT EXISTS sync_id_map (
  table_name TEXT NOT NULL,
  local_id   TEXT NOT NULL,
  sync_id    TEXT NOT NULL UNIQUE,
  device_id  TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT,
  PRIMARY KEY (table_name, local_id)
);

-- 6. Cloud backup snapshot registry (local audit mirror of pos-backups uploads)
CREATE TABLE IF NOT EXISTS sync_snapshots (
  id              TEXT PRIMARY KEY,
  company_id      TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  storage_path    TEXT NOT NULL,
  sha256          TEXT NOT NULL,
  schema_version  TEXT NOT NULL,
  size_bytes      INTEGER NOT NULL,
  row_counts_json TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sync_snapshots_company ON sync_snapshots(company_id, created_at DESC);
