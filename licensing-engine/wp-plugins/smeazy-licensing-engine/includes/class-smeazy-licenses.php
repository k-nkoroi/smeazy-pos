<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Core License Lifecycle, Clickwrap Acceptance, Beta Provisioning (with Backdated Activation),
 * Single-Company Activation Binding, Renewal, Re-binding, and Ownership Verification Service.
 */
class Smeazy_Lic_Licenses {
    /**
     * Fetch commercial metadata for a `smeazy_product` post (with clean fallback if Plugin 2 isn't active).
     *
     * @param int    $product_id
     * @param string $fallback_slug
     * @return array<string, mixed>
     */
    public static function get_product_meta( $product_id = 0, $fallback_slug = 'smeazy-pos' ) {
        $post = null;
        if ( (int) $product_id > 0 ) {
            $post = get_post( (int) $product_id );
        }
        if ( ! $post && '' !== trim( (string) $fallback_slug ) ) {
            $post = get_page_by_path( sanitize_title( (string) $fallback_slug ), OBJECT, 'smeazy_product' );
        }

        if ( $post && 'smeazy_product' === $post->post_type ) {
            $pid          = (int) $post->ID;
            $slug         = $post->post_name;
            $price        = (float) get_post_meta( $pid, '_smeazy_price_kes', true );
            $renewal      = (float) get_post_meta( $pid, '_smeazy_renewal_price_kes', true );
            $cycle        = (int) get_post_meta( $pid, '_smeazy_renewal_cycle_months', true );
            $prefix       = (string) get_post_meta( $pid, '_smeazy_key_prefix', true );
            $plan_code    = (string) get_post_meta( $pid, '_smeazy_plan_code', true );
            $scope_label  = (string) get_post_meta( $pid, '_smeazy_license_scope', true );
            $download_url = home_url( '/' . $slug . '/downloads/' );

            return array(
                'id'                   => $pid,
                'slug'                 => $slug,
                'name'                 => get_the_title( $pid ),
                'price_kes'            => $price > 0 ? $price : 25000.0,
                'renewal_price_kes'    => $renewal > 0 ? $renewal : ( $price > 0 ? $price : 15000.0 ),
                'renewal_cycle_months' => $cycle > 0 ? $cycle : 12,
                'key_prefix'           => '' !== $prefix ? $prefix : (string) Smeazy_Lic_Vault::get( 'default_key_prefix', 'SMZ' ),
                'plan_code'            => '' !== $plan_code ? $plan_code : strtoupper( str_replace( '-', '_', $slug ) ) . '_STANDARD',
                'scope_label'          => '' !== $scope_label ? $scope_label : '1 Company · Unlimited Devices',
                'download_url'         => $download_url,
                'product_url'          => get_permalink( $pid ),
            );
        }

        $slug = '' !== trim( (string) $fallback_slug ) ? sanitize_title( (string) $fallback_slug ) : 'smeazy-pos';
        return array(
            'id'                   => (int) $product_id,
            'slug'                 => $slug,
            'name'                 => 'SMEazy POS',
            'price_kes'            => 25000.0,
            'renewal_price_kes'    => 15000.0,
            'renewal_cycle_months' => 12,
            'key_prefix'           => (string) Smeazy_Lic_Vault::get( 'default_key_prefix', 'SMZ' ),
            'plan_code'            => 'SMEAZY_POS_STANDARD',
            'scope_label'          => '1 Company · Unlimited Devices',
            'download_url'         => add_query_arg( 'product', $slug, Smeazy_Lic_Vault::get_page_url( 'downloads_page_id', '/downloads/' ) ),
            'product_url'          => home_url( '/' . $slug . '/' ),
        );
    }

    public static function get_current_agreement() {
        global $wpdb;
        $table = Smeazy_Lic_DB::table( 'agreement_versions' );
        $row   = $wpdb->get_row( "SELECT * FROM {$table} WHERE is_active = 1 ORDER BY published_at DESC LIMIT 1", ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
        if ( ! $row ) {
            Smeazy_Lic_DB::seed_default_agreement();
            $row = $wpdb->get_row( "SELECT * FROM {$table} WHERE is_active = 1 ORDER BY published_at DESC LIMIT 1", ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
        }
        return $row;
    }

    /**
     * Compute true lifecycle state for both Portal display and POS certificate generation.
     *
     * @param array<string, mixed> $lic
     * @return array<string, mixed>
     */
    public static function compute_lifecycle( array $lic, ?DateTimeImmutable $now_utc = null ) {
        $now          = $now_utc ? $now_utc->setTimezone( new DateTimeZone( 'UTC' ) ) : new DateTimeImmutable( 'now', new DateTimeZone( 'UTC' ) );
        $grace_hours  = max( 0, (int) ( $lic['grace_hours'] ?? 48 ) );
        $locked       = 1 === (int) ( $lic['activation_date_locked'] ?? 0 );
        $bound        = ! empty( $lic['company_hash'] );
        $awaiting_bind = ! $bound;

        if ( 'SUSPENDED' === strtoupper( (string) $lic['status'] ) ) {
            return array(
                'portal_status'     => 'SUSPENDED',
                'pos_status'        => 'SUSPENDED',
                'awaiting_bind'     => $awaiting_bind,
                'activation_locked' => $locked,
                'activated_at'      => ! empty( $lic['activated_at'] ) ? Smeazy_Lic_Crypto::format_iso( Smeazy_Lic_Crypto::parse_utc( $lic['activated_at'] ) ) : null,
                'renewal_at'        => ! empty( $lic['renewal_at'] ) ? Smeazy_Lic_Crypto::format_iso( Smeazy_Lic_Crypto::parse_utc( $lic['renewal_at'] ) ) : null,
                'grace_deadline_at' => null,
                'days_left'         => 0,
            );
        }

        if ( empty( $lic['activated_at'] ) || empty( $lic['renewal_at'] ) ) {
            return array(
                'portal_status'     => 'UNUSED',
                'pos_status'        => 'UNUSED',
                'awaiting_bind'     => true,
                'activation_locked' => $locked,
                'activated_at'      => null,
                'renewal_at'        => null,
                'grace_deadline_at' => null,
                'days_left'         => null,
            );
        }

        $act_dt   = Smeazy_Lic_Crypto::parse_utc( $lic['activated_at'] );
        $ren_dt   = Smeazy_Lic_Crypto::parse_utc( $lic['renewal_at'] );
        $grace_dt = $ren_dt->modify( '+' . $grace_hours . ' hours' );
        $secs_rem = $ren_dt->getTimestamp() - $now->getTimestamp();
        $days     = $secs_rem >= 0 ? (int) ceil( $secs_rem / 86400 ) : (int) floor( $secs_rem / 86400 );

        if ( $now >= $grace_dt ) {
            $portal_status = 'DISCONNECTED';
            $pos_status    = 'DISCONNECTED';
        } elseif ( $now >= $ren_dt ) {
            $portal_status = 'EXPIRED';
            $pos_status    = 'EXPIRED_GRACE';
        } else {
            $portal_status = 'ACTIVE';
            $pos_status    = 'ACTIVE';
        }

        return array(
            'portal_status'     => $portal_status,
            'pos_status'        => $pos_status,
            'awaiting_bind'     => $awaiting_bind,
            'activation_locked' => $locked,
            'activated_at'      => Smeazy_Lic_Crypto::format_iso( $act_dt ),
            'renewal_at'        => Smeazy_Lic_Crypto::format_iso( $ren_dt ),
            'grace_deadline_at' => Smeazy_Lic_Crypto::format_iso( $grace_dt ),
            'days_left'         => $days,
        );
    }

    /**
     * Build signed `SMZCERT1` certificate for a bound license row.
     *
     * @param array<string, mixed> $lic
     * @return string|WP_Error
     */
    public static function sign_license_row( array $lic ) {
        if ( empty( $lic['anon_company_id'] ) || empty( $lic['activated_at'] ) || empty( $lic['renewal_at'] ) ) {
            return new WP_Error( 'license_not_bound', 'This license has not been bound to a company yet.' );
        }
        $lc  = self::compute_lifecycle( $lic );
        $now = new DateTimeImmutable( 'now', new DateTimeZone( 'UTC' ) );

        $payload = array(
            'activated_at'       => $lc['activated_at'],
            'anon_company_id'    => (string) $lic['anon_company_id'],
            'cert_version'       => (int) $lic['cert_version'],
            'grace_hours'        => (int) $lic['grace_hours'],
            'iss'                => preg_replace( '#^https?://#', '', rtrim( (string) Smeazy_Lic_Vault::get( 'portal_url', 'smeazy.structellect.co.ke' ), '/' ) ),
            'issued_at'          => Smeazy_Lic_Crypto::format_iso( $now ),
            'license_id'         => (string) $lic['id'],
            'license_key_masked' => (string) $lic['license_key_masked'],
            'plan_code'          => (string) $lic['plan_code'],
            'product_slug'       => (string) $lic['product_slug'],
            'renewal_at'         => $lc['renewal_at'],
            'status'             => $lc['pos_status'],
        );

        return Smeazy_Lic_Crypto::sign_certificate( $payload );
    }

    /**
     * Step 4 of User Journey: Verify mandatory clickwrap acceptance (server-side) & create PENDING order.
     *
     * @param int                  $user_id
     * @param array<string, mixed> $params
     * @return array<string, mixed>|WP_Error
     */
    public static function accept_checkout_and_create_order( $user_id, array $params ) {
        $user = get_userdata( (int) $user_id );
        if ( ! $user ) {
            return new WP_Error( 'unauthorized', 'You must be logged in to purchase a license.', array( 'status' => 401 ) );
        }

        // Mandatory clickwrap server-side enforcement
        $accepted = ! empty( $params['accepted'] ) && ( true === $params['accepted'] || 'true' === $params['accepted'] || '1' === (string) $params['accepted'] );
        if ( ! $accepted ) {
            return new WP_Error( 'terms_not_accepted', 'You must accept the Terms of Use & Software License Agreement before proceeding.', array( 'status' => 422 ) );
        }

        $agreement = self::get_current_agreement();
        $req_ver   = trim( (string) ( $params['agreement_version'] ?? '' ) );
        $req_hash  = trim( (string) ( $params['content_sha256'] ?? '' ) );
        if ( ! $agreement || $req_ver !== $agreement['version_code'] || ! hash_equals( $agreement['content_sha256'], $req_hash ) ) {
            return new WP_Error( 'agreement_mismatch', 'Terms version or SHA-256 hash mismatch. Refresh the checkout page and review the current agreement.', array( 'status' => 422 ) );
        }

        $order_type        = strtoupper( trim( (string) ( $params['order_type'] ?? 'NEW_LICENSE' ) ) );
        $target_license_id = ! empty( $params['target_license_id'] ) ? sanitize_text_field( (string) $params['target_license_id'] ) : null;
        $product_id        = (int) ( $params['product_id'] ?? 0 );
        $product_slug      = sanitize_title( (string) ( $params['product_slug'] ?? 'smeazy-pos' ) );

        if ( 'RENEWAL' === $order_type ) {
            if ( empty( $target_license_id ) ) {
                return new WP_Error( 'missing_license', 'target_license_id is required for renewal orders.', array( 'status' => 422 ) );
            }
            $target = self::get_license_by_id( $target_license_id );
            if ( ! $target || (int) $target['user_id'] !== (int) $user_id ) {
                return new WP_Error( 'forbidden', 'License not found under your account.', array( 'status' => 403 ) );
            }
            $product_id   = (int) $target['product_id'];
            $product_slug = (string) $target['product_slug'];
        } else {
            $order_type        = 'NEW_LICENSE';
            $target_license_id = null;
        }

        $prod       = self::get_product_meta( $product_id, $product_slug );
        $amount_kes = 'RENEWAL' === $order_type ? (float) $prod['renewal_price_kes'] : (float) $prod['price_kes'];
        $provider   = strtoupper( trim( (string) ( $params['payment_provider'] ?? 'MANUAL_ADMIN' ) ) );
        if ( ! in_array( $provider, array( 'PESAPAL', 'MPESA', 'MANUAL_ADMIN' ), true ) ) {
            $provider = 'MANUAL_ADMIN';
        }

        global $wpdb;
        $order_id   = Smeazy_Lic_Crypto::uuid_v4();
        $acc_id     = Smeazy_Lic_Crypto::uuid_v4();
        $pay_ref    = 'SMZORD-' . strtoupper( bin2hex( random_bytes( 5 ) ) );
        $now        = gmdate( 'Y-m-d H:i:s' );
        $ip         = self::client_ip();
        $user_agent = substr( sanitize_text_field( (string) ( $_SERVER['HTTP_USER_AGENT'] ?? 'unknown' ) ), 0, 500 );

        $order_row = array(
            'id'               => $order_id,
            'user_id'          => (int) $user_id,
            'product_id'       => (int) $prod['id'],
            'order_type'       => $order_type,
            'target_license_id'=> $target_license_id,
            'payment_provider' => $provider,
            'payment_ref'      => $pay_ref,
            'amount_kes'       => $amount_kes,
            'currency'         => 'KES',
            'status'           => 'PENDING',
            'notes'            => 'product_slug:' . $prod['slug'],
            'created_at'       => $now,
            'updated_at'       => $now,
        );

        $wpdb->insert( Smeazy_Lic_DB::table( 'orders' ), $order_row );

        $acc_row = array(
            'id'                => $acc_id,
            'user_id'           => (int) $user_id,
            'order_id'          => $order_id,
            'agreement_version' => $agreement['version_code'],
            'content_sha256'    => $agreement['content_sha256'],
            'accepted_at'       => $now,
            'ip_address'        => $ip,
            'user_agent'        => $user_agent,
        );
        $wpdb->insert( Smeazy_Lic_DB::table( 'agreement_acceptances' ), $acc_row );

        Smeazy_Lic_Backup::enqueue( 'ORDER_CREATED', array(
            'order'      => $order_row,
            'acceptance' => $acc_row,
        ) );

        $gw_result = Smeazy_Lic_Gateways::initiate_payment(
            $order_row,
            $user,
            $prod,
            (string) ( $params['phone'] ?? '' )
        );
        if ( is_wp_error( $gw_result ) ) {
            return $gw_result;
        }

        return array(
            'order_id'    => $order_id,
            'payment_ref' => $pay_ref,
            'status'      => 'PENDING',
            'gateway'     => $gw_result,
        );
    }

    /**
     * Atomically mark an order VERIFIED and either mint a new License Number or renew an existing license (+12 months).
     *
     * @param string   $order_id
     * @param int|null $verified_by_user_id
     * @param string   $receipt_note
     * @return array<string, mixed>|WP_Error
     */
    public static function fulfill_verified_order( $order_id, $verified_by_user_id = null, $receipt_note = '' ) {
        global $wpdb;
        $t_orders = Smeazy_Lic_DB::table( 'orders' );
        $t_lic    = Smeazy_Lic_DB::table( 'licenses' );
        $t_acc    = Smeazy_Lic_DB::table( 'agreement_acceptances' );

        $wpdb->query( 'START TRANSACTION' );
        $order = $wpdb->get_row(
            $wpdb->prepare( "SELECT * FROM {$t_orders} WHERE id = %s FOR UPDATE", $order_id ),
            ARRAY_A
        );
        if ( ! $order ) {
            $wpdb->query( 'ROLLBACK' );
            return new WP_Error( 'order_not_found', 'Order not found.', array( 'status' => 404 ) );
        }

        // Idempotent if already verified
        if ( 'VERIFIED' === $order['status'] ) {
            $existing_lic = $wpdb->get_row(
                $wpdb->prepare( "SELECT * FROM {$t_lic} WHERE order_id = %s OR id = %s LIMIT 1", $order['id'], (string) $order['target_license_id'] ),
                ARRAY_A
            );
            $wpdb->query( 'COMMIT' );
            return array(
                'order'   => $order,
                'license' => $existing_lic,
                'already' => true,
            );
        }

        $now = gmdate( 'Y-m-d H:i:s' );
        $notes = trim( (string) $order['notes'] );
        if ( '' !== trim( (string) $receipt_note ) ) {
            $notes = trim( $notes . ' | ' . sanitize_text_field( (string) $receipt_note ) );
        }

        $wpdb->update(
            $t_orders,
            array(
                'status'              => 'VERIFIED',
                'verified_by_user_id' => $verified_by_user_id ? (int) $verified_by_user_id : null,
                'verified_at'         => $now,
                'notes'               => $notes,
                'updated_at'          => $now,
            ),
            array( 'id' => $order['id'] )
        );
        $order['status']      = 'VERIFIED';
        $order['verified_at'] = $now;

        $slug = 'smeazy-pos';
        if ( preg_match( '/product_slug:([a-z0-9\-]+)/i', (string) $order['notes'], $m ) ) {
            $slug = sanitize_title( $m[1] );
        }
        $prod = self::get_product_meta( (int) $order['product_id'], $slug );
        $user = get_userdata( (int) $order['user_id'] );

        // Renewal vs New License
        if ( 'RENEWAL' === $order['order_type'] && ! empty( $order['target_license_id'] ) ) {
            $lic = $wpdb->get_row(
                $wpdb->prepare( "SELECT * FROM {$t_lic} WHERE id = %s FOR UPDATE", $order['target_license_id'] ),
                ARRAY_A
            );
            if ( ! $lic ) {
                $wpdb->query( 'ROLLBACK' );
                return new WP_Error( 'license_not_found', 'Target license for renewal not found.' );
            }
            $now_dt   = new DateTimeImmutable( 'now', new DateTimeZone( 'UTC' ) );
            $base_dt  = ! empty( $lic['renewal_at'] ) ? Smeazy_Lic_Crypto::parse_utc( $lic['renewal_at'] ) : $now_dt;
            if ( $now_dt > $base_dt ) {
                $base_dt = $now_dt;
            }
            $months    = max( 1, (int) ( $lic['renewal_cycle_months'] ?: $prod['renewal_cycle_months'] ) );
            $new_ren   = Smeazy_Lic_Crypto::add_calendar_months( $base_dt, $months );
            $new_ver   = (int) $lic['cert_version'] + 1;
            $new_stat  = empty( $lic['activated_at'] ) ? 'UNUSED' : 'ACTIVE';

            $wpdb->update(
                $t_lic,
                array(
                    'status'       => $new_stat,
                    'renewal_at'   => Smeazy_Lic_Crypto::format_mysql( $new_ren ),
                    'cert_version' => $new_ver,
                    'updated_at'   => $now,
                ),
                array( 'id' => $lic['id'] )
            );
            $lic['status']       = $new_stat;
            $lic['renewal_at']   = Smeazy_Lic_Crypto::format_mysql( $new_ren );
            $lic['cert_version'] = $new_ver;

            $ev = self::record_event( $lic['id'], 'RENEWED', $verified_by_user_id, array(
                'order_id'       => $order['id'],
                'new_renewal_at' => Smeazy_Lic_Crypto::format_iso( $new_ren ),
                'cert_version'   => $new_ver,
            ) );
            Smeazy_Lic_Backup::enqueue( 'LICENSE_RENEWED', array(
                'order'   => $order,
                'license' => $lic,
                'event'   => $ev,
            ) );
            $wpdb->query( 'COMMIT' );
            Smeazy_Lic_Backup::flush_best_effort( 5 );

            if ( $user ) {
                Smeazy_Lic_Mailer::render_and_send( $user->user_email, 'renewal_confirmed', array(
                    'name'               => $user->display_name ? $user->display_name : $user->user_login,
                    'product_name'       => $prod['name'],
                    'license_key_masked' => $lic['license_key_masked'],
                    'renewal_date'       => $new_ren->format( 'Y-m-d H:i' ) . ' UTC',
                    'download_url'       => $prod['download_url'],
                ) );
            }

            return array( 'order' => $order, 'license' => $lic );
        }

        // NEW_LICENSE
        $acc_id = $wpdb->get_var( $wpdb->prepare( "SELECT id FROM {$t_acc} WHERE order_id = %s LIMIT 1", $order['id'] ) );
        $plain  = Smeazy_Lic_Crypto::generate_license_key( $prod['key_prefix'] );
        $lic_id = Smeazy_Lic_Crypto::uuid_v4();

        $lic_row = array(
            'id'                     => $lic_id,
            'user_id'                => (int) $order['user_id'],
            'product_id'             => (int) $prod['id'],
            'product_slug'           => $prod['slug'],
            'acceptance_id'          => $acc_id ? (string) $acc_id : null,
            'order_id'               => $order['id'],
            'license_key_hash'       => Smeazy_Lic_Crypto::hash_license_key( $plain ),
            'license_key_enc'        => Smeazy_Lic_Vault::encrypt( $plain ),
            'license_key_masked'     => Smeazy_Lic_Crypto::mask_license_key( $plain ),
            'plan_code'              => $prod['plan_code'],
            'renewal_cycle_months'   => (int) $prod['renewal_cycle_months'],
            'status'                 => 'UNUSED',
            'activated_at'           => null,
            'activation_date_locked' => 0,
            'renewal_at'             => null,
            'grace_hours'            => (int) Smeazy_Lic_Vault::get( 'default_grace_hours', 48 ),
            'anon_company_id'        => null,
            'company_hash'           => null,
            'rebind_count'           => 0,
            'cert_version'           => 1,
            'provision_type'         => 'PURCHASED',
            'notes'                  => $receipt_note,
            'created_at'             => $now,
            'updated_at'             => $now,
        );
        $wpdb->insert( $t_lic, $lic_row );

        $ev = self::record_event( $lic_id, 'ISSUED', $verified_by_user_id, array(
            'order_id'    => $order['id'],
            'payment_ref' => $order['payment_ref'],
            'provider'    => $order['payment_provider'],
        ) );
        Smeazy_Lic_Backup::enqueue( 'LICENSE_ISSUED', array(
            'order'   => $order,
            'license' => $lic_row,
            'event'   => $ev,
        ) );
        $wpdb->query( 'COMMIT' );
        Smeazy_Lic_Backup::flush_best_effort( 5 );

        if ( $user ) {
            $tpl = 'MANUAL_ADMIN' === $order['payment_provider'] ? 'manual_approved' : 'purchase_receipt';
            Smeazy_Lic_Mailer::render_and_send( $user->user_email, $tpl, array(
                'name'         => $user->display_name ? $user->display_name : $user->user_login,
                'product_name' => $prod['name'],
                'order_ref'    => $order['payment_ref'],
                'license_key'  => $plain,
                'download_url' => $prod['download_url'],
            ) );
        }

        return array(
            'order'             => $order,
            'license'           => $lic_row,
            'license_key_plain' => $plain,
        );
    }

    /**
     * Admin Provisioning: mint a license under an existing/new customer account with optional
     * custom past Activation Date (`activation_date_locked = 1`) for prior beta users.
     *
     * @param array<string, mixed> $params
     * @param int                  $admin_user_id
     * @return array<string, mixed>|WP_Error
     */
    public static function admin_provision_license( array $params, $admin_user_id ) {
        $user_id = (int) ( $params['user_id'] ?? 0 );
        $user    = get_userdata( $user_id );
        if ( ! $user ) {
            return new WP_Error( 'user_not_found', 'Target customer account not found.', array( 'status' => 404 ) );
        }

        $product_id   = (int) ( $params['product_id'] ?? 0 );
        $product_slug = sanitize_title( (string) ( $params['product_slug'] ?? 'smeazy-pos' ) );
        $prod         = self::get_product_meta( $product_id, $product_slug );

        $plan_code      = sanitize_text_field( (string) ( $params['plan_code'] ?? $prod['plan_code'] ) );
        $provision_type = strtoupper( sanitize_text_field( (string) ( $params['provision_type'] ?? 'BETA_MIGRATION' ) ) );
        if ( ! in_array( $provision_type, array( 'BETA_MIGRATION', 'MANUAL_SALE', 'COMPLIMENTARY', 'PARTNER' ), true ) ) {
            $provision_type = 'BETA_MIGRATION';
        }
        $cycle_months = max( 1, (int) ( $params['renewal_cycle_months'] ?? $prod['renewal_cycle_months'] ) );
        $amount_kes   = max( 0.0, (float) ( $params['amount_kes'] ?? 0.0 ) );
        $payment_ref  = sanitize_text_field( (string) ( $params['payment_ref'] ?? '' ) );
        if ( '' === $payment_ref ) {
            $payment_ref = 'SMZPROV-' . strtoupper( bin2hex( random_bytes( 5 ) ) );
        }
        $notes = sanitize_textarea_field( (string) ( $params['notes'] ?? '' ) );

        $use_custom_act         = ! empty( $params['use_custom_activation_date'] );
        $activated_at_mysql     = null;
        $renewal_at_mysql       = null;
        $activation_date_locked = 0;
        $initial_status         = 'UNUSED';

        if ( $use_custom_act && ! empty( $params['custom_activation_date'] ) ) {
            $act_dt                 = Smeazy_Lic_Crypto::parse_utc( (string) $params['custom_activation_date'] );
            $ren_dt                 = Smeazy_Lic_Crypto::add_calendar_months( $act_dt, $cycle_months );
            $activated_at_mysql     = Smeazy_Lic_Crypto::format_mysql( $act_dt );
            $renewal_at_mysql       = Smeazy_Lic_Crypto::format_mysql( $ren_dt );
            $activation_date_locked = 1;
            $initial_status         = 'ACTIVE';
        }

        global $wpdb;
        $now      = gmdate( 'Y-m-d H:i:s' );
        $order_id = Smeazy_Lic_Crypto::uuid_v4();
        $lic_id   = Smeazy_Lic_Crypto::uuid_v4();
        $plain    = Smeazy_Lic_Crypto::generate_license_key( $prod['key_prefix'] );

        $order_row = array(
            'id'                  => $order_id,
            'user_id'             => $user_id,
            'product_id'          => (int) $prod['id'],
            'order_type'          => 'ADMIN_PROVISION',
            'target_license_id'   => $lic_id,
            'payment_provider'    => 'BETA_MIGRATION' === $provision_type ? 'BETA_MIGRATION' : 'MANUAL_ADMIN',
            'payment_ref'         => $payment_ref,
            'amount_kes'          => $amount_kes,
            'currency'            => 'KES',
            'status'              => 'VERIFIED',
            'verified_by_user_id' => (int) $admin_user_id,
            'verified_at'         => $now,
            'notes'               => trim( 'product_slug:' . $prod['slug'] . ' | ' . $provision_type . ' | ' . $notes ),
            'created_at'          => $now,
            'updated_at'          => $now,
        );

        $lic_row = array(
            'id'                     => $lic_id,
            'user_id'                => $user_id,
            'product_id'             => (int) $prod['id'],
            'product_slug'           => $prod['slug'],
            'acceptance_id'          => null,
            'order_id'               => $order_id,
            'license_key_hash'       => Smeazy_Lic_Crypto::hash_license_key( $plain ),
            'license_key_enc'        => Smeazy_Lic_Vault::encrypt( $plain ),
            'license_key_masked'     => Smeazy_Lic_Crypto::mask_license_key( $plain ),
            'plan_code'              => $plan_code,
            'renewal_cycle_months'   => $cycle_months,
            'status'                 => $initial_status,
            'activated_at'           => $activated_at_mysql,
            'activation_date_locked' => $activation_date_locked,
            'renewal_at'             => $renewal_at_mysql,
            'grace_hours'            => (int) Smeazy_Lic_Vault::get( 'default_grace_hours', 48 ),
            'anon_company_id'        => null,
            'company_hash'           => null,
            'rebind_count'           => 0,
            'cert_version'           => 1,
            'provision_type'         => $provision_type,
            'notes'                  => $notes,
            'created_at'             => $now,
            'updated_at'             => $now,
        );

        $wpdb->query( 'START TRANSACTION' );
        $wpdb->insert( Smeazy_Lic_DB::table( 'orders' ), $order_row );
        $wpdb->insert( Smeazy_Lic_DB::table( 'licenses' ), $lic_row );
        $ev = self::record_event( $lic_id, 'ADMIN_PROVISIONED', $admin_user_id, array(
            'provision_type'         => $provision_type,
            'activation_date_locked' => $activation_date_locked,
            'activated_at'           => $activated_at_mysql,
            'renewal_at'             => $renewal_at_mysql,
            'notes'                  => $notes,
        ) );
        Smeazy_Lic_Backup::enqueue( 'LICENSE_ADMIN_PROVISIONED', array(
            'order'   => $order_row,
            'license' => $lic_row,
            'event'   => $ev,
        ) );
        $wpdb->query( 'COMMIT' );
        Smeazy_Lic_Backup::flush_best_effort( 5 );

        if ( ! empty( $params['send_email'] ) ) {
            $reset_url = '';
            $key       = get_password_reset_key( $user );
            if ( ! is_wp_error( $key ) ) {
                $reset_url = network_site_url(
                    'wp-login.php?action=rp&key=' . rawurlencode( $key ) . '&login=' . rawurlencode( $user->user_login ),
                    'login'
                );
            }
            $lc = self::compute_lifecycle( $lic_row );
            Smeazy_Lic_Mailer::render_and_send( $user->user_email, 'beta_welcome', array(
                'name'               => $user->display_name ? $user->display_name : $user->user_login,
                'product_name'       => $prod['name'],
                'license_key'        => $plain,
                'activation_date'    => $lc['activated_at'] ? $lc['activated_at'] : 'On first activation',
                'renewal_date'       => $lc['renewal_at'] ? $lc['renewal_at'] : '12 months after activation',
                'reset_password_url' => $reset_url ? $reset_url : Smeazy_Lic_Vault::get_page_url( 'auth_page_id', '/account/' ),
                'download_url'       => $prod['download_url'],
            ) );
        }

        return array(
            'order'             => $order_row,
            'license'           => $lic_row,
            'license_key_plain' => $plain,
            'lifecycle'         => self::compute_lifecycle( $lic_row ),
        );
    }

    /**
     * Public POS Activation endpoint (`POST /wp-json/smeazy-licensing/v1/licenses/activate`).
     *
     * CRITICAL INVARIANTS:
     * - Binds strictly to ONE company (`company_hash` -> `anon_company_id`).
     * - Another `company_hash` returns `409 Conflict` (`LICENSE_ALREADY_BOUND_TO_ANOTHER_COMPANY`).
     * - If `activation_date_locked == 1` (backdated beta provision), NEVER overwrites `activated_at`
     *   or `renewal_at` with `UTC_NOW`; preserves admin-set dates verbatim and emits `ACTIVATED_BACKDATED_BIND`.
     *
     * @param string $raw_key
     * @param string $company_hash
     * @param string $app_version
     * @return array<string, mixed>|WP_Error
     */
    public static function activate_for_company( $raw_key, $company_hash, $app_version = '' ) {
        $normalized = Smeazy_Lic_Crypto::normalize_license_key( $raw_key );
        if ( ! Smeazy_Lic_Crypto::is_valid_license_key_format( $normalized ) ) {
            return new WP_Error( 'INVALID_LICENSE_FORMAT', 'Invalid License Number format. Expected SMZ-XXXX-XXXX-XXXX-XXXX.', array( 'status' => 422 ) );
        }
        $clean_hash = strtolower( trim( (string) $company_hash ) );
        if ( ! preg_match( '/^[a-f0-9]{32,64}$/', $clean_hash ) ) {
            return new WP_Error( 'INVALID_COMPANY_HASH', 'Invalid anonymized company_hash.', array( 'status' => 422 ) );
        }

        global $wpdb;
        $t_lic    = Smeazy_Lic_DB::table( 'licenses' );
        $key_hash = Smeazy_Lic_Crypto::hash_license_key( $normalized );

        $wpdb->query( 'START TRANSACTION' );
        $lic = $wpdb->get_row(
            $wpdb->prepare( "SELECT * FROM {$t_lic} WHERE license_key_hash = %s FOR UPDATE", $key_hash ),
            ARRAY_A
        );
        if ( ! $lic ) {
            $wpdb->query( 'ROLLBACK' );
            return new WP_Error( 'LICENSE_NOT_FOUND', 'License Number not recognized. Check your account at smeazy.structellect.co.ke.', array( 'status' => 404 ) );
        }

        if ( 'SUSPENDED' === strtoupper( (string) $lic['status'] ) ) {
            $wpdb->query( 'ROLLBACK' );
            return new WP_Error( 'LICENSE_SUSPENDED', 'This license is suspended. Contact support@structellect.co.ke.', array( 'status' => 403 ) );
        }

        // Single-company conflict check
        if ( ! empty( $lic['company_hash'] ) && ! hash_equals( strtolower( (string) $lic['company_hash'] ), $clean_hash ) ) {
            $wpdb->query( 'ROLLBACK' );
            self::record_event( $lic['id'], 'ACTIVATE_CONFLICT_BLOCKED', null, array( 'app_version' => $app_version ) );
            return new WP_Error(
                'LICENSE_ALREADY_BOUND_TO_ANOTHER_COMPANY',
                'This License Number is already activated on another registered company. Each license covers one (1) company with unlimited devices.',
                array( 'status' => 409 )
            );
        }

        $now_dt    = new DateTimeImmutable( 'now', new DateTimeZone( 'UTC' ) );
        $now_mysql = Smeazy_Lic_Crypto::format_mysql( $now_dt );

        if ( empty( $lic['company_hash'] ) ) {
            // Ensure this company_hash isn't already bound to a different license
            $dup = $wpdb->get_var(
                $wpdb->prepare( "SELECT id FROM {$t_lic} WHERE company_hash = %s AND id <> %s LIMIT 1", $clean_hash, $lic['id'] )
            );
            if ( $dup ) {
                $wpdb->query( 'ROLLBACK' );
                return new WP_Error( 'COMPANY_ALREADY_LICENSED', 'This company identifier is already bound to another license.', array( 'status' => 409 ) );
            }

            $anon_id = ! empty( $lic['anon_company_id'] ) ? (string) $lic['anon_company_id'] : Smeazy_Lic_Crypto::generate_anon_company_id();
            $locked  = 1 === (int) $lic['activation_date_locked'] && ! empty( $lic['activated_at'] ) && ! empty( $lic['renewal_at'] );

            if ( $locked ) {
                // CRITICAL: Preserve admin backdated activation & renewal dates verbatim!
                $activated_mysql = (string) $lic['activated_at'];
                $renewal_mysql   = (string) $lic['renewal_at'];
                $event_type      = 'ACTIVATED_BACKDATED_BIND';
            } else {
                $months          = max( 1, (int) ( $lic['renewal_cycle_months'] ?: 12 ) );
                $ren_dt          = Smeazy_Lic_Crypto::add_calendar_months( $now_dt, $months );
                $activated_mysql = $now_mysql;
                $renewal_mysql   = Smeazy_Lic_Crypto::format_mysql( $ren_dt );
                $event_type      = 'ACTIVATED';
            }

            $lic['anon_company_id']   = $anon_id;
            $lic['company_hash']      = $clean_hash;
            $lic['activated_at']      = $activated_mysql;
            $lic['renewal_at']        = $renewal_mysql;
            $lic['last_heartbeat_at'] = $now_mysql;
            $lic['updated_at']        = $now_mysql;
            $lic['cert_version']      = max( 1, (int) $lic['cert_version'] );

            $lc            = self::compute_lifecycle( $lic, $now_dt );
            $stored_status = 'DISCONNECTED' === $lc['pos_status'] || 'EXPIRED_GRACE' === $lc['pos_status'] ? 'EXPIRED' : 'ACTIVE';
            $lic['status'] = $stored_status;

            $cert = self::sign_license_row( $lic );
            if ( is_wp_error( $cert ) ) {
                $wpdb->query( 'ROLLBACK' );
                return $cert;
            }

            $wpdb->update(
                $t_lic,
                array(
                    'anon_company_id'   => $anon_id,
                    'company_hash'      => $clean_hash,
                    'activated_at'      => $activated_mysql,
                    'renewal_at'        => $renewal_mysql,
                    'status'            => $stored_status,
                    'last_heartbeat_at' => $now_mysql,
                    'updated_at'        => $now_mysql,
                ),
                array( 'id' => $lic['id'] )
            );

            $ev = self::record_event( $lic['id'], $event_type, null, array(
                'anon_company_id'        => $anon_id,
                'app_version'            => sanitize_text_field( (string) $app_version ),
                'activation_date_locked' => $locked ? 1 : 0,
                'activated_at'           => $lc['activated_at'],
                'renewal_at'             => $lc['renewal_at'],
                'effective_status'       => $lc['pos_status'],
            ) );
            Smeazy_Lic_Backup::enqueue( $event_type, array( 'license' => $lic, 'event' => $ev ) );
            $wpdb->query( 'COMMIT' );
            Smeazy_Lic_Backup::flush_best_effort( 5 );

            return array(
                'certificate'            => $cert,
                'license_id'             => $lic['id'],
                'license_key_masked'     => $lic['license_key_masked'],
                'anon_company_id'        => $anon_id,
                'product_slug'           => $lic['product_slug'],
                'plan_code'              => $lic['plan_code'],
                'activated_at'           => $lc['activated_at'],
                'renewal_at'             => $lc['renewal_at'],
                'grace_deadline_at'      => $lc['grace_deadline_at'],
                'grace_hours'            => (int) $lic['grace_hours'],
                'status'                 => $lc['pos_status'],
                'cert_version'           => (int) $lic['cert_version'],
                'activation_date_locked' => $locked,
            );
        }

        // Idempotent re-verification on the SAME company_hash
        $lic['last_heartbeat_at'] = $now_mysql;
        $cert                     = self::sign_license_row( $lic );
        if ( is_wp_error( $cert ) ) {
            $wpdb->query( 'ROLLBACK' );
            return $cert;
        }
        $wpdb->update(
            $t_lic,
            array(
                'last_heartbeat_at' => $now_mysql,
                'updated_at'        => $now_mysql,
            ),
            array( 'id' => $lic['id'] )
        );
        $wpdb->query( 'COMMIT' );

        $lc = self::compute_lifecycle( $lic, $now_dt );
        return array(
            'certificate'            => $cert,
            'license_id'             => $lic['id'],
            'license_key_masked'     => $lic['license_key_masked'],
            'anon_company_id'        => $lic['anon_company_id'],
            'product_slug'           => $lic['product_slug'],
            'plan_code'              => $lic['plan_code'],
            'activated_at'           => $lc['activated_at'],
            'renewal_at'             => $lc['renewal_at'],
            'grace_deadline_at'      => $lc['grace_deadline_at'],
            'grace_hours'            => (int) $lic['grace_hours'],
            'status'                 => $lc['pos_status'],
            'cert_version'           => (int) $lic['cert_version'],
            'activation_date_locked' => 1 === (int) $lic['activation_date_locked'],
        );
    }

    /**
     * Online Heartbeat / Check Renewal Status (`POST /wp-json/smeazy-licensing/v1/licenses/status`).
     */
    public static function check_status_for_company( $license_id, $anon_company_id, $license_key_hash = '' ) {
        global $wpdb;
        $t_lic = Smeazy_Lic_DB::table( 'licenses' );
        if ( '' !== trim( (string) $license_id ) ) {
            $lic = $wpdb->get_row(
                $wpdb->prepare( "SELECT * FROM {$t_lic} WHERE id = %s AND anon_company_id = %s LIMIT 1", $license_id, $anon_company_id ),
                ARRAY_A
            );
        } else {
            $lic = $wpdb->get_row(
                $wpdb->prepare( "SELECT * FROM {$t_lic} WHERE license_key_hash = %s AND anon_company_id = %s LIMIT 1", $license_key_hash, $anon_company_id ),
                ARRAY_A
            );
        }
        if ( ! $lic ) {
            return new WP_Error( 'LICENSE_NOT_FOUND', 'No matching bound license found.', array( 'status' => 404 ) );
        }

        $now_mysql = gmdate( 'Y-m-d H:i:s' );
        $wpdb->update( $t_lic, array( 'last_heartbeat_at' => $now_mysql ), array( 'id' => $lic['id'] ) );
        $cert = self::sign_license_row( $lic );
        if ( is_wp_error( $cert ) ) {
            return $cert;
        }
        $lc = self::compute_lifecycle( $lic );

        return array(
            'certificate'       => $cert,
            'license_id'        => $lic['id'],
            'anon_company_id'   => $lic['anon_company_id'],
            'status'            => $lc['pos_status'],
            'activated_at'      => $lc['activated_at'],
            'renewal_at'        => $lc['renewal_at'],
            'grace_deadline_at' => $lc['grace_deadline_at'],
            'cert_version'      => (int) $lic['cert_version'],
            'server_time_utc'   => gmdate( 'Y-m-d\TH:i:s\Z' ),
        );
    }

    /**
     * Admin action: Adjust activation and/or renewal dates with mandatory audit reason.
     */
    public static function admin_adjust_dates( $license_id, $new_activated_at, $new_renewal_at, $lock_activation, $reason, $admin_user_id ) {
        $clean_reason = trim( sanitize_textarea_field( (string) $reason ) );
        if ( '' === $clean_reason ) {
            return new WP_Error( 'reason_required', 'A reason note is mandatory when adjusting license dates.', array( 'status' => 422 ) );
        }

        global $wpdb;
        $t_lic = Smeazy_Lic_DB::table( 'licenses' );
        $lic   = self::get_license_by_id( $license_id );
        if ( ! $lic ) {
            return new WP_Error( 'not_found', 'License not found.', array( 'status' => 404 ) );
        }

        $old_act = $lic['activated_at'];
        $old_ren = $lic['renewal_at'];

        $act_dt = '' !== trim( (string) $new_activated_at ) ? Smeazy_Lic_Crypto::parse_utc( $new_activated_at ) : null;
        if ( '' !== trim( (string) $new_renewal_at ) ) {
            $ren_dt = Smeazy_Lic_Crypto::parse_utc( $new_renewal_at );
        } elseif ( $act_dt ) {
            $ren_dt = Smeazy_Lic_Crypto::add_calendar_months( $act_dt, max( 1, (int) $lic['renewal_cycle_months'] ) );
        } else {
            $ren_dt = null;
        }

        $new_ver = (int) $lic['cert_version'] + 1;
        $now     = gmdate( 'Y-m-d H:i:s' );

        $updates = array(
            'activated_at'           => Smeazy_Lic_Crypto::format_mysql( $act_dt ),
            'renewal_at'             => Smeazy_Lic_Crypto::format_mysql( $ren_dt ),
            'activation_date_locked' => $lock_activation ? 1 : 0,
            'cert_version'           => $new_ver,
            'updated_at'             => $now,
        );
        if ( 'SUSPENDED' !== $lic['status'] ) {
            $updates['status'] = $act_dt ? 'ACTIVE' : 'UNUSED';
        }

        $wpdb->update( $t_lic, $updates, array( 'id' => $license_id ) );
        $updated = self::get_license_by_id( $license_id );

        $ev = self::record_event( $license_id, 'ADMIN_DATE_ADJUST', $admin_user_id, array(
            'old_activated_at' => $old_act,
            'new_activated_at' => $updates['activated_at'],
            'old_renewal_at'   => $old_ren,
            'new_renewal_at'   => $updates['renewal_at'],
            'locked'           => $updates['activation_date_locked'],
            'cert_version'     => $new_ver,
            'reason'           => $clean_reason,
        ) );
        Smeazy_Lic_Backup::enqueue( 'ADMIN_DATE_ADJUST', array( 'license' => $updated, 'event' => $ev ) );
        Smeazy_Lic_Backup::flush_best_effort( 5 );

        return $updated;
    }

    public static function admin_set_suspended( $license_id, $suspend, $reason, $admin_user_id ) {
        global $wpdb;
        $lic = self::get_license_by_id( $license_id );
        if ( ! $lic ) {
            return new WP_Error( 'not_found', 'License not found.', array( 'status' => 404 ) );
        }
        $new_status = $suspend ? 'SUSPENDED' : ( empty( $lic['activated_at'] ) ? 'UNUSED' : 'ACTIVE' );
        $new_ver    = (int) $lic['cert_version'] + 1;
        $wpdb->update(
            Smeazy_Lic_DB::table( 'licenses' ),
            array(
                'status'       => $new_status,
                'cert_version' => $new_ver,
                'updated_at'   => gmdate( 'Y-m-d H:i:s' ),
            ),
            array( 'id' => $license_id )
        );
        $updated = self::get_license_by_id( $license_id );
        $ev      = self::record_event( $license_id, $suspend ? 'SUSPENDED' : 'UNSUSPENDED', $admin_user_id, array(
            'reason'       => sanitize_textarea_field( (string) $reason ),
            'cert_version' => $new_ver,
        ) );
        Smeazy_Lic_Backup::enqueue( $suspend ? 'LICENSE_SUSPENDED' : 'LICENSE_UNSUSPENDED', array( 'license' => $updated, 'event' => $ev ) );
        Smeazy_Lic_Backup::flush_best_effort( 5 );
        return $updated;
    }

    /**
     * Cooldown-protected hardware re-bind so a customer moving to a replacement PC can re-activate.
     */
    public static function rebind_hardware( $license_id, $user_id, $is_admin = false ) {
        global $wpdb;
        $lic = self::get_license_by_id( $license_id );
        if ( ! $lic ) {
            return new WP_Error( 'not_found', 'License not found.', array( 'status' => 404 ) );
        }
        if ( ! $is_admin && (int) $lic['user_id'] !== (int) $user_id ) {
            return new WP_Error( 'forbidden', 'You do not own this license.', array( 'status' => 403 ) );
        }
        if ( empty( $lic['company_hash'] ) ) {
            return new WP_Error( 'not_bound', 'This license is already unbound and ready to activate on your new machine.', array( 'status' => 409 ) );
        }

        $cooldown_days = max( 1, (int) Smeazy_Lic_Vault::get( 'rebind_cooldown_days', 30 ) );
        if ( ! $is_admin && ! empty( $lic['last_rebound_at'] ) ) {
            $last = Smeazy_Lic_Crypto::parse_utc( $lic['last_rebound_at'] );
            $next = $last->modify( '+' . $cooldown_days . ' days' );
            $now  = new DateTimeImmutable( 'now', new DateTimeZone( 'UTC' ) );
            if ( $now < $next ) {
                return new WP_Error(
                    'rebind_cooldown',
                    'Hardware re-bind is on cooldown until ' . $next->format( 'Y-m-d' ) . '. Contact support@structellect.co.ke for emergency swaps.',
                    array( 'status' => 429 )
                );
            }
        }

        $now_mysql = gmdate( 'Y-m-d H:i:s' );
        $new_ver   = (int) $lic['cert_version'] + 1;
        // Preserve original activation_date & renewal_at by locking them during hardware swap!
        $wpdb->update(
            Smeazy_Lic_DB::table( 'licenses' ),
            array(
                'company_hash'           => null,
                'activation_date_locked' => ! empty( $lic['activated_at'] ) ? 1 : (int) $lic['activation_date_locked'],
                'rebind_count'           => (int) $lic['rebind_count'] + 1,
                'last_rebound_at'        => $now_mysql,
                'cert_version'           => $new_ver,
                'updated_at'             => $now_mysql,
            ),
            array( 'id' => $license_id )
        );
        $updated = self::get_license_by_id( $license_id );
        $ev      = self::record_event( $license_id, 'HARDWARE_REBIND_RESET', $user_id, array(
            'rebind_count' => (int) $updated['rebind_count'],
            'cert_version' => $new_ver,
        ) );
        Smeazy_Lic_Backup::enqueue( 'HARDWARE_REBIND_RESET', array( 'license' => $updated, 'event' => $ev ) );
        Smeazy_Lic_Backup::flush_best_effort( 5 );

        return $updated;
    }

    public static function get_license_by_id( $license_id ) {
        global $wpdb;
        $t_lic = Smeazy_Lic_DB::table( 'licenses' );
        return $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$t_lic} WHERE id = %s LIMIT 1", $license_id ), ARRAY_A );
    }

    /**
     * Verify whether a user holds a verified purchase or admin-provisioned license for a product.
     */
    public static function user_owns_product( $user_id, $product_id, $product_slug = '' ) {
        if ( (int) $user_id <= 0 ) {
            return false;
        }
        if ( user_can( (int) $user_id, 'manage_options' ) ) {
            return true;
        }
        global $wpdb;
        $t_lic = Smeazy_Lic_DB::table( 'licenses' );
        $slug  = '' !== trim( (string) $product_slug ) ? sanitize_title( (string) $product_slug ) : '';
        if ( '' === $slug && (int) $product_id > 0 ) {
            $post = get_post( (int) $product_id );
            if ( $post ) {
                $slug = $post->post_name;
            }
        }

        if ( (int) $product_id > 0 && '' !== $slug ) {
            $found = $wpdb->get_var(
                $wpdb->prepare(
                    "SELECT id FROM {$t_lic} WHERE user_id = %d AND (product_id = %d OR product_slug = %s) AND status <> 'SUSPENDED' LIMIT 1",
                    (int) $user_id,
                    (int) $product_id,
                    $slug
                )
            );
        } elseif ( (int) $product_id > 0 ) {
            $found = $wpdb->get_var(
                $wpdb->prepare(
                    "SELECT id FROM {$t_lic} WHERE user_id = %d AND product_id = %d AND status <> 'SUSPENDED' LIMIT 1",
                    (int) $user_id,
                    (int) $product_id
                )
            );
        } else {
            $found = $wpdb->get_var(
                $wpdb->prepare(
                    "SELECT id FROM {$t_lic} WHERE user_id = %d AND product_slug = %s AND status <> 'SUSPENDED' LIMIT 1",
                    (int) $user_id,
                    $slug
                )
            );
        }
        return ! empty( $found );
    }

    /**
     * List all purchased & admin-provisioned items for a logged-in user (My Purchases dashboard).
     *
     * @param int $user_id
     * @return array<int, array<string, mixed>>
     */
    public static function list_user_purchases( $user_id ) {
        global $wpdb;
        $t_lic    = Smeazy_Lic_DB::table( 'licenses' );
        $t_orders = Smeazy_Lic_DB::table( 'orders' );

        $rows = $wpdb->get_results(
            $wpdb->prepare(
                "SELECT l.*, o.payment_ref, o.order_type, o.amount_kes, o.currency, o.status AS order_status
                 FROM {$t_lic} l
                 LEFT JOIN {$t_orders} o ON o.id = l.order_id
                 WHERE l.user_id = %d
                 ORDER BY l.created_at DESC",
                (int) $user_id
            ),
            ARRAY_A
        );

        $items = array();
        foreach ( (array) $rows as $r ) {
            $prod = self::get_product_meta( (int) $r['product_id'], (string) $r['product_slug'] );
            $lc   = self::compute_lifecycle( $r );
            $is_beta = in_array( strtoupper( (string) $r['provision_type'] ), array( 'BETA_MIGRATION', 'COMPLIMENTARY', 'PARTNER' ), true );

            $items[] = array(
                'license_id'             => $r['id'],
                'order_id'               => $r['order_id'],
                'order_ref'              => $r['payment_ref'] ? $r['payment_ref'] : 'PROVISIONED',
                'product_id'             => (int) $prod['id'],
                'product_slug'           => $prod['slug'],
                'product_name'           => $prod['name'],
                'source_label'           => $is_beta ? 'Beta Provisioned' : 'Purchased',
                'provision_type'         => $r['provision_type'],
                'license_key_masked'     => $r['license_key_masked'],
                'status'                 => $lc['portal_status'],
                'pos_status'             => $lc['pos_status'],
                'awaiting_bind'          => $lc['awaiting_bind'],
                'activation_date_locked' => $lc['activation_locked'],
                'activated_at'           => $lc['activated_at'],
                'renewal_at'             => $lc['renewal_at'],
                'grace_deadline_at'      => $lc['grace_deadline_at'],
                'days_left'              => $lc['days_left'],
                'can_offline_cert'       => ! empty( $r['anon_company_id'] ) && ! empty( $r['activated_at'] ),
                'can_rebind'             => ! empty( $r['company_hash'] ),
                'download_url'           => $prod['download_url'],
                'checkout_renew_url'     => add_query_arg(
                    array(
                        'product'    => $prod['slug'],
                        'order_type' => 'RENEWAL',
                        'license_id' => $r['id'],
                    ),
                    Smeazy_Lic_Vault::get_page_url( 'checkout_page_id', '/checkout/' )
                ),
            );
        }

        return $items;
    }

    public static function record_event( $license_id, $event_type, $actor_user_id = null, array $payload = array() ) {
        global $wpdb;
        $row = array(
            'id'            => Smeazy_Lic_Crypto::uuid_v4(),
            'license_id'    => (string) $license_id,
            'event_type'    => (string) $event_type,
            'actor_user_id' => $actor_user_id ? (int) $actor_user_id : null,
            'payload_json'  => wp_json_encode( $payload ),
            'ip_address'    => self::client_ip(),
            'created_at'    => gmdate( 'Y-m-d H:i:s' ),
        );
        $wpdb->insert( Smeazy_Lic_DB::table( 'license_events' ), $row );
        return $row;
    }

    public static function client_ip() {
        $ip = isset( $_SERVER['REMOTE_ADDR'] ) ? (string) $_SERVER['REMOTE_ADDR'] : '0.0.0.0';
        return substr( sanitize_text_field( $ip ), 0, 64 );
    }
}
