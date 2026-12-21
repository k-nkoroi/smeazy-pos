# SMEazy POS Changelog

All notable changes to SMEazy POS are documented in this file.

---

## v4.0.0

### Dynamic Event & Conference Venues (`migrations/1004_v4_0_0_dynamic_venues_and_updater.sql`)
- **Replaced Hardcoded KES 3,000 Flat-Rate Conference Hall with Dynamic Managed Venues (`crates/smeazy-accommodation`, `frontend/src/pages/BookingsPage.tsx`, `PosOrderPage.tsx`, `wordpress-plugins/smeazy-bookings/`):**
  - Added `event_venues` table (synced as table #36 in `crates/smeazy-api/src/sync.rs` and `supabase/full_schema.sql` / `reset_and_recreate.sql`) supporting unlimited event spaces (conference halls, boardrooms, gardens, lawns, poolside decks) with per-venue `capacity_pax`, `pricing_unit` (`HOURLY` | `HALF_DAY` | `FULL_DAY` | `PER_EVENT`), `rate_kes`, `deposit_pct`, `amenities`, and operational lifecycle (`READY` | `BOOKED` | `READYING` | `MAINTENANCE`).
  - Added full `/venues` CRUD API (`GET/POST /venues`, `PUT/DELETE /venues/:id`, `PATCH /venues/:id/status`) with audit logging (`venue.create`, `venue.update`, `venue.status_change`, `venue.delete`), non-breaking migration of legacy `CONF-HALL` rows, optional manager `rate_override_kes`, and per-venue double-booking `409 Conflict` guards across POS and Bookings.
  - Added **Venues Manager** tab inside `BookingsPage.tsx` mirroring the Accommodation Room board and upgraded the `smeazy-bookings` WordPress plugin (`v4.0.0`) with dynamic multi-venue selection and live per-venue calendars.

### License-Gated Software Updater & Graceful Sidecar Shutdown (`crates/smeazy-api/src/internal.rs`, `src-tauri/src/lib.rs`, `SettingsPage.tsx`)
- **Zero-GitHub License-Gated Release Channel:** Added `POST /wp-json/smeazy-licensing/v1/updates/check`, `GET /updates/manifest?token=...`, and `GET /updates/download?token=...` (Ed25519 `SMZCERT1` verification + 15-min HMAC download tokens + Tauri minisign `.sig` support in `smeazy-digital-catalog` v1.1.0 & `smeazy-licensing-engine` v1.1.0).
- **Safe WAL-Checkpointed Sidecar Shutdown:** Added loopback-only, constant-time `X-Shutdown-Token` protected `POST /internal/shutdown` (`PRAGMA wal_checkpoint(TRUNCATE);` + graceful Axum shutdown) and `GET /internal/license-cert` in `smeazy-api`. Managed `CommandChild` inside `SidecarState` in `src-tauri/src/lib.rs`, wired `RunEvent::Exit` cleanup, and sequenced desktop updates (`download + verify signature -> graceful sidecar shutdown -> NSIS install -> relaunch`) with live multi-stage progress UI in `SettingsPage.tsx`.

### Exact In-Browser POS Live Demo & Off-Site Cloudflare Pages Hosting (`VITE_DEMO_MODE=true`)
- **Real React POS Mirror (`frontend/src/demo/`, `frontend/public/seed-data.json`):** Replaced the miniature HTML prototype with a dedicated `npm run build:demo` Vite build (`base: './'`, `HashRouter`, route-level `React.lazy` code splitting + vendor chunks + `AppErrorBoundary`, minified `seed-data.json`) seeded with **Savannah Breeze Resort & Grill** (136 orders, 6 RBAC roles with quick switcher & PINs, Executive 2×2 Menu Matrix, FEFO batches, two-stage WIP processing, 4 Dynamic Event Venues, 6 Accommodation Rooms, QR Table #14 call simulator, simulated PN532 1FA RFID checkout, and manual Cash/M-Pesa top-up verification). Zero network calls leave the browser; dead-code gated from desktop/Android builds.
- **Fast Off-Site Hosting & Direct Redirect (`smeazy-digital-catalog` v1.1.0):** Added first-class **Off-Site Hosted Demo URL (Cloudflare Pages / Netlify / Vercel)** mode in **SMEazy Products → Edit** (defaulting to instant HTTP `302` redirect from `/{product-slug}/demo/` with `?buy_url=...` passed to `DemoRibbon.tsx`, keeping on-site Static Demo ZIP extraction as a collapsible fallback).

### Members Program Offline / Manual Cash & M-Pesa Top-Ups + Verification
- **Zero-Daraja Manual Top-Up Workflow (`supabase-members/schema.sql`, `store.ts`, `router.ts`, `modules/members-program/`):** Added `member_manual_topup_requests`, `member_ledger_txns.{payment_method,verified_by}`, configurable `manual_payment_instructions`, and PostgreSQL `FOR UPDATE` ACID RPCs `atomic_credit_manual_topup` & `atomic_approve_manual_topup_request` with strict duplicate M-Pesa confirmation code (`409 DUPLICATE_RECEIPT`) protection across both STK Push and manual channels.
- **POS Cashier Verification & Offline Queue (`frontend/src/pages/MembersProgramPage.tsx`, `Sidebar.tsx`):** Added **Top-Ups & Verification** tab for direct counter Cash / offline M-Pesa point loading, a pending verification queue for Member Portal payment proofs (included in the Sidebar `Members` badge), and a durable `localStorage` offline outbox (`smeazy_offline_manual_topups_v1`) with deterministic idempotency keys that syncs automatically when connectivity returns.
- **Member Portal Manual Proof Submission (`apps/member-portal/src/pages/MemberDashboard.tsx`, `wordpress-plugins/smeazy-members-portal/`):** Added **Manual M-Pesa / Cash** submission mode (default alongside M-Pesa STK Push) displaying venue payment instructions, live points preview, M-Pesa confirmation code entry, and submission status tracking (`PENDING` / `APPROVED` / `REJECTED`).

### Pure `SaasLauncher` Child Theme & WXR 1.2 Site Import (`licensing-engine/`)
- Replaced custom child theme with zero-custom-CSS `saaslauncher-structellect-child` inheriting 100% of `SaasLauncher` (`2.0.21`) styling, fixing the parent `style.css` child enqueue bug, preserving native FSE `wp:navigation`, overriding footer copyright dynamically (`All Rights reserved © Structellect Industries <year>`), adding native `styles/structellect-light.json` style variation, and shipping validated WXR 1.2 import `structellect-saaslauncher-import.xml`.

---

## v3.3.4

### Member Points Checkout HTTP 415 Fix & Documentation Refresh
- **Fixed HTTP 415 Unsupported Media Type on Member Points Settlement (`frontend/src/lib/membersBridge.ts`, `frontend/src/lib/api.ts`, `modules/members-program/src/posLoyaltyAdapter.ts`):**
  - Wrapped `discountKes` as `{ discount: discountKes }` when calling `posApi.applyDiscount` (previously passed a bare number, causing Axios to omit `Content-Type: application/json` and Axum's `Json<ApplyDiscountReq>` extractor to reject the request with `415`).
  - Strictly typed `posApi.applyDiscount(orderId, { discount: number })` so bare numbers are caught at compile time.
  - Fixed standalone `createHttpSmeazyPosTransport` to call `POST /pos/orders/:id/discount` (matching `crates/smeazy-pos/src/routes.rs`) instead of `PUT`.
  - Surfaced local POS API error messages cleanly inside `MemberPointsModal.tsx` and added an E2E regression test in `supabase-members/test/e2e.test.ts` covering both the JSON discount payload and 100% member discount (`0 pts`) checkout.
- **Full Documentation Refresh:** Updated `README.md`, `supabase-members/README.md`, `modules/members-program/README.md`, `infra/members-program/README.md`, `TAURI-BUILD-GUIDE.md`, `wordpress-plugins/smeazy-members-portal/readme.txt`, `CHANGELOG.md`, and `AGENTS.md` to reflect v3.3.4 (MIFARE Classic 1K primary cards, USB-Serial PN532, Android M1 NFC, 1FA checkout + optional 2FA toggle, Company Details & Logo editor, Zero-CORS proxy, and WordPress 7.2 Shadow DOM plugins).

---

## v3.3.3

### MIFARE Classic 1K Full-Stack Parity (Desktop PN532 + Android NFC + Live Edge Function) & 2FA Toggle Fix
- **Fixed 2FA PIN Toggle Persistence (`supabase-members/supabase/functions/_shared/store.ts`, `router.ts`):** Explicit `require_member_pin` saved from **Members → Discounts & Security** now strictly takes precedence over any environment fallback so turning 2FA OFF (`1FA Card-Only`) persists cleanly and never reverts to ON.
- **Hardened PN532 M1 Block 4 Write Key Fallback (`src-tauri/src/pn532_serial.rs`):** Added `authenticate_and_write_mifare_block_verified` so cards whose Key A is read-only (e.g. NDEF-formatted cards where Key B `FF..FF` holds write access) automatically re-select after `0x14` HALT and succeed via Key B with byte-for-byte read-back verification.
- **Native Android MIFARE Classic 1K Support (`SmeazyNfcBridge.kt`, `modules/members-program/src/nfcBridge.ts`, `MembersProgramPage.tsx`):** Added `android.nfc.tech.MifareClassic` Sector 1, Block 4 read/write + read-back verification alongside NTAG 213/215/216 so both Windows USB-Serial PN532 and NFC Android terminals provision and read M1 cards seamlessly.
- **Outdated Edge Function Diagnostics (`MembersProgramPage.tsx`):** Added clear toast diagnostics if the deployed `members-api` Edge Function on Supabase Project 2 has not yet been redeployed.

---

## v3.3.2

### Company Details & Logo Editor in Settings
- **Editable Onboarding Company Profile (`crates/smeazy-iam`, `frontend/src/pages/SettingsPage.tsx`):** Added `GET /auth/business` and expanded `PUT /auth/business` to update **Business Name**, **Registration Number**, and **Company Logo** (upload PNG/JPG/WebP under 500 KB or clear back to default) with full `business.update` audit logging. Saving updates `useDeviceStore` live across the Sidebar, thermal receipts, login screen, and paired terminals.

### USB-Serial PN532 Reader (CH340) + MIFARE Classic 1K (M1) Cards + 1FA Checkout
- **Auto-Detecting PN532 USB-Serial Driver (`src-tauri/src/pn532_serial.rs`, `tools/card-provisioner/src/pn532Serial.ts`):**
  - Automatically discovers CH340 USB-to-Serial PN532 readers (`VID: 0x1A86`, `PID: 0x7523`, `115200` baud) with optional manual COM port override (e.g. `COM5`) in **Settings** and **Members → RFID Card Provisioner**, compiled strictly under `#[cfg(desktop)]` so Android builds stay completely unaffected.
  - Full PN532 HSU framing (`55 55` + 12×`00` wakeup, `SAMConfiguration 0x14 01 14 01`, bounded `RFConfiguration` passive retries, `InListPassiveTarget 0x4A 01 00`, ACK `00 00 FF 00 FF 00` stripping, and response checksum verification).
  - Exposed Tauri commands `pn532_get_reader_status`, `pn532_read_member_card`, `pn532_provision_member_card`, and `pn532_cancel_operation`.
- **Resilient MIFARE Classic 1K (M1) Sector 1, Block 4 Storage & Safety Guardrails:**
  - Stores a server-generated 16-byte cryptographic HMAC-SHA256 member token in **Sector 1, Block 4** (`0x30` read / `0xA0` write + immediate byte-for-byte read-back verification before binding in cloud DB).
  - Hard-blocks writes to Block 0 (manufacturer UID) and all Sector Trailer blocks (`3, 7, 11, ...`) so cards can never be bricked.
  - Automatically tries Key A (`0x60`) & Key B (`0x61`) across `[FF FF FF FF FF FF, D3 F7 D3 F7 D3 F7]` and re-selects the card (`InListPassiveTarget`) whenever auth error `0x14` places the card into `HALT`.
  - Extensible card family abstraction (`MIFARE_CLASSIC_1K` 4-byte UID / SAK `0x08`/`0x18` alongside `NTAG213`/`215`/`216` 7-byte UID / SAK `0x00`) across both **Supabase Project 2 (`supabase-members/`)** and **AWS Serverless (`infra/members-program/`)**.
- **Streamlined 1FA Card-Only Checkout & Insufficient Points Protection (`MemberPointsModal.tsx`, `posQuote.ts`, `posRedeem.ts`, `router.ts`):**
  - Removed the mandatory 4-digit Member PIN prompt by default (`REQUIRE_MEMBER_PIN=false`), keeping `pin_hash` and optional 2FA cleanly toggleable for future phases without rewriting the schema.
  - Card tap now authenticates the card and previews Member Name, live balance, discounted total, and required points: sufficient balances auto-charge atomically under `member_points` tender, while insufficient balances block charging completely and display exact current balance, required points, and shortfall with a quick **Switch Payment Method (Cash / M-Pesa)** option.

---

## v3.3.1

### Zero-CORS Members Cloud Proxy & POS Approval Workflow for Website Signups
- **Eliminated `Failed to fetch` CORS Errors (`crates/smeazy-api/src/members_proxy.rs`, `frontend/src/lib/membersBridge.ts`):** Added authenticated server-side proxy `POST /members-cloud/proxy` so Tauri Desktop & Android WebViews route Datastream 2 requests through Rust `reqwest` with zero CORS preflight failures and clear HTTP/Edge Function diagnostics.
- **Website Member Registration → POS Staff Approval (Zero Email Verification Stage):** Removed the 6-digit email verification stage and `Verify` tab from the website Member Portal (`apps/member-portal/` & `wordpress-plugins/smeazy-members-portal/`). Visitors submit a registration request (Name, M-Pesa Phone, Email, Password, 4-Digit POS Card PIN) to `public.member_registration_requests` (`POST /v1/public/member-requests`); authorized POS staff (Cashiers+) see a Sidebar badge and **Pending Website Membership Applications** queue in **Members Area** (`GET /v1/members/requests`, `POST /v1/members/requests/:id/approve`, `POST /v1/members/requests/:id/reject`). Approval creates the pre-confirmed Supabase Auth user (`email_confirm: true`), wipes the encrypted pending password, and adds the member immediately to the active directory.
- **WordPress 7.2 Plugin Fixes & Editorial Redesign (`wordpress-plugins/`):**
  - `SMEazy Bookings`: Added automatic URL normalization, dual JWT + `sb_publishable_` key support, automatic PostgREST table fallback on 404 RPCs, case-insensitive `Accommodation`/`Accomodation` room matching, fixed unresponsive Conference Hall selection, and removed all emojis and gradient styles.
  - `SMEazy Members Portal`: Replaced `<iframe>`, `template_redirect`, and root-scoped Service Worker with an isolated **Shadow DOM** host (`attachShadow({ mode: 'open' })`), automatic cleanup of any legacy service worker, clean light/neutral styling, and WP Admin connection testing.
- **Members Area UI Fixes:** Fixed white-on-light heading contrast (`text-slate-900`) and literal `\$0/mo` string in `MembersProgramPage.tsx`.

---

## v3.3.0

### Room Double-Booking Prevention
- **Strict API & POS Double-Booking Guards:** `PosService::add_item` now validates room and Conference Hall availability via `AccommodationService::validate_space_available_for_order` **before** inserting a line item (`409 Conflict` if a room is already `occupied` by another order, `readying`, or reserved today for another guest). Adding extra nights to the *same* open order remains permitted seamlessly.
- **Manual Check-In Guard:** `PUT /accommodation/rooms/:item_id/occupied` rejects double-occupying an already `occupied` or `readying` room.
- **Live POS Availability Indicators:** `PosOrderPage` displays live room and Conference Hall status pills (`Ready`, `Occupied`, `Readying`, `Reserved`, `On this bill (+night)`), disables unavailable spaces, and displays clear server conflict messages.

### Bookings Calendar & Conference Hall (KES 3,000 Flat Rate)
- **New `Bookings` Tab (`/bookings`) & Migration `1002_v3_3_0_bookings_and_conference_hall.sql`:**
  - **Conference Hall:** Auto-provisions system-managed category `Conference & Events` (`department = 'Events'`, `is_system = 1`) and POS item `Conference Hall` (`CONF-HALL`, flat rate **KES 3,000/day**, non-stocked, excluded from Inventory & Stock Takes).
  - **Accommodation Rooms:** Seamless date-range booking with atomic overlap prevention, synchronized with the existing `Ready → Occupied → Readying (Key Returned) → Ready` room lifecycle and walk-in POS orders.
  - **Interactive Monthly Calendar:** Highlights every booked room and Conference Hall date for clear planning and availability viewing, with one-click **Check In → Open POS Order**.
  - **Unread Web Booking Notification Flag:** Remote bookings arriving via Supabase Project 1 (`source = 'web'`, `is_read = 0`) trigger a live Sidebar badge on **Bookings** and an unread alert banner with **Confirm** / **Check In** actions.

### Production-Ready WordPress Plugins (HostAfrica / Any WordPress Hosting)
- **`wordpress-plugins/smeazy-bookings/` (`[smeazy_bookings]`):** Clean, modern, mobile-responsive multi-step booking wizard connecting to Supabase Project 1 via safe `SECURITY DEFINER` RPCs (`get_public_businesses`, `get_public_booking_catalog`, `get_public_booked_dates`, `create_public_web_booking`). Dynamically adapts fields step-by-step (Space Type → Room selection if Room → Live Availability Calendar → Guest Details) and prevents double-booking atomically with `pg_advisory_xact_lock`.
- **`wordpress-plugins/smeazy-members-portal/` (`[smeazy_members_portal]`):** Packages the complete Member Portal PWA (pre-built assets + dynamic `manifest.webmanifest` + Service Worker + WP Admin settings) so members can register, check balances, top up via M-Pesa STK Push, manage their 4-digit PIN, freeze lost cards, and install the PWA directly from WordPress without theme CSS conflicts.

### Automatic Cashier+ & Waitstaff Authorization for Members Cloud
- Eliminated the manual SQL role-promotion step (`UPDATE auth.users ... '{"role":"waitstaff"}'`) and second staff login screen.
- Added shared `GET /members-config` and `PUT /members-config` endpoints backed by SQLite `business_settings` plus `POS_STAFF_API_KEY` header verification in `supabase-members` Edge Functions (`x-pos-staff-key` + POS staff identity/roles). Logged-in Cashiers & up automatically operate the Members Area, Waitstaff automatically operate POS NFC checkout, and `POST /v1/staff/sync-roles` syncs matching Supabase Auth accounts automatically.

### Supabase Project 1 Clean Reset Script
- Added `supabase/reset_and_recreate.sql` to drop and recreate all 35 mirrored tables and public booking RPCs cleanly (plus `NOTIFY pgrst, 'reload schema'`) when older cloud deployments experience structural conflicts blocking POS push.

---

## v3.2.1

- **Standalone 2nd Free-Tier Supabase Backend for Members Program (`supabase-members/`):** Full-parity Datastream 2 backend with zero AWS requirement (PostgreSQL `FOR UPDATE` ACID RPCs + strict RLS + durable `mpesa_callback_queue` + 3-minute `pg_cron` reconciler + 3 Deno Edge Functions `members-api`, `mpesa-webhook`, `stk-reconciler`). AWS Serverless (`infra/members-program/`) remains available as an optional fallback.
- **Dashboard Members Area (Cashiers & Up) + Mandatory 4-Digit PIN 2FA POS Checkout:** Added `/members` (`MembersProgramPage.tsx`) gated to Owner, Admin Staff, and Cashier, plus a 2-step **Waitress → Member Handoff** masked 4-digit PIN touch keypad in `MemberPointsModal.tsx` enforced on **100% of Member card transactions** (`pin_threshold_points = 0`).

---

## v3.2.0

- **Complete System-Wide Audit Logging:** Added structured `audit_logs` entries across every remaining mutation path (`order.open`, `order.add_item`, `order.update_item_qty`, `order.remove_item`, `order.item_status`, `order.discount`, `order.assign_waitstaff`, `kitchen.send`, `kitchen.acknowledge`, `kitchen.dispatch_item`, `table.transfer`, `table.merge`, `auth.register`, `auth.login`, `auth.pin_login`, `profile.update`, `stock.stocktake_count`, category deactivation/deletion, and all accommodation room actions).
- **Departments Retained & Fixed:** Fixed category editing (`clear_department` flag) and ensured categories with `department = NULL` stay visible across all POS registers.
- **System-Managed Accommodation Rooms:** `Accommodation` category carries `is_system = 1` and is managed exclusively via `/accommodation`. Rooms store `track_inventory = 0, quantity_on_hand = 0`, are excluded from Inventory lists and Stock Takes, and preserve/enhance the **Ready → Occupied → Readying (Key Returned) → Ready** lifecycle with timezone-safe 11:00 AM checkout sweeps.
- **Ingredients Cost / Per Unit → CoG per Unit:** Removed Sale Price from Ingredients (`item_type = 'assembly'`), computing `cost_price = round_money(purchase_cost / units_per_cost)`.
- **Deactivate & Delete Categories:** Added deactivate, reactivate, and permanent delete (safely unassigning items) in **Inventory → Categories**, with system categories protected.
- **Scoped Counter & Kitchen Stock Takes + Unmanaged Kitchen Products:** Added `counter` and `kitchen` stock-take scopes (Kitchen updates ingredients and cascades through recipes to recalculate Kitchen products). Kitchen products with 0 recipe components render an **Unmanaged** badge.
- **Members' Loyalty & NTAG 21x RFID Points Wallet (Phases 1–5) + Built-In Smartphone NFC:** Added `modules/members-program/`, `infra/members-program/`, `apps/member-portal/`, `tools/card-provisioner/`, and native Android ISO 14443-3A (`NfcA`) read/write (`SmeazyNfcBridge.kt`, `MainActivity.kt`) behind `ENABLE_MEMBERS_PROGRAM=false`.

---

## v3.1.2

- **Rename / Edit Floor Tables:** Rename floor tables (and edit area/capacity) directly from the Floor Plan context menu (`⋮` or right-click) on available and occupied tables, atomically updating open POS orders and active Kitchen tickets with `table.renamed` audit logging.
- **Remote Executive Portal (Pull-Only JSON Storage):** Remote Supabase clients (Windows & Android) pull read-only across the 17 executive/auth tables into a local `remote_exec_data.json` snapshot, verify Argon2 hashes natively in Rust, auto-sync every 2 minutes, and display live Online/Offline indicators.
- **Android App Icon Parity:** Replaced placeholder Android launcher & adaptive icons with the Windows blue `#4F46E5` **S** icon across all densities.

---

## v3.1.0

- **POS Clock Fix & Settings Override:** Fixed UTC vs local timezone mismatch; added live ticking POS clock header and Settings override (system/offset/timezone/12h-24h).
- **Delete Pending Draft Stock Takes:** Allowed deleting `draft` stock takes (audited under `stock.stocktake_delete`); completed stock takes remain locked.
- **Audit Log Export & Enhanced Filtering:** Added date-range filtering, keyword search, and CSV/JSON export (`logs.export`).
- **Refund & Transaction Reversal Approval Workflow:** Cashiers/Admins/Owners submit refund requests (`/refunds` or `/orders`); Admins & Owners approve/reject atomically with optional restock and negative payment entries.
- **Refactored Roles & Executive Insights Dashboard (`/executive`):** Dedicated executive intelligence suite (KPI growth, gross margin, hourly/DOW demand, Menu Engineering BCG Matrix, staff productivity, operational risk radar) scoped to Executives & Owners; operational management scoped to Admins & Owners.
- **Full Supabase Cloud Database Sync:** Dynamic bidirectional PostgREST mirror (`crates/smeazy-api/src/sync.rs`) alongside LAN Network Pairing.
- **Adaptive Cross-Device Responsiveness:** Mobile drawer, role-aware bottom nav bar, safe-area insets, and mobile POS Menu/Bill switcher.

---

## v2.7.1

- **Orders History & Receipt Reprints (`/orders`):** Server-side paginated order history with filters, full order detail, and audited `COPY / DUPLICATE` receipt reprints.
- **Customer Tabs Item-Level & Custom Settlement:** Tab detail screen with item-level paid tracking (`paid_quantity`), idempotent settlement (`tab_settlements`), cash change calculation, and non-cash overpayment protection.
- **Audit, FEFO & Transactional Integrity Fixes:** Transactional FEFO batch drawdown on negative stock-take variances, duplicate PO receipt prevention, atomic `process_batch`, customer profile editing, and expanded audit logs.

---

## v2.6.2

- **Clearer Thermal Receipts:** Forced crisp true-black printing across all primary and secondary receipt lines.
- **Print Bill (Proforma):** Pre-payment proforma bill printing from open POS orders.
- **Per-Item Discounts:** KES or percentage discounts per line item with audit logging.
- **Inline Inventory Price Editing:** Click-to-edit sale and cost prices (`inventory.price_update`).
- **Two-Stage Processing & Expiry Check Screens:** Dedicated Processing and Expiry tabs in Inventory with consistent FEFO batch drawdown across all stock-reducing paths.
- **Cashier Dashboard Access & Kitchen Display Navigation:** Granted Cashiers manager-level dashboard access; added Back/Dashboard/Floor navigation to KDS.

---

## v2.6.1

- **Customizable Receipt Templates:** Settings → Receipt Templates for customer receipts and internal Order Notes.
- **Order Note Ticket:** Internal non-priced floor/kitchen control ticket flagging `●NEW` and strikethrough dispatched items.
- **CI Updater Key Guard:** Fail-fast validation in `.github/workflows/build.yml` when `plugins.updater.pubkey` is unconfigured.

---

## v2.6

- **Customer Tabs / Partial Payments:** Live customer search & partial checkout tabs tracked on the **Customers** page.
- **Inventory Batch Tracking & Expiry Dates:** Batch numbers created on PO receiving or manually with expiry tracking.
- **Staged Kitchen Production:** Support for One-step vs Staged (`wip_quantity`) made-from-scratch kitchen items.

---

## v2.5

- **Self-Updating Desktop App:** Signed GitHub Releases updater in Settings → Software Update.
- **Accommodation Room Status Board:** Automatic **Ready → Occupied → Readying → Ready** room tracking with 11:00 AM checkout sweeps.
- **Search-Based Purchase Orders, Click-to-Edit Bill Quantities, & Uncapped Table Capacity.**

---

## v2.4

- **Append-Only Audit Trail & Activity Logs**, transaction-driven stock, Kitchen dual-inventory recipes, Director's rates, VAT-inclusive pricing (16% default), M-Pesa Daraja scaffold, department-scoped registers, and 15-second POS PIN lock.

---

## v2.3 – v2.1 & V2 Migration (from V1)

- **v2.3:** Multi-role staff, Cashier & Storekeeper roles, department-scoped registers, dual Dashboard/POS login, 15s auto-lock.
- **v2.2:** Cleaned up unused stub crates and legacy frontend pages.
- **v2.1:** Staff PINs, physical stock takes, supplier PO requisitions, staff analytics, single-step business onboarding, printable receipts, Tauri 2 Windows installer.
- **V2 (from V1):** Transitioned to offline-first embedded SQLite Rust backend, full POS UI, Floor Plan (transfer/merge), Kitchen Display Screen, Inventory CSV import/export (WooCommerce & SMEazy formats), and Analytics dashboards.
