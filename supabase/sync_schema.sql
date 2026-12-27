-- ============================================================================
-- SMEazy POS v4.2.0 — ADDITIVE Supabase Cross-Platform Sync, Authenticated RLS,
-- Append-Only Ledgers, Atomic Batch RPC & Private Cloud Backup Schema
-- ============================================================================
-- Run AFTER `supabase/schema.sql` (and optionally `supabase/full_schema.sql`).
-- Strictly ADDITIVE: never deletes or alters `public.service_requests` or
-- `public.public_menu_items` used by the QR Customer Table Calling PWA.
--
-- SECURITY MODEL:
-- - ZERO `anon` access to financial, order, inventory, customer, or staff tables.
-- - Every `sync_*` table requires `authenticated` role AND membership in
--   `public.pos_company_members` matching `company_id`.
-- - Never store `api_key_enc`, `webhook_secret_enc`, `password_hash`, `pos_pin`,
--   or `service_role` secrets here.
-- ============================================================================

-- 1. Global monotonic sync sequence (eliminates device clock-skew missed pulls)
CREATE SEQUENCE IF NOT EXISTS public.sync_global_seq START 1;

-- 2. Company & Authenticated Member Isolation Tables
CREATE TABLE IF NOT EXISTS public.pos_companies (
  company_id   TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.pos_company_members (
  company_id   TEXT NOT NULL REFERENCES public.pos_companies(company_id) ON DELETE CASCADE,
  user_id      UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role         TEXT NOT NULL DEFAULT 'sync_operator' CHECK (role IN ('owner', 'admin', 'sync_operator', 'executive')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_pos_company_members_user ON public.pos_company_members(user_id);

-- Helper function used across every RLS policy & atomic RPC
CREATE OR REPLACE FUNCTION public.is_company_member(p_company_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.pos_company_members m
    WHERE m.company_id = p_company_id
      AND m.user_id = auth.uid()
  );
$$;

-- 3. Mirrored Non-Secret Operational Sync Tables (Server-Managed `sync_seq` + `server_updated_at`)

CREATE TABLE IF NOT EXISTS public.sync_categories (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL,
  device_id         TEXT,
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
  deleted_at        TIMESTAMPTZ,
  sync_seq          BIGINT NOT NULL DEFAULT nextval('public.sync_global_seq'),
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_categories_seq ON public.sync_categories(company_id, sync_seq);

CREATE TABLE IF NOT EXISTS public.sync_products (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL,
  device_id         TEXT,
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
  deleted_at        TIMESTAMPTZ,
  sync_seq          BIGINT NOT NULL DEFAULT nextval('public.sync_global_seq'),
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_products_seq ON public.sync_products(company_id, sync_seq);

CREATE TABLE IF NOT EXISTS public.sync_recipes (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL,
  device_id         TEXT,
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
  deleted_at        TIMESTAMPTZ,
  sync_seq          BIGINT NOT NULL DEFAULT nextval('public.sync_global_seq'),
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_recipes_seq ON public.sync_recipes(company_id, sync_seq);

CREATE TABLE IF NOT EXISTS public.sync_areas_tables (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL,
  device_id         TEXT,
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
  deleted_at        TIMESTAMPTZ,
  sync_seq          BIGINT NOT NULL DEFAULT nextval('public.sync_global_seq'),
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_areas_tables_seq ON public.sync_areas_tables(company_id, sync_seq);

CREATE TABLE IF NOT EXISTS public.sync_customers (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL,
  device_id         TEXT,
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
  deleted_at        TIMESTAMPTZ,
  sync_seq          BIGINT NOT NULL DEFAULT nextval('public.sync_global_seq'),
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_customers_seq ON public.sync_customers(company_id, sync_seq);

CREATE TABLE IF NOT EXISTS public.sync_orders (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL,
  device_id         TEXT,
  status            TEXT NOT NULL DEFAULT 'open',
  status_rank       INTEGER NOT NULL DEFAULT 1,
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
  deleted_at        TIMESTAMPTZ,
  sync_seq          BIGINT NOT NULL DEFAULT nextval('public.sync_global_seq'),
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_orders_seq ON public.sync_orders(company_id, sync_seq);

CREATE TABLE IF NOT EXISTS public.sync_order_items (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL,
  order_id          TEXT NOT NULL,
  device_id         TEXT,
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
  deleted_at        TIMESTAMPTZ,
  sync_seq          BIGINT NOT NULL DEFAULT nextval('public.sync_global_seq'),
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_order_items_seq ON public.sync_order_items(company_id, sync_seq);

CREATE TABLE IF NOT EXISTS public.sync_rooms (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL,
  device_id         TEXT,
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
  deleted_at        TIMESTAMPTZ,
  sync_seq          BIGINT NOT NULL DEFAULT nextval('public.sync_global_seq'),
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_rooms_seq ON public.sync_rooms(company_id, sync_seq);

-- Non-secret staff directory (explicitly excludes raw passwords and secrets!)
CREATE TABLE IF NOT EXISTS public.sync_staff_profiles (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL,
  device_id         TEXT,
  display_name      TEXT,
  role_type         TEXT,
  department        TEXT,
  is_active         BOOLEAN NOT NULL DEFAULT true,
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
  sync_seq          BIGINT NOT NULL DEFAULT nextval('public.sync_global_seq'),
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_staff_profiles_seq ON public.sync_staff_profiles(company_id, sync_seq);

-- 4. IMMUTABLE APPEND-ONLY LEDGERS (Prevent Offline Multi-Device Clobbering!)

CREATE TABLE IF NOT EXISTS public.sync_inventory_ledger (
  id                 TEXT PRIMARY KEY,
  company_id         TEXT NOT NULL,
  item_id            TEXT NOT NULL,
  batch_id           TEXT,
  delta_qty          DOUBLE PRECISION NOT NULL,
  reason             TEXT NOT NULL CHECK (reason IN (
                       'SALE', 'VOID', 'RESTOCK', 'PREP_IN', 'PREP_OUT',
                       'WASTE', 'STOCK_TAKE_ADJ', 'TRANSFER'
                     )),
  reference_id       TEXT,
  device_id          TEXT NOT NULL,
  idempotency_key    TEXT NOT NULL UNIQUE,
  created_by_user_id TEXT,
  payload            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  sync_seq           BIGINT NOT NULL DEFAULT nextval('public.sync_global_seq'),
  server_updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_inv_ledger_seq ON public.sync_inventory_ledger(company_id, sync_seq);

CREATE TABLE IF NOT EXISTS public.sync_payment_ledger (
  id                 TEXT PRIMARY KEY,
  company_id         TEXT NOT NULL,
  order_sync_id      TEXT NOT NULL,
  method             TEXT NOT NULL,
  amount             DOUBLE PRECISION NOT NULL,
  reference          TEXT,
  status             TEXT NOT NULL CHECK (status IN ('RECORDED', 'VOIDED', 'REFUNDED')),
  device_id          TEXT NOT NULL,
  idempotency_key    TEXT NOT NULL UNIQUE,
  created_by_user_id TEXT,
  payload            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  sync_seq           BIGINT NOT NULL DEFAULT nextval('public.sync_global_seq'),
  server_updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_pay_ledger_seq ON public.sync_payment_ledger(company_id, sync_seq);

CREATE TABLE IF NOT EXISTS public.sync_audit_logs (
  id                 TEXT PRIMARY KEY,
  company_id         TEXT NOT NULL,
  device_id          TEXT,
  idempotency_key    TEXT NOT NULL UNIQUE,
  payload            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  sync_seq           BIGINT NOT NULL DEFAULT nextval('public.sync_global_seq'),
  server_updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_audit_logs_seq ON public.sync_audit_logs(company_id, sync_seq);

-- 5. Cloud Backup Snapshot Registry (metadata for gzipped backups in private `pos-backups` bucket)
CREATE TABLE IF NOT EXISTS public.sync_snapshots (
  id                 TEXT PRIMARY KEY,
  company_id         TEXT NOT NULL,
  device_id          TEXT NOT NULL,
  storage_path       TEXT NOT NULL,
  sha256             TEXT NOT NULL,
  schema_version     TEXT NOT NULL,
  size_bytes         BIGINT NOT NULL,
  row_counts_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_snapshots_company ON public.sync_snapshots(company_id, created_at DESC);

-- 6. ATOMIC BATCH SYNC RPC (Authenticated, Idempotent, Append-Only Ledgers, Status-Monotonic Orders)
CREATE OR REPLACE FUNCTION public.apply_sync_batch(
  p_company_id TEXT,
  p_device_id  TEXT,
  p_events     JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_event         JSONB;
  v_id            TEXT;
  v_table         TEXT;
  v_record_id     TEXT;
  v_op            TEXT;
  v_idem          TEXT;
  v_payload       JSONB;
  v_status        TEXT;
  v_rank          INTEGER;
  v_seq           BIGINT := 0;
  v_accepted      TEXT[] := ARRAY[]::TEXT[];
  v_rejected      JSONB := '[]'::jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_company_member(p_company_id) THEN
    RAISE EXCEPTION 'Unauthorized: caller is not an authenticated member of company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  IF p_events IS NULL OR jsonb_typeof(p_events) <> 'array' THEN
    RETURN jsonb_build_object(
      'accepted_ids', '[]'::jsonb,
      'rejected', '[]'::jsonb,
      'server_cursor', COALESCE((SELECT last_value FROM public.sync_global_seq), 0)
    );
  END IF;

  FOR v_event IN SELECT * FROM jsonb_array_elements(p_events)
  LOOP
    v_id        := COALESCE(v_event->>'id', gen_random_uuid()::TEXT);
    v_table     := COALESCE(v_event->>'table_name', '');
    v_record_id := COALESCE(v_event->>'record_id', '');
    v_op        := UPPER(COALESCE(v_event->>'operation', 'UPSERT'));
    v_idem      := COALESCE(NULLIF(v_event->>'idempotency_key', ''), v_id);
    v_payload   := COALESCE(v_event->'payload', '{}'::jsonb)
                   - 'api_key_enc' - 'webhook_secret_enc' - 'password_hash' - 'pos_pin'
                   - 'jwt_secret' - 'signing_key' - 'service_role' - 'license_number_stored'
                   - 'access_token_enc' - 'refresh_token_enc';

    IF v_record_id = '' THEN
      v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('id', v_id, 'reason', 'Missing record_id'));
      CONTINUE;
    END IF;

    BEGIN
      IF v_table = 'sync_inventory_ledger' THEN
        INSERT INTO public.sync_inventory_ledger (
          id, company_id, item_id, batch_id, delta_qty, reason, reference_id,
          device_id, idempotency_key, created_by_user_id, payload, sync_seq, server_updated_at
        ) VALUES (
          v_record_id,
          p_company_id,
          COALESCE(v_payload->>'item_id', ''),
          v_payload->>'batch_id',
          COALESCE((v_payload->>'delta_qty')::DOUBLE PRECISION, 0),
          COALESCE(v_payload->>'reason', 'STOCK_TAKE_ADJ'),
          v_payload->>'reference_id',
          p_device_id,
          v_idem,
          v_payload->>'created_by_user_id',
          v_payload,
          nextval('public.sync_global_seq'),
          now()
        )
        ON CONFLICT (idempotency_key) DO NOTHING;

      ELSIF v_table = 'sync_payment_ledger' THEN
        INSERT INTO public.sync_payment_ledger (
          id, company_id, order_sync_id, method, amount, reference, status,
          device_id, idempotency_key, created_by_user_id, payload, sync_seq, server_updated_at
        ) VALUES (
          v_record_id,
          p_company_id,
          COALESCE(v_payload->>'order_sync_id', ''),
          COALESCE(v_payload->>'method', 'cash'),
          COALESCE((v_payload->>'amount')::DOUBLE PRECISION, 0),
          v_payload->>'reference',
          COALESCE(v_payload->>'status', 'RECORDED'),
          p_device_id,
          v_idem,
          v_payload->>'created_by_user_id',
          v_payload,
          nextval('public.sync_global_seq'),
          now()
        )
        ON CONFLICT (idempotency_key) DO NOTHING;

      ELSIF v_table = 'sync_audit_logs' THEN
        INSERT INTO public.sync_audit_logs (
          id, company_id, device_id, idempotency_key, payload, sync_seq, server_updated_at
        ) VALUES (
          v_record_id, p_company_id, p_device_id, v_idem, v_payload, nextval('public.sync_global_seq'), now()
        )
        ON CONFLICT (idempotency_key) DO NOTHING;

      ELSIF v_table = 'sync_orders' THEN
        v_status := LOWER(COALESCE(v_payload->>'status', 'open'));
        v_rank := CASE
          WHEN v_status = 'open' THEN 1
          WHEN v_status IN ('tab', 'partially_paid') THEN 2
          WHEN v_status IN ('paid', 'completed') THEN 3
          WHEN v_status IN ('refunded', 'voided', 'merged') THEN 4
          ELSE 1
        END;
        INSERT INTO public.sync_orders (
          id, company_id, device_id, status, status_rank, payload, deleted_at, sync_seq, server_updated_at
        ) VALUES (
          v_record_id, p_company_id, p_device_id, v_status, v_rank, v_payload,
          CASE WHEN v_op = 'DELETE' THEN now() ELSE NULL END,
          nextval('public.sync_global_seq'), now()
        )
        ON CONFLICT (id) DO UPDATE SET
          device_id         = CASE WHEN EXCLUDED.status_rank >= public.sync_orders.status_rank THEN EXCLUDED.device_id ELSE public.sync_orders.device_id END,
          status            = CASE WHEN EXCLUDED.status_rank >= public.sync_orders.status_rank THEN EXCLUDED.status ELSE public.sync_orders.status END,
          status_rank       = GREATEST(public.sync_orders.status_rank, EXCLUDED.status_rank),
          payload           = CASE WHEN EXCLUDED.status_rank >= public.sync_orders.status_rank THEN EXCLUDED.payload ELSE public.sync_orders.payload END,
          deleted_at        = CASE WHEN EXCLUDED.status_rank >= public.sync_orders.status_rank THEN EXCLUDED.deleted_at ELSE public.sync_orders.deleted_at END,
          sync_seq          = CASE WHEN EXCLUDED.status_rank >= public.sync_orders.status_rank THEN nextval('public.sync_global_seq') ELSE public.sync_orders.sync_seq END,
          server_updated_at = now();

      ELSIF v_table = 'sync_order_items' THEN
        INSERT INTO public.sync_order_items (
          id, company_id, order_id, device_id, payload, deleted_at, sync_seq, server_updated_at
        ) VALUES (
          v_record_id, p_company_id, COALESCE(v_payload->>'order_id', ''), p_device_id, v_payload,
          CASE WHEN v_op = 'DELETE' THEN now() ELSE NULL END,
          nextval('public.sync_global_seq'), now()
        )
        ON CONFLICT (id) DO UPDATE SET
          device_id = EXCLUDED.device_id,
          payload = EXCLUDED.payload,
          deleted_at = EXCLUDED.deleted_at,
          sync_seq = nextval('public.sync_global_seq'),
          server_updated_at = now();

      ELSIF v_table IN ('sync_categories', 'sync_products', 'sync_recipes', 'sync_areas_tables', 'sync_customers', 'sync_rooms') THEN
        EXECUTE format(
          'INSERT INTO public.%I (id, company_id, device_id, payload, deleted_at, sync_seq, server_updated_at)
           VALUES ($1, $2, $3, $4, $5, nextval(''public.sync_global_seq''), now())
           ON CONFLICT (id) DO UPDATE SET
             device_id = EXCLUDED.device_id,
             payload = EXCLUDED.payload,
             deleted_at = EXCLUDED.deleted_at,
             sync_seq = nextval(''public.sync_global_seq''),
             server_updated_at = now()',
          v_table
        )
        USING v_record_id, p_company_id, p_device_id, v_payload, (CASE WHEN v_op = 'DELETE' THEN now() ELSE NULL END);

      ELSIF v_table = 'sync_staff_profiles' THEN
        INSERT INTO public.sync_staff_profiles (
          id, company_id, device_id, display_name, role_type, department, is_active, payload, sync_seq, server_updated_at
        ) VALUES (
          v_record_id, p_company_id, p_device_id,
          v_payload->>'display_name', v_payload->>'role_type', v_payload->>'department',
          COALESCE((v_payload->>'is_active')::BOOLEAN, true),
          v_payload, nextval('public.sync_global_seq'), now()
        )
        ON CONFLICT (id) DO UPDATE SET
          device_id = EXCLUDED.device_id,
          display_name = EXCLUDED.display_name,
          role_type = EXCLUDED.role_type,
          department = EXCLUDED.department,
          is_active = EXCLUDED.is_active,
          payload = EXCLUDED.payload,
          sync_seq = nextval('public.sync_global_seq'),
          server_updated_at = now();

      ELSE
        v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('id', v_id, 'reason', 'Unsupported sync table: ' || v_table));
        CONTINUE;
      END IF;

      v_accepted := array_append(v_accepted, v_id);
    EXCEPTION WHEN OTHERS THEN
      v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('id', v_id, 'reason', SQLERRM));
    END;
  END LOOP;

  SELECT last_value INTO v_seq FROM public.sync_global_seq;

  RETURN jsonb_build_object(
    'accepted_ids', to_jsonb(v_accepted),
    'rejected', v_rejected,
    'server_cursor', v_seq
  );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_sync_batch(TEXT, TEXT, JSONB) FROM anon;
GRANT EXECUTE ON FUNCTION public.apply_sync_batch(TEXT, TEXT, JSONB) TO authenticated;

-- 7. STRICT AUTHENTICATED COMPANY-SCOPED RLS (ZERO `anon` ACCESS!)

ALTER TABLE public.pos_companies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pos_companies FROM anon;
DROP POLICY IF EXISTS "Members read own company" ON public.pos_companies;
CREATE POLICY "Members read own company" ON public.pos_companies
  FOR SELECT TO authenticated
  USING (public.is_company_member(company_id));

ALTER TABLE public.pos_company_members ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pos_company_members FROM anon;
DROP POLICY IF EXISTS "Users read own memberships" ON public.pos_company_members;
CREATE POLICY "Users read own memberships" ON public.pos_company_members
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

-- Mutable synced tables: SELECT/INSERT/UPDATE for authenticated company members
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'sync_categories','sync_products','sync_recipes','sync_areas_tables',
    'sync_customers','sync_orders','sync_order_items','sync_rooms','sync_staff_profiles'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS "Company members read" ON public.%I;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS "Company members write" ON public.%I;', tbl);
    EXECUTE format(
      'CREATE POLICY "Company members read" ON public.%I FOR SELECT TO authenticated USING (public.is_company_member(company_id));',
      tbl
    );
    EXECUTE format(
      'CREATE POLICY "Company members write" ON public.%I FOR INSERT TO authenticated WITH CHECK (public.is_company_member(company_id));',
      tbl
    );
    EXECUTE format('DROP POLICY IF EXISTS "Company members update" ON public.%I;', tbl);
    EXECUTE format(
      'CREATE POLICY "Company members update" ON public.%I FOR UPDATE TO authenticated USING (public.is_company_member(company_id)) WITH CHECK (public.is_company_member(company_id));',
      tbl
    );
  END LOOP;
END $$;

-- Append-only ledger & snapshot tables: SELECT + INSERT only (NO UPDATE/DELETE!)
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'sync_inventory_ledger','sync_payment_ledger','sync_audit_logs','sync_snapshots'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS "Company members read ledger" ON public.%I;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS "Company members append ledger" ON public.%I;', tbl);
    EXECUTE format(
      'CREATE POLICY "Company members read ledger" ON public.%I FOR SELECT TO authenticated USING (public.is_company_member(company_id));',
      tbl
    );
    EXECUTE format(
      'CREATE POLICY "Company members append ledger" ON public.%I FOR INSERT TO authenticated WITH CHECK (public.is_company_member(company_id));',
      tbl
    );
  END LOOP;
END $$;

-- 8. REALTIME PUBLICATION (Near-Instant Multi-Tablet Sync Wakeup)
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'sync_orders','sync_order_items','sync_products','sync_areas_tables',
    'sync_inventory_ledger','sync_payment_ledger','sync_rooms'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = tbl
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I;', tbl);
    END IF;
  END LOOP;
END $$;

-- 9. PRIVATE SUPABASE STORAGE BUCKET `pos-backups` + COMPANY-SCOPED STORAGE RLS
-- Creates the private bucket idempotently and locks objects strictly to authenticated
-- members of the company matching the top-level path prefix `<company_id>/...`.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'pos-backups',
  'pos-backups',
  false,
  52428800,
  ARRAY['application/gzip', 'application/x-gzip', 'application/octet-stream']
)
ON CONFLICT (id) DO UPDATE SET public = false;

DROP POLICY IF EXISTS "Company members upload backups" ON storage.objects;
CREATE POLICY "Company members upload backups"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'pos-backups'
    AND public.is_company_member((storage.foldername(name))[1])
  );

DROP POLICY IF EXISTS "Company members read backups" ON storage.objects;
CREATE POLICY "Company members read backups"
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'pos-backups'
    AND public.is_company_member((storage.foldername(name))[1])
  );

DROP POLICY IF EXISTS "Company members delete old backups" ON storage.objects;
CREATE POLICY "Company members delete old backups"
  ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id = 'pos-backups'
    AND public.is_company_member((storage.foldername(name))[1])
  );

-- Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';

-- ============================================================================
-- OPERATOR SETUP CHECKLIST (Run once per client's independent Supabase project):
-- 1. Create a Supabase Auth user for POS sync (Dashboard -> Authentication -> Users -> Add user).
-- 2. Register the venue's company_id (visible in POS Settings -> Connection & Cloud Sync)
--    and grant that Auth user membership:
--
--    INSERT INTO public.pos_companies (company_id, name)
--    VALUES ('<YOUR-BUSINESS-UUID>', 'Your Venue Name')
--    ON CONFLICT (company_id) DO NOTHING;
--
--    INSERT INTO public.pos_company_members (company_id, user_id, role)
--    VALUES ('<YOUR-BUSINESS-UUID>', '<AUTH-USER-UUID>', 'sync_operator')
--    ON CONFLICT (company_id, user_id) DO NOTHING;
-- ============================================================================
