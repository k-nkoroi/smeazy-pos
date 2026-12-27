<?php
/**
 * Plugin Name: SMEazy Digital Catalog
 * Plugin URI:  https://smeazy.structellect.co.ke
 * Description: Digital product catalog, multi-cycle licensing & time-limited discount offers, chunked multi-platform installer release manager, hardened static Demo ZIP runner (/{product-slug}/demo/), latest-to-oldest version sorter, and license-gated protected downloads for SMEazy Digital Solutions.
 * Version:     1.2.0
 * Requires at least: 6.0
 * Requires PHP: 8.1
 * Author:      Structellect Industries — SMEazy Digital Solutions
 * Author URI:  https://smeazy.structellect.co.ke
 * License:     Proprietary / GPLv2 compatible wrapper
 * Text Domain: smeazy-digital-catalog
 */

if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

define( 'SMEAZY_CAT_VERSION', '1.2.0' );
define( 'SMEAZY_CAT_DIR', plugin_dir_path( __FILE__ ) );
define( 'SMEAZY_CAT_URL', plugin_dir_url( __FILE__ ) );

require_once SMEAZY_CAT_DIR . 'includes/class-smeazy-catalog-db.php';
require_once SMEAZY_CAT_DIR . 'includes/class-smeazy-catalog-pricing.php';
require_once SMEAZY_CAT_DIR . 'includes/class-smeazy-catalog-cpt.php';
require_once SMEAZY_CAT_DIR . 'includes/class-smeazy-demo-runner.php';
require_once SMEAZY_CAT_DIR . 'includes/class-smeazy-releases.php';
require_once SMEAZY_CAT_DIR . 'includes/class-smeazy-catalog-shortcodes.php';

function smeazy_cat_activate() {
    Smeazy_Cat_DB::install();
    Smeazy_Cat_CPT::register_types();
    Smeazy_Cat_CPT::seed_industries();
    Smeazy_Cat_Demo_Runner::add_rewrite_rules();
    Smeazy_Cat_Releases::ensure_protected_dirs();
    flush_rewrite_rules();
}
register_activation_hook( __FILE__, 'smeazy_cat_activate' );

function smeazy_cat_deactivate() {
    flush_rewrite_rules();
}
register_deactivation_hook( __FILE__, 'smeazy_cat_deactivate' );

function smeazy_cat_boot() {
    Smeazy_Cat_DB::maybe_upgrade();
    Smeazy_Cat_CPT::init();
    Smeazy_Cat_Demo_Runner::init();
    Smeazy_Cat_Releases::init();
    Smeazy_Cat_Shortcodes::init();
}
add_action( 'plugins_loaded', 'smeazy_cat_boot' );
