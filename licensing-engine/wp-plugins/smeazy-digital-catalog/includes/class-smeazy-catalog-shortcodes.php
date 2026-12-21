<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Frontend shortcodes for SMEazy Digital Catalog:
 * - `[smeazy_product_page id="<slug>"]` — Product Landing Page with Try Live Demo + Purchase License & Download CTAs
 * - `[smeazy_downloads product="<slug>"]` — License-gated multi-platform download portal (Latest pinned + Previous Releases accordion)
 * - `[smeazy_buy_button product="<slug>"]`
 * - `[smeazy_products_grid category="" limit="6"]`
 */
class Smeazy_Cat_Shortcodes {
    public static function init() {
        add_action( 'wp_enqueue_scripts', array( __CLASS__, 'register_assets' ) );
        add_shortcode( 'smeazy_product_page', array( __CLASS__, 'render_product_page' ) );
        add_shortcode( 'smeazy_downloads', array( __CLASS__, 'render_downloads' ) );
        add_shortcode( 'smeazy_buy_button', array( __CLASS__, 'render_buy_button' ) );
        add_shortcode( 'smeazy_products_grid', array( __CLASS__, 'render_products_grid' ) );
    }

    public static function register_assets() {
        wp_register_style( 'smeazy-catalog', SMEAZY_CAT_URL . 'assets/catalog.css', array(), SMEAZY_CAT_VERSION );
        wp_register_script( 'smeazy-catalog-front', SMEAZY_CAT_URL . 'assets/catalog-front.js', array(), SMEAZY_CAT_VERSION, true );
    }

    private static function enqueue() {
        wp_enqueue_style( 'smeazy-catalog' );
        wp_enqueue_script( 'smeazy-catalog-front' );
    }

    private static function resolve_product( $slug_or_id ) {
        if ( is_numeric( $slug_or_id ) && (int) $slug_or_id > 0 ) {
            $p = get_post( (int) $slug_or_id );
            if ( $p && 'smeazy_product' === $p->post_type ) {
                return $p;
            }
        }
        $slug = sanitize_title( (string) $slug_or_id );
        if ( '' !== $slug ) {
            $p = get_page_by_path( $slug, OBJECT, 'smeazy_product' );
            if ( $p ) {
                return $p;
            }
        }
        global $post;
        if ( $post && 'smeazy_product' === $post->post_type ) {
            return $post;
        }
        $first = get_posts( array( 'post_type' => 'smeazy_product', 'post_status' => 'publish', 'numberposts' => 1 ) );
        return ! empty( $first ) ? $first[0] : null;
    }

    public static function checkout_url_for( $slug ) {
        $base = class_exists( 'Smeazy_Lic_Vault' )
            ? Smeazy_Lic_Vault::get_page_url( 'checkout_page_id', '/checkout/' )
            : home_url( '/checkout/' );
        return add_query_arg( 'product', $slug, $base );
    }

    public static function render_buy_button( $atts = array() ) {
        self::enqueue();
        $atts = shortcode_atts( array( 'product' => 'smeazy-pos', 'label' => 'Purchase License & Download' ), $atts );
        $url  = self::checkout_url_for( sanitize_title( (string) $atts['product'] ) );
        return '<a class="smz-cat-btn smz-cat-btn-primary" href="' . esc_url( $url ) . '">' . esc_html( $atts['label'] ) . '</a>';
    }

    public static function render_product_page( $atts = array() ) {
        self::enqueue();
        $atts = shortcode_atts( array( 'id' => '' ), $atts );
        $prod = self::resolve_product( $atts['id'] );
        if ( ! $prod ) {
            return '<div class="smz-cat-wrap"><p>Product not found.</p></div>';
        }

        $pid      = $prod->ID;
        $slug     = $prod->post_name;
        $tagline  = (string) get_post_meta( $pid, '_smeazy_tagline', true );
        $price    = (float) get_post_meta( $pid, '_smeazy_price_kes', true );
        $renewal  = (float) get_post_meta( $pid, '_smeazy_renewal_price_kes', true );
        $cycle    = (int) get_post_meta( $pid, '_smeazy_renewal_cycle_months', true );
        $scope    = (string) get_post_meta( $pid, '_smeazy_license_scope', true ) ?: '1 Company · Unlimited Devices';
        $reqs     = (string) get_post_meta( $pid, '_smeazy_requirements', true );
        $features = array_filter( array_map( 'trim', explode( "\n", (string) get_post_meta( $pid, '_smeazy_features', true ) ) ) );
        $faq_raw  = array_filter( array_map( 'trim', explode( "\n", (string) get_post_meta( $pid, '_smeazy_faqs', true ) ) ) );
        $demo_url = Smeazy_Cat_Demo_Runner::get_demo_url_for_product( $pid );
        $buy_url  = self::checkout_url_for( $slug );

        ob_start();
        ?>
        <section class="smz-cat-wrap">
            <div class="smz-cat-hero">
                <span class="smz-cat-kicker">SMEazy Digital Solutions &middot; <?php echo esc_html( $scope ); ?></span>
                <h1 class="smz-cat-h1"><?php echo esc_html( $prod->post_title ); ?></h1>
                <?php if ( '' !== $tagline ) : ?>
                    <p class="smz-cat-lead"><?php echo esc_html( $tagline ); ?></p>
                <?php endif; ?>

                <div class="smz-cat-price-row">
                    <div>
                        <span class="smz-cat-meta-lbl">License Fee</span>
                        <strong class="smz-cat-price">KES <?php echo esc_html( number_format( $price > 0 ? $price : 25000, 0 ) ); ?></strong>
                    </div>
                    <div>
                        <span class="smz-cat-meta-lbl">Renewal Term</span>
                        <strong><?php echo $cycle > 0 ? esc_html( $cycle . ' Months (KES ' . number_format( $renewal > 0 ? $renewal : 15000, 0 ) . ')' ) : 'One-time'; ?></strong>
                    </div>
                    <div>
                        <span class="smz-cat-meta-lbl">Offline Ready</span>
                        <strong>100% Local Operation</strong>
                    </div>
                </div>

                <div class="smz-cat-cta-row">
                    <?php if ( '' !== $demo_url ) : ?>
                        <a class="smz-cat-btn smz-cat-btn-outline" href="<?php echo esc_url( $demo_url ); ?>">Try Live Demo</a>
                    <?php endif; ?>
                    <a class="smz-cat-btn smz-cat-btn-primary" href="<?php echo esc_url( $buy_url ); ?>">Purchase License &amp; Download</a>
                </div>
            </div>

            <?php if ( ! empty( $features ) ) : ?>
                <div class="smz-cat-section">
                    <h2>Core Capabilities</h2>
                    <ul class="smz-cat-feature-grid">
                        <?php foreach ( $features as $feat ) : ?>
                            <li><?php echo esc_html( $feat ); ?></li>
                        <?php endforeach; ?>
                    </ul>
                </div>
            <?php endif; ?>

            <?php if ( '' !== trim( $prod->post_content ) ) : ?>
                <div class="smz-cat-section smz-cat-prose">
                    <?php echo wp_kses_post( wpautop( $prod->post_content ) ); ?>
                </div>
            <?php endif; ?>

            <?php if ( '' !== $reqs ) : ?>
                <div class="smz-cat-section smz-cat-box">
                    <h3>System Requirements &amp; Licensing</h3>
                    <p><?php echo nl2br( esc_html( $reqs ) ); ?></p>
                </div>
            <?php endif; ?>

            <?php if ( ! empty( $faq_raw ) ) : ?>
                <div class="smz-cat-section">
                    <h2>Frequently Asked Questions</h2>
                    <div class="smz-cat-faqs">
                        <?php foreach ( $faq_raw as $line ) :
                            $parts = explode( '|', $line, 2 );
                            $q     = trim( $parts[0] );
                            $a     = isset( $parts[1] ) ? trim( $parts[1] ) : '';
                            if ( '' === $q ) { continue; }
                            ?>
                            <details class="smz-cat-faq">
                                <summary><?php echo esc_html( $q ); ?></summary>
                                <p><?php echo esc_html( $a ); ?></p>
                            </details>
                        <?php endforeach; ?>
                    </div>
                </div>
            <?php endif; ?>
        </section>
        <?php
        return ob_get_clean();
    }

    public static function render_downloads( $atts = array() ) {
        self::enqueue();
        $atts = shortcode_atts( array( 'product' => '' ), $atts );
        $slug = sanitize_title( (string) ( $_GET['product'] ?? $atts['product'] ?? 'smeazy-pos' ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $prod = self::resolve_product( $slug );
        if ( ! $prod ) {
            return '<div class="smz-cat-wrap"><div class="smz-cat-box"><h2>Product Not Found</h2><p>Select a product from My Purchases to access its installers.</p></div></div>';
        }

        $pid        = $prod->ID;
        $authorized = Smeazy_Cat_Releases::user_can_download_product( $pid );
        $buy_url    = self::checkout_url_for( $prod->post_name );
        $auth_url   = class_exists( 'Smeazy_Lic_Vault' )
            ? add_query_arg( 'redirect_to', rawurlencode( home_url( '/' . $prod->post_name . '/downloads/' ) ), Smeazy_Lic_Vault::get_page_url( 'auth_page_id', '/account/' ) )
            : wp_login_url();

        ob_start();
        ?>
        <section class="smz-cat-wrap" data-smz-downloads>
            <div class="smz-cat-dl-header">
                <div>
                    <span class="smz-cat-kicker">Verified Software Downloads</span>
                    <h1><?php echo esc_html( $prod->post_title ); ?> Installers</h1>
                </div>
                <a class="smz-cat-btn smz-cat-btn-outline" href="<?php echo esc_url( class_exists( 'Smeazy_Lic_Vault' ) ? Smeazy_Lic_Vault::get_page_url( 'my_purchases_page_id', '/my-purchases/' ) : home_url( '/my-purchases/' ) ); ?>">Back to My Purchases</a>
            </div>

            <?php if ( ! $authorized ) : ?>
                <div class="smz-cat-gate-card">
                    <h2>Purchase or Sign In to Unlock Downloads</h2>
                    <p>Official installers for <strong><?php echo esc_html( $prod->post_title ); ?></strong> are available to accounts with a verified purchase or admin-provisioned license.</p>
                    <div class="smz-cat-cta-row">
                        <a class="smz-cat-btn smz-cat-btn-primary" href="<?php echo esc_url( $buy_url ); ?>">Purchase License &amp; Unlock Downloads</a>
                        <?php if ( ! is_user_logged_in() ) : ?>
                            <a class="smz-cat-btn smz-cat-btn-outline" href="<?php echo esc_url( $auth_url ); ?>">Sign In to Existing Account</a>
                        <?php endif; ?>
                    </div>
                </div>
            <?php else :
                $releases = Smeazy_Cat_Releases::get_sorted_releases_for_product( $pid );
                if ( empty( $releases ) ) :
                    ?>
                    <div class="smz-cat-box"><p>No installers have been published for this product yet. Check back shortly or contact support@structellect.co.ke.</p></div>
                <?php else :
                    $latest = array_shift( $releases );
                    ?>
                    <div class="smz-cat-latest-card">
                        <div class="smz-cat-rel-head">
                            <div>
                                <span class="smz-cat-pill">Latest Release</span>
                                <h2><?php echo esc_html( $latest['version'] ); ?></h2>
                                <span class="smz-cat-date">Released <?php echo esc_html( $latest['release_date'] ); ?> &middot; <?php echo esc_html( strtoupper( $latest['channel'] ) ); ?></span>
                            </div>
                        </div>
                        <?php if ( ! empty( $latest['changelog'] ) ) : ?>
                            <div class="smz-cat-changelog"><?php echo nl2br( esc_html( $latest['changelog'] ) ); ?></div>
                        <?php endif; ?>

                        <div class="smz-cat-plat-grid">
                            <?php foreach ( (array) $latest['files'] as $f ) :
                                $dl_url = rest_url( 'smeazy-catalog/v1/download/' . (int) $f['id'] );
                                ?>
                                <div class="smz-cat-plat-card">
                                    <span class="smz-cat-plat-tag"><?php echo esc_html( strtoupper( $f['platform'] ) ); ?></span>
                                    <h3><?php echo esc_html( $f['label'] ); ?></h3>
                                    <div class="smz-cat-file-meta">
                                        <span><?php echo esc_html( $f['file_name'] ); ?></span>
                                        <span><?php echo esc_html( size_format( (int) $f['file_size'] ) ); ?></span>
                                    </div>
                                    <div class="smz-cat-sha-row">
                                        <code>SHA-256: <?php echo esc_html( substr( $f['sha256'], 0, 18 ) ); ?>…</code>
                                        <button type="button" class="smz-cat-copy-sha" data-sha="<?php echo esc_attr( $f['sha256'] ); ?>">Copy Hash</button>
                                    </div>
                                    <a class="smz-cat-btn smz-cat-btn-primary smz-cat-full" href="<?php echo esc_url( $dl_url ); ?>">Download for <?php echo esc_html( ucfirst( $f['platform'] ) ); ?></a>
                                </div>
                            <?php endforeach; ?>
                        </div>
                    </div>

                    <?php if ( ! empty( $releases ) ) : ?>
                        <div class="smz-cat-prev-section">
                            <div class="smz-cat-prev-head">
                                <h3>Previous Releases (Latest to Oldest)</h3>
                                <input type="search" class="smz-cat-search" data-smz-rel-filter placeholder="Filter version or notes..." />
                            </div>
                            <?php foreach ( $releases as $rel ) : ?>
                                <details class="smz-cat-prev-item" data-rel-text="<?php echo esc_attr( strtolower( $rel['version'] . ' ' . $rel['release_date'] . ' ' . $rel['changelog'] ) ); ?>">
                                    <summary>
                                        <strong><?php echo esc_html( $rel['version'] ); ?></strong>
                                        <span><?php echo esc_html( $rel['release_date'] ); ?> &middot; <?php echo esc_html( strtoupper( $rel['channel'] ) ); ?></span>
                                    </summary>
                                    <?php if ( ! empty( $rel['changelog'] ) ) : ?>
                                        <p class="smz-cat-changelog"><?php echo nl2br( esc_html( $rel['changelog'] ) ); ?></p>
                                    <?php endif; ?>
                                    <div class="smz-cat-prev-files">
                                        <?php foreach ( (array) $rel['files'] as $f ) :
                                            $dl_url = rest_url( 'smeazy-catalog/v1/download/' . (int) $f['id'] );
                                            ?>
                                            <div class="smz-cat-prev-file-row">
                                                <div>
                                                    <strong><?php echo esc_html( strtoupper( $f['platform'] ) . ' — ' . $f['label'] ); ?></strong><br>
                                                    <small><?php echo esc_html( $f['file_name'] . ' (' . size_format( (int) $f['file_size'] ) . ')' ); ?></small>
                                                </div>
                                                <div class="smz-cat-prev-actions">
                                                    <button type="button" class="smz-cat-copy-sha" data-sha="<?php echo esc_attr( $f['sha256'] ); ?>">SHA-256</button>
                                                    <a class="smz-cat-btn smz-cat-btn-outline smz-cat-btn-sm" href="<?php echo esc_url( $dl_url ); ?>">Download</a>
                                                </div>
                                            </div>
                                        <?php endforeach; ?>
                                    </div>
                                </details>
                            <?php endforeach; ?>
                        </div>
                    <?php endif; ?>
                <?php endif; ?>
            <?php endif; ?>
        </section>
        <?php
        return ob_get_clean();
    }

    public static function render_products_grid( $atts = array() ) {
        self::enqueue();
        $atts = shortcode_atts( array( 'category' => '', 'limit' => 6 ), $atts );
        $args = array(
            'post_type'      => 'smeazy_product',
            'post_status'    => 'publish',
            'posts_per_page' => max( 1, (int) $atts['limit'] ),
        );
        if ( '' !== trim( (string) $atts['category'] ) ) {
            $args['tax_query'] = array(
                array(
                    'taxonomy' => 'smeazy_industry',
                    'field'    => 'slug',
                    'terms'    => sanitize_title( (string) $atts['category'] ),
                ),
            );
        }
        $posts = get_posts( $args );
        if ( empty( $posts ) ) {
            return '<div class="smz-cat-wrap"><p>Solutions catalog coming soon.</p></div>';
        }

        ob_start();
        ?>
        <div class="smz-cat-grid">
            <?php foreach ( $posts as $p ) :
                $price    = (float) get_post_meta( $p->ID, '_smeazy_price_kes', true );
                $tagline  = (string) get_post_meta( $p->ID, '_smeazy_tagline', true );
                $demo_url = Smeazy_Cat_Demo_Runner::get_demo_url_for_product( $p->ID );
                $buy_url  = self::checkout_url_for( $p->post_name );
                ?>
                <article class="smz-cat-card">
                    <span class="smz-cat-kicker">Digital Solution</span>
                    <h3><a href="<?php echo esc_url( get_permalink( $p->ID ) ); ?>"><?php echo esc_html( $p->post_title ); ?></a></h3>
                    <p class="smz-cat-card-desc"><?php echo esc_html( $tagline ? $tagline : wp_trim_words( $p->post_excerpt ?: $p->post_content, 20 ) ); ?></p>
                    <div class="smz-cat-card-price">KES <?php echo esc_html( number_format( $price > 0 ? $price : 25000, 0 ) ); ?> <span>/ 12 months &middot; Unlimited Devices</span></div>
                    <div class="smz-cat-cta-row">
                        <?php if ( '' !== $demo_url ) : ?>
                            <a class="smz-cat-btn smz-cat-btn-outline smz-cat-btn-sm" href="<?php echo esc_url( $demo_url ); ?>">Try Live Demo</a>
                        <?php endif; ?>
                        <a class="smz-cat-btn smz-cat-btn-primary smz-cat-btn-sm" href="<?php echo esc_url( $buy_url ); ?>">Purchase</a>
                    </div>
                </article>
            <?php endforeach; ?>
        </div>
        <?php
        return ob_get_clean();
    }
}
