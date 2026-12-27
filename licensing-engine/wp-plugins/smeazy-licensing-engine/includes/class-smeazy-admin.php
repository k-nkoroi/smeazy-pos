<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * WP-Admin management console for SMEazy Licensing Engine:
 * - Customers & Beta Provisioning (create customer, provision license with custom past activation date + live preview)
 * - Licenses table (search, adjust dates with reason, suspend/unsuspend, manual renew, re-bind)
 * - Orders table (one-click Approve Payment for manual orders)
 * - Audit Log
 * - 7-tab Settings & Encrypted Secrets Vault
 */
class Smeazy_Lic_Admin {
    public static function init() {
        add_action( 'admin_menu', array( __CLASS__, 'register_menus' ) );
        add_action( 'admin_init', array( __CLASS__, 'handle_post_actions' ) );
    }

    public static function register_menus() {
        add_menu_page(
            'SMEazy Licensing',
            'SMEazy Licensing',
            'manage_options',
            'smeazy-licensing',
            array( __CLASS__, 'render_licenses_page' ),
            'dashicons-shield-alt',
            56
        );
        add_submenu_page( 'smeazy-licensing', 'Licenses', 'Licenses', 'manage_options', 'smeazy-licensing', array( __CLASS__, 'render_licenses_page' ) );
        add_submenu_page( 'smeazy-licensing', 'Customers & Provisioning', 'Customers & Provisioning', 'manage_options', 'smeazy-lic-provision', array( __CLASS__, 'render_provision_page' ) );
        add_submenu_page( 'smeazy-licensing', 'Orders', 'Orders', 'manage_options', 'smeazy-lic-orders', array( __CLASS__, 'render_orders_page' ) );
        add_submenu_page( 'smeazy-licensing', 'Audit Log', 'Audit Log', 'manage_options', 'smeazy-lic-audit', array( __CLASS__, 'render_audit_page' ) );
        add_submenu_page( 'smeazy-licensing', 'Settings', 'Settings', 'manage_options', 'smeazy-lic-settings', array( __CLASS__, 'render_settings_page' ) );
    }

    private static function redirect_notice( $page, $type, $msg, $extra = array() ) {
        $args = array_merge(
            array(
                'page'             => $page,
                'smeazy_msg_type'  => $type,
                'smeazy_msg'       => rawurlencode( $msg ),
            ),
            $extra
        );
        wp_safe_redirect( add_query_arg( $args, admin_url( 'admin.php' ) ) );
        exit;
    }

    private static function render_notice() {
        if ( empty( $_GET['smeazy_msg'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
            return;
        }
        $type = isset( $_GET['smeazy_msg_type'] ) && 'error' === $_GET['smeazy_msg_type'] ? 'notice-error' : 'notice-success'; // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $msg  = sanitize_text_field( wp_unslash( rawurldecode( (string) $_GET['smeazy_msg'] ) ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        echo '<div class="notice ' . esc_attr( $type ) . ' is-dismissible"><p>' . esc_html( $msg ) . '</p></div>';
    }

    public static function handle_post_actions() {
        if ( empty( $_POST['smeazy_lic_action'] ) || ! current_user_can( 'manage_options' ) ) {
            return;
        }
        $action = sanitize_key( (string) wp_unslash( $_POST['smeazy_lic_action'] ) );
        check_admin_referer( 'smeazy_lic_' . $action );

        switch ( $action ) {
            case 'create_customer':
                $email = sanitize_email( (string) wp_unslash( $_POST['email'] ?? '' ) );
                $name  = sanitize_text_field( (string) wp_unslash( $_POST['full_name'] ?? '' ) );
                $phone = sanitize_text_field( (string) wp_unslash( $_POST['phone'] ?? '' ) );
                $label = sanitize_text_field( (string) wp_unslash( $_POST['company_label'] ?? '' ) );
                $pass  = trim( (string) wp_unslash( $_POST['temp_password'] ?? '' ) );
                $send  = ! empty( $_POST['send_reset_link'] );

                if ( '' === $email || ! is_email( $email ) ) {
                    self::redirect_notice( 'smeazy-lic-provision', 'error', 'Enter a valid customer email address.' );
                }
                if ( email_exists( $email ) ) {
                    self::redirect_notice( 'smeazy-lic-provision', 'error', 'A user account with that email already exists.' );
                }
                $username = sanitize_user( current( explode( '@', $email ) ), true );
                if ( username_exists( $username ) ) {
                    $username .= '_' . strtolower( wp_generate_password( 4, false, false ) );
                }
                $uid = wp_create_user( $username, '' !== $pass ? $pass : wp_generate_password( 20, true, true ), $email );
                if ( is_wp_error( $uid ) ) {
                    self::redirect_notice( 'smeazy-lic-provision', 'error', $uid->get_error_message() );
                }
                wp_update_user( array(
                    'ID'           => $uid,
                    'display_name' => '' !== $name ? $name : $username,
                    'role'         => 'smeazy_customer',
                ) );
                update_user_meta( $uid, '_smeazy_phone', $phone );
                update_user_meta( $uid, '_smeazy_company_label', $label );

                if ( $send ) {
                    $u   = get_userdata( $uid );
                    $key = get_password_reset_key( $u );
                    if ( ! is_wp_error( $key ) ) {
                        $reset_url = network_site_url( 'wp-login.php?action=rp&key=' . rawurlencode( $key ) . '&login=' . rawurlencode( $u->user_login ), 'login' );
                        wp_mail(
                            $email,
                            'Set Up Your SMEazy Digital Solutions Account',
                            "Hello {$name},\n\nYour SMEazy account has been created.\nSet your password here: {$reset_url}\n\nSupport: " . Smeazy_Lic_Vault::get( 'support_email' )
                        );
                    }
                }
                self::redirect_notice( 'smeazy-lic-provision', 'success', 'Customer account created (User #' . $uid . '). You can now provision a license below.', array( 'selected_user' => $uid ) );
                break;

            case 'provision_license':
                $res = Smeazy_Lic_Licenses::admin_provision_license(
                    array(
                        'user_id'                    => (int) ( $_POST['user_id'] ?? 0 ),
                        'product_id'                 => (int) ( $_POST['product_id'] ?? 0 ),
                        'product_slug'               => sanitize_title( (string) wp_unslash( $_POST['product_slug'] ?? 'smeazy-pos' ) ),
                        'plan_code'                  => sanitize_text_field( (string) wp_unslash( $_POST['plan_code'] ?? '' ) ),
                        'provision_type'             => sanitize_text_field( (string) wp_unslash( $_POST['provision_type'] ?? 'BETA_MIGRATION' ) ),
                        'payment_ref'                => sanitize_text_field( (string) wp_unslash( $_POST['payment_ref'] ?? '' ) ),
                        'amount_kes'                 => (float) ( $_POST['amount_kes'] ?? 0 ),
                        'cycle_code'                 => sanitize_key( (string) wp_unslash( $_POST['cycle_code'] ?? 'annual' ) ),
                        'use_custom_activation_date' => ! empty( $_POST['use_custom_activation_date'] ),
                        'custom_activation_date'     => sanitize_text_field( (string) wp_unslash( $_POST['custom_activation_date'] ?? '' ) ),
                        'notes'                      => sanitize_textarea_field( (string) wp_unslash( $_POST['notes'] ?? '' ) ),
                        'send_email'                 => ! empty( $_POST['send_email'] ),
                    ),
                    get_current_user_id()
                );
                if ( is_wp_error( $res ) ) {
                    self::redirect_notice( 'smeazy-lic-provision', 'error', $res->get_error_message() );
                }
                self::redirect_notice(
                    'smeazy-lic-provision',
                    'success',
                    'Provisioned License Key: ' . $res['license_key_plain'] . ' (Status: ' . $res['lifecycle']['portal_status'] . '). Added to customer My Purchases.'
                );
                break;

            case 'approve_order':
                $oid = sanitize_text_field( (string) wp_unslash( $_POST['order_id'] ?? '' ) );
                $res = Smeazy_Lic_Licenses::fulfill_verified_order( $oid, get_current_user_id(), 'Approved via WP Admin' );
                if ( is_wp_error( $res ) ) {
                    self::redirect_notice( 'smeazy-lic-orders', 'error', $res->get_error_message() );
                }
                $key_note = ! empty( $res['license_key_plain'] ) ? ' Key minted: ' . $res['license_key_plain'] : ' License renewed.';
                self::redirect_notice( 'smeazy-lic-orders', 'success', 'Order verified and customer notified.' . $key_note );
                break;

            case 'adjust_dates':
                $res = Smeazy_Lic_Licenses::admin_adjust_dates(
                    sanitize_text_field( (string) wp_unslash( $_POST['license_id'] ?? '' ) ),
                    sanitize_text_field( (string) wp_unslash( $_POST['activated_at'] ?? '' ) ),
                    sanitize_text_field( (string) wp_unslash( $_POST['renewal_at'] ?? '' ) ),
                    ! empty( $_POST['activation_date_locked'] ),
                    sanitize_textarea_field( (string) wp_unslash( $_POST['reason'] ?? '' ) ),
                    get_current_user_id()
                );
                if ( is_wp_error( $res ) ) {
                    self::redirect_notice( 'smeazy-licensing', 'error', $res->get_error_message() );
                }
                self::redirect_notice( 'smeazy-licensing', 'success', 'License dates updated (cert_version incremented and queued for Cloudflare backup).' );
                break;

            case 'toggle_suspend':
                $lid = sanitize_text_field( (string) wp_unslash( $_POST['license_id'] ?? '' ) );
                $sus = ! empty( $_POST['suspend'] );
                $res = Smeazy_Lic_Licenses::admin_set_suspended( $lid, $sus, 'Admin toggle', get_current_user_id() );
                if ( is_wp_error( $res ) ) {
                    self::redirect_notice( 'smeazy-licensing', 'error', $res->get_error_message() );
                }
                self::redirect_notice( 'smeazy-licensing', 'success', $sus ? 'License suspended.' : 'License restored.' );
                break;

            case 'admin_rebind':
                $lid = sanitize_text_field( (string) wp_unslash( $_POST['license_id'] ?? '' ) );
                $res = Smeazy_Lic_Licenses::rebind_hardware( $lid, get_current_user_id(), true );
                if ( is_wp_error( $res ) ) {
                    self::redirect_notice( 'smeazy-licensing', 'error', $res->get_error_message() );
                }
                self::redirect_notice( 'smeazy-licensing', 'success', 'Hardware binding cleared; original activation/renewal dates preserved.' );
                break;

            case 'generate_keypair':
                $kp = Smeazy_Lic_Crypto::generate_ed25519_keypair();
                if ( is_wp_error( $kp ) ) {
                    self::redirect_notice( 'smeazy-lic-settings', 'error', $kp->get_error_message(), array( 'tab' => 'crypto' ) );
                }
                Smeazy_Lic_Vault::set_secret( 'ed25519_secret_b64', $kp['secret_b64'] );
                Smeazy_Lic_Vault::update( array( 'ed25519_public_b64' => $kp['public_b64'] ) );
                self::redirect_notice( 'smeazy-lic-settings', 'success', 'New Ed25519 signing keypair generated and private key encrypted in vault. Copy the Public Key into your POS release build.', array( 'tab' => 'crypto' ) );
                break;

            case 'save_settings':
                $tab = sanitize_key( (string) wp_unslash( $_POST['settings_tab'] ?? 'general' ) );
                self::save_settings_tab( $tab );
                self::redirect_notice( 'smeazy-lic-settings', 'success', 'Settings saved.', array( 'tab' => $tab ) );
                break;

            case 'publish_agreement':
                $ver   = sanitize_text_field( (string) wp_unslash( $_POST['version_code'] ?? '' ) );
                $title = sanitize_text_field( (string) wp_unslash( $_POST['title'] ?? '' ) );
                $text  = trim( (string) wp_unslash( $_POST['canonical_text'] ?? '' ) );
                if ( '' === $ver || '' === $text ) {
                    self::redirect_notice( 'smeazy-lic-settings', 'error', 'Version code and agreement text are required.', array( 'tab' => 'agreements' ) );
                }
                global $wpdb;
                $tbl = Smeazy_Lic_DB::table( 'agreement_versions' );
                $wpdb->query( "UPDATE {$tbl} SET is_active = 0" ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
                $row = array(
                    'version_code'   => $ver,
                    'title'          => '' !== $title ? $title : 'SMEazy Terms of Use (' . $ver . ')',
                    'content_sha256' => hash( 'sha256', $text ),
                    'canonical_text' => $text,
                    'is_active'      => 1,
                    'published_at'   => gmdate( 'Y-m-d H:i:s' ),
                );
                $wpdb->replace( $tbl, $row );
                Smeazy_Lic_Backup::enqueue( 'AGREEMENT_PUBLISHED', array( 'agreement' => $row ) );
                Smeazy_Lic_Backup::flush_best_effort( 5 );
                self::redirect_notice( 'smeazy-lic-settings', 'success', 'Published Terms version ' . $ver . ' (SHA-256 locked).', array( 'tab' => 'agreements' ) );
                break;

            case 'backup_action':
                $op = sanitize_key( (string) wp_unslash( $_POST['backup_op'] ?? 'flush' ) );
                if ( 'snapshot' === $op ) {
                    $res = Smeazy_Lic_Backup::push_daily_snapshot();
                    if ( is_wp_error( $res ) ) {
                        self::redirect_notice( 'smeazy-lic-settings', 'error', $res->get_error_message(), array( 'tab' => 'backup' ) );
                    }
                    self::redirect_notice( 'smeazy-lic-settings', 'success', 'Snapshot ' . $res['snapshot_id'] . ' uploaded (' . $res['byte_size'] . ' bytes).', array( 'tab' => 'backup' ) );
                }
                $r = Smeazy_Lic_Backup::flush_pending( 100 );
                self::redirect_notice( 'smeazy-lic-settings', 'success', sprintf( 'Outbox flushed: %d attempted, %d synced, %d failed.', $r['attempted'], $r['synced'], $r['failed'] ), array( 'tab' => 'backup' ) );
                break;
        }
    }

    private static function save_settings_tab( $tab ) {
        if ( 'general' === $tab ) {
            Smeazy_Lic_Vault::update( array(
                'licensor_name'          => sanitize_text_field( (string) wp_unslash( $_POST['licensor_name'] ?? '' ) ),
                'brand_name'             => sanitize_text_field( (string) wp_unslash( $_POST['brand_name'] ?? '' ) ),
                'portal_url'             => esc_url_raw( (string) wp_unslash( $_POST['portal_url'] ?? '' ) ),
                'support_email'          => sanitize_email( (string) wp_unslash( $_POST['support_email'] ?? '' ) ),
                'support_phones'         => sanitize_text_field( (string) wp_unslash( $_POST['support_phones'] ?? '' ) ),
                'default_grace_hours'    => max( 1, (int) ( $_POST['default_grace_hours'] ?? 48 ) ),
                'default_key_prefix'     => strtoupper( preg_replace( '/[^A-Z0-9]/', '', (string) wp_unslash( $_POST['default_key_prefix'] ?? 'SMZ' ) ) ),
                'rebind_cooldown_days'   => max( 1, (int) ( $_POST['rebind_cooldown_days'] ?? 30 ) ),
                'rate_limit_activate'    => max( 5, (int) ( $_POST['rate_limit_activate'] ?? 20 ) ),
                'my_purchases_page_id'   => (int) ( $_POST['my_purchases_page_id'] ?? 0 ),
                'checkout_page_id'       => (int) ( $_POST['checkout_page_id'] ?? 0 ),
                'auth_page_id'           => (int) ( $_POST['auth_page_id'] ?? 0 ),
                'downloads_page_id'      => (int) ( $_POST['downloads_page_id'] ?? 0 ),
            ) );
        } elseif ( 'gateways' === $tab ) {
            Smeazy_Lic_Vault::update( array(
                'paystack_enabled'    => ! empty( $_POST['paystack_enabled'] ) ? 1 : 0,
                'paystack_env'        => 'live' === ( $_POST['paystack_env'] ?? '' ) ? 'live' : 'sandbox',
                'paystack_channels'   => sanitize_text_field( (string) wp_unslash( $_POST['paystack_channels'] ?? 'card,mobile_money,bank' ) ),
                'pesapal_enabled'     => ! empty( $_POST['pesapal_enabled'] ) ? 1 : 0,
                'pesapal_env'         => 'live' === ( $_POST['pesapal_env'] ?? '' ) ? 'live' : 'sandbox',
                'pesapal_ipn_id'      => sanitize_text_field( (string) wp_unslash( $_POST['pesapal_ipn_id'] ?? '' ) ),
                'daraja_enabled'      => ! empty( $_POST['daraja_enabled'] ) ? 1 : 0,
                'daraja_env'          => 'live' === ( $_POST['daraja_env'] ?? '' ) ? 'live' : 'sandbox',
                'daraja_shortcode'    => sanitize_text_field( (string) wp_unslash( $_POST['daraja_shortcode'] ?? '' ) ),
                'daraja_type'         => 'till' === ( $_POST['daraja_type'] ?? '' ) ? 'till' : 'paybill',
                'manual_enabled'      => ! empty( $_POST['manual_enabled'] ) ? 1 : 0,
                'manual_instructions' => sanitize_textarea_field( (string) wp_unslash( $_POST['manual_instructions'] ?? '' ) ),
            ) );
            foreach ( array(
                'paystack_test_public_key',
                'paystack_test_secret_key',
                'paystack_live_public_key',
                'paystack_live_secret_key',
                'pesapal_key',
                'pesapal_secret',
                'daraja_key',
                'daraja_secret',
                'daraja_passkey',
            ) as $sk ) {
                if ( ! empty( $_POST[ $sk ] ) ) {
                    Smeazy_Lic_Vault::set_secret( $sk, trim( (string) wp_unslash( $_POST[ $sk ] ) ) );
                }
            }
        } elseif ( 'backup' === $tab ) {
            Smeazy_Lic_Vault::update( array(
                'backup_enabled'    => ! empty( $_POST['backup_enabled'] ) ? 1 : 0,
                'backup_worker_url' => esc_url_raw( (string) wp_unslash( $_POST['backup_worker_url'] ?? '' ) ),
                'backup_r2_enabled' => ! empty( $_POST['backup_r2_enabled'] ) ? 1 : 0,
            ) );
            if ( ! empty( $_POST['backup_hmac_secret'] ) ) {
                Smeazy_Lic_Vault::set_secret( 'backup_hmac_secret', trim( (string) wp_unslash( $_POST['backup_hmac_secret'] ) ) );
            }
        } elseif ( 'email' === $tab ) {
            Smeazy_Lic_Vault::update( array(
                'mail_from_name'  => sanitize_text_field( (string) wp_unslash( $_POST['mail_from_name'] ?? '' ) ),
                'mail_from_email' => sanitize_email( (string) wp_unslash( $_POST['mail_from_email'] ?? '' ) ),
                'mail_reply_to'   => sanitize_email( (string) wp_unslash( $_POST['mail_reply_to'] ?? '' ) ),
            ) );
            if ( isset( $_POST['tpl'] ) && is_array( $_POST['tpl'] ) ) {
                $clean_tpl = array();
                foreach ( array_keys( Smeazy_Lic_Mailer::default_templates() ) as $k ) {
                    if ( isset( $_POST['tpl'][ $k ] ) && is_array( $_POST['tpl'][ $k ] ) ) {
                        $clean_tpl[ $k ] = array(
                            'subject' => sanitize_text_field( (string) wp_unslash( $_POST['tpl'][ $k ]['subject'] ?? '' ) ),
                            'body'    => sanitize_textarea_field( (string) wp_unslash( $_POST['tpl'][ $k ]['body'] ?? '' ) ),
                        );
                    }
                }
                update_option( 'smeazy_lic_email_templates', $clean_tpl, false );
            }
        }
    }

    public static function render_licenses_page() {
        global $wpdb;
        $search = isset( $_GET['s'] ) ? sanitize_text_field( wp_unslash( (string) $_GET['s'] ) ) : ''; // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $t_lic  = Smeazy_Lic_DB::table( 'licenses' );
        $where  = '';
        if ( '' !== $search ) {
            $like  = '%' . $wpdb->esc_like( $search ) . '%';
            $where = $wpdb->prepare( 'WHERE license_key_masked LIKE %s OR product_slug LIKE %s OR anon_company_id LIKE %s OR provision_type LIKE %s', $like, $like, $like, $like );
        }
        $rows = $wpdb->get_results( "SELECT * FROM {$t_lic} {$where} ORDER BY created_at DESC LIMIT 100", ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
        ?>
        <div class="wrap">
            <h1>SMEazy Licenses <a href="<?php echo esc_url( admin_url( 'admin.php?page=smeazy-lic-provision' ) ); ?>" class="page-title-action">Provision / Beta License</a></h1>
            <?php self::render_notice(); ?>
            <form method="get" style="margin:12px 0;">
                <input type="hidden" name="page" value="smeazy-licensing" />
                <input type="search" name="s" value="<?php echo esc_attr( $search ); ?>" placeholder="Search key, product, company ID..." class="regular-text" />
                <button class="button">Filter</button>
            </form>
            <table class="widefat striped">
                <thead>
                    <tr>
                        <th>License Key</th>
                        <th>Customer</th>
                        <th>Product / Source</th>
                        <th>Status</th>
                        <th>Activation &amp; Renewal (UTC)</th>
                        <th>Binding</th>
                        <th>Actions</th>
                    </tr>
                </thead>
                <tbody>
                    <?php if ( empty( $rows ) ) : ?>
                        <tr><td colspan="7">No licenses issued yet.</td></tr>
                    <?php else : ?>
                        <?php foreach ( $rows as $r ) :
                            $u  = get_userdata( (int) $r['user_id'] );
                            $lc = Smeazy_Lic_Licenses::compute_lifecycle( $r );
                            ?>
                            <tr>
                                <td>
                                    <strong><code><?php echo esc_html( $r['license_key_masked'] ); ?></code></strong><br>
                                    <small>v<?php echo (int) $r['cert_version']; ?> &middot; <?php echo esc_html( $r['plan_code'] ); ?></small>
                                </td>
                                <td>
                                    <?php echo $u ? esc_html( $u->display_name . ' (' . $u->user_email . ')' ) : 'User #' . (int) $r['user_id']; ?>
                                </td>
                                <td>
                                    <?php echo esc_html( $r['product_slug'] ); ?><br>
                                    <small><?php echo esc_html( $r['provision_type'] ); ?></small>
                                </td>
                                <td>
                                    <strong><?php echo esc_html( $lc['portal_status'] ); ?></strong>
                                    <br><small><?php echo esc_html( strtoupper( (string) $lc['cycle_code'] ) ); ?></small>
                                    <?php if ( $lc['activation_locked'] ) : ?><br><small>Activation Locked</small><?php endif; ?>
                                    <?php if ( $lc['awaiting_bind'] && ! empty( $lc['activated_at'] ) ) : ?><br><small>Awaiting First Bind</small><?php endif; ?>
                                </td>
                                <td>
                                    Act: <?php echo esc_html( $lc['activated_at'] ? $lc['activated_at'] : 'Pending' ); ?><br>
                                    Ren: <?php echo ! empty( $lc['is_lifetime'] ) ? '<strong>Never Expires (Lifetime)</strong>' : esc_html( $lc['renewal_at'] ? $lc['renewal_at'] : '—' ); ?>
                                </td>
                                <td>
                                    <?php echo ! empty( $r['anon_company_id'] ) ? '<code>' . esc_html( $r['anon_company_id'] ) . '</code>' : '<em>Unbound</em>'; ?>
                                </td>
                                <td>
                                    <form method="post" style="display:inline;">
                                        <?php wp_nonce_field( 'smeazy_lic_toggle_suspend' ); ?>
                                        <input type="hidden" name="smeazy_lic_action" value="toggle_suspend" />
                                        <input type="hidden" name="license_id" value="<?php echo esc_attr( $r['id'] ); ?>" />
                                        <input type="hidden" name="suspend" value="<?php echo 'SUSPENDED' === $r['status'] ? '0' : '1'; ?>" />
                                        <button class="button button-small"><?php echo 'SUSPENDED' === $r['status'] ? 'Unsuspend' : 'Suspend'; ?></button>
                                    </form>
                                    <?php if ( ! empty( $r['company_hash'] ) ) : ?>
                                        <form method="post" style="display:inline;">
                                            <?php wp_nonce_field( 'smeazy_lic_admin_rebind' ); ?>
                                            <input type="hidden" name="smeazy_lic_action" value="admin_rebind" />
                                            <input type="hidden" name="license_id" value="<?php echo esc_attr( $r['id'] ); ?>" />
                                            <button class="button button-small" onclick="return confirm('Clear company binding so customer can activate on replacement hardware?');">Re-bind</button>
                                        </form>
                                    <?php endif; ?>
                                    <details style="margin-top:6px;">
                                        <summary style="cursor:pointer;font-size:12px;">Adjust Dates</summary>
                                        <form method="post" style="margin-top:6px;padding:8px;background:#f8fafc;border:1px solid #cbd5e1;">
                                            <?php wp_nonce_field( 'smeazy_lic_adjust_dates' ); ?>
                                            <input type="hidden" name="smeazy_lic_action" value="adjust_dates" />
                                            <input type="hidden" name="license_id" value="<?php echo esc_attr( $r['id'] ); ?>" />
                                            <label style="display:block;font-size:11px;">Activated (UTC ISO):<br>
                                                <input type="text" name="activated_at" value="<?php echo esc_attr( (string) $lc['activated_at'] ); ?>" placeholder="2026-03-15T00:00:00Z" style="width:100%;" />
                                            </label>
                                            <label style="display:block;font-size:11px;margin-top:4px;">Renewal (optional, auto +12m if blank):<br>
                                                <input type="text" name="renewal_at" value="<?php echo esc_attr( (string) $lc['renewal_at'] ); ?>" placeholder="2027-03-15T00:00:00Z" style="width:100%;" />
                                            </label>
                                            <label style="display:block;font-size:11px;margin-top:4px;">
                                                <input type="checkbox" name="activation_date_locked" value="1" <?php checked( 1, (int) $r['activation_date_locked'] ); ?> /> Lock activation date
                                            </label>
                                            <label style="display:block;font-size:11px;margin-top:4px;">Reason (required):<br>
                                                <input type="text" name="reason" required style="width:100%;" placeholder="Beta migration date correction" />
                                            </label>
                                            <button class="button button-primary button-small" style="margin-top:6px;">Save Dates</button>
                                        </form>
                                    </details>
                                </td>
                            </tr>
                        <?php endforeach; ?>
                    <?php endif; ?>
                </tbody>
            </table>
        </div>
        <?php
    }

    public static function render_provision_page() {
        $users         = get_users( array( 'orderby' => 'ID', 'order' => 'DESC', 'number' => 250 ) );
        $products      = get_posts( array( 'post_type' => 'smeazy_product', 'post_status' => 'publish', 'numberposts' => 100 ) );
        $selected_user = isset( $_GET['selected_user'] ) ? (int) $_GET['selected_user'] : 0; // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $grace_hours   = (int) Smeazy_Lic_Vault::get( 'default_grace_hours', 48 );
        ?>
        <div class="wrap">
            <h1>Customers &amp; Beta License Provisioning</h1>
            <?php self::render_notice(); ?>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:24px;margin-top:16px;">
                <div style="background:#fff;border:1px solid #cbd5e1;border-radius:8px;padding:20px;">
                    <h2 style="margin-top:0;">1. Create Customer Account</h2>
                    <p class="description">Creates a customer account scoped to My Purchases and downloads (no WP Admin clutter).</p>
                    <form method="post">
                        <?php wp_nonce_field( 'smeazy_lic_create_customer' ); ?>
                        <input type="hidden" name="smeazy_lic_action" value="create_customer" />
                        <table class="form-table">
                            <tr><th><label for="sc_name">Full Name</label></th><td><input id="sc_name" name="full_name" type="text" class="regular-text" required /></td></tr>
                            <tr><th><label for="sc_email">Email</label></th><td><input id="sc_email" name="email" type="email" class="regular-text" required /></td></tr>
                            <tr><th><label for="sc_phone">Phone (optional)</label></th><td><input id="sc_phone" name="phone" type="text" class="regular-text" placeholder="2547XXXXXXXX" /></td></tr>
                            <tr><th><label for="sc_company">Venue / Company Note</label></th><td><input id="sc_company" name="company_label" type="text" class="regular-text" placeholder="Internal note only (not synced to POS)" /></td></tr>
                            <tr><th><label for="sc_pass">Temp Password (optional)</label></th><td><input id="sc_pass" name="temp_password" type="text" class="regular-text" placeholder="Leave blank to auto-generate" /></td></tr>
                            <tr><th>Password Email</th><td><label><input type="checkbox" name="send_reset_link" value="1" checked /> Email password-setup link to customer</label></td></tr>
                        </table>
                        <p><button class="button button-primary">Create Customer Account</button></p>
                    </form>
                </div>

                <div style="background:#fff;border:1px solid #cbd5e1;border-radius:8px;padding:20px;">
                    <h2 style="margin-top:0;">2. Provision Product License (Supports Backdated Beta Dates)</h2>
                    <p class="description">Creates a verified order &amp; License Number under the user's <strong>My Purchases</strong> page. Past activation dates stay locked when the beta install binds.</p>
                    <form method="post" id="smeazy-provision-form">
                        <?php wp_nonce_field( 'smeazy_lic_provision_license' ); ?>
                        <input type="hidden" name="smeazy_lic_action" value="provision_license" />
                        <table class="form-table">
                            <tr>
                                <th><label for="sp_user">Customer Account</label></th>
                                <td>
                                    <select id="sp_user" name="user_id" required style="width:100%;">
                                        <option value="">-- Select Customer --</option>
                                        <?php foreach ( $users as $u ) : ?>
                                            <option value="<?php echo (int) $u->ID; ?>" <?php selected( $selected_user, (int) $u->ID ); ?>>
                                                <?php echo esc_html( $u->display_name . ' <' . $u->user_email . '>' ); ?>
                                            </option>
                                        <?php endforeach; ?>
                                    </select>
                                </td>
                            </tr>
                            <tr>
                                <th><label for="sp_prod">Product</label></th>
                                <td>
                                    <?php if ( ! empty( $products ) ) : ?>
                                        <select id="sp_prod" name="product_id" style="width:100%;">
                                            <?php foreach ( $products as $p ) : ?>
                                                <option value="<?php echo (int) $p->ID; ?>"><?php echo esc_html( $p->post_title . ' (' . $p->post_name . ')' ); ?></option>
                                            <?php endforeach; ?>
                                        </select>
                                    <?php else : ?>
                                        <input type="hidden" name="product_id" value="0" />
                                        <input id="sp_prod" name="product_slug" type="text" value="smeazy-pos" class="regular-text" />
                                    <?php endif; ?>
                                </td>
                            </tr>
                            <tr>
                                <th><label for="sp_type">Provision Reason</label></th>
                                <td>
                                    <select id="sp_type" name="provision_type">
                                        <option value="BETA_MIGRATION">Beta Migration (Prior User)</option>
                                        <option value="MANUAL_SALE">Manual Sale / Bank Transfer</option>
                                        <option value="COMPLIMENTARY">Complimentary</option>
                                        <option value="PARTNER">Partner</option>
                                    </select>
                                </td>
                            </tr>
                            <tr><th><label for="sp_plan">Plan Code</label></th><td><input id="sp_plan" name="plan_code" type="text" value="SMEAZY_POS_STANDARD" class="regular-text" /></td></tr>
                            <tr><th><label for="sp_ref">Receipt Ref (optional)</label></th><td><input id="sp_ref" name="payment_ref" type="text" class="regular-text" placeholder="Auto-generated if blank" /></td></tr>
                            <tr><th><label for="sp_amt">Amount (KES)</label></th><td><input id="sp_amt" name="amount_kes" type="number" step="1" min="0" value="0" class="small-text" /></td></tr>
                            <tr>
                                <th><label for="sp_cycle_code">License Cycle</label></th>
                                <td>
                                    <select id="sp_cycle_code" name="cycle_code">
                                        <option value="monthly">Monthly (1 Month)</option>
                                        <option value="semiannual">6-Month (6 Months)</option>
                                        <option value="annual" selected>Annual (12 Months)</option>
                                        <option value="lifetime">Lifetime (Never Expires)</option>
                                    </select>
                                </td>
                            </tr>
                            <tr>
                                <th>Custom Activation Date</th>
                                <td>
                                    <label><input type="checkbox" id="sp_use_custom" name="use_custom_activation_date" value="1" /> Set custom activation date (supports past dates for beta users)</label>
                                    <div id="sp_custom_wrap" style="display:none;margin-top:8px;">
                                        <input type="datetime-local" id="sp_custom_date" name="custom_activation_date" />
                                        <div id="sp_preview_banner" style="margin-top:8px;padding:10px 12px;border-radius:6px;background:#f1f5f9;border:1px solid #cbd5e1;font-size:12px;"></div>
                                    </div>
                                </td>
                            </tr>
                            <tr><th><label for="sp_notes">Notes</label></th><td><textarea id="sp_notes" name="notes" rows="2" class="large-text"></textarea></td></tr>
                            <tr><th>Notify Customer</th><td><label><input type="checkbox" name="send_email" value="1" checked /> Email password setup link, License Number, Download URL &amp; renewal date</label></td></tr>
                        </table>
                        <p><button class="button button-primary">Provision License</button></p>
                    </form>
                </div>
            </div>
        </div>
        <script>
        (function(){
            var cb = document.getElementById('sp_use_custom');
            var wrap = document.getElementById('sp_custom_wrap');
            var dt = document.getElementById('sp_custom_date');
            var cyc = document.getElementById('sp_cycle_code');
            var banner = document.getElementById('sp_preview_banner');
            var graceHours = <?php echo (int) $grace_hours; ?>;
            var cycleMonthsMap = { monthly: 1, semiannual: 6, annual: 12, lifetime: 0 };
            function addCalendarMonths(d, m) {
                var y = d.getUTCFullYear();
                var mo = d.getUTCMonth() + m;
                var ty = y + Math.floor(mo / 12);
                var tm = ((mo % 12) + 12) % 12;
                var maxDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
                var day = Math.min(d.getUTCDate(), maxDay);
                return new Date(Date.UTC(ty, tm, day, d.getUTCHours(), d.getUTCMinutes(), 0));
            }
            function renderPreview() {
                if (!cb.checked || !dt.value) { banner.textContent = 'Select a date to preview activation, renewal, and current status.'; return; }
                var act = new Date(dt.value + 'Z');
                if (isNaN(act.getTime())) { return; }
                var code = cyc ? cyc.value : 'annual';
                if (code === 'lifetime') {
                    banner.style.background = '#ecfdf5';
                    banner.style.borderColor = '#6ee7b7';
                    banner.textContent = 'Preview: Activated ' + act.toISOString().slice(0,10) + ' -> Lifetime License (Never Expires · ACTIVE forever)';
                    return;
                }
                var months = cycleMonthsMap[code] || 12;
                var ren = addCalendarMonths(act, months);
                var grace = new Date(ren.getTime() + graceHours * 3600 * 1000);
                var now = new Date();
                var days = Math.ceil((ren.getTime() - now.getTime()) / 86400000);
                var state = now >= grace ? 'PAST GRACE — DISCONNECTED (prompts immediate renewal on bind)'
                    : (now >= ren ? 'EXPIRED_GRACE (48h countdown active)' : (days + ' days left — ACTIVE'));
                banner.style.background = now >= grace ? '#fef2f2' : (now >= ren ? '#fffbeb' : '#ecfdf5');
                banner.style.borderColor = now >= grace ? '#fca5a5' : (now >= ren ? '#fcd34d' : '#6ee7b7');
                banner.textContent = 'Preview: Activated ' + act.toISOString().slice(0,10) + ' -> Renewal ' + ren.toISOString().slice(0,10) + ' (' + state + ')';
            }
            cb.addEventListener('change', function(){ wrap.style.display = cb.checked ? 'block' : 'none'; renderPreview(); });
            dt.addEventListener('input', renderPreview);
            if (cyc) cyc.addEventListener('change', renderPreview);
        })();
        </script>
        <?php
    }

    public static function render_orders_page() {
        global $wpdb;
        $t_ord = Smeazy_Lic_DB::table( 'orders' );
        $rows  = $wpdb->get_results( "SELECT * FROM {$t_ord} ORDER BY created_at DESC LIMIT 100", ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
        ?>
        <div class="wrap">
            <h1>SMEazy Orders</h1>
            <?php self::render_notice(); ?>
            <table class="widefat striped" style="margin-top:16px;">
                <thead>
                    <tr>
                        <th>Reference</th>
                        <th>Customer</th>
                        <th>Type / Gateway</th>
                        <th>Amount</th>
                        <th>Status</th>
                        <th>Created (UTC)</th>
                        <th>Action</th>
                    </tr>
                </thead>
                <tbody>
                    <?php if ( empty( $rows ) ) : ?>
                        <tr><td colspan="7">No orders yet.</td></tr>
                    <?php else : ?>
                        <?php foreach ( $rows as $o ) :
                            $u = get_userdata( (int) $o['user_id'] );
                            ?>
                            <tr>
                                <td><code><?php echo esc_html( $o['payment_ref'] ); ?></code><br><small><?php echo esc_html( $o['notes'] ); ?></small></td>
                                <td><?php echo $u ? esc_html( $u->display_name . ' (' . $u->user_email . ')' ) : 'User #' . (int) $o['user_id']; ?></td>
                                <td><?php echo esc_html( $o['order_type'] . ' / ' . $o['payment_provider'] ); ?><br><small><?php echo esc_html( strtoupper( (string) ( $o['cycle_code'] ?? 'annual' ) ) ); ?><?php if ( (float) ( $o['discount_kes'] ?? 0 ) > 0 ) : ?> &middot; Discount KES <?php echo esc_html( number_format( (float) $o['discount_kes'], 0 ) ); ?><?php endif; ?></small></td>
                                <td><?php echo esc_html( $o['currency'] . ' ' . number_format( (float) $o['amount_kes'], 0 ) ); ?></td>
                                <td><strong><?php echo esc_html( $o['status'] ); ?></strong></td>
                                <td><?php echo esc_html( $o['created_at'] ); ?></td>
                                <td>
                                    <?php if ( 'PENDING' === $o['status'] ) : ?>
                                        <form method="post">
                                            <?php wp_nonce_field( 'smeazy_lic_approve_order' ); ?>
                                            <input type="hidden" name="smeazy_lic_action" value="approve_order" />
                                            <input type="hidden" name="order_id" value="<?php echo esc_attr( $o['id'] ); ?>" />
                                            <button class="button button-primary button-small" onclick="return confirm('Approve payment and issue/renew license now?');">Approve Payment</button>
                                        </form>
                                    <?php else : ?>
                                        <span class="description">Completed</span>
                                    <?php endif; ?>
                                </td>
                            </tr>
                        <?php endforeach; ?>
                    <?php endif; ?>
                </tbody>
            </table>
        </div>
        <?php
    }

    public static function render_audit_page() {
        global $wpdb;
        $t_ev = Smeazy_Lic_DB::table( 'license_events' );
        $rows = $wpdb->get_results( "SELECT * FROM {$t_ev} ORDER BY created_at DESC LIMIT 150", ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
        ?>
        <div class="wrap">
            <h1>Licensing Audit Log (Append-Only)</h1>
            <table class="widefat striped" style="margin-top:16px;">
                <thead><tr><th>Time (UTC)</th><th>Event</th><th>License ID</th><th>IP</th><th>Details</th></tr></thead>
                <tbody>
                    <?php foreach ( (array) $rows as $ev ) : ?>
                        <tr>
                            <td><?php echo esc_html( $ev['created_at'] ); ?></td>
                            <td><code><?php echo esc_html( $ev['event_type'] ); ?></code></td>
                            <td><code><?php echo esc_html( substr( (string) $ev['license_id'], 0, 12 ) ); ?></code></td>
                            <td><?php echo esc_html( (string) $ev['ip_address'] ); ?></td>
                            <td><code style="font-size:11px;word-break:break-all;"><?php echo esc_html( (string) $ev['payload_json'] ); ?></code></td>
                        </tr>
                    <?php endforeach; ?>
                </tbody>
            </table>
        </div>
        <?php
    }

    public static function render_settings_page() {
        $tab  = isset( $_GET['tab'] ) ? sanitize_key( (string) $_GET['tab'] ) : 'general'; // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $s    = Smeazy_Lic_Vault::all();
        $tabs = array(
            'general'     => 'General & Brand',
            'crypto'      => 'Cryptography & Signing Keys',
            'gateways'    => 'Payment Gateways',
            'backup'      => 'Off-Server Backup',
            'email'       => 'Email & Templates',
            'agreements'  => 'Clickwrap Agreements',
            'diagnostics' => 'System Diagnostics',
        );
        ?>
        <div class="wrap">
            <h1>SMEazy Licensing Settings &amp; Secrets Vault</h1>
            <?php self::render_notice(); ?>
            <?php if ( ! Smeazy_Lic_Vault::has_dedicated_master_key() ) : ?>
                <div class="notice notice-warning">
                    <p><strong>Production Readiness Notice:</strong> Add a dedicated <code>SMEAZY_MASTER_KEY</code> constant in <code>wp-config.php</code> so encrypted secrets and Ed25519 private keys are isolated from WordPress auth salts. See the <em>Cryptography &amp; Signing Keys</em> tab for a copyable snippet.</p>
                </div>
            <?php endif; ?>

            <nav class="nav-tab-wrapper">
                <?php foreach ( $tabs as $k => $label ) : ?>
                    <a href="<?php echo esc_url( admin_url( 'admin.php?page=smeazy-lic-settings&tab=' . $k ) ); ?>" class="nav-tab <?php echo $tab === $k ? 'nav-tab-active' : ''; ?>"><?php echo esc_html( $label ); ?></a>
                <?php endforeach; ?>
            </nav>

            <div style="background:#fff;border:1px solid #cbd5e1;border-top:none;padding:24px;">
                <?php
                if ( 'general' === $tab ) {
                    self::render_tab_general( $s );
                } elseif ( 'crypto' === $tab ) {
                    self::render_tab_crypto( $s );
                } elseif ( 'gateways' === $tab ) {
                    self::render_tab_gateways( $s );
                } elseif ( 'backup' === $tab ) {
                    self::render_tab_backup( $s );
                } elseif ( 'email' === $tab ) {
                    self::render_tab_email( $s );
                } elseif ( 'agreements' === $tab ) {
                    self::render_tab_agreements();
                } else {
                    self::render_tab_diagnostics();
                }
                ?>
            </div>
        </div>
        <?php
    }

    private static function render_secret_input( $name, $label ) {
        $managed = Smeazy_Lic_Vault::is_constant_managed( $name );
        $has     = Smeazy_Lic_Vault::has_secret( $name );
        echo '<tr><th>' . esc_html( $label ) . '</th><td>';
        if ( $managed ) {
            echo '<span style="color:#059669;font-weight:600;">Managed by wp-config.php (<code>' . esc_html( Smeazy_Lic_Vault::CONSTANT_OVERRIDES[ $name ] ) . '</code>)</span>';
        } else {
            echo '<input type="password" name="' . esc_attr( $name ) . '" class="regular-text" autocomplete="new-password" placeholder="' . ( $has ? '•••••••• (saved — enter new value to replace)' : 'Not configured' ) . '" />';
        }
        echo '</td></tr>';
    }

    private static function render_tab_general( array $s ) {
        $pages = get_pages();
        ?>
        <form method="post">
            <?php wp_nonce_field( 'smeazy_lic_save_settings' ); ?>
            <input type="hidden" name="smeazy_lic_action" value="save_settings" />
            <input type="hidden" name="settings_tab" value="general" />
            <table class="form-table">
                <tr><th>Licensor Entity</th><td><input name="licensor_name" type="text" class="regular-text" value="<?php echo esc_attr( $s['licensor_name'] ); ?>" /></td></tr>
                <tr><th>Brand Name</th><td><input name="brand_name" type="text" class="regular-text" value="<?php echo esc_attr( $s['brand_name'] ); ?>" /></td></tr>
                <tr><th>Portal URL</th><td><input name="portal_url" type="url" class="regular-text" value="<?php echo esc_attr( $s['portal_url'] ); ?>" /></td></tr>
                <tr><th>Support Email</th><td><input name="support_email" type="email" class="regular-text" value="<?php echo esc_attr( $s['support_email'] ); ?>" /></td></tr>
                <tr><th>Support Phones</th><td><input name="support_phones" type="text" class="regular-text" value="<?php echo esc_attr( $s['support_phones'] ); ?>" /></td></tr>
                <tr><th>Default Grace Hours</th><td><input name="default_grace_hours" type="number" class="small-text" value="<?php echo (int) $s['default_grace_hours']; ?>" /> (48 hours = 2-day countdown)</td></tr>
                <tr><th>Default Key Prefix</th><td><input name="default_key_prefix" type="text" class="small-text" value="<?php echo esc_attr( $s['default_key_prefix'] ); ?>" /></td></tr>
                <tr><th>Hardware Re-bind Cooldown (Days)</th><td><input name="rebind_cooldown_days" type="number" class="small-text" value="<?php echo (int) $s['rebind_cooldown_days']; ?>" /></td></tr>
                <tr><th>Activation Rate Limit / 5 min</th><td><input name="rate_limit_activate" type="number" class="small-text" value="<?php echo (int) $s['rate_limit_activate']; ?>" /></td></tr>
                <?php
                $page_fields = array(
                    'my_purchases_page_id' => 'My Purchases Page ([smeazy_my_purchases])',
                    'checkout_page_id'     => 'Checkout Page ([smeazy_checkout])',
                    'auth_page_id'         => 'Account Login/Register Page ([smeazy_account_auth])',
                    'downloads_page_id'    => 'Downloads Page ([smeazy_downloads])',
                );
                foreach ( $page_fields as $fk => $flabel ) :
                    ?>
                    <tr>
                        <th><?php echo esc_html( $flabel ); ?></th>
                        <td>
                            <select name="<?php echo esc_attr( $fk ); ?>">
                                <option value="0">-- Default Permalink --</option>
                                <?php foreach ( $pages as $pg ) : ?>
                                    <option value="<?php echo (int) $pg->ID; ?>" <?php selected( (int) $s[ $fk ], (int) $pg->ID ); ?>><?php echo esc_html( $pg->post_title ); ?></option>
                                <?php endforeach; ?>
                            </select>
                        </td>
                    </tr>
                <?php endforeach; ?>
            </table>
            <p><button class="button button-primary">Save General Settings</button></p>
        </form>
        <?php
    }

    private static function render_tab_crypto( array $s ) {
        $pub_b64     = (string) $s['ed25519_public_b64'];
        $pub_hex     = '' !== $pub_b64 ? bin2hex( (string) base64_decode( $pub_b64, true ) ) : '';
        $sample_mkey = bin2hex( random_bytes( 32 ) );
        ?>
        <h2>Ed25519 Offline License Signing Keypair</h2>
        <p>Private keys are encrypted at rest with AES-256-GCM (<code>autoload = false</code>). Compile only the <strong>Public Key</strong> into SMEazy POS builds.</p>
        <table class="form-table">
            <tr>
                <th>Vault Master Key</th>
                <td>
                    <?php if ( Smeazy_Lic_Vault::has_dedicated_master_key() ) : ?>
                        <span style="color:#059669;font-weight:600;">Active via <code>SMEAZY_MASTER_KEY</code> in wp-config.php</span>
                    <?php else : ?>
                        <span style="color:#b45309;font-weight:600;">Using WordPress salt fallback.</span> Add this line above <em>"That's all, stop editing!"</em> in <code>wp-config.php</code> before generating production keys:<br>
                        <code style="display:block;margin-top:6px;padding:8px;background:#f1f5f9;">define( 'SMEAZY_MASTER_KEY', '<?php echo esc_html( $sample_mkey ); ?>' );</code>
                    <?php endif; ?>
                </td>
            </tr>
            <tr>
                <th>Ed25519 Public Key (Base64 — for Rust POS)</th>
                <td><input type="text" readonly class="large-text code" value="<?php echo esc_attr( $pub_b64 ? $pub_b64 : 'Not generated yet' ); ?>" onclick="this.select();" /></td>
            </tr>
            <tr>
                <th>Ed25519 Public Key (Hex)</th>
                <td><input type="text" readonly class="large-text code" value="<?php echo esc_attr( $pub_hex ); ?>" onclick="this.select();" /></td>
            </tr>
            <tr>
                <th>Private Key Status</th>
                <td><?php echo Smeazy_Lic_Vault::has_secret( 'ed25519_secret_b64' ) ? '<strong style="color:#059669;">Stored encrypted in vault</strong>' : '<strong style="color:#dc2626;">Missing</strong>'; ?></td>
            </tr>
        </table>
        <form method="post">
            <?php wp_nonce_field( 'smeazy_lic_generate_keypair' ); ?>
            <input type="hidden" name="smeazy_lic_action" value="generate_keypair" />
            <button class="button button-primary" onclick="return confirm('Generate a new Ed25519 signing keypair? Existing offline POS builds must be updated with the new public key.');">Generate Ed25519 Keypair</button>
        </form>
        <?php
    }

    private static function render_tab_gateways( array $s ) {
        $ps_env       = 'live' === ( $s['paystack_env'] ?? 'sandbox' ) ? 'live' : 'sandbox';
        $ps_has_test  = Smeazy_Lic_Vault::has_secret( 'paystack_test_secret_key' );
        $ps_has_live  = Smeazy_Lic_Vault::has_secret( 'paystack_live_secret_key' );
        $ps_ready     = 'live' === $ps_env ? $ps_has_live : $ps_has_test;
        ?>
        <form method="post">
            <?php wp_nonce_field( 'smeazy_lic_save_settings' ); ?>
            <input type="hidden" name="smeazy_lic_action" value="save_settings" />
            <input type="hidden" name="settings_tab" value="gateways" />

            <h3>Paystack (Cards, M-Pesa &amp; Bank — Sandbox &amp; Live)</h3>
            <table class="form-table">
                <tr>
                    <th>Enable Paystack</th>
                    <td>
                        <label><input type="checkbox" name="paystack_enabled" value="1" <?php checked( 1, (int) $s['paystack_enabled'] ); ?> /> Show Paystack on checkout</label>
                        &nbsp;
                        <span style="font-weight:600;color:<?php echo $ps_ready ? '#059669' : '#b45309'; ?>;">
                            <?php echo $ps_ready
                                ? ( 'live' === $ps_env ? 'Live Secret Key Ready' : 'Sandbox (Test) Secret Key Ready' )
                                : ( 'live' === $ps_env ? 'Missing Live Secret Key (sk_live_...)' : 'Missing Sandbox Secret Key (sk_test_...)' ); ?>
                        </span>
                    </td>
                </tr>
                <tr>
                    <th>Mode (Environment)</th>
                    <td>
                        <select name="paystack_env">
                            <option value="sandbox" <?php selected( 'sandbox', $ps_env ); ?>>Sandbox (Test Keys — pk_test_ / sk_test_)</option>
                            <option value="live" <?php selected( 'live', $ps_env ); ?>>Live (Production Keys — pk_live_ / sk_live_)</option>
                        </select>
                        <p class="description">Sandbox and Live keys are stored separately and encrypted in the vault so you can test safely and switch to Live with one dropdown change.</p>
                    </td>
                </tr>
                <?php self::render_secret_input( 'paystack_test_public_key', 'Sandbox Public Key (pk_test_...)' ); ?>
                <?php self::render_secret_input( 'paystack_test_secret_key', 'Sandbox Secret Key (sk_test_...)' ); ?>
                <?php self::render_secret_input( 'paystack_live_public_key', 'Live Public Key (pk_live_...)' ); ?>
                <?php self::render_secret_input( 'paystack_live_secret_key', 'Live Secret Key (sk_live_...)' ); ?>
                <tr>
                    <th>Allowed Payment Channels</th>
                    <td>
                        <input name="paystack_channels" type="text" class="regular-text" value="<?php echo esc_attr( (string) $s['paystack_channels'] ); ?>" placeholder="card,mobile_money,bank" />
                        <p class="description">Comma-separated Paystack channels. In Kenya, <code>card,mobile_money,bank</code> enables Visa/Mastercard and M-Pesa.</p>
                    </td>
                </tr>
                <tr>
                    <th>Webhook URL (Paste in Paystack Dashboard)</th>
                    <td>
                        <code style="word-break:break-all;"><?php echo esc_html( Smeazy_Lic_Gateways::get_paystack_webhook_url() ); ?></code>
                        <p class="description">Verified automatically using HMAC-SHA512 (<code>X-Paystack-Signature</code>) with your active Sandbox or Live Secret Key. Configure under Paystack Dashboard &rarr; Settings &rarr; API Keys &amp; Webhooks.</p>
                    </td>
                </tr>
            </table>
            <hr />
            <h3>PesaPal API 3.0</h3>
            <table class="form-table">
                <tr><th>Enable PesaPal</th><td><label><input type="checkbox" name="pesapal_enabled" value="1" <?php checked( 1, (int) $s['pesapal_enabled'] ); ?> /> Show PesaPal on checkout</label></td></tr>
                <tr><th>Environment</th><td><select name="pesapal_env"><option value="sandbox" <?php selected( 'sandbox', $s['pesapal_env'] ); ?>>Sandbox</option><option value="live" <?php selected( 'live', $s['pesapal_env'] ); ?>>Live</option></select></td></tr>
                <?php self::render_secret_input( 'pesapal_key', 'Consumer Key' ); ?>
                <?php self::render_secret_input( 'pesapal_secret', 'Consumer Secret' ); ?>
                <tr><th>IPN ID</th><td><input name="pesapal_ipn_id" type="text" class="regular-text" value="<?php echo esc_attr( $s['pesapal_ipn_id'] ); ?>" /><br><small>IPN URL: <code><?php echo esc_html( rest_url( 'smeazy-licensing/v1/webhooks/pesapal' ) ); ?></code></small></td></tr>
            </table>
            <hr />
            <h3>Safaricom Daraja M-Pesa STK Push</h3>
            <table class="form-table">
                <tr><th>Enable Daraja M-Pesa</th><td><label><input type="checkbox" name="daraja_enabled" value="1" <?php checked( 1, (int) $s['daraja_enabled'] ); ?> /> Show M-Pesa STK Push on checkout</label></td></tr>
                <tr><th>Environment</th><td><select name="daraja_env"><option value="sandbox" <?php selected( 'sandbox', $s['daraja_env'] ); ?>>Sandbox</option><option value="live" <?php selected( 'live', $s['daraja_env'] ); ?>>Live</option></select></td></tr>
                <tr><th>Shortcode (Paybill / Till)</th><td><input name="daraja_shortcode" type="text" class="regular-text" value="<?php echo esc_attr( $s['daraja_shortcode'] ); ?>" /></td></tr>
                <tr><th>Account Type</th><td><select name="daraja_type"><option value="paybill" <?php selected( 'paybill', $s['daraja_type'] ); ?>>Paybill</option><option value="till" <?php selected( 'till', $s['daraja_type'] ); ?>>Buy Goods Till</option></select></td></tr>
                <?php self::render_secret_input( 'daraja_key', 'Daraja Consumer Key' ); ?>
                <?php self::render_secret_input( 'daraja_secret', 'Daraja Consumer Secret' ); ?>
                <?php self::render_secret_input( 'daraja_passkey', 'Daraja Passkey' ); ?>
                <tr><th>Auto-Secured Callback URL</th><td><code style="word-break:break-all;"><?php echo esc_html( Smeazy_Lic_Gateways::get_mpesa_callback_url() ); ?></code></td></tr>
            </table>
            <hr />
            <h3>Manual / Bank Transfer Approval</h3>
            <table class="form-table">
                <tr><th>Enable Manual Checkout</th><td><label><input type="checkbox" name="manual_enabled" value="1" <?php checked( 1, (int) $s['manual_enabled'] ); ?> /> Allow manual transfer orders approved by admin</label></td></tr>
                <tr><th>Payment Instructions</th><td><textarea name="manual_instructions" rows="4" class="large-text"><?php echo esc_textarea( $s['manual_instructions'] ); ?></textarea></td></tr>
            </table>
            <p><button class="button button-primary">Save Payment Gateways</button></p>
        </form>
        <?php
    }

    private static function render_tab_backup( array $s ) {
        $health = Smeazy_Lic_Backup::get_health();
        ?>
        <form method="post">
            <?php wp_nonce_field( 'smeazy_lic_save_settings' ); ?>
            <input type="hidden" name="smeazy_lic_action" value="save_settings" />
            <input type="hidden" name="settings_tab" value="backup" />
            <table class="form-table">
                <tr><th>Enable Off-Server Sync</th><td><label><input type="checkbox" name="backup_enabled" value="1" <?php checked( 1, (int) $s['backup_enabled'] ); ?> /> Replicate licensing records to Cloudflare Workers + D1</label></td></tr>
                <tr><th>Cloudflare Worker URL</th><td><input name="backup_worker_url" type="url" class="regular-text" value="<?php echo esc_attr( $s['backup_worker_url'] ); ?>" placeholder="https://smeazy-license-backup.your-subdomain.workers.dev" /></td></tr>
                <?php self::render_secret_input( 'backup_hmac_secret', 'BACKUP_HMAC_SECRET' ); ?>
                <tr><th>R2 Nightly Snapshot</th><td><label><input type="checkbox" name="backup_r2_enabled" value="1" <?php checked( 1, (int) $s['backup_r2_enabled'] ); ?> /> Store nightly encrypted full snapshots in R2 (D1 metadata always saved)</label></td></tr>
            </table>
            <p><button class="button button-primary">Save Backup Config</button></p>
        </form>
        <hr />
        <h3>Outbox Queue &amp; Remote Worker Health</h3>
        <p>
            <strong>Pending:</strong> <?php echo (int) $health['outbox_counts']['PENDING']; ?> &nbsp;|&nbsp;
            <strong>Synced:</strong> <?php echo (int) $health['outbox_counts']['SYNCED']; ?> &nbsp;|&nbsp;
            <strong>Failed:</strong> <?php echo (int) $health['outbox_counts']['FAILED']; ?> &nbsp;|&nbsp;
            <strong>Last Synced:</strong> <?php echo esc_html( $health['last_synced_at'] ? $health['last_synced_at'] : 'Never' ); ?>
        </p>
        <?php if ( is_array( $health['remote'] ) ) : ?>
            <pre style="background:#f8fafc;border:1px solid #cbd5e1;padding:10px;font-size:12px;"><?php echo esc_html( wp_json_encode( $health['remote'], JSON_PRETTY_PRINT ) ); ?></pre>
        <?php endif; ?>
        <form method="post" style="display:inline;">
            <?php wp_nonce_field( 'smeazy_lic_backup_action' ); ?>
            <input type="hidden" name="smeazy_lic_action" value="backup_action" />
            <input type="hidden" name="backup_op" value="flush" />
            <button class="button">Retry Pending Outbox</button>
        </form>
        <form method="post" style="display:inline;margin-left:8px;">
            <?php wp_nonce_field( 'smeazy_lic_backup_action' ); ?>
            <input type="hidden" name="smeazy_lic_action" value="backup_action" />
            <input type="hidden" name="backup_op" value="snapshot" />
            <button class="button button-secondary">Push Full Snapshot Now</button>
        </form>
        <?php
    }

    private static function render_tab_email( array $s ) {
        $defaults = Smeazy_Lic_Mailer::default_templates();
        ?>
        <form method="post">
            <?php wp_nonce_field( 'smeazy_lic_save_settings' ); ?>
            <input type="hidden" name="smeazy_lic_action" value="save_settings" />
            <input type="hidden" name="settings_tab" value="email" />
            <table class="form-table">
                <tr><th>From Name</th><td><input name="mail_from_name" type="text" class="regular-text" value="<?php echo esc_attr( $s['mail_from_name'] ); ?>" /></td></tr>
                <tr><th>From Email</th><td><input name="mail_from_email" type="email" class="regular-text" value="<?php echo esc_attr( $s['mail_from_email'] ); ?>" /></td></tr>
                <tr><th>Reply-To</th><td><input name="mail_reply_to" type="email" class="regular-text" value="<?php echo esc_attr( $s['mail_reply_to'] ); ?>" /></td></tr>
            </table>
            <hr />
            <h3>Email Templates</h3>
            <?php foreach ( $defaults as $k => $base ) :
                $cur = Smeazy_Lic_Mailer::get_template( $k );
                ?>
                <div style="margin-bottom:18px;padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;">
                    <strong><?php echo esc_html( ucwords( str_replace( '_', ' ', $k ) ) ); ?></strong><br>
                    <label style="display:block;margin-top:6px;">Subject:
                        <input type="text" name="tpl[<?php echo esc_attr( $k ); ?>][subject]" value="<?php echo esc_attr( $cur['subject'] ); ?>" class="large-text" />
                    </label>
                    <label style="display:block;margin-top:6px;">Body:
                        <textarea name="tpl[<?php echo esc_attr( $k ); ?>][body]" rows="4" class="large-text"><?php echo esc_textarea( $cur['body'] ); ?></textarea>
                    </label>
                </div>
            <?php endforeach; ?>
            <p><button class="button button-primary">Save Email Settings</button></p>
        </form>
        <?php
    }

    private static function render_tab_agreements() {
        $cur = Smeazy_Lic_Licenses::get_current_agreement();
        ?>
        <h3>Active Agreement: <code><?php echo esc_html( $cur['version_code'] ); ?></code></h3>
        <p>Locked SHA-256: <code><?php echo esc_html( $cur['content_sha256'] ); ?></code></p>
        <form method="post">
            <?php wp_nonce_field( 'smeazy_lic_publish_agreement' ); ?>
            <input type="hidden" name="smeazy_lic_action" value="publish_agreement" />
            <table class="form-table">
                <tr><th>New Version Code</th><td><input name="version_code" type="text" class="regular-text" value="<?php echo esc_attr( $cur['version_code'] ); ?>" required /><p class="description">Use a new code (e.g. <code>v2.1-2027-01</code>) to preserve historical acceptance records.</p></td></tr>
                <tr><th>Title</th><td><input name="title" type="text" class="large-text" value="<?php echo esc_attr( $cur['title'] ); ?>" /></td></tr>
                <tr><th>Canonical Terms Text</th><td><textarea name="canonical_text" rows="12" class="large-text code" required><?php echo esc_textarea( $cur['canonical_text'] ); ?></textarea></td></tr>
            </table>
            <p><button class="button button-primary">Publish New Immutable Agreement Version</button></p>
        </form>
        <?php
    }

    private static function render_tab_diagnostics() {
        $upload  = wp_upload_dir();
        $checks  = array(
            'PHP Version (8.1+ required)'   => array( version_compare( PHP_VERSION, '8.1.0', '>=' ), PHP_VERSION ),
            'ext-sodium (Ed25519 signing)'  => array( function_exists( 'sodium_crypto_sign_detached' ), function_exists( 'sodium_crypto_sign_detached' ) ? 'Loaded' : 'MISSING' ),
            'ext-openssl (AES-256-GCM)'     => array( extension_loaded( 'openssl' ), extension_loaded( 'openssl' ) ? 'Loaded' : 'MISSING' ),
            'ext-curl'                      => array( extension_loaded( 'curl' ), extension_loaded( 'curl' ) ? 'Loaded' : 'MISSING' ),
            'ext-zip (ZipArchive for demos)'=> array( class_exists( 'ZipArchive' ), class_exists( 'ZipArchive' ) ? 'Loaded' : 'MISSING' ),
            'ext-mbstring'                  => array( extension_loaded( 'mbstring' ), extension_loaded( 'mbstring' ) ? 'Loaded' : 'MISSING' ),
            'Dedicated SMEAZY_MASTER_KEY'   => array( Smeazy_Lic_Vault::has_dedicated_master_key(), Smeazy_Lic_Vault::has_dedicated_master_key() ? 'Defined in wp-config.php' : 'Using fallback salt' ),
            'Ed25519 Signing Keypair'       => array( Smeazy_Lic_Vault::has_secret( 'ed25519_secret_b64' ), Smeazy_Lic_Vault::has_secret( 'ed25519_secret_b64' ) ? 'Configured' : 'Not generated' ),
            'Pretty Permalinks'             => array( '' !== get_option( 'permalink_structure' ), get_option( 'permalink_structure' ) ? get_option( 'permalink_structure' ) : 'Plain (ENABLE Post Name!)' ),
            'Uploads Directory Writable'    => array( wp_is_writable( $upload['basedir'] ), $upload['basedir'] ),
            'PHP upload_max_filesize'       => array( true, ini_get( 'upload_max_filesize' ) ),
            'PHP post_max_size'             => array( true, ini_get( 'post_max_size' ) ),
            'DISABLE_WP_CRON (cPanel cron)' => array( true, ( defined( 'DISABLE_WP_CRON' ) && DISABLE_WP_CRON ) ? 'true (using cPanel system cron)' : 'false (WP pseudo-cron)' ),
        );
        ?>
        <table class="widefat striped">
            <thead><tr><th>Check</th><th>Status</th><th>Details</th></tr></thead>
            <tbody>
                <?php foreach ( $checks as $name => $info ) : ?>
                    <tr>
                        <td><strong><?php echo esc_html( $name ); ?></strong></td>
                        <td><strong style="color:<?php echo $info[0] ? '#059669' : '#dc2626'; ?>;"><?php echo $info[0] ? 'OK' : 'ACTION NEEDED'; ?></strong></td>
                        <td><code><?php echo esc_html( (string) $info[1] ); ?></code></td>
                    </tr>
                <?php endforeach; ?>
            </tbody>
        </table>
        <?php
    }
}
