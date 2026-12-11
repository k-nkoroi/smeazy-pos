<?php
/**
 * Plugin Name: SMEazy POS — Online Room & Conference Hall Bookings
 * Plugin URI:  https://github.com/k-nkoroi/smeazy-pos
 * Description: Clean, mobile-responsive multi-step booking calendar for Accommodation Rooms and Conference Hall (KES 3,000 flat rate). Connects directly to SMEazy POS via Supabase Project 1 and triggers real-time POS notification flags. Use shortcode [smeazy_bookings].
 * Version:     3.3.0
 * Author:      SMEazy POS
 * License:     GPLv2 or later
 * Text Domain: smeazy-bookings
 */

if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

define( 'SMEAZY_BOOKINGS_VERSION', '3.3.0' );
define( 'SMEAZY_BOOKINGS_OPTION_KEY', 'smeazy_bookings_settings' );

/**
 * Return plugin settings merged with safe defaults.
 *
 * @return array<string, string>
 */
function smeazy_bookings_get_settings() {
    $defaults = array(
        'supabase_url'       => '',
        'supabase_anon_key'  => '',
        'business_id'        => '',
        'venue_name'         => get_bloginfo( 'name' ),
        'accent_color'       => '#4F46E5',
        'currency'           => 'KES',
        'hall_description'   => 'Spacious Conference Hall with seating, tables & presentation setup — flat rate KES 3,000 per day.',
        'success_note'       => 'Your booking has been sent directly to our reception desk. Our team will confirm your reservation shortly.',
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
 * @param array<string, mixed> $input Raw form input.
 * @return array<string, string>
 */
function smeazy_bookings_sanitize_settings( $input ) {
    $input = is_array( $input ) ? $input : array();
    $clean = array();

    $raw_url = isset( $input['supabase_url'] ) ? trim( (string) $input['supabase_url'] ) : '';
    $clean['supabase_url'] = rtrim( esc_url_raw( $raw_url ), '/' );

    $clean['supabase_anon_key'] = isset( $input['supabase_anon_key'] )
        ? sanitize_text_field( trim( (string) $input['supabase_anon_key'] ) )
        : '';

    $clean['business_id'] = isset( $input['business_id'] )
        ? sanitize_text_field( trim( (string) $input['business_id'] ) )
        : '';

    $clean['venue_name'] = isset( $input['venue_name'] )
        ? sanitize_text_field( trim( (string) $input['venue_name'] ) )
        : get_bloginfo( 'name' );

    $color = isset( $input['accent_color'] ) ? sanitize_hex_color( (string) $input['accent_color'] ) : '#4F46E5';
    $clean['accent_color'] = $color ? $color : '#4F46E5';

    $clean['currency'] = isset( $input['currency'] ) && trim( (string) $input['currency'] ) !== ''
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
 * Render the WP Admin Settings page with live Supabase connection tester.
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
            Connect this WordPress site to your <strong>SMEazy POS Supabase Project 1</strong> database so visitors can view live room &amp; Conference Hall availability and submit bookings straight into the POS Bookings Calendar.
        </p>

        <div style="background:#eef2ff;border:1px solid #c7d2fe;border-radius:10px;padding:14px 18px;margin:16px 0;">
            <strong>Shortcode:</strong>
            <code style="font-size:14px;background:#fff;padding:4px 8px;border-radius:6px;margin-left:6px;">[smeazy_bookings]</code>
            <p style="margin:8px 0 0;font-size:12px;color:#4338ca;">
                Paste <code>[smeazy_bookings]</code> into any WordPress Page or Elementor/Gutenberg Shortcode block.
            </p>
        </div>

        <form method="post" action="options.php">
            <?php settings_fields( 'smeazy_bookings_group' ); ?>
            <table class="form-table" role="presentation">
                <tr>
                    <th scope="row"><label for="smzb_url">Supabase Project 1 URL *</label></th>
                    <td>
                        <input id="smzb_url" type="url" class="regular-text code"
                               name="<?php echo esc_attr( SMEAZY_BOOKINGS_OPTION_KEY ); ?>[supabase_url]"
                               value="<?php echo esc_attr( $opts['supabase_url'] ); ?>"
                               placeholder="https://xxxxxxxxxxxx.supabase.co" required />
                        <p class="description">Same Supabase Project URL configured in SMEazy POS &rarr; Settings &rarr; Cloud Sync.</p>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="smzb_key">Supabase Publishable / Anon Key *</label></th>
                    <td>
                        <input id="smzb_key" type="password" class="large-text code"
                               name="<?php echo esc_attr( SMEAZY_BOOKINGS_OPTION_KEY ); ?>[supabase_anon_key]"
                               value="<?php echo esc_attr( $opts['supabase_anon_key'] ); ?>"
                               placeholder="eyJhbGciOiJIUzI1NiIs..." required />
                        <p class="description">Uses safe read/create RPCs only — never exposes guest PII or financial records.</p>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="smzb_biz">Business ID (Auto-detectable)</label></th>
                    <td>
                        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                            <input id="smzb_biz" type="text" class="regular-text code"
                                   name="<?php echo esc_attr( SMEAZY_BOOKINGS_OPTION_KEY ); ?>[business_id]"
                                   value="<?php echo esc_attr( $opts['business_id'] ); ?>"
                                   placeholder="Leave blank to auto-detect or click Test Connection" />
                            <button type="button" id="smzb_test_btn" class="button button-secondary">
                                Test Connection &amp; Detect Business
                            </button>
                        </div>
                        <p id="smzb_test_result" class="description" style="margin-top:6px;"></p>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="smzb_venue">Venue / Property Name</label></th>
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
        btn.addEventListener('click', async function() {
            var urlEl = document.getElementById('smzb_url');
            var keyEl = document.getElementById('smzb_key');
            var bizEl = document.getElementById('smzb_biz');
            var out = document.getElementById('smzb_test_result');
            var url = (urlEl.value || '').trim().replace(/\/+$/, '');
            var key = (keyEl.value || '').trim();
            if (!url || !key) {
                out.style.color = '#b91c1c';
                out.textContent = 'Enter both the Supabase Project URL and Anon Key first.';
                return;
            }
            out.style.color = '#334155';
            out.textContent = 'Testing connection to Supabase Project 1...';
            try {
                var res = await fetch(url + '/rest/v1/rpc/get_public_businesses', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'apikey': key,
                        'Authorization': 'Bearer ' + key
                    },
                    body: '{}'
                });
                var data = await res.json();
                if (!res.ok) {
                    throw new Error((data && data.message) || 'HTTP ' + res.status + ' — Ensure supabase/full_schema.sql (v3.3.0) has been run.');
                }
                if (Array.isArray(data) && data.length > 0) {
                    if (!bizEl.value.trim()) bizEl.value = data[0].id;
                    out.style.color = '#047857';
                    out.textContent = 'Connected! Found business: ' + data[0].name + ' (' + data[0].id + '). Click Save Booking Settings.';
                } else {
                    out.style.color = '#b45309';
                    out.textContent = 'Connected to Supabase, but no businesses synced yet. Run Push/Sync from SMEazy POS first.';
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
 * Add quick Settings link in WP Plugins list.
 */
function smeazy_bookings_plugin_action_links( $links ) {
    $url = admin_url( 'options-general.php?page=smeazy-bookings' );
    array_unshift( $links, '<a href="' . esc_url( $url ) . '">Settings</a>' );
    return $links;
}
add_filter( 'plugin_action_links_' . plugin_basename( __FILE__ ), 'smeazy_bookings_plugin_action_links' );

/**
 * Register frontend stylesheet & wizard script (enqueued only when shortcode renders).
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
 * Shortcode: [smeazy_bookings title="Book Your Stay or Conference"]
 */
function smeazy_bookings_shortcode( $atts ) {
    $opts = smeazy_bookings_get_settings();
    $atts = shortcode_atts(
        array(
            'title' => 'Book Your Room or Conference Hall',
        ),
        $atts,
        'smeazy_bookings'
    );

    if ( empty( $opts['supabase_url'] ) || empty( $opts['supabase_anon_key'] ) ) {
        if ( current_user_can( 'manage_options' ) ) {
            return '<div style="padding:18px;border:1px solid #f59e0b;background:#fffbeb;border-radius:12px;color:#92400e;font-family:system-ui,sans-serif;">'
                . '<strong>SMEazy Bookings is not configured yet.</strong> Go to <a href="' . esc_url( admin_url( 'options-general.php?page=smeazy-bookings' ) ) . '">Settings &rarr; SMEazy Bookings</a> to enter your Supabase Project 1 URL and Anon Key.'
                . '</div>';
        }
        return '<div style="padding:18px;border-radius:12px;background:#f8fafc;color:#475569;text-align:center;">Online bookings are temporarily unavailable. Please contact reception directly.</div>';
    }

    wp_enqueue_style( 'smeazy-bookings-css' );
    wp_enqueue_script( 'smeazy-bookings-js' );

    $instance_id = 'smzb-' . wp_rand( 10000, 99999 );
    $config      = array(
        'supabaseUrl'     => $opts['supabase_url'],
        'supabaseAnonKey' => $opts['supabase_anon_key'],
        'businessId'      => $opts['business_id'],
        'venueName'       => $opts['venue_name'],
        'title'           => $atts['title'],
        'accentColor'     => $opts['accent_color'],
        'currency'        => $opts['currency'],
        'hallDescription' => $opts['hall_description'],
        'successNote'     => $opts['success_note'],
    );

    wp_localize_script( 'smeazy-bookings-js', 'SMEAZY_BOOKINGS_CONFIG', $config );

    return sprintf(
        '<div id="%s" class="smzb-root" style="--smzb-accent:%s" data-smzb-widget="1"></div>',
        esc_attr( $instance_id ),
        esc_attr( $opts['accent_color'] )
    );
}
add_shortcode( 'smeazy_bookings', 'smeazy_bookings_shortcode' );
