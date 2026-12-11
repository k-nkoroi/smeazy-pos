# SMEazy POS

Offline-first hospitality point-of-sale. Rust API with embedded SQLite, React frontend, shipped as Windows & Android apps via Tauri 2. Primary deployment: Cats on the Rocks (bar, kitchen, pool, accommodation). Current version: 3.3.1.

If this file and the code disagree, trust the code. README.md is detailed but its architecture tree is partly out of date (some old stub crates were removed in 2.2). List `crates/` to see what exists.

## Layout

- `crates/` Rust workspace: smeazy-domain (types), smeazy-common (HTTP helpers, JWT), smeazy-iam (auth), smeazy-inventory, smeazy-pos (orders, payments, kitchen dispatch), smeazy-tables, smeazy-kitchen, smeazy-accommodation, smeazy-analytics, smeazy-api (Axum binary that wires everything)
- `modules/members-program/` Isolated AWS Serverless Members' Loyalty & RFID Points Wallet adapter boundary (feature-flagged behind `ENABLE_MEMBERS_PROGRAM=false`, zero impact on offline POS / Supabase sync)
- `frontend/` React + Vite + TypeScript. Pages in `src/pages/`, all API calls in `src/lib/api.ts`
- `src-tauri/` Tauri 2 shell. The API runs as a sidecar binary at `src-tauri/binaries/smeazy-api-x86_64-pc-windows-msvc.exe`
- `migrations/` SQL migrations, applied automatically on startup
- `seeds/products_cotr.csv` product catalog for import testing
- `.github/workflows/build.yml` CI: builds sidecar, signs, publishes a GitHub Release with latest.json
- `TAURI-BUILD-GUIDE.md` desktop build notes

## Commands (Windows)

- Backend build: `cargo build -p smeazy-api -j 1` (single job keeps RAM down; build one crate with `-p smeazy-pos` etc. for speed)
- Backend run: set `DATABASE_PATH=smeazy.db` and `JWT_SECRET`, run `target\release\smeazy-api.exe`. API listens on port 8000
- Frontend: `cd frontend`, `npm install`, `npm run dev` (port 3000). `npm run build` runs `tsc && vite build` and must pass
- Reset local DB: stop the server, delete `smeazy.db`, restart

## Rules

- Fully offline. No feature may require a network call.
- Stock only moves through transactions: PO restock, sale, spoil, stock take, adjustment. Batches draw down FEFO (earliest expiry first) on every stock-reducing path. Keep that consistent.
- Every state-changing action writes to the append-only audit log.
- Prices are VAT-inclusive (default 16%).
- Schema changes go in a new numbered file in `migrations/`. Never edit a migration that has already shipped.
- Roles matter: admin, manager, cashier, storekeeper, waitstaff. Cashiers currently have manager-level dashboard access by design. Check permissions on both the UI and the API for any new endpoint.
- Thermal receipts: black text only, no light grey.
- Never commit `.env`, `smeazy.db`, or any signing key. Never touch `plugins.updater.pubkey` in `src-tauri/tauri.conf.json` without being asked.
- Before calling a task done: `cargo build -p smeazy-api` and `npm run build` in `frontend/` both succeed.
- Work on a feature branch. Do not push to `main` or create release tags.

## Engineering Decisions (v3.3.1)

- **Zero-CORS Rust Members Cloud Proxy (`crates/smeazy-api/src/members_proxy.rs`, `frontend/src/lib/membersBridge.ts`)**: Added `POST /members-cloud/proxy` (authenticated `is_pos_staff_or_above`, restricted to HTTPS `/v1/`/`/functions/v1/`/`/auth/v1/` endpoints) so Tauri WebViews never hit CORS preflight `Failed to fetch` errors when calling Datastream 2 Edge Functions.
- **Website Member Registration → POS Staff Approval (`supabase-members/schema.sql`, `router.ts`, `MembersProgramPage.tsx`, `apps/member-portal/`)**: Added `public.member_registration_requests` (AES-256-GCM encrypted password wiped immediately on approval/rejection), removed the 6-digit email verification step on the website portal, and added a Cashier+ **Pending Website Membership Applications** approval queue + Sidebar badge inside SMEazy POS. Approving creates a pre-confirmed Supabase Auth account (`email_confirm: true`) and active `member_profiles` record with the member's 4-digit POS PIN ready.
- **WordPress 7.2 Shadow DOM & REST Fallback Hardening (`wordpress-plugins/`)**: Migrated `smeazy-members-portal` from `template_redirect` + `<iframe>` + root Service Worker to an isolated **Shadow DOM** host (`attachShadow({ mode: 'open' })`) with automatic legacy SW unregistration. Hardened `smeazy-bookings` with URL normalization, dual JWT/`sb_publishable_` headers, automatic PostgREST table fallback when RPCs return 404, case-insensitive `Accommodation`/`Accomodation` matching, and emoji-free editorial styling.

## Engineering Decisions (v3.3.0)

- **Room & Conference Hall Double-Booking Prevention (`crates/smeazy-accommodation`, `crates/smeazy-pos`, `frontend/src/pages/PosOrderPage.tsx`)**: Added pre-insert `validate_space_available_for_order` guard inside `PosService::add_item` (returning `409 Conflict` if a room is already `occupied` by another order, `readying`, or reserved today for another guest, or if the Conference Hall is booked today by another guest/order; adding extra nights to the _same_ open order remains permitted). Guarded manual `set_occupied` on the Accommodation board against double-occupying `occupied`/`readying` rooms, and surfaced live availability pills + disabled states in `PosOrderPage.tsx`.
- **Bookings Calendar, Conference Hall (KES 3,000 Flat), & Unread Web Notification Flag (`migrations/1002_v3_3_0_bookings_and_conference_hall.sql`)**: Added `bookings` table (synced as table #35 in `crates/smeazy-api/src/sync.rs`), auto-provisioned system-managed `Conference & Events` (`department = 'Events'`, `is_system = 1`) + `Conference Hall` (`CONF-HALL`, KES 3,000 flat/day, non-stocked, excluded from Inventory & Stock Takes), built interactive `/bookings` calendar (`BookingsPage.tsx`) with one-click **Check In → POS Order**, and added Sidebar unread badge polling `/bookings/unread-count` for incoming `source = 'web', is_read = 0` reservations.
- **WordPress Plugins (`wordpress-plugins/smeazy-bookings/` & `wordpress-plugins/smeazy-members-portal/`)**: Built two self-contained, HostAfrica-ready WordPress plugins. `smeazy-bookings` (`[smeazy_bookings]`) uses 4 safe `SECURITY DEFINER` RPCs in `supabase/full_schema.sql` (`get_public_businesses`, `get_public_booking_catalog`, `get_public_booked_dates`, `create_public_web_booking` with `pg_advisory_xact_lock`) for a theme-scoped multi-step wizard. `smeazy-members-portal` (`[smeazy_members_portal]`) ships pre-built assets from `apps/member-portal` (`npm run build:wp`), serves a theme-isolated same-origin PWA (`?smeazy_members_app=1`, dynamic manifest & SW), and injects runtime config via `window.__SMEAZY_MEMBERS_PORTAL_CONFIG__`.
- **Automatic Cashier+ & Waitstaff Members Cloud Authorization**: Added `GET/PUT /members-config` (`crates/smeazy-iam`, persisted in SQLite `business_settings`), `POS_STAFF_API_KEY` header verification in `supabase-members` Edge Functions (`x-pos-staff-key` + `x-pos-staff-roles` + `POST /v1/staff/sync-roles`), and automatic `hydrateMembersConfigFromServer()` on POS login so Cashiers+ and Waitstaff require zero second login and zero manual SQL role promotion.
- **Supabase Project 1 Clean Reset & Documentation Split**: Added `supabase/reset_and_recreate.sql` (`DROP TABLE ... CASCADE` + full v3.3.0 schema + `NOTIFY pgrst, 'reload schema'`), moved all historical changelogs out of `README.md` into `CHANGELOG.md`, and updated `README.md` & `supabase-members/README.md`.

## Engineering Decisions (v3.2.1)

- **Standalone 2nd Free-Tier Supabase Backend (`supabase-members/`)**: Replaced hard AWS dependency with a standalone 2nd Free-Tier Supabase backend (`schema.sql` with PostgreSQL `FOR UPDATE` ACID RPCs + strict RLS + durable `mpesa_callback_queue` + 3-min `pg_cron` reconciler + 3 Deno Edge Functions `members-api`, `mpesa-webhook`, `stk-reconciler`) serving identical `/v1/...` HTTP contracts and byte-for-byte identical Web-Crypto NTAG 21x HMAC/PWD derivations. `supabase` is now the unconditional default provider in `modules/members-program/`, `frontend/`, and `apps/member-portal/`, while `infra/members-program/` (AWS SAM) remains available as an optional fallback.
- **Cashier+ Dashboard Members Area & Mandatory 4-Digit PIN 2FA**: Added `'members'` capability (`frontend/src/lib/permissions.ts`) granted strictly to `entrepreneur`, `admin_staff`, and `cashier`. Cashiers+ manage members, NTAG 21x card provisioning, discount rules, and Datastream 2 cloud activation from `/members` (`MembersProgramPage.tsx`, defaulting `enabled: false` until configured/enabled). Enforced mandatory 4-digit Member PIN 2FA on **every** Member card transaction across both backends (`pin_threshold_points = 0`) with a touch-friendly Waitress → Member 4-digit masked PIN keypad in `MemberPointsModal.tsx`.

## Engineering Decisions (v3.2.0)

- **Migration numbering (`1001_v3_2_0_accommodation_ingredients_stocktake.sql`)**: Numbered `1001` after `1000_v3_1_0_refunds_and_sync.sql` and mirrored with idempotent `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` statements in `supabase/full_schema.sql`.
- **Comprehensive audit coverage**: Closed every unaudited mutation path across `smeazy-pos` (`order.open`, `order.add_item`, `order.update_item_qty`, `order.remove_item`, `order.item_status`, `order.discount`, `order.assign_waitstaff`, `kitchen.send`), `smeazy-tables` (`table.transfer`, `table.merge` via `audit_tx` + active kitchen ticket rename sync), `smeazy-kitchen` (`kitchen.acknowledge`, `kitchen.dispatch_item`), `smeazy-iam` (`auth.register`, `auth.login`, `auth.pin_login`, `profile.update`), `smeazy-inventory` (`stock.stocktake_count`, `inventory.category_deactivate`, `inventory.category_reactivate`, `inventory.category_delete`), and `smeazy-accommodation` (`room_create`, `room_update`, `room_delete`, `key_returned`, `check_in`, `set_ready`).
- **Departments retained & fixed**: Departments actively drive register-to-category POS scoping (`register_categories`), system-managed `Accommodation` detection, and `Kitchen` recipe-linked stock takes. Kept departments and fixed `update_category` (`clear_department` flag) and `PosOrderPage` (categories with `department = NULL` stay visible across registers).
- **System-managed Accommodation rooms**: `Accommodation` category carries `is_system = 1` and cannot be created/edited/deleted from Inventory. Rooms are strictly managed via `/accommodation/rooms` (`crates/smeazy-accommodation`), always store `track_inventory = 0, quantity_on_hand = 0`, are excluded from Inventory lists (`exclude_accommodation=true`) and Stock Takes, and preserve/enhance the `ready → occupied → readying (key returned) → ready` lifecycle with timezone-safe UTC→Local 11:00 AM checkout sweeps.
- **Ingredients CoG/Unit & Scoped Stock Takes**: Ingredients (`item_type = 'assembly'`) disallow `sale_price` and compute `cost_price = round_money(purchase_cost / units_per_cost)`. Stock takes launch in either `counter` scope (direct non-Kitchen, non-Accommodation products) or `kitchen` scope (ingredients, automatically recalculating linked Kitchen product `quantity_on_hand` via `sync_recipe_product_quantities_tx` on completion and on every ingredient stock change). Kitchen products with 0 recipe components report `is_unmanaged = 1` and render an `Unmanaged` badge in Inventory and POS.
- **Members' Loyalty & NTAG 21x RFID Points Wallet (Phases 1–5 — Dual Concurrent Datastreams + Built-In Smartphone NFC)**: Existing SQLite ↔ Supabase 34-table sync remains completely untouched as Datastream 1. Implemented the full AWS Serverless Datastream 2 stack (`infra/members-program/template.yaml` + 8 Node 20 TypeScript Lambdas + DynamoDB single-table `MembersProgramTable` with atomic `TransactWriteItems` + Cognito `Members`/`Waitstaff` + SQS/EventBridge 3-min Daraja STK reconciler + S3/CloudFront PWA in `apps/member-portal/`), adapted from NTAG 424 DNA to **NTAG 213/215/216** using hardware 7-byte UID + 24-bit monotonic `NFC_CNT` ASCII mirror, per-card HMAC-SHA256 binding token in 32-bit `PWD`/`PACK` write-protected NDEF memory, atomic `last_ctr < new_ctr` replay blocking, and `scrypt` Member PIN enforcement above `500` pts. Built native Android ISO 14443-3A (`NfcA`) NTAG 21x read/write directly into SMEazy POS (`SmeazyNfcBridge.kt`, `MainActivity.kt`, `AndroidManifest.xml`, `modules/members-program/src/nfcBridge.ts`) plus Web NFC fallback and an optional desktop ACR122U CLI (`tools/card-provisioner/`). All POS UI touchpoints (`MembersProgramPage.tsx`, `MemberPointsModal.tsx`) remain strictly gated behind `ENABLE_MEMBERS_PROGRAM=false` by default.

## Engineering Decisions (v3.1.2)

- **Table rename & active order consistency (`crates/smeazy-tables`)**: `PUT /tables/:id` validates non-empty names, resolves unique-name collisions cleanly (returning `409 Conflict` against active tables and renaming soft-deleted conflicts), atomically syncs `pos_orders.table_name` and active `kitchen_orders.table_name` for any open order on that table, enforces `is_pos_staff_or_above`, and writes `table.renamed` / `table.updated` entries via `audit_tx`.
- **Pull-only Remote Executive JSON snapshot (`remoteExecStore.ts` + `remoteExecAnalytics.ts` + `src-tauri/src/lib.rs`)**: Android devices do not spawn the `smeazy-api` sidecar server. Remote Supabase clients now pull read-only (`GET` only, never push/write) across the 17 executive/auth tables directly from Supabase PostgREST and save a local JSON snapshot file (`remote_exec_data.json` in Tauri `app_data_dir` on Windows/Android, IndexedDB fallback on web). Executive authentication verifies Argon2 hashes natively in Rust via Tauri (`verify_argon2_password`, with `@noble/hashes/argon2.js` fallback on web) and restricts access to Executive/Owner roles (`executive_staff`, `entrepreneur`, `solopreneur`), scoped strictly to `/executive` and read-only `/profile`.
- **Executive Dashboard sync & connectivity UX**: Remote Exec sessions read analytics directly from the local JSON snapshot (exact 1:1 parity with `crates/smeazy-analytics/src/service.rs::executive_insights`), refresh by pulling updated Supabase records into the local JSON file, auto-sync every 2 minutes while visible (plus on reconnect/foreground), and surface an Online/Offline status pill and offline warning banner.
- **Android launcher & adaptive icons**: Replaced default Tauri placeholder icons in `src-tauri/gen/android/app/src/main/res/` and `src-tauri/icons/android/` with the Windows blue `#4F46E5` S icon across all densities (`mdpi`–`xxxhdpi`), round icons, and API 26+ adaptive icon XMLs (`ic_launcher.xml`, `ic_launcher_round.xml`, `#4F46E5` background).

## Engineering Decisions (v3.1.0)

- **Migration numbering (`1000_v3_1_0_refunds_and_sync.sql`)**: Numbered `1000` because v3.0.0 already shipped `999_create_table_service_requests.sql`; numbering below `999` would trigger sqlx ordering failures on existing v3.0.0 databases.
- **Role separation**: `executive_staff` is scoped exclusively to `/executive` (`can_view_executive_dashboard`) and read-only analytics (`can_view_analytics`), and excluded from operational endpoints (`is_manager_or_admin`, `is_storekeeper_or_above`, `is_pos_staff_or_above`, `can_request_refund`). `admin_staff` has full operational & refund approval access (`can_approve_refund`) and is excluded from `can_view_executive_dashboard`. `entrepreneur` (Owner) retains access to both.
- **Refund & reversal workflow**: Cashiers, Admins, and Owners (`can_request_refund`) submit requests; only Admins & Owners (`can_approve_refund`) can authorize or reject them. Approval executes atomically in a SQLite transaction (negative `payment_records` entry, `pos_orders.refunded_amount`/status/balance update, optional restock + `inventory_movements`, and `audit_tx`).
- **Full Supabase Cloud sync**: Implemented dynamically over PostgREST (`crates/smeazy-api/src/sync.rs`) mirroring all 34 SQLite tables defined in `supabase/full_schema.sql`. Remote Windows/Android devices bootstrap via `POST /sync/bootstrap` into local embedded SQLite with background auto-sync enabled, preserving 100% offline resilience and API parity alongside LAN Network Pairing.

## Engineering Decisions (v2.7.1)

- **Roles for Orders View, Receipt Reprint, and Customer Tabs Settlement**: Gated to `is_manager_or_admin` on the backend (`entrepreneur`, `admin_staff`, `executive_staff`, `cashier`) and `'orders'` / `'customers'` capabilities in `frontend/src/lib/permissions.ts`. This matches existing dashboard access where Cashiers have manager-level dashboard privileges while Storekeepers (inventory-only) and Waitstaff (POS floor-only, no dashboard) are excluded.
- **Staged Production Role Enforcement**: `process_batch` and `complete_processing` require `is_storekeeper_or_above` (`entrepreneur`, `admin_staff`, `executive_staff`, `cashier`, `storekeeper`) in both the HTTP handlers and service layer.
- **Legacy Tabs with Prior Payments**: Migration `012_tab_settlements.sql` adds `paid_quantity INTEGER NOT NULL DEFAULT 0` to `pos_order_items` and a `tab_settlements` idempotency table. Existing tabs created before migration 012 default `paid_quantity = 0` on all lines and derive their already-paid portion from `payment_records` (`unallocated_paid_amount`). When settling by item selection on a tab with prior unallocated payments, the backend caps `amount_due` at `remaining_balance` so a customer is never charged more than the remaining balance owed on the tab.
- **Idempotency for Tab Settlement**: `POST /pos/orders/:id/settle` accepts an optional `idempotency_key` and stores the serialized `TabSettlementResult` in `tab_settlements` inside the same SQLite transaction as the payment record, item `paid_quantity` updates, order balance/status update, and audit entry. Duplicate submissions with the same key return the original settlement result without recording duplicate payments.
- **Release Tag Conservative Decision**: Although the Phase 5 prompt mentions `git tag v2.7.1` and pushing the tag, the mandatory rule in `AGENTS.md` states _"Work on a feature branch. Do not push to `main` or create release tags"_, and `.github/workflows/build.yml` publishes a live production auto-updater release on every `v*` tag push. Following the prompt instruction _"where a decision is needed, take the most conservative option, then record the decision in AGENTS.md and in your final report"_, we did **not** create or push the `v2.7.1` git tag.

## Known gaps

- `wallet_ledger` crediting the full total when a tab is opened, and no entry on `pay_tab` / `settle_tab`
- Analytics excluding status `'tab'` orders from revenue until settled
- Bad-debt write-off for tabs
- Spoiling a specific batch out of FEFO order
- Manual batch creation not changing `quantity_on_hand`
- Batch records for finished goods from `complete_processing`
- WIP spoilage, WIP in stock takes, KDS awareness of staged production
