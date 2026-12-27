<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * WordPress REST API Controller (`/wp-json/smeazy-licensing/v1/*`) + DB-backed Rate Limiter.
 */
class Smeazy_Lic_Rest {
    const NS = 'smeazy-licensing/v1';

    public static function init() {
        add_action( 'rest_api_init', array( __CLASS__, 'register_routes' ) );
    }

    public static function register_routes() {
        // Agreements
        register_rest_route( self::NS, '/agreements/current', array(
            'methods'             => 'GET',
            'callback'            => array( __CLASS__, 'get_agreement' ),
            'permission_callback' => '__return_true',
        ) );

        // Checkout & Order Status Polling (Authenticated Customer)
        register_rest_route( self::NS, '/checkout/accept', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'checkout_accept' ),
            'permission_callback' => array( __CLASS__, 'require_logged_in' ),
        ) );
        register_rest_route( self::NS, '/orders/(?P<id>[a-f0-9\-]+)/status', array(
            'methods'             => 'GET',
            'callback'            => array( __CLASS__, 'order_status' ),
            'permission_callback' => array( __CLASS__, 'require_logged_in' ),
        ) );

        // Payment Webhooks (Public HTTPS; verified server-side against provider or secret token)
        register_rest_route( self::NS, '/webhooks/paystack', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'webhook_paystack' ),
            'permission_callback' => '__return_true',
        ) );
        register_rest_route( self::NS, '/webhooks/pesapal', array(
            'methods'             => array( 'GET', 'POST' ),
            'callback'            => array( __CLASS__, 'webhook_pesapal' ),
            'permission_callback' => '__return_true',
        ) );
        register_rest_route( self::NS, '/webhooks/mpesa', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'webhook_mpesa' ),
            'permission_callback' => '__return_true',
        ) );

        // Customer Self-Service ("My Purchases")
        register_rest_route( self::NS, '/me/purchases', array(
            'methods'             => 'GET',
            'callback'            => array( __CLASS__, 'me_purchases' ),
            'permission_callback' => array( __CLASS__, 'require_logged_in' ),
        ) );
        register_rest_route( self::NS, '/me/licenses/(?P<id>[a-f0-9\-]+)/reveal', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'me_reveal_license' ),
            'permission_callback' => array( __CLASS__, 'require_logged_in' ),
        ) );
        register_rest_route( self::NS, '/me/licenses/(?P<id>[a-f0-9\-]+)/offline-cert', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'me_offline_cert' ),
            'permission_callback' => array( __CLASS__, 'require_logged_in' ),
        ) );
        register_rest_route( self::NS, '/me/licenses/(?P<id>[a-f0-9\-]+)/rebind', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'me_rebind' ),
            'permission_callback' => array( __CLASS__, 'require_logged_in' ),
        ) );

        // Public POS Activation, Heartbeat & License-Gated Software Updates (Rate-Limited)
        register_rest_route( self::NS, '/licenses/activate', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'pos_activate' ),
            'permission_callback' => '__return_true',
        ) );
        register_rest_route( self::NS, '/licenses/status', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'pos_status' ),
            'permission_callback' => '__return_true',
        ) );
        register_rest_route( self::NS, '/updates/check', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'updates_check' ),
            'permission_callback' => '__return_true',
        ) );
        register_rest_route( self::NS, '/updates/manifest', array(
            'methods'             => 'GET',
            'callback'            => array( __CLASS__, 'updates_manifest' ),
            'permission_callback' => '__return_true',
        ) );
        register_rest_route( self::NS, '/updates/download', array(
            'methods'             => 'GET',
            'callback'            => array( __CLASS__, 'updates_download' ),
            'permission_callback' => '__return_true',
        ) );

        // Admin Routes (`manage_options`)
        register_rest_route( self::NS, '/admin/customers', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'admin_create_customer' ),
            'permission_callback' => array( __CLASS__, 'require_admin' ),
        ) );
        register_rest_route( self::NS, '/admin/licenses/provision', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'admin_provision' ),
            'permission_callback' => array( __CLASS__, 'require_admin' ),
        ) );
        register_rest_route( self::NS, '/admin/orders/(?P<id>[a-f0-9\-]+)/verify', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'admin_verify_order' ),
            'permission_callback' => array( __CLASS__, 'require_admin' ),
        ) );
        register_rest_route( self::NS, '/admin/licenses/(?P<id>[a-f0-9\-]+)/adjust-dates', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'admin_adjust_dates' ),
            'permission_callback' => array( __CLASS__, 'require_admin' ),
        ) );
        register_rest_route( self::NS, '/admin/licenses/(?P<id>[a-f0-9\-]+)/status', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'admin_toggle_status' ),
            'permission_callback' => array( __CLASS__, 'require_admin' ),
        ) );
        register_rest_route( self::NS, '/admin/backup/sync', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'admin_backup_sync' ),
            'permission_callback' => array( __CLASS__, 'require_admin' ),
        ) );
    }

    public static function require_logged_in() {
        return is_user_logged_in()
            ? true
            : new WP_Error( 'rest_not_logged_in', 'Please sign in to continue.', array( 'status' => 401 ) );
    }

    public static function require_admin() {
        return current_user_can( 'manage_options' )
            ? true
            : new WP_Error( 'rest_forbidden', 'Administrator access required.', array( 'status' => 403 ) );
    }

    private static function check_rate_limit( $bucket, $max_hits, $window_secs ) {
        global $wpdb;
        $table  = Smeazy_Lic_DB::table( 'rate_limits' );
        $window = (int) floor( time() / max( 10, (int) $window_secs ) ) * max( 10, (int) $window_secs );
        $key    = substr( hash( 'sha256', (string) $bucket ), 0, 64 );
        $now    = gmdate( 'Y-m-d H:i:s' );

        $wpdb->query(
            $wpdb->prepare(
                "INSERT INTO {$table} (bucket_key, window_start, hit_count, updated_at)
                 VALUES (%s, %d, 1, %s)
                 ON DUPLICATE KEY UPDATE hit_count = hit_count + 1, updated_at = VALUES(updated_at)",
                $key,
                $window,
                $now
            )
        );
        $hits = (int) $wpdb->get_var(
            $wpdb->prepare( "SELECT hit_count FROM {$table} WHERE bucket_key = %s AND window_start = %d", $key, $window )
        );
        if ( $hits > (int) $max_hits ) {
            return new WP_Error( 'RATE_LIMITED', 'Too many requests. Please wait a few minutes and try again.', array( 'status' => 429 ) );
        }
        return true;
    }

    public static function get_agreement() {
        $row = Smeazy_Lic_Licenses::get_current_agreement();
        return rest_ensure_response( array(
            'version_code'   => $row['version_code'],
            'title'          => $row['title'],
            'content_sha256' => $row['content_sha256'],
            'canonical_text' => $row['canonical_text'],
            'published_at'   => $row['published_at'],
        ) );
    }

    public static function checkout_accept( WP_REST_Request $req ) {
        $params = $req->get_json_params();
        if ( ! is_array( $params ) ) {
            $params = $req->get_params();
        }
        $res = Smeazy_Lic_Licenses::accept_checkout_and_create_order( get_current_user_id(), $params );
        return is_wp_error( $res ) ? $res : new WP_REST_Response( $res, 201 );
    }

    public static function order_status( WP_REST_Request $req ) {
        global $wpdb;
        $order_id = sanitize_text_field( (string) $req['id'] );
        $order    = $wpdb->get_row(
            $wpdb->prepare( 'SELECT * FROM ' . Smeazy_Lic_DB::table( 'orders' ) . ' WHERE id = %s LIMIT 1', $order_id ),
            ARRAY_A
        );
        if ( ! $order ) {
            return new WP_Error( 'not_found', 'Order not found.', array( 'status' => 404 ) );
        }
        if ( (int) $order['user_id'] !== get_current_user_id() && ! current_user_can( 'manage_options' ) ) {
            return new WP_Error( 'forbidden', 'Access denied.', array( 'status' => 403 ) );
        }

        // If returning from Paystack while still PENDING, actively verify server-side via GET /transaction/verify/{ref}
        if ( 'PENDING' === $order['status'] && 'PAYSTACK' === $order['payment_provider'] ) {
            $ref   = ! empty( $order['external_tracking_id'] ) ? (string) $order['external_tracking_id'] : (string) $order['payment_ref'];
            $check = Smeazy_Lic_Gateways::verify_paystack_transaction( $ref, (float) $order['amount_kes'], (string) $order['currency'] );
            if ( ! is_wp_error( $check ) && ! empty( $check['verified'] ) ) {
                $note = sprintf( 'Paystack:%s (%s/%s)', $check['reference'], $check['channel'], $check['domain'] );
                Smeazy_Lic_Licenses::fulfill_verified_order( $order['id'], null, $note );
                $order['status'] = 'VERIFIED';
            } elseif ( ! is_wp_error( $check ) && in_array( $check['tx_status'], array( 'failed', 'reversed' ), true ) ) {
                $wpdb->update(
                    Smeazy_Lic_DB::table( 'orders' ),
                    array(
                        'status'     => 'FAILED',
                        'notes'      => trim( (string) $order['notes'] . ' | PAYSTACK_FAIL:' . $check['gateway_response'] ),
                        'updated_at' => gmdate( 'Y-m-d H:i:s' ),
                    ),
                    array( 'id' => $order['id'] )
                );
                $order['status'] = 'FAILED';
            }
        }

        // If returning from PesaPal with tracking ID while still PENDING, actively verify server-side
        if ( 'PENDING' === $order['status'] && 'PESAPAL' === $order['payment_provider'] && ! empty( $order['external_tracking_id'] ) ) {
            $check = Smeazy_Lic_Gateways::verify_pesapal_transaction( $order['external_tracking_id'] );
            if ( ! is_wp_error( $check ) && ! empty( $check['verified'] ) ) {
                Smeazy_Lic_Licenses::fulfill_verified_order( $order['id'], null, 'PesaPal:' . $check['confirmation_code'] );
                $order['status'] = 'VERIFIED';
            }
        }

        $redirect_url = null;
        if ( 'VERIFIED' === $order['status'] ) {
            $redirect_url = add_query_arg(
                'highlight',
                $order['id'],
                Smeazy_Lic_Vault::get_page_url( 'my_purchases_page_id', '/my-purchases/' )
            );
        }

        return rest_ensure_response( array(
            'order_id'     => $order['id'],
            'payment_ref'  => $order['payment_ref'],
            'status'       => $order['status'],
            'redirect_url' => $redirect_url,
        ) );
    }

    public static function webhook_paystack( WP_REST_Request $req ) {
        $raw_body = (string) $req->get_body();
        $sig      = (string) $req->get_header( 'x-paystack-signature' );
        if ( '' === $sig && ! empty( $_SERVER['HTTP_X_PAYSTACK_SIGNATURE'] ) ) {
            $sig = (string) wp_unslash( $_SERVER['HTTP_X_PAYSTACK_SIGNATURE'] );
        }
        if ( ! Smeazy_Lic_Gateways::verify_paystack_webhook_signature( $raw_body, $sig ) ) {
            return new WP_Error( 'invalid_paystack_signature', 'Invalid X-Paystack-Signature HMAC-SHA512 header.', array( 'status' => 401 ) );
        }

        $payload = json_decode( $raw_body, true );
        if ( ! is_array( $payload ) || empty( $payload['event'] ) ) {
            return new WP_Error( 'invalid_payload', 'Malformed Paystack webhook JSON.', array( 'status' => 400 ) );
        }

        $event = (string) $payload['event'];
        if ( 'charge.success' !== $event ) {
            return rest_ensure_response( array( 'received' => true, 'ignored_event' => $event ) );
        }

        $data = isset( $payload['data'] ) && is_array( $payload['data'] ) ? $payload['data'] : array();
        $ref  = sanitize_text_field( (string) ( $data['reference'] ?? '' ) );
        if ( '' === $ref ) {
            return new WP_Error( 'missing_reference', 'Paystack charge.success missing reference.', array( 'status' => 400 ) );
        }

        global $wpdb;
        $order = $wpdb->get_row(
            $wpdb->prepare(
                'SELECT * FROM ' . Smeazy_Lic_DB::table( 'orders' ) . ' WHERE payment_ref = %s OR external_tracking_id = %s LIMIT 1',
                $ref,
                $ref
            ),
            ARRAY_A
        );
        if ( ! $order ) {
            return rest_ensure_response( array( 'received' => true, 'matched' => false ) );
        }

        // Cross-check paid amount & currency before fulfillment (plus live server verify as defense-in-depth)
        $paid_minor     = (int) ( $data['amount'] ?? 0 );
        $expected_minor = (int) round( (float) $order['amount_kes'] * 100 );
        $paid_currency  = strtoupper( (string) ( $data['currency'] ?? '' ) );
        if ( $paid_minor < $expected_minor || strtoupper( (string) $order['currency'] ) !== $paid_currency ) {
            return new WP_Error( 'amount_mismatch', 'Paystack paid amount or currency does not match order.', array( 'status' => 422 ) );
        }

        $verified = Smeazy_Lic_Gateways::verify_paystack_transaction( $ref, (float) $order['amount_kes'], (string) $order['currency'] );
        if ( ! is_wp_error( $verified ) && ! empty( $verified['verified'] ) ) {
            $note = sprintf( 'PaystackWebhook:%s (%s/%s)', $verified['reference'], $verified['channel'], $verified['domain'] );
            Smeazy_Lic_Licenses::fulfill_verified_order( $order['id'], null, $note );
        }

        return rest_ensure_response( array(
            'received'  => true,
            'matched'   => true,
            'order_id'  => $order['id'],
            'reference' => $ref,
        ) );
    }

    public static function webhook_pesapal( WP_REST_Request $req ) {
        $tracking_id = sanitize_text_field( (string) ( $req->get_param( 'OrderTrackingId' ) ?: $req->get_param( 'orderTrackingId' ) ) );
        if ( '' === $tracking_id ) {
            return new WP_Error( 'missing_tracking', 'OrderTrackingId is required.', array( 'status' => 400 ) );
        }

        $verify = Smeazy_Lic_Gateways::verify_pesapal_transaction( $tracking_id );
        if ( is_wp_error( $verify ) ) {
            return $verify;
        }

        global $wpdb;
        $order = $wpdb->get_row(
            $wpdb->prepare(
                'SELECT * FROM ' . Smeazy_Lic_DB::table( 'orders' ) . ' WHERE external_tracking_id = %s OR payment_ref = %s LIMIT 1',
                $tracking_id,
                $verify['merchant_ref']
            ),
            ARRAY_A
        );
        if ( ! $order ) {
            return new WP_Error( 'order_not_found', 'Matching order not found.', array( 'status' => 404 ) );
        }

        if ( ! empty( $verify['verified'] ) ) {
            Smeazy_Lic_Licenses::fulfill_verified_order( $order['id'], null, 'PesaPal:' . $verify['confirmation_code'] );
        }

        return rest_ensure_response( array(
            'orderNotificationType' => 'IPNCHANGE',
            'orderTrackingId'       => $tracking_id,
            'orderMerchantReference'=> $order['payment_ref'],
            'status'                => 200,
        ) );
    }

    public static function webhook_mpesa( WP_REST_Request $req ) {
        $provided = (string) $req->get_param( 'token' );
        $expected = Smeazy_Lic_Gateways::get_mpesa_webhook_secret();
        if ( '' === $provided || ! hash_equals( $expected, $provided ) ) {
            return new WP_Error( 'invalid_webhook_token', 'Unauthorized M-Pesa callback token.', array( 'status' => 403 ) );
        }

        $body   = $req->get_json_params();
        $parsed = Smeazy_Lic_Gateways::parse_daraja_callback( is_array( $body ) ? $body : array() );
        if ( is_wp_error( $parsed ) ) {
            return $parsed;
        }

        global $wpdb;
        $order = $wpdb->get_row(
            $wpdb->prepare(
                'SELECT * FROM ' . Smeazy_Lic_DB::table( 'orders' ) . ' WHERE external_tracking_id = %s LIMIT 1',
                $parsed['checkout_request_id']
            ),
            ARRAY_A
        );
        if ( $order && ! empty( $parsed['verified'] ) ) {
            Smeazy_Lic_Licenses::fulfill_verified_order( $order['id'], null, 'MPESA:' . $parsed['receipt'] );
        } elseif ( $order && 0 !== (int) $parsed['result_code'] && 'PENDING' === $order['status'] ) {
            $wpdb->update(
                Smeazy_Lic_DB::table( 'orders' ),
                array(
                    'status'     => 'FAILED',
                    'notes'      => trim( (string) $order['notes'] . ' | MPESA_FAIL:' . $parsed['result_desc'] ),
                    'updated_at' => gmdate( 'Y-m-d H:i:s' ),
                ),
                array( 'id' => $order['id'] )
            );
        }

        return rest_ensure_response( array(
            'ResultCode' => 0,
            'ResultDesc' => 'Accepted',
        ) );
    }

    public static function me_purchases() {
        return rest_ensure_response( array(
            'purchases' => Smeazy_Lic_Licenses::list_user_purchases( get_current_user_id() ),
        ) );
    }

    public static function me_reveal_license( WP_REST_Request $req ) {
        $lic = Smeazy_Lic_Licenses::get_license_by_id( sanitize_text_field( (string) $req['id'] ) );
        if ( ! $lic ) {
            return new WP_Error( 'not_found', 'License not found.', array( 'status' => 404 ) );
        }
        if ( (int) $lic['user_id'] !== get_current_user_id() && ! current_user_can( 'manage_options' ) ) {
            return new WP_Error( 'forbidden', 'Access denied.', array( 'status' => 403 ) );
        }
        $plain = Smeazy_Lic_Vault::decrypt( (string) $lic['license_key_enc'] );
        if ( '' === $plain ) {
            return new WP_Error( 'decrypt_error', 'Unable to decrypt license key. Verify SMEAZY_MASTER_KEY in wp-config.php.', array( 'status' => 500 ) );
        }
        Smeazy_Lic_Licenses::record_event( $lic['id'], 'KEY_REVEALED_BY_OWNER', get_current_user_id() );
        return rest_ensure_response( array(
            'license_id'  => $lic['id'],
            'license_key' => $plain,
        ) );
    }

    public static function me_offline_cert( WP_REST_Request $req ) {
        $lic = Smeazy_Lic_Licenses::get_license_by_id( sanitize_text_field( (string) $req['id'] ) );
        if ( ! $lic ) {
            return new WP_Error( 'not_found', 'License not found.', array( 'status' => 404 ) );
        }
        if ( (int) $lic['user_id'] !== get_current_user_id() && ! current_user_can( 'manage_options' ) ) {
            return new WP_Error( 'forbidden', 'Access denied.', array( 'status' => 403 ) );
        }
        $cert = Smeazy_Lic_Licenses::sign_license_row( $lic );
        if ( is_wp_error( $cert ) ) {
            return $cert;
        }
        Smeazy_Lic_Licenses::record_event( $lic['id'], 'OFFLINE_CERT_EXPORTED', get_current_user_id() );
        return rest_ensure_response( array(
            'license_id'  => $lic['id'],
            'certificate' => $cert,
        ) );
    }

    public static function me_rebind( WP_REST_Request $req ) {
        $res = Smeazy_Lic_Licenses::rebind_hardware(
            sanitize_text_field( (string) $req['id'] ),
            get_current_user_id(),
            current_user_can( 'manage_options' )
        );
        return is_wp_error( $res ) ? $res : rest_ensure_response( array(
            'rebound'    => true,
            'license_id' => $res['id'],
            'message'    => 'Hardware binding cleared. You can now activate this License Number on your replacement company installation.',
        ) );
    }

    public static function pos_activate( WP_REST_Request $req ) {
        $limit = self::check_rate_limit(
            'activate:' . Smeazy_Lic_Licenses::client_ip(),
            (int) Smeazy_Lic_Vault::get( 'rate_limit_activate', 20 ),
            (int) Smeazy_Lic_Vault::get( 'rate_limit_window_secs', 300 )
        );
        if ( is_wp_error( $limit ) ) {
            return $limit;
        }
        $body = $req->get_json_params();
        if ( ! is_array( $body ) ) {
            $body = $req->get_params();
        }
        $res = Smeazy_Lic_Licenses::activate_for_company(
            (string) ( $body['license_key'] ?? '' ),
            (string) ( $body['company_hash'] ?? '' ),
            (string) ( $body['app_version'] ?? '' )
        );
        return is_wp_error( $res ) ? $res : rest_ensure_response( $res );
    }

    public static function pos_status( WP_REST_Request $req ) {
        $limit = self::check_rate_limit( 'status:' . Smeazy_Lic_Licenses::client_ip(), 60, 300 );
        if ( is_wp_error( $limit ) ) {
            return $limit;
        }
        $body = $req->get_json_params();
        if ( ! is_array( $body ) ) {
            $body = $req->get_params();
        }
        $res = Smeazy_Lic_Licenses::check_status_for_company(
            (string) ( $body['license_id'] ?? '' ),
            (string) ( $body['anon_company_id'] ?? '' ),
            (string) ( $body['license_key_hash'] ?? '' )
        );
        return is_wp_error( $res ) ? $res : rest_ensure_response( $res );
    }

    public static function admin_create_customer( WP_REST_Request $req ) {
        $body  = $req->get_json_params();
        $email = sanitize_email( (string) ( $body['email'] ?? '' ) );
        $name  = sanitize_text_field( (string) ( $body['full_name'] ?? '' ) );
        $phone = sanitize_text_field( (string) ( $body['phone'] ?? '' ) );
        $note  = sanitize_text_field( (string) ( $body['company_label'] ?? '' ) );

        if ( '' === $email || ! is_email( $email ) ) {
            return new WP_Error( 'invalid_email', 'Provide a valid email address.', array( 'status' => 422 ) );
        }
        if ( email_exists( $email ) ) {
            return new WP_Error( 'email_exists', 'An account with this email already exists.', array( 'status' => 409 ) );
        }

        $pass     = ! empty( $body['password'] ) ? (string) $body['password'] : wp_generate_password( 20, true, true );
        $username = sanitize_user( current( explode( '@', $email ) ), true );
        if ( username_exists( $username ) ) {
            $username .= '_' . strtolower( wp_generate_password( 4, false, false ) );
        }
        $uid = wp_create_user( $username, $pass, $email );
        if ( is_wp_error( $uid ) ) {
            return $uid;
        }
        wp_update_user( array(
            'ID'           => $uid,
            'display_name' => '' !== $name ? $name : $username,
            'role'         => 'smeazy_customer',
        ) );
        update_user_meta( $uid, '_smeazy_phone', $phone );
        update_user_meta( $uid, '_smeazy_company_label', $note );

        $reset_url = '';
        if ( ! empty( $body['send_reset_link'] ) ) {
            $u   = get_userdata( $uid );
            $key = get_password_reset_key( $u );
            if ( ! is_wp_error( $key ) ) {
                $reset_url = network_site_url( 'wp-login.php?action=rp&key=' . rawurlencode( $key ) . '&login=' . rawurlencode( $u->user_login ), 'login' );
            }
        }

        return new WP_REST_Response( array(
            'user_id'   => (int) $uid,
            'email'     => $email,
            'full_name' => $name,
            'reset_url' => $reset_url,
        ), 201 );
    }

    public static function admin_provision( WP_REST_Request $req ) {
        $body = $req->get_json_params();
        $res  = Smeazy_Lic_Licenses::admin_provision_license( is_array( $body ) ? $body : array(), get_current_user_id() );
        return is_wp_error( $res ) ? $res : new WP_REST_Response( $res, 201 );
    }

    public static function admin_verify_order( WP_REST_Request $req ) {
        $body = $req->get_json_params();
        $note = is_array( $body ) && ! empty( $body['note'] ) ? (string) $body['note'] : 'Manual Admin Approval';
        $res  = Smeazy_Lic_Licenses::fulfill_verified_order( sanitize_text_field( (string) $req['id'] ), get_current_user_id(), $note );
        return is_wp_error( $res ) ? $res : rest_ensure_response( $res );
    }

    public static function admin_adjust_dates( WP_REST_Request $req ) {
        $body = $req->get_json_params();
        $res  = Smeazy_Lic_Licenses::admin_adjust_dates(
            sanitize_text_field( (string) $req['id'] ),
            (string) ( $body['activated_at'] ?? '' ),
            (string) ( $body['renewal_at'] ?? '' ),
            ! empty( $body['activation_date_locked'] ),
            (string) ( $body['reason'] ?? '' ),
            get_current_user_id()
        );
        return is_wp_error( $res ) ? $res : rest_ensure_response( $res );
    }

    public static function admin_toggle_status( WP_REST_Request $req ) {
        $body    = $req->get_json_params();
        $suspend = 'SUSPENDED' === strtoupper( (string) ( $body['status'] ?? '' ) );
        $res     = Smeazy_Lic_Licenses::admin_set_suspended(
            sanitize_text_field( (string) $req['id'] ),
            $suspend,
            (string) ( $body['reason'] ?? '' ),
            get_current_user_id()
        );
        return is_wp_error( $res ) ? $res : rest_ensure_response( $res );
    }

    /**
     * License-Gated Software Update Check (`POST /wp-json/smeazy-licensing/v1/updates/check`).
     * Requires a cryptographically valid Ed25519 SMZCERT1 certificate belonging to an
     * ACTIVE or EXPIRED_GRACE license; blocks DISCONNECTED (402), SUSPENDED (403), or forged certs (403).
     */
    public static function updates_check( WP_REST_Request $req ) {
        $limit = self::check_rate_limit( 'updates:' . Smeazy_Lic_Licenses::client_ip(), 30, 300 );
        if ( is_wp_error( $limit ) ) {
            return $limit;
        }
        $body = $req->get_json_params();
        if ( ! is_array( $body ) ) {
            $body = $req->get_params();
        }

        $cert_str        = trim( (string) ( $body['certificate'] ?? '' ) );
        $product_slug    = sanitize_title( (string) ( $body['product_slug'] ?? 'smeazy-pos' ) );
        $current_version = sanitize_text_field( (string) ( $body['current_version'] ?? '0.0.0' ) );
        $target          = sanitize_key( (string) ( $body['target'] ?? 'windows' ) );
        $arch            = sanitize_key( (string) ( $body['arch'] ?? 'x86_64' ) );
        $channel         = 'beta' === strtolower( (string) ( $body['channel'] ?? '' ) ) ? 'beta' : 'stable';

        if ( '' === $cert_str ) {
            return new WP_Error( 'LICENSE_REQUIRED', 'An active SMEazy license certificate is required to check for software updates.', array( 'status' => 403 ) );
        }

        $verified = Smeazy_Lic_Crypto::verify_certificate( $cert_str );
        if ( is_wp_error( $verified ) ) {
            return $verified;
        }

        $lic = Smeazy_Lic_Licenses::get_license_by_id( (string) $verified['license_id'] );
        if ( ! $lic ) {
            return new WP_Error( 'LICENSE_NOT_FOUND', 'License record not found on server.', array( 'status' => 403 ) );
        }
        if ( empty( $lic['anon_company_id'] ) || ! hash_equals( (string) $lic['anon_company_id'], (string) $verified['anon_company_id'] ) ) {
            return new WP_Error( 'COMPANY_MISMATCH', 'License certificate does not match the bound company record.', array( 'status' => 403 ) );
        }

        $life = Smeazy_Lic_Licenses::compute_lifecycle( $lic );
        if ( 'SUSPENDED' === $life['pos_status'] ) {
            return new WP_Error( 'LICENSE_SUSPENDED', 'This license has been suspended. Contact support@structellect.co.ke.', array( 'status' => 403 ) );
        }
        if ( 'DISCONNECTED' === $life['pos_status'] || 'UNUSED' === $life['pos_status'] ) {
            return new WP_Error(
                'LICENSE_DISCONNECTED',
                'Your SMEazy POS license has expired. Please renew at https://smeazy.structellect.co.ke/my-purchases/ to receive software updates.',
                array( 'status' => 402 )
            );
        }

        Smeazy_Lic_Licenses::record_event( $lic['id'], 'UPDATE_CHECK', null, array(
            'product_slug'    => $product_slug,
            'current_version' => $current_version,
            'target'          => $target . '-' . $arch,
            'license_status'  => $life['pos_status'],
        ) );

        if ( ! class_exists( 'Smeazy_Cat_Releases' ) ) {
            return rest_ensure_response( array(
                'available'       => false,
                'current_version' => $current_version,
                'version'         => $current_version,
                'license_status'  => $life['pos_status'],
                'notes'           => null,
            ) );
        }

        $match = Smeazy_Cat_Releases::find_latest_update_for_target( $product_slug, $target . '-' . $arch, $channel );
        if ( ! $match ) {
            return rest_ensure_response( array(
                'available'       => false,
                'current_version' => $current_version,
                'version'         => $current_version,
                'license_status'  => $life['pos_status'],
                'notes'           => null,
            ) );
        }

        $rel        = $match['release'];
        $file       = $match['file'];
        $latest_ver = ltrim( (string) $rel['version'], 'vV' );
        $cur_ver    = ltrim( $current_version, 'vV' );

        if ( ! version_compare( $latest_ver, $cur_ver, '>' ) ) {
            return rest_ensure_response( array(
                'available'       => false,
                'current_version' => $cur_ver,
                'version'         => $latest_ver,
                'license_status'  => $life['pos_status'],
                'notes'           => (string) ( $rel['changelog'] ?? '' ),
            ) );
        }

        $token        = Smeazy_Lic_Crypto::mint_update_token( $lic['id'], (int) $file['id'], 900 );
        $download_url = add_query_arg( 'token', rawurlencode( $token ), rest_url( self::NS . '/updates/download' ) );
        $manifest_url = add_query_arg( 'token', rawurlencode( $token ), rest_url( self::NS . '/updates/manifest' ) );
        $pub_date     = ! empty( $rel['release_date'] ) ? $rel['release_date'] . 'T00:00:00Z' : gmdate( 'Y-m-d\TH:i:s\Z' );

        return rest_ensure_response( array(
            'available'       => true,
            'current_version' => $cur_ver,
            'version'         => $latest_ver,
            'notes'           => (string) ( $rel['changelog'] ?? '' ),
            'pub_date'        => $pub_date,
            'url'             => $download_url,
            'manifest_url'    => $manifest_url,
            'signature'       => (string) ( $file['updater_sig'] ?? '' ),
            'sha256'          => (string) ( $file['sha256'] ?? '' ),
            'file_size'       => (int) ( $file['file_size'] ?? 0 ),
            'file_name'       => (string) ( $file['file_name'] ?? '' ),
            'license_status'  => $life['pos_status'],
            'portal_url'      => home_url( '/' . $product_slug . '/downloads/' ),
        ) );
    }

    /**
     * Tauri v2 Updater Manifest Endpoint (`GET /wp-json/smeazy-licensing/v1/updates/manifest?token=...`).
     * Serves the exact `{ version, notes, pub_date, url, signature }` schema expected by `tauri-plugin-updater`.
     */
    public static function updates_manifest( WP_REST_Request $req ) {
        $tok = Smeazy_Lic_Crypto::verify_update_token( (string) $req->get_param( 'token' ) );
        if ( is_wp_error( $tok ) ) {
            return $tok;
        }
        $lic = Smeazy_Lic_Licenses::get_license_by_id( (string) $tok['lid'] );
        if ( ! $lic ) {
            return new WP_Error( 'LICENSE_NOT_FOUND', 'License not found.', array( 'status' => 403 ) );
        }
        $life = Smeazy_Lic_Licenses::compute_lifecycle( $lic );
        if ( 'ACTIVE' !== $life['pos_status'] && 'EXPIRED_GRACE' !== $life['pos_status'] ) {
            return new WP_Error( 'LICENSE_DISCONNECTED', 'Active license required.', array( 'status' => 402 ) );
        }
        if ( ! class_exists( 'Smeazy_Cat_Releases' ) ) {
            return new WP_Error( 'CATALOG_INACTIVE', 'SMEazy Digital Catalog plugin is not active.', array( 'status' => 500 ) );
        }
        $row = Smeazy_Cat_Releases::get_file_with_release( (int) $tok['fid'] );
        if ( ! $row ) {
            return new WP_Error( 'FILE_NOT_FOUND', 'Release installer not found.', array( 'status' => 404 ) );
        }

        $download_url = add_query_arg( 'token', rawurlencode( (string) $req->get_param( 'token' ) ), rest_url( self::NS . '/updates/download' ) );
        $pub_date     = ! empty( $row['release_date'] ) ? $row['release_date'] . 'T00:00:00Z' : gmdate( 'Y-m-d\TH:i:s\Z' );

        return rest_ensure_response( array(
            'version'   => ltrim( (string) $row['release_version'], 'vV' ),
            'notes'     => (string) ( $row['release_notes'] ?? '' ),
            'pub_date'  => $pub_date,
            'url'       => $download_url,
            'signature' => (string) ( $row['updater_sig'] ?? '' ),
        ) );
    }

    /**
     * Time-Limited Licensed Binary Streaming (`GET /wp-json/smeazy-licensing/v1/updates/download?token=...`).
     */
    public static function updates_download( WP_REST_Request $req ) {
        $tok = Smeazy_Lic_Crypto::verify_update_token( (string) $req->get_param( 'token' ) );
        if ( is_wp_error( $tok ) ) {
            return $tok;
        }
        $lic = Smeazy_Lic_Licenses::get_license_by_id( (string) $tok['lid'] );
        if ( ! $lic ) {
            return new WP_Error( 'LICENSE_NOT_FOUND', 'License not found.', array( 'status' => 403 ) );
        }
        $life = Smeazy_Lic_Licenses::compute_lifecycle( $lic );
        if ( 'ACTIVE' !== $life['pos_status'] && 'EXPIRED_GRACE' !== $life['pos_status'] ) {
            return new WP_Error( 'LICENSE_DISCONNECTED', 'Active license required to download updates.', array( 'status' => 402 ) );
        }
        if ( ! class_exists( 'Smeazy_Cat_Releases' ) ) {
            return new WP_Error( 'CATALOG_INACTIVE', 'SMEazy Digital Catalog plugin is not active.', array( 'status' => 500 ) );
        }
        $row = Smeazy_Cat_Releases::get_file_with_release( (int) $tok['fid'] );
        if ( ! $row ) {
            return new WP_Error( 'FILE_NOT_FOUND', 'Release installer not found.', array( 'status' => 404 ) );
        }

        Smeazy_Lic_Licenses::record_event( $lic['id'], 'UPDATE_DOWNLOAD', null, array(
            'file_id'   => (int) $row['id'],
            'file_name' => (string) $row['file_name'],
            'version'   => (string) $row['release_version'],
        ) );

        return Smeazy_Cat_Releases::stream_file_row( $row );
    }

    public static function admin_backup_sync( WP_REST_Request $req ) {
        $body = $req->get_json_params();
        $mode = is_array( $body ) && ! empty( $body['mode'] ) ? (string) $body['mode'] : 'flush';
        if ( 'snapshot' === $mode ) {
            $res = Smeazy_Lic_Backup::push_daily_snapshot();
            return is_wp_error( $res ) ? $res : rest_ensure_response( $res );
        }
        return rest_ensure_response( Smeazy_Lic_Backup::flush_pending( 100 ) );
    }
}
