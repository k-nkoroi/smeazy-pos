<?php
if ( ! defined( 'WP_UNINSTALL_PLUGIN' ) ) {
    exit;
}

// Safe-by-default: preserve product releases, uploaded installers, and demo bundles unless explicitly opted in.
if ( defined( 'SMEAZY_DELETE_DATA_ON_UNINSTALL' ) && true === SMEAZY_DELETE_DATA_ON_UNINSTALL ) {
    global $wpdb;
    $wpdb->query( 'DROP TABLE IF EXISTS ' . $wpdb->prefix . 'smeazy_release_files' ); // phpcs:ignore WordPress.DB.PreparedSQL.NotPrepared
    $wpdb->query( 'DROP TABLE IF EXISTS ' . $wpdb->prefix . 'smeazy_releases' ); // phpcs:ignore WordPress.DB.PreparedSQL.NotPrepared
    delete_option( 'smeazy_cat_db_version' );
}
