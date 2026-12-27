<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Hardened Static Demo ZIP Uploader, Validator, Extractor, and Clean URL Sandbox Runner.
 *
 * Security Invariants:
 * - Requires `manage_options` + valid WP nonce before processing any upload.
 * - Inspects EVERY ZIP entry before extraction: rejects Zip-Slip (`../`, absolute paths,
 *   drive letters, symlinks), enforces 100 MB max uncompressed size and 1500 max files.
 * - Strict static-asset extension allowlist; explicitly blocks `.php`, `.phtml`, `.phar`,
 *   `.htaccess`, `.env`, `.sh`, `.py`, `.exe`, `.bat`, etc.
 * - Extracts into `wp-content/uploads/smeazy-demos/{slug}/` with a hardened `.htaccess`
 *   disabling PHP execution and directory listing.
 * - Serves `/{product-slug}/demo/` and `/product/{product-slug}/demo/` inside a sandboxed iframe
 *   with a slim dismissible bar (Reset Demo Data, Back to Product, Purchase License).
 */
class Smeazy_Cat_Demo_Runner {
    const MAX_EXTRACTED_BYTES = 104857600; // 100 MB
    const MAX_FILE_COUNT      = 1500;

    /** @var array<int, string> */
    const ALLOWED_EXTENSIONS = array(
        'html', 'htm', 'css', 'js', 'mjs', 'json', 'svg',
        'png', 'jpg', 'jpeg', 'gif', 'webp',
        'woff', 'woff2', 'ttf', 'ico', 'map', 'txt',
    );

    /** @var array<int, string> */
    const BLOCKED_EXTENSIONS = array(
        'php', 'phtml', 'phar', 'pht', 'php5', 'php7', 'php8',
        'htaccess', 'htpasswd', 'env', 'sh', 'bash', 'py', 'pl', 'rb', 'cgi',
        'exe', 'bat', 'cmd', 'com', 'msi', 'dll', 'so', 'jsp', 'asp', 'aspx',
    );

    public static function init() {
        add_action( 'init', array( __CLASS__, 'add_rewrite_rules' ) );
        add_filter( 'query_vars', array( __CLASS__, 'register_query_vars' ) );
        add_action( 'template_redirect', array( __CLASS__, 'maybe_render_demo_or_downloads' ) );
    }

    public static function add_rewrite_rules() {
        add_rewrite_rule( '^product/([^/]+)/demo/?$', 'index.php?smeazy_demo_slug=$matches[1]', 'top' );
        add_rewrite_rule( '^([^/]+)/demo/?$', 'index.php?smeazy_demo_slug=$matches[1]', 'top' );
        add_rewrite_rule( '^product/([^/]+)/downloads/?$', 'index.php?smeazy_downloads_slug=$matches[1]', 'top' );
        add_rewrite_rule( '^([^/]+)/downloads/?$', 'index.php?smeazy_downloads_slug=$matches[1]', 'top' );
    }

    public static function register_query_vars( $vars ) {
        $vars[] = 'smeazy_demo_slug';
        $vars[] = 'smeazy_downloads_slug';
        return $vars;
    }

    public static function demos_base_dir() {
        $up = wp_upload_dir();
        return trailingslashit( $up['basedir'] ) . 'smeazy-demos';
    }

    public static function demos_base_url() {
        $up = wp_upload_dir();
        return trailingslashit( $up['baseurl'] ) . 'smeazy-demos';
    }

    /**
     * Validate and extract an uploaded static demo ZIP into `wp-content/uploads/smeazy-demos/{slug}/`.
     *
     * @param int    $product_id
     * @param string $tmp_zip_path
     * @return array<string, mixed>|WP_Error
     */
    public static function install_demo_zip( $product_id, $tmp_zip_path ) {
        $post = get_post( (int) $product_id );
        if ( ! $post || 'smeazy_product' !== $post->post_type ) {
            return new WP_Error( 'invalid_product', 'Invalid digital product ID.', array( 'status' => 404 ) );
        }
        if ( ! class_exists( 'ZipArchive' ) ) {
            return new WP_Error( 'no_ziparchive', 'PHP ZipArchive extension is required on the server to extract demo ZIP bundles.', array( 'status' => 500 ) );
        }

        $zip = new ZipArchive();
        if ( true !== $zip->open( $tmp_zip_path ) ) {
            return new WP_Error( 'invalid_zip', 'Could not open uploaded ZIP archive.', array( 'status' => 422 ) );
        }

        $num_files = $zip->numFiles;
        if ( $num_files <= 0 ) {
            $zip->close();
            return new WP_Error( 'empty_zip', 'The uploaded ZIP archive is empty.', array( 'status' => 422 ) );
        }
        if ( $num_files > self::MAX_FILE_COUNT ) {
            $zip->close();
            return new WP_Error( 'too_many_files', 'Demo ZIP exceeds maximum allowed file count (' . self::MAX_FILE_COUNT . ').', array( 'status' => 422 ) );
        }

        // First pass: inspect EVERY entry for Zip-Slip, symlinks, blocked/disallowed extensions, and total size
        $entries     = array();
        $total_bytes = 0;
        $top_dirs    = array();
        $has_root_index = false;

        for ( $i = 0; $i < $num_files; $i++ ) {
            $stat = $zip->statIndex( $i );
            $name = isset( $stat['name'] ) ? (string) $stat['name'] : '';

            // Skip macOS metadata clutter safely
            if ( 0 === strpos( $name, '__MACOSX/' ) || str_ends_with( $name, '/.DS_Store' ) || '.DS_Store' === $name ) {
                continue;
            }

            // Zip-Slip & path traversal checks
            if ( '' === $name || false !== strpos( $name, "\0" ) || false !== strpos( $name, '\\' )
                || 0 === strpos( $name, '/' ) || preg_match( '/^[A-Za-z]:/', $name )
                || preg_match( '#(^|/)\.\.(/|$)#', $name ) ) {
                $zip->close();
                return new WP_Error( 'zip_slip_rejected', 'Security error: ZIP contains an unsafe path (' . $name . ').', array( 'status' => 422 ) );
            }

            // Symlink detection via UNIX external attributes (0120000)
            $opsys = 0;
            $attr  = 0;
            if ( method_exists( $zip, 'getExternalAttributesIndex' ) && $zip->getExternalAttributesIndex( $i, $opsys, $attr ) ) {
                $mode = ( $attr >> 16 ) & 0170000;
                if ( 0120000 === $mode ) {
                    $zip->close();
                    return new WP_Error( 'symlink_rejected', 'Security error: symbolic links are not permitted in demo archives.', array( 'status' => 422 ) );
                }
            }

            // Directory entry
            if ( str_ends_with( $name, '/' ) ) {
                continue;
            }

            $base = basename( $name );
            if ( 0 === strpos( $base, '.' ) ) {
                $zip->close();
                return new WP_Error( 'dotfile_rejected', 'Security error: hidden/dot files are not permitted (' . $name . ').', array( 'status' => 422 ) );
            }

            // Check every dot-separated extension segment to block double-extension tricks like shell.php.txt or file.phtml
            $segments = explode( '.', strtolower( $base ) );
            if ( count( $segments ) < 2 ) {
                $zip->close();
                return new WP_Error( 'disallowed_file', 'Security error: files without a valid static extension are not allowed (' . $name . ').', array( 'status' => 422 ) );
            }
            $ext = end( $segments );
            foreach ( array_slice( $segments, 1 ) as $seg ) {
                if ( in_array( $seg, self::BLOCKED_EXTENSIONS, true ) ) {
                    $zip->close();
                    return new WP_Error( 'blocked_extension', 'Security error: executable or server script file rejected (' . $name . ').', array( 'status' => 422 ) );
                }
            }
            if ( ! in_array( $ext, self::ALLOWED_EXTENSIONS, true ) ) {
                $zip->close();
                return new WP_Error( 'disallowed_extension', 'Security error: file extension .' . $ext . ' is not in the static demo allowlist (' . $name . ').', array( 'status' => 422 ) );
            }

            $size = isset( $stat['size'] ) ? (int) $stat['size'] : 0;
            $total_bytes += $size;
            if ( $total_bytes > self::MAX_EXTRACTED_BYTES ) {
                $zip->close();
                return new WP_Error( 'demo_too_large', 'Demo archive exceeds maximum extracted size of 100 MB.', array( 'status' => 422 ) );
            }

            $parts = explode( '/', $name );
            if ( count( $parts ) > 1 ) {
                $top_dirs[ $parts[0] ] = true;
            } else {
                $top_dirs['__ROOT__'] = true;
                if ( 'index.html' === strtolower( $name ) ) {
                    $has_root_index = true;
                }
            }
            $entries[] = array( 'index' => $i, 'name' => $name, 'size' => $size );
        }

        // Detect single nested folder wrapper (e.g., `demo-bundle/index.html`) and unwrap cleanly
        $strip_prefix = '';
        if ( ! $has_root_index && 1 === count( $top_dirs ) && ! isset( $top_dirs['__ROOT__'] ) ) {
            $only_dir = array_key_first( $top_dirs );
            foreach ( $entries as $e ) {
                if ( strtolower( $e['name'] ) === strtolower( $only_dir . '/index.html' ) ) {
                    $strip_prefix = $only_dir . '/';
                    $has_root_index = true;
                    break;
                }
            }
        }

        if ( ! $has_root_index ) {
            $zip->close();
            return new WP_Error( 'missing_index_html', 'Demo ZIP must contain an index.html file at the archive root (or inside a single top-level folder).', array( 'status' => 422 ) );
        }

        $slug   = sanitize_title( $post->post_name );
        $base   = self::demos_base_dir();
        $target = trailingslashit( $base ) . $slug;
        $stage  = trailingslashit( $base ) . '.' . $slug . '_stage_' . bin2hex( random_bytes( 4 ) );

        wp_mkdir_p( $stage );

        foreach ( $entries as $e ) {
            $rel = '' !== $strip_prefix && 0 === strpos( $e['name'], $strip_prefix )
                ? substr( $e['name'], strlen( $strip_prefix ) )
                : $e['name'];
            if ( '' === $rel ) {
                continue;
            }
            $dest = trailingslashit( $stage ) . $rel;
            wp_mkdir_p( dirname( $dest ) );
            $stream = $zip->getStream( $e['name'] );
            if ( false === $stream ) {
                $zip->close();
                self::rrmdir( $stage );
                return new WP_Error( 'extract_failed', 'Failed reading entry from ZIP: ' . $rel, array( 'status' => 500 ) );
            }
            $out = fopen( $dest, 'wb' );
            if ( false === $out ) {
                fclose( $stream );
                $zip->close();
                self::rrmdir( $stage );
                return new WP_Error( 'write_failed', 'Could not write extracted demo file to uploads directory.', array( 'status' => 500 ) );
            }
            stream_copy_to_stream( $stream, $out );
            fclose( $stream );
            fclose( $out );
        }
        $zip->close();

        // Write hardened `.htaccess` preventing PHP execution & directory listing
        $htaccess = implode( "\n", array(
            'Options -Indexes',
            '<FilesMatch "\.(php|phtml|phar|pht|php[0-9]|cgi|pl|py|sh)$">',
            '    Require all denied',
            '</FilesMatch>',
            '<IfModule mod_headers.c>',
            '    Header set X-Content-Type-Options "nosniff"',
            '</IfModule>',
            '',
        ) );
        file_put_contents( trailingslashit( $stage ) . '.htaccess', $htaccess );

        // Atomic swap into live directory
        if ( is_dir( $target ) ) {
            self::rrmdir( $target );
        }
        rename( $stage, $target );

        $meta = array(
            'active'      => true,
            'uploaded_at' => gmdate( 'Y-m-d\TH:i:s\Z' ),
            'file_count'  => count( $entries ),
            'total_bytes' => $total_bytes,
            'slug'        => $slug,
        );
        update_post_meta( (int) $product_id, '_smeazy_demo_meta', $meta );

        return $meta;
    }

    public static function remove_demo( $product_id ) {
        $post = get_post( (int) $product_id );
        if ( $post ) {
            $target = trailingslashit( self::demos_base_dir() ) . sanitize_title( $post->post_name );
            if ( is_dir( $target ) ) {
                self::rrmdir( $target );
            }
        }
        delete_post_meta( (int) $product_id, '_smeazy_demo_meta' );
        return true;
    }

    public static function rrmdir( $dir ) {
        if ( ! is_dir( $dir ) ) {
            return;
        }
        $items = scandir( $dir );
        foreach ( (array) $items as $item ) {
            if ( '.' === $item || '..' === $item ) {
                continue;
            }
            $path = $dir . DIRECTORY_SEPARATOR . $item;
            if ( is_dir( $path ) && ! is_link( $path ) ) {
                self::rrmdir( $path );
            } else {
                @unlink( $path ); // phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged
            }
        }
        @rmdir( $dir ); // phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged
    }

    public static function get_demo_url_for_product( $product_id ) {
        $post = get_post( (int) $product_id );
        if ( ! $post ) {
            return '';
        }
        $meta = get_post_meta( (int) $product_id, '_smeazy_demo_meta', true );
        $ext  = trim( (string) get_post_meta( (int) $product_id, '_smeazy_external_demo_url', true ) );
        if ( ( is_array( $meta ) && ! empty( $meta['active'] ) ) || '' !== $ext ) {
            return home_url( '/' . $post->post_name . '/demo/' );
        }
        return '';
    }

    public static function maybe_render_demo_or_downloads() {
        $demo_slug = get_query_var( 'smeazy_demo_slug' );
        if ( ! empty( $demo_slug ) ) {
            $post = get_page_by_path( sanitize_title( (string) $demo_slug ), OBJECT, 'smeazy_product' );
            if ( $post && 'publish' === $post->post_status ) {
                self::render_demo_shell( $post );
                exit;
            }
        }

        $dl_slug = get_query_var( 'smeazy_downloads_slug' );
        if ( ! empty( $dl_slug ) ) {
            $post = get_page_by_path( sanitize_title( (string) $dl_slug ), OBJECT, 'smeazy_product' );
            if ( $post && 'publish' === $post->post_status ) {
                // Prefer redirecting to the real WordPress Downloads page so FSE block themes (SaasLauncher)
                // render the exact site header, navigation bar, styles, and footer cleanly.
                $dl_page_id = class_exists( 'Smeazy_Lic_Vault' ) ? (int) Smeazy_Lic_Vault::get( 'downloads_page_id', 0 ) : 0;
                if ( $dl_page_id <= 0 || 'publish' !== get_post_status( $dl_page_id ) ) {
                    $fallback_page = get_page_by_path( 'downloads' );
                    if ( $fallback_page && 'publish' === $fallback_page->post_status ) {
                        $dl_page_id = (int) $fallback_page->ID;
                    }
                }
                if ( $dl_page_id > 0 && get_permalink( $dl_page_id ) ) {
                    wp_safe_redirect( add_query_arg( 'product', $post->post_name, get_permalink( $dl_page_id ) ), 302 );
                    exit;
                }

                status_header( 200 );
                if ( function_exists( 'wp_is_block_theme' ) && wp_is_block_theme() ) {
                    $header_html  = do_blocks( '<!-- wp:template-part {"slug":"header","tagName":"header"} /-->' );
                    $content_html = do_shortcode( '[smeazy_downloads product="' . esc_attr( $post->post_name ) . '"]' );
                    $footer_html  = do_blocks( '<!-- wp:template-part {"slug":"footer","tagName":"footer"} /-->' );
                    ?><!doctype html>
<html <?php language_attributes(); ?>>
<head>
  <meta charset="<?php bloginfo( 'charset' ); ?>" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title><?php echo esc_html( $post->post_title . ' Downloads — ' . get_bloginfo( 'name' ) ); ?></title>
  <?php wp_head(); ?>
</head>
<body <?php body_class(); ?>>
<?php wp_body_open(); ?>
<div class="wp-site-blocks">
  <?php echo $header_html; // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped ?>
  <main class="wp-block-group" style="padding:32px 16px;">
    <?php echo $content_html; // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped ?>
  </main>
  <?php echo $footer_html; // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped ?>
</div>
<?php wp_footer(); ?>
</body>
</html><?php
                    exit;
                }

                get_header();
                echo '<main class="smz-page-wrap">' . do_shortcode( '[smeazy_downloads product="' . esc_attr( $post->post_name ) . '"]' ) . '</main>';
                get_footer();
                exit;
            }
        }
    }

    private static function render_demo_shell( WP_Post $post ) {
        $meta       = get_post_meta( $post->ID, '_smeazy_demo_meta', true );
        $ext_url    = trim( (string) get_post_meta( $post->ID, '_smeazy_external_demo_url', true ) );
        $demo_mode  = trim( (string) get_post_meta( $post->ID, '_smeazy_demo_mode', true ) );
        if ( '' === $demo_mode ) {
            $demo_mode = 'redirect';
        }
        $has_bundle = is_array( $meta ) && ! empty( $meta['active'] );

        if ( ! $has_bundle && '' === $ext_url ) {
            wp_safe_redirect( get_permalink( $post->ID ) );
            exit;
        }

        $checkout_base = class_exists( 'Smeazy_Lic_Vault' )
            ? Smeazy_Lic_Vault::get_page_url( 'checkout_page_id', '/checkout/' )
            : home_url( '/checkout/' );
        $buy_url     = add_query_arg( 'product', $post->post_name, $checkout_base );
        $product_url = get_permalink( $post->ID );

        // Primary mode: When an off-site hosted demo URL (e.g. Cloudflare Pages) is configured
        // and redirect mode is selected (default), redirect cleanly straight to the reliable edge host!
        if ( '' !== $ext_url && 'redirect' === $demo_mode ) {
            $target = add_query_arg(
                array(
                    'buy_url' => $buy_url,
                ),
                esc_url_raw( $ext_url )
            );
            header( 'Cache-Control: no-store, no-cache, must-revalidate' );
            wp_redirect( $target, 302 );
            exit;
        }

        // Prefer external URL if configured in iframe mode, else fall back to on-site extracted ZIP
        $iframe_src = '' !== $ext_url
            ? esc_url_raw( add_query_arg( 'buy_url', $buy_url, $ext_url ) )
            : trailingslashit( self::demos_base_url() ) . rawurlencode( $post->post_name ) . '/index.html';

        status_header( 200 );
        header( 'Content-Type: text/html; charset=UTF-8' );
        header( 'X-Content-Type-Options: nosniff' );
        ?>
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title><?php echo esc_html( $post->post_title ); ?> — Live Interactive Demo | SMEazy Digital Solutions</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; }
    .smz-demo-shell { display: flex; flex-direction: column; height: 100vh; width: 100vw; }
    .smz-demo-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 16px; background: #0f172a; border-bottom: 1px solid #1e293b; flex-shrink: 0; flex-wrap: wrap; }
    .smz-demo-bar.is-hidden { display: none; }
    .smz-demo-brand { display: flex; align-items: center; gap: 10px; font-size: 13px; }
    .smz-demo-pill { background: #1e293b; color: #34d399; border: 1px solid #334155; padding: 3px 9px; border-radius: 999px; font-size: 11px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; }
    .smz-demo-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .smz-dbtn { display: inline-flex; align-items: center; padding: 6px 12px; border-radius: 7px; font-size: 12px; font-weight: 600; text-decoration: none; cursor: pointer; border: 1px solid #334155; background: #1e293b; color: #e2e8f0; }
    .smz-dbtn:hover { background: #334155; color: #ffffff; }
    .smz-dbtn-buy { background: #10b981; border-color: #10b981; color: #ffffff; }
    .smz-dbtn-buy:hover { background: #059669; }
    .smz-demo-frame { flex: 1; width: 100%; border: none; background: #ffffff; }
  </style>
</head>
<body>
  <div class="smz-demo-shell">
    <header class="smz-demo-bar" id="smzDemoBar">
      <div class="smz-demo-brand">
        <strong><?php echo esc_html( $post->post_title ); ?></strong>
        <span class="smz-demo-pill">Interactive Demo &middot; Sample Data</span>
      </div>
      <div class="smz-demo-actions">
        <button type="button" class="smz-dbtn" id="smzResetDemo">Reset Demo Data</button>
        <a class="smz-dbtn" href="<?php echo esc_url( $product_url ); ?>">Back to Product</a>
        <a class="smz-dbtn smz-dbtn-buy" href="<?php echo esc_url( $buy_url ); ?>">Purchase License</a>
        <button type="button" class="smz-dbtn" id="smzDismissBar" title="Hide demo bar">&times;</button>
      </div>
    </header>
    <iframe
      id="smzDemoFrame"
      class="smz-demo-frame"
      src="<?php echo esc_url( $iframe_src ); ?>"
      sandbox="allow-scripts allow-same-origin allow-forms allow-downloads"
      title="<?php echo esc_attr( $post->post_title . ' Live Demo' ); ?>"
    ></iframe>
  </div>
  <script>
    (function(){
      var frame = document.getElementById('smzDemoFrame');
      var resetBtn = document.getElementById('smzResetDemo');
      var hideBtn = document.getElementById('smzDismissBar');
      var bar = document.getElementById('smzDemoBar');
      if (resetBtn) {
        resetBtn.addEventListener('click', function(){
          try {
            if (frame && frame.contentWindow) {
              frame.contentWindow.postMessage({ type: 'SMEAZY_DEMO_RESET' }, '*');
            }
          } catch (e) {}
          try {
            Object.keys(window.sessionStorage).forEach(function(k){ if (k.indexOf('smeazy_demo_') === 0) window.sessionStorage.removeItem(k); });
            Object.keys(window.localStorage).forEach(function(k){ if (k.indexOf('smeazy_demo_') === 0) window.localStorage.removeItem(k); });
          } catch (e) {}
          if (frame) {
            var base = frame.src.split('?')[0];
            frame.src = base + '?reset=' + Date.now();
          }
        });
      }
      if (hideBtn && bar) {
        hideBtn.addEventListener('click', function(){ bar.classList.add('is-hidden'); });
      }
    })();
  </script>
</body>
</html>
        <?php
    }
}
