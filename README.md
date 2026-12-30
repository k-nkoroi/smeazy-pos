# SMEazy POS — Offline-First Cross-Platform Hospitality Point of Sale (v4.4.0)

A modular, production-grade point-of-sale and hospitality management platform built for bars, restaurants, pools, accommodation cottages, and dynamic event/conference venues. **100% offline-first**: the Rust API embeds SQLite (`WAL` + `busy_timeout`) and applies all schema migrations automatically on first run — no Docker, no local PostgreSQL, and no network connection required to trade. Runs cleanly across **four deployment modes**:

1. **Windows Desktop (`HOST_SERVER`)** — Tauri 2 app with managed `smeazy-api` sidecar on `0.0.0.0:8000`, serving LAN waiter tablets and running the single Supabase Cloud Sync & Backup worker.
2. **Android Standalone (`STANDALONE_MOBILE`)** — Zero-port in-process Tauri IPC bridge (`local_api_request` -> `axum::Router::oneshot()`), **eliminating the fragile sidecar binary and port `8000` TCP server on Android** while syncing offline-first via transactional `sync_outbox` + authenticated Supabase RLS.
3. **Android / Desktop LAN Waiter Terminal (`LAN_CLIENT`)** — Pairs over local Wi-Fi (`http://<HOST_IP>:8000`) via `/health` + `/discovery` diagnostics (latency, recent hosts, pairing QR), with local sync writer disabled so only the host pushes/pulls cloud data.
4. **Headless Linux Mini PC / Raspberry Pi Host (`deploy/lan-host/`)** — Dedicated `systemd` / Docker `HOST_SERVER` for Android-only venues needing 100% offline instant waiter-to-KDS sync.

> **Release history:** See [CHANGELOG.md](./CHANGELOG.md) for detailed release notes from v2.1 through v4.4.0.

---

## Core Capabilities

- **Offline-First POS & Floor Plan:** Color-coded tables, transfer/merge, table rename, per-item & cart discounts (with transactional authoritative order-total recalculation preventing ghost discounts), Director's rates, split payments (Cash / M-Pesa / Card / Member Points), Customer Tabs with item-level settlement, Proforma Bills, Order Notes, customizable black-only thermal receipt templates with configurable **Logo Width (`24–240px`)** + live thermal preview, **Company Details & Logo Editor** in Settings, and 15-second PIN screen lock.
- **Offline-First Staff Shift Management & RFID Badge Attendance:** Reuses existing desktop USB-Serial PN532 (`115200` baud CH340, MIFARE Classic 1K Sector 1 Block 4 read/write + verification) and built-in Android NFC (`MifareClassic` + NTAG 21x) to provision staff RFID badges (`staff_rfid_tags`, storing strictly UID-bound SHA-256 token hashes) and run instant tap-to-clock-in / tap-to-clock-out shifts (`staff_shifts`) from both **Staff → Shifts & Attendance** and the unauthenticated **Login Screen** kiosk, complete with 15-second anti-double-tap protection, live **Currently On Shift** timers, manager manual fallback, per-staff hours summaries, CSV timesheet exports, and full audit logging.
- **KRA eTIMS Compliance via DigiTax Kenya v2 (BYOK OSCU):** Optional company-scoped DigiTax Kenya integration (`https://api.digitax.tech/ke/v2`) behind a provider-agnostic `FiscalAdapter` trait (`none | digitax | risiti_direct`). API keys & Svix webhook secrets stay AES-256-GCM encrypted locally in SQLite (strictly excluded from Supabase sync and backups). Checkouts and approved refunds commit immutable `fiscal_outbox` rows atomically with zero network blocking, generate scannable black-only offline receipt QR codes (`https://receipt.dg.tax/r/{business_id}/{trader_invoice_number}`), decompose VAT-inclusive hospitality totals with optional **2% Catering Levy** and **Service Charge**, map KRA credit-note reason codes (`01`–`06`), drain asynchronously with exponential backoff, and verify optional Svix Standard Webhooks (`POST /fiscal/digitax/webhook`).
- **Kitchen Display, Dual Inventory & Split CSV Import/Export:** Real-time KDS dispatch, FEFO batch & expiry tracking, Purchase Orders, Ingredients with automatic **CoG/Unit** (`Cost / Per Unit`), One-step & Staged recipe production, Category deactivation/deletion, scoped **Counter** vs **Kitchen** stock takes (flagging recipe-less Kitchen items as **Unmanaged**), and separate **Products → Ingredients → Recipes** CSV import/export (`products_export.csv`, `ingredients_export.csv`, `recipes_export.csv` with unique `products` per row + pipe-separated `ING-001:qty` recipes that auto-link and recalculate sellable stock) with Android SAF/WebView CSV picker & export fixes.
- **Accommodation, Dynamic Event Venues & Bookings Calendar:** System-managed `Accommodation` rooms (`Ready → Occupied → Readying (Key Returned) → Ready` with 11:00 AM sweeps), **Dynamic Manageable Event Venues** (`event_venues` CRUD with per-venue pricing units `HOURLY | HALF_DAY | FULL_DAY | PER_EVENT`, capacity, amenities, lifecycle statuses, and optional manager rate overrides), strict API & POS double-booking `409 Conflict` guards, interactive monthly **Bookings Calendar**, one-tap **Check In → POS Order**, and live **Unread Web Booking** notification flags.
- **Multi-Cycle & Lifetime Offline-First Licensing + Auto-Updater:** Single-company, unlimited-devices Ed25519 `SMZCERT1` licensing supporting **Monthly**, **6-Month**, **Annual**, and non-expiring **Lifetime** cycles (plus time-limited discount offers & **Paystack / PesaPal / Daraja / Manual** gateways in `smeazy-licensing-engine` v1.2.1 & `smeazy-digital-catalog` v1.2.0), stored locally inside `smeazy.db` with 48-hour grace countdown, offline clock-rollback protection, and Axum `402` enforcement. Desktop updates stream from `https://smeazy.structellect.co.ke` via verified Ed25519 certificates + Tauri minisign `.sig` verification + loopback WAL-checkpointed graceful sidecar shutdown (`POST /internal/shutdown`).
- **Dual Concurrent Cloud Datastreams (Zero AWS Required):**
  - **Datastream 1 (Supabase Project 1 — Core POS Sync, Full Executive Remote Portal & Online Bookings):** Bidirectional **38-table** non-secret mirror (strictly excluding `company_fiscal_config`, `fiscal_webhook_events`, password hashes, POS PINs, and Daraja/Risiti secrets!) powering the **Full-Functionality Executive Remote Portal** across ALL POS modules (Cloud Snapshot Mode + Live Remote Venue Mode) and live website room & dynamic event venue bookings via WordPress.
  - **Datastream 2 (2nd Free-Tier Supabase Project — Members' Loyalty & RFID Points Wallet):** Strictly isolated points wallet (`supabase-members/`) with PostgreSQL `FOR UPDATE` ACID RPCs, **Manual / Offline Cash & M-Pesa Top-Ups + Cashier Verification Queue + Offline Sync Outbox** (zero Daraja dependency!) alongside optional M-Pesa Daraja STK Push, **Zero-CORS Rust proxy** (`POST /members-cloud/proxy`), **Website Membership Applications → POS Staff Approval**, auto-detecting **CH340 USB-Serial PN532** (`115200` baud) + **built-in Android NFC** for **MIFARE Classic 1K (M1)** (primary, Sector 1 Block 4 HMAC token) and **NTAG 213/215/216** cards, **1FA tap-to-pay checkout by default** (with optional toggleable 4-digit Member PIN 2FA and pre-charge insufficient-points guard), automatic Cashier+/Waitstaff POS authorization, and an optional AWS SAM fallback (`infra/members-program/`).
- **Exact In-Browser Live Demo (`VITE_DEMO_MODE=true`):** Builds the real React POS app (`cd frontend && npm run build:demo`) over an isolated per-visitor browser JSON store (`seed-data.json`), ready for fast off-site hosting on **Cloudflare Pages** (with WordPress `302` direct redirect) or on-site static hosting.
- **Role-Based Security & Complete Audit Trail:** Append-only `audit_logs` covering every state-changing action, CSV/JSON export, Refund/Reversal approval workflow, and strict separation between **Owner**, **Executive**, **Admin**, **Cashier**, **Storekeeper**, and **Waitstaff**.

---

## Repository Architecture

```text
smeazy-pos/
├── crates/
│   ├── smeazy-domain          # Shared types (Money, roles, statuses)
│   ├── smeazy-common          # HTTP helpers, JWT middleware, Ed25519 SMZCERT1 licensing, audit trail, test fixtures
│   ├── smeazy-iam             # Auth, PIN login, staff/roles, RFID badges & shift attendance, registers, settings, business profile & logo, members config
│   ├── smeazy-inventory       # Products, ingredients (CoG/Unit), recipes, FEFO batches, POs, scoped stock takes
│   ├── smeazy-pos             # Open orders, split checkout, tabs, refunds, receipts, space guards
│   ├── smeazy-tables          # Floor plan CRUD, rename, transfer, merge, QR service requests
│   ├── smeazy-kitchen         # Kitchen Display tickets & per-item dispatch
│   ├── smeazy-accommodation   # System-managed rooms, dynamic Event Venues CRUD, Bookings Calendar & check-in
│   ├── smeazy-analytics       # Revenue, product/category/staff analytics & Executive Insights
│   └── smeazy-api             # Axum binary + DigiTax Kenya v2 BYOK eTIMS adapter/worker/webhooks + zero-secret Supabase sync & cloud backup engine + Zero-CORS Members proxy + license guard + loopback shutdown
├── migrations/                # Auto-applied SQLite migrations (001 through 1008)
├── frontend/                  # React + Vite + TypeScript POS, Unified 3-Mode Transport, Dashboard UI & Live Demo
├── src-tauri/                 # Tauri 2 shell (Desktop sidecar + Zero-Port Mobile IPC bridge, signed updater)
│   ├── src/pn532_serial.rs    # Desktop CH340 USB-Serial PN532 driver (MIFARE Classic 1K Block 4 + NTAG 21x)
│   └── gen/android/...        # Native Android NFC (`SmeazyNfcBridge.kt`: MifareClassic + NfcA NTAG 21x)
├── deploy/lan-host/           # Headless Linux Mini PC / Raspberry Pi LAN Host (`systemd`, Dockerfile, Compose)
├── licensing-engine/          # Isolated WordPress portal, licensing server, SaasLauncher child theme, WXR import & Cloudflare D1 backup
├── supabase/
│   ├── schema.sql             # Public QR Customer Table Calling & Menu Mirror (`service_requests`, `public_menu_items`)
│   ├── sync_schema.sql        # Additive v4.2.0 Authenticated RLS Sync (`sync_*`, `apply_sync_batch`, `pos-backups` bucket)
│   ├── full_schema.sql        # Full Project 1 table schema + public WordPress booking & venue RPCs
│   └── reset_and_recreate.sql # Clean drop-and-recreate script for conflicted Project 1 databases
├── supabase-members/          # Datastream 2: 2nd Free-Tier Supabase backend (manual Cash/M-Pesa + STK Push + 3 Edge Functions)
├── modules/members-program/   # Isolated PosLoyaltyAdapter, M1/NTAG 21x crypto & write-plan, NFC bridge
├── apps/member-portal/        # Member Portal source (also builds Shadow DOM assets for the WP plugin)
├── wordpress-plugins/
│   ├── smeazy-bookings/       # WP Plugin #1: [smeazy_bookings] multi-step Room & Dynamic Event Venue calendar
│   └── smeazy-members-portal/ # WP Plugin #2: [smeazy_members_portal] Shadow DOM Member Portal plugin
├── infra/members-program/     # Optional AWS SAM serverless fallback (full M1 & NTAG 21x parity)
├── tools/card-provisioner/    # Desktop CLI & simulators for USB-Serial PN532 (M1) and ACS ACR122U (NTAG 21x)
├── seeds/products_cotr.csv    # Sample product catalog CSV
├── TAURI-BUILD-GUIDE.md       # Local Windows & Android Tauri 2 build guide
└── CHANGELOG.md               # Full version history
```

---

## Prerequisites & Local Quick Start

| Tool           | Version       | Windows Install                    |
| -------------- | ------------- | ---------------------------------- |
| Rust toolchain | stable ≥ 1.75 | `winget install Rustlang.Rustup`   |
| Node.js        | ≥ 18 LTS      | `winget install OpenJS.NodeJS.LTS` |
| Git            | any           | `winget install Git.Git`           |

> **No Docker or local PostgreSQL required.** `smeazy.db` is created automatically on startup with all migrations applied.

### 1. Build & Run the Rust API (Windows PowerShell)

```powershell
# Build backend (single job keeps RAM usage low on Windows)
cargo build --release -p smeazy-api -j 1

# Run locally on http://0.0.0.0:8000
$env:DATABASE_PATH = "smeazy.db"
$env:JWT_SECRET    = "replace-with-a-random-32-char-secret"
.\target\release\smeazy-api.exe
```

### 2. Run or Build the Frontend

```powershell
cd frontend
npm install
npm run dev        # Dev server on http://localhost:3000
npm run build      # Production type-check + Vite bundle
npm run build:demo # Exact zero-network Live Demo into frontend/dist-demo/ (for Cloudflare Pages)
```

### 3. First-Time Onboarding, Company Profile & Catalog Import

1. Open `http://localhost:3000/register`, create the Owner account, activate your License Number (`SMZ-...`), and enter your business name & logo. You can edit your **Business Name**, **Registration Number**, and **Company Logo** anytime later in **Settings → Company Details & Logo**.
2. Import your catalog under **Inventory → Import CSV** (supports `seeds/products_cotr.csv`, WooCommerce exports, or SMEazy normalized CSV).
3. Create Accommodation Rooms under **Accommodation → Add Room** (never via Inventory) and configure your **Event & Conference Venues** under **Bookings → Venues Manager**.

---

## Supabase Project 1 Setup (Core POS Sync, Remote Exec & Online Bookings)

### Fresh Setup

1. Create a free-tier Supabase project (Project 1) at [supabase.com](https://supabase.com).
2. Open **SQL Editor**, paste the entire contents of [`supabase/full_schema.sql`](./supabase/full_schema.sql), and click **Run**.
3. In SMEazy POS, open **Settings → Supabase Cloud Database Sync**, enter your **Project URL** and **Publishable / Anon Key**, enable **Auto-Sync**, and click **Push to Cloud / Sync Now**.

### Fixing Table Structure Conflicts on an Existing Supabase Project 1

If an earlier version of SMEazy POS created tables in Supabase Project 1 whose columns or constraints now conflict and block POS push:

> **Why this is completely safe:** Your local POS SQLite database (`smeazy.db` on the main POS PC) is the offline-first source of truth.

1. Make a backup copy of `smeazy.db` on your main POS PC (for extra safety).
2. Open Supabase Project 1 → **SQL Editor**, paste the full contents of [`supabase/reset_and_recreate.sql`](./supabase/reset_and_recreate.sql), and click **Run**.
   - This drops all 36 SMEazy tables in reverse foreign-key order (`DROP TABLE ... CASCADE`), recreates the clean schema, enables RLS policies, installs the public WordPress booking & dynamic event venue RPCs, and reloads the PostgREST schema cache (`NOTIFY pgrst, 'reload schema'`).
3. Return to SMEazy POS → **Settings → Supabase Cloud Database Sync** and click **Sync Now / Push to Cloud**. All local records push cleanly with zero structural conflicts.

---

## WordPress 7.2 Plugins Setup (HostAfrica / Any WordPress Hosting)

Both plugins in [`wordpress-plugins/`](./wordpress-plugins/) are completely self-contained (zero Node build or Cloudflare required on HostAfrica).

### Plugin 1: `SMEazy Bookings` (Online Room & Dynamic Event Venues Calendar)

1. Zip [`wordpress-plugins/smeazy-bookings/`](./wordpress-plugins/smeazy-bookings/) into `smeazy-bookings.zip`.
2. In WordPress Admin → **Plugins → Add New → Upload Plugin** → upload `smeazy-bookings.zip` → **Activate**.
3. Go to **Settings → SMEazy Bookings**:
   - Enter your **Supabase Project 1 URL** and **Publishable / Anon Key**.
   - Click **Test Connection & Check Rooms** (auto-fills your Business ID).
   - Pick your Brand Accent Color and click **Save Booking Settings**.
4. Create a WordPress page (e.g., `https://adira.co.ke/bookings/`) and insert the shortcode:
   ```text
   [smeazy_bookings]
   ```
5. Visitors step through **Space Type (Room vs Event / Conference Venue)** → **Choose Room or Venue** (with live rate, pricing unit, capacity & amenities) → **Live Availability Calendar** → **Contact Details**. Submitted bookings sync directly into SMEazy POS **Bookings**, triggering the Sidebar unread notification flag and highlighting the calendar date.

### Plugin 2: `SMEazy Members Portal` (Shadow DOM Embed + POS Approval Queue)

1. _(Optional rebuild if you edit `apps/member-portal/`)_: Run `npm run build:wp` inside `apps/member-portal/` to refresh `wordpress-plugins/smeazy-members-portal/assets/`. Pre-built assets are already included in the repo.
2. Zip [`wordpress-plugins/smeazy-members-portal/`](./wordpress-plugins/smeazy-members-portal/) into `smeazy-members-portal.zip`.
3. In WordPress Admin → **Plugins → Add New → Upload Plugin** → upload `smeazy-members-portal.zip` → **Activate**.
4. Go to **Settings → SMEazy Members Portal**:
   - Select **2nd Free-Tier Supabase Project (Recommended)**.
   - Enter your **2nd Supabase Project URL** and **Publishable / Anon Key**, plus your Club Name and Accent Color, click **Test Members Cloud Connection**, and save.
5. Create a WordPress page (e.g., `https://adira.co.ke/members/`) and insert the shortcode:
   ```text
   [smeazy_members_portal]
   ```
6. The portal mounts inside an isolated **Shadow DOM** container (safe on WordPress 7.2 with zero theme CSS clashes and no root Service Worker hijacking). New website registrations submit directly to SMEazy POS under **Members → Pending Website Membership Applications** for Cashier+ approval—no email verification code required.

---

## Datastream 2: Members' Loyalty, RFID Cards & 1FA Tap-to-Pay

See [`supabase-members/README.md`](./supabase-members/README.md) for the complete 10-minute setup on a **2nd Free-Tier Supabase Project** (zero AWS account required).

- **Supported Card Hardware & Readers:**
  - **Primary Desktop Hardware:** CH340 USB-Serial **PN532** reader (`VID: 1A86`, `PID: 7523`, `115200` baud — auto-detected with optional manual COM override in **Settings** and **Members → RFID Card Provisioner**) writing a server-derived 16-byte HMAC token to **MIFARE Classic 1K (M1) Sector 1, Block 4** with resilient `Key A/B` fallback and read-back verification (Block 0 and Sector Trailers are hard-blocked so cards cannot be bricked).
  - **Native Android NFC & NTAG 21x:** Any NFC-enabled Android device running SMEazy POS natively reads and provisions both **MIFARE Classic 1K (M1)** and **NTAG 213/215/216** cards via `SmeazyNfcBridge.kt`.
- **Manual / Offline Cash & M-Pesa Top-Ups + Verification (Zero Daraja Required):**
  - Cashiers+ can credit points directly at reception in **Members → Top-Ups & Verification** for **Cash** or **Offline M-Pesa** (with strict duplicate M-Pesa confirmation code blocking and an automatic offline queue when internet drops).
  - Members can also submit offline M-Pesa confirmation codes or Cash notices from the **Member Portal** for one-click cashier verification inside SMEazy POS (included in the Sidebar `Members` badge). Credited points immediately power the standard RFID card redemption workflow.
- **Streamlined 1FA Checkout (Optional 2FA Toggle):**
  - By default (`require_member_pin = false`), tapping a member's RFID card at POS checkout verifies the card, previews the member's balance and discounted total, and automatically settles the bill under the `member_points` tender (or blocks charging with exact shortfall details if points are insufficient).
  - Cashiers+ can toggle **Require Member 4-Digit PIN at Checkout (Optional 2FA)** on or off anytime under **Members → Discounts & Security**.
- **Automatic Cashier+ & Waitstaff Authorization (No Manual SQL or 2nd Login):**
  1. Set `POS_STAFF_API_KEY` as a secret in your 2nd Supabase project (`npx supabase secrets set POS_STAFF_API_KEY="<random-32-char-key>" --workdir supabase-members`).
  2. In SMEazy POS, open **Members → Cloud Setup**, enter your 2nd Supabase URL, Anon Key, and the same **POS Staff Auto-Auth Bridge Key**, toggle **Enable Members Program**, and click **Save Cloud Configuration**.
  3. Configuration saves to local SQLite `business_settings`, routes through the local Rust `POST /members-cloud/proxy` (zero CORS errors), and automatically shares across all paired terminals.

---

## Building & Publishing Releases (License-Gated Updater & Tauri 2)

Desktop updates are served strictly from `https://smeazy.structellect.co.ke` via the license-gated release channel (`smeazy-licensing-engine` + `smeazy-digital-catalog` in [`licensing-engine/`](./licensing-engine/)). `.github/workflows/build.yml` also supports signed CI builds with `TAURI_SIGNING_PRIVATE_KEY` matching `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`.

See [`TAURI-BUILD-GUIDE.md`](./TAURI-BUILD-GUIDE.md) for local Windows & Android builds and [`licensing-engine/README.md`](./licensing-engine/README.md) for hosting the licensing portal and Cloudflare Pages Live Demo.

---

## Key API Routes Reference

All protected routes require `Authorization: Bearer <jwt_token>`.

| Group                              | Key Endpoints                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Auth, Company & Licensing**      | `POST /auth/register`, `POST /auth/login`, `POST /auth/pin-login`, `GET /auth/me`, `GET/PUT /auth/business`, `GET/PUT /settings`, `GET/PUT /members-config`, `POST /members-cloud/proxy`, `GET /license/status`, `POST /license/{refresh,apply-token,activate-existing}`                                                                    |
| **Rooms, Event Venues & Bookings** | `GET/POST /accommodation/rooms`, `PUT/DELETE /accommodation/rooms/:item_id`, `PUT /accommodation/rooms/:item_id/{ready,readying,occupied}`, `GET/POST /venues`, `PUT/DELETE /venues/:id`, `PATCH /venues/:id/status`, `GET/POST /bookings`, `GET /bookings/{unread-count,availability}`, `POST /bookings/:id/{check-in,acknowledge,cancel}` |
| **POS & Floor**                    | `GET/POST /tables`, `PUT/DELETE /tables/:id`, `POST /tables/{transfer,merge}`, `GET/POST /pos/orders`, `POST /pos/orders/:id/{items,kitchen,checkout,pay,settle,void,discount}`                                                                                                                                                             |
| **Inventory & KDS**                | `GET/POST /inventory/categories`, `GET/POST /inventory/items`, `PUT /inventory/items/:id/recipe`, `POST /inventory/stocktakes`, `GET /kitchen/orders`, `PUT /kitchen/items/:id/dispatch`                                                                                                                                                    |
| **Analytics, Refunds & Sync**      | `GET /analytics/{revenue,products,categories,staff,executive}`, `GET/POST /pos/refund-requests`, `POST /sync/{now,push,pull,bootstrap}`, `GET /audit-logs`                                                                                                                                                                                  |
