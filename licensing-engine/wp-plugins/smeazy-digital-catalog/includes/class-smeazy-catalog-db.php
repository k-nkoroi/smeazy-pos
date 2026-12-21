<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Database schema manager (`dbDelta`) for SMEazy Digital Catalog releases & platform files.
 */
class Smeazy_Cat_DB {
    const DB_VERSION = '1.1.0';

    public static function table( $name ) {
        global $wpdb;
        return $wpdb->prefix . 'smeazy_' . $name;
    }

    public static function maybe_upgrade() {
        if ( get_option( 'smeazy_cat_db_version' ) !== self::DB_VERSION ) {
            self::install();
        }
    }

    public static function install() {
        global $wpdb;
        require_once ABSPATH . 'wp-admin/includes/upgrade.php';
        $charset = $wpdb->get_charset_collate();

        $t_rel   = self::table( 'releases' );
        $t_files = self::table( 'release_files' );

        $sql = "
CREATE TABLE {$t_rel} (
  id bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  product_id bigint(20) unsigned NOT NULL,
  version varchar(48) NOT NULL,
  channel varchar(16) NOT NULL DEFAULT 'stable',
  release_date date NOT NULL,
  changelog longtext NULL,
  is_latest tinyint(1) NOT NULL DEFAULT 0,
  created_at datetime NOT NULL,
  PRIMARY KEY  (id),
  KEY idx_prod_rel (product_id, release_date, id)
) {$charset};

CREATE TABLE {$t_files} (
  id bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  release_id bigint(20) unsigned NOT NULL,
  product_id bigint(20) unsigned NOT NULL,
  platform varchar(32) NOT NULL DEFAULT 'windows',
  target varchar(48) NOT NULL DEFAULT '',
  label varchar(120) NOT NULL,
  file_name varchar(255) NOT NULL,
  stored_path varchar(512) NOT NULL,
  file_size bigint(20) unsigned NOT NULL DEFAULT 0,
  sha256 char(64) NOT NULL,
  updater_sig longtext NULL,
  download_count bigint(20) unsigned NOT NULL DEFAULT 0,
  created_at datetime NOT NULL,
  PRIMARY KEY  (id),
  KEY idx_rel_plat (release_id, platform),
  KEY idx_prod_files (product_id),
  KEY idx_prod_target (product_id, target)
) {$charset};
";

        dbDelta( $sql );
        update_option( 'smeazy_cat_db_version', self::DB_VERSION, false );
    }
}
