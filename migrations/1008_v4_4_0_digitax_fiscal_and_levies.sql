-- =============================================================================
-- SMEazy POS v4.4.0 — DigiTax Kenya (eTIMS OSCU) BYOK Fiscal Integration,
-- Hospitality Levies (Catering Levy / Service Charge) & Offline QR Support
-- =============================================================================
-- Extends shipped migration 1005 (company_fiscal_config, fiscal_item_map,
-- fiscal_outbox, fiscal_webhook_events) without modifying any prior migration.

-- 1. DigiTax company-scoped BYOK settings (NEVER synced to cloud snapshots!)
ALTER TABLE company_fiscal_config ADD COLUMN digitax_business_id TEXT;
ALTER TABLE company_fiscal_config ADD COLUMN auth_header_mode TEXT NOT NULL DEFAULT 'bearer';
ALTER TABLE company_fiscal_config ADD COLUMN callback_url TEXT;
ALTER TABLE company_fiscal_config ADD COLUMN default_catering_levy_pct REAL NOT NULL DEFAULT 0;
ALTER TABLE company_fiscal_config ADD COLUMN default_service_charge_pct REAL NOT NULL DEFAULT 0;

-- 2. DigiTax item ID + per-item hospitality Catering Levy rate (e.g., 2%)
ALTER TABLE fiscal_item_map ADD COLUMN digitax_item_id TEXT;
ALTER TABLE fiscal_item_map ADD COLUMN catering_levy_pct REAL NOT NULL DEFAULT 0;

-- 3. DigiTax sale/credit-note tracking, offline QR URL & hospitality levies on fiscal_outbox
ALTER TABLE fiscal_outbox ADD COLUMN provider TEXT NOT NULL DEFAULT 'digitax';
ALTER TABLE fiscal_outbox ADD COLUMN trader_invoice_number TEXT;
ALTER TABLE fiscal_outbox ADD COLUMN digitax_sale_id TEXT;
ALTER TABLE fiscal_outbox ADD COLUMN offline_qr_url TEXT;
ALTER TABLE fiscal_outbox ADD COLUMN etims_qr_url TEXT;
ALTER TABLE fiscal_outbox ADD COLUMN credit_note_reason_code TEXT;
ALTER TABLE fiscal_outbox ADD COLUMN catering_levy_amount REAL NOT NULL DEFAULT 0;
ALTER TABLE fiscal_outbox ADD COLUMN service_charge_amount REAL NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_fiscal_outbox_digitax_id ON fiscal_outbox(digitax_sale_id);
CREATE INDEX IF NOT EXISTS idx_fiscal_outbox_trader_inv ON fiscal_outbox(business_id, trader_invoice_number);
