<?php
/**
 * Safe-by-default uninstall script for SMEazy Licensing Engine.
 *
 * Preserves all customer orders, legal clickwrap acceptances, and issued licenses
 * unless `define( 'SMEAZY_DELETE_DATA_ON_UNINSTALL', true );` is explicitly placed in wp-config.php.
 */

if ( ! defined( 'WP_UNINSTALL_PLUGIN' ) ) {
    exit;
}

if ( ! defined( 'SMEAZY_DELETE_DATA_ON_UNINSTALL' ) || true !== SMEAZY_DELETE_DATA_ON_UNINSTALL ) {
    return;
}

global $wpdb;
$tables = array(
    'smeazy_rate_limits',
    'smeazy_backup_outbox',
    'smeazy_license_events',
    'smeazy_licenses',
    'smeazy_agreement_acceptances',
    'smeazy_orders',
    'smeazy_agreement_versions',
);
foreach ( $tables as $t ) {
    $wpdb->query( "DROP TABLE IF EXISTS {$wpdb->prefix}{$t}" ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
}

$opts = array(
    'smeazy_lic_settings',
    'smeazy_lic_secrets_vault',
    'smeazy_lic_db_version',
);
foreach ( $opts as $opt ) {
    delete_option( $opt );
}
