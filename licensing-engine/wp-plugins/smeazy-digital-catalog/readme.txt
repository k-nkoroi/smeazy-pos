=== SMEazy Digital Catalog ===
Contributors: structellect
Tags: digital-downloads, releases, software-catalog, cloudflare-pages-demo
Requires at least: 6.0
Tested up to: 7.2
Requires PHP: 8.1
Stable tag: 1.1.0
License: Proprietary

Digital product catalog, off-site Cloudflare Pages live demo redirector (with on-site ZIP fallback), 2 MB chunked multi-platform installer + Tauri `.sig` release manager, and protected download portal for SMEazy Digital Solutions.

== Description ==
* Custom Post Type `smeazy_product` with `smeazy_industry` taxonomy and commercial licensing metadata.
* Off-site Hosted Demo URL support (Cloudflare Pages / Netlify / Vercel) with instant HTTP `302` direct redirect at `/{product-slug}/demo/` (passing `?buy_url=` back to checkout), plus optional iframe mode and hardened on-site Static Demo ZIP fallback.
* 2 MB chunked resumable uploader for Windows, Android, macOS, Linux, and WordPress installers plus Tauri minisign `.sig` files with SHA-256 verification and `.htaccess`-protected storage.
* Latest-to-oldest semantic version sorting and license-gated download streaming.
