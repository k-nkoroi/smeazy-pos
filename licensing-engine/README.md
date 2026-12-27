# SMEazy Digital Solutions — WordPress Portal, Off-Site Live Demo & Licensing Engine

Isolated top-level module powering **`https://smeazy.structellect.co.ke`** (Brand: **SMEazy Digital Solutions**, Parent Entity: **Structellect Industries**, Support: **`support@structellect.co.ke`**, Phones: `0758919311 / 0143063767`).

> This directory is intentionally isolated from the Rust Cargo workspace (`Cargo.toml`) and the POS React app (`frontend/package.json`).

---

## Architecture Overview

| Component               | Path                                                          | Purpose                                                                                                                                                                                                                                                                                                                                                                                                          |
| :---------------------- | :------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Plugin 1**            | `wp-plugins/smeazy-licensing-engine/`                         | v1.2.1 — Encrypted AES-256-GCM secrets vault, Ed25519 `SMZCERT1` multi-cycle & non-expiring **Lifetime** certificate signer, clickwrap v2.0 checkout with server-side offer verification, **Paystack (Sandbox & Live)** / PesaPal API 3.0 / Safaricom Daraja / Manual payments, **My Purchases** portal, Admin Beta Provisioning (with backdated activation dates & cycle picker), `/wp-json/smeazy-licensing/v1/*` REST API + **License-Gated Software Updater** (`/updates/{check,manifest,download}`), and Cloudflare D1/R2 backup sync. |
| **Plugin 2**            | `wp-plugins/smeazy-digital-catalog/`                          | v1.2.0 — `smeazy_product` CPT & `smeazy_industry` taxonomy, **4-Cycle Pricing Matrix** (`monthly`, `semiannual`, `annual`, `lifetime`) + UTC auto-expiring **Discount Offers** (`%`, fixed KES, sale price) + mandatory `>= 1 enabled cycle` visibility gate, **Off-Site Cloudflare Pages Demo Direct Redirect** (`302` at `/{product-slug}/demo/?buy_url=...` with optional iframe/static ZIP fallback), 2 MB chunked multi-platform installer + Tauri `.sig` uploader with SHA-256 checksums, latest-to-oldest version sorter, and license-gated protected download streaming. |
| **Child Theme**         | `wp-themes/saaslauncher-structellect-child/`                  | Zero-custom-CSS child theme of **SaasLauncher (`2.0.21`)** inheriting 100% of parent styling (including explicit parent `style.css` enqueue fix), native FSE `wp:navigation`, dynamic `All Rights reserved © Structellect Industries <year>` footer overrides, and native `styles/structellect-light.json` palette variation.                                                                                    |
| **WXR 1.2 Import**      | `wp-import/structellect-saaslauncher-import.xml`              | Ready-to-import WordPress XML containing the agency Home page, Solutions, SMEazy POS product entry, Downloads, Checkout, My Purchases, Account, Terms of Use v2.0, Privacy Policy, and native FSE `Primary Navigation`.                                                                                                                                                                                          |
| **Exact POS Live Demo** | `../frontend/dist-demo/` → `dist/smeazy-pos-live-demo.zip`    | Real SMEazy POS v4.1.0 React app built with `VITE_DEMO_MODE=true` (Risiti BYOK simulation, configurable receipt logo size, Remote Executive Portal preview, multi-cycle/lifetime license preview, route-level code splitting, minified `seed-data.json`, isolated per-visitor `localStorage` JSON store, zero network calls). Deploy directly to **Cloudflare Pages** (recommended) or upload as a static ZIP fallback. |
| **Off-Server Backup**   | `backup-worker/`                                              | Cloudflare Workers + D1 (+ optional R2) HMAC-SHA256 verified disaster-recovery mirror with 5-minute replay protection and 36-hour stale snapshot alerts.                                                                                                                                                                                                                                                         |
| **ZIP Packager**        | `scripts/build-zips.mjs`                                      | Zero-dependency Node script building Linux/HostAfrica-safe POSIX forward-slash `.zip` archives into `dist/`.                                                                                                                                                                                                                                                                                                     |
| **Contract Tests**      | `tests/test_licensing_contract.mjs` & `tests/mock_server.mjs` | End-to-end automated verification of clickwrap gating, autonomous & manual verification redirects, protected downloads, single-company `409` conflict, backdated beta activation, leap-year +12m math, Ed25519 signing/tamper rejection, Demo ZIP Zip-Slip/extension blocking, and Cloudflare HMAC/replay protection.                                                                                            |

---

## Quick Commands

```powershell
# 1. Build the exact zero-network SMEazy POS v4.1.0 Live Demo (into frontend/dist-demo/)
cd frontend
npm run build:demo
cd ..

# 2. Deploy the Live Demo to free-tier Cloudflare Pages (Recommended — instant CDN loading!)
#    Option A (CLI):
npx wrangler pages deploy frontend/dist-demo --project-name smeazy-pos-demo
#    Option B (No CLI): Cloudflare Dashboard -> Workers & Pages -> Create -> Pages -> Upload assets -> drag frontend/dist-demo/
#    Then paste the URL (e.g. https://smeazy-pos-demo.pages.dev) into:
#    WP Admin -> SMEazy Products -> SMEazy POS -> Live Demo -> Off-Site Hosted Demo URL (Mode: Direct Redirect)

# 3. Package WordPress plugins, SaasLauncher child theme, live demo ZIP, and WXR XML (into licensing-engine/dist/)
node licensing-engine/scripts/build-zips.mjs

# 4. Run the full automated contract test suite
node licensing-engine/tests/test_licensing_contract.mjs

# 5. Start local mock WordPress Licensing API on http://127.0.0.1:8787 for testing SMEazy POS onboarding locally
node licensing-engine/tests/mock_server.mjs
```

---

## Documentation

- [REST, Updater & Webhook OpenAPI Specification](docs/openapi.yaml)
- [HostAfrica cPanel + WordPress + SaasLauncher + Cloudflare Pages/D1 Deployment Guide](docs/DEPLOYMENT_HOSTAFRICA_WP.md)
- [Security Hardening & Disaster-Recovery Checklist](docs/SECURITY_CHECKLIST.md)
