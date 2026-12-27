<?php
/**
 * Plugin Name: SMEazy Licensing Engine
 * Plugin URI:  https://smeazy.structellect.co.ke
 * Description: Production licensing engine for SMEazy Digital Solutions (Structellect Industries): encrypted Ed25519 signing vault, clickwrap v2.0 checkout, Paystack/PesaPal/Daraja/Manual payments, customer My Purchases portal, admin beta provisioning with backdated activation, REST API (/wp-json/smeazy-licensing/v1/*), and Cloudflare D1/R2 off-server backup sync.
 * Version:     1.2.1
 * Requires at least: 6.0
 * Requires PHP: 8.1
 * Author:      Structellect Industries — SMEazy Digital Solutions
 * Author URI:  https://smeazy.structellect.co.ke
 * License:     Proprietary / GPLv2 compatible wrapper
 * Text Domain: smeazy-licensing-engine
 */

if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

define( 'SMEAZY_LIC_VERSION', '1.2.1' );
define( 'SMEAZY_LIC_DIR', plugin_dir_path( __FILE__ ) );
define( 'SMEAZY_LIC_URL', plugin_dir_url( __FILE__ ) );

require_once SMEAZY_LIC_DIR . 'includes/class-smeazy-db.php';
require_once SMEAZY_LIC_DIR . 'includes/class-smeazy-vault.php';
require_once SMEAZY_LIC_DIR . 'includes/class-smeazy-crypto.php';
require_once SMEAZY_LIC_DIR . 'includes/class-smeazy-backup.php';
require_once SMEAZY_LIC_DIR . 'includes/class-smeazy-mailer.php';
require_once SMEAZY_LIC_DIR . 'includes/class-smeazy-gateways.php';
require_once SMEAZY_LIC_DIR . 'includes/class-smeazy-licenses.php';
require_once SMEAZY_LIC_DIR . 'includes/class-smeazy-rest.php';
require_once SMEAZY_LIC_DIR . 'includes/class-smeazy-admin.php';
require_once SMEAZY_LIC_DIR . 'includes/class-smeazy-shortcodes.php';

/**
 * Custom 5-minute WP-Cron schedule for Cloudflare backup outbox retries.
 *
 * @param array<string, mixed> $schedules
 * @return array<string, mixed>
 */
function smeazy_lic_cron_schedules( $schedules ) {
    $schedules['smeazy_every_five_minutes'] = array(
        'interval' => 300,
        'display'  => 'Every 5 Minutes (SMEazy Backup Sync)',
    );
    return $schedules;
}
add_filter( 'cron_schedules', 'smeazy_lic_cron_schedules' );

/**
 * Activation hook: create/migrate custom tables, seed v2.0 agreement, create customer role, schedule crons.
 */
function smeazy_lic_activate() {
    Smeazy_Lic_DB::install();
    Smeazy_Lic_Vault::ensure_defaults();

    if ( ! get_role( 'smeazy_customer' ) ) {
        add_role(
            'smeazy_customer',
            'SMEazy Customer',
            array(
                'read' => true,
            )
        );
    }

    if ( ! wp_next_scheduled( 'smeazy_lic_flush_backup_queue' ) ) {
        wp_schedule_event( time() + 60, 'smeazy_every_five_minutes', 'smeazy_lic_flush_backup_queue' );
    }
    if ( ! wp_next_scheduled( 'smeazy_lic_push_daily_snapshot' ) ) {
        wp_schedule_event( time() + 300, 'daily', 'smeazy_lic_push_daily_snapshot' );
    }
    if ( ! wp_next_scheduled( 'smeazy_lic_send_expiry_reminders' ) ) {
        wp_schedule_event( time() + 600, 'daily', 'smeazy_lic_send_expiry_reminders' );
    }
}
register_activation_hook( __FILE__, 'smeazy_lic_activate' );

/**
 * Deactivation hook: clear scheduled cron events (never deletes customer data).
 */
function smeazy_lic_deactivate() {
    wp_clear_scheduled_hook( 'smeazy_lic_flush_backup_queue' );
    wp_clear_scheduled_hook( 'smeazy_lic_push_daily_snapshot' );
    wp_clear_scheduled_hook( 'smeazy_lic_send_expiry_reminders' );
}
register_deactivation_hook( __FILE__, 'smeazy_lic_deactivate' );

/**
 * Boot plugin services on plugins_loaded.
 */
function smeazy_lic_boot() {
    Smeazy_Lic_DB::maybe_upgrade();
    Smeazy_Lic_Rest::init();
    Smeazy_Lic_Shortcodes::init();
    if ( is_admin() ) {
        Smeazy_Lic_Admin::init();
    }

    add_action( 'smeazy_lic_flush_backup_queue', array( 'Smeazy_Lic_Backup', 'flush_pending' ) );
    add_action( 'smeazy_lic_push_daily_snapshot', array( 'Smeazy_Lic_Backup', 'push_daily_snapshot' ) );
    add_action( 'smeazy_lic_send_expiry_reminders', array( 'Smeazy_Lic_Mailer', 'send_due_reminders' ) );

    // Keep customer accounts cleanly out of WP Admin clutter
    add_action( 'admin_init', function () {
        if ( defined( 'DOING_AJAX' ) && DOING_AJAX ) {
            return;
        }
        $user = wp_get_current_user();
        if ( $user && in_array( 'smeazy_customer', (array) $user->roles, true ) && ! current_user_can( 'manage_options' ) ) {
            $my_purchases = Smeazy_Lic_Vault::get_page_url( 'my_purchases_page_id', '/my-purchases/' );
            wp_safe_redirect( $my_purchases );
            exit;
        }
    } );
    add_filter( 'show_admin_bar', function ( $show ) {
        $user = wp_get_current_user();
        if ( $user && in_array( 'smeazy_customer', (array) $user->roles, true ) && ! current_user_can( 'manage_options' ) ) {
            return false;
        }
        return $show;
    } );
}
add_action( 'plugins_loaded', 'smeazy_lic_boot' );

/**
 * Public helper for Plugin 2 (`smeazy-digital-catalog`): verify whether a user owns a
 * verified purchase or admin-provisioned license for a given product post ID.
 *
 * @param int $user_id
 * @param int $product_id
 * @return bool
 */
function smeazy_user_owns_product_license( $user_id, $product_id ) {
    return Smeazy_Lic_Licenses::user_owns_product( (int) $user_id, (int) $product_id );
}
