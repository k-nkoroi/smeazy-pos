=== SMEazy POS — Members Loyalty Portal ===
Contributors: smeazypos
Tags: loyalty, members, mpesa, cash, rfid, nfc, supabase, smeazy pos
Requires at least: 6.0
Tested up to: 7.2
Requires PHP: 7.4
Stable tag: 4.0.0
License: GPLv2 or later

Embeds the SMEazy Members' Loyalty & RFID Points Wallet (MIFARE Classic 1K & NTAG 21x cards, Manual / Offline M-Pesa & Cash payment proof submission with cashier verification, optional M-Pesa STK Push top-ups, live points balance, transaction history, optional 4-digit PIN management, Freeze Lost Card, and POS Staff-approved website membership applications) directly on any WordPress page inside an isolated Shadow DOM container via `[smeazy_members_portal]`.

== Installation ==

1. Set up your 2nd Free-Tier Supabase project following `supabase-members/README.md` (run `schema.sql`, set Edge Function secrets, and deploy `members-api`, `mpesa-webhook`, `stk-reconciler`).
2. Zip the `smeazy-members-portal` folder (including the pre-built `assets/` folder) into `smeazy-members-portal.zip`.
3. In WordPress Admin -> Plugins -> Add New -> Upload Plugin, upload `smeazy-members-portal.zip` and activate it.
4. Go to Settings -> SMEazy Members Portal, paste your 2nd Supabase Project API URL (`https://<ref>.supabase.co`) and Anon/Publishable Key, click **Test Members Cloud Connection**, and save.
5. Place `[smeazy_members_portal]` on your `/members` WordPress page.
