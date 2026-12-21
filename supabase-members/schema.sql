-- =============================================================================
-- SMEazy POS — Members' Loyalty & NTAG 21x RFID Points Wallet
-- 2nd Free-Tier Supabase Project Schema (Datastream 2 — Completely Isolated
-- from Project 1's 34-table POS full-system sync).
--
-- Run once in your 2nd Supabase project's SQL Editor.
-- All balance mutations execute strictly inside PostgreSQL ACID RPC functions
-- called by Supabase Edge Functions using service_role (Server-Side Truth).
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ── 1. Runtime Configuration (replaces AWS SSM Standard parameters) ──────────
CREATE TABLE IF NOT EXISTS public.program_config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO public.program_config (key, value) VALUES
  ('kes_to_points_rate',          '1'),
  ('pin_threshold_points',        '500'),
  ('require_member_pin',          'false'),
  ('discount_rules',              '{"defaultDiscountPct":10,"skuOverrides":{}}'),
  ('manual_payment_instructions', 'Pay via M-Pesa Paybill/Till or Cash at reception, then submit your M-Pesa confirmation code or verify with the cashier to credit your points wallet.')
ON CONFLICT (key) DO NOTHING;

-- ── 2. Member Profile & Authoritative Points Wallet ──────────────────────────
CREATE TABLE IF NOT EXISTS public.member_profiles (
  member_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_user_id        UUID UNIQUE,
  phone               TEXT NOT NULL UNIQUE,
  name                TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'FROZEN')),
  points_balance      INTEGER NOT NULL DEFAULT 0 CHECK (points_balance >= 0),
  pin_hash            TEXT,
  always_require_pin  BOOLEAN NOT NULL DEFAULT TRUE,
  failed_pin_attempts INTEGER NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_member_profiles_phone ON public.member_profiles (phone);
CREATE INDEX IF NOT EXISTS idx_member_profiles_auth_user ON public.member_profiles (auth_user_id);

-- ── 3. Bound RFID Cards (MIFARE Classic 1K Block 4 & NTAG 213/215/216) ───────
CREATE TABLE IF NOT EXISTS public.member_cards (
  card_uid            TEXT PRIMARY KEY,
  member_id           UUID NOT NULL REFERENCES public.member_profiles(member_id) ON DELETE CASCADE,
  chip_type           TEXT NOT NULL CHECK (chip_type IN ('MIFARE_CLASSIC_1K', 'NTAG213', 'NTAG215', 'NTAG216')),
  status              TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
  key_id              TEXT NOT NULL,
  block4_token_hash   TEXT,
  last_ctr            INTEGER NOT NULL DEFAULT 0 CHECK (last_ctr >= 0),
  originality_sig_hex TEXT,
  label               TEXT,
  replay_attempts     INTEGER NOT NULL DEFAULT 0,
  last_anomaly_at     TIMESTAMPTZ,
  provisioned_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at          TIMESTAMPTZ,
  revoked_reason      TEXT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Idempotent v3.3.2 upgrade for existing 2nd Supabase databases (adds MIFARE Classic 1K + block4_token_hash):
ALTER TABLE public.member_cards ADD COLUMN IF NOT EXISTS block4_token_hash TEXT;
ALTER TABLE public.member_cards DROP CONSTRAINT IF EXISTS member_cards_chip_type_check;
ALTER TABLE public.member_cards
  ADD CONSTRAINT member_cards_chip_type_check
  CHECK (chip_type IN ('MIFARE_CLASSIC_1K', 'NTAG213', 'NTAG215', 'NTAG216'));

CREATE INDEX IF NOT EXISTS idx_member_cards_member_id ON public.member_cards (member_id);

-- ── 4. Immutable Points Ledger (Append-Only) ─────────────────────────────────
CREATE TABLE IF NOT EXISTS public.member_ledger_txns (
  txn_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id       UUID NOT NULL REFERENCES public.member_profiles(member_id) ON DELETE RESTRICT,
  type            TEXT NOT NULL CHECK (type IN ('TOPUP', 'REDEMPTION', 'REVERSAL')),
  points_delta    INTEGER NOT NULL,
  kes_equivalent  NUMERIC(12, 2) NOT NULL,
  pos_order_id    TEXT,
  mpesa_receipt   TEXT,
  receipt_ref     TEXT,
  payment_method  TEXT NOT NULL DEFAULT 'MPESA_STK',
  verified_by     TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  notes           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Idempotent v4.0.0 upgrade for existing 2nd Supabase databases (manual Cash / offline M-Pesa tracking):
ALTER TABLE public.member_ledger_txns ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'MPESA_STK';
ALTER TABLE public.member_ledger_txns ADD COLUMN IF NOT EXISTS verified_by TEXT;

CREATE INDEX IF NOT EXISTS idx_member_ledger_member_ts ON public.member_ledger_txns (member_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_member_ledger_mpesa_receipt
  ON public.member_ledger_txns (UPPER(TRIM(mpesa_receipt)))
  WHERE mpesa_receipt IS NOT NULL AND TRIM(mpesa_receipt) <> '';

-- ── 5. Idempotency & M-Pesa STK Push Locks ───────────────────────────────────
CREATE TABLE IF NOT EXISTS public.idem_locks (
  idempotency_key     TEXT PRIMARY KEY,
  status              TEXT NOT NULL CHECK (status IN ('PENDING', 'COMPLETED', 'FAILED')),
  checkout_request_id TEXT UNIQUE,
  member_id           UUID NOT NULL REFERENCES public.member_profiles(member_id) ON DELETE RESTRICT,
  amount_kes          NUMERIC(12, 2) NOT NULL,
  phone               TEXT,
  mpesa_receipt       TEXT,
  receipt_ref         TEXT,
  result_desc         TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_idem_locks_pending_created
  ON public.idem_locks (status, created_at)
  WHERE status = 'PENDING';

-- ── 6. Short-Lived Server-Side POS Quotes (10-minute expiry) ─────────────────
CREATE TABLE IF NOT EXISTS public.pos_quotes (
  quote_id             TEXT PRIMARY KEY,
  pos_order_id         TEXT NOT NULL,
  regular_total_kes    NUMERIC(12, 2) NOT NULL,
  member_total_kes     NUMERIC(12, 2) NOT NULL,
  discount_applied_kes NUMERIC(12, 2) NOT NULL,
  points_required      INTEGER NOT NULL CHECK (points_required >= 0),
  created_by           TEXT NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at           TIMESTAMPTZ NOT NULL
);

-- ── 7. Durable M-Pesa Daraja Callback Queue (replaces Amazon SQS) ────────────
CREATE TABLE IF NOT EXISTS public.mpesa_callback_queue (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  checkout_request_id TEXT NOT NULL,
  raw_payload         JSONB NOT NULL,
  status              TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PROCESSED', 'RETRY', 'DEAD_LETTER')),
  attempts            INTEGER NOT NULL DEFAULT 0,
  last_error          TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at        TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_mpesa_queue_retry
  ON public.mpesa_callback_queue (status, created_at)
  WHERE status IN ('PENDING', 'RETRY');

-- ── 8. Row Level Security (Strict Server-Side Source of Truth) ───────────────
-- Clients (anon / authenticated) can NEVER mutate balances, cards, locks, or ledger directly.
-- All writes execute exclusively via Supabase Edge Functions using service_role.
ALTER TABLE public.program_config       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_profiles      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_cards         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_ledger_txns   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.idem_locks           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_quotes           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mpesa_callback_queue ENABLE ROW LEVEL SECURITY;

-- ── 8b. Website Member Registration Requests (Approved by POS Staff) ─────────
-- Visitors submit applications on the website without email verification.
-- Authorized POS staff (Cashiers+) approve or reject requests directly inside
-- SMEazy POS; approval creates the confirmed Supabase Auth user + active wallet.
CREATE TABLE IF NOT EXISTS public.member_registration_requests (
  request_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name               TEXT NOT NULL,
  email              TEXT NOT NULL,
  phone              TEXT NOT NULL CHECK (phone ~ '^254[17][0-9]{8}$'),
  pin_hash           TEXT,
  password_encrypted TEXT,
  notes              TEXT,
  status             TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  member_id          UUID REFERENCES public.member_profiles(member_id) ON DELETE SET NULL,
  reviewed_by        TEXT,
  reviewed_at        TIMESTAMPTZ,
  review_notes       TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_member_reg_req_status
  ON public.member_registration_requests(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_member_reg_req_pending_email
  ON public.member_registration_requests(LOWER(email)) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS idx_member_reg_req_pending_phone
  ON public.member_registration_requests(phone) WHERE status = 'PENDING';

ALTER TABLE public.member_registration_requests ENABLE ROW LEVEL SECURITY;

-- ── 8c. Manual / Offline M-Pesa & Cash Top-Up Verification Queue ─────────────
-- Allows members to submit offline M-Pesa confirmation codes or Cash top-up
-- notices from the portal (or cashiers to verify directly at counter) so the
-- Members Program functions 100% seamlessly without requiring Daraja STK Push.
CREATE TABLE IF NOT EXISTS public.member_manual_topup_requests (
  request_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id         UUID NOT NULL REFERENCES public.member_profiles(member_id) ON DELETE CASCADE,
  payment_method    TEXT NOT NULL CHECK (payment_method IN ('MPESA_MANUAL', 'CASH')),
  amount_kes        NUMERIC(12, 2) NOT NULL CHECK (amount_kes > 0),
  points_expected   INTEGER NOT NULL CHECK (points_expected > 0),
  payment_reference TEXT,
  payer_phone       TEXT,
  notes             TEXT,
  status            TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  reviewed_by       TEXT,
  reviewed_at       TIMESTAMPTZ,
  review_notes      TEXT,
  txn_id            UUID REFERENCES public.member_ledger_txns(txn_id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_manual_topup_req_status
  ON public.member_manual_topup_requests(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_manual_topup_req_member
  ON public.member_manual_topup_requests(member_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_manual_topup_req_mpesa_ref
  ON public.member_manual_topup_requests(UPPER(TRIM(payment_reference)))
  WHERE payment_method = 'MPESA_MANUAL'
    AND payment_reference IS NOT NULL
    AND TRIM(payment_reference) <> ''
    AND status IN ('PENDING', 'APPROVED');

ALTER TABLE public.member_manual_topup_requests ENABLE ROW LEVEL SECURITY;

-- Optional read-only self-view policies (Edge Functions remain primary API)
DROP POLICY IF EXISTS "members_read_own_profile" ON public.member_profiles;
CREATE POLICY "members_read_own_profile" ON public.member_profiles
  FOR SELECT TO authenticated
  USING (auth.uid() = auth_user_id);

DROP POLICY IF EXISTS "members_read_own_ledger" ON public.member_ledger_txns;
CREATE POLICY "members_read_own_ledger" ON public.member_ledger_txns
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.member_profiles mp
      WHERE mp.member_id = member_ledger_txns.member_id
        AND mp.auth_user_id = auth.uid()
    )
  );

-- ── 9. Atomic ACID RPC #1: Credit M-Pesa Top-Up (Idempotent) ─────────────────
CREATE OR REPLACE FUNCTION public.atomic_credit_mpesa_topup(
  p_member_id           UUID,
  p_mpesa_receipt       TEXT,
  p_checkout_request_id TEXT,
  p_amount_kes          NUMERIC,
  p_points_to_credit    INTEGER
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_idem_key    TEXT := 'MPESA#' || trim(p_mpesa_receipt);
  v_inserted    INTEGER;
  v_new_balance INTEGER;
  v_txn_id      UUID;
BEGIN
  IF p_points_to_credit <= 0 THEN
    RAISE EXCEPTION 'points_to_credit must be positive';
  END IF;

  -- 1. Idempotency lock (equivalent to DynamoDB attribute_not_exists(PK))
  INSERT INTO public.idem_locks (
    idempotency_key, status, checkout_request_id, member_id, amount_kes, mpesa_receipt
  ) VALUES (
    v_idem_key, 'COMPLETED', NULL, p_member_id, p_amount_kes, trim(p_mpesa_receipt)
  )
  ON CONFLICT (idempotency_key) DO NOTHING;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    SELECT points_balance INTO v_new_balance
    FROM public.member_profiles WHERE member_id = p_member_id;
    RETURN jsonb_build_object(
      'already_processed', true,
      'new_balance', COALESCE(v_new_balance, 0)
    );
  END IF;

  -- 2. Lock & credit authoritative wallet balance
  UPDATE public.member_profiles
  SET points_balance = points_balance + p_points_to_credit,
      updated_at = now()
  WHERE member_id = p_member_id
  RETURNING points_balance INTO v_new_balance;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Member % not found', p_member_id;
  END IF;

  -- 3. Append immutable ledger entry
  INSERT INTO public.member_ledger_txns (
    member_id, type, points_delta, kes_equivalent, mpesa_receipt, idempotency_key
  ) VALUES (
    p_member_id, 'TOPUP', p_points_to_credit, p_amount_kes, trim(p_mpesa_receipt), v_idem_key
  )
  RETURNING txn_id INTO v_txn_id;

  -- 4. Transition STK Push lock to COMPLETED (if linked)
  IF p_checkout_request_id IS NOT NULL AND trim(p_checkout_request_id) <> '' THEN
    UPDATE public.idem_locks
    SET status = 'COMPLETED',
        mpesa_receipt = trim(p_mpesa_receipt),
        updated_at = now()
    WHERE idempotency_key = trim(p_checkout_request_id);
  END IF;

  RETURN jsonb_build_object(
    'already_processed', false,
    'new_balance', v_new_balance,
    'txn_id', v_txn_id
  );
END;
$$;

-- ── 10. Atomic ACID RPC #2: NTAG 21x Tap Redemption (All-or-Nothing) ─────────
CREATE OR REPLACE FUNCTION public.atomic_redeem_ntag21x_points(
  p_idempotency_key TEXT,
  p_member_id       UUID,
  p_card_uid        TEXT,
  p_new_ctr         INTEGER,
  p_points_cost     INTEGER,
  p_kes_equivalent  NUMERIC,
  p_pos_order_id    TEXT,
  p_receipt_ref     TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing_lock public.idem_locks%ROWTYPE;
  v_member        public.member_profiles%ROWTYPE;
  v_card          public.member_cards%ROWTYPE;
  v_remaining     INTEGER;
  v_txn_id        UUID;
BEGIN
  -- 1. Idempotent replay check
  SELECT * INTO v_existing_lock
  FROM public.idem_locks
  WHERE idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF FOUND AND v_existing_lock.status = 'COMPLETED' THEN
    SELECT * INTO v_member FROM public.member_profiles WHERE member_id = v_existing_lock.member_id;
    RETURN jsonb_build_object(
      'ok', true,
      'idempotent_replay', true,
      'receipt_ref', v_existing_lock.receipt_ref,
      'remaining_points', COALESCE(v_member.points_balance, 0),
      'member_name', COALESCE(v_member.name, 'Member')
    );
  END IF;

  -- 2. Lock member wallet row & verify ACTIVE + sufficient points
  SELECT * INTO v_member
  FROM public.member_profiles
  WHERE member_id = p_member_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'MEMBER_NOT_FOUND', 'message', 'Member profile not found');
  END IF;
  IF v_member.status <> 'ACTIVE' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'WALLET_FROZEN', 'message', 'Member wallet is frozen');
  END IF;
  IF v_member.points_balance < p_points_cost THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'INSUFFICIENT_POINTS',
      'message', format('Insufficient points balance (required: %s, available: %s)', p_points_cost, v_member.points_balance),
      'member_name', v_member.name,
      'available_points', v_member.points_balance,
      'required_points', p_points_cost,
      'shortfall_points', p_points_cost - v_member.points_balance
    );
  END IF;

  -- 3. Lock RFID card row & enforce ACTIVE (+ strictly increasing 24-bit counter for NTAG 21x)
  SELECT * INTO v_card
  FROM public.member_cards
  WHERE card_uid = p_card_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CARD_NOT_FOUND', 'message', 'Card is not registered');
  END IF;
  IF v_card.status <> 'ACTIVE' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CARD_REVOKED', 'message', 'RFID card has been revoked or frozen');
  END IF;
  IF v_card.chip_type <> 'MIFARE_CLASSIC_1K' AND p_new_ctr <= v_card.last_ctr THEN
    UPDATE public.member_cards
    SET replay_attempts = replay_attempts + 1,
        last_anomaly_at = now(),
        updated_at = now()
    WHERE card_uid = p_card_uid;
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'REPLAY_DETECTED',
      'message', format('Replay or cloned card detected (tap counter %s <= last counter %s)', p_new_ctr, v_card.last_ctr)
    );
  END IF;

  -- 4. Commit idempotency lock, wallet debit, counter update, and immutable ledger atomically
  INSERT INTO public.idem_locks (
    idempotency_key, status, member_id, amount_kes, receipt_ref
  ) VALUES (
    p_idempotency_key, 'COMPLETED', p_member_id, p_kes_equivalent, p_receipt_ref
  );

  UPDATE public.member_profiles
  SET points_balance = points_balance - p_points_cost,
      updated_at = now()
  WHERE member_id = p_member_id
  RETURNING points_balance INTO v_remaining;

  UPDATE public.member_cards
  SET last_ctr = CASE WHEN v_card.chip_type = 'MIFARE_CLASSIC_1K' THEN v_card.last_ctr + 1 ELSE p_new_ctr END,
      updated_at = now()
  WHERE card_uid = p_card_uid;

  INSERT INTO public.member_ledger_txns (
    member_id, type, points_delta, kes_equivalent, pos_order_id, receipt_ref, idempotency_key
  ) VALUES (
    p_member_id, 'REDEMPTION', -p_points_cost, p_kes_equivalent, p_pos_order_id, p_receipt_ref, p_idempotency_key
  )
  RETURNING txn_id INTO v_txn_id;

  RETURN jsonb_build_object(
    'ok', true,
    'idempotent_replay', false,
    'receipt_ref', p_receipt_ref,
    'remaining_points', v_remaining,
    'member_name', v_member.name,
    'txn_id', v_txn_id
  );
END;
$$;

-- ── 10b. Atomic ACID RPC #3: Manual / Offline Cash & M-Pesa Top-Up ───────────
CREATE OR REPLACE FUNCTION public.atomic_credit_manual_topup(
  p_member_id         UUID,
  p_payment_method    TEXT,
  p_amount_kes        NUMERIC,
  p_points_to_credit  INTEGER,
  p_payment_reference TEXT,
  p_idempotency_key   TEXT,
  p_verified_by       TEXT,
  p_notes             TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_method        TEXT := UPPER(TRIM(COALESCE(p_payment_method, 'CASH')));
  v_ref           TEXT := UPPER(TRIM(COALESCE(p_payment_reference, '')));
  v_idem_key      TEXT := TRIM(COALESCE(p_idempotency_key, ''));
  v_existing_lock public.idem_locks%ROWTYPE;
  v_member        public.member_profiles%ROWTYPE;
  v_dup_exists    BOOLEAN;
  v_new_balance   INTEGER;
  v_txn_id        UUID;
BEGIN
  IF v_method NOT IN ('MPESA_MANUAL', 'CASH') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BAD_REQUEST', 'message', 'payment_method must be MPESA_MANUAL or CASH');
  END IF;
  IF p_amount_kes IS NULL OR p_amount_kes <= 0 OR p_points_to_credit IS NULL OR p_points_to_credit <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BAD_REQUEST', 'message', 'amount_kes and points_to_credit must be positive');
  END IF;
  IF v_method = 'MPESA_MANUAL' AND v_ref = '' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BAD_REQUEST', 'message', 'M-Pesa confirmation code is required for manual M-Pesa top-ups');
  END IF;
  IF v_idem_key = '' THEN
    v_idem_key := 'MANUAL_TXN#' || gen_random_uuid()::TEXT;
  END IF;

  -- 1. Idempotency replay check (safe offline outbox retries!)
  SELECT * INTO v_existing_lock
  FROM public.idem_locks
  WHERE idempotency_key = v_idem_key
  FOR UPDATE;

  IF FOUND THEN
    SELECT * INTO v_member FROM public.member_profiles WHERE member_id = p_member_id;
    SELECT txn_id INTO v_txn_id FROM public.member_ledger_txns WHERE idempotency_key = v_idem_key LIMIT 1;
    RETURN jsonb_build_object(
      'ok', true,
      'already_processed', true,
      'new_balance', COALESCE(v_member.points_balance, 0),
      'txn_id', v_txn_id
    );
  END IF;

  -- 2. Block duplicate M-Pesa confirmation code across both STK Push & manual top-ups
  IF v_method = 'MPESA_MANUAL' THEN
    SELECT EXISTS (
      SELECT 1 FROM public.member_ledger_txns
      WHERE UPPER(TRIM(COALESCE(mpesa_receipt, ''))) = v_ref
    ) INTO v_dup_exists;
    IF v_dup_exists THEN
      RETURN jsonb_build_object(
        'ok', false,
        'code', 'DUPLICATE_RECEIPT',
        'message', format('M-Pesa confirmation code %s has already been credited', v_ref)
      );
    END IF;
  END IF;

  -- 3. Lock member wallet row & verify ACTIVE
  SELECT * INTO v_member
  FROM public.member_profiles
  WHERE member_id = p_member_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'MEMBER_NOT_FOUND', 'message', 'Member profile not found');
  END IF;
  IF v_member.status <> 'ACTIVE' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'WALLET_FROZEN', 'message', 'Member wallet is frozen');
  END IF;

  -- 4. Commit idempotency lock, credit points, and append immutable ledger atomically
  INSERT INTO public.idem_locks (
    idempotency_key, status, member_id, amount_kes, mpesa_receipt, receipt_ref
  ) VALUES (
    v_idem_key, 'COMPLETED', p_member_id, p_amount_kes,
    CASE WHEN v_method = 'MPESA_MANUAL' THEN v_ref ELSE NULL END,
    NULLIF(v_ref, '')
  );

  UPDATE public.member_profiles
  SET points_balance = points_balance + p_points_to_credit,
      updated_at = now()
  WHERE member_id = p_member_id
  RETURNING points_balance INTO v_new_balance;

  INSERT INTO public.member_ledger_txns (
    member_id, type, points_delta, kes_equivalent,
    mpesa_receipt, receipt_ref, payment_method, verified_by, idempotency_key, notes
  ) VALUES (
    p_member_id, 'TOPUP', p_points_to_credit, p_amount_kes,
    CASE WHEN v_method = 'MPESA_MANUAL' THEN v_ref ELSE NULL END,
    NULLIF(v_ref, ''), v_method, NULLIF(TRIM(COALESCE(p_verified_by, '')), ''),
    v_idem_key, NULLIF(TRIM(COALESCE(p_notes, '')), '')
  )
  RETURNING txn_id INTO v_txn_id;

  RETURN jsonb_build_object(
    'ok', true,
    'already_processed', false,
    'new_balance', v_new_balance,
    'txn_id', v_txn_id
  );
END;
$$;

-- ── 10c. Atomic ACID RPC #4: Approve Queued Manual Top-Up Request ────────────
CREATE OR REPLACE FUNCTION public.atomic_approve_manual_topup_request(
  p_request_id       UUID,
  p_points_to_credit INTEGER,
  p_reviewed_by      TEXT,
  p_review_notes     TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_req        public.member_manual_topup_requests%ROWTYPE;
  v_idem_key   TEXT;
  v_credit_res JSONB;
  v_txn_id     UUID;
BEGIN
  SELECT * INTO v_req
  FROM public.member_manual_topup_requests
  WHERE request_id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND', 'message', 'Manual top-up request not found');
  END IF;
  IF v_req.status <> 'PENDING' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ALREADY_REVIEWED', 'message', format('Request has already been %s', lower(v_req.status)));
  END IF;

  v_idem_key := CASE
    WHEN v_req.payment_method = 'MPESA_MANUAL' AND TRIM(COALESCE(v_req.payment_reference, '')) <> ''
      THEN 'MANUAL_MPESA#' || UPPER(TRIM(v_req.payment_reference))
    ELSE 'MANUAL_REQ#' || v_req.request_id::TEXT
  END;

  v_credit_res := public.atomic_credit_manual_topup(
    v_req.member_id,
    v_req.payment_method,
    v_req.amount_kes,
    COALESCE(p_points_to_credit, v_req.points_expected),
    v_req.payment_reference,
    v_idem_key,
    p_reviewed_by,
    COALESCE(NULLIF(TRIM(COALESCE(p_review_notes, '')), ''), v_req.notes)
  );

  IF COALESCE((v_credit_res->>'ok')::BOOLEAN, false) IS NOT TRUE THEN
    RETURN v_credit_res;
  END IF;

  v_txn_id := NULLIF(v_credit_res->>'txn_id', '')::UUID;

  UPDATE public.member_manual_topup_requests
  SET status = 'APPROVED',
      reviewed_by = NULLIF(TRIM(COALESCE(p_reviewed_by, '')), ''),
      reviewed_at = now(),
      review_notes = NULLIF(TRIM(COALESCE(p_review_notes, '')), ''),
      txn_id = v_txn_id,
      updated_at = now()
  WHERE request_id = p_request_id;

  RETURN jsonb_build_object(
    'ok', true,
    'request_id', p_request_id,
    'member_id', v_req.member_id,
    'points_credited', COALESCE(p_points_to_credit, v_req.points_expected),
    'new_balance', (v_credit_res->>'new_balance')::INTEGER,
    'txn_id', v_txn_id
  );
END;
$$;

-- Lock RPC execution strictly to service_role (Edge Functions only!)
REVOKE ALL ON FUNCTION public.atomic_credit_mpesa_topup(UUID, TEXT, TEXT, NUMERIC, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atomic_credit_mpesa_topup(UUID, TEXT, TEXT, NUMERIC, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.atomic_redeem_ntag21x_points(TEXT, UUID, TEXT, INTEGER, INTEGER, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atomic_redeem_ntag21x_points(TEXT, UUID, TEXT, INTEGER, INTEGER, NUMERIC, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.atomic_credit_manual_topup(UUID, TEXT, NUMERIC, INTEGER, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atomic_credit_manual_topup(UUID, TEXT, NUMERIC, INTEGER, TEXT, TEXT, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.atomic_approve_manual_topup_request(UUID, INTEGER, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atomic_approve_manual_topup_request(UUID, INTEGER, TEXT, TEXT) TO service_role;

-- ── 11. 3-Minute Stale STK Push Reconciler (pg_cron + pg_net) ────────────────
-- Run the snippet below ONCE after deploying your Edge Functions (replace placeholders):
--
-- CREATE EXTENSION IF NOT EXISTS pg_cron;
-- CREATE EXTENSION IF NOT EXISTS pg_net;
-- SELECT cron.schedule(
--   'smeazy-members-stk-reconciler',
--   '*/3 * * * *',
--   $$
--   SELECT net.http_post(
--     url     := 'https://<YOUR-MEMBERS-PROJECT-REF>.supabase.co/functions/v1/stk-reconciler',
--     headers := jsonb_build_object(
--       'Content-Type',  'application/json',
--       'x-cron-secret', '<YOUR_CRON_SECRET>'
--     ),
--     body    := '{}'::jsonb
--   );
--   $$
-- );
