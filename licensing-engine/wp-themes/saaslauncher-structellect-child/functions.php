<?php
/**
 * Structellect SaasLauncher Child — functions.php
 *
 * CRITICAL FIX: Parent `saaslauncher/functions.php` calls
 * `wp_enqueue_style( 'saaslauncher-style', get_stylesheet_uri(), ... )`, which in a child theme
 * resolves to the child's empty `style.css` instead of the parent's 35 KB base stylesheet.
 * We explicitly enqueue `get_template_directory_uri() . '/style.css'` here so 100% of
 * SaasLauncher's base stylesheet, blocks, AOS, and Swiper assets load intact with ZERO custom CSS.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

add_action( 'wp_enqueue_scripts', function () {
	$parent = wp_get_theme( get_template() );
	$ver    = $parent ? (string) $parent->get( 'Version' ) : '2.0.21';
	wp_enqueue_style(
		'saaslauncher-parent-style',
		get_template_directory_uri() . '/style.css',
		array(),
		$ver
	);
}, 5 );

add_action( 'after_setup_theme', function () {
	add_editor_style( get_template_directory_uri() . '/style.css' );
}, 20 );
