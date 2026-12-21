<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Transactional HTML mailer for SMEazy Licensing Engine.
 * Supports customizable WP-Admin templates for purchase receipts, manual approvals,
 * beta migration welcomes (with password-setup links), renewals, and 30/7/1-day expiry reminders.
 */
class Smeazy_Lic_Mailer {
    public static function default_templates() {
        return array(
            'purchase_receipt' => array(
                'subject' => 'Your {{product_name}} License Number — {{order_ref}}',
                'body'    => "Hello {{name}},\n\nThank you for purchasing {{product_name}} from {{brand_name}} ({{licensor_name}}).\n\nOrder Reference: {{order_ref}}\nLicense Number: {{license_key}}\nScope: 1 Company · Unlimited Devices\n\nNext steps:\n1. Open My Purchases: {{my_purchases_url}}\n2. Download installers for all platforms: {{download_url}}\n3. Enter your License Number during New Company Registration.\n\nNeed help? Contact {{support_email}} ({{support_phones}}).",
            ),
            'manual_pending'   => array(
                'subject' => 'Order Received ({{order_ref}}) — Payment Verification Pending',
                'body'    => "Hello {{name}},\n\nWe received your order for {{product_name}}.\n\nOrder Reference: {{order_ref}}\nAmount: KES {{amount_kes}}\n\nPayment Instructions:\n{{manual_instructions}}\n\nOnce an administrator confirms your transfer, your License Number and installers will appear automatically in My Purchases: {{my_purchases_url}}\n\nSupport: {{support_email}} ({{support_phones}}).",
            ),
            'manual_approved'  => array(
                'subject' => 'Payment Verified — Your {{product_name}} License is Ready',
                'body'    => "Hello {{name}},\n\nYour payment for order {{order_ref}} has been verified.\n\nProduct: {{product_name}}\nLicense Number: {{license_key}}\n\nView your license and download installers in My Purchases:\n{{my_purchases_url}}\n\nDirect Downloads:\n{{download_url}}\n\nSupport: {{support_email}} ({{support_phones}}).",
            ),
            'beta_welcome'     => array(
                'subject' => 'Your {{product_name}} Account & License Are Ready',
                'body'    => "Hello {{name}},\n\nAn account and license for {{product_name}} have been provisioned for you by {{brand_name}}.\n\nLicense Number: {{license_key}}\nActivation Date: {{activation_date}}\nRenewal Date: {{renewal_date}}\n\nSet your account password (if you have not yet signed in):\n{{reset_password_url}}\n\nAccess My Purchases & Downloads:\n{{my_purchases_url}}\n\nTo bind an existing installation, open SMEazy POS -> Settings -> License -> Activate Existing Beta Install and enter the License Number above.\n\nSupport: {{support_email}} ({{support_phones}}).",
            ),
            'renewal_confirmed' => array(
                'subject' => 'License Renewed — {{product_name}} ({{license_key_masked}})',
                'body'    => "Hello {{name}},\n\nYour {{product_name}} license ({{license_key_masked}}) has been renewed.\n\nNew Renewal Date: {{renewal_date}}\n\nIn SMEazy POS, click Settings -> License -> Check Renewal Status (or copy your Offline Renewal Code from My Purchases for air-gapped venues):\n{{my_purchases_url}}\n\nSupport: {{support_email}} ({{support_phones}}).",
            ),
            'expiry_reminder'  => array(
                'subject' => 'Renewal Reminder ({{days_left}} days remaining) — {{product_name}}',
                'body'    => "Hello {{name}},\n\nYour {{product_name}} license ({{license_key_masked}}) is due for renewal in {{days_left}} day(s) on {{renewal_date}}.\n\nRenew in your User Account to keep uninterrupted operation across all devices:\n{{my_purchases_url}}\n\nIf you need assistance, contact {{support_email}} ({{support_phones}}).",
            ),
        );
    }

    public static function get_template( $key ) {
        $defaults = self::default_templates();
        $base     = isset( $defaults[ $key ] ) ? $defaults[ $key ] : array( 'subject' => 'SMEazy Licensing Notification', 'body' => '' );
        $saved    = get_option( 'smeazy_lic_email_templates', array() );
        if ( is_array( $saved ) && isset( $saved[ $key ] ) && is_array( $saved[ $key ] ) ) {
            return array(
                'subject' => ! empty( $saved[ $key ]['subject'] ) ? (string) $saved[ $key ]['subject'] : $base['subject'],
                'body'    => ! empty( $saved[ $key ]['body'] ) ? (string) $saved[ $key ]['body'] : $base['body'],
            );
        }
        return $base;
    }

    /** @param array<string, string> $vars */
    public static function render_and_send( $to_email, $template_key, array $vars ) {
        $to = sanitize_email( (string) $to_email );
        if ( '' === $to ) {
            return false;
        }
        $tpl = self::get_template( $template_key );
        $defaults = array(
            'brand_name'          => (string) Smeazy_Lic_Vault::get( 'brand_name', 'SMEazy Digital Solutions' ),
            'licensor_name'       => (string) Smeazy_Lic_Vault::get( 'licensor_name', 'Structellect Industries' ),
            'portal_url'          => (string) Smeazy_Lic_Vault::get( 'portal_url', 'https://smeazy.structellect.co.ke' ),
            'support_email'       => (string) Smeazy_Lic_Vault::get( 'support_email', 'support@structellect.co.ke' ),
            'support_phones'      => (string) Smeazy_Lic_Vault::get( 'support_phones', '0758919311 / 0143063767' ),
            'my_purchases_url'    => Smeazy_Lic_Vault::get_page_url( 'my_purchases_page_id', '/my-purchases/' ),
            'manual_instructions' => (string) Smeazy_Lic_Vault::get( 'manual_instructions', '' ),
        );
        $merged = array_merge( $defaults, $vars );

        $subject = $tpl['subject'];
        $plain   = $tpl['body'];
        foreach ( $merged as $k => $v ) {
            $token   = '{{' . $k . '}}';
            $subject = str_replace( $token, (string) $v, $subject );
            $plain   = str_replace( $token, (string) $v, $plain );
        }

        $html_body = self::wrap_html( $subject, $plain, $merged['brand_name'], $merged['licensor_name'], $merged['support_email'] );
        $from_name = sanitize_text_field( (string) Smeazy_Lic_Vault::get( 'mail_from_name', 'SMEazy Digital Solutions' ) );
        $from_mail = sanitize_email( (string) Smeazy_Lic_Vault::get( 'mail_from_email', 'licensing@structellect.co.ke' ) );
        $reply_to  = sanitize_email( (string) Smeazy_Lic_Vault::get( 'mail_reply_to', 'support@structellect.co.ke' ) );

        $headers = array( 'Content-Type: text/html; charset=UTF-8' );
        if ( '' !== $from_mail ) {
            $headers[] = sprintf( 'From: %s <%s>', $from_name, $from_mail );
        }
        if ( '' !== $reply_to ) {
            $headers[] = sprintf( 'Reply-To: %s', $reply_to );
        }

        return wp_mail( $to, $subject, $html_body, $headers );
    }

    private static function wrap_html( $heading, $plain_text, $brand, $licensor, $support_email ) {
        $escaped_body = nl2br( esc_html( $plain_text ) );
        $escaped_body = preg_replace(
            '/(https?:\/\/[^\s<]+)/i',
            '<a href="$1" style="color:#059669;text-decoration:underline;">$1</a>',
            $escaped_body
        );
        return '<!doctype html><html><body style="margin:0;padding:24px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;color:#0f172a;">'
            . '<div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">'
            . '<div style="background:#0f172a;color:#ffffff;padding:20px 24px;">'
            . '<div style="font-size:12px;letter-spacing:0.08em;text-transform:uppercase;color:#10b981;font-weight:700;">' . esc_html( $licensor ) . '</div>'
            . '<div style="font-size:18px;font-weight:700;margin-top:4px;">' . esc_html( $brand ) . '</div>'
            . '</div>'
            . '<div style="padding:24px;font-size:14px;line-height:1.65;">'
            . '<h2 style="margin:0 0 14px;font-size:17px;color:#0f172a;">' . esc_html( $heading ) . '</h2>'
            . '<div>' . $escaped_body . '</div>'
            . '</div>'
            . '<div style="padding:16px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;">'
            . esc_html( $licensor ) . ' &middot; ' . esc_html( $brand ) . ' &middot; Support: ' . esc_html( $support_email )
            . '</div></div></body></html>';
    }

    /**
     * Daily WP-Cron task sending 30-, 7-, and 1-day renewal reminders without duplicates.
     */
    public static function send_due_reminders() {
        global $wpdb;
        $t_lic = Smeazy_Lic_DB::table( 'licenses' );
        $t_ev  = Smeazy_Lic_DB::table( 'license_events' );
        $rows  = $wpdb->get_results(
            "SELECT * FROM {$t_lic} WHERE status = 'ACTIVE' AND renewal_at IS NOT NULL", // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
            ARRAY_A
        );
        if ( empty( $rows ) ) {
            return 0;
        }

        $now  = new DateTimeImmutable( 'now', new DateTimeZone( 'UTC' ) );
        $sent = 0;

        foreach ( $rows as $lic ) {
            $renewal = Smeazy_Lic_Crypto::parse_utc( $lic['renewal_at'] );
            $diff    = (int) ceil( ( $renewal->getTimestamp() - $now->getTimestamp() ) / 86400 );
            $bucket  = null;
            if ( $diff <= 1 && $diff >= 0 ) {
                $bucket = 1;
            } elseif ( $diff <= 7 && $diff > 1 ) {
                $bucket = 7;
            } elseif ( $diff <= 30 && $diff > 7 ) {
                $bucket = 30;
            }
            if ( null === $bucket ) {
                continue;
            }

            $ev_type = 'EXPIRY_REMINDER_' . $bucket . 'D_' . $renewal->format( 'Ymd' );
            $already = $wpdb->get_var(
                $wpdb->prepare(
                    "SELECT id FROM {$t_ev} WHERE license_id = %s AND event_type = %s LIMIT 1",
                    $lic['id'],
                    $ev_type
                )
            );
            if ( $already ) {
                continue;
            }

            $user = get_userdata( (int) $lic['user_id'] );
            if ( ! $user || empty( $user->user_email ) ) {
                continue;
            }

            $prod = Smeazy_Lic_Licenses::get_product_meta( (int) $lic['product_id'], (string) $lic['product_slug'] );
            $ok   = self::render_and_send(
                $user->user_email,
                'expiry_reminder',
                array(
                    'name'               => $user->display_name ? $user->display_name : $user->user_login,
                    'product_name'       => $prod['name'],
                    'license_key_masked' => $lic['license_key_masked'],
                    'renewal_date'       => $renewal->format( 'Y-m-d H:i' ) . ' UTC',
                    'days_left'          => (string) max( 1, $diff ),
                )
            );

            if ( $ok ) {
                $sent++;
                Smeazy_Lic_Licenses::record_event( $lic['id'], $ev_type, null, array( 'days_left' => $diff ) );
            }
        }
        return $sent;
    }
}
