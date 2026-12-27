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

    public static function checkout_url_for( $slug, $cycle = '' ) {
        $base = class_exists( 'Smeazy_Lic_Vault' )
            ? Smeazy_Lic_Vault::get_page_url( 'checkout_page_id', '/checkout/' )
            : home_url( '/checkout/' );
        $args = array( 'product' => $slug );
        if ( '' !== trim( (string) $cycle ) ) {
            $args['cycle'] = sanitize_key( (string) $cycle );
        }
        return add_query_arg( $args, $base );
    }

    public static function render_buy_button( $atts = array() ) {
        self::enqueue();
        $atts = shortcode_atts( array( 'product' => 'smeazy-pos', 'cycle' => '', 'label' => 'Purchase License & Download' ), $atts );
        $prod = self::resolve_product( $atts['product'] );
        if ( ! $prod ) {
            return '';
        }
        $summary = Smeazy_Cat_Pricing::get_public_summary( $prod->ID );
        if ( empty( $summary['visible'] ) ) {
            return '';
        }
        $req_cycle = Smeazy_Cat_Pricing::normalize_cycle_code( (string) $atts['cycle'] );
        $use_cycle = ( $req_cycle && isset( $summary['cycles'][ $req_cycle ] ) ) ? $req_cycle : (string) $summary['default_cycle'];
        $url       = self::checkout_url_for( $prod->post_name, $use_cycle );
        return '<a class="smz-cat-btn smz-cat-btn-primary" href="' . esc_url( $url ) . '">' . esc_html( $atts['label'] ) . '</a>';
    }

    public static function render_product_page( $atts = array() ) {
        self::enqueue();
        $atts = shortcode_atts( array( 'id' => '' ), $atts );
        $prod = self::resolve_product( $atts['id'] );
        if ( ! $prod ) {
            return '<div class="smz-cat-wrap"><p>Product not found.</p></div>';
        }

        $pid     = $prod->ID;
        $summary = Smeazy_Cat_Pricing::get_public_summary( $pid );
        if ( empty( $summary['visible'] ) ) {
            return '<div class="smz-cat-wrap"><div class="smz-cat-box"><h2>Product Currently Unavailable</h2><p>This digital solution does not have an active licensing option available at the moment.</p></div></div>';
        }

        $slug      = $prod->post_name;
        $tagline   = (string) get_post_meta( $pid, '_smeazy_tagline', true );
        $scope     = (string) get_post_meta( $pid, '_smeazy_license_scope', true ) ?: '1 Company · Unlimited Devices';
        $reqs      = (string) get_post_meta( $pid, '_smeazy_requirements', true );
        $features  = array_filter( array_map( 'trim', explode( "\n", (string) get_post_meta( $pid, '_smeazy_features', true ) ) ) );
        $faq_raw   = array_filter( array_map( 'trim', explode( "\n", (string) get_post_meta( $pid, '_smeazy_faqs', true ) ) ) );
        $demo_url  = Smeazy_Cat_Demo_Runner::get_demo_url_for_product( $pid );

        $cycles    = $summary['cycles'];
        $req_cycle = isset( $_GET['cycle'] ) ? Smeazy_Cat_Pricing::normalize_cycle_code( (string) wp_unslash( $_GET['cycle'] ) ) : null; // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $active_k  = ( $req_cycle && isset( $cycles[ $req_cycle ] ) ) ? $req_cycle : (string) $summary['default_cycle'];
        $active_c  = $cycles[ $active_k ];
        $buy_url   = self::checkout_url_for( $slug, $active_k );

        ob_start();
        ?>
        <section class="smz-cat-wrap" data-smz-product-page>
            <div class="smz-cat-hero">
                <span class="smz-cat-kicker">SMEazy Digital Solutions &middot; <?php echo esc_html( $scope ); ?></span>
                <h1 class="smz-cat-h1"><?php echo esc_html( $prod->post_title ); ?></h1>
                <?php if ( '' !== $tagline ) : ?>
                    <p class="smz-cat-lead"><?php echo esc_html( $tagline ); ?></p>
                <?php endif; ?>

                <div class="smz-cat-cycle-picker" role="radiogroup" aria-label="Select Licensing Cycle">
                    <?php foreach ( $cycles as $code => $c ) :
                        $is_sel       = ( $code === $active_k );
                        $c_buy_url    = self::checkout_url_for( $slug, $code );
                        $until_pretty = ! empty( $c['valid_until'] ) ? Smeazy_Cat_Pricing::format_display_datetime( $c['valid_until'] ) : '';
                        ?>
                        <button
                            type="button"
                            class="smz-cat-cycle-card <?php echo $is_sel ? 'is-selected' : ''; ?>"
                            role="radio"
                            aria-checked="<?php echo $is_sel ? 'true' : 'false'; ?>"
                            data-smz-cycle-btn
                            data-cycle-code="<?php echo esc_attr( $code ); ?>"
                            data-cycle-label="<?php echo esc_attr( $c['label'] ); ?>"
                            data-period-text="<?php echo esc_attr( $c['period_text'] ); ?>"
                            data-regular-price="<?php echo esc_attr( (string) $c['regular_price_kes'] ); ?>"
                            data-final-price="<?php echo esc_attr( (string) $c['final_price_kes'] ); ?>"
                            data-discount-kes="<?php echo esc_attr( (string) $c['discount_kes'] ); ?>"
                            data-savings-pct="<?php echo esc_attr( (string) $c['savings_pct'] ); ?>"
                            data-offer-active="<?php echo ! empty( $c['offer_active'] ) ? '1' : '0'; ?>"
                            data-offer-label="<?php echo esc_attr( (string) $c['offer_label'] ); ?>"
                            data-valid-until="<?php echo esc_attr( (string) ( $c['valid_until'] ?? '' ) ); ?>"
                            data-valid-until-display="<?php echo esc_attr( $until_pretty ); ?>"
                            data-is-lifetime="<?php echo ! empty( $c['is_lifetime'] ) ? '1' : '0'; ?>"
                            data-buy-url="<?php echo esc_url( $c_buy_url ); ?>"
                        >
                            <span class="smz-cat-cycle-top">
                                <strong><?php echo esc_html( $c['short_label'] ); ?></strong>
                                <?php if ( ! empty( $c['offer_active'] ) ) : ?>
                                    <span class="smz-cat-offer-pill">Save <?php echo esc_html( rtrim( rtrim( number_format( (float) $c['savings_pct'], 1 ), '0' ), '.' ) ); ?>%</span>
                                <?php elseif ( ! empty( $c['is_lifetime'] ) ) : ?>
                                    <span class="smz-cat-life-pill">One-Time</span>
                                <?php endif; ?>
                            </span>
                            <span class="smz-cat-cycle-price-wrap">
                                <?php if ( ! empty( $c['offer_active'] ) ) : ?>
                                    <del class="smz-cat-strike">KES <?php echo esc_html( number_format( (float) $c['regular_price_kes'], 0 ) ); ?></del>
                                <?php endif; ?>
                                <strong class="smz-cat-cycle-price">KES <?php echo esc_html( number_format( (float) $c['final_price_kes'], 0 ) ); ?></strong>
                            </span>
                            <span class="smz-cat-cycle-sub"><?php echo esc_html( $c['period_text'] ); ?></span>
                        </button>
                    <?php endforeach; ?>
                </div>

                <div class="smz-cat-price-row">
                    <div>
                        <span class="smz-cat-meta-lbl" data-smz-active-cycle-label><?php echo esc_html( $active_c['label'] ); ?></span>
                        <div class="smz-cat-hero-price-line">
                            <del class="smz-cat-hero-strike <?php echo empty( $active_c['offer_active'] ) ? 'smz-cat-hidden' : ''; ?>" data-smz-hero-strike>
                                KES <?php echo esc_html( number_format( (float) $active_c['regular_price_kes'], 0 ) ); ?>
                            </del>
                            <strong class="smz-cat-price" data-smz-hero-price>
                                KES <?php echo esc_html( number_format( (float) $active_c['final_price_kes'], 0 ) ); ?>
                            </strong>
                        </div>
                        <div class="smz-cat-offer-banner <?php echo empty( $active_c['offer_active'] ) ? 'smz-cat-hidden' : ''; ?>" data-smz-hero-offer>
                            <span class="smz-cat-offer-tag" data-smz-hero-offer-label><?php echo esc_html( (string) $active_c['offer_label'] ); ?></span>
                            <span data-smz-hero-savings>
                                Save KES <?php echo esc_html( number_format( (float) $active_c['discount_kes'], 0 ) ); ?> (<?php echo esc_html( rtrim( rtrim( number_format( (float) $active_c['savings_pct'], 1 ), '0' ), '.' ) ); ?>%)
                            </span>
                            <span class="smz-cat-offer-until" data-smz-hero-countdown data-until="<?php echo esc_attr( (string) ( $active_c['valid_until'] ?? '' ) ); ?>">
                                <?php if ( ! empty( $active_c['valid_until'] ) ) : ?>
                                    &middot; Offer valid until <?php echo esc_html( Smeazy_Cat_Pricing::format_display_datetime( $active_c['valid_until'] ) ); ?>
                                <?php endif; ?>
                            </span>
                        </div>
                    </div>
                    <div>
                        <span class="smz-cat-meta-lbl">Billing Term</span>
                        <strong data-smz-hero-term><?php echo esc_html( ucfirst( (string) $active_c['period_text'] ) ); ?></strong>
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
                    <a class="smz-cat-btn smz-cat-btn-primary" data-smz-hero-buy href="<?php echo esc_url( $buy_url ); ?>">Purchase License &amp; Download</a>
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
        $dl_denied  = isset( $_GET['dl_denied'] ) && '1' === (string) $_GET['dl_denied']; // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $buy_url    = self::checkout_url_for( $prod->post_name );
        $dl_page    = class_exists( 'Smeazy_Lic_Vault' )
            ? add_query_arg( 'product', $prod->post_name, Smeazy_Lic_Vault::get_page_url( 'downloads_page_id', '/downloads/' ) )
            : home_url( '/downloads/?product=' . rawurlencode( $prod->post_name ) );
        $auth_url   = class_exists( 'Smeazy_Lic_Vault' )
            ? add_query_arg( 'redirect_to', rawurlencode( $dl_page ), Smeazy_Lic_Vault::get_page_url( 'auth_page_id', '/account/' ) )
            : wp_login_url( $dl_page );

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

            <?php if ( $dl_denied && ! $authorized ) : ?>
                <div class="smz-cat-box" style="margin-bottom:18px;border-color:#fca5a5;">
                    <p style="margin:0;"><strong>Download requires a verified license:</strong> Sign in with the account that owns <strong><?php echo esc_html( $prod->post_title ); ?></strong>, or purchase a license below to unlock official installers.</p>
                </div>
            <?php endif; ?>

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
                                $dl_url = Smeazy_Cat_Releases::get_browser_download_url( (int) $f['id'] );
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
                                            $dl_url = Smeazy_Cat_Releases::get_browser_download_url( (int) $f['id'] );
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
        $atts  = shortcode_atts( array( 'category' => '', 'limit' => 6 ), $atts );
        $limit = max( 1, (int) $atts['limit'] );
        $args  = array(
            'post_type'      => 'smeazy_product',
            'post_status'    => 'publish',
            'posts_per_page' => max( 24, $limit * 3 ),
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

        // Mandatory Catalogue Query Gate: display ONLY products with >= 1 enabled licensing cycle
        $visible_items = array();
        foreach ( $posts as $p ) {
            $summary = Smeazy_Cat_Pricing::get_public_summary( $p->ID );
            if ( empty( $summary['visible'] ) ) {
                continue;
            }
            $visible_items[] = array( 'post' => $p, 'summary' => $summary );
            if ( count( $visible_items ) >= $limit ) {
                break;
            }
        }

        if ( empty( $visible_items ) ) {
            return '<div class="smz-cat-wrap"><p>Solutions catalog coming soon.</p></div>';
        }

        ob_start();
        ?>
        <div class="smz-cat-grid">
            <?php foreach ( $visible_items as $entry ) :
                $p        = $entry['post'];
                $summary  = $entry['summary'];
                $tagline  = (string) get_post_meta( $p->ID, '_smeazy_tagline', true );
                $demo_url = Smeazy_Cat_Demo_Runner::get_demo_url_for_product( $p->ID );
                $buy_url  = self::checkout_url_for( $p->post_name, (string) $summary['default_cycle'] );
                $multi    = (int) $summary['enabled_count'] > 1;
                $low_p    = (float) $summary['lowest_price_kes'];
                $low_reg  = (float) $summary['lowest_regular_price_kes'];
                ?>
                <article class="smz-cat-card">
                    <div class="smz-cat-card-top">
                        <span class="smz-cat-kicker">Digital Solution</span>
                        <?php if ( ! empty( $summary['has_active_offer'] ) ) : ?>
                            <span class="smz-cat-promo-badge">
                                <?php echo esc_html( '' !== $summary['best_offer_label'] ? $summary['best_offer_label'] : 'Limited Offer' ); ?>
                                <?php if ( (float) $summary['best_savings_pct'] > 0 ) : ?>
                                    &middot; Up to <?php echo esc_html( rtrim( rtrim( number_format( (float) $summary['best_savings_pct'], 1 ), '0' ), '.' ) ); ?>% off
                                <?php endif; ?>
                            </span>
                        <?php endif; ?>
                    </div>
                    <h3><a href="<?php echo esc_url( get_permalink( $p->ID ) ); ?>"><?php echo esc_html( $p->post_title ); ?></a></h3>
                    <p class="smz-cat-card-desc"><?php echo esc_html( $tagline ? $tagline : wp_trim_words( $p->post_excerpt ?: $p->post_content, 20 ) ); ?></p>

                    <div class="smz-cat-cycle-pills">
                        <?php foreach ( (array) $summary['cycle_short_labels'] as $lbl ) : ?>
                            <span class="smz-cat-cycle-pill"><?php echo esc_html( (string) $lbl ); ?></span>
                        <?php endforeach; ?>
                    </div>

                    <div class="smz-cat-card-price">
                        <?php if ( $multi ) : ?><span class="smz-cat-from">From </span><?php endif; ?>
                        <?php if ( $low_reg > $low_p ) : ?>
                            <del class="smz-cat-card-strike">KES <?php echo esc_html( number_format( $low_reg, 0 ) ); ?></del>
                        <?php endif; ?>
                        KES <?php echo esc_html( number_format( $low_p, 0 ) ); ?>
                        <span>&middot; Unlimited Devices</span>
                    </div>

                    <?php if ( ! empty( $summary['has_active_offer'] ) && ! empty( $summary['soonest_offer_until'] ) ) : ?>
                        <div class="smz-cat-card-expiry">Offer ends <?php echo esc_html( Smeazy_Cat_Pricing::format_display_datetime( $summary['soonest_offer_until'] ) ); ?></div>
                    <?php endif; ?>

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
