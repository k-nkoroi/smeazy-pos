<?php
/**
 * Plugin Name: SMEazy POS — Members Loyalty Portal PWA
 * Plugin URI:  https://github.com/k-nkoroi/smeazy-pos
 * Description: Serves the complete SMEazy Members' Loyalty & NTAG 21x RFID Points Wallet PWA (M-Pesa STK Push top-ups, live points balance, transaction ledger, 4-digit PIN management, and one-tap Freeze Lost Card) directly from your WordPress site. Use shortcode [smeazy_members_portal].
 * Version:     3.3.0
 * Author:      SMEazy POS
 * License:     GPLv2 or later
 * Text Domain: smeazy-members-portal
 */

if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

define( 'SMEAZY_MEMBERS_PORTAL_VERSION', '3.3.0' );
define( 'SMEAZY_MEMBERS_PORTAL_OPTION_KEY', 'smeazy_members_portal_settings' );

/**
 * Retrieve plugin settings merged with safe defaults.
 *
 * @return array<string, string>
 */
function smeazy_members_portal_get_settings() {
    $defaults = array(
        'provider'          => 'supabase',
        'supabase_url'      => '',
        'supabase_anon_key' => '',
        'api_base_url'      => '',
        'aws_region'        => 'eu-west-1',
        'cognito_client_id' => '',
        'club_name'         => get_bloginfo( 'name' ) . ' Members',
        'accent_color'      => '#4F46E5',
        'embed_height'      => '820',
    );
    $saved = get_option( SMEAZY_MEMBERS_PORTAL_OPTION_KEY, array() );
    if ( ! is_array( $saved ) ) {
        $saved = array();
    }
    return wp_parse_args( $saved, $defaults );
}

/**
 * Sanitize plugin settings on save.
 *
 * @param array<string, mixed> $input Raw form input.
 * @return array<string, string>
 */
function smeazy_members_portal_sanitize_settings( $input ) {
    $input = is_array( $input ) ? $input : array();
    $clean = array();

    $provider          = isset( $input['provider'] ) ? strtolower( trim( (string) $input['provider'] ) ) : 'supabase';
    $clean['provider'] = ( 'aws' === $provider ) ? 'aws' : 'supabase';

    $clean['supabase_url']      = isset( $input['supabase_url'] ) ? rtrim( esc_url_raw( trim( (string) $input['supabase_url'] ) ), '/' ) : '';
    $clean['supabase_anon_key'] = isset( $input['supabase_anon_key'] ) ? sanitize_text_field( trim( (string) $input['supabase_anon_key'] ) ) : '';
    $clean['api_base_url']      = isset( $input['api_base_url'] ) ? rtrim( esc_url_raw( trim( (string) $input['api_base_url'] ) ), '/' ) : '';
    $clean['aws_region']        = isset( $input['aws_region'] ) && '' !== trim( (string) $input['aws_region'] )
        ? sanitize_text_field( trim( (string) $input['aws_region'] ) )
        : 'eu-west-1';
    $clean['cognito_client_id'] = isset( $input['cognito_client_id'] ) ? sanitize_text_field( trim( (string) $input['cognito_client_id'] ) ) : '';
    $clean['club_name']         = isset( $input['club_name'] ) && '' !== trim( (string) $input['club_name'] )
        ? sanitize_text_field( trim( (string) $input['club_name'] ) )
        : get_bloginfo( 'name' ) . ' Members';

    $color                 = isset( $input['accent_color'] ) ? sanitize_hex_color( (string) $input['accent_color'] ) : '#4F46E5';
    $clean['accent_color'] = $color ? $color : '#4F46E5';

    $height                = isset( $input['embed_height'] ) ? absint( $input['embed_height'] ) : 820;
    $clean['embed_height'] = (string) max( 560, min( 1600, $height ) );

    return $clean;
}

/**
 * Register Settings -> SMEazy Members Portal admin page.
 */
function smeazy_members_portal_admin_menu() {
    add_options_page(
        'SMEazy Members Portal PWA Settings',
        'SMEazy Members Portal',
        'manage_options',
        'smeazy-members-portal',
        'smeazy_members_portal_render_settings_page'
    );
}
add_action( 'admin_menu', 'smeazy_members_portal_admin_menu' );

function smeazy_members_portal_register_settings() {
    register_setting(
        'smeazy_members_portal_group',
        SMEAZY_MEMBERS_PORTAL_OPTION_KEY,
        array(
            'type'              => 'array',
            'sanitize_callback' => 'smeazy_members_portal_sanitize_settings',
        )
    );
}
add_action( 'admin_init', 'smeazy_members_portal_register_settings' );

/**
 * Render the WP Admin Settings page.
 */
function smeazy_members_portal_render_settings_page() {
    if ( ! current_user_can( 'manage_options' ) ) {
        return;
    }
    $opts     = smeazy_members_portal_get_settings();
    $pwa_url  = add_query_arg( 'smeazy_members_app', '1', home_url( '/' ) );
    $is_aws   = ( 'aws' === $opts['provider'] );
    ?>
    <div class="wrap" style="max-width: 820px;">
        <h1>SMEazy POS — Members Portal PWA Settings</h1>
        <p style="font-size:14px;color:#475569;">
            Connect this WordPress site to your dedicated <strong>2nd Free-Tier Supabase Members Project</strong> (Datastream 2) so members can sign up, view live RFID wallet points, top up via M-Pesa STK Push, manage their 4-digit 2FA PIN, and freeze lost NTAG 21x cards.
        </p>

        <div style="background:#eef2ff;border:1px solid #c7d2fe;border-radius:10px;padding:14px 18px;margin:16px 0;">
            <div style="margin-bottom:8px;">
                <strong>Shortcode:</strong>
                <code style="font-size:14px;background:#fff;padding:4px 8px;border-radius:6px;margin-left:6px;">[smeazy_members_portal]</code>
            </div>
            <div style="font-size:12px;color:#4338ca;line-height:1.6;">
                <strong>Direct Installable Full-Screen PWA URL:</strong>
                <a href="<?php echo esc_url( $pwa_url ); ?>" target="_blank" rel="noopener noreferrer"><?php echo esc_html( $pwa_url ); ?></a><br />
                Set <code>TAP_BASE_URL</code> in your 2nd Supabase project secrets to your WordPress Members page URL (e.g. <code><?php echo esc_html( home_url( '/members' ) ); ?></code>) so tapping a member's NTAG 21x card on any smartphone opens your site!
            </div>
        </div>

        <form method="post" action="options.php">
            <?php settings_fields( 'smeazy_members_portal_group' ); ?>
            <table class="form-table" role="presentation">
                <tr>
                    <th scope="row"><label for="smzm_provider">Datastream 2 Cloud Provider</label></th>
                    <td>
                        <select id="smzm_provider" name="<?php echo esc_attr( SMEAZY_MEMBERS_PORTAL_OPTION_KEY ); ?>[provider]">
                            <option value="supabase" <?php selected( $opts['provider'], 'supabase' ); ?>>2nd Free-Tier Supabase Project (Recommended — Standalone)</option>
                            <option value="aws" <?php selected( $opts['provider'], 'aws' ); ?>>AWS Serverless (Optional Fallback)</option>
                        </select>
                    </td>
                </tr>
                <tr class="smzm-supa-row" style="<?php echo $is_aws ? 'display:none;' : ''; ?>">
                    <th scope="row"><label for="smzm_supa_url">2nd Supabase Project URL *</label></th>
                    <td>
                        <input id="smzm_supa_url" type="url" class="regular-text code"
                               name="<?php echo esc_attr( SMEAZY_MEMBERS_PORTAL_OPTION_KEY ); ?>[supabase_url]"
                               value="<?php echo esc_attr( $opts['supabase_url'] ); ?>"
                               placeholder="https://yyyyyyyyyyyy.supabase.co" />
                        <p class="description">Your isolated 2nd Supabase project URL from <code>supabase-members/</code>.</p>
                    </td>
                </tr>
                <tr class="smzm-supa-row" style="<?php echo $is_aws ? 'display:none;' : ''; ?>">
                    <th scope="row"><label for="smzm_supa_key">2nd Supabase Publishable / Anon Key *</label></th>
                    <td>
                        <input id="smzm_supa_key" type="password" class="large-text code"
                               name="<?php echo esc_attr( SMEAZY_MEMBERS_PORTAL_OPTION_KEY ); ?>[supabase_anon_key]"
                               value="<?php echo esc_attr( $opts['supabase_anon_key'] ); ?>"
                               placeholder="eyJhbGciOiJIUzI1NiIs..." />
                    </td>
                </tr>
                <tr class="smzm-aws-row" style="<?php echo $is_aws ? '' : 'display:none;'; ?>">
                    <th scope="row"><label for="smzm_api_url">AWS API Gateway Base URL</label></th>
                    <td>
                        <input id="smzm_api_url" type="url" class="regular-text code"
                               name="<?php echo esc_attr( SMEAZY_MEMBERS_PORTAL_OPTION_KEY ); ?>[api_base_url]"
                               value="<?php echo esc_attr( $opts['api_base_url'] ); ?>"
                               placeholder="https://xxxxxxxx.execute-api.eu-west-1.amazonaws.com" />
                    </td>
                </tr>
                <tr class="smzm-aws-row" style="<?php echo $is_aws ? '' : 'display:none;'; ?>">
                    <th scope="row"><label for="smzm_aws_region">AWS Region</label></th>
                    <td>
                        <input id="smzm_aws_region" type="text" class="regular-text code"
                               name="<?php echo esc_attr( SMEAZY_MEMBERS_PORTAL_OPTION_KEY ); ?>[aws_region]"
                               value="<?php echo esc_attr( $opts['aws_region'] ); ?>" />
                    </td>
                </tr>
                <tr class="smzm-aws-row" style="<?php echo $is_aws ? '' : 'display:none;'; ?>">
                    <th scope="row"><label for="smzm_cognito">Cognito App Client ID</label></th>
                    <td>
                        <input id="smzm_cognito" type="text" class="regular-text code"
                               name="<?php echo esc_attr( SMEAZY_MEMBERS_PORTAL_OPTION_KEY ); ?>[cognito_client_id]"
                               value="<?php echo esc_attr( $opts['cognito_client_id'] ); ?>" />
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="smzm_club">Club / Portal Name</label></th>
                    <td>
                        <input id="smzm_club" type="text" class="regular-text"
                               name="<?php echo esc_attr( SMEAZY_MEMBERS_PORTAL_OPTION_KEY ); ?>[club_name]"
                               value="<?php echo esc_attr( $opts['club_name'] ); ?>" />
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="smzm_color">Brand Accent Color</label></th>
                    <td>
                        <input id="smzm_color" type="color"
                               name="<?php echo esc_attr( SMEAZY_MEMBERS_PORTAL_OPTION_KEY ); ?>[accent_color]"
                               value="<?php echo esc_attr( $opts['accent_color'] ); ?>" />
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="smzm_height">Embedded Frame Height (px)</label></th>
                    <td>
                        <input id="smzm_height" type="number" min="560" max="1600" class="small-text"
                               name="<?php echo esc_attr( SMEAZY_MEMBERS_PORTAL_OPTION_KEY ); ?>[embed_height]"
                               value="<?php echo esc_attr( $opts['embed_height'] ); ?>" /> px
                    </td>
                </tr>
            </table>
            <?php submit_button( 'Save Members Portal Settings' ); ?>
        </form>
    </div>

    <script>
    (function() {
        var sel = document.getElementById('smzm_provider');
        if (!sel) return;
        function syncRows() {
            var isAws = sel.value === 'aws';
            document.querySelectorAll('.smzm-supa-row').forEach(function(r) { r.style.display = isAws ? 'none' : ''; });
            document.querySelectorAll('.smzm-aws-row').forEach(function(r) { r.style.display = isAws ? '' : 'none'; });
        }
        sel.addEventListener('change', syncRows);
        syncRows();
    })();
    </script>
    <?php
}

/**
 * Add Settings quick link on Plugins page.
 */
function smeazy_members_portal_action_links( $links ) {
    $url = admin_url( 'options-general.php?page=smeazy-members-portal' );
    array_unshift( $links, '<a href="' . esc_url( $url ) . '">Settings</a>' );
    return $links;
}
add_filter( 'plugin_action_links_' . plugin_basename( __FILE__ ), 'smeazy_members_portal_action_links' );

/**
 * Serve the dynamic PWA Web App Manifest, Service Worker, and Isolated Full-Screen PWA Shell
 * directly from WordPress — zero CSS conflicts with any theme, 100% installable on iOS/Android!
 */
function smeazy_members_portal_handle_endpoints() {
    $opts = smeazy_members_portal_get_settings();

    // 1. Dynamic Web App Manifest (?smeazy_members_manifest=1)
    if ( isset( $_GET['smeazy_members_manifest'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        status_header( 200 );
        header( 'Content-Type: application/manifest+json; charset=utf-8' );
        $manifest = array(
            'name'             => $opts['club_name'],
            'short_name'       => function_exists( 'mb_substr' ) ? mb_substr( $opts['club_name'], 0, 18 ) : substr( $opts['club_name'], 0, 18 ),
            'description'      => 'RFID Points Wallet, M-Pesa Top-Ups & Instant Card Controls',
            'start_url'        => add_query_arg( 'smeazy_members_app', '1', home_url( '/' ) ),
            'display'          => 'standalone',
            'background_color' => '#020617',
            'theme_color'      => $opts['accent_color'],
        );
        echo wp_json_encode( $manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES );
        exit;
    }

    // 2. Lightweight Network-First Service Worker (?smeazy_members_sw=1)
    if ( isset( $_GET['smeazy_members_sw'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        status_header( 200 );
        header( 'Content-Type: application/javascript; charset=utf-8' );
        header( 'Service-Worker-Allowed: /' );
        echo "const CACHE_NAME='smeazy-members-wp-v" . esc_js( SMEAZY_MEMBERS_PORTAL_VERSION ) . "';\n";
        echo "self.addEventListener('install',()=>self.skipWaiting());\n";
        echo "self.addEventListener('activate',(e)=>e.waitUntil(self.clients.claim()));\n";
        echo "self.addEventListener('fetch',(e)=>{\n";
        echo "  const u=new URL(e.request.url);\n";
        echo "  if(e.request.method!=='GET'||u.pathname.includes('/v1/')||u.hostname.includes('supabase.co')||u.hostname.includes('amazonaws.com')) return;\n";
        echo "  e.respondWith(fetch(e.request).catch(()=>caches.match(e.request)));\n";
        echo "});\n";
        exit;
    }

    // 3. Isolated Standalone PWA App Document (?smeazy_members_app=1)
    if ( isset( $_GET['smeazy_members_app'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $is_embedded  = isset( $_GET['embedded'] ) && '1' === (string) $_GET['embedded']; // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $asset_url    = plugin_dir_url( __FILE__ ) . 'assets/';
        $manifest_url = add_query_arg( 'smeazy_members_manifest', '1', home_url( '/' ) );
        $sw_url       = add_query_arg( 'smeazy_members_sw', '1', home_url( '/' ) );

        $runtime_config = array(
            'provider'         => $opts['provider'],
            'supabaseUrl'      => $opts['supabase_url'],
            'supabaseAnonKey'  => $opts['supabase_anon_key'],
            'apiBaseUrl'       => $opts['api_base_url'],
            'region'           => $opts['aws_region'],
            'userPoolClientId' => $opts['cognito_client_id'],
            'clubName'         => $opts['club_name'],
            'accentColor'      => $opts['accent_color'],
            'embedded'         => $is_embedded,
            'swUrl'            => $is_embedded ? '' : $sw_url,
        );

        status_header( 200 );
        header( 'Content-Type: text/html; charset=utf-8' );
        header( 'X-Frame-Options: SAMEORIGIN' );
        ?><!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="theme-color" content="<?php echo esc_attr( $opts['accent_color'] ); ?>" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <link rel="manifest" href="<?php echo esc_url( $manifest_url ); ?>" />
  <title><?php echo esc_html( $opts['club_name'] ); ?></title>
  <link rel="stylesheet" href="<?php echo esc_url( $asset_url . 'member-portal.css?ver=' . SMEAZY_MEMBERS_PORTAL_VERSION ); ?>" />
</head>
<body class="bg-slate-950 text-slate-100 antialiased" style="margin:0;">
  <div id="smeazy-members-portal-root"></div>
  <script>
    window.__SMEAZY_MEMBERS_PORTAL_CONFIG__ = <?php echo wp_json_encode( $runtime_config ); ?>;
  </script>
  <script type="module" src="<?php echo esc_url( $asset_url . 'member-portal.js?ver=' . SMEAZY_MEMBERS_PORTAL_VERSION ); ?>"></script>
</body>
</html>
        <?php
        exit;
    }
}
add_action( 'template_redirect', 'smeazy_members_portal_handle_endpoints', 1 );

/**
 * Shortcode: [smeazy_members_portal height="820"]
 */
function smeazy_members_portal_shortcode( $atts ) {
    $opts = smeazy_members_portal_get_settings();
    $atts = shortcode_atts(
        array(
            'height' => $opts['embed_height'],
        ),
        $atts,
        'smeazy_members_portal'
    );

    $configured = ( 'supabase' === $opts['provider'] )
        ? ( ! empty( $opts['supabase_url'] ) && ! empty( $opts['supabase_anon_key'] ) )
        : ! empty( $opts['api_base_url'] );

    if ( ! $configured ) {
        if ( current_user_can( 'manage_options' ) ) {
            return '<div style="padding:18px;border:1px solid #f59e0b;background:#fffbeb;border-radius:12px;color:#92400e;font-family:system-ui,sans-serif;">'
                . '<strong>SMEazy Members Portal is not configured yet.</strong> Go to <a href="' . esc_url( admin_url( 'options-general.php?page=smeazy-members-portal' ) ) . '">Settings &rarr; SMEazy Members Portal</a> to enter your 2nd Supabase Project URL and Anon Key.'
                . '</div>';
        }
        return '<div style="padding:20px;border-radius:12px;background:#0f172a;color:#cbd5e1;text-align:center;">The Members Portal is currently being set up. Please check back shortly.</div>';
    }

    $height       = max( 560, min( 1600, absint( $atts['height'] ) ) );
    $iframe_src   = add_query_arg(
        array(
            'smeazy_members_app' => '1',
            'embedded'           => '1',
        ),
        home_url( '/' )
    );
    $standalone   = add_query_arg( 'smeazy_members_app', '1', home_url( '/' ) );

    ob_start();
    ?>
    <div class="smeazy-members-portal-wrap" style="max-width:960px;margin:20px auto;border-radius:18px;overflow:hidden;border:1px solid #1e293b;background:#020617;box-shadow:0 18px 40px -18px rgba(2,6,23,0.45);">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;background:#0f172a;border-bottom:1px solid #1e293b;font-family:system-ui,-apple-system,sans-serif;">
            <span style="color:#e2e8f0;font-size:13px;font-weight:700;"><?php echo esc_html( $opts['club_name'] ); ?></span>
            <a href="<?php echo esc_url( $standalone ); ?>" target="_blank" rel="noopener noreferrer"
               style="display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:8px;background:<?php echo esc_attr( $opts['accent_color'] ); ?>;color:#ffffff;font-size:12px;font-weight:700;text-decoration:none;">
                Open Full-Screen App / Install PWA &nearr;
            </a>
        </div>
        <iframe
            src="<?php echo esc_url( $iframe_src ); ?>"
            title="<?php echo esc_attr( $opts['club_name'] ); ?>"
            style="width:100%;height:<?php echo esc_attr( (string) $height ); ?>px;border:0;display:block;background:#020617;"
            allow="clipboard-write"
            loading="lazy"
        ></iframe>
    </div>
    <?php
    return (string) ob_get_clean();
}
add_shortcode( 'smeazy_members_portal', 'smeazy_members_portal_shortcode' );
