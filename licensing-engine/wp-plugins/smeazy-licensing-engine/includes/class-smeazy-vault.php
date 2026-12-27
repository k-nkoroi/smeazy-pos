<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Encrypted WP-Admin Secrets Vault + Non-Secret Settings Manager.
 *
 * Security Invariants:
 * - Secret options are stored with `autoload = false` and encrypted with AES-256-GCM.
 * - Master key prefers `SMEAZY_MASTER_KEY` defined in `wp-config.php`; falls back to a derived
 *   key from `AUTH_KEY . SECURE_AUTH_KEY` while displaying a clear Production Readiness warning.
 * - Individual secrets can also be managed via wp-config.php constants (e.g., `SMEAZY_BACKUP_HMAC_SECRET`).
 */
class Smeazy_Lic_Vault {
    const OPT_SETTINGS = 'smeazy_lic_settings';
    const OPT_VAULT    = 'smeazy_lic_secrets_vault';

    /** @var array<string, string> Map of vault secret key => optional wp-config constant name */
    const CONSTANT_OVERRIDES = array(
        'ed25519_secret_b64'  => 'SMEAZY_ED25519_SECRET_B64',
        'license_hmac_secret' => 'SMEAZY_LICENSE_HMAC_SECRET',
        'backup_hmac_secret'  => 'SMEAZY_BACKUP_HMAC_SECRET',
        'pesapal_key'              => 'SMEAZY_PESAPAL_CONSUMER_KEY',
        'pesapal_secret'           => 'SMEAZY_PESAPAL_CONSUMER_SECRET',
        'paystack_test_public_key' => 'SMEAZY_PAYSTACK_TEST_PUBLIC_KEY',
        'paystack_test_secret_key' => 'SMEAZY_PAYSTACK_TEST_SECRET_KEY',
        'paystack_live_public_key' => 'SMEAZY_PAYSTACK_LIVE_PUBLIC_KEY',
        'paystack_live_secret_key' => 'SMEAZY_PAYSTACK_LIVE_SECRET_KEY',
        'daraja_key'               => 'SMEAZY_DARAJA_CONSUMER_KEY',
        'daraja_secret'       => 'SMEAZY_DARAJA_CONSUMER_SECRET',
        'daraja_passkey'      => 'SMEAZY_DARAJA_PASSKEY',
        'smtp_pass'           => 'SMEAZY_SMTP_PASS',
    );

    public static function defaults() {
        return array(
            'licensor_name'          => 'Structellect Industries',
            'brand_name'             => 'SMEazy Digital Solutions',
            'portal_url'             => 'https://smeazy.structellect.co.ke',
            'support_email'          => 'support@structellect.co.ke',
            'support_phones'         => '0758919311 / 0143063767',
            'default_grace_hours'    => 48,
            'default_key_prefix'     => 'SMZ',
            'rebind_cooldown_days'   => 30,
            'rate_limit_activate'    => 20,
            'rate_limit_window_secs' => 300,
            'my_purchases_page_id'   => 0,
            'checkout_page_id'       => 0,
            'auth_page_id'           => 0,
            'downloads_page_id'      => 0,
            'ed25519_public_b64'     => '',
            // Gateways
            'paystack_enabled'       => 0,
            'paystack_env'           => 'sandbox',
            'paystack_channels'      => 'card,mobile_money,bank',
            'pesapal_enabled'        => 0,
            'pesapal_env'            => 'sandbox',
            'pesapal_ipn_id'         => '',
            'daraja_enabled'         => 0,
            'daraja_env'             => 'sandbox',
            'daraja_shortcode'       => '174379',
            'daraja_type'            => 'paybill',
            'manual_enabled'         => 1,
            'manual_instructions'    => "Pay via M-Pesa Paybill / Bank Transfer using your Order Reference and email confirmation to support@structellect.co.ke. Your license unlocks immediately once verified.",
            // Backup
            'backup_enabled'         => 0,
            'backup_worker_url'      => '',
            'backup_r2_enabled'      => 0,
            // Email
            'mail_from_name'         => 'SMEazy Digital Solutions',
            'mail_from_email'        => 'licensing@structellect.co.ke',
            'mail_reply_to'          => 'support@structellect.co.ke',
        );
    }

    public static function ensure_defaults() {
        $existing = get_option( self::OPT_SETTINGS );
        if ( ! is_array( $existing ) ) {
            add_option( self::OPT_SETTINGS, self::defaults(), '', false );
        }
        if ( '' === self::get_secret( 'license_hmac_secret' ) ) {
            self::set_secret( 'license_hmac_secret', bin2hex( random_bytes( 32 ) ) );
        }
    }

    /** @return array<string, mixed> */
    public static function all() {
        $saved = get_option( self::OPT_SETTINGS, array() );
        return wp_parse_args( is_array( $saved ) ? $saved : array(), self::defaults() );
    }

    public static function get( $key, $fallback = '' ) {
        $all = self::all();
        return array_key_exists( $key, $all ) ? $all[ $key ] : $fallback;
    }

    /** @param array<string, mixed> $updates */
    public static function update( array $updates ) {
        $merged = array_merge( self::all(), $updates );
        update_option( self::OPT_SETTINGS, $merged, false );
    }

    public static function get_page_url( $setting_key, $fallback_path ) {
        $pid = (int) self::get( $setting_key, 0 );
        if ( $pid > 0 ) {
            $url = get_permalink( $pid );
            if ( $url ) {
                return $url;
            }
        }
        return home_url( $fallback_path );
    }

    public static function has_dedicated_master_key() {
        return defined( 'SMEAZY_MASTER_KEY' ) && is_string( SMEAZY_MASTER_KEY ) && strlen( trim( SMEAZY_MASTER_KEY ) ) >= 32;
    }

    public static function is_constant_managed( $secret_key ) {
        if ( ! isset( self::CONSTANT_OVERRIDES[ $secret_key ] ) ) {
            return false;
        }
        $const = self::CONSTANT_OVERRIDES[ $secret_key ];
        return defined( $const ) && is_string( constant( $const ) ) && '' !== trim( constant( $const ) );
    }

    public static function master_key_bytes() {
        if ( self::has_dedicated_master_key() ) {
            $raw = trim( SMEAZY_MASTER_KEY );
            if ( 64 === strlen( $raw ) && ctype_xdigit( $raw ) ) {
                return hex2bin( $raw );
            }
            return hash( 'sha256', $raw, true );
        }
        $fallback = ( defined( 'AUTH_KEY' ) ? AUTH_KEY : 'smeazy-fallback-auth' )
            . '|' . ( defined( 'SECURE_AUTH_KEY' ) ? SECURE_AUTH_KEY : 'smeazy-fallback-secure' );
        return hash( 'sha256', 'smeazy-vault-v1|' . $fallback, true );
    }

    public static function encrypt( $plaintext ) {
        $key = self::master_key_bytes();
        $iv  = random_bytes( 12 );
        $tag = '';
        $ct  = openssl_encrypt( (string) $plaintext, 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $iv, $tag, '', 16 );
        if ( false === $ct ) {
            return '';
        }
        return 'v1:' . Smeazy_Lic_Crypto::b64url_encode( $iv ) . '.' . Smeazy_Lic_Crypto::b64url_encode( $tag ) . '.' . Smeazy_Lic_Crypto::b64url_encode( $ct );
    }

    public static function decrypt( $encoded ) {
        if ( ! is_string( $encoded ) || 0 !== strpos( $encoded, 'v1:' ) ) {
            return '';
        }
        $parts = explode( '.', substr( $encoded, 3 ) );
        if ( 3 !== count( $parts ) ) {
            return '';
        }
        $iv  = Smeazy_Lic_Crypto::b64url_decode( $parts[0] );
        $tag = Smeazy_Lic_Crypto::b64url_decode( $parts[1] );
        $ct  = Smeazy_Lic_Crypto::b64url_decode( $parts[2] );
        $pt  = openssl_decrypt( $ct, 'aes-256-gcm', self::master_key_bytes(), OPENSSL_RAW_DATA, $iv, $tag );
        return false === $pt ? '' : $pt;
    }

    public static function get_secret( $secret_key ) {
        if ( self::is_constant_managed( $secret_key ) ) {
            return trim( (string) constant( self::CONSTANT_OVERRIDES[ $secret_key ] ) );
        }
        $vault = get_option( self::OPT_VAULT, array() );
        if ( ! is_array( $vault ) || empty( $vault[ $secret_key ] ) ) {
            return '';
        }
        return self::decrypt( (string) $vault[ $secret_key ] );
    }

    public static function has_secret( $secret_key ) {
        return '' !== self::get_secret( $secret_key );
    }

    public static function set_secret( $secret_key, $plaintext ) {
        if ( self::is_constant_managed( $secret_key ) ) {
            return;
        }
        $vault = get_option( self::OPT_VAULT, array() );
        if ( ! is_array( $vault ) ) {
            $vault = array();
        }
        $clean = trim( (string) $plaintext );
        if ( '' === $clean ) {
            unset( $vault[ $secret_key ] );
        } else {
            $vault[ $secret_key ] = self::encrypt( $clean );
        }
        update_option( self::OPT_VAULT, $vault, false );
    }
}
