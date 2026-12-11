=== SMEazy POS — Members Loyalty Portal PWA ===
Contributors: smeazypos
Tags: loyalty, members, pwa, mpesa, rfid, nfc, supabase, smeazy pos
Requires at least: 5.8
Tested up to: 6.7
Requires PHP: 7.4
Stable tag: 3.3.0
License: GPLv2 or later

Full Progressive Web App (PWA) for the SMEazy Members' Loyalty & NTAG 21x RFID Points Wallet, installable on iOS & Android and embeddable on any WordPress page via `[smeazy_members_portal]`.

== Installation (HostAfrica / Any WordPress Site) ==

1. Zip the `smeazy-members-portal` folder (including the pre-built `assets/` folder) into `smeazy-members-portal.zip`.
2. In WordPress Admin, go to **Plugins -> Add New -> Upload Plugin**, upload `smeazy-members-portal.zip`, and click **Activate**.
3. Go to **Settings -> SMEazy Members Portal**:
   - Keep provider set to **2nd Free-Tier Supabase Project (Recommended)**.
   - Enter your **2nd Supabase Project URL** and **Publishable / Anon Key**.
   - Customize your **Club / Portal Name** (e.g. `Adira Members Club`) and **Brand Accent Color**, then click **Save Members Portal Settings**.
4. Create a WordPress Page (e.g. `/members`) and insert the shortcode:
   `[smeazy_members_portal]`
5. Update `TAP_BASE_URL` in your 2nd Supabase project secrets to `https://yourdomain.co.ke/members` (or `https://yourdomain.co.ke/?smeazy_members_app=1`) so tapping any member's NTAG 21x card opens your hosted portal.

== Features ==

* Member self-registration & sign-in (Supabase Auth on Datastream 2).
* Live authoritative points balance & immutable transaction ledger.
* M-Pesa Daraja STK Push wallet top-ups.
* Mandatory 4-digit Member PIN management for POS card 2FA.
* One-tap **Freeze Lost Card** protection.
* Theme-isolated rendering + dynamic `manifest.webmanifest` & Service Worker so members can install the PWA to their phone home screen straight from HostAfrica WordPress.
