# HostAfrica WordPress + SaasLauncher + Cloudflare Pages & D1 Deployment Guide

Complete step-by-step runbook to deploy **`https://smeazy.structellect.co.ke`** on HostAfrica shared/cPanel hosting with zero Node daemons, fast off-site **Cloudflare Pages** live demo hosting, and Cloudflare Workers + D1 off-server disaster recovery.

---

## 1. Build Upload-Ready Packages Locally

Build the exact zero-network SMEazy POS v4.1.0 Live Demo and run the POSIX forward-slash packager from the repository root:

```powershell
cd frontend
npm run build:demo
cd ..
node licensing-engine/scripts/build-zips.mjs
```

This creates five Linux-safe artifacts inside `licensing-engine/dist/`:
1. `smeazy-licensing-engine.zip` — WordPress Plugin 1 (v1.2.1, Multi-Cycle & Lifetime Licensing, Paystack Sandbox/Live + PesaPal + Daraja M-Pesa + Manual, License-Gated Updater)
2. `smeazy-digital-catalog.zip` — WordPress Plugin 2 (v1.2.0, Multi-Cycle Pricing Matrix & Auto-Expiring Discount Offers, Off-Site Demo Redirect, Protected Releases)
3. `saaslauncher-structellect-child.zip` — Zero-Custom-CSS SaasLauncher Child Theme
4. `structellect-saaslauncher-import.xml` — Ready-to-import WXR 1.2 WordPress Pages, Product & Navigation
5. `smeazy-pos-live-demo.zip` — Optional on-site static Demo ZIP fallback (for Cloudflare Pages, deploy `frontend/dist-demo/` directly)

---

## 2. HostAfrica cPanel Pre-Flight & `wp-config.php` Hardening

1. In HostAfrica cPanel, verify **PHP 8.1 or 8.2+** with extensions enabled: `sodium`, `openssl`, `curl`, `zip`, `mbstring`, `mysqli`/`pdo_mysql`.
2. Enforce **HTTPS** (AutoSSL / Let's Encrypt) on `smeazy.structellect.co.ke`.
3. Generate a 64-character hex vault master key locally:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
4. Open `wp-config.php` in cPanel File Manager and add **above** `/* That's all, stop editing! Happy publishing. */`:
   ```php
   define( 'SMEAZY_MASTER_KEY', 'PASTE_YOUR_64_HEX_CHAR_KEY_HERE' );
   define( 'DISABLE_WP_CRON', true ); // Driven cleanly by cPanel real cron below
   ```
   > **Keep a cold offline copy of `SMEAZY_MASTER_KEY`** in your password manager! It encrypts the Ed25519 private signing key, gateway secrets, and nightly snapshots.

---

## 3. Install SaasLauncher, Plugins, Child Theme & WXR 1.2 Site Content in WordPress

1. **Settings → Permalinks**: select **Post name** (`/%postname%/`) and click **Save Changes**.
2. **Appearance → Themes → Add New**: install the **SaasLauncher** (`2.0.21`) parent theme (do not activate it yet).
3. **Appearance → Themes → Add New → Upload Theme**: upload `saaslauncher-structellect-child.zip` and **Activate**.
   - Optionally select the native **Structellect Light** style variation in **Appearance → Editor → Styles**.
4. **Plugins → Add New → Upload Plugin**:
   - Upload and activate `smeazy-licensing-engine.zip`.
   - Upload and activate `smeazy-digital-catalog.zip`.
5. **Tools → Import → WordPress**: install/run the WordPress Importer and upload `structellect-saaslauncher-import.xml`.
   - Set **Settings → Reading → Your homepage displays → A static page → Homepage: Home**.
   - Map **Account**, **Checkout**, **My Purchases**, and **Downloads** pages inside **SMEazy Licensing → Settings → General**.
6. Visit **Settings → Permalinks → Save Changes** once more so the `/{product-slug}/demo/` and `/{product-slug}/downloads/` rewrite rules flush cleanly.

---

## 4. Generate Ed25519 Keypair & Compile Public Key Into SMEazy POS

1. Go to **SMEazy Licensing → Settings → Cryptography & Signing Keys**.
2. Confirm *Vault Master Key* shows **Active via `SMEAZY_MASTER_KEY` in wp-config.php**.
3. Click **Generate Ed25519 Keypair**.
4. Copy the **Ed25519 Public Key (Base64)** (never the private key!).
5. Paste that 32-byte Base64 public key into `DEFAULT_ED25519_PUBLIC_KEY_B64` inside `crates/smeazy-common/src/licensing.rs` before building your production SMEazy POS desktop/Android releases.

---

## 5. Host Live Demo on Cloudflare Pages (Recommended) & Upload v4.1.0 Installers

### Option A — Fast Off-Site Live Demo on Free-Tier Cloudflare Pages (Recommended)
Hosting the React demo bundle on Cloudflare's global CDN eliminates shared-hosting load delays and keeps HostAfrica PHP resources free for licensing and checkout:
1. Build the demo bundle locally: `cd frontend && npm run build:demo` (outputs `frontend/dist-demo/`).
2. Deploy to Cloudflare Pages:
   - **CLI:** `npx wrangler pages deploy frontend/dist-demo --project-name smeazy-pos-demo`
   - **Dashboard (No CLI):** Cloudflare Dashboard → **Workers & Pages → Create → Pages → Direct Upload** → drop the `frontend/dist-demo/` folder.
   - *(Optional custom subdomain: attach `demo.structellect.co.ke` in Cloudflare Pages → Custom domains.)*
3. Open **SMEazy Products → SMEazy POS → Edit**:
   - Paste your Cloudflare Pages URL (e.g. `https://smeazy-pos-demo.pages.dev`) into **Off-Site Hosted Demo URL (Cloudflare Pages / Netlify / Vercel)**.
   - Leave **Demo Launch Mode** set to **Direct Redirect (Recommended — Fastest)**.
   - Click **Update**. Clicking **Try Live Demo** (`https://smeazy.structellect.co.ke/smeazy-pos/demo/`) now issues an instant HTTP `302` redirect to Cloudflare Pages with `?buy_url=...` preserved so the **Purchase License** button returns visitors straight to your checkout page.

### Option B — On-Site Static Demo ZIP Fallback
If you prefer self-hosting inside WordPress, expand **Option 2: On-Site Static Demo ZIP** in **SMEazy Products → SMEazy POS → Edit** and upload `licensing-engine/dist/smeazy-pos-live-demo.zip`.

### Multi-Platform Version Release Manager & License-Gated Desktop Auto-Updater
1. In **SMEazy Products → SMEazy POS → Licensing Cycles & Pricing**:
   - Enable at least one licensing cycle (`Monthly`, `6-Month`, `Annual`, and/or `Lifetime`), set regular prices, and optionally enable time-limited discount offers (UTC auto-expiring).
2. In **SMEazy Products → SMEazy POS → Multi-Platform Version Release Manager**:
   - Create release `v4.1.0` (Channel: `Stable`, checked `Mark as Latest`).
   - Upload your Windows NSIS installer (`SMEazy POS_4.1.0_x64-setup.exe`), its matching Tauri minisign signature file (`.sig`), and Android `.apk` via the **2 MB Chunked Uploader** — SHA-256 checksums are computed automatically and binaries are stored inside `.htaccess`-denied `wp-content/uploads/smeazy-releases/`.
   - Licensed desktop POS installations check `POST /wp-json/smeazy-licensing/v1/updates/check` automatically in **Settings → Software Update**.

---

## 6. Configure Payment Gateways & cPanel Real Cron

1. **SMEazy Licensing → Settings → Payment Gateways**:
   - Configure **Paystack (Sandbox Test & Live)** — enable Paystack, choose `Test (Sandbox)` or `Live`, enter separate Test (`pk_test_` / `sk_test_`) and Live (`pk_live_` / `sk_live_`) keys (encrypted via AES-256-GCM or managed via `SMEAZY_PAYSTACK_*` constants in `wp-config.php`), and set the Paystack Dashboard Webhook URL to `https://smeazy.structellect.co.ke/wp-json/smeazy-licensing/v1/webhooks/paystack`.
   - Configure **PesaPal API 3.0** (Consumer Key/Secret + IPN ID pointing to `https://smeazy.structellect.co.ke/wp-json/smeazy-licensing/v1/webhooks/pesapal`), **Safaricom Daraja M-Pesa** (copy the auto-secured Callback URL), and/or **Manual M-Pesa Paybill / Bank Transfer**.
2. In HostAfrica **cPanel → Cron Jobs**, add one reliable 5-minute system cron so WP-Cron runs reliably for Cloudflare outbox flushing, nightly snapshots, and 30/7/1-day renewal reminders:
   ```bash
   */5 * * * * curl -fsS https://smeazy.structellect.co.ke/wp-cron.php?doing_wp_cron >/dev/null 2>&1
   ```

---

## 7. Deploy Off-Server Cloudflare Backup Mirror (Workers + D1 + Optional R2)

```bash
cd licensing-engine/backup-worker
npm install
npx wrangler login

# Create D1 database and paste returned database_id into wrangler.toml
npx wrangler d1 create smeazy-license-backup

# Apply mirror schema
npx wrangler d1 execute smeazy-license-backup --remote --file=./schema.d1.sql

# Set secrets (save BACKUP_HMAC_SECRET — you will paste it into WP Admin -> Off-Server Backup)
npx wrangler secret put BACKUP_HMAC_SECRET
npx wrangler secret put ADMIN_READ_TOKEN

# Deploy Worker
npx wrangler deploy
```

Back in WordPress (**SMEazy Licensing → Settings → Off-Server Backup**):
- Enable Off-Server Sync, paste your Worker URL (`https://smeazy-license-backup.<subdomain>.workers.dev`) and `BACKUP_HMAC_SECRET`, click **Save**, then click **Push Full Snapshot Now** to verify `ok: true`.

---

## 8. Test Beta User Migration (Backdated Activation)

1. Open **SMEazy Licensing → Customers & Provisioning**.
2. Create a test customer account, then provision **SMEazy POS** with:
   - Provision Reason: **Beta Migration (Prior User)**
   - Checked: **Set custom activation date** → pick a past date (e.g., 6 months ago or 13 months ago) and verify the live preview banner displays the exact renewal date & status.
3. Log in as that customer on `/my-purchases/` to confirm the **Beta Provisioned** badge, License Number Reveal/Copy, and working **Download Installers** link.
4. Enter that License Number in SMEazy POS (**Settings → License → Activate Existing / Beta Install**) and confirm POS preserves the exact backdated Activation Date and Renewal Date verbatim.

---

## 9. Disaster Recovery (Recovering `smeazy.structellect.co.ke` in <15 Minutes)

If HostAfrica hosting ever suffers an outage:
1. Pull the latest mirrored D1 records from Cloudflare:
   ```bash
   curl -H "Authorization: Bearer YOUR_ADMIN_READ_TOKEN" \
     https://smeazy-license-backup.<subdomain>.workers.dev/admin/export > dr-export.json
   ```
2. Provision a fresh WordPress host, restore `SMEAZY_MASTER_KEY` into `wp-config.php`, install `smeazy-licensing-engine.zip`, import `dr-export.json` into the `wp_smeazy_*` tables, and restore the Ed25519 private key from your encrypted vault backup.
3. Point DNS for `smeazy.structellect.co.ke` to the new host. Existing offline POS installations continue operating seamlessly during the cutover!
