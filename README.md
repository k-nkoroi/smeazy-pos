# SMEazy POS — Offline-First Hospitality Point of Sale (v3.3.4)

A modular, production-grade point-of-sale and hospitality management platform built for bars, restaurants, pools, accommodation cottages, and conference venues. **100% offline-first**: the Rust API binary embeds SQLite and applies all schema migrations automatically on first run — no Docker, no local PostgreSQL, and no network connection required to trade. Ships natively for **Windows** and **Android** via Tauri 2, with LAN Network Pairing, dual concurrent Supabase cloud datastreams, auto-detecting **USB-Serial PN532** desktop RFID reader + built-in **Android NFC** for **MIFARE Classic 1K (M1)** and **NTAG 213/215/216** member cards, and turnkey WordPress 7.2 plugins for online bookings and the Member Portal.

> **Release history:** See [CHANGELOG.md](./CHANGELOG.md) for detailed release notes from v2.1 through v3.3.4.

---

## Core Capabilities

- **Offline-First POS & Floor Plan:** Color-coded tables, transfer/merge, table rename, per-item & cart discounts, Director's rates, split payments (Cash / M-Pesa / Card / Member Points), Customer Tabs with item-level settlement, Proforma Bills, Order Notes, customizable black-only thermal receipt templates, **Company Details & Logo Editor** in Settings, and 15-second PIN screen lock.
- **Kitchen Display & Dual Inventory:** Real-time KDS dispatch, FEFO batch & expiry tracking, Purchase Orders, Ingredients with automatic **CoG/Unit** (`Cost / Per Unit`), One-step & Staged recipe production, Category deactivation/deletion, and scoped **Counter** vs **Kitchen** stock takes (flagging recipe-less Kitchen items as **Unmanaged**).
- **Accommodation & Bookings Calendar:** System-managed `Accommodation` rooms (`Ready → Occupied → Readying (Key Returned) → Ready` with 11:00 AM sweeps), **Conference Hall** bookings at flat **KES 3,000/day**, strict API & POS double-booking prevention, interactive monthly **Bookings Calendar**, one-tap **Check In → POS Order**, and live **Unread Web Booking** notification flags.
- **Dual Concurrent Cloud Datastreams (Zero AWS Required):**
  - **Datastream 1 (Supabase Project 1 — Core POS Sync & Online Bookings):** Bidirectional 35-table mirror for POS backup, pull-only **Remote Executive Portal** JSON snapshots on Android/Windows, and live website room/conference bookings via WordPress.
  - **Datastream 2 (2nd Free-Tier Supabase Project — Members' Loyalty & RFID Points Wallet):** Strictly isolated points wallet (`supabase-members/`) with PostgreSQL `FOR UPDATE` ACID RPCs, M-Pesa Daraja STK Push top-ups, **Zero-CORS Rust proxy** (`POST /members-cloud/proxy`), **Website Membership Applications → POS Staff Approval**, auto-detecting **CH340 USB-Serial PN532** (`115200` baud) + **built-in Android NFC** for **MIFARE Classic 1K (M1)** (primary, Sector 1 Block 4 HMAC token) and **NTAG 213/215/216** cards, **1FA tap-to-pay checkout by default** (with optional toggleable 4-digit Member PIN 2FA and pre-charge insufficient-points guard), automatic Cashier+/Waitstaff POS authorization, and an optional AWS SAM fallback (`infra/members-program/`).
- **Role-Based Security & Complete Audit Trail:** Append-only `audit_logs` covering every state-changing action, CSV/JSON export, Refund/Reversal approval workflow, and strict separation between **Owner**, **Executive**, **Admin**, **Cashier**, **Storekeeper**, and **Waitstaff**.

---

## Repository Architecture

```text
smeazy-pos/
├── crates/
│   ├── smeazy-domain          # Shared types (Money, roles, statuses)
│   ├── smeazy-common          # HTTP helpers, JWT middleware, audit trail, test fixtures
│   ├── smeazy-iam             # Auth, PIN login, staff/roles, registers, settings, business profile & logo, members config
│   ├── smeazy-inventory       # Products, ingredients (CoG/Unit), recipes, FEFO batches, POs, scoped stock takes
│   ├── smeazy-pos             # Open orders, split checkout, tabs, refunds, receipts, space guards
│   ├── smeazy-tables          # Floor plan CRUD, rename, transfer, merge, QR service requests
│   ├── smeazy-kitchen         # Kitchen Display tickets & per-item dispatch
│   ├── smeazy-accommodation   # System-managed rooms, Conference Hall (KES 3,000), Bookings Calendar & check-in
│   ├── smeazy-analytics       # Revenue, product/category/staff analytics & Executive Insights
│   └── smeazy-api             # Axum binary + 35-table Supabase sync engine + Zero-CORS Members Cloud proxy
├── migrations/                # Auto-applied SQLite migrations (001 through 1002)
├── frontend/                  # React + Vite + TypeScript POS & Dashboard UI
├── src-tauri/                 # Tauri 2 Windows & Android shell
│   ├── src/pn532_serial.rs    # Desktop CH340 USB-Serial PN532 driver (MIFARE Classic 1K Block 4 + NTAG 21x)
│   └── gen/android/...        # Native Android NFC (`SmeazyNfcBridge.kt`: MifareClassic + NfcA NTAG 21x)
├── supabase/
│   ├── full_schema.sql        # Project 1 schema (35 tables + RLS + public WordPress booking RPCs)
│   └── reset_and_recreate.sql # Clean drop-and-recreate script for conflicted Project 1 databases
├── supabase-members/          # Datastream 2: 2nd Free-Tier Supabase backend (schema + 3 Edge Functions)
├── modules/members-program/   # Isolated PosLoyaltyAdapter, M1/NTAG 21x crypto & write-plan, NFC bridge
├── apps/member-portal/        # Member Portal source (also builds Shadow DOM assets for the WP plugin)
├── wordpress-plugins/
│   ├── smeazy-bookings/       # WP Plugin #1: [smeazy_bookings] multi-step Room & Conference Hall calendar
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
npm run dev      # Dev server on http://localhost:3000
npm run build    # Production type-check + Vite bundle
```

### 3. First-Time Onboarding, Company Profile & Catalog Import

1. Open `http://localhost:3000/register`, create the Owner account, and enter your business name & logo. You can edit your **Business Name**, **Registration Number**, and **Company Logo** anytime later in **Settings → Company Details & Logo**.
2. Import your catalog under **Inventory → Import CSV** (supports `seeds/products_cotr.csv`, WooCommerce exports, or SMEazy normalized CSV).
3. Create Accommodation Rooms under **Accommodation → Add Room** (never via Inventory). The **Conference Hall** (KES 3,000 flat/day) is automatically provisioned the first time you open **Bookings**.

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
   - This drops all 35 SMEazy tables in reverse foreign-key order (`DROP TABLE ... CASCADE`), recreates the clean schema, enables RLS policies, installs the 4 public WordPress booking RPCs, and reloads the PostgREST schema cache (`NOTIFY pgrst, 'reload schema'`).
3. Return to SMEazy POS → **Settings → Supabase Cloud Database Sync** and click **Sync Now / Push to Cloud**. All local records push cleanly with zero structural conflicts.

---

## WordPress 7.2 Plugins Setup (HostAfrica / Any WordPress Hosting)

Both plugins in [`wordpress-plugins/`](./wordpress-plugins/) are completely self-contained (zero Node build or Cloudflare required on HostAfrica).

### Plugin 1: `SMEazy Bookings` (Online Room & Conference Hall Calendar)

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
5. Visitors step through **Space Type (Room vs Conference Hall KES 3,000 flat)** → **Choose Room** (only shown for rooms) → **Live Availability Calendar** → **Contact Details**. Submitted bookings sync directly into SMEazy POS **Bookings**, triggering the Sidebar unread notification flag and highlighting the calendar date.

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
- **Streamlined 1FA Checkout (Optional 2FA Toggle):**
  - By default (`require_member_pin = false`), tapping a member's RFID card at POS checkout verifies the card, previews the member's balance and discounted total, and automatically settles the bill under the `member_points` tender (or blocks charging with exact shortfall details if points are insufficient).
  - Cashiers+ can toggle **Require Member 4-Digit PIN at Checkout (Optional 2FA)** on or off anytime under **Members → Discounts & Security**.
- **Automatic Cashier+ & Waitstaff Authorization (No Manual SQL or 2nd Login):**
  1. Set `POS_STAFF_API_KEY` as a secret in your 2nd Supabase project (`npx supabase secrets set POS_STAFF_API_KEY="<random-32-char-key>" --workdir supabase-members`).
  2. In SMEazy POS, open **Members → Cloud Setup**, enter your 2nd Supabase URL, Anon Key, and the same **POS Staff Auto-Auth Bridge Key**, toggle **Enable Members Program**, and click **Save Cloud Configuration**.
  3. Configuration saves to local SQLite `business_settings`, routes through the local Rust `POST /members-cloud/proxy` (zero CORS errors), and automatically shares across all paired terminals.

---

## Building & Publishing Releases (GitHub Actions / Tauri 2)

`.github/workflows/build.yml` builds the Rust sidecar (`smeazy-api-x86_64-pc-windows-msvc.exe`), compiles the React frontend, signs the Windows installer, and publishes a GitHub Release with `latest.json` for in-app **Settings → Software Update**.

### One-Time Signing Setup

1. Generate a signing keypair: `cargo tauri signer generate -w ~/.tauri/smeazy-pos.key`
2. Paste the **public key** into `src-tauri/tauri.conf.json` → `plugins.updater.pubkey`.
3. Add `TAURI_SIGNING_PRIVATE_KEY` (and optional `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`) in GitHub **Settings → Secrets and variables → Actions**.
4. Enable **Read and write permissions** under **Settings → Actions → General → Workflow permissions**.

### Trigger a Versioned Release

```bash
git tag -a v3.3.4 -m "Release v3.3.4"
git push origin main v3.3.4
```

See [`TAURI-BUILD-GUIDE.md`](./TAURI-BUILD-GUIDE.md) for local Windows & Android APK build instructions.

---

## Key API Routes Reference

All protected routes require `Authorization: Bearer <jwt_token>`.

| Group                         | Key Endpoints                                                                                                                                                                                                                                                                    |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Auth, Company & Settings**  | `POST /auth/register`, `POST /auth/login`, `POST /auth/pin-login`, `GET /auth/me`, `GET/PUT /auth/business`, `GET/PUT /settings`, `GET /payment-config`, `GET/PUT /members-config`, `POST /members-cloud/proxy`                                                                   |
| **Accommodation & Bookings**  | `GET/POST /accommodation/rooms`, `PUT/DELETE /accommodation/rooms/:item_id`, `PUT /accommodation/rooms/:item_id/{ready,readying,occupied}`, `GET/POST /bookings`, `GET /bookings/unread-count`, `GET /bookings/availability`, `POST /bookings/:id/{check-in,acknowledge,cancel}` |
| **POS & Floor**               | `GET/POST /tables`, `PUT/DELETE /tables/:id`, `POST /tables/{transfer,merge}`, `GET/POST /pos/orders`, `POST /pos/orders/:id/{items,kitchen,checkout,pay,settle,void,discount}`                                                                                                  |
| **Inventory & KDS**           | `GET/POST /inventory/categories`, `GET/POST /inventory/items`, `PUT /inventory/items/:id/recipe`, `POST /inventory/stocktakes`, `GET /kitchen/orders`, `PUT /kitchen/items/:id/dispatch`                                                                                         |
| **Analytics, Refunds & Sync** | `GET /analytics/{revenue,products,categories,staff,executive}`, `GET/POST /pos/refund-requests`, `POST /sync/{now,push,pull,bootstrap}`, `GET /audit-logs`                                                                                                                       |
