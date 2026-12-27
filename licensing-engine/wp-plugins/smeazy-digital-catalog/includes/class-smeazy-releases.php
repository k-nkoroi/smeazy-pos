<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Multi-Platform Version Release Manager, 2 MB Chunked Uploader, Latest-to-Oldest Sorter,
 * and License-Gated Protected Download Streaming Endpoint.
 */
class Smeazy_Cat_Releases {
    const NS = 'smeazy-catalog/v1';

    /** @var array<int, string> */
    const ALLOWED_INSTALLER_EXTENSIONS = array(
        'exe', 'msi', 'apk', 'dmg', 'pkg', 'appimage', 'deb', 'rpm', 'zip', 'gz', 'tgz',
    );

    public static function init() {
        add_action( 'rest_api_init', array( __CLASS__, 'register_routes' ) );
        add_action( 'template_redirect', array( __CLASS__, 'maybe_handle_browser_download' ), 5 );
    }

    /**
     * Native WordPress browser download URL (uses standard WP cookie session auth,
     * immune to WP REST API `X-WP-Nonce` / `user_id = 0` rejections on plain `<a>` links).
     *
     * @param int $file_id
     * @return string
     */
    public static function get_browser_download_url( $file_id ) {
        return add_query_arg(
            array(
                'smeazy_download' => (int) $file_id,
            ),
            home_url( '/' )
        );
    }

    /**
     * Handle direct browser downloads at `/?smeazy_download={file_id}` cleanly.
     */
    public static function maybe_handle_browser_download() {
        if ( ! isset( $_GET['smeazy_download'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
            return;
        }
        $fid = absint( wp_unslash( $_GET['smeazy_download'] ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        if ( $fid <= 0 ) {
            return;
        }

        global $wpdb;
        $row = $wpdb->get_row(
            $wpdb->prepare( 'SELECT * FROM ' . Smeazy_Cat_DB::table( 'release_files' ) . ' WHERE id = %d LIMIT 1', $fid ),
            ARRAY_A
        );
        if ( ! $row ) {
            wp_die(
                'The requested installer file could not be found.',
                'Download Not Found',
                array( 'response' => 404, 'back_link' => true )
            );
        }

        $product_id = (int) $row['product_id'];
        if ( ! self::user_can_download_product( $product_id ) ) {
            $prod = get_post( $product_id );
            $slug = $prod ? $prod->post_name : 'smeazy-pos';
            $base = class_exists( 'Smeazy_Lic_Vault' )
                ? Smeazy_Lic_Vault::get_page_url( 'downloads_page_id', '/downloads/' )
                : home_url( '/downloads/' );
            $dest = add_query_arg(
                array(
                    'product'   => $slug,
                    'dl_denied' => '1',
                ),
                $base
            );
            nocache_headers();
            wp_safe_redirect( $dest, 302 );
            exit;
        }

        $res = self::stream_file_row( $row );
        if ( is_wp_error( $res ) ) {
            wp_die(
                esc_html( $res->get_error_message() ),
                'Download Unavailable',
                array( 'response' => 404, 'back_link' => true )
            );
        }
    }

    public static function releases_base_dir() {
        $up = wp_upload_dir();
        return trailingslashit( $up['basedir'] ) . 'smeazy-releases';
    }

    public static function ensure_protected_dirs() {
        $dir = self::releases_base_dir();
        wp_mkdir_p( $dir );
        wp_mkdir_p( trailingslashit( $dir ) . '.chunks' );

        $htaccess = trailingslashit( $dir ) . '.htaccess';
        if ( ! file_exists( $htaccess ) ) {
            file_put_contents( $htaccess, "Require all denied\nOptions -Indexes\n" );
        }
        $index = trailingslashit( $dir ) . 'index.php';
        if ( ! file_exists( $index ) ) {
            file_put_contents( $index, "<?php // Silence is golden.\n" );
        }
    }

    public static function register_routes() {
        register_rest_route( self::NS, '/admin/releases', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'api_create_release' ),
            'permission_callback' => array( __CLASS__, 'require_admin' ),
        ) );
        register_rest_route( self::NS, '/admin/releases/(?P<id>\d+)', array(
            'methods'             => 'DELETE',
            'callback'            => array( __CLASS__, 'api_delete_release' ),
            'permission_callback' => array( __CLASS__, 'require_admin' ),
        ) );
        register_rest_route( self::NS, '/admin/files/(?P<id>\d+)', array(
            'methods'             => 'DELETE',
            'callback'            => array( __CLASS__, 'api_delete_file' ),
            'permission_callback' => array( __CLASS__, 'require_admin' ),
        ) );
        register_rest_route( self::NS, '/admin/files/(?P<id>\d+)/signature', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'api_update_file_signature' ),
            'permission_callback' => array( __CLASS__, 'require_admin' ),
        ) );
        register_rest_route( self::NS, '/admin/upload-chunk', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'api_upload_chunk' ),
            'permission_callback' => array( __CLASS__, 'require_admin' ),
        ) );
        register_rest_route( self::NS, '/admin/demo-upload', array(
            'methods'             => 'POST',
            'callback'            => array( __CLASS__, 'api_upload_demo' ),
            'permission_callback' => array( __CLASS__, 'require_admin' ),
        ) );
        register_rest_route( self::NS, '/admin/demo/(?P<product_id>\d+)', array(
            'methods'             => 'DELETE',
            'callback'            => array( __CLASS__, 'api_remove_demo' ),
            'permission_callback' => array( __CLASS__, 'require_admin' ),
        ) );
        register_rest_route( self::NS, '/download/(?P<file_id>\d+)', array(
            'methods'             => 'GET',
            'callback'            => array( __CLASS__, 'api_download_file' ),
            'permission_callback' => '__return_true',
        ) );
        register_rest_route( self::NS, '/products', array(
            'methods'             => 'GET',
            'callback'            => array( __CLASS__, 'api_list_products' ),
            'permission_callback' => '__return_true',
        ) );
        register_rest_route( self::NS, '/products/(?P<slug>[a-zA-Z0-9\-]+)', array(
            'methods'             => 'GET',
            'callback'            => array( __CLASS__, 'api_get_product' ),
            'permission_callback' => '__return_true',
        ) );
    }

    /**
     * Public REST catalog list: strictly excludes any product with 0 enabled licensing cycles.
     */
    public static function api_list_products() {
        $posts = get_posts( array(
            'post_type'      => 'smeazy_product',
            'post_status'    => 'publish',
            'posts_per_page' => 100,
        ) );
        $items = array();
        foreach ( $posts as $p ) {
            $summary = Smeazy_Cat_Pricing::get_public_summary( $p->ID );
            if ( empty( $summary['visible'] ) ) {
                continue;
            }
            $items[] = array(
                'id'           => (int) $p->ID,
                'slug'         => $p->post_name,
                'title'        => $p->post_title,
                'tagline'      => (string) get_post_meta( $p->ID, '_smeazy_tagline', true ),
                'scope_label'  => (string) get_post_meta( $p->ID, '_smeazy_license_scope', true ) ?: '1 Company · Unlimited Devices',
                'permalink'    => get_permalink( $p->ID ),
                'demo_url'     => Smeazy_Cat_Demo_Runner::get_demo_url_for_product( $p->ID ),
                'pricing'      => $summary,
            );
        }
        return rest_ensure_response( array( 'products' => $items ) );
    }

    /**
     * Public REST single product endpoint: returns 404 if 0 licensing cycles are enabled.
     */
    public static function api_get_product( WP_REST_Request $req ) {
        $slug = sanitize_title( (string) $req['slug'] );
        $p    = get_page_by_path( $slug, OBJECT, 'smeazy_product' );
        if ( ! $p || 'publish' !== $p->post_status ) {
            return new WP_Error( 'not_found', 'Product not found.', array( 'status' => 404 ) );
        }
        $summary = Smeazy_Cat_Pricing::get_public_summary( $p->ID );
        if ( empty( $summary['visible'] ) ) {
            return new WP_Error( 'product_unavailable', 'This product currently has no active licensing cycles available.', array( 'status' => 404 ) );
        }
        return rest_ensure_response( array(
            'id'          => (int) $p->ID,
            'slug'        => $p->post_name,
            'title'       => $p->post_title,
            'tagline'     => (string) get_post_meta( $p->ID, '_smeazy_tagline', true ),
            'scope_label' => (string) get_post_meta( $p->ID, '_smeazy_license_scope', true ) ?: '1 Company · Unlimited Devices',
            'permalink'   => get_permalink( $p->ID ),
            'demo_url'    => Smeazy_Cat_Demo_Runner::get_demo_url_for_product( $p->ID ),
            'pricing'     => $summary,
        ) );
    }

    public static function require_admin() {
        return current_user_can( 'manage_options' )
            ? true
            : new WP_Error( 'forbidden', 'Administrator capability required.', array( 'status' => 403 ) );
    }

    public static function api_create_release( WP_REST_Request $req ) {
        $b          = $req->get_json_params();
        $product_id = (int) ( $b['product_id'] ?? 0 );
        $version    = sanitize_text_field( (string) ( $b['version'] ?? '' ) );
        $channel    = 'beta' === ( $b['channel'] ?? '' ) ? 'beta' : 'stable';
        $date       = sanitize_text_field( (string) ( $b['release_date'] ?? gmdate( 'Y-m-d' ) ) );
        $changelog  = sanitize_textarea_field( (string) ( $b['changelog'] ?? '' ) );
        $is_latest  = ! empty( $b['is_latest'] ) ? 1 : 0;

        if ( $product_id <= 0 || '' === $version ) {
            return new WP_Error( 'invalid_release', 'product_id and version are required.', array( 'status' => 422 ) );
        }

        global $wpdb;
        $t_rel = Smeazy_Cat_DB::table( 'releases' );
        if ( 1 === $is_latest ) {
            $wpdb->update( $t_rel, array( 'is_latest' => 0 ), array( 'product_id' => $product_id ) );
        }
        $wpdb->insert( $t_rel, array(
            'product_id'   => $product_id,
            'version'      => $version,
            'channel'      => $channel,
            'release_date' => $date,
            'changelog'    => $changelog,
            'is_latest'    => $is_latest,
            'created_at'   => gmdate( 'Y-m-d H:i:s' ),
        ) );

        return new WP_REST_Response( array( 'id' => (int) $wpdb->insert_id, 'version' => $version ), 201 );
    }

    public static function api_delete_release( WP_REST_Request $req ) {
        global $wpdb;
        $rid   = (int) $req['id'];
        $files = $wpdb->get_results( $wpdb->prepare( 'SELECT * FROM ' . Smeazy_Cat_DB::table( 'release_files' ) . ' WHERE release_id = %d', $rid ), ARRAY_A );
        foreach ( (array) $files as $f ) {
            if ( ! empty( $f['stored_path'] ) && file_exists( $f['stored_path'] ) ) {
                @unlink( $f['stored_path'] ); // phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged
            }
        }
        $wpdb->delete( Smeazy_Cat_DB::table( 'release_files' ), array( 'release_id' => $rid ) );
        $wpdb->delete( Smeazy_Cat_DB::table( 'releases' ), array( 'id' => $rid ) );
        return rest_ensure_response( array( 'deleted' => true ) );
    }

    public static function api_delete_file( WP_REST_Request $req ) {
        global $wpdb;
        $fid = (int) $req['id'];
        $row = $wpdb->get_row( $wpdb->prepare( 'SELECT * FROM ' . Smeazy_Cat_DB::table( 'release_files' ) . ' WHERE id = %d', $fid ), ARRAY_A );
        if ( $row && ! empty( $row['stored_path'] ) && file_exists( $row['stored_path'] ) ) {
            @unlink( $row['stored_path'] ); // phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged
        }
        $wpdb->delete( Smeazy_Cat_DB::table( 'release_files' ), array( 'id' => $fid ) );
        return rest_ensure_response( array( 'deleted' => true ) );
    }

    public static function api_update_file_signature( WP_REST_Request $req ) {
        global $wpdb;
        $fid  = (int) $req['id'];
        $body = $req->get_json_params();
        $sig  = is_array( $body ) && isset( $body['updater_sig'] ) ? trim( (string) $body['updater_sig'] ) : '';
        $tgt  = is_array( $body ) && isset( $body['target'] ) ? sanitize_text_field( (string) $body['target'] ) : '';

        $data = array( 'updater_sig' => '' !== $sig ? $sig : null );
        if ( '' !== $tgt ) {
            $data['target'] = $tgt;
        }
        $wpdb->update( Smeazy_Cat_DB::table( 'release_files' ), $data, array( 'id' => $fid ) );
        return rest_ensure_response( array(
            'updated'    => true,
            'file_id'    => $fid,
            'has_sig'    => '' !== $sig,
        ) );
    }

    public static function default_target_for_platform( $platform ) {
        switch ( strtolower( (string) $platform ) ) {
            case 'windows':   return 'windows-x86_64';
            case 'android':   return 'android-aarch64';
            case 'macos':     return 'macos-aarch64';
            case 'linux':     return 'linux-x86_64';
            case 'wordpress': return 'wordpress';
            default:          return 'other';
        }
    }

    /**
     * 2 MB Chunked Resumable Installer Uploader (HostAfrica shared-hosting friendly).
     */
    public static function api_upload_chunk( WP_REST_Request $req ) {
        self::ensure_protected_dirs();

        $upload_id    = preg_replace( '/[^a-zA-Z0-9_\-]/', '', (string) $req->get_param( 'upload_id' ) );
        $chunk_index  = (int) $req->get_param( 'chunk_index' );
        $total_chunks = max( 1, (int) $req->get_param( 'total_chunks' ) );
        $file_name    = sanitize_file_name( (string) $req->get_param( 'file_name' ) );
        $release_id   = (int) $req->get_param( 'release_id' );
        $product_id   = (int) $req->get_param( 'product_id' );
        $platform     = sanitize_key( (string) $req->get_param( 'platform' ) );
        $target       = sanitize_text_field( (string) $req->get_param( 'target' ) );
        $updater_sig  = trim( (string) $req->get_param( 'updater_sig' ) );
        $label        = sanitize_text_field( (string) $req->get_param( 'label' ) );

        if ( '' === $upload_id || '' === $file_name || $release_id <= 0 || $product_id <= 0 ) {
            return new WP_Error( 'bad_chunk_params', 'Missing required chunk upload metadata.', array( 'status' => 422 ) );
        }

        // Extension allowlist validation (blocks web scripts)
        $ext = strtolower( (string) pathinfo( $file_name, PATHINFO_EXTENSION ) );
        if ( ! in_array( $ext, self::ALLOWED_INSTALLER_EXTENSIONS, true ) ) {
            return new WP_Error( 'disallowed_installer_ext', 'File extension .' . $ext . ' is not allowed for release installers.', array( 'status' => 422 ) );
        }
        if ( empty( $_FILES['chunk']['tmp_name'] ) ) {
            return new WP_Error( 'missing_chunk_file', 'Chunk binary payload missing.', array( 'status' => 400 ) );
        }

        $chunks_dir = trailingslashit( self::releases_base_dir() ) . '.chunks/' . $upload_id;
        wp_mkdir_p( $chunks_dir );
        $part_path = trailingslashit( $chunks_dir ) . sprintf( 'part_%06d', $chunk_index );
        if ( ! move_uploaded_file( $_FILES['chunk']['tmp_name'], $part_path ) ) { // phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized
            return new WP_Error( 'chunk_save_failed', 'Could not store uploaded file chunk.', array( 'status' => 500 ) );
        }

        if ( $chunk_index < $total_chunks - 1 ) {
            return rest_ensure_response( array(
                'complete'    => false,
                'chunk_index' => $chunk_index,
            ) );
        }

        // Assemble final file with random prefix inside protected directory
        $safe_final_name = bin2hex( random_bytes( 8 ) ) . '_' . $file_name;
        $final_path      = trailingslashit( self::releases_base_dir() ) . $safe_final_name;
        $out             = fopen( $final_path, 'wb' );
        if ( false === $out ) {
            return new WP_Error( 'assemble_failed', 'Unable to open destination file.', array( 'status' => 500 ) );
        }

        for ( $i = 0; $i < $total_chunks; $i++ ) {
            $p = trailingslashit( $chunks_dir ) . sprintf( 'part_%06d', $i );
            if ( ! file_exists( $p ) ) {
                fclose( $out );
                @unlink( $final_path ); // phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged
                return new WP_Error( 'missing_part', 'Missing chunk #' . $i . ' during assembly.', array( 'status' => 422 ) );
            }
            $in = fopen( $p, 'rb' );
            stream_copy_to_stream( $in, $out );
            fclose( $in );
        }
        fclose( $out );
        Smeazy_Cat_Demo_Runner::rrmdir( $chunks_dir );

        $size   = (int) filesize( $final_path );
        $sha256 = hash_file( 'sha256', $final_path );

        $clean_platform = '' !== $platform ? $platform : 'other';
        $clean_target   = '' !== $target ? $target : self::default_target_for_platform( $clean_platform );

        global $wpdb;
        $wpdb->insert( Smeazy_Cat_DB::table( 'release_files' ), array(
            'release_id'     => $release_id,
            'product_id'     => $product_id,
            'platform'       => $clean_platform,
            'target'         => $clean_target,
            'label'          => '' !== $label ? $label : $file_name,
            'file_name'      => $file_name,
            'stored_path'    => $final_path,
            'file_size'      => $size,
            'sha256'         => $sha256,
            'updater_sig'    => '' !== $updater_sig ? $updater_sig : null,
            'download_count' => 0,
            'created_at'     => gmdate( 'Y-m-d H:i:s' ),
        ) );

        return new WP_REST_Response( array(
            'complete'  => true,
            'file_id'   => (int) $wpdb->insert_id,
            'file_size' => $size,
            'sha256'    => $sha256,
        ), 201 );
    }

    public static function api_upload_demo( WP_REST_Request $req ) {
        $product_id = (int) $req->get_param( 'product_id' );
        if ( empty( $_FILES['demo_zip']['tmp_name'] ) ) {
            return new WP_Error( 'missing_zip', 'Select a .zip demo bundle first.', array( 'status' => 400 ) );
        }
        $res = Smeazy_Cat_Demo_Runner::install_demo_zip( $product_id, (string) $_FILES['demo_zip']['tmp_name'] ); // phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized
        if ( is_wp_error( $res ) ) {
            return $res;
        }
        $res['demo_url'] = Smeazy_Cat_Demo_Runner::get_demo_url_for_product( $product_id );
        return new WP_REST_Response( $res, 201 );
    }

    public static function api_remove_demo( WP_REST_Request $req ) {
        Smeazy_Cat_Demo_Runner::remove_demo( (int) $req['product_id'] );
        return rest_ensure_response( array( 'removed' => true ) );
    }

    public static function user_can_download_product( $product_id ) {
        if ( current_user_can( 'manage_options' ) ) {
            return true;
        }
        if ( '1' === (string) get_post_meta( (int) $product_id, '_smeazy_public_downloads', true ) ) {
            return true;
        }
        if ( ! is_user_logged_in() ) {
            return false;
        }
        if ( function_exists( 'smeazy_user_owns_product_license' ) ) {
            return smeazy_user_owns_product_license( get_current_user_id(), (int) $product_id );
        }
        return false;
    }

    /**
     * Protected binary streaming endpoint (`/wp-json/smeazy-catalog/v1/download/{file_id}`).
     */
    public static function api_download_file( WP_REST_Request $req ) {
        global $wpdb;
        $fid = (int) $req['file_id'];
        $row = $wpdb->get_row(
            $wpdb->prepare( 'SELECT * FROM ' . Smeazy_Cat_DB::table( 'release_files' ) . ' WHERE id = %d LIMIT 1', $fid ),
            ARRAY_A
        );
        if ( ! $row ) {
            return new WP_Error( 'not_found', 'Installer file not found.', array( 'status' => 404 ) );
        }
        if ( ! self::user_can_download_product( (int) $row['product_id'] ) ) {
            $accept = strtolower( (string) ( $_SERVER['HTTP_ACCEPT'] ?? '' ) );
            if ( false !== strpos( $accept, 'text/html' ) && false === strpos( $accept, 'application/json' ) ) {
                $prod = get_post( (int) $row['product_id'] );
                $slug = $prod ? $prod->post_name : 'smeazy-pos';
                $base = class_exists( 'Smeazy_Lic_Vault' )
                    ? Smeazy_Lic_Vault::get_page_url( 'downloads_page_id', '/downloads/' )
                    : home_url( '/downloads/' );
                nocache_headers();
                wp_safe_redirect(
                    add_query_arg(
                        array(
                            'product'   => $slug,
                            'dl_denied' => '1',
                        ),
                        $base
                    ),
                    302
                );
                exit;
            }
            return new WP_Error( 'download_forbidden', 'A verified purchase or provisioned license for this product is required to download installers.', array( 'status' => 403 ) );
        }
        return self::stream_file_row( $row );
    }

    /**
     * Fetch a release_files row joined with its parent release metadata.
     *
     * @param int $file_id
     * @return array<string, mixed>|null
     */
    public static function get_file_with_release( $file_id ) {
        global $wpdb;
        $t_files = Smeazy_Cat_DB::table( 'release_files' );
        $t_rel   = Smeazy_Cat_DB::table( 'releases' );
        return $wpdb->get_row(
            $wpdb->prepare(
                "SELECT f.*, r.version AS release_version, r.changelog AS release_notes, r.release_date, r.channel
                 FROM {$t_files} f
                 INNER JOIN {$t_rel} r ON r.id = f.release_id
                 WHERE f.id = %d
                 LIMIT 1",
                (int) $file_id
            ),
            ARRAY_A
        );
    }

    /**
     * Stream a release file in 1 MB chunks and increment download counter.
     *
     * @param array<string, mixed> $row
     * @return WP_Error|void
     */
    public static function stream_file_row( array $row ) {
        global $wpdb;
        $path = (string) ( $row['stored_path'] ?? '' );
        if ( '' === $path || ! file_exists( $path ) || ! is_readable( $path ) ) {
            return new WP_Error( 'file_missing', 'Installer binary is missing on disk.', array( 'status' => 404 ) );
        }

        $wpdb->query(
            $wpdb->prepare( 'UPDATE ' . Smeazy_Cat_DB::table( 'release_files' ) . ' SET download_count = download_count + 1 WHERE id = %d', (int) $row['id'] )
        );

        while ( ob_get_level() > 0 ) {
            ob_end_clean();
        }
        nocache_headers();
        header( 'Content-Description: File Transfer' );
        header( 'Content-Type: application/octet-stream' );
        header( 'Content-Disposition: attachment; filename="' . basename( (string) $row['file_name'] ) . '"' );
        header( 'X-Content-Type-Options: nosniff' );
        header( 'Content-Length: ' . (string) filesize( $path ) );

        $fh = fopen( $path, 'rb' );
        if ( $fh ) {
            while ( ! feof( $fh ) ) {
                echo fread( $fh, 1048576 ); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped
                flush();
            }
            fclose( $fh );
        }
        exit;
    }

    /**
     * Find the latest release & matching platform/target installer for the desktop/mobile updater API.
     *
     * @param string $product_slug
     * @param string $target_arch e.g. 'windows-x86_64', 'android-aarch64'
     * @param string $channel     'stable' or 'beta'
     * @return array<string, mixed>|null
     */
    public static function find_latest_update_for_target( $product_slug, $target_arch, $channel = 'stable' ) {
        $post = get_page_by_path( sanitize_title( (string) $product_slug ), OBJECT, 'smeazy_product' );
        if ( ! $post ) {
            return null;
        }
        $releases = self::get_sorted_releases_for_product( (int) $post->ID );
        $want_tgt = strtolower( trim( (string) $target_arch ) );
        $want_os  = strtolower( explode( '-', $want_tgt )[0] );

        foreach ( $releases as $rel ) {
            if ( 'beta' !== $channel && 'stable' !== strtolower( (string) $rel['channel'] ) ) {
                continue;
            }
            $files = isset( $rel['files'] ) && is_array( $rel['files'] ) ? $rel['files'] : array();
            // 1. Exact target match (e.g. windows-x86_64)
            foreach ( $files as $f ) {
                $ftgt = strtolower( trim( (string) ( $f['target'] ?? '' ) ) );
                if ( '' !== $ftgt && $ftgt === $want_tgt ) {
                    return array( 'release' => $rel, 'file' => $f, 'product_id' => (int) $post->ID );
                }
            }
            // 2. Platform prefix fallback (e.g. windows)
            foreach ( $files as $f ) {
                if ( strtolower( (string) $f['platform'] ) === $want_os ) {
                    return array( 'release' => $rel, 'file' => $f, 'product_id' => (int) $post->ID );
                }
            }
        }
        return null;
    }

    /**
     * Fetch product releases with files sorted strictly LATEST -> OLDEST (semantic version + release date desc).
     *
     * @param int $product_id
     * @return array<int, array<string, mixed>>
     */
    public static function get_sorted_releases_for_product( $product_id ) {
        global $wpdb;
        $t_rel   = Smeazy_Cat_DB::table( 'releases' );
        $t_files = Smeazy_Cat_DB::table( 'release_files' );

        $rels = $wpdb->get_results(
            $wpdb->prepare( "SELECT * FROM {$t_rel} WHERE product_id = %d", (int) $product_id ),
            ARRAY_A
        );
        if ( empty( $rels ) ) {
            return array();
        }

        $files = $wpdb->get_results(
            $wpdb->prepare( "SELECT * FROM {$t_files} WHERE product_id = %d ORDER BY platform ASC, id ASC", (int) $product_id ),
            ARRAY_A
        );
        $by_rel = array();
        foreach ( (array) $files as $f ) {
            $by_rel[ (int) $f['release_id'] ][] = $f;
        }
        foreach ( $rels as &$r ) {
            $r['files'] = isset( $by_rel[ (int) $r['id'] ] ) ? $by_rel[ (int) $r['id'] ] : array();
        }
        unset( $r );

        usort( $rels, function ( $a, $b ) {
            // Pin explicitly marked latest stable release first
            $a_top = ( 1 === (int) $a['is_latest'] && 'stable' === $a['channel'] ) ? 1 : 0;
            $b_top = ( 1 === (int) $b['is_latest'] && 'stable' === $b['channel'] ) ? 1 : 0;
            if ( $a_top !== $b_top ) {
                return $b_top <=> $a_top;
            }
            // Semantic version descending
            $va  = ltrim( (string) $a['version'], 'vV' );
            $vb  = ltrim( (string) $b['version'], 'vV' );
            $cmp = version_compare( $vb, $va );
            if ( 0 !== $cmp ) {
                return $cmp;
            }
            // Release date descending
            return strcmp( (string) $b['release_date'], (string) $a['release_date'] );
        } );

        return $rels;
    }
}
