<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Multi-Cycle Licensing & Time-Limited Discount Offer Engine for SMEazy Digital Catalog.
 *
 * Supports 4 canonical cycles:
 * - `monthly`    (1 month,  is_lifetime = 0)
 * - `semiannual` (6 months, is_lifetime = 0)
 * - `annual`     (12 months, is_lifetime = 0)
 * - `lifetime`   (0 months / NULL renewal, is_lifetime = 1)
 *
 * Non-breaking migration:
 * Existing `smeazy_product` posts created before v1.2.0 that lack `_smeazy_license_cycles`
 * automatically inherit their legacy `_smeazy_price_kes` / `_smeazy_renewal_cycle_months`
 * as a single enabled cycle until edited and saved in WP Admin.
 *
 * Strict automatic offer expiry:
 * An offer is active ONLY when:
 *   offer_enabled === true
 *   AND (valid_from === null OR now_utc >= valid_from)
 *   AND valid_until !== null AND now_utc <= valid_until
 * The instant `valid_until` passes, pricing reverts to `regular_price_kes` automatically with zero cron dependency.
 */
class Smeazy_Cat_Pricing {
    /**
     * Canonical license cycle definitions.
     *
     * @return array<string, array<string, mixed>>
     */
    public static function cycle_definitions() {
        return array(
            'monthly'    => array(
                'code'         => 'monthly',
                'label'        => 'Monthly License',
                'short_label'  => 'Monthly',
                'cycle_months' => 1,
                'is_lifetime'  => 0,
                'period_text'  => 'per month',
            ),
            'semiannual' => array(
                'code'         => 'semiannual',
                'label'        => '6-Month License',
                'short_label'  => '6-Mo',
                'cycle_months' => 6,
                'is_lifetime'  => 0,
                'period_text'  => 'every 6 months',
            ),
            'annual'     => array(
                'code'         => 'annual',
                'label'        => 'Annual License',
                'short_label'  => 'Annual',
                'cycle_months' => 12,
                'is_lifetime'  => 0,
                'period_text'  => 'per year',
            ),
            'lifetime'   => array(
                'code'         => 'lifetime',
                'label'        => 'Lifetime License',
                'short_label'  => 'Lifetime',
                'cycle_months' => 0,
                'is_lifetime'  => 1,
                'period_text'  => 'one-time · never expires',
            ),
        );
    }

    /**
     * Normalize a cycle code string (`monthly|semiannual|annual|lifetime`).
     *
     * @param string $code
     * @return string|null
     */
    public static function normalize_cycle_code( $code ) {
        $c = strtolower( trim( (string) $code ) );
        if ( in_array( $c, array( '6-month', '6_month', '6month', 'half_year', 'semi_annual' ), true ) ) {
            $c = 'semiannual';
        } elseif ( 'yearly' === $c || '12-month' === $c ) {
            $c = 'annual';
        } elseif ( '1-month' === $c ) {
            $c = 'monthly';
        }
        $defs = self::cycle_definitions();
        return isset( $defs[ $c ] ) ? $c : null;
    }

    /**
     * Map legacy numeric renewal cycle months to a canonical cycle code.
     *
     * @param int $months
     * @return string
     */
    public static function cycle_code_from_months( $months ) {
        $m = (int) $months;
        if ( 0 === $m ) {
            return 'lifetime';
        }
        if ( 1 === $m ) {
            return 'monthly';
        }
        if ( 6 === $m ) {
            return 'semiannual';
        }
        return 'annual';
    }

    /**
     * Return default empty cycle configuration row.
     *
     * @param string $code
     * @return array<string, mixed>
     */
    public static function empty_cycle_row( $code ) {
        $defs = self::cycle_definitions();
        $def  = isset( $defs[ $code ] ) ? $defs[ $code ] : $defs['annual'];
        return array(
            'code'              => $def['code'],
            'enabled'           => false,
            'regular_price_kes' => 0.0,
            'price_usd'         => '',
            'offer_enabled'     => false,
            'offer_type'        => 'percentage',
            'offer_value'       => 0.0,
            'offer_label'       => '',
            'valid_from'        => null,
            'valid_until'       => null,
        );
    }

    /**
     * Load raw stored 4-cycle matrix for a product with non-breaking legacy fallback.
     *
     * @param int $product_id
     * @return array<string, array<string, mixed>>
     */
    public static function get_raw_cycles( $product_id ) {
        $defs = self::cycle_definitions();
        $out  = array();
        foreach ( array_keys( $defs ) as $code ) {
            $out[ $code ] = self::empty_cycle_row( $code );
        }

        $product_id = (int) $product_id;
        if ( $product_id <= 0 ) {
            return $out;
        }

        $stored = get_post_meta( $product_id, '_smeazy_license_cycles', true );
        if ( is_string( $stored ) && '' !== trim( $stored ) ) {
            $decoded = json_decode( $stored, true );
            if ( is_array( $decoded ) ) {
                $stored = $decoded;
            }
        }

        if ( is_array( $stored ) && ! empty( $stored ) ) {
            foreach ( array_keys( $defs ) as $code ) {
                if ( isset( $stored[ $code ] ) && is_array( $stored[ $code ] ) ) {
                    $row          = $stored[ $code ];
                    $out[ $code ] = array(
                        'code'              => $code,
                        'enabled'           => ! empty( $row['enabled'] ),
                        'regular_price_kes' => max( 0.0, round( (float) ( $row['regular_price_kes'] ?? 0 ), 2 ) ),
                        'price_usd'         => sanitize_text_field( (string) ( $row['price_usd'] ?? '' ) ),
                        'offer_enabled'     => ! empty( $row['offer_enabled'] ),
                        'offer_type'        => in_array( (string) ( $row['offer_type'] ?? '' ), array( 'percentage', 'fixed_kes', 'sale_price' ), true )
                            ? (string) $row['offer_type']
                            : 'percentage',
                        'offer_value'       => max( 0.0, round( (float) ( $row['offer_value'] ?? 0 ), 2 ) ),
                        'offer_label'       => sanitize_text_field( (string) ( $row['offer_label'] ?? '' ) ),
                        'valid_from'        => ! empty( $row['valid_from'] ) ? self::normalize_utc_iso( (string) $row['valid_from'] ) : null,
                        'valid_until'       => ! empty( $row['valid_until'] ) ? self::normalize_utc_iso( (string) $row['valid_until'] ) : null,
                    );
                }
            }
            return $out;
        }

        // Non-breaking fallback migration for legacy pre-v1.2.0 products
        $legacy_price = get_post_meta( $product_id, '_smeazy_price_kes', true );
        if ( '' !== $legacy_price && is_numeric( $legacy_price ) && (float) $legacy_price >= 0 ) {
            $legacy_months_raw = get_post_meta( $product_id, '_smeazy_renewal_cycle_months', true );
            $legacy_months     = '' !== $legacy_months_raw ? (int) $legacy_months_raw : 12;
            $legacy_code       = self::cycle_code_from_months( $legacy_months );
            $legacy_usd        = (string) get_post_meta( $product_id, '_smeazy_price_usd', true );

            $out[ $legacy_code ]['enabled']           = true;
            $out[ $legacy_code ]['regular_price_kes'] = max( 0.0, round( (float) $legacy_price, 2 ) );
            $out[ $legacy_code ]['price_usd']         = sanitize_text_field( $legacy_usd );
        }

        return $out;
    }

    /**
     * Evaluate a single cycle configuration against UTC `$now_utc` with strict offer expiry.
     *
     * @param string                 $code
     * @param array<string, mixed>   $cfg
     * @param DateTimeImmutable|null $now_utc
     * @return array<string, mixed>
     */
    public static function evaluate_cycle( $code, array $cfg, ?DateTimeImmutable $now_utc = null ) {
        $defs = self::cycle_definitions();
        $def  = isset( $defs[ $code ] ) ? $defs[ $code ] : $defs['annual'];
        $now  = $now_utc ? $now_utc->setTimezone( new DateTimeZone( 'UTC' ) ) : new DateTimeImmutable( 'now', new DateTimeZone( 'UTC' ) );

        $regular    = max( 0.0, round( (float) ( $cfg['regular_price_kes'] ?? 0 ), 2 ) );
        $enabled    = ! empty( $cfg['enabled'] );
        $offer_flag = ! empty( $cfg['offer_enabled'] );
        $offer_type = in_array( (string) ( $cfg['offer_type'] ?? '' ), array( 'percentage', 'fixed_kes', 'sale_price' ), true )
            ? (string) $cfg['offer_type']
            : 'percentage';
        $offer_val  = max( 0.0, round( (float) ( $cfg['offer_value'] ?? 0 ), 2 ) );
        $offer_lbl  = sanitize_text_field( (string) ( $cfg['offer_label'] ?? '' ) );
        $valid_from = ! empty( $cfg['valid_from'] ) ? self::parse_utc_dt( (string) $cfg['valid_from'] ) : null;
        $valid_to   = ! empty( $cfg['valid_until'] ) ? self::parse_utc_dt( (string) $cfg['valid_until'] ) : null;

        $offer_active  = false;
        $offer_expired = false;
        $final_price   = $regular;
        $discount_kes  = 0.0;
        $savings_pct   = 0.0;

        if ( $offer_flag && null !== $valid_to ) {
            if ( $now > $valid_to ) {
                $offer_expired = true;
            } elseif ( null === $valid_from || $now >= $valid_from ) {
                // Compute discounted price strictly within [0, regular]
                if ( 'percentage' === $offer_type ) {
                    $pct          = min( 100.0, max( 0.0, $offer_val ) );
                    $discount_kes = round( $regular * ( $pct / 100.0 ), 2 );
                    $final_price  = max( 0.0, round( $regular - $discount_kes, 2 ) );
                } elseif ( 'fixed_kes' === $offer_type ) {
                    $discount_kes = min( $regular, max( 0.0, $offer_val ) );
                    $final_price  = max( 0.0, round( $regular - $discount_kes, 2 ) );
                } elseif ( 'sale_price' === $offer_type ) {
                    $final_price  = min( $regular, max( 0.0, $offer_val ) );
                    $discount_kes = round( $regular - $final_price, 2 );
                }

                if ( $discount_kes > 0.0 ) {
                    $offer_active = true;
                    $savings_pct  = $regular > 0.0 ? round( ( $discount_kes / $regular ) * 100.0, 1 ) : 0.0;
                } else {
                    $final_price  = $regular;
                    $discount_kes = 0.0;
                }
            }
        }

        return array(
            'code'              => $def['code'],
            'label'             => $def['label'],
            'short_label'       => $def['short_label'],
            'period_text'       => $def['period_text'],
            'cycle_months'      => (int) $def['cycle_months'],
            'is_lifetime'       => (int) $def['is_lifetime'],
            'enabled'           => $enabled,
            'regular_price_kes' => $regular,
            'price_usd'         => sanitize_text_field( (string) ( $cfg['price_usd'] ?? '' ) ),
            'final_price_kes'   => $final_price,
            'discount_kes'      => $discount_kes,
            'savings_pct'       => $savings_pct,
            'offer_enabled'     => $offer_flag,
            'offer_active'      => $offer_active,
            'offer_expired'     => $offer_expired,
            'offer_type'        => $offer_type,
            'offer_value'       => $offer_val,
            'offer_label'       => $offer_active ? ( '' !== $offer_lbl ? $offer_lbl : 'Special Offer' ) : $offer_lbl,
            'valid_from'        => $valid_from ? $valid_from->format( 'Y-m-d\TH:i:s\Z' ) : null,
            'valid_until'       => $valid_to ? $valid_to->format( 'Y-m-d\TH:i:s\Z' ) : null,
        );
    }

    /**
     * Return ONLY enabled cycles for a product, evaluated at `$now_utc`.
     *
     * @param int                    $product_id
     * @param DateTimeImmutable|null $now_utc
     * @return array<string, array<string, mixed>>
     */
    public static function get_enabled_cycles( $product_id, ?DateTimeImmutable $now_utc = null ) {
        $raw = self::get_raw_cycles( $product_id );
        $out = array();
        foreach ( $raw as $code => $cfg ) {
            if ( ! empty( $cfg['enabled'] ) && is_numeric( $cfg['regular_price_kes'] ) && (float) $cfg['regular_price_kes'] >= 0 ) {
                $out[ $code ] = self::evaluate_cycle( $code, $cfg, $now_utc );
            }
        }
        return $out;
    }

    /**
     * Mandatory visibility gate: returns true iff product has >= 1 enabled licensing cycle.
     *
     * @param int $product_id
     * @return bool
     */
    public static function has_enabled_cycle( $product_id ) {
        return count( self::get_enabled_cycles( $product_id ) ) > 0;
    }

    /**
     * Public summary used by `[smeazy_products_grid]`, `[smeazy_product_page]`, checkout, and REST endpoints.
     *
     * @param int                    $product_id
     * @param DateTimeImmutable|null $now_utc
     * @return array<string, mixed>
     */
    public static function get_public_summary( $product_id, ?DateTimeImmutable $now_utc = null ) {
        $enabled = self::get_enabled_cycles( $product_id, $now_utc );
        if ( empty( $enabled ) ) {
            return array(
                'visible'                  => false,
                'enabled_count'            => 0,
                'cycles'                   => array(),
                'default_cycle'            => null,
                'lowest_price_kes'         => null,
                'lowest_regular_price_kes' => null,
                'has_active_offer'         => false,
                'best_offer_label'         => '',
                'best_savings_pct'         => 0.0,
                'soonest_offer_until'      => null,
                'cycle_short_labels'       => array(),
            );
        }

        $default_cycle = isset( $enabled['annual'] ) ? 'annual' : (string) array_key_first( $enabled );
        $lowest_price  = null;
        $lowest_reg    = null;
        $has_offer     = false;
        $best_label    = '';
        $best_pct      = 0.0;
        $soonest_until = null;
        $short_labels  = array();

        foreach ( $enabled as $code => $c ) {
            $short_labels[] = $c['short_label'];
            if ( null === $lowest_price || $c['final_price_kes'] < $lowest_price ) {
                $lowest_price = $c['final_price_kes'];
                $lowest_reg   = $c['regular_price_kes'];
            }
            if ( ! empty( $c['offer_active'] ) ) {
                $has_offer = true;
                if ( $c['savings_pct'] >= $best_pct ) {
                    $best_pct   = $c['savings_pct'];
                    $best_label = $c['offer_label'];
                }
                if ( ! empty( $c['valid_until'] ) && ( null === $soonest_until || strcmp( $c['valid_until'], $soonest_until ) < 0 ) ) {
                    $soonest_until = $c['valid_until'];
                }
            }
        }

        return array(
            'visible'                  => true,
            'enabled_count'            => count( $enabled ),
            'cycles'                   => $enabled,
            'default_cycle'            => $default_cycle,
            'lowest_price_kes'         => $lowest_price,
            'lowest_regular_price_kes' => $lowest_reg,
            'has_active_offer'         => $has_offer,
            'best_offer_label'         => $best_label,
            'best_savings_pct'         => $best_pct,
            'soonest_offer_until'      => $soonest_until,
            'cycle_short_labels'       => $short_labels,
        );
    }

    /**
     * Parse an ISO-8601 UTC timestamp safely.
     *
     * @param string $raw
     * @return DateTimeImmutable|null
     */
    public static function parse_utc_dt( $raw ) {
        $clean = trim( (string) $raw );
        if ( '' === $clean ) {
            return null;
        }
        try {
            if ( ! str_ends_with( $clean, 'Z' ) && false === strpos( $clean, '+' ) && ! preg_match( '/-\d{2}:\d{2}$/', $clean ) ) {
                $clean = str_replace( ' ', 'T', $clean ) . 'Z';
            }
            return ( new DateTimeImmutable( $clean, new DateTimeZone( 'UTC' ) ) )->setTimezone( new DateTimeZone( 'UTC' ) );
        } catch ( Exception $e ) {
            return null;
        }
    }

    /**
     * Convert a WP Admin `datetime-local` input (in site timezone) or ISO string to canonical UTC ISO-8601.
     *
     * @param string $raw
     * @return string|null
     */
    public static function parse_local_input_to_utc_iso( $raw ) {
        $clean = trim( (string) $raw );
        if ( '' === $clean ) {
            return null;
        }
        try {
            if ( str_ends_with( $clean, 'Z' ) || preg_match( '/[+-]\d{2}:\d{2}$/', $clean ) ) {
                $dt = new DateTimeImmutable( $clean );
            } else {
                $tz = function_exists( 'wp_timezone' ) ? wp_timezone() : new DateTimeZone( 'UTC' );
                $dt = new DateTimeImmutable( str_replace( ' ', 'T', $clean ), $tz );
            }
            return $dt->setTimezone( new DateTimeZone( 'UTC' ) )->format( 'Y-m-d\TH:i:s\Z' );
        } catch ( Exception $e ) {
            return null;
        }
    }

    /**
     * Normalize an existing UTC ISO string.
     *
     * @param string $raw
     * @return string|null
     */
    public static function normalize_utc_iso( $raw ) {
        $dt = self::parse_utc_dt( $raw );
        return $dt ? $dt->format( 'Y-m-d\TH:i:s\Z' ) : null;
    }

    /**
     * Format a UTC ISO string into WP site timezone `Y-m-d\TH:i` for HTML `<input type="datetime-local">`.
     *
     * @param string|null $utc_iso
     * @return string
     */
    public static function utc_iso_to_local_input( $utc_iso ) {
        if ( empty( $utc_iso ) ) {
            return '';
        }
        $dt = self::parse_utc_dt( (string) $utc_iso );
        if ( ! $dt ) {
            return '';
        }
        $tz = function_exists( 'wp_timezone' ) ? wp_timezone() : new DateTimeZone( 'UTC' );
        return $dt->setTimezone( $tz )->format( 'Y-m-d\TH:i' );
    }

    /**
     * Human-readable expiry date string in WP site timezone.
     *
     * @param string|null $utc_iso
     * @return string
     */
    public static function format_display_datetime( $utc_iso ) {
        if ( empty( $utc_iso ) ) {
            return '';
        }
        $dt = self::parse_utc_dt( (string) $utc_iso );
        if ( ! $dt ) {
            return '';
        }
        $tz = function_exists( 'wp_timezone' ) ? wp_timezone() : new DateTimeZone( 'UTC' );
        return $dt->setTimezone( $tz )->format( 'M j, Y H:i' );
    }
}
