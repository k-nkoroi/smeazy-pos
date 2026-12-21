<?php
/**
 * Plugin Name: SMEazy POS — Rooms & Event Venues Bookings
 * Plugin URI:  https://smeazy.structellect.co.ke
 * Description: Responsive multi-step booking calendar for Accommodation Rooms and dynamic Event / Conference Venues managed in SMEazy POS. Connects to Supabase Project 1 and triggers real-time POS notification flags. Use shortcode [smeazy_bookings].
 * Version:     4.0.0
 * Author:      SMEazy Digital Solutions (Structellect Industries)
 * License:     GPLv2 or later
 * Text Domain: smeazy-bookings
 */

if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

define( 'SMEAZY_BOOKINGS_VERSION', '4.0.0' );
define( 'SMEAZY_BOOKINGS_OPTION_KEY', 'smeazy_bookings_settings' );

/**
 * Normalize a Supabase Project URL cleanly.
 * Handles accidental trailing slashes, `/rest/v1`, or Dashboard project URLs.
 *
 * @param string $raw Raw URL input.
 * @return string
 */
function smeazy_bookings_normalize_supabase_url( $raw ) {
    $url = trim( (string) $raw );
    if ( '' === $url ) {
        return '';
    }
    if ( preg_match( '#^https?://supabase\.com/dashboard/project/([a-z0-9-]+)#i', $url, $m ) ) {
        return 'https://' . strtolower( $m[1] ) . '.supabase.co';
    }
    $url = preg_replace( '#/rest/v1/?.*$#i', '', $url );
    $url = preg_replace( '#/auth/v1/?.*$#i', '', $url );
    return rtrim( esc_url_raw( (string) $url ), '/' );
}

/**
 * Return plugin settings merged with safe defaults.
 *
 * @return array<string, string>
 */
function smeazy_bookings_get_settings() {
    $defaults = array(
        'supabase_url'      => '',
        'supabase_anon_key' => '',
        'business_id'       => '',
        'venue_name'        => get_bloginfo( 'name' ),
        'accent_color'      => '#18181B',
        'currency'          => 'KES',
        'hall_description'  => 'Select from our conference halls, boardrooms, gardens, and event venues with live date availability.',
        'success_note'      => 'Your reservation request has been sent to our reception desk. Our team will contact you shortly to confirm.',
    );
    $saved = get_option( SMEAZY_BOOKINGS_OPTION_KEY, array() );
    if ( ! is_array( $saved ) ) {
        $saved = array();
    }
    return wp_parse_args( $saved, $defaults );
}

/**
 * Sanitize settings on save.
 *
 * @param mixed $input Raw form input.
 * @return array<string, string>
 */
function smeazy_bookings_sanitize_settings( $input ) {
    $input = is_array( $input ) ? $input : array();
    $clean = array();

    $clean['supabase_url'] = isset( $input['supabase_url'] )
        ? smeazy_bookings_normalize_supabase_url( (string) $input['supabase_url'] )
        : '';

    $clean['supabase_anon_key'] = isset( $input['supabase_anon_key'] )
        ? sanitize_text_field( trim( (string) $input['supabase_anon_key'] ) )
        : '';

    $clean['business_id'] = isset( $input['business_id'] )
        ? sanitize_text_field( trim( (string) $input['business_id'] ) )
        : '';

    $clean['venue_name'] = isset( $input['venue_name'] )
        ? sanitize_text_field( trim( (string) $input['venue_name'] ) )
        : get_bloginfo( 'name' );

    $color                 = isset( $input['accent_color'] ) ? sanitize_hex_color( (string) $input['accent_color'] ) : '#18181B';
    $clean['accent_color'] = $color ? $color : '#18181B';

    $clean['currency'] = isset( $input['currency'] ) && '' !== trim( (string) $input['currency'] )
        ? strtoupper( sanitize_text_field( trim( (string) $input['currency'] ) ) )
        : 'KES';

    $clean['hall_description'] = isset( $input['hall_description'] )
        ? sanitize_textarea_field( trim( (string) $input['hall_description'] ) )
        : '';

    $clean['success_note'] = isset( $input['success_note'] )
        ? sanitize_textarea_field( trim( (string) $input['success_note'] ) )
        : '';

    return $clean;
}

/**
 * Register Settings -> SMEazy Bookings admin page.
 */
function smeazy_bookings_admin_menu() {
    add_options_page(
        'SMEazy Bookings Settings',
        'SMEazy Bookings',
        'manage_options',
        'smeazy-bookings',
        'smeazy_bookings_render_settings_page'
    );
}
add_action( 'admin_menu', 'smeazy_bookings_admin_menu' );

function smeazy_bookings_register_settings() {
    register_setting(
        'smeazy_bookings_group',
        SMEAZY_BOOKINGS_OPTION_KEY,
        array(
            'type'              => 'array',
            'sanitize_callback' => 'smeazy_bookings_sanitize_settings',
        )
    );
}
add_action( 'admin_init', 'smeazy_bookings_register_settings' );

/**
 * Render the WP Admin Settings page with live Supabase connection & schema diagnostics.
 */
function smeazy_bookings_render_settings_page() {
    if ( ! current_user_can( 'manage_options' ) ) {
        return;
    }
    $opts = smeazy_bookings_get_settings();
    ?>
    <div class="wrap" style="max-width: 820px;">
        <h1>SMEazy POS — Online Bookings Settings</h1>
        <p style="font-size:14px;color:#475569;">
            Connect this WordPress site to your <strong>SMEazy POS Supabase Project 1</strong> database so guests can check live Room and Conference Hall availability and submit bookings directly to your POS Bookings Calendar.
        </p>

        <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:14px 18px;margin:16px 0;">
            <strong>Shortcode:</strong>
            <code style="font-size:13px;background:#fff;padding:3px 8px;border:1px solid #e2e8f0;border-radius:4px;margin-left:6px;">[smeazy_bookings]</code>
            <p style="margin:8px 0 0;font-size:12px;color:#475569;">
                Place <code>[smeazy_bookings]</code> inside any WordPress page (Block Editor Shortcode block or Elementor Shortcode widget).
            </p>
        </div>

        <form method="post" action="options.php">
            <?php settings_fields( 'smeazy_bookings_group' ); ?>
            <table class="form-table" role="presentation">
                <tr>
                    <th scope="row"><label for="smzb_url">Supabase Project 1 API URL *</label></th>
                    <td>
                        <input id="smzb_url" type="url" class="regular-text code"
                               name="<?php echo esc_attr( SMEAZY_BOOKINGS_OPTION_KEY ); ?>[supabase_url]"
                               value="<?php echo esc_attr( $opts['supabase_url'] ); ?>"
                               placeholder="https://xxxxxxxxxxxx.supabase.co" required />
                        <p class="description">Copy from Supabase Project 1 &rarr; Project Settings &rarr; Data API (Project URL). Do not include <code>/rest/v1</code>.</p>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="smzb_key">Supabase Anon / Publishable Key *</label></th>
                    <td>
                        <input id="smzb_key" type="password" class="large-text code"
                               name="<?php echo esc_attr( SMEAZY_BOOKINGS_OPTION_KEY ); ?>[supabase_anon_key]"
                               value="<?php echo esc_attr( $opts['supabase_anon_key'] ); ?>"
                               placeholder="eyJhbGciOi... or sb_publishable_..." required />
                        <p class="description">Supports both legacy JWT <code>anon</code> keys and new <code>sb_publishable_</code> keys.</p>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="smzb_biz">Business ID (Auto-detectable)</label></th>
                    <td>
                        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                            <input id="smzb_biz" type="text" class="regular-text code"
                                   name="<?php echo esc_attr( SMEAZY_BOOKINGS_OPTION_KEY ); ?>[business_id]"
                                   value="<?php echo esc_attr( $opts['business_id'] ); ?>"
                                   placeholder="Click Test Connection to auto-detect" />
                            <button type="button" id="smzb_test_btn" class="button button-secondary">
                                Test Connection &amp; Check Rooms
                            </button>
                        </div>
                        <p id="smzb_test_result" class="description" style="margin-top:6px;"></p>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="smzb_venue">Property / Venue Name</label></th>
                    <td>
                        <input id="smzb_venue" type="text" class="regular-text"
                               name="<?php echo esc_attr( SMEAZY_BOOKINGS_OPTION_KEY ); ?>[venue_name]"
                               value="<?php echo esc_attr( $opts['venue_name'] ); ?>" />
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="smzb_color">Brand Accent Color</label></th>
                    <td>
                        <input id="smzb_color" type="color"
                               name="<?php echo esc_attr( SMEAZY_BOOKINGS_OPTION_KEY ); ?>[accent_color]"
                               value="<?php echo esc_attr( $opts['accent_color'] ); ?>" />
                        <p class="description">Used sparingly for primary buttons and selected calendar dates.</p>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="smzb_hall_desc">Conference Hall Description</label></th>
                    <td>
                        <textarea id="smzb_hall_desc" rows="2" class="large-text"
                                  name="<?php echo esc_attr( SMEAZY_BOOKINGS_OPTION_KEY ); ?>[hall_description]"><?php echo esc_textarea( $opts['hall_description'] ); ?></textarea>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="smzb_success">Confirmation Message</label></th>
                    <td>
                        <textarea id="smzb_success" rows="2" class="large-text"
                                  name="<?php echo esc_attr( SMEAZY_BOOKINGS_OPTION_KEY ); ?>[success_note]"><?php echo esc_textarea( $opts['success_note'] ); ?></textarea>
                    </td>
                </tr>
            </table>
            <?php submit_button( 'Save Booking Settings' ); ?>
        </form>
    </div>

    <script>
    (function() {
        var btn = document.getElementById('smzb_test_btn');
        if (!btn) return;
        function normalizeUrl(raw) {
            var u = (raw || '').trim();
            var dash = u.match(/^https?:\/\/supabase\.com\/dashboard\/project\/([a-z0-9-]+)/i);
            if (dash) return 'https://' + dash[1].toLowerCase() + '.supabase.co';
            return u.replace(/\/(rest|auth)\/v1.*$/i, '').replace(/\/+$/, '');
        }
        function makeHeaders(key) {
            var h = { 'Content-Type': 'application/json', 'apikey': key };
            if (key && key.split('.').length === 3) h['Authorization'] = 'Bearer ' + key;
            return h;
        }
        btn.addEventListener('click', async function() {
            var urlEl = document.getElementById('smzb_url');
            var keyEl = document.getElementById('smzb_key');
            var bizEl = document.getElementById('smzb_biz');
            var out = document.getElementById('smzb_test_result');
            var url = normalizeUrl(urlEl.value);
            var key = (keyEl.value || '').trim();
            if (!url || !key) {
                out.style.color = '#b91c1c';
                out.textContent = 'Enter both the Supabase Project API URL and Anon/Publishable Key first.';
                return;
            }
            urlEl.value = url;
            out.style.color = '#334155';
            out.textContent = 'Testing Supabase Project 1 connection and checking rooms...';
            try {
                var headers = makeHeaders(key);
                // 1. Try RPC first, fall back to direct REST table check
                var rpcRes = await fetch(url + '/rest/v1/rpc/get_public_booking_catalog', {
                    method: 'POST',
                    headers: headers,
                    body: JSON.stringify({ p_business_id: bizEl.value.trim() || null })
                });
                if (rpcRes.ok) {
                    var cat = await rpcRes.json();
                    if (cat && cat.ok) {
                        if (!bizEl.value.trim() && cat.business_id) bizEl.value = cat.business_id;
                        var rc = Array.isArray(cat.rooms) ? cat.rooms.length : 0;
                        var vc = Array.isArray(cat.venues) ? cat.venues.length : 0;
                        out.style.color = '#047857';
                        out.textContent = 'Connected via RPC. Business: ' + cat.business_name + ' (' + cat.business_id + '). Active rooms: ' + rc + ', Event venues: ' + vc + '. Click Save Booking Settings.';
                        return;
                    }
                    throw new Error((cat && cat.error) || 'No active business synced yet.');
                }
                // Fallback direct table check
                var bizRes = await fetch(url + '/rest/v1/businesses?select=id,name&limit=5', { headers: headers });
                var bizData = await bizRes.json().catch(function() { return null; });
                if (!bizRes.ok) {
                    throw new Error((bizData && bizData.message) || 'HTTP ' + bizRes.status + ' — Verify Project URL, Key, and run supabase/reset_and_recreate.sql in Supabase SQL Editor.');
                }
                if (Array.isArray(bizData) && bizData.length > 0) {
                    if (!bizEl.value.trim()) bizEl.value = bizData[0].id;
                    out.style.color = '#b45309';
                    out.textContent = 'Connected to tables (Business: ' + bizData[0].name + '), but v3.3.0 RPCs returned HTTP ' + rpcRes.status + '. Run supabase/full_schema.sql (or reset_and_recreate.sql) in Supabase Project 1 SQL Editor for full atomic booking support.';
                } else {
                    out.style.color = '#b45309';
                    out.textContent = 'Connected to Supabase, but no businesses are synced yet. Open SMEazy POS -> Settings -> Cloud Sync and click Push / Sync Now.';
                }
            } catch (err) {
                out.style.color = '#b91c1c';
                out.textContent = 'Connection failed: ' + (err && err.message ? err.message : String(err));
            }
        });
    })();
    </script>
    <?php
}

/**
 * Add Settings link in WP Plugins list.
 *
 * @param array<int, string> $links Action links.
 * @return array<int, string>
 */
function smeazy_bookings_plugin_action_links( $links ) {
    $url = admin_url( 'options-general.php?page=smeazy-bookings' );
    array_unshift( $links, '<a href="' . esc_url( $url ) . '">Settings</a>' );
    return $links;
}
add_filter( 'plugin_action_links_' . plugin_basename( __FILE__ ), 'smeazy_bookings_plugin_action_links' );

/**
 * Register frontend stylesheet & script (enqueued only when shortcode renders).
 */
function smeazy_bookings_register_assets() {
    $base_url = plugin_dir_url( __FILE__ );
    wp_register_style(
        'smeazy-bookings-css',
        $base_url . 'assets/smeazy-bookings.css',
        array(),
        SMEAZY_BOOKINGS_VERSION
    );
    wp_register_script(
        'smeazy-bookings-js',
        $base_url . 'assets/smeazy-bookings.js',
        array(),
        SMEAZY_BOOKINGS_VERSION,
        true
    );
}
add_action( 'wp_enqueue_scripts', 'smeazy_bookings_register_assets' );

/**
 * Shortcode: [smeazy_bookings title="Reserve a Room or Conference Hall"]
 *
 * @param array<string, string>|string $atts Shortcode attributes.
 * @return string
 */
function smeazy_bookings_shortcode( $atts ) {
    $opts = smeazy_bookings_get_settings();
    $atts = shortcode_atts(
        array(
            'title' => 'Reserve a Room or Event Venue',
        ),
        $atts,
        'smeazy_bookings'
    );

    $clean_url = smeazy_bookings_normalize_supabase_url( $opts['supabase_url'] );
    if ( '' === $clean_url || '' === $opts['supabase_anon_key'] ) {
        if ( current_user_can( 'manage_options' ) ) {
            return '<div style="padding:16px 20px;border:1px solid #d97706;background:#fffbeb;border-radius:8px;color:#92400e;font-size:14px;">'
                . '<strong>SMEazy Bookings is not configured.</strong> Open <a href="' . esc_url( admin_url( 'options-general.php?page=smeazy-bookings' ) ) . '">Settings &rarr; SMEazy Bookings</a> to enter your Supabase Project 1 URL and Key.'
                . '</div>';
        }
        return '<div style="padding:20px;border:1px solid #e2e8f0;border-radius:8px;background:#f8fafc;color:#475569;text-align:center;">Online reservations are temporarily unavailable. Please contact reception directly.</div>';
    }

    wp_enqueue_style( 'smeazy-bookings-css' );
    wp_enqueue_script( 'smeazy-bookings-js' );

    $instance_id = 'smzb-' . wp_rand( 10000, 99999 );
    $config      = array(
        'supabaseUrl'     => $clean_url,
        'supabaseAnonKey' => $opts['supabase_anon_key'],
        'businessId'      => $opts['business_id'],
        'venueName'       => $opts['venue_name'],
        'title'           => $atts['title'],
        'accentColor'     => $opts['accent_color'],
        'currency'        => $opts['currency'],
        'hallDescription' => $opts['hall_description'],
        'successNote'     => $opts['success_note'],
        'isAdmin'         => current_user_can( 'manage_options' ),
    );

    $encoded_config = wp_json_encode( $config );

    return sprintf(
        '<div id="%s" class="smzb-root" style="--smzb-accent:%s" data-smzb-widget="1" data-smzb-config="%s"></div>',
        esc_attr( $instance_id ),
        esc_attr( $opts['accent_color'] ),
        esc_attr( (string) $encoded_config )
    );
}
add_shortcode( 'smeazy_bookings', 'smeazy_bookings_shortcode' );
