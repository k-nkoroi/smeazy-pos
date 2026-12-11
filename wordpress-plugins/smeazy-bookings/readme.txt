=== SMEazy POS — Online Room & Conference Hall Bookings ===
Contributors: smeazypos
Tags: bookings, hotel, accommodation, conference hall, supabase, smeazy pos
Requires at least: 5.8
Tested up to: 6.7
Requires PHP: 7.4
Stable tag: 3.3.0
License: GPLv2 or later

Clean, modern, mobile-responsive multi-step booking calendar for Accommodation Rooms and Conference Hall (KES 3,000 flat rate) connected directly to SMEazy POS via Supabase Project 1.

== Installation (HostAfrica / Any WordPress Site) ==

1. Zip the `smeazy-bookings` folder into `smeazy-bookings.zip`.
2. In WordPress Admin, go to **Plugins -> Add New -> Upload Plugin** and upload `smeazy-bookings.zip`, then click **Activate**.
3. Ensure your SMEazy POS Supabase Project 1 has run `supabase/full_schema.sql` (v3.3.0+) or `supabase/reset_and_recreate.sql`, and run **Sync Now** from SMEazy POS so your rooms exist in Supabase.
4. In WordPress Admin, go to **Settings -> SMEazy Bookings**:
   - Paste your **Supabase Project 1 URL** and **Publishable / Anon Key**.
   - Click **Test Connection & Detect Business** (auto-fills your Business ID).
   - Customize your Brand Accent Color & Confirmation Message and click **Save Booking Settings**.
5. Create a new WordPress Page (e.g., `/bookings`) and insert the shortcode:
   `[smeazy_bookings]`

== How It Works with SMEazy POS ==

* Visitors choose **Accommodation Room** (then pick their specific room) or **Conference Hall (KES 3,000 flat/day)** step-by-step.
* The live calendar greys out past dates and already-booked dates from SMEazy POS.
* Submitted bookings are written atomically to `public.bookings` (`source='web'`, `is_read=0`).
* SMEazy POS sync pulls new web bookings into the **Bookings** tab, pops an amber **Unread Notification Badge** on the Sidebar, highlights the booked date on the **Bookings Calendar**, and lets reception **Confirm** or **Check In -> Open POS Order** in one tap.
