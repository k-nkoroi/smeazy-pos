<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Database schema manager (`dbDelta`) for SMEazy Licensing Engine.
 */
class Smeazy_Lic_DB {
    const DB_VERSION = '1.2.0';

    public static function maybe_upgrade() {
        if ( self::DB_VERSION !== get_option( 'smeazy_lic_db_version', '' ) ) {
            self::install();
        }
    }

    public static function table( $name ) {
        global $wpdb;
        return $wpdb->prefix . 'smeazy_' . $name;
    }

    public static function install() {
        global $wpdb;
        require_once ABSPATH . 'wp-admin/includes/upgrade.php';
        $charset = $wpdb->get_charset_collate();

        $t_agreements  = self::table( 'agreement_versions' );
        $t_orders      = self::table( 'orders' );
        $t_acceptances = self::table( 'agreement_acceptances' );
        $t_licenses    = self::table( 'licenses' );
        $t_events      = self::table( 'license_events' );
        $t_outbox      = self::table( 'backup_outbox' );
        $t_rates       = self::table( 'rate_limits' );

        $sql = "
CREATE TABLE {$t_agreements} (
  version_code varchar(40) NOT NULL,
  title varchar(255) NOT NULL,
  content_sha256 char(64) NOT NULL,
  canonical_text longtext NOT NULL,
  is_active tinyint(1) NOT NULL DEFAULT 0,
  published_at datetime NOT NULL,
  PRIMARY KEY  (version_code),
  KEY idx_active (is_active, published_at)
) {$charset};

CREATE TABLE {$t_orders} (
  id char(36) NOT NULL,
  user_id bigint(20) unsigned NOT NULL,
  product_id bigint(20) unsigned NOT NULL DEFAULT 0,
  order_type varchar(32) NOT NULL DEFAULT 'NEW_LICENSE',
  target_license_id char(36) NULL,
  payment_provider varchar(32) NOT NULL DEFAULT 'MPESA',
  payment_ref varchar(128) NOT NULL,
  external_tracking_id varchar(128) NULL,
  cycle_code varchar(24) NOT NULL DEFAULT 'annual',
  cycle_months int NOT NULL DEFAULT 12,
  is_lifetime tinyint(1) NOT NULL DEFAULT 0,
  regular_price_kes decimal(12,2) NOT NULL DEFAULT 0.00,
  discount_kes decimal(12,2) NOT NULL DEFAULT 0.00,
  offer_label varchar(120) NULL,
  offer_valid_until datetime NULL,
  amount_kes decimal(12,2) NOT NULL DEFAULT 0.00,
  currency char(3) NOT NULL DEFAULT 'KES',
  status varchar(24) NOT NULL DEFAULT 'PENDING',
  verified_by_user_id bigint(20) unsigned NULL,
  verified_at datetime NULL,
  notes text NULL,
  created_at datetime NOT NULL,
  updated_at datetime NOT NULL,
  PRIMARY KEY  (id),
  UNIQUE KEY uq_payment_ref (payment_ref),
  KEY idx_user_status (user_id, status),
  KEY idx_product_user (product_id, user_id)
) {$charset};

CREATE TABLE {$t_acceptances} (
  id char(36) NOT NULL,
  user_id bigint(20) unsigned NOT NULL,
  order_id char(36) NOT NULL,
  agreement_version varchar(40) NOT NULL,
  content_sha256 char(64) NOT NULL,
  accepted_at datetime NOT NULL,
  ip_address varchar(64) NOT NULL,
  user_agent varchar(512) NOT NULL,
  PRIMARY KEY  (id),
  UNIQUE KEY uq_order_acceptance (order_id),
  KEY idx_user_acc (user_id, accepted_at)
) {$charset};

CREATE TABLE {$t_licenses} (
  id char(36) NOT NULL,
  user_id bigint(20) unsigned NOT NULL,
  product_id bigint(20) unsigned NOT NULL DEFAULT 0,
  product_slug varchar(120) NOT NULL DEFAULT 'smeazy-pos',
  acceptance_id char(36) NULL,
  order_id char(36) NULL,
  license_key_hash char(64) NOT NULL,
  license_key_enc text NOT NULL,
  license_key_masked varchar(48) NOT NULL,
  plan_code varchar(64) NOT NULL DEFAULT 'SMEAZY_POS_STANDARD',
  cycle_code varchar(24) NOT NULL DEFAULT 'annual',
  renewal_cycle_months int NOT NULL DEFAULT 12,
  is_lifetime tinyint(1) NOT NULL DEFAULT 0,
  status varchar(24) NOT NULL DEFAULT 'UNUSED',
  activated_at datetime NULL,
  activation_date_locked tinyint(1) NOT NULL DEFAULT 0,
  renewal_at datetime NULL,
  grace_hours int NOT NULL DEFAULT 48,
  anon_company_id varchar(48) NULL,
  company_hash char(64) NULL,
  rebind_count int NOT NULL DEFAULT 0,
  last_rebound_at datetime NULL,
  last_heartbeat_at datetime NULL,
  cert_version int NOT NULL DEFAULT 1,
  provision_type varchar(32) NOT NULL DEFAULT 'PURCHASED',
  notes text NULL,
  created_at datetime NOT NULL,
  updated_at datetime NOT NULL,
  PRIMARY KEY  (id),
  UNIQUE KEY uq_license_key_hash (license_key_hash),
  UNIQUE KEY uq_anon_company (anon_company_id),
  UNIQUE KEY uq_company_hash (company_hash),
  KEY idx_lic_user (user_id, product_id),
  KEY idx_lic_status (status, renewal_at)
) {$charset};

CREATE TABLE {$t_events} (
  id char(36) NOT NULL,
  license_id char(36) NOT NULL,
  event_type varchar(64) NOT NULL,
  actor_user_id bigint(20) unsigned NULL,
  payload_json longtext NOT NULL,
  ip_address varchar(64) NULL,
  created_at datetime NOT NULL,
  PRIMARY KEY  (id),
  KEY idx_ev_license (license_id, created_at),
  KEY idx_ev_type (event_type, created_at)
) {$charset};

CREATE TABLE {$t_outbox} (
  id bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  event_id char(36) NOT NULL,
  event_type varchar(64) NOT NULL,
  payload_json longtext NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'PENDING',
  attempts int NOT NULL DEFAULT 0,
  next_retry_at datetime NOT NULL,
  last_error text NULL,
  created_at datetime NOT NULL,
  synced_at datetime NULL,
  PRIMARY KEY  (id),
  UNIQUE KEY uq_outbox_event (event_id),
  KEY idx_outbox_pending (status, next_retry_at)
) {$charset};

CREATE TABLE {$t_rates} (
  bucket_key varchar(128) NOT NULL,
  window_start bigint(20) unsigned NOT NULL,
  hit_count int unsigned NOT NULL DEFAULT 1,
  updated_at datetime NOT NULL,
  PRIMARY KEY  (bucket_key, window_start),
  KEY idx_rates_updated (updated_at)
) {$charset};
";

        dbDelta( $sql );
        self::seed_default_agreement();
        update_option( 'smeazy_lic_db_version', self::DB_VERSION, false );
    }

    public static function seed_default_agreement() {
        global $wpdb;
        $table = self::table( 'agreement_versions' );
        $exists = $wpdb->get_var( $wpdb->prepare( "SELECT version_code FROM {$table} WHERE version_code = %s", 'v2.0-2026-12' ) );
        if ( $exists ) {
            return;
        }

        $text = implode( "\n", array(
            'STRUCTELLECT INDUSTRIES — SMEAZY DIGITAL SOLUTIONS',
            'TERMS OF USE & SOFTWARE LICENSE AGREEMENT (VERSION 2.0)',
            '',
            '1. LICENSE GRANT (SINGLE COMPANY, UNLIMITED DEVICES): Subject to verified payment, Structellect Industries grants the subscribing company a non-exclusive, non-transferable renewable license to operate the licensed SMEazy software for ONE (1) registered company across unlimited authorized local LAN and remote user devices.',
            '',
            '2. ACTIVATION DATE & 12-MONTH RENEWAL TERM: License validity commences on the Activation Date (or admin-locked activation date for beta/migration accounts) and renews twelve (12) calendar months thereafter (leap years clamped from Feb 29 to Feb 28). Early renewals extend from the current Renewal Date (+12 calendar months); late renewals grant a full 12 calendar months from confirmation.',
            '',
            '3. 48-HOUR GRACE PERIOD & DISCONNECTION: Upon reaching the Renewal Date without renewal, SMEazy software enters a 48-hour grace period displaying a live countdown banner. After 48 hours, operational functions lock automatically until renewed online at https://smeazy.structellect.co.ke or via an Offline Renewal Certificate.',
            '',
            '4. INDEPENDENT CLIENT INFRASTRUCTURE & OFFLINE PRIVACY: SMEazy POS operates offline-first on client-owned devices and databases. Structellect Industries never collects sales, inventory, recipe, or customer PII during activation or renewal—only an anonymized one-way cryptographic company identifier and license metadata.',
            '',
            '5. HARDWARE, PERIPHERALS & IMPROPER USE BOUNDARIES: The client is responsible for maintaining compliant operating systems, thermal printers, RFID/NFC hardware, local backups, and power protection. Tampering with system clocks, attempting to bind one License Number across multiple companies, or reverse-engineering license certificates constitutes a breach and may result in license suspension.',
            '',
            '6. SUPPORT & BILLING: Official support is provided via https://smeazy.structellect.co.ke and support@structellect.co.ke.',
        ) );

        $wpdb->insert(
            $table,
            array(
                'version_code'   => 'v2.0-2026-12',
                'title'          => 'SMEazy Digital Solutions — Terms of Use & Software License Agreement (v2.0)',
                'content_sha256' => hash( 'sha256', $text ),
                'canonical_text' => $text,
                'is_active'      => 1,
                'published_at'   => gmdate( 'Y-m-d H:i:s' ),
            ),
            array( '%s', '%s', '%s', '%s', '%d', '%s' )
        );
    }
}
