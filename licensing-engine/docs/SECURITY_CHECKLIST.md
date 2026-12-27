# Security Hardening & Verification Checklist

## 1. Cryptographic Vault & Ed25519 Key Hygiene
- [ ] `SMEAZY_MASTER_KEY` (64 hex chars / 256-bit random) is defined in `wp-config.php` above the WordPress bootstrap line — never stored in Git or database options.
- [ ] All secret options (`smeazy_lic_secrets_vault`) are stored with `autoload = false` and encrypted with AES-256-GCM (`12-byte` CSPRNG IV + `16-byte` auth tag).
- [ ] Plaintext `SMZ-...` License Numbers are **never** stored in MySQL or Cloudflare D1 — only `HMAC-SHA256` hashes (for O(1) activation lookup) and AES-256-GCM ciphertexts (for owner-only reveal inside My Purchases).
- [ ] Only the **32-byte Ed25519 Public Key** is compiled into SMEazy POS (`DEFAULT_ED25519_PUBLIC_KEY_B64`); the private key never leaves the HostAfrica encrypted vault.
- [ ] **Key Rotation Procedure:** Generate a new keypair in **Settings → Cryptography**, ship the new public key in the next POS release, and keep a 90-day transition window if rotating active production keys.

## 2. Live Demo Hosting (Off-Site Cloudflare Pages & On-Site ZIP Fallback)
- [ ] **Recommended (Off-Site):** Deploy `frontend/dist-demo/` to **Cloudflare Pages** (zero server PHP execution, zero database) and set **Demo Launch Mode = Direct Redirect (`302`)** so `/{product-slug}/demo/` passes `?buy_url=` cleanly to the CDN host.
- [ ] **Fallback (On-Site ZIP):** Only `manage_options` administrators with a valid WP REST nonce (`X-WP-Nonce`) can upload or remove static demo ZIPs.
- [ ] Every ZIP entry is inspected **before** extraction:
  - Zip-Slip (`../`, leading `/`, `\`, Windows drive letters `C:`, null bytes) is rejected (`422`).
  - UNIX symbolic links (`mode & 0170000 === 0120000`) are rejected (`422`).
  - Extracted size capped at **100 MB** and **1,500 files**.
  - Strict static extension allowlist (`.html`, `.htm`, `.css`, `.js`, `.mjs`, `.json`, `.svg`, images, fonts, `.ico`, `.map`, `.txt`); executable and server files (`.php`, `.phtml`, `.phar`, `.htaccess`, `.env`, `.sh`, `.py`, `.exe`, `.bat`, double extensions like `evil.php.txt`) are strictly rejected.
- [ ] Extracted demo folder `wp-content/uploads/smeazy-demos/{slug}/` contains a generated `.htaccess` denying PHP execution (`Require all denied`) and directory listing (`Options -Indexes`).
- [ ] Demo shell renders inside a restricted `<iframe sandbox="allow-scripts allow-same-origin allow-forms allow-downloads">` with zero shared backend database.

## 3. Protected Installer Storage, Downloads & License-Gated Updater
- [ ] Installers upload in **2 MB chunks** (avoiding PHP memory/POST spikes on shared hosting) with strict installer extension allowlist (`.exe`, `.msi`, `.apk`, `.dmg`, `.pkg`, `.appimage`, `.deb`, `.rpm`, `.zip`, `.gz`, `.tgz`, `.sig`).
- [ ] Binaries are saved with random hex prefixes inside `wp-content/uploads/smeazy-releases/` guarded by `.htaccess` (`Require all denied`) + `index.php`.
- [ ] `/wp-json/smeazy-catalog/v1/download/{file_id}` enforces `smeazy_user_owns_product_license()` (returning `403` to logged-out or non-owner accounts unless explicitly toggled public) and streams with `Content-Disposition: attachment` + `X-Content-Type-Options: nosniff`.
- [ ] `/wp-json/smeazy-licensing/v1/updates/{check,manifest,download}` verifies the client's Ed25519 `SMZCERT1` certificate, rejects `DISCONNECTED`/`SUSPENDED` licenses (`402`), issues 15-minute HMAC-signed manifest & binary tokens, and pairs installers with Tauri minisign `.sig` verification before loopback WAL-checkpointed sidecar shutdown (`POST /internal/shutdown`).

## 4. API Abuse, Clickwrap Integrity & Privacy Minimization
- [ ] `POST /wp-json/smeazy-licensing/v1/licenses/activate` and `/status` enforce database-backed per-IP rate limiting.
- [ ] `POST /checkout/accept` verifies `accepted === true`, `agreement_version`, and constant-time `hash_equals(content_sha256)` server-side before creating an order.
- [ ] Payment webhooks require server-side verification (Paystack `X-Paystack-Signature` HMAC-SHA512 + `GET /transaction/verify/{ref}` with Sandbox/Live key separation; PesaPal `GetTransactionStatus` `status_code === 1`; constant-time secret query token for Daraja M-Pesa) before minting/extending licenses.
- [ ] `POST /checkout/accept` always recomputes selected cycle pricing and UTC-bounded discount offers strictly server-side, rejecting client-tampered prices and products with 0 enabled cycles.
- [ ] POS **Zero-Secrets Cloud Sync** (`crates/smeazy-api/src/sync.rs` & `remoteExecStore.ts`): `company_fiscal_config`, `fiscal_webhook_events`, Argon2 password hashes, POS PINs, raw license keys, Risiti API keys/webhook secrets, and Daraja/M-Pesa passkeys are never pushed to Supabase snapshots or written to `remote_exec_data.json`.
- [ ] POS sends **zero PII** (only one-way SHA-256 `company_hash`) to `smeazy.structellect.co.ke`.
- [ ] POS enforces offline monotonic clock-rollback detection (`max(last_seen_utc, latest_order, latest_audit)` with 2-hour NTP jitter tolerance) and Axum `HTTP 402 Payment Required` lockout after the 48-hour grace period.

## 5. Off-Server Backup & DR Drill (Run Quarterly)
- [ ] Every Cloudflare Worker `/sync/event` and `/sync/snapshot` call is verified with `HMAC-SHA256(timestamp + "." + body)` and a **5-minute replay window**.
- [ ] `/admin/export` requires `Authorization: Bearer <ADMIN_READ_TOKEN>`.
- [ ] Quarterly DR drill: export D1 JSON via `/admin/export`, verify mirrored `smeazy_licenses` count matches HostAfrica MySQL, and confirm `activation_date_locked` beta dates are intact.
