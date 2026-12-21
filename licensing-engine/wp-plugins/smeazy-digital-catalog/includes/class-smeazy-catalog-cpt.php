<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Custom Post Type (`smeazy_product`), Industry Taxonomy (`smeazy_industry`),
 * Commercial Terms meta box, Shortcodes box, Live Interactive Demo ZIP uploader box,
 * and Multi-Platform Version Release Manager meta box.
 */
class Smeazy_Cat_CPT {
    public static function init() {
        add_action( 'init', array( __CLASS__, 'register_types' ) );
        add_action( 'add_meta_boxes', array( __CLASS__, 'register_meta_boxes' ) );
        add_action( 'save_post_smeazy_product', array( __CLASS__, 'save_product_meta' ), 10, 2 );
        add_action( 'admin_enqueue_scripts', array( __CLASS__, 'enqueue_admin_assets' ) );
    }

    public static function register_types() {
        register_taxonomy( 'smeazy_industry', array( 'smeazy_product' ), array(
            'labels'       => array(
                'name'          => 'Industries',
                'singular_name' => 'Industry',
            ),
            'hierarchical' => true,
            'show_in_rest' => true,
            'rewrite'      => array( 'slug' => 'industry' ),
        ) );

        register_post_type( 'smeazy_product', array(
            'labels'       => array(
                'name'          => 'SMEazy Products',
                'singular_name' => 'Digital Product',
                'add_new_item'  => 'Add Digital Product',
                'edit_item'     => 'Edit Digital Product',
            ),
            'public'       => true,
            'has_archive'  => true,
            'show_in_rest' => true,
            'menu_icon'    => 'dashicons-products',
            'menu_position'=> 55,
            'supports'     => array( 'title', 'editor', 'thumbnail', 'excerpt' ),
            'rewrite'      => array( 'slug' => 'products', 'with_front' => false ),
        ) );
    }

    public static function seed_industries() {
        $defaults = array( 'Hospitality', 'Retail', 'Logistics', 'Enterprise', 'Mobile Apps' );
        foreach ( $defaults as $name ) {
            if ( ! term_exists( $name, 'smeazy_industry' ) ) {
                wp_insert_term( $name, 'smeazy_industry' );
            }
        }
    }

    public static function enqueue_admin_assets( $hook ) {
        global $post;
        if ( ! in_array( $hook, array( 'post.php', 'post-new.php' ), true ) || ! $post || 'smeazy_product' !== $post->post_type ) {
            return;
        }
        wp_enqueue_script( 'smeazy-catalog-admin', SMEAZY_CAT_URL . 'assets/catalog-admin.js', array(), SMEAZY_CAT_VERSION, true );
        wp_localize_script( 'smeazy-catalog-admin', 'SMEAZY_CAT_ADMIN', array(
            'restBase'  => esc_url_raw( rest_url( 'smeazy-catalog/v1' ) ),
            'nonce'     => wp_create_nonce( 'wp_rest' ),
            'productId' => (int) $post->ID,
            'chunkSize' => 2 * 1024 * 1024, // 2 MB chunks for HostAfrica shared hosting
        ) );
    }

    public static function register_meta_boxes() {
        add_meta_box( 'smeazy_prod_commercial', 'Commercial Terms & Product Details', array( __CLASS__, 'render_commercial_box' ), 'smeazy_product', 'normal', 'high' );
        add_meta_box( 'smeazy_prod_demo', 'Live Interactive Demo Bundle (Static ZIP)', array( __CLASS__, 'render_demo_box' ), 'smeazy_product', 'normal', 'high' );
        add_meta_box( 'smeazy_prod_releases', 'Multi-Platform Version Release Manager (2 MB Chunked Uploads)', array( __CLASS__, 'render_releases_box' ), 'smeazy_product', 'normal', 'high' );
        add_meta_box( 'smeazy_prod_shortcodes', 'Product Shortcodes', array( __CLASS__, 'render_shortcodes_box' ), 'smeazy_product', 'side', 'high' );
    }

    public static function render_shortcodes_box( WP_Post $post ) {
        $slug = $post->post_name ? $post->post_name : 'your-product-slug';
        $list = array(
            'Product Landing Page' => '[smeazy_product_page id="' . $slug . '"]',
            'Protected Downloads'  => '[smeazy_downloads product="' . $slug . '"]',
            'Buy Button'           => '[smeazy_buy_button product="' . $slug . '"]',
            'Solutions Grid'       => '[smeazy_products_grid category="" limit="6"]',
        );
        foreach ( $list as $label => $sc ) {
            echo '<p style="margin:0 0 10px;"><strong>' . esc_html( $label ) . '</strong><br>';
            echo '<input type="text" readonly class="widefat code" value="' . esc_attr( $sc ) . '" onclick="this.select();" /></p>';
        }
        echo '<p class="description">Live Demo URL: <code>' . esc_html( home_url( '/' . $slug . '/demo/' ) ) . '</code><br>Downloads URL: <code>' . esc_html( home_url( '/' . $slug . '/downloads/' ) ) . '</code></p>';
    }

    public static function render_commercial_box( WP_Post $post ) {
        wp_nonce_field( 'smeazy_prod_meta_save', 'smeazy_prod_meta_nonce' );
        $g = function ( $k, $def = '' ) use ( $post ) {
            $v = get_post_meta( $post->ID, $k, true );
            return '' !== $v ? $v : $def;
        };
        ?>
        <table class="form-table">
            <tr><th>Tagline</th><td><input name="_smeazy_tagline" type="text" class="large-text" value="<?php echo esc_attr( $g( '_smeazy_tagline' ) ); ?>" placeholder="Offline-first hospitality point-of-sale for bars, kitchens & hotels." /></td></tr>
            <tr><th>Initial Price (KES)</th><td><input name="_smeazy_price_kes" type="number" step="1" min="0" value="<?php echo esc_attr( $g( '_smeazy_price_kes', '25000' ) ); ?>" class="small-text" /> &nbsp; Optional USD display: <input name="_smeazy_price_usd" type="text" value="<?php echo esc_attr( $g( '_smeazy_price_usd' ) ); ?>" class="small-text" placeholder="195" /></td></tr>
            <tr><th>Renewal Price (KES)</th><td><input name="_smeazy_renewal_price_kes" type="number" step="1" min="0" value="<?php echo esc_attr( $g( '_smeazy_renewal_price_kes', '15000' ) ); ?>" class="small-text" /></td></tr>
            <tr>
                <th>Renewal Cycle (Months)</th>
                <td><input name="_smeazy_renewal_cycle_months" type="number" min="0" max="60" value="<?php echo esc_attr( $g( '_smeazy_renewal_cycle_months', '12' ) ); ?>" class="small-text" /> <span class="description">Use 12 for annual, 6/1 for shorter cycles, 0 for one-time free.</span></td>
            </tr>
            <tr><th>License Scope Label</th><td><input name="_smeazy_license_scope" type="text" class="regular-text" value="<?php echo esc_attr( $g( '_smeazy_license_scope', '1 Company · Unlimited Devices' ) ); ?>" /></td></tr>
            <tr><th>Key Prefix &amp; Plan Code</th><td>Prefix: <input name="_smeazy_key_prefix" type="text" value="<?php echo esc_attr( $g( '_smeazy_key_prefix', 'SMZ' ) ); ?>" class="small-text" /> &nbsp; Plan: <input name="_smeazy_plan_code" type="text" value="<?php echo esc_attr( $g( '_smeazy_plan_code', 'SMEAZY_POS_STANDARD' ) ); ?>" class="regular-text" /></td></tr>
            <tr>
                <th>Download Access Rule</th>
                <td>
                    <label><input type="checkbox" name="_smeazy_public_downloads" value="1" <?php checked( '1', $g( '_smeazy_public_downloads', '0' ) ); ?> /> Allow public downloads without a verified purchase (unchecked = <strong>Buyers / Licensed Accounts Only</strong> — recommended)</label>
                </td>
            </tr>
            <tr><th>Key Features (one per line)</th><td><textarea name="_smeazy_features" rows="5" class="large-text" placeholder="100% offline-first SQLite engine&#10;Kitchen Display &amp; thermal receipts&#10;FEFO batch inventory &amp; recipes"><?php echo esc_textarea( $g( '_smeazy_features' ) ); ?></textarea></td></tr>
            <tr><th>System Requirements</th><td><textarea name="_smeazy_requirements" rows="3" class="large-text" placeholder="Windows 10/11 (64-bit) or Android 10+. Works completely offline after initial activation."><?php echo esc_textarea( $g( '_smeazy_requirements' ) ); ?></textarea></td></tr>
            <tr><th>FAQs (<code>Question | Answer</code> per line)</th><td><textarea name="_smeazy_faqs" rows="4" class="large-text" placeholder="Does it work offline? | Yes. Internet is only required for first company activation and annual renewal."><?php echo esc_textarea( $g( '_smeazy_faqs' ) ); ?></textarea></td></tr>
        </table>
        <?php
    }

    public static function render_demo_box( WP_Post $post ) {
        $meta      = get_post_meta( $post->ID, '_smeazy_demo_meta', true );
        $ext_url   = (string) get_post_meta( $post->ID, '_smeazy_external_demo_url', true );
        $demo_mode = (string) get_post_meta( $post->ID, '_smeazy_demo_mode', true );
        if ( '' === $demo_mode ) {
            $demo_mode = 'redirect';
        }
        $demo_url = Smeazy_Cat_Demo_Runner::get_demo_url_for_product( $post->ID );
        $active   = is_array( $meta ) && ! empty( $meta['active'] );
        ?>
        <div id="smeazy-demo-box">
            <div style="padding:14px 16px;background:#f0f7ff;border:1px solid #bfdbfe;border-radius:8px;margin-bottom:14px;">
                <h4 style="margin:0 0 6px;color:#192650;">Option 1 (Recommended): Off-Site Hosted Demo URL (Cloudflare Pages / Netlify / Vercel)</h4>
                <p class="description" style="margin-bottom:8px;">Host your React Live Demo bundle (<code>frontend/dist-demo/</code>) on free-tier <strong>Cloudflare Pages</strong> (global edge CDN, instant load, zero shared-hosting overhead). Clicking <strong>Try Live Demo</strong> redirects visitors seamlessly to your hosted demo URL.</p>
                <p style="margin:0 0 8px;">
                    <label><strong>Hosted Demo URL:</strong><br>
                        <input type="url" name="_smeazy_external_demo_url" class="large-text code" value="<?php echo esc_attr( $ext_url ); ?>" placeholder="https://smeazy-pos-demo.pages.dev/ or https://demo.smeazy.structellect.co.ke/" />
                    </label>
                </p>
                <p style="margin:0;">
                    <label style="margin-right:16px;"><input type="radio" name="_smeazy_demo_mode" value="redirect" <?php checked( 'redirect', $demo_mode ); ?> /> <strong>Direct Redirect (Fastest — Recommended)</strong> — redirects <code>/<?php echo esc_html( $post->post_name ?: 'product' ); ?>/demo/</code> straight to the hosted demo</label><br>
                    <label><input type="radio" name="_smeazy_demo_mode" value="iframe" <?php checked( 'iframe', $demo_mode ); ?> /> Embed inside WordPress iframe wrapper</label>
                </p>
            </div>

            <details <?php echo ( $active && '' === trim( $ext_url ) ) ? 'open' : ''; ?> style="padding:12px 14px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:6px;">
                <summary style="cursor:pointer;font-weight:600;">Option 2 (Fallback): On-Site Static Demo ZIP Upload</summary>
                <p class="description" style="margin-top:8px;">Used only when no Off-Site Hosted Demo URL is set above. Upload a static web build <code>.zip</code> containing <code>index.html</code> + CSS/JS assets + <code>seed-data.json</code>.</p>
                <div id="smeazy-demo-status" style="padding:10px 12px;background:#fff;border:1px solid #e2e8f0;border-radius:6px;margin:10px 0;">
                    <?php if ( $active ) : ?>
                        <strong style="color:#059669;">On-Site ZIP Uploaded</strong> &middot;
                        Uploaded: <?php echo esc_html( (string) $meta['uploaded_at'] ); ?> &middot;
                        Files: <?php echo (int) $meta['file_count']; ?> &middot;
                        Size: <?php echo esc_html( size_format( (int) $meta['total_bytes'] ) ); ?><br>
                        Demo Route: <a href="<?php echo esc_url( $demo_url ); ?>" target="_blank" rel="noopener"><code><?php echo esc_html( $demo_url ); ?></code></a>
                    <?php else : ?>
                        <strong>No on-site static demo ZIP uploaded.</strong>
                    <?php endif; ?>
                </div>
                <p style="margin:0;">
                    <input type="file" id="smeazy-demo-zip-input" accept=".zip" />
                    <button type="button" class="button button-secondary" id="smeazy-upload-demo-btn"><?php echo $active ? 'Replace Demo ZIP' : 'Upload Demo ZIP'; ?></button>
                    <?php if ( $active ) : ?>
                        <button type="button" class="button" id="smeazy-remove-demo-btn" style="color:#b91c1c;">Remove ZIP</button>
                    <?php endif; ?>
                    <span id="smeazy-demo-progress" style="margin-left:8px;"></span>
                </p>
            </details>
        </div>
        <?php
    }

    public static function render_releases_box( WP_Post $post ) {
        $releases = Smeazy_Cat_Releases::get_sorted_releases_for_product( $post->ID );
        ?>
        <div id="smeazy-releases-manager">
            <div style="padding:14px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:6px;margin-bottom:16px;">
                <h4 style="margin:0 0 10px;">Create New Release Version</h4>
                <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;">
                    <input type="text" id="smz_rel_ver" placeholder="v4.0.0" style="width:120px;" />
                    <input type="date" id="smz_rel_date" value="<?php echo esc_attr( gmdate( 'Y-m-d' ) ); ?>" />
                    <select id="smz_rel_chan">
                        <option value="stable">Stable</option>
                        <option value="beta">Beta</option>
                    </select>
                    <label><input type="checkbox" id="smz_rel_latest" checked /> Mark as Latest</label>
                    <button type="button" class="button button-primary" id="smz_create_rel_btn">Add Release</button>
                </div>
                <textarea id="smz_rel_notes" rows="2" class="large-text" style="margin-top:8px;" placeholder="Release notes / changelog highlights..."></textarea>
                <div id="smz_rel_msg" style="margin-top:6px;"></div>
            </div>

            <div id="smeazy-releases-list">
                <?php if ( empty( $releases ) ) : ?>
                    <p class="description">No releases yet. Add a version above (e.g. <code>v4.0.0</code>), then attach platform installers (.exe, .apk, .dmg, .AppImage, .zip) and optional Tauri <code>.sig</code> files using the 2 MB chunked uploader.</p>
                <?php else : ?>
                    <?php foreach ( $releases as $rel ) : ?>
                        <div class="smz-admin-rel-card" data-release-id="<?php echo (int) $rel['id']; ?>" style="border:1px solid #cbd5e1;border-radius:6px;padding:14px;margin-bottom:14px;background:#fff;">
                            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
                                <div>
                                    <strong><?php echo esc_html( $rel['version'] ); ?></strong>
                                    (<?php echo esc_html( strtoupper( $rel['channel'] ) ); ?>) &middot;
                                    <?php echo esc_html( $rel['release_date'] ); ?>
                                    <?php if ( (int) $rel['is_latest'] === 1 ) : ?><span style="background:#d1fae5;color:#065f46;padding:2px 8px;border-radius:99px;font-size:11px;font-weight:700;margin-left:6px;">LATEST</span><?php endif; ?>
                                </div>
                                <button type="button" class="button button-small smz-del-rel" data-release-id="<?php echo (int) $rel['id']; ?>" style="color:#b91c1c;">Delete Release</button>
                            </div>
                            <?php if ( ! empty( $rel['changelog'] ) ) : ?>
                                <p style="margin:6px 0;font-size:12px;color:#475569;"><?php echo esc_html( $rel['changelog'] ); ?></p>
                            <?php endif; ?>

                            <table class="widefat striped" style="margin:10px 0;">
                                <thead><tr><th>Platform / Target</th><th>Label / Filename</th><th>Size</th><th>SHA-256</th><th>Updater .sig</th><th>Downloads</th><th>Action</th></tr></thead>
                                <tbody>
                                    <?php if ( empty( $rel['files'] ) ) : ?>
                                        <tr><td colspan="7">No installer files uploaded for this release yet.</td></tr>
                                    <?php else : ?>
                                        <?php foreach ( $rel['files'] as $f ) : ?>
                                            <?php $has_sig = ! empty( $f['updater_sig'] ); ?>
                                            <tr>
                                                <td><strong><?php echo esc_html( strtoupper( $f['platform'] ) ); ?></strong><br><small><code><?php echo esc_html( ! empty( $f['target'] ) ? $f['target'] : Smeazy_Cat_Releases::default_target_for_platform( $f['platform'] ) ); ?></code></small></td>
                                                <td><?php echo esc_html( $f['label'] ); ?><br><small><code><?php echo esc_html( $f['file_name'] ); ?></code></small></td>
                                                <td><?php echo esc_html( size_format( (int) $f['file_size'] ) ); ?></td>
                                                <td><code style="font-size:11px;"><?php echo esc_html( substr( $f['sha256'], 0, 16 ) ); ?>…</code></td>
                                                <td>
                                                    <?php if ( $has_sig ) : ?>
                                                        <span style="color:#065f46;font-weight:700;">Signed</span>
                                                    <?php else : ?>
                                                        <span style="color:#b45309;">None</span>
                                                    <?php endif; ?>
                                                    <br><button type="button" class="button button-small smz-edit-sig" data-file-id="<?php echo (int) $f['id']; ?>" data-sig="<?php echo esc_attr( (string) ( $f['updater_sig'] ?? '' ) ); ?>">Edit .sig</button>
                                                </td>
                                                <td><?php echo (int) $f['download_count']; ?></td>
                                                <td><button type="button" class="button button-small smz-del-file" data-file-id="<?php echo (int) $f['id']; ?>">Remove</button></td>
                                            </tr>
                                        <?php endforeach; ?>
                                    <?php endif; ?>
                                </tbody>
                            </table>

                            <div class="smz-chunk-upload-row" style="padding-top:8px;border-top:1px dashed #e2e8f0;display:flex;flex-direction:column;gap:8px;">
                                <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
                                    <select class="smz-up-platform">
                                        <option value="windows">Windows (.exe / .msi)</option>
                                        <option value="android">Android (.apk)</option>
                                        <option value="macos">macOS (.dmg / .pkg)</option>
                                        <option value="linux">Linux (.AppImage / .deb)</option>
                                        <option value="wordpress">WordPress Plugin (.zip)</option>
                                        <option value="other">Other (.zip / .tar.gz)</option>
                                    </select>
                                    <select class="smz-up-target">
                                        <option value="windows-x86_64">windows-x86_64</option>
                                        <option value="android-aarch64">android-aarch64</option>
                                        <option value="macos-aarch64">macos-aarch64</option>
                                        <option value="macos-x86_64">macos-x86_64</option>
                                        <option value="linux-x86_64">linux-x86_64</option>
                                        <option value="wordpress">wordpress</option>
                                        <option value="other">other</option>
                                    </select>
                                    <input type="text" class="smz-up-label" placeholder="Windows 64-bit Installer" />
                                    <input type="file" class="smz-up-file" />
                                    <button type="button" class="button button-primary smz-up-btn" data-release-id="<?php echo (int) $rel['id']; ?>">Upload File (Chunked)</button>
                                    <span class="smz-up-progress" style="font-size:12px;"></span>
                                </div>
                                <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
                                    <textarea class="smz-up-sig" rows="2" style="flex:1;min-width:260px;font-family:monospace;font-size:11px;" placeholder="Optional: Paste Tauri updater .sig signature string (from *.nsis.zip.sig or *-setup.exe.sig) for automatic desktop self-updates..."></textarea>
                                    <label class="button button-small" style="cursor:pointer;">Load .sig file <input type="file" class="smz-up-sig-file" accept=".sig,.txt" style="display:none;" /></label>
                                </div>
                            </div>
                        </div>
                    <?php endforeach; ?>
                <?php endif; ?>
            </div>
        </div>
        <?php
    }

    public static function save_product_meta( $post_id, $post ) {
        if ( empty( $_POST['smeazy_prod_meta_nonce'] ) || ! wp_verify_nonce( (string) $_POST['smeazy_prod_meta_nonce'], 'smeazy_prod_meta_save' ) ) {
            return;
        }
        if ( defined( 'DOING_AUTOSAVE' ) && DOING_AUTOSAVE ) {
            return;
        }
        if ( ! current_user_can( 'edit_post', $post_id ) ) {
            return;
        }

        $text_keys = array(
            '_smeazy_tagline',
            '_smeazy_price_kes',
            '_smeazy_price_usd',
            '_smeazy_renewal_price_kes',
            '_smeazy_renewal_cycle_months',
            '_smeazy_license_scope',
            '_smeazy_key_prefix',
            '_smeazy_plan_code',
            '_smeazy_external_demo_url',
            '_smeazy_demo_mode',
        );
        foreach ( $text_keys as $k ) {
            if ( isset( $_POST[ $k ] ) ) {
                update_post_meta( $post_id, $k, sanitize_text_field( (string) wp_unslash( $_POST[ $k ] ) ) );
            }
        }
        foreach ( array( '_smeazy_features', '_smeazy_requirements', '_smeazy_faqs' ) as $tk ) {
            if ( isset( $_POST[ $tk ] ) ) {
                update_post_meta( $post_id, $tk, sanitize_textarea_field( (string) wp_unslash( $_POST[ $tk ] ) ) );
            }
        }
        update_post_meta( $post_id, '_smeazy_public_downloads', ! empty( $_POST['_smeazy_public_downloads'] ) ? '1' : '0' );
    }
}
