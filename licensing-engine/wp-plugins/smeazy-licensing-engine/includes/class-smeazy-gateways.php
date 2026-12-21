<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Payment gateway adapters for SMEazy Licensing Engine:
 * - PesaPal API 3.0 (OAuth token, SubmitOrderRequest, server-side GetTransactionStatus verification)
 * - Safaricom Daraja M-Pesa STK Push (OAuth token, processrequest, webhook secret verification)
 * - Manual / Bank Transfer (human admin approval flow)
 */
class Smeazy_Lic_Gateways {
    public static function available_gateways() {
        $list = array();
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
