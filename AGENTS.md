# SMEazy POS

Offline-first hospitality point-of-sale. Rust API with embedded SQLite, React frontend, shipped as Windows & Android apps via Tauri 2. Primary deployment: Cats on the Rocks (bar, kitchen, pool, accommodation). Current version: 3.1.2.

If this file and the code disagree, trust the code. README.md is detailed but its architecture tree is partly out of date (some old stub crates were removed in 2.2). List `crates/` to see what exists.

## Layout

- `crates/` Rust workspace: smeazy-domain (types), smeazy-common (HTTP helpers, JWT), smeazy-iam (auth), smeazy-inventory, smeazy-pos (orders, payments, kitchen dispatch), smeazy-tables, smeazy-kitchen, smeazy-analytics, smeazy-api (Axum binary that wires everything)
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
