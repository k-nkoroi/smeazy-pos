<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Payment gateway adapters for SMEazy Licensing Engine:
 * - Paystack API (Sandbox Test & Live keys, Initialize Transaction, Server-Side Verify, HMAC-SHA512 Webhook)
 * - PesaPal API 3.0 (OAuth token, SubmitOrderRequest, server-side GetTransactionStatus verification)
 * - Safaricom Daraja M-Pesa STK Push (OAuth token, processrequest, webhook secret verification)
 * - Manual / Bank Transfer (human admin approval flow)
 */
class Smeazy_Lic_Gateways {
    public static function available_gateways() {
        $list = array();
        if ( (bool) Smeazy_Lic_Vault::get( 'paystack_enabled', 0 ) ) {
            $is_sandbox = 'live' !== Smeazy_Lic_Vault::get( 'paystack_env', 'sandbox' );
            $list[]     = array(
                'id'    => 'PAYSTACK',
                'label' => $is_sandbox
                    ? 'Paystack — Cards & M-Pesa (Sandbox Test)'
                    : 'Paystack (Cards, M-Pesa & Bank)',
                'note'  => $is_sandbox
                    ? 'Sandbox test mode active — instant automated license unlock.'
                    : 'Instant automated verification via Paystack (Visa, Mastercard, M-Pesa).',
            );
        }
        if ( (bool) Smeazy_Lic_Vault::get( 'pesapal_enabled', 0 ) ) {
            $list[] = array(
                'id'    => 'PESAPAL',
                'label' => 'PesaPal (Cards, Mobile Money & Bank)',
                'note'  => 'Instant automated verification after checkout.',
            );
        }
        if ( (bool) Smeazy_Lic_Vault::get( 'daraja_enabled', 0 ) ) {
            $list[] = array(
                'id'    => 'MPESA',
                'label' => 'M-Pesa STK Push (Safaricom Daraja)',
                'note'  => 'Receive a prompt on your phone for instant license unlock.',
            );
        }
        if ( (bool) Smeazy_Lic_Vault::get( 'manual_enabled', 1 ) || empty( $list ) ) {
            $list[] = array(
                'id'    => 'MANUAL_ADMIN',
                'label' => 'Manual M-Pesa Paybill / Bank Transfer',
                'note'  => 'License unlocks as soon as Structellect billing confirms your transfer.',
            );
        }
        return $list;
    }

    public static function paystack_base_url() {
        return 'https://api.paystack.co';
    }

    public static function paystack_env() {
        return 'live' === Smeazy_Lic_Vault::get( 'paystack_env', 'sandbox' ) ? 'live' : 'sandbox';
    }

    public static function paystack_active_secret_key() {
        $key_name = 'live' === self::paystack_env() ? 'paystack_live_secret_key' : 'paystack_test_secret_key';
        return Smeazy_Lic_Vault::get_secret( $key_name );
    }

    public static function paystack_active_public_key() {
        $key_name = 'live' === self::paystack_env() ? 'paystack_live_public_key' : 'paystack_test_public_key';
        return Smeazy_Lic_Vault::get_secret( $key_name );
    }

    public static function get_paystack_webhook_url() {
        return rest_url( 'smeazy-licensing/v1/webhooks/paystack' );
    }

    public static function pesapal_base_url() {
        return 'live' === Smeazy_Lic_Vault::get( 'pesapal_env', 'sandbox' )
            ? 'https://pay.pesapal.com/v3'
            : 'https://cybqa.pesapal.com/pesapalv3';
    }

    public static function daraja_base_url() {
        return 'live' === Smeazy_Lic_Vault::get( 'daraja_env', 'sandbox' )
            ? 'https://api.safaricom.co.ke'
            : 'https://sandbox.safaricom.co.ke';
    }

    public static function get_mpesa_webhook_secret() {
        $sec = Smeazy_Lic_Vault::get_secret( 'mpesa_webhook_token' );
        if ( '' === $sec ) {
            $sec = bin2hex( random_bytes( 16 ) );
            Smeazy_Lic_Vault::set_secret( 'mpesa_webhook_token', $sec );
        }
        return $sec;
    }

    public static function get_mpesa_callback_url() {
        return add_query_arg(
            'token',
            self::get_mpesa_webhook_secret(),
            rest_url( 'smeazy-licensing/v1/webhooks/mpesa' )
        );
    }

    /**
     * Initiate payment for a newly created PENDING order.
     *
     * @param array<string, mixed> $order
     * @param WP_User              $user
     * @param array<string, mixed> $product_meta
     * @param string               $phone
     * @return array<string, mixed>|WP_Error
     */
    public static function initiate_payment( array $order, WP_User $user, array $product_meta, $phone = '' ) {
        $provider = strtoupper( (string) $order['payment_provider'] );

        if ( 'PAYSTACK' === $provider ) {
            return self::initiate_paystack( $order, $user, $product_meta );
        }
        if ( 'PESAPAL' === $provider ) {
            return self::initiate_pesapal( $order, $user, $product_meta );
        }
        if ( 'MPESA' === $provider ) {
            return self::initiate_daraja_stk( $order, $product_meta, $phone );
        }

        // Manual / Bank transfer
        $instructions = (string) Smeazy_Lic_Vault::get( 'manual_instructions' );
        Smeazy_Lic_Mailer::render_and_send(
            $user->user_email,
            'manual_pending',
            array(
                'name'                => $user->display_name ? $user->display_name : $user->user_login,
                'product_name'        => $product_meta['name'],
                'order_ref'           => $order['payment_ref'],
                'amount_kes'          => number_format( (float) $order['amount_kes'], 0 ),
                'manual_instructions' => $instructions,
            )
        );

        return array(
            'mode'         => 'MANUAL',
            'order_id'     => $order['id'],
            'payment_ref'  => $order['payment_ref'],
            'amount_kes'   => (float) $order['amount_kes'],
            'instructions' => $instructions,
            'poll_url'     => rest_url( 'smeazy-licensing/v1/orders/' . $order['id'] . '/status' ),
        );
    }

    /**
     * Initialize a Paystack Checkout transaction (Sandbox or Live depending on active environment).
     *
     * @param array<string, mixed> $order
     * @param WP_User              $user
     * @param array<string, mixed> $product_meta
     * @return array<string, mixed>|WP_Error
     */
    private static function initiate_paystack( array $order, WP_User $user, array $product_meta ) {
        $env        = self::paystack_env();
        $secret_key = self::paystack_active_secret_key();
        if ( '' === $secret_key ) {
            return new WP_Error(
                'paystack_unconfigured',
                sprintf( 'Paystack %s Secret Key is not configured in Licensing Settings.', 'live' === $env ? 'Live' : 'Sandbox (Test)' ),
                array( 'status' => 422 )
            );
        }

        // Guard against mismatched test/live keys
        if ( 'sandbox' === $env && 0 === strpos( $secret_key, 'sk_live_' ) ) {
            return new WP_Error( 'paystack_key_mismatch', 'Paystack is set to Sandbox mode, but a Live secret key (sk_live_) was provided in the Sandbox slot.', array( 'status' => 422 ) );
        }
        if ( 'live' === $env && 0 === strpos( $secret_key, 'sk_test_' ) ) {
            return new WP_Error( 'paystack_key_mismatch', 'Paystack is set to Live mode, but a Test secret key (sk_test_) was provided in the Live slot.', array( 'status' => 422 ) );
        }

        $amount_minor = (int) round( (float) $order['amount_kes'] * 100 );
        if ( $amount_minor <= 0 ) {
            return new WP_Error( 'paystack_invalid_amount', 'Paystack requires a positive payable amount (> KES 0).', array( 'status' => 422 ) );
        }

        $callback = add_query_arg(
            array(
                'smeazy_order' => $order['id'],
                'gateway'      => 'paystack',
                'reference'    => $order['payment_ref'],
            ),
            Smeazy_Lic_Vault::get_page_url( 'checkout_page_id', '/checkout/' )
        );

        $raw_channels = (string) Smeazy_Lic_Vault::get( 'paystack_channels', 'card,mobile_money,bank' );
        $channels     = array_values( array_filter( array_map( 'trim', explode( ',', strtolower( $raw_channels ) ) ) ) );
        if ( empty( $channels ) ) {
            $channels = array( 'card', 'mobile_money', 'bank' );
        }

        $payload = array(
            'email'        => $user->user_email,
            'amount'       => $amount_minor,
            'currency'     => strtoupper( (string) ( $order['currency'] ?: 'KES' ) ),
            'reference'    => (string) $order['payment_ref'],
            'callback_url' => $callback,
            'channels'     => $channels,
            'metadata'     => array(
                'order_id'     => $order['id'],
                'user_id'      => (int) $user->ID,
                'product_slug' => $product_meta['slug'],
                'product_name' => $product_meta['name'],
                'cycle_code'   => (string) ( $order['cycle_code'] ?? 'annual' ),
                'order_type'   => (string) $order['order_type'],
                'environment'  => $env,
            ),
        );

        $res = wp_remote_post(
            self::paystack_base_url() . '/transaction/initialize',
            array(
                'timeout' => 20,
                'headers' => array(
                    'Accept'        => 'application/json',
                    'Content-Type'  => 'application/json',
                    'Authorization' => 'Bearer ' . $secret_key,
                ),
                'body'    => wp_json_encode( $payload ),
            )
        );
        if ( is_wp_error( $res ) ) {
            return $res;
        }
        $http_code = (int) wp_remote_retrieve_response_code( $res );
        $body      = json_decode( (string) wp_remote_retrieve_body( $res ), true );
        if ( $http_code < 200 || $http_code >= 300 || empty( $body['status'] ) || empty( $body['data']['authorization_url'] ) ) {
            $msg = is_array( $body ) && ! empty( $body['message'] ) ? (string) $body['message'] : 'Paystack rejected transaction initialization.';
            return new WP_Error( 'paystack_init_failed', 'Paystack error: ' . $msg, array( 'status' => 502 ) );
        }

        $tracking_ref = ! empty( $body['data']['reference'] ) ? (string) $body['data']['reference'] : (string) $order['payment_ref'];
        global $wpdb;
        $wpdb->update(
            Smeazy_Lic_DB::table( 'orders' ),
            array(
                'external_tracking_id' => sanitize_text_field( $tracking_ref ),
                'updated_at'           => gmdate( 'Y-m-d H:i:s' ),
            ),
            array( 'id' => $order['id'] )
        );

        return array(
            'mode'         => 'REDIRECT',
            'order_id'     => $order['id'],
            'payment_ref'  => $order['payment_ref'],
            'reference'    => $tracking_ref,
            'access_code'  => (string) ( $body['data']['access_code'] ?? '' ),
            'redirect_url' => (string) $body['data']['authorization_url'],
            'environment'  => $env,
            'poll_url'     => rest_url( 'smeazy-licensing/v1/orders/' . $order['id'] . '/status' ),
        );
    }

    /**
     * Server-side Paystack transaction verification (`GET /transaction/verify/{reference}`).
     * Strictly verifies status === 'success', matching reference, currency, and paid minor-unit amount.
     *
     * @param string      $reference
     * @param float|null  $expected_amount_kes
     * @param string      $expected_currency
     * @return array<string, mixed>|WP_Error
     */
    public static function verify_paystack_transaction( $reference, $expected_amount_kes = null, $expected_currency = 'KES' ) {
        $secret_key = self::paystack_active_secret_key();
        if ( '' === $secret_key ) {
            return new WP_Error( 'paystack_unconfigured', 'Paystack Secret Key is not configured.' );
        }
        $clean_ref = trim( (string) $reference );
        if ( '' === $clean_ref ) {
            return new WP_Error( 'missing_reference', 'Paystack transaction reference is required.' );
        }

        $res = wp_remote_get(
            self::paystack_base_url() . '/transaction/verify/' . rawurlencode( $clean_ref ),
            array(
                'timeout' => 15,
                'headers' => array(
                    'Accept'        => 'application/json',
                    'Authorization' => 'Bearer ' . $secret_key,
                ),
            )
        );
        if ( is_wp_error( $res ) ) {
            return $res;
        }
        $body = json_decode( (string) wp_remote_retrieve_body( $res ), true );
        if ( ! is_array( $body ) || empty( $body['data'] ) || ! is_array( $body['data'] ) ) {
            return new WP_Error( 'paystack_bad_response', 'Invalid response from Paystack verify endpoint.' );
        }

        $data          = $body['data'];
        $tx_status     = strtolower( (string) ( $data['status'] ?? '' ) );
        $tx_currency   = strtoupper( (string) ( $data['currency'] ?? '' ) );
        $tx_ref        = (string) ( $data['reference'] ?? '' );
        $tx_amt_minor  = (int) ( $data['amount'] ?? 0 );
        $tx_channel    = (string) ( $data['channel'] ?? 'paystack' );
        $tx_domain     = (string) ( $data['domain'] ?? self::paystack_env() );
        $expected_min  = null !== $expected_amount_kes ? (int) round( (float) $expected_amount_kes * 100 ) : 0;

        $amount_ok   = null === $expected_amount_kes || $tx_amt_minor >= $expected_min;
        $currency_ok = '' === $expected_currency || strtoupper( $expected_currency ) === $tx_currency;
        $ref_ok      = hash_equals( $clean_ref, $tx_ref );

        return array(
            'verified'        => ! empty( $body['status'] ) && 'success' === $tx_status && $ref_ok && $amount_ok && $currency_ok,
            'tx_status'       => $tx_status,
            'reference'       => $tx_ref,
            'amount_minor'    => $tx_amt_minor,
            'amount_kes'      => round( $tx_amt_minor / 100, 2 ),
            'currency'        => $tx_currency,
            'channel'         => $tx_channel,
            'domain'          => $tx_domain,
            'gateway_response'=> (string) ( $data['gateway_response'] ?? '' ),
            'raw'             => $body,
        );
    }

    /**
     * Constant-time verification of Paystack `X-Paystack-Signature` (HMAC-SHA512 over raw JSON body).
     *
     * @param string $raw_body
     * @param string $signature_header
     * @return bool
     */
    public static function verify_paystack_webhook_signature( $raw_body, $signature_header ) {
        $sig = strtolower( trim( (string) $signature_header ) );
        if ( '' === $sig ) {
            return false;
        }
        $secret = self::paystack_active_secret_key();
        if ( '' === $secret ) {
            return false;
        }
        $expected = hash_hmac( 'sha512', (string) $raw_body, $secret );
        return hash_equals( $expected, $sig );
    }

    private static function pesapal_token() {
        $key = Smeazy_Lic_Vault::get_secret( 'pesapal_key' );
        $sec = Smeazy_Lic_Vault::get_secret( 'pesapal_secret' );
        if ( '' === $key || '' === $sec ) {
            return new WP_Error( 'pesapal_unconfigured', 'PesaPal Consumer Key and Secret are not configured.' );
        }
        $res = wp_remote_post(
            self::pesapal_base_url() . '/api/Auth/RequestToken',
            array(
                'timeout' => 15,
                'headers' => array(
                    'Accept'       => 'application/json',
                    'Content-Type' => 'application/json',
                ),
                'body'    => wp_json_encode( array(
                    'consumer_key'    => $key,
                    'consumer_secret' => $sec,
                ) ),
            )
        );
        if ( is_wp_error( $res ) ) {
            return $res;
        }
        $body = json_decode( (string) wp_remote_retrieve_body( $res ), true );
        if ( empty( $body['token'] ) ) {
            return new WP_Error( 'pesapal_auth_failed', 'PesaPal authentication failed.' );
        }
        return (string) $body['token'];
    }

    private static function initiate_pesapal( array $order, WP_User $user, array $product_meta ) {
        $token = self::pesapal_token();
        if ( is_wp_error( $token ) ) {
            return $token;
        }
        $ipn_id = trim( (string) Smeazy_Lic_Vault::get( 'pesapal_ipn_id', '' ) );
        if ( '' === $ipn_id ) {
            return new WP_Error( 'pesapal_no_ipn', 'PesaPal IPN ID is missing in Licensing Settings.' );
        }

        $callback = add_query_arg(
            array(
                'smeazy_order' => $order['id'],
                'gateway'      => 'pesapal',
            ),
            Smeazy_Lic_Vault::get_page_url( 'checkout_page_id', '/checkout/' )
        );

        $res = wp_remote_post(
            self::pesapal_base_url() . '/api/Transactions/SubmitOrderRequest',
            array(
                'timeout' => 20,
                'headers' => array(
                    'Accept'        => 'application/json',
                    'Content-Type'  => 'application/json',
                    'Authorization' => 'Bearer ' . $token,
                ),
                'body'    => wp_json_encode( array(
                    'id'              => $order['payment_ref'],
                    'currency'        => $order['currency'],
                    'amount'          => (float) $order['amount_kes'],
                    'description'     => substr( $product_meta['name'] . ' License (' . $order['order_type'] . ')', 0, 100 ),
                    'callback_url'    => $callback,
                    'notification_id' => $ipn_id,
                    'billing_address' => array(
                        'email_address' => $user->user_email,
                        'first_name'    => $user->first_name ? $user->first_name : $user->display_name,
                        'last_name'     => $user->last_name ? $user->last_name : 'Customer',
                        'country_code'  => 'KE',
                    ),
                ) ),
            )
        );
        if ( is_wp_error( $res ) ) {
            return $res;
        }
        $body = json_decode( (string) wp_remote_retrieve_body( $res ), true );
        if ( empty( $body['redirect_url'] ) || empty( $body['order_tracking_id'] ) ) {
            return new WP_Error( 'pesapal_submit_failed', 'PesaPal rejected order submission: ' . wp_json_encode( $body ) );
        }

        global $wpdb;
        $wpdb->update(
            Smeazy_Lic_DB::table( 'orders' ),
            array(
                'external_tracking_id' => sanitize_text_field( (string) $body['order_tracking_id'] ),
                'updated_at'           => gmdate( 'Y-m-d H:i:s' ),
            ),
            array( 'id' => $order['id'] )
        );

        return array(
            'mode'              => 'REDIRECT',
            'order_id'          => $order['id'],
            'payment_ref'       => $order['payment_ref'],
            'redirect_url'      => (string) $body['redirect_url'],
            'order_tracking_id' => (string) $body['order_tracking_id'],
            'poll_url'          => rest_url( 'smeazy-licensing/v1/orders/' . $order['id'] . '/status' ),
        );
    }

    /**
     * Server-side PesaPal transaction verification (required before minting a license!).
     *
     * @param string $order_tracking_id
     * @return array<string, mixed>|WP_Error
     */
    public static function verify_pesapal_transaction( $order_tracking_id ) {
        $token = self::pesapal_token();
        if ( is_wp_error( $token ) ) {
            return $token;
        }
        $url = add_query_arg(
            'orderTrackingId',
            rawurlencode( (string) $order_tracking_id ),
            self::pesapal_base_url() . '/api/Transactions/GetTransactionStatus'
        );
        $res = wp_remote_get(
            $url,
            array(
                'timeout' => 15,
                'headers' => array(
                    'Accept'        => 'application/json',
                    'Authorization' => 'Bearer ' . $token,
                ),
            )
        );
        if ( is_wp_error( $res ) ) {
            return $res;
        }
        $body = json_decode( (string) wp_remote_retrieve_body( $res ), true );
        if ( ! is_array( $body ) ) {
            return new WP_Error( 'pesapal_bad_response', 'Invalid response from PesaPal GetTransactionStatus.' );
        }
        return array(
            'verified'         => isset( $body['status_code'] ) && 1 === (int) $body['status_code'],
            'status_code'      => isset( $body['status_code'] ) ? (int) $body['status_code'] : -1,
            'merchant_ref'     => isset( $body['merchant_reference'] ) ? (string) $body['merchant_reference'] : '',
            'confirmation_code'=> isset( $body['confirmation_code'] ) ? (string) $body['confirmation_code'] : '',
            'amount'           => isset( $body['amount'] ) ? (float) $body['amount'] : 0.0,
            'raw'              => $body,
        );
    }

    public static function normalize_kenya_phone( $raw ) {
        $digits = preg_replace( '/\D+/', '', (string) $raw );
        if ( 10 === strlen( $digits ) && ( 0 === strpos( $digits, '07' ) || 0 === strpos( $digits, '01' ) ) ) {
            return '254' . substr( $digits, 1 );
        }
        if ( 9 === strlen( $digits ) && ( '7' === $digits[0] || '1' === $digits[0] ) ) {
            return '254' . $digits;
        }
        if ( 12 === strlen( $digits ) && 0 === strpos( $digits, '254' ) ) {
            return $digits;
        }
        return '';
    }

    private static function initiate_daraja_stk( array $order, array $product_meta, $phone ) {
        $norm_phone = self::normalize_kenya_phone( $phone );
        if ( '' === $norm_phone ) {
            return new WP_Error( 'invalid_phone', 'Enter a valid Kenyan M-Pesa number (e.g. 07XXXXXXXX or 2547XXXXXXXX).' );
        }

        $key       = Smeazy_Lic_Vault::get_secret( 'daraja_key' );
        $sec       = Smeazy_Lic_Vault::get_secret( 'daraja_secret' );
        $passkey   = Smeazy_Lic_Vault::get_secret( 'daraja_passkey' );
        $shortcode = trim( (string) Smeazy_Lic_Vault::get( 'daraja_shortcode', '' ) );

        if ( '' === $key || '' === $sec || '' === $passkey || '' === $shortcode ) {
            return new WP_Error( 'daraja_unconfigured', 'Safaricom Daraja credentials are not configured in Licensing Settings.' );
        }

        $oauth = wp_remote_get(
            self::daraja_base_url() . '/oauth/v1/generate?grant_type=client_credentials',
            array(
                'timeout' => 15,
                'headers' => array(
                    'Authorization' => 'Basic ' . base64_encode( $key . ':' . $sec ),
                ),
            )
        );
        if ( is_wp_error( $oauth ) ) {
            return $oauth;
        }
        $oauth_body = json_decode( (string) wp_remote_retrieve_body( $oauth ), true );
        if ( empty( $oauth_body['access_token'] ) ) {
            return new WP_Error( 'daraja_oauth_failed', 'Failed to obtain Daraja OAuth token.' );
        }

        $timestamp = gmdate( 'YmdHis', time() + 10800 ); // EAT (UTC+3)
        $password  = base64_encode( $shortcode . $passkey . $timestamp );
        $tx_type   = 'till' === Smeazy_Lic_Vault::get( 'daraja_type', 'paybill' )
            ? 'CustomerBuyGoodsOnline'
            : 'CustomerPayBillOnline';

        $stk = wp_remote_post(
            self::daraja_base_url() . '/mpesa/stkpush/v1/processrequest',
            array(
                'timeout' => 20,
                'headers' => array(
                    'Content-Type'  => 'application/json',
                    'Authorization' => 'Bearer ' . $oauth_body['access_token'],
                ),
                'body'    => wp_json_encode( array(
                    'BusinessShortCode' => $shortcode,
                    'Password'          => $password,
                    'Timestamp'         => $timestamp,
                    'TransactionType'   => $tx_type,
                    'Amount'            => max( 1, (int) round( (float) $order['amount_kes'] ) ),
                    'PartyA'            => $norm_phone,
                    'PartyB'            => $shortcode,
                    'PhoneNumber'       => $norm_phone,
                    'CallBackURL'       => self::get_mpesa_callback_url(),
                    'AccountReference'  => substr( (string) $order['payment_ref'], 0, 12 ),
                    'TransactionDesc'   => substr( $product_meta['name'] . ' License', 0, 13 ),
                ) ),
            )
        );
        if ( is_wp_error( $stk ) ) {
            return $stk;
        }
        $stk_body = json_decode( (string) wp_remote_retrieve_body( $stk ), true );
        if ( empty( $stk_body['CheckoutRequestID'] ) ) {
            return new WP_Error( 'daraja_stk_failed', 'M-Pesa STK Push failed: ' . wp_json_encode( $stk_body ) );
        }

        global $wpdb;
        $wpdb->update(
            Smeazy_Lic_DB::table( 'orders' ),
            array(
                'external_tracking_id' => sanitize_text_field( (string) $stk_body['CheckoutRequestID'] ),
                'updated_at'           => gmdate( 'Y-m-d H:i:s' ),
            ),
            array( 'id' => $order['id'] )
        );

        return array(
            'mode'                => 'POLL_STK',
            'order_id'            => $order['id'],
            'payment_ref'         => $order['payment_ref'],
            'checkout_request_id' => (string) $stk_body['CheckoutRequestID'],
            'message'             => 'M-Pesa prompt sent to ' . $norm_phone . '. Enter your M-Pesa PIN to complete payment.',
            'poll_url'            => rest_url( 'smeazy-licensing/v1/orders/' . $order['id'] . '/status' ),
        );
    }

    /**
     * Parse Safaricom Daraja STK callback payload.
     *
     * @param array<string, mixed> $payload
     * @return array<string, mixed>|WP_Error
     */
    public static function parse_daraja_callback( array $payload ) {
        if ( empty( $payload['Body']['stkCallback'] ) || ! is_array( $payload['Body']['stkCallback'] ) ) {
            return new WP_Error( 'invalid_daraja_callback', 'Missing Body.stkCallback.' );
        }
        $cb          = $payload['Body']['stkCallback'];
        $result_code = isset( $cb['ResultCode'] ) ? (int) $cb['ResultCode'] : -1;
        $checkout_id = isset( $cb['CheckoutRequestID'] ) ? (string) $cb['CheckoutRequestID'] : '';
        $receipt     = '';
        $amount      = 0.0;

        if ( ! empty( $cb['CallbackMetadata']['Item'] ) && is_array( $cb['CallbackMetadata']['Item'] ) ) {
            foreach ( $cb['CallbackMetadata']['Item'] as $item ) {
                if ( ! is_array( $item ) || empty( $item['Name'] ) ) {
                    continue;
                }
                if ( 'MpesaReceiptNumber' === $item['Name'] && isset( $item['Value'] ) ) {
                    $receipt = (string) $item['Value'];
                } elseif ( 'Amount' === $item['Name'] && isset( $item['Value'] ) ) {
                    $amount = (float) $item['Value'];
                }
            }
        }

        return array(
            'verified'            => 0 === $result_code && '' !== $receipt,
            'result_code'         => $result_code,
            'result_desc'         => isset( $cb['ResultDesc'] ) ? (string) $cb['ResultDesc'] : '',
            'checkout_request_id' => $checkout_id,
            'receipt'             => $receipt,
            'amount'              => $amount,
        );
    }
}
