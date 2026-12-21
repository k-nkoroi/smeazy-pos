<?php
/**
 * Plugin Name: SMEazy POS — Members Loyalty Portal
 * Plugin URI:  https://github.com/k-nkoroi/smeazy-pos
 * Description: Embeds the SMEazy Members' Loyalty & RFID Points Wallet (MIFARE Classic 1K & NTAG 21x cards, manual/offline Cash & M-Pesa payment proof submission, optional M-Pesa STK Push top-ups, live points balance, transaction history, optional 4-digit PIN management, and Freeze Lost Card) inside an isolated Shadow DOM container on any WordPress page. Use shortcode [smeazy_members_portal].
 * Version:     4.0.0
 * Author:      SMEazy POS
 * License:     GPLv2 or later
 * Text Domain: smeazy-members-portal
 */

if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

define( 'SMEAZY_MEMBERS_PORTAL_VERSION', '4.0.0' );
define( 'SMEAZY_MEMBERS_PORTAL_OPTION_KEY', 'smeazy_members_portal_settings' );

/**
 * Normalize a Supabase Project URL cleanly.
 *
 * @param string $raw Raw URL input.
 * @return string
 */
function smeazy_members_portal_normalize_url( $raw ) {
    $url = trim( (string) $raw );
    if ( '' === $url ) {
        return '';
    }
    if ( preg_match( '#^https?://supabase\.com/dashboard/project/([a-z0-9-]+)#i', $url, $m ) ) {
        return 'https://' . strtolower( $m[1] ) . '.supabase.co';
    }
    $url = preg_replace( '#/rest/v1/?.*$#i', '', $url );
    $url = preg_replace( '#/auth/v1/?.*$#i', '', $url );
    $url = preg_replace( '#/functions/v1/?.*$#i', '', $url );
    return rtrim( esc_url_raw( (string) $url ), '/' );
}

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
        'accent_color'      => '#18181B',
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
 * @param mixed $input Raw form input.
 * @return array<string, string>
 */
function smeazy_members_portal_sanitize_settings( $input ) {
    $input = is_array( $input ) ? $input : array();
    $clean = array();

    $provider          = isset( $input['provider'] ) ? strtolower( trim( (string) $input['provider'] ) ) : 'supabase';
    $clean['provider'] = ( 'aws' === $provider ) ? 'aws' : 'supabase';

    $clean['supabase_url']      = isset( $input['supabase_url'] ) ? smeazy_members_portal_normalize_url( (string) $input['supabase_url'] ) : '';
    $clean['supabase_anon_key'] = isset( $input['supabase_anon_key'] ) ? sanitize_text_field( trim( (string) $input['supabase_anon_key'] ) ) : '';
    $clean['api_base_url']      = isset( $input['api_base_url'] ) ? rtrim( esc_url_raw( trim( (string) $input['api_base_url'] ) ), '/' ) : '';
    $clean['aws_region']        = isset( $input['aws_region'] ) && '' !== trim( (string) $input['aws_region'] )
        ? sanitize_text_field( trim( (string) $input['aws_region'] ) )
        : 'eu-west-1';
    $clean['cognito_client_id'] = isset( $input['cognito_client_id'] ) ? sanitize_text_field( trim( (string) $input['cognito_client_id'] ) ) : '';
    $clean['club_name']         = isset( $input['club_name'] ) && '' !== trim( (string) $input['club_name'] )
        ? sanitize_text_field( trim( (string) $input['club_name'] ) )
        : get_bloginfo( 'name' ) . ' Members';

    $color                 = isset( $input['accent_color'] ) ? sanitize_hex_color( (string) $input['accent_color'] ) : '#18181B';
    $clean['accent_color'] = $color ? $color : '#18181B';

    return $clean;
}

/**
 * Register Settings -> SMEazy Members Portal admin page.
 */
function smeazy_members_portal_admin_menu() {
    add_options_page(
        'SMEazy Members Portal Settings',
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
 * Render the WP Admin Settings page with safe inline connection testing.
 */
function smeazy_members_portal_render_settings_page() {
    if ( ! current_user_can( 'manage_options' ) ) {
        return;
    }
    $opts   = smeazy_members_portal_get_settings();
    $is_aws = ( 'aws' === $opts['provider'] );
    ?>
    <div class="wrap" style="max-width: 820px;">
        <h1>SMEazy POS — Members Portal Settings</h1>
        <p style="font-size:14px;color:#475569;">
            Connect this WordPress site to your dedicated <strong>2nd Free-Tier Supabase Members Project</strong> (Datastream 2). The portal renders directly inside an isolated Shadow DOM container — no iframes, no theme conflicts, and no root service workers touching WordPress.
        </p>

        <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:14px 18px;margin:16px 0;">
            <div>
                <strong>Shortcode:</strong>
                <code style="font-size:13px;background:#fff;padding:3px 8px;border:1px solid #e2e8f0;border-radius:4px;margin-left:6px;">[smeazy_members_portal]</code>
            </div>
            <p style="margin:8px 0 0;font-size:12px;color:#475569;line-height:1.6;">
                Place <code>[smeazy_members_portal]</code> on your Members page (e.g. <code><?php echo esc_html( home_url( '/members/' ) ); ?></code>), and set <code>TAP_BASE_URL</code> in your 2nd Supabase project secrets to that page URL.
            </p>
        </div>

        <form method="post" action="options.php">
            <?php settings_fields( 'smeazy_members_portal_group' ); ?>
            <table class="form-table" role="presentation">
                <tr>
                    <th scope="row"><label for="smzm_provider">Datastream 2 Cloud Provider</label></th>
                    <td>
                        <select id="smzm_provider" name="<?php echo esc_attr( SMEAZY_MEMBERS_PORTAL_OPTION_KEY ); ?>[provider]">
                            <option value="supabase" <?php selected( $opts['provider'], 'supabase' ); ?>>2nd Free-Tier Supabase Project (Recommended)</option>
                            <option value="aws" <?php selected( $opts['provider'], 'aws' ); ?>>AWS Serverless (Optional Fallback)</option>
                        </select>
                    </td>
                </tr>
                <tr class="smzm-supa-row" style="<?php echo $is_aws ? 'display:none;' : ''; ?>">
                    <th scope="row"><label for="smzm_supa_url">2nd Supabase Project API URL *</label></th>
                    <td>
                        <input id="smzm_supa_url" type="text" class="regular-text code"
                               name="<?php echo esc_attr( SMEAZY_MEMBERS_PORTAL_OPTION_KEY ); ?>[supabase_url]"
                               value="<?php echo esc_attr( $opts['supabase_url'] ); ?>"
                               placeholder="https://yyyyyyyyyyyy.supabase.co" />
                        <p class="description">Copy from your 2nd Supabase project &rarr; Project Settings &rarr; Data API.</p>
                    </td>
                </tr>
                <tr class="smzm-supa-row" style="<?php echo $is_aws ? 'display:none;' : ''; ?>">
                    <th scope="row"><label for="smzm_supa_key">2nd Supabase Anon / Publishable Key *</label></th>
                    <td>
                        <input id="smzm_supa_key" type="password" class="large-text code"
                               name="<?php echo esc_attr( SMEAZY_MEMBERS_PORTAL_OPTION_KEY ); ?>[supabase_anon_key]"
                               value="<?php echo esc_attr( $opts['supabase_anon_key'] ); ?>"
                               placeholder="eyJhbGciOi... or sb_publishable_..." />
                        <div style="margin-top:8px;">
                            <button type="button" id="smzm_test_btn" class="button button-secondary">
                                Test Members Cloud Connection
                            </button>
                            <span id="smzm_test_result" style="margin-left:10px;font-size:12px;"></span>
                        </div>
                    </td>
                </tr>
                <tr class="smzm-aws-row" style="<?php echo $is_aws ? '' : 'display:none;'; ?>">
                    <th scope="row"><label for="smzm_api_url">AWS API Gateway Base URL</label></th>
                    <td>
                        <input id="smzm_api_url" type="text" class="regular-text code"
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
            </table>
            <?php submit_button( 'Save Members Portal Settings' ); ?>
        </form>
    </div>

    <script>
    (function() {
        /* Clean up any old legacy service worker if a prior version was visited */
        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.getRegistrations().then(function(regs) {
                regs.forEach(function(r) {
                    var s = (r.active && r.active.scriptURL) || '';
                    if (s.indexOf('smeazy_members_sw') !== -1) r.unregister();
                });
            }).catch(function(){});
        }

        var sel = document.getElementById('smzm_provider');
        if (sel) {
            function syncRows() {
                var isAws = sel.value === 'aws';
                document.querySelectorAll('.smzm-supa-row').forEach(function(r) { r.style.display = isAws ? 'none' : ''; });
                document.querySelectorAll('.smzm-aws-row').forEach(function(r) { r.style.display = isAws ? '' : 'none'; });
            }
            sel.addEventListener('change', syncRows);
            syncRows();
        }

        var btn = document.getElementById('smzm_test_btn');
        if (btn) {
            btn.addEventListener('click', async function() {
                var urlEl = document.getElementById('smzm_supa_url');
                var keyEl = document.getElementById('smzm_supa_key');
                var out = document.getElementById('smzm_test_result');
                var raw = (urlEl.value || '').trim();
                var dash = raw.match(/^https?:\/\/supabase\.com\/dashboard\/project\/([a-z0-9-]+)/i);
                var url = (dash ? 'https://' + dash[1].toLowerCase() + '.supabase.co' : raw).replace(/\/(rest|auth|functions)\/v1.*$/i, '').replace(/\/+$/, '');
                var key = (keyEl.value || '').trim();
                if (!url || !key) {
                    out.style.color = '#b91c1c';
                    out.textContent = 'Enter both the 2nd Supabase URL and Anon/Publishable Key first.';
                    return;
                }
                urlEl.value = url;
                out.style.color = '#334155';
                out.textContent = 'Testing Supabase Auth endpoint...';
                try {
                    var res = await fetch(url + '/auth/v1/settings', {
                        headers: { 'apikey': key }
                    });
                    if (!res.ok) {
                        throw new Error('HTTP ' + res.status + ' — Verify your 2nd Supabase Project URL and Key.');
                    }
                    out.style.color = '#047857';
                    out.textContent = 'Connected to 2nd Supabase Auth successfully. Click Save Members Portal Settings.';
                } catch (err) {
                    out.style.color = '#b91c1c';
                    out.textContent = 'Connection failed: ' + (err && err.message ? err.message : String(err));
                }
            });
        }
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
function smeazy_members_portal_action_links( $links ) {
    $url = admin_url( 'options-general.php?page=smeazy-members-portal' );
    array_unshift( $links, '<a href="' . esc_url( $url ) . '">Settings</a>' );
    return $links;
}
add_filter( 'plugin_action_links_' . plugin_basename( __FILE__ ), 'smeazy_members_portal_action_links' );

/**
 * Compute a content-based cache-busting version string for a plugin asset so
 * browser, WordPress, and HostAfrica/LiteSpeed caches immediately pick up updated bundles.
 *
 * @param string $relative_path Path relative to the plugin root.
 * @return string
 */
function smeazy_members_portal_asset_version( $relative_path ) {
    $full_path = plugin_dir_path( __FILE__ ) . ltrim( $relative_path, '/' );
    if ( file_exists( $full_path ) ) {
        $hash = md5_file( $full_path );
        if ( false !== $hash ) {
            return SMEAZY_MEMBERS_PORTAL_VERSION . '-' . substr( $hash, 0, 10 );
        }
        $mtime = filemtime( $full_path );
        if ( false !== $mtime ) {
            return SMEAZY_MEMBERS_PORTAL_VERSION . '-' . (string) $mtime;
        }
    }
    return SMEAZY_MEMBERS_PORTAL_VERSION;
}

/**
 * Ensure the ES module bundle loads with type="module" cleanly on WordPress 6.x & 7.2
 * and is excluded from JS minifiers/combiners that can serve stale cached copies.
 *
 * @param string $tag    Script HTML tag.
 * @param string $handle Enqueued script handle.
 * @param string $src    Script source URL.
 * @return string
 */
function smeazy_members_portal_script_type( $tag, $handle, $src ) {
    if ( 'smeazy-members-portal-js' === $handle ) {
        return '<script type="module" data-no-optimize="1" data-cfasync="false" src="' . esc_url( $src ) . '" id="smeazy-members-portal-js-module"></script>' . "\n";
    }
    return $tag;
}
add_filter( 'script_loader_tag', 'smeazy_members_portal_script_type', 10, 3 );

/**
 * Register frontend bundle (enqueued strictly when [smeazy_members_portal] renders).
 */
function smeazy_members_portal_register_assets() {
    $asset_url = plugin_dir_url( __FILE__ ) . 'assets/';
    wp_register_script(
        'smeazy-members-portal-js',
        $asset_url . 'member-portal.js',
        array(),
        smeazy_members_portal_asset_version( 'assets/member-portal.js' ),
        true
    );
}
add_action( 'wp_enqueue_scripts', 'smeazy_members_portal_register_assets' );

/**
 * Shortcode: [smeazy_members_portal]
 * Renders inside an isolated Shadow DOM host — zero iframes, zero template_redirect hijacking,
 * zero root service workers, 100% compatible with WordPress 7.2 and shared cPanel/HostAfrica hosting.
 *
 * @return string
 */
function smeazy_members_portal_shortcode() {
    $opts      = smeazy_members_portal_get_settings();
    $clean_url = smeazy_members_portal_normalize_url( $opts['supabase_url'] );

    $configured = ( 'supabase' === $opts['provider'] )
        ? ( '' !== $clean_url && '' !== $opts['supabase_anon_key'] )
        : '' !== $opts['api_base_url'];

    if ( ! $configured ) {
        if ( current_user_can( 'manage_options' ) ) {
            return '<div style="padding:16px 20px;border:1px solid #d97706;background:#fffbeb;border-radius:8px;color:#92400e;font-size:14px;">'
                . '<strong>SMEazy Members Portal is not configured.</strong> Open <a href="' . esc_url( admin_url( 'options-general.php?page=smeazy-members-portal' ) ) . '">Settings &rarr; SMEazy Members Portal</a> to enter your 2nd Supabase Project URL and Key.'
                . '</div>';
        }
        return '<div style="padding:20px;border:1px solid #e2e8f0;border-radius:8px;background:#f8fafc;color:#475569;text-align:center;">The Members Portal is currently being set up. Please check back shortly.</div>';
    }

    wp_enqueue_script( 'smeazy-members-portal-js' );

    $asset_url = plugin_dir_url( __FILE__ ) . 'assets/';
    $css_url   = $asset_url . 'member-portal.css?ver=' . rawurlencode( smeazy_members_portal_asset_version( 'assets/member-portal.css' ) );

    $runtime_config = array(
        'provider'         => $opts['provider'],
        'supabaseUrl'      => $clean_url,
        'supabaseAnonKey'  => $opts['supabase_anon_key'],
        'apiBaseUrl'       => $opts['api_base_url'],
        'region'           => $opts['aws_region'],
        'userPoolClientId' => $opts['cognito_client_id'],
        'clubName'         => $opts['club_name'],
        'accentColor'      => $opts['accent_color'],
        'embedded'         => true,
    );

    return sprintf(
        '<div class="smeazy-members-portal-host" style="max-width:960px;margin:24px auto;" data-smzm-host="1" data-smzm-css="%s" data-smzm-config="%s"></div>',
        esc_url( $css_url ),
        esc_attr( (string) wp_json_encode( $runtime_config ) )
    );
}
add_shortcode( 'smeazy_members_portal', 'smeazy_members_portal_shortcode' );
