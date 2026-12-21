-- =============================================================================
-- SMEazy POS v3.4.0 — Offline-First Company-Scoped Licensing
-- Stores license state locally inside each client's individual company record
-- so venues operate 100% offline while tracking +12m renewal, 48h grace period,
-- and monotonic clock-rollback protection.
-- =============================================================================

CREATE TABLE IF NOT EXISTS company_licenses (
  company_id             TEXT PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  license_id             TEXT NOT NULL,
  license_number_masked  TEXT NOT NULL,
  license_number_stored  TEXT NOT NULL,
  anon_company_id        TEXT NOT NULL,
  company_hash           TEXT NOT NULL,
  plan_code              TEXT NOT NULL DEFAULT 'SMEAZY_POS_STANDARD',
  activation_date        TEXT NOT NULL,
  renewal_date           TEXT NOT NULL,
  grace_deadline_at      TEXT NOT NULL,
  grace_hours            INTEGER NOT NULL DEFAULT 48,
  status                 TEXT NOT NULL CHECK (status IN ('ACTIVE', 'EXPIRED_GRACE', 'DISCONNECTED', 'SUSPENDED')),
  cert_version           INTEGER NOT NULL DEFAULT 1,
  signed_certificate     TEXT NOT NULL,
  last_seen_utc          TEXT NOT NULL,
  last_verified_at       TEXT,
  updated_at             TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_company_licenses_status ON company_licenses(status);
CREATE INDEX IF NOT EXISTS idx_company_licenses_renewal ON company_licenses(renewal_date);

-- Summary columns directly on the company record (businesses) for convenient inspection & backup parity
ALTER TABLE businesses ADD COLUMN license_number_masked TEXT;
ALTER TABLE businesses ADD COLUMN license_status TEXT;
ALTER TABLE businesses ADD COLUMN license_activation_date TEXT;
ALTER TABLE businesses ADD COLUMN license_renewal_date TEXT;
