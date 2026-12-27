-- =============================================================================
-- SMEazy POS v4.1.0 — Receipt Template Logo Size, Multi-Cycle / Lifetime Licenses,
-- and Risiti Direct API (BYOK) eTIMS Fiscal Integration Tables
-- =============================================================================

-- 1. Configurable receipt / order-note logo width (clamped 24..240 px; defaults match prior visual size)
ALTER TABLE receipt_templates ADD COLUMN logo_width_px INTEGER NOT NULL DEFAULT 64;
UPDATE receipt_templates SET logo_width_px = 40 WHERE template_type = 'order_note' AND logo_width_px = 64;

-- 2. Variable licensing cycles (monthly / semiannual / annual / lifetime) on company_licenses
ALTER TABLE company_licenses ADD COLUMN cycle_code TEXT NOT NULL DEFAULT 'annual';
ALTER TABLE company_licenses ADD COLUMN renewal_cycle_months INTEGER DEFAULT 12;
ALTER TABLE company_licenses ADD COLUMN is_lifetime INTEGER NOT NULL DEFAULT 0;

-- 3. Per-company Risiti Direct API (BYOK) fiscal configuration (NEVER synced to cloud snapshots!)
CREATE TABLE IF NOT EXISTS company_fiscal_config (
  company_id               TEXT PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  provider                 TEXT NOT NULL DEFAULT 'risiti_direct',
  environment              TEXT NOT NULL DEFAULT 'sandbox' CHECK (environment IN ('sandbox', 'production')),
  api_key_enc              TEXT,
  api_key_masked           TEXT,
  webhook_secret_enc       TEXT,
  enabled                  INTEGER NOT NULL DEFAULT 0,
  kra_connection_ready     INTEGER NOT NULL DEFAULT 0,
  auto_submit_on_checkout  INTEGER NOT NULL DEFAULT 1,
  webhook_endpoint_id      TEXT,
  kra_codes_cache_json     TEXT,
  kra_codes_cached_at      TEXT,
  last_submission_transport TEXT,
  last_is_simulated        INTEGER NOT NULL DEFAULT 0,
  updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 4. KRA Item Classification & Tax Type Mapping (Tax types strictly A|B|C|D — never legacy E)
CREATE TABLE IF NOT EXISTS fiscal_item_map (
  local_item_id            TEXT PRIMARY KEY REFERENCES inventory_items(id) ON DELETE CASCADE,
  business_id              TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  external_id              TEXT NOT NULL UNIQUE,
  risiti_item_id           TEXT,
  item_class_code          TEXT NOT NULL DEFAULT '50202201',
  tax_type                 TEXT NOT NULL DEFAULT 'B' CHECK (tax_type IN ('A', 'B', 'C', 'D')),
  item_type_code           TEXT NOT NULL DEFAULT '2',
  quantity_unit            TEXT NOT NULL DEFAULT 'U',
  package_unit             TEXT NOT NULL DEFAULT 'NT',
  synced_at                TEXT,
  updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_fiscal_item_map_biz ON fiscal_item_map(business_id);

-- 5. Offline-safe Fiscal Outbox (immutable payload_json + Idempotency-Key committed in checkout tx)
CREATE TABLE IF NOT EXISTS fiscal_outbox (
  id                       TEXT PRIMARY KEY,
  business_id              TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  local_sale_id            TEXT NOT NULL UNIQUE,
  original_sale_id         TEXT,
  doc_type                 TEXT NOT NULL DEFAULT 'invoice' CHECK (doc_type IN ('invoice', 'credit_note')),
  external_id              TEXT NOT NULL UNIQUE,
  idempotency_key          TEXT NOT NULL UNIQUE,
  payload_json             TEXT NOT NULL,
  risiti_invoice_id        TEXT,
  last_request_id          TEXT,
  submission_state         TEXT NOT NULL DEFAULT 'local_pending' CHECK (
    submission_state IN ('local_pending', 'queued', 'submitting_to_kra', 'waiting_for_kra', 'completed', 'action_required')
  ),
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
  created_at               TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_fiscal_outbox_biz_state ON fiscal_outbox(business_id, submission_state, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_fiscal_outbox_risiti_id ON fiscal_outbox(risiti_invoice_id);
CREATE INDEX IF NOT EXISTS idx_fiscal_outbox_orig_sale ON fiscal_outbox(original_sale_id);

-- 6. Webhook Delivery Deduplication (`X-Risiti-Delivery`)
CREATE TABLE IF NOT EXISTS fiscal_webhook_events (
  delivery_id              TEXT PRIMARY KEY,
  event_type               TEXT,
  received_at              TEXT NOT NULL DEFAULT (datetime('now'))
);
