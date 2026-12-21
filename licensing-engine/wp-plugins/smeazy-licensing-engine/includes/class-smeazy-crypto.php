<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Cryptographic primitives for SMEazy Licensing Engine:
 * - Ed25519 keypair generation & SMZCERT1.<b64url(canonical_json)>.<b64url(sig64)> signing/verification
 * - Crockford Base32 License Number generator (excludes 0, O, 1, I, L)
 * - Accurate +N calendar months calculation with leap-year clamping (Feb 29 -> Feb 28)
 */
class Smeazy_Lic_Crypto {
    const ALPHABET    = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
    const CERT_PREFIX = 'SMZCERT1';

    public static function uuid_v4() {
        $b    = random_bytes( 16 );
        $b[6] = chr( ( ord( $b[6] ) & 0x0f ) | 0x40 );
        $b[8] = chr( ( ord( $b[8] ) & 0x3f ) | 0x80 );
        return vsprintf( '%s%s-%s-%s-%s-%s%s%s', str_split( bin2hex( $b ), 4 ) );
    }

    public static function b64url_encode( $bin ) {
        return rtrim( strtr( base64_encode( $bin ), '+/', '-_' ), '=' );
    }

    public static function b64url_decode( $str ) {
        $padded = strtr( (string) $str, '-_', '+/' );
        $rem    = strlen( $padded ) % 4;
        if ( $rem > 0 ) {
            $padded .= str_repeat( '=', 4 - $rem );
        }
        $out = base64_decode( $padded, true );
        return false === $out ? '' : $out;
    }

    public static function generate_ed25519_keypair() {
        if ( ! function_exists( 'sodium_crypto_sign_keypair' ) ) {
            return new WP_Error( 'no_sodium', 'PHP ext-sodium is required to generate Ed25519 keys.' );
        }
        $kp  = sodium_crypto_sign_keypair();
        $sec = sodium_crypto_sign_secretkey( $kp );
        $pub = sodium_crypto_sign_publickey( $kp );

        return array(
            'secret_b64' => base64_encode( $sec ),
            'public_b64' => base64_encode( $pub ),
            'public_hex' => bin2hex( $pub ),
        );
    }

    public static function generate_license_key( $prefix = 'SMZ' ) {
        $clean_prefix = preg_replace( '/[^A-Z0-9]/', '', strtoupper( trim( (string) $prefix ) ) );
        if ( '' === $clean_prefix ) {
            $clean_prefix = 'SMZ';
        }
        $alpha  = self::ALPHABET;
        $len    = strlen( $alpha );
        $groups = array();
        for ( $g = 0; $g < 4; $g++ ) {
            $part = '';
            for ( $i = 0; $i < 4; $i++ ) {
                $part .= $alpha[ random_int( 0, $len - 1 ) ];
            }
            $groups[] = $part;
        }
        return $clean_prefix . '-' . implode( '-', $groups );
    }

    public static function normalize_license_key( $raw ) {
        $clean = strtoupper( preg_replace( '/[\s_]+/', '', trim( (string) $raw ) ) );
        $clean = str_replace( array( '–', '—' ), '-', $clean );
        if ( 0 === strpos( $clean, 'SMZ' ) && false === strpos( $clean, '-' ) && 19 === strlen( $clean ) ) {
            $body = substr( $clean, 3 );
            return 'SMZ-' . implode( '-', str_split( $body, 4 ) );
        }
        return $clean;
    }

    public static function is_valid_license_key_format( $normalized ) {
        return 1 === preg_match( '/^[A-Z0-9]{2,6}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}(-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}){3}$/', (string) $normalized );
    }

    public static function mask_license_key( $normalized ) {
        $parts = explode( '-', (string) $normalized );
        if ( 5 !== count( $parts ) ) {
            return 'SMZ-••••-••••-••••';
        }
        return sprintf( '%s-%s-••••-••••-%s', $parts[0], $parts[1], $parts[4] );
    }

    public static function hash_license_key( $normalized ) {
        $pepper = Smeazy_Lic_Vault::get_secret( 'license_hmac_secret' );
        return hash_hmac( 'sha256', (string) $normalized, $pepper );
    }

    public static function generate_anon_company_id() {
        return 'cmp_' . bin2hex( random_bytes( 8 ) );
    }

    /**
     * Recursively sort object keys and output compact canonical JSON (byte-for-byte Rust/Node parity).
     *
     * @param mixed $val
     * @return mixed
     */
    private static function sort_recursive( $val ) {
        if ( ! is_array( $val ) ) {
            return $val;
        }
        if ( array_is_list( $val ) ) {
            return array_map( array( __CLASS__, 'sort_recursive' ), $val );
        }
        ksort( $val, SORT_STRING );
        foreach ( $val as $k => $v ) {
            $val[ $k ] = self::sort_recursive( $v );
        }
        return $val;
    }

    /** @param array<string, mixed> $payload */
    public static function canonical_json( array $payload ) {
        return wp_json_encode( self::sort_recursive( $payload ), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE );
    }

    /**
     * Sign payload -> `SMZCERT1.<b64url(canonical_json)>.<b64url(ed25519_sig64)>`.
     *
     * @param array<string, mixed> $payload
     * @return string|WP_Error
     */
    public static function sign_certificate( array $payload ) {
        $sec_b64 = Smeazy_Lic_Vault::get_secret( 'ed25519_secret_b64' );
        if ( '' === $sec_b64 ) {
            return new WP_Error( 'missing_signing_key', 'Generate an Ed25519 signing keypair in SMEazy Licensing -> Settings -> Cryptography first.' );
        }
        $sec = base64_decode( $sec_b64, true );
        if ( false === $sec || 64 !== strlen( $sec ) ) {
            return new WP_Error( 'invalid_signing_key', 'Stored Ed25519 private key is malformed.' );
        }
        if ( ! function_exists( 'sodium_crypto_sign_detached' ) ) {
            return new WP_Error( 'no_sodium', 'PHP ext-sodium is required for Ed25519 certificate signing.' );
        }

        $canonical     = self::canonical_json( $payload );
        $payload_b64   = self::b64url_encode( $canonical );
        $signing_input = self::CERT_PREFIX . '.' . $payload_b64;
        $sig           = sodium_crypto_sign_detached( $signing_input, $sec );

        return $signing_input . '.' . self::b64url_encode( $sig );
    }

    /**
     * Verify an Ed25519-signed `SMZCERT1.<b64url(payload)>.<b64url(sig64)>` certificate.
     *
     * @param string $cert_str
     * @return array<string, mixed>|WP_Error
     */
    public static function verify_certificate( $cert_str ) {
        $raw   = trim( (string) $cert_str );
        $parts = explode( '.', $raw );
        if ( 3 !== count( $parts ) || self::CERT_PREFIX !== $parts[0] ) {
            return new WP_Error( 'INVALID_CERTIFICATE', 'Malformed SMZCERT1 license certificate.', array( 'status' => 403 ) );
        }
        $pub_b64 = (string) Smeazy_Lic_Vault::get( 'ed25519_public_b64', '' );
        if ( '' === $pub_b64 ) {
            return new WP_Error( 'SERVER_NOT_CONFIGURED', 'Ed25519 public key is not configured on the licensing server.', array( 'status' => 500 ) );
        }
        $pub = base64_decode( $pub_b64, true );
        if ( false === $pub || 32 !== strlen( $pub ) ) {
            return new WP_Error( 'SERVER_NOT_CONFIGURED', 'Stored Ed25519 public key is malformed.', array( 'status' => 500 ) );
        }
        if ( ! function_exists( 'sodium_crypto_sign_verify_detached' ) ) {
            return new WP_Error( 'NO_SODIUM', 'PHP ext-sodium is required to verify certificates.', array( 'status' => 500 ) );
        }

        $sig = self::b64url_decode( $parts[2] );
        if ( 64 !== strlen( $sig ) ) {
            return new WP_Error( 'INVALID_SIGNATURE', 'Certificate signature length is invalid.', array( 'status' => 403 ) );
        }
        $signing_input = $parts[0] . '.' . $parts[1];
        if ( ! sodium_crypto_sign_verify_detached( $sig, $signing_input, $pub ) ) {
            return new WP_Error( 'INVALID_SIGNATURE', 'License certificate signature verification failed.', array( 'status' => 403 ) );
        }

        $json = self::b64url_decode( $parts[1] );
        $data = json_decode( $json, true );
        if ( ! is_array( $data ) || empty( $data['license_id'] ) || empty( $data['anon_company_id'] ) ) {
            return new WP_Error( 'INVALID_CERTIFICATE_PAYLOAD', 'License certificate payload is incomplete.', array( 'status' => 403 ) );
        }
        return $data;
    }

    /**
     * Mint a time-limited HMAC-SHA256 token for licensed software update manifest & binary download (default 15 min).
     */
    public static function mint_update_token( $license_id, $file_id, $ttl_secs = 900 ) {
        $payload = array(
            'lid' => (string) $license_id,
            'fid' => (int) $file_id,
            'exp' => time() + max( 60, (int) $ttl_secs ),
            'rnd' => bin2hex( random_bytes( 6 ) ),
        );
        $b64 = self::b64url_encode( wp_json_encode( $payload ) );
        $mac = self::b64url_encode( hash_hmac( 'sha256', 'SMZUPD1.' . $b64, Smeazy_Lic_Vault::get_secret( 'license_hmac_secret' ), true ) );
        return 'SMZUPD1.' . $b64 . '.' . $mac;
    }

    /**
     * Verify a time-limited update download token.
     *
     * @return array<string, mixed>|WP_Error
     */
    public static function verify_update_token( $token ) {
        $parts = explode( '.', trim( (string) $token ) );
        if ( 3 !== count( $parts ) || 'SMZUPD1' !== $parts[0] ) {
            return new WP_Error( 'INVALID_UPDATE_TOKEN', 'Invalid or malformed update download token.', array( 'status' => 403 ) );
        }
        $expected = self::b64url_encode( hash_hmac( 'sha256', $parts[0] . '.' . $parts[1], Smeazy_Lic_Vault::get_secret( 'license_hmac_secret' ), true ) );
        if ( ! hash_equals( $expected, $parts[2] ) ) {
            return new WP_Error( 'INVALID_UPDATE_TOKEN', 'Update download token signature mismatch.', array( 'status' => 403 ) );
        }
        $data = json_decode( self::b64url_decode( $parts[1] ), true );
        if ( ! is_array( $data ) || empty( $data['lid'] ) || empty( $data['fid'] ) || empty( $data['exp'] ) ) {
            return new WP_Error( 'INVALID_UPDATE_TOKEN', 'Update download token payload is malformed.', array( 'status' => 403 ) );
        }
        if ( time() > (int) $data['exp'] ) {
            return new WP_Error( 'UPDATE_TOKEN_EXPIRED', 'Update download link has expired. Please check for updates again.', array( 'status' => 403 ) );
        }
        return $data;
    }

    /**
     * Add exactly `$months` calendar months in UTC, clamping Feb 29 -> Feb 28 in non-leap years.
     */
    public static function add_calendar_months( DateTimeImmutable $utc_dt, $months = 12 ) {
        $utc    = $utc_dt->setTimezone( new DateTimeZone( 'UTC' ) );
        $months = max( 1, (int) $months );
        $year   = (int) $utc->format( 'Y' );
        $month  = (int) $utc->format( 'n' );
        $day    = (int) $utc->format( 'j' );
        $time   = $utc->format( 'H:i:s' );

        $total_months = ( $year * 12 + ( $month - 1 ) ) + $months;
        $target_year  = (int) floor( $total_months / 12 );
        $target_month = ( $total_months % 12 ) + 1;
        $max_day      = (int) gmdate( 't', gmmktime( 0, 0, 0, $target_month, 1, $target_year ) );
        $clamped_day  = min( $day, $max_day );

        return new DateTimeImmutable(
            sprintf( '%04d-%02d-%02dT%sZ', $target_year, $target_month, $clamped_day, $time ),
            new DateTimeZone( 'UTC' )
        );
    }

    public static function parse_utc( $raw ) {
        $clean = trim( (string) $raw );
        if ( '' === $clean ) {
            return new DateTimeImmutable( 'now', new DateTimeZone( 'UTC' ) );
        }
        if ( ! str_ends_with( $clean, 'Z' ) && false === strpos( $clean, '+' ) ) {
            $clean = str_replace( ' ', 'T', $clean ) . 'Z';
        }
        return ( new DateTimeImmutable( $clean, new DateTimeZone( 'UTC' ) ) )->setTimezone( new DateTimeZone( 'UTC' ) );
    }

    public static function format_iso( ?DateTimeImmutable $dt ) {
        return $dt ? $dt->setTimezone( new DateTimeZone( 'UTC' ) )->format( 'Y-m-d\TH:i:s\Z' ) : null;
    }

    public static function format_mysql( ?DateTimeImmutable $dt ) {
        return $dt ? $dt->setTimezone( new DateTimeZone( 'UTC' ) )->format( 'Y-m-d H:i:s' ) : null;
    }

    public static function sign_hmac_body( $timestamp, $raw_body, $secret ) {
        return hash_hmac( 'sha256', $timestamp . '.' . $raw_body, $secret );
    }
}
