# SMEazy Members' Loyalty & NTAG 21x RFID Wallet — 2nd Free-Tier Supabase Backend

Standalone, $0/month full-parity backend running on a **second free-tier Supabase project** (completely isolated from Project 1's 35-table POS sync). No AWS account is required; `infra/members-program/` remains available only as an optional fallback.

## Architecture & Feature Parity

- **PostgreSQL ACID RPCs (`SELECT ... FOR UPDATE`):** `atomic_credit_mpesa_topup` and `atomic_redeem_ntag21x_points` lock wallet & NTAG 21x card rows atomically, enforce unique idempotency keys and `last_ctr < new_ctr` anti-replay protection, and block direct client balance edits via strict RLS.
- **Website Membership Applications → POS Staff Approval (Zero Email Verification):** Visitors apply on the WordPress Members Portal with their name, M-Pesa phone, email, password, and 4-digit POS PIN (`POST /v1/public/member-requests`, stored in `member_registration_requests` with AES-256-GCM encrypted password). Applications appear in SMEazy POS under **Members → Pending Website Membership Applications** (with a live Sidebar notification badge) for Cashiers+ to **Approve & Add** or **Decline** — approval creates a pre-confirmed Supabase Auth user (`email_confirm: true`), provisions their active `member_profiles` row & 4-digit PIN, and wipes the stored password immediately.
- **Automatic POS Staff Bridge & Zero-CORS Rust Proxy:** Logged-in SMEazy POS staff (**Cashiers & up** for Members Area; **Waitstaff+** for POS NFC checkout) authenticate automatically via `POS_STAFF_API_KEY` + their existing POS session through the local Rust `POST /members-cloud/proxy` endpoint — **zero CORS failures, zero manual SQL promotion, and zero second login required**.
- **3 Supabase Edge Functions (`members-api`, `mpesa-webhook`, `stk-reconciler`):** Serve `/v1/...` contracts with mandatory 4-digit Member PIN 2FA on 100% of card transactions.
- **Durable Postgres `mpesa_callback_queue` + `pg_cron` (every 3 mins):** Buffers Daraja callbacks and reconciles stale STK pushes (also keeping the free-tier project active past Supabase's 7-day inactivity window).
- **Built-In Smartphone NFC Read/Write:** Any NFC-enabled Android device running SMEazy POS natively reads and writes/locks NTAG 213 / 215 / 216 cards (`SmeazyNfcBridge.kt` + Web NFC).

---

## Quick Setup (10 Minutes, $0/month)

### 1. Create a 2nd Free-Tier Supabase Project

In the [Supabase Dashboard](https://supabase.com/dashboard), create a second project (e.g., `adira-members-club`) alongside your POS sync project. Copy its **Project Ref** from **Settings → General → Reference ID**.

### 2. Apply Schema & ACID RPCs

Copy [`schema.sql`](./schema.sql) into the 2nd project's **SQL Editor** and click **Run**.

### 3. Configure Encrypted Edge Function Secrets

Generate random hex secrets (e.g., `openssl rand -hex 32`) and set them via the Supabase CLI:

```powershell
npx supabase login
npx supabase link --project-ref <YOUR-MEMBERS-PROJECT-REF> --workdir supabase-members

npx supabase secrets set --workdir supabase-members `
  NTAG21X_HMAC_MASTER_KEY="<64-HEX-RANDOM-KEY>" `
  MPESA_WEBHOOK_SECRET_TOKEN="<32-CHAR-RANDOM-TOKEN>" `
  CRON_SECRET="<32-CHAR-RANDOM-SECRET>" `
  POS_STAFF_API_KEY="<32-CHAR-RANDOM-POS-BRIDGE-KEY>" `
  DARAJA_MODE="sandbox" `
  DARAJA_CONSUMER_KEY="<YOUR-DARAJA-CONSUMER-KEY>" `
  DARAJA_CONSUMER_SECRET="<YOUR-DARAJA-CONSUMER-SECRET>" `
  DARAJA_PASSKEY="<YOUR-DARAJA-PASSKEY>" `
  DARAJA_SHORTCODE="174379" `
  TAP_BASE_URL="https://yourdomain.co.ke/members"
```

> **Important:**
> - `POS_STAFF_API_KEY` is the shared secret you paste once into SMEazy POS → **Members → Cloud Setup**. Once saved, all logged-in Cashiers+ and Waitstaff across every paired terminal are automatically authorized — no manual `UPDATE auth.users` SQL query is needed.
> - `TAP_BASE_URL` is the URL written onto NTAG 21x cards (e.g. `https://adira.co.ke/members`) so tapping a member's card opens your WordPress Members Portal page.
> - `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically by Supabase Edge Functions.

### 4. Deploy the 3 Edge Functions

```powershell
cd supabase-members
npx supabase functions deploy members-api --no-verify-jwt
npx supabase functions deploy mpesa-webhook --no-verify-jwt
npx supabase functions deploy stk-reconciler --no-verify-jwt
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
   - Cashiers+ immediately unlock the **Members Directory**, **NFC Card Provisioner**, and **Discounts & 2FA** tabs, and Waitstaff immediately use **Pay with Member Points (NFC)** at checkout with zero second login!

### 7. Host the Member Portal PWA on WordPress (HostAfrica / Any WP Hosting)

Instead of needing Cloudflare Pages or Netlify, install the turnkey WordPress plugin in [`../wordpress-plugins/smeazy-members-portal/`](../wordpress-plugins/smeazy-members-portal/):

1. Zip `wordpress-plugins/smeazy-members-portal/` into `smeazy-members-portal.zip`.
2. In WordPress Admin → **Plugins → Add New → Upload Plugin** → upload and activate.
3. Configure your 2nd Supabase URL, Anon Key, Club Name, and Brand Color in **Settings → SMEazy Members Portal**.
4. Place `[smeazy_members_portal]` on your `/members` WordPress page.

_(Alternatively, for standalone static cPanel hosting outside WordPress, build `apps/member-portal/` with `npm run build` and upload `apps/member-portal/dist/` to `public_html/members/`.)_
