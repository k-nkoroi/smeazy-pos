<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Transactional Outbox + HMAC-SHA256 Signed Backup Sync to Cloudflare Workers (D1 + optional R2).
 * Never pushes plaintext license keys or the Ed25519 private signing key off-server.
 */
class Smeazy_Lic_Backup {
    /** @param array<string, mixed> $payload */
    public static function enqueue( $event_type, array $payload ) {
        global $wpdb;
        $now = gmdate( 'Y-m-d H:i:s' );
        $wpdb->insert(
            Smeazy_Lic_DB::table( 'backup_outbox' ),
            array(
                'event_id'      => Smeazy_Lic_Crypto::uuid_v4(),
                'event_type'    => (string) $event_type,
                'payload_json'  => wp_json_encode( self::sanitize_payload( $payload ) ),
                'status'        => 'PENDING',
                'attempts'      => 0,
                'next_retry_at' => $now,
                'created_at'    => $now,
            )
        );
    }

    /** Strip any plaintext keys defensively before storing in outbox. */
    private static function sanitize_payload( array $payload ) {
        foreach ( $payload as $k => $v ) {
            if ( in_array( $k, array( 'license_key', 'license_key_plain', 'ed25519_secret_b64' ), true ) ) {
                unset( $payload[ $k ] );
            } elseif ( is_array( $v ) ) {
                $payload[ $k ] = self::sanitize_payload( $v );
            }
        }
        return $payload;
    }

    public static function is_enabled() {
        return (bool) Smeazy_Lic_Vault::get( 'backup_enabled', 0 )
            && '' !== trim( (string) Smeazy_Lic_Vault::get( 'backup_worker_url', '' ) )
            && '' !== Smeazy_Lic_Vault::get_secret( 'backup_hmac_secret' );
    }

    public static function flush_best_effort( $limit = 10 ) {
        if ( ! self::is_enabled() ) {
            return array( 'attempted' => 0, 'synced' => 0, 'failed' => 0 );
        }
        return self::flush_pending( $limit );
    }

    public static function flush_pending( $limit = 50 ) {
        if ( ! self::is_enabled() ) {
            return array( 'attempted' => 0, 'synced' => 0, 'failed' => 0 );
        }
        global $wpdb;
        $table  = Smeazy_Lic_DB::table( 'backup_outbox' );
        $now    = gmdate( 'Y-m-d H:i:s' );
        $rows   = $wpdb->get_results(
            $wpdb->prepare(
                "SELECT * FROM {$table} WHERE status IN ('PENDING','FAILED') AND next_retry_at <= %s ORDER BY id ASC LIMIT %d",
                $now,
                (int) $limit
            ),
            ARRAY_A
        );

        $worker = rtrim( (string) Smeazy_Lic_Vault::get( 'backup_worker_url' ), '/' );
        $secret = Smeazy_Lic_Vault::get_secret( 'backup_hmac_secret' );

        $attempted = 0;
        $synced    = 0;
        $failed    = 0;

        foreach ( $rows as $row ) {
            $attempted++;
            $raw = wp_json_encode( array(
                'event_id'   => $row['event_id'],
                'event_type' => $row['event_type'],
                'payload'    => json_decode( (string) $row['payload_json'], true ),
                'sent_at'    => gmdate( 'Y-m-d\TH:i:s\Z' ),
            ) );

            $res = self::post_signed( $worker . '/sync/event', $raw, $secret, 10 );
            if ( ! is_wp_error( $res ) ) {
                $synced++;
                $wpdb->update(
                    $table,
                    array(
                        'status'     => 'SYNCED',
                        'attempts'   => (int) $row['attempts'] + 1,
                        'last_error' => null,
                        'synced_at'  => gmdate( 'Y-m-d H:i:s' ),
                    ),
                    array( 'id' => (int) $row['id'] )
                );
            } else {
                $failed++;
                $attempts = (int) $row['attempts'] + 1;
                $backoff  = min( 3600, (int) pow( 2, min( 6, $attempts ) ) * 60 );
                $wpdb->update(
                    $table,
                    array(
                        'status'        => 'FAILED',
                        'attempts'      => $attempts,
                        'last_error'    => substr( $res->get_error_message(), 0, 800 ),
                        'next_retry_at' => gmdate( 'Y-m-d H:i:s', time() + $backoff ),
                    ),
                    array( 'id' => (int) $row['id'] )
                );
            }
        }

        return array( 'attempted' => $attempted, 'synced' => $synced, 'failed' => $failed );
    }

    public static function push_daily_snapshot() {
        if ( ! self::is_enabled() ) {
            return new WP_Error( 'backup_disabled', 'Off-server backup is disabled in Settings.' );
        }
        global $wpdb;
        $tables = array( 'agreement_versions', 'orders', 'agreement_acceptances', 'licenses', 'license_events' );
        $dump   = array();
        $counts = array();

        foreach ( $tables as $t ) {
            $full        = Smeazy_Lic_DB::table( $t );
            $rows        = $wpdb->get_results( "SELECT * FROM {$full}", ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
            $dump[ $t ]   = is_array( $rows ) ? $rows : array();
            $counts[ $t ] = count( $dump[ $t ] );
        }

        $snapshot_id = 'snap_' . gmdate( 'Ymd_His' ) . '_' . bin2hex( random_bytes( 4 ) );
        $raw_json    = wp_json_encode( array(
            'snapshot_id' => $snapshot_id,
            'created_at'  => gmdate( 'Y-m-d\TH:i:s\Z' ),
            'portal_url'  => Smeazy_Lic_Vault::get( 'portal_url' ),
            'tables'      => $dump,
        ) );
        $compressed  = function_exists( 'gzencode' ) ? gzencode( $raw_json, 6 ) : $raw_json;
        $encrypted   = Smeazy_Lic_Vault::encrypt( $compressed );
        $blob        = '' !== $encrypted ? $encrypted : base64_encode( $compressed );

        $body = wp_json_encode( array(
            'snapshot_id'    => $snapshot_id,
            'created_at'     => gmdate( 'Y-m-d\TH:i:s\Z' ),
            'encrypted'      => '' !== $encrypted,
            'payload_sha256' => hash( 'sha256', $blob ),
            'byte_size'      => strlen( $blob ),
            'record_counts'  => $counts,
            'blob'           => $blob,
        ) );

        $worker = rtrim( (string) Smeazy_Lic_Vault::get( 'backup_worker_url' ), '/' );
        $secret = Smeazy_Lic_Vault::get_secret( 'backup_hmac_secret' );
        $res    = self::post_signed( $worker . '/sync/snapshot', $body, $secret, 25 );
        if ( is_wp_error( $res ) ) {
            return $res;
        }
        return array(
            'snapshot_id'   => $snapshot_id,
            'byte_size'     => strlen( $blob ),
            'record_counts' => $counts,
        );
    }

    public static function get_health() {
        global $wpdb;
        $table  = Smeazy_Lic_DB::table( 'backup_outbox' );
        $counts = array( 'PENDING' => 0, 'SYNCED' => 0, 'FAILED' => 0 );
        $rows   = $wpdb->get_results( "SELECT status, COUNT(*) AS cnt FROM {$table} GROUP BY status", ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
        foreach ( (array) $rows as $r ) {
            $counts[ $r['status'] ] = (int) $r['cnt'];
        }
        $last_synced = $wpdb->get_var( "SELECT MAX(synced_at) FROM {$table} WHERE status = 'SYNCED'" ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared

        $remote = null;
        $worker = rtrim( (string) Smeazy_Lic_Vault::get( 'backup_worker_url', '' ), '/' );
        if ( '' !== $worker ) {
            $resp = wp_remote_get( $worker . '/sync/health', array( 'timeout' => 8 ) );
            if ( ! is_wp_error( $resp ) && 200 === (int) wp_remote_retrieve_response_code( $resp ) ) {
                $remote = json_decode( (string) wp_remote_retrieve_body( $resp ), true );
            } else {
                $remote = array(
                    'ok'    => false,
                    'error' => is_wp_error( $resp ) ? $resp->get_error_message() : 'HTTP ' . wp_remote_retrieve_response_code( $resp ),
                );
            }
        }

        return array(
            'enabled'        => self::is_enabled(),
            'outbox_counts'  => $counts,
            'last_synced_at' => $last_synced,
            'remote'         => $remote,
        );
    }

    private static function post_signed( $url, $raw_body, $secret, $timeout ) {
        $ts  = (string) time();
        $sig = Smeazy_Lic_Crypto::sign_hmac_body( $ts, $raw_body, $secret );
        $res = wp_remote_post(
            $url,
            array(
                'timeout' => (int) $timeout,
                'headers' => array(
                    'Content-Type'       => 'application/json',
                    'X-Smeazy-Timestamp' => $ts,
                    'X-Smeazy-Signature' => $sig,
                ),
                'body'    => $raw_body,
            )
        );
        if ( is_wp_error( $res ) ) {
            return $res;
        }
        $code = (int) wp_remote_retrieve_response_code( $res );
        if ( $code < 200 || $code >= 300 ) {
            return new WP_Error( 'backup_http_error', 'HTTP ' . $code . ': ' . substr( (string) wp_remote_retrieve_body( $res ), 0, 200 ) );
        }
        return json_decode( (string) wp_remote_retrieve_body( $res ), true );
    }
}
