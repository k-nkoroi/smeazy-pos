-- ============================================================================
-- SMEazy POS Local SQLite Migration: Table Service Requests & Response Analytics
-- Place in: migrations/ directory of SMEazy POS
-- ============================================================================

CREATE TABLE IF NOT EXISTS table_service_requests (
    id TEXT PRIMARY KEY NOT NULL,
    table_number INTEGER NOT NULL,
    request_type TEXT NOT NULL CHECK (request_type IN ('CALL_WAITER', 'REQUEST_BILL')),
    payment_method TEXT CHECK (payment_method IS NULL OR payment_method IN ('MPESA', 'CASH_CARD')),
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACKNOWLEDGED', 'COMPLETED', 'CANCELLED')),
    customer_note TEXT,
    created_at TEXT NOT NULL,
    acknowledged_at TEXT,
    completed_at TEXT,
    handled_by_user_id TEXT,
    response_time_seconds INTEGER,
    synced_from_supabase INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_table_service_requests_status ON table_service_requests(status);
CREATE INDEX IF NOT EXISTS idx_table_service_requests_table_num ON table_service_requests(table_number);
