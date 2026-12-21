=== SMEazy POS — Room & Dynamic Event Venue Bookings ===
Contributors: smeazypos
Tags: bookings, hotel, accommodation, event venues, conference hall, supabase, smeazy pos
Requires at least: 6.0
Tested up to: 7.2
Requires PHP: 7.4
Stable tag: 4.0.0
License: GPLv2 or later

Responsive multi-step booking calendar for Accommodation Rooms and Dynamic Managed Event Venues (`event_venues` with per-venue pricing units, capacities, and amenities) connected directly to SMEazy POS via Supabase Project 1.

== Installation ==

1. Run `supabase/reset_and_recreate.sql` (or `supabase/full_schema.sql`) in your Supabase Project 1 SQL Editor.
2. In SMEazy POS, open Settings -> Cloud Sync and click Push / Sync Now so your business, rooms, and bookings are synced to Supabase Project 1.
3. Zip the `smeazy-bookings` folder into `smeazy-bookings.zip`.
4. In WordPress Admin -> Plugins -> Add New -> Upload Plugin, upload `smeazy-bookings.zip` and activate it.
5. Go to Settings -> SMEazy Bookings, paste your Supabase Project 1 API URL (`https://<ref>.supabase.co`) and Anon/Publishable Key, click **Test Connection & Check Rooms**, and save.
6. Insert the shortcode `[smeazy_bookings]` on your Bookings page.
