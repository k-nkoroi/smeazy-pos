# SMEazy Members' Loyalty & RFID Points Wallet — 2nd Free-Tier Supabase Backend

Standalone, $0/month full-parity backend running on a **second free-tier Supabase project** (completely isolated from Project 1's 36-table POS sync). No AWS account or Safaricom Daraja STK Push credentials are required — supports both **manual/offline Cash & M-Pesa verification** and optional automated Daraja STK Push. `infra/members-program/` remains available only as an optional fallback.

## Architecture & Feature Parity

- **PostgreSQL ACID RPCs (`SELECT ... FOR UPDATE`):** `atomic_credit_manual_topup`, `atomic_approve_manual_topup_request`, `atomic_credit_mpesa_topup`, and `atomic_redeem_ntag21x_points` lock wallet & RFID card rows atomically, enforce unique idempotency keys, prevent duplicate M-Pesa confirmation codes (`409 DUPLICATE_RECEIPT`), validate **MIFARE Classic 1K (M1)** Sector 1 Block 4 HMAC tokens (`block4_token_hash`) and **NTAG 213/215/216** `last_ctr < new_ctr` anti-replay counters, and block direct client balance edits via strict RLS.
- **Manual / Offline Cash & M-Pesa Payments + Verification (Zero Daraja Required):**
  - **Direct Counter Top-Up (`POST /v1/members/manual-topup`):** Cashiers+ accept Cash or verify an offline M-Pesa SMS confirmation code in SMEazy POS → **Members → Top-Ups & Verification**, immediately crediting the exact points (`amount_kes × kes_to_points_rate`) into the member's authoritative wallet for the standard RFID card redemption flow. If the POS terminal is offline, entries queue in `localStorage` with deterministic idempotency keys and auto-sync when connectivity returns without double-crediting.
  - **Member Portal Payment Proof Queue (`POST /v1/wallet/manual-topup-request`, `GET /v1/members/topup-requests`, `POST /v1/members/topup-requests/:id/{approve,reject}`):** Members view venue-configured payment instructions (`manual_payment_instructions`, editable under **Members → Discounts & Security**) in the Member Portal, submit their M-Pesa confirmation code or Cash receipt notice, and track approval status (`PENDING` / `APPROVED` / `REJECTED`). Pending requests trigger the Sidebar `Members` badge in SMEazy POS for one-click cashier verification.
- **Website Membership Applications → POS Staff Approval (Zero Email Verification):** Visitors apply on the WordPress Members Portal with their name, M-Pesa phone, email, password, and 4-digit POS PIN (`POST /v1/public/member-requests`, stored in `member_registration_requests` with AES-256-GCM encrypted password). Applications appear in SMEazy POS under **Members → Pending Website Membership Applications** (with a live Sidebar notification badge) for Cashiers+ to **Approve & Add** or **Decline** — approval creates a pre-confirmed Supabase Auth user (`email_confirm: true`), provisions their active `member_profiles` row & 4-digit PIN, and wipes the stored password immediately.
- **Automatic POS Staff Bridge & Zero-CORS Rust Proxy:** Logged-in SMEazy POS staff (**Cashiers & up** for Members Area; **Waitstaff+** for POS RFID checkout) authenticate automatically via `POS_STAFF_API_KEY` + their existing POS session through the local Rust `POST /members-cloud/proxy` endpoint — **zero CORS failures, zero manual SQL promotion, and zero second login required**.
- **3 Supabase Edge Functions (`members-api`, `mpesa-webhook`, `stk-reconciler`):**
  - Serve `/v1/...` contracts with **1FA card-only checkout by default** (`require_member_pin = false` in `program_config`).
  - Optional **4-digit Member PIN 2FA** can be toggled on/off anytime in SMEazy POS → **Members → Discounts & Security** (explicit DB setting strictly overrides any env var fallback).
  - Pre-charge balance & shortfall preview on `POST /v1/pos/quote` ensures insufficient balances never charge and let cashiers switch to Cash/M-Pesa immediately.
- **Durable Postgres `mpesa_callback_queue` + `pg_cron` (every 3 mins):** Buffers Daraja callbacks and reconciles stale STK pushes (also keeping the free-tier project active past Supabase's 7-day inactivity window).
- **Desktop USB-Serial PN532 + Built-In Android NFC:**
  - **Windows Desktop:** Auto-detects CH340 USB-Serial PN532 (`VID: 1A86`, `PID: 7523`, `115200` baud; manual COM override supported) to provision and read **MIFARE Classic 1K (M1)** Sector 1, Block 4 tokens with resilient `Key A/B` fallback and read-back verification (`src-tauri/src/pn532_serial.rs`).
  - **Android Terminals:** Native `MifareClassic` (Sector 1, Block 4) and `NfcA` (**NTAG 213/215/216**) read/write directly inside SMEazy POS (`SmeazyNfcBridge.kt` + Web NFC).

---

## Quick Setup (10 Minutes, $0/month)

### 1. Create a 2nd Free-Tier Supabase Project

In the [Supabase Dashboard](https://supabase.com/dashboard), create a second project (e.g., `adira-members-club`) alongside your POS sync project. Copy its **Project Ref** from **Settings → General → Reference ID**.

### 2. Apply (or Upgrade) Schema & ACID RPCs

Copy [`schema.sql`](./schema.sql) into the 2nd project's **SQL Editor** and click **Run**.

> **Upgrading from an older release?** `schema.sql` is fully idempotent — re-running it safely adds `member_manual_topup_requests`, `member_ledger_txns.{payment_method,verified_by}`, `manual_payment_instructions`, `atomic_credit_manual_topup`, `atomic_approve_manual_topup_request`, `MIFARE_CLASSIC_1K` support, `block4_token_hash`, `require_member_pin = 'false'`, `member_registration_requests`, and the latest `atomic_redeem_ntag21x_points` RPC without touching existing member profiles or balances.

### 3. Configure Encrypted Edge Function Secrets

Generate random hex secrets (e.g., `openssl rand -hex 32`) and set them via the Supabase CLI:

```powershell
npx.cmd supabase login
npx.cmd supabase link --project-ref <YOUR-MEMBERS-PROJECT-REF> --workdir supabase-members

npx.cmd supabase secrets set --workdir supabase-members `
  NTAG21X_HMAC_MASTER_KEY="<64-HEX-RANDOM-KEY>" `
  MPESA_WEBHOOK_SECRET_TOKEN="<32-CHAR-RANDOM-TOKEN>" `
  CRON_SECRET="<32-CHAR-RANDOM-SECRET>" `
  POS_STAFF_API_KEY="<32-CHAR-RANDOM-POS-BRIDGE-KEY>" `
  REQUIRE_MEMBER_PIN="false" `
  DARAJA_MODE="sandbox" `
  DARAJA_CONSUMER_KEY="<YOUR-DARAJA-CONSUMER-KEY>" `
  DARAJA_CONSUMER_SECRET="<YOUR-DARAJA-CONSUMER-SECRET>" `
  DARAJA_PASSKEY="<YOUR-DARAJA-PASSKEY>" `
  DARAJA_SHORTCODE="174379" `
  TAP_BASE_URL="https://yourdomain.co.ke/members"
```

> **Important:**
> - **Daraja STK Push secrets are optional:** If your venue uses **Manual M-Pesa / Cash Verification**, you can omit `DARAJA_*` and `MPESA_WEBHOOK_SECRET_TOKEN` (and skip Step 5) — only `NTAG21X_HMAC_MASTER_KEY`, `POS_STAFF_API_KEY`, and `TAP_BASE_URL` are required.
> - `POS_STAFF_API_KEY` is the shared secret you paste once into SMEazy POS → **Members → Cloud Setup**. Once saved, all logged-in Cashiers+ and Waitstaff across every paired terminal are automatically authorized — no manual `UPDATE auth.users` SQL query is needed.
> - `REQUIRE_MEMBER_PIN` defaults to `"false"` (1FA tap-to-pay). Toggling **Require Member 4-Digit PIN at Checkout** inside SMEazy POS → **Members → Discounts & Security** persists to `program_config` and strictly takes precedence over this env var.
> - `TAP_BASE_URL` is the URL written onto NTAG 21x cards (e.g. `https://adira.co.ke/members`) so tapping a member's NTAG card opens your WordPress Members Portal page.
> - `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically by Supabase Edge Functions.

### 4. Deploy the 3 Edge Functions

```powershell
npx.cmd supabase functions deploy members-api --no-verify-jwt --workdir supabase-members
npx.cmd supabase functions deploy mpesa-webhook --no-verify-jwt --workdir supabase-members
npx.cmd supabase functions deploy stk-reconciler --no-verify-jwt --workdir supabase-members
```

### 5. Enable the 3-Minute Stale STK Reconciler (`pg_cron`)

Uncomment and run Section 11 at the bottom of [`schema.sql`](./schema.sql) in the 2nd project's SQL Editor with your project ref and `CRON_SECRET`.

### 6. Connect SMEazy POS (Once — Auto-Shared Across All Terminals)

1. Sign in to SMEazy POS as a **Cashier, Admin, or Owner**.
2. Open **Members → Cloud Setup**.
3. Toggle **Enable Members Program**, choose **2nd Free-Tier Supabase**, paste:
   - **2nd Supabase Project URL** (`https://<YOUR-MEMBERS-PROJECT-REF>.supabase.co`)
   - **2nd Supabase Publishable / Anon Key**
   - **POS Staff Auto-Auth Bridge Key** (exact same value as `POS_STAFF_API_KEY` above)
4. Click **Save Cloud Configuration**.
   - SMEazy persists this to `business_settings` so every paired POS terminal & NFC Android device inherits it automatically on login.
   - Cashiers+ immediately unlock the **Members Directory** (with pending website applications), **RFID Card Provisioner** (USB PN532 & Android NFC), and **Discounts & Security** tabs, and Waitstaff immediately use **Pay with Member Points (NFC)** at checkout with zero second login.

### 7. Host the Member Portal on WordPress (HostAfrica / Any WP Hosting)

Instead of needing Cloudflare Pages or Netlify, install the turnkey WordPress 7.2 plugin in [`../wordpress-plugins/smeazy-members-portal/`](../wordpress-plugins/smeazy-members-portal/):

1. Zip `wordpress-plugins/smeazy-members-portal/` into `smeazy-members-portal.zip`.
2. In WordPress Admin → **Plugins → Add New → Upload Plugin** → upload and activate.
3. Configure your 2nd Supabase URL, Anon Key, Club Name, and Brand Color in **Settings → SMEazy Members Portal** and click **Test Members Cloud Connection**.
4. Place `[smeazy_members_portal]` on your `/members` WordPress page.

_(Alternatively, for standalone static cPanel hosting outside WordPress, build `apps/member-portal/` with `npm run build` and upload `apps/member-portal/dist/` to `public_html/members/`.)_
