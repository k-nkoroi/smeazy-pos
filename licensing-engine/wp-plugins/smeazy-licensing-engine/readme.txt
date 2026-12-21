=== SMEazy Licensing Engine ===
Contributors: structellect
Tags: licensing, ed25519, software-licensing, updater, mpesa, pesapal, cloudflare-d1, smeazy
Requires at least: 6.0
Tested up to: 7.2
Requires PHP: 8.1
Stable tag: 1.1.0
License: GPLv2 or later

Production WordPress licensing engine and license-gated software updater for SMEazy Digital Solutions (Structellect Industries) featuring an encrypted secrets vault, clickwrap v2.0 checkout, PesaPal/Daraja/Manual payments, My Purchases dashboard, admin beta backdated provisioning, Ed25519 SMZCERT1 signing, HMAC-tokenized update manifests/downloads, and Cloudflare D1/R2 backup sync.

== Installation ==

1. Add `define('SMEAZY_MASTER_KEY', '<64-hex-chars>');` to `wp-config.php` before activation.
2. Upload `smeazy-licensing-engine.zip` via WordPress Admin -> Plugins -> Add New -> Upload Plugin and activate.
3. Open **SMEazy Licensing -> Settings -> Cryptography** and click **Generate Ed25519 Keypair**.
4. Copy the displayed 32-byte Base64 Public Key into SMEazy POS (`crates/smeazy-common/src/licensing.rs`).
5. Configure payment gateways, Cloudflare backup sync, and page shortcodes (`[smeazy_account_auth]`, `[smeazy_checkout]`, `[smeazy_my_purchases]`).
