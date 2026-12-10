# SMEazy Members' Loyalty & NTAG 21x RFID Wallet — 2nd Free-Tier Supabase Backend

Zero-AWS-cost, full-parity backend running on a **second free-tier Supabase project** (completely isolated from Project 1's 34-table POS sync).

## Feature Parity with AWS Serverless
- **PostgreSQL ACID RPCs (`SELECT ... FOR UPDATE`)** replace DynamoDB `TransactWriteItems` (`atomic_credit_mpesa_topup` and `atomic_redeem_ntag21x_points`) with strict RLS preventing any direct client wallet edits.
- **Supabase Auth (GoTrue)** replaces Amazon Cognito (`app_metadata.role = 'waitstaff'` for POS staff; default authenticated user = Member).
- **Supabase Edge Functions (Deno/TS)** serve the exact same `/v1/...` HTTP contracts (`members-api`, `mpesa-webhook`, `stk-reconciler`) — Free Tier includes 500,000 invocations/month.
- **Durable Postgres `mpesa_callback_queue` + `pg_cron` (every 3 mins)** replace SQS + EventBridge Scheduler (and keep the free-tier project active past Supabase's 7-day inactivity pause window).
- **Same Built-In Smartphone NFC Read/Write** (`SmeazyNfcBridge.kt` + Web NFC) for NTAG 213 / 215 / 216 cards.

## Quick Setup (10 Minutes, \$0/month)

### 1. Create a 2nd Free-Tier Supabase Project
In the Supabase Dashboard, create a new project (e.g., `smeazy-members-club`) alongside your existing POS sync project (Supabase Free Tier allows **2 active free projects** per organization).

### 2. Apply Schema & ACID RPCs
Copy [schema.sql](./schema.sql) into the 2nd project's **SQL Editor** and run it once.

### 3. Configure Encrypted Edge Function Secrets
```bash
supabase login
supabase link --project-ref <YOUR-MEMBERS-PROJECT-REF> --workdir supabase-members

supabase secrets set \
  NTAG21X_HMAC_MASTER_KEY="<64-char-random-hex>" \
  MPESA_WEBHOOK_SECRET_TOKEN="<32-char-random-token>" \
  CRON_SECRET="<32-char-random-secret>" \
  DARAJA_MODE="sandbox" \
  DARAJA_CONSUMER_KEY="<daraja-consumer-key>" \
  DARAJA_CONSUMER_SECRET="<daraja-consumer-secret>" \
  DARAJA_PASSKEY="<daraja-passkey>" \
  DARAJA_SHORTCODE="174379" \
  TAP_BASE_URL="https://members.smeazypos.app"
```
*(Note: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically by Supabase Edge Functions.)*

### 4. Deploy the 3 Edge Functions
```bash
cd supabase-members
supabase functions deploy members-api --no-verify-jwt
supabase functions deploy mpesa-webhook --no-verify-jwt
supabase functions deploy stk-reconciler --no-verify-jwt
```

### 5. Enable the 3-Minute Stale STK Reconciler (`pg_cron`)
Uncomment and run Section 11 at the bottom of [schema.sql](./schema.sql) in the SQL Editor with your project ref and `CRON_SECRET`.

### 6. Promote Waitstaff Users (One SQL Query)
Members self-register in the Member Portal PWA. To grant Waitstaff / Front-Desk card provisioning privileges to a staff account:
```sql
UPDATE auth.users
SET raw_app_meta_data = COALESCE(raw_app_meta_data, '{}'::jsonb) || '{"role": "waitstaff"}'::jsonb
WHERE email = 'waiter@yourvenue.com';
```

### 7. Point SMEazy POS & Member Portal PWA to Project 2
In your `.env` (for POS and `apps/member-portal/`):
```env
VITE_ENABLE_MEMBERS_PROGRAM=true
VITE_MEMBERS_PROVIDER=supabase
VITE_MEMBERS_SUPABASE_URL=https://<YOUR-MEMBERS-PROJECT-REF>.supabase.co
VITE_MEMBERS_SUPABASE_ANON_KEY=<YOUR-MEMBERS-ANON-KEY>
VITE_MEMBERS_BRIDGE_MODE=PROGRAMMATIC
```
Host `apps/member-portal/dist` free on **Cloudflare Pages**, **Vercel**, or **Netlify**.
