-- SMEazy POS v4.3.0 — Offline-First Staff RFID Tags & Shift Attendance Management
-- Reuses existing USB PN532 (MIFARE Classic 1K Block 4) & Android NFC (M1 + NTAG 21x) hardware.

CREATE TABLE IF NOT EXISTS staff_rfid_tags (
    id              TEXT PRIMARY KEY,
    business_id     TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    card_uid        TEXT NOT NULL,
    chip_type       TEXT NOT NULL DEFAULT 'MIFARE_CLASSIC_1K',
    token_hash      TEXT,
    label           TEXT,
    status          TEXT NOT NULL DEFAULT 'ACTIVE',
    provisioned_by  TEXT,
    provisioned_at  TEXT NOT NULL DEFAULT (datetime('now')),
    revoked_at      TEXT,
    revoked_by      TEXT,
    last_tapped_at  TEXT,
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_staff_rfid_active_uid
    ON staff_rfid_tags(business_id, card_uid)
    WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_staff_rfid_user
    ON staff_rfid_tags(business_id, user_id, status);

CREATE TABLE IF NOT EXISTS staff_shifts (
    id                TEXT PRIMARY KEY,
    business_id       TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    staff_name        TEXT NOT NULL,
    role_type         TEXT NOT NULL DEFAULT 'operational_staff',
    department        TEXT,
    rfid_tag_id       TEXT REFERENCES staff_rfid_tags(id) ON DELETE SET NULL,
    rfid_uid          TEXT,
    clock_in_at       TEXT NOT NULL,
    clock_out_at      TEXT,
    duration_minutes  INTEGER,
    clock_in_method   TEXT NOT NULL DEFAULT 'rfid',
    clock_out_method  TEXT,
    status            TEXT NOT NULL DEFAULT 'open',
    notes             TEXT,
    created_by        TEXT,
    closed_by         TEXT,
    updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_staff_shifts_one_open_per_user
    ON staff_shifts(business_id, user_id)
    WHERE status = 'open';

CREATE INDEX IF NOT EXISTS idx_staff_shifts_biz_status
    ON staff_shifts(business_id, status, clock_in_at DESC);

CREATE INDEX IF NOT EXISTS idx_staff_shifts_biz_user
    ON staff_shifts(business_id, user_id, clock_in_at DESC);
