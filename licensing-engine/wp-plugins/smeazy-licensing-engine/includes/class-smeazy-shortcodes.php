<?php
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Customer-facing shortcodes for SMEazy Licensing Engine:
 * - `[smeazy_account_auth]`  — Login / Create Account preserving `?redirect_to=`
 * - `[smeazy_checkout]`      — Product summary + gateways + inline scrollable Terms v2.0 + unchecked checkbox gate + verification poller -> My Purchases
 * - `[smeazy_my_purchases]`  (alias `[smeazy_my_licenses]`) — Owned & beta-provisioned products, keys, dates, Renew, Offline Token, Re-bind, Download
 */
class Smeazy_Lic_Shortcodes {
    public static function init() {
        add_action( 'wp_enqueue_scripts', array( __CLASS__, 'register_assets' ) );
        add_action( 'init', array( __CLASS__, 'handle_auth_form_post' ) );
        add_action( 'template_redirect', array( __CLASS__, 'maybe_disable_page_cache' ), 1 );
        add_action( 'wp_ajax_smeazy_lic_fresh_nonce', array( __CLASS__, 'ajax_fresh_nonce' ) );
        add_action( 'wp_ajax_smeazy_lic_checkout_accept', array( __CLASS__, 'ajax_checkout_accept' ) );

        add_shortcode( 'smeazy_account_auth', array( __CLASS__, 'render_account_auth' ) );
        add_shortcode( 'smeazy_checkout', array( __CLASS__, 'render_checkout' ) );
        add_shortcode( 'smeazy_my_purchases', array( __CLASS__, 'render_my_purchases' ) );
        add_shortcode( 'smeazy_my_licenses', array( __CLASS__, 'render_my_purchases' ) );
    }

    /**
     * Prevent LiteSpeed / HostAfrica / page caching on dynamic checkout, purchases,
     * account, and download pages so WordPress nonces never become stale.
     */
    public static function maybe_disable_page_cache() {
        global $post;
        if ( ! $post instanceof WP_Post ) {
            return;
        }
        $content = (string) $post->post_content;
        $dynamic_shortcodes = array(
            'smeazy_checkout',
            'smeazy_my_purchases',
            'smeazy_my_licenses',
            'smeazy_account_auth',
            'smeazy_downloads',
        );
        foreach ( $dynamic_shortcodes as $sc ) {
            if ( has_shortcode( $content, $sc ) ) {
                if ( ! defined( 'DONOTCACHEPAGE' ) ) {
                    define( 'DONOTCACHEPAGE', true );
                }
                if ( ! defined( 'LSCACHE_NO_CACHE' ) ) {
                    define( 'LSCACHE_NO_CACHE', true );
                }
                nocache_headers();
                break;
            }
        }
    }

    /**
     * Return a fresh `wp_rest` nonce for the live logged-in WordPress session
     * (automatically recovers if a browser tab or page cache held a stale nonce).
     */
    public static function ajax_fresh_nonce() {
        nocache_headers();
        if ( ! is_user_logged_in() ) {
            wp_send_json_error( array( 'message' => 'Please sign in again to continue.' ), 401 );
        }
        wp_send_json_success( array(
            'nonce' => wp_create_nonce( 'wp_rest' ),
        ) );
    }

    /**
     * Native `admin-ajax.php` checkout fallback if a proxy/WAF blocks cookie-authenticated
     * `/wp-json/` POST calls with "Cookie check failed".
     */
    public static function ajax_checkout_accept() {
        nocache_headers();
        if ( ! is_user_logged_in() ) {
            wp_send_json_error( array( 'message' => 'Please sign in to complete checkout.' ), 401 );
        }
        $raw    = file_get_contents( 'php://input' );
        $params = json_decode( (string) $raw, true );
        if ( ! is_array( $params ) ) {
            $params = $_POST; // phpcs:ignore WordPress.Security.NonceVerification.Missing
        }
        $res = Smeazy_Lic_Licenses::accept_checkout_and_create_order( get_current_user_id(), $params );
        if ( is_wp_error( $res ) ) {
            $data   = $res->get_error_data();
            $status = is_array( $data ) && ! empty( $data['status'] ) ? (int) $data['status'] : 400;
            wp_send_json_error( array( 'message' => $res->get_error_message(), 'code' => $res->get_error_code() ), $status );
        }
        wp_send_json_success( $res, 201 );
    }

    public static function register_assets() {
        wp_register_style( 'smeazy-licensing', SMEAZY_LIC_URL . 'assets/licensing.css', array(), SMEAZY_LIC_VERSION );
        wp_register_script( 'smeazy-licensing', SMEAZY_LIC_URL . 'assets/licensing.js', array(), SMEAZY_LIC_VERSION, true );
    }

    private static function enqueue_assets() {
        wp_enqueue_style( 'smeazy-licensing' );
        wp_enqueue_script( 'smeazy-licensing' );
        wp_localize_script( 'smeazy-licensing', 'SMEAZY_LIC_CFG', array(
            'restBase'       => esc_url_raw( rest_url( 'smeazy-licensing/v1' ) ),
            'ajaxUrl'        => esc_url_raw( admin_url( 'admin-ajax.php' ) ),
            'nonce'          => wp_create_nonce( 'wp_rest' ),
            'myPurchasesUrl' => esc_url_raw( Smeazy_Lic_Vault::get_page_url( 'my_purchases_page_id', '/my-purchases/' ) ),
            'supportEmail'   => (string) Smeazy_Lic_Vault::get( 'support_email', 'support@structellect.co.ke' ),
        ) );
    }

    /**
     * Handle clean server-side login or registration from `[smeazy_account_auth]` honoring `?redirect_to=`.
     */
    public static function handle_auth_form_post() {
        if ( empty( $_POST['smeazy_auth_mode'] ) ) {
            return;
        }
        $mode     = sanitize_key( (string) wp_unslash( $_POST['smeazy_auth_mode'] ) );
        $redirect = ! empty( $_POST['redirect_to'] )
            ? wp_validate_redirect( esc_url_raw( (string) wp_unslash( $_POST['redirect_to'] ) ), Smeazy_Lic_Vault::get_page_url( 'my_purchases_page_id', '/my-purchases/' ) )
            : Smeazy_Lic_Vault::get_page_url( 'my_purchases_page_id', '/my-purchases/' );

        if ( 'login' === $mode ) {
            if ( ! wp_verify_nonce( (string) ( $_POST['_wpnonce'] ?? '' ), 'smeazy_auth_login' ) ) {
                return;
            }
            $user = wp_signon( array(
                'user_login'    => sanitize_text_field( (string) wp_unslash( $_POST['email'] ?? '' ) ),
                'user_password' => (string) wp_unslash( $_POST['password'] ?? '' ),
                'remember'      => true,
            ), is_ssl() );

            if ( is_wp_error( $user ) ) {
                set_transient( 'smeazy_auth_err_' . md5( Smeazy_Lic_Licenses::client_ip() ), 'Invalid email or password.', 60 );
                return;
            }
            wp_safe_redirect( $redirect );
            exit;
        }

        if ( 'register' === $mode ) {
            if ( ! wp_verify_nonce( (string) ( $_POST['_wpnonce'] ?? '' ), 'smeazy_auth_register' ) ) {
                return;
            }
            $full_name = sanitize_text_field( (string) wp_unslash( $_POST['full_name'] ?? '' ) );
            $email     = sanitize_email( (string) wp_unslash( $_POST['email'] ?? '' ) );
            $phone     = sanitize_text_field( (string) wp_unslash( $_POST['phone'] ?? '' ) );
            $password  = (string) wp_unslash( $_POST['password'] ?? '' );

            if ( '' === $full_name || '' === $email || ! is_email( $email ) || strlen( $password ) < 8 ) {
                set_transient( 'smeazy_auth_err_' . md5( Smeazy_Lic_Licenses::client_ip() ), 'Provide your full name, a valid email address, and a password of at least 8 characters.', 60 );
                return;
            }
            if ( email_exists( $email ) ) {
                set_transient( 'smeazy_auth_err_' . md5( Smeazy_Lic_Licenses::client_ip() ), 'An account with this email already exists. Please sign in instead.', 60 );
                return;
            }
            $username = sanitize_user( current( explode( '@', $email ) ), true );
            if ( username_exists( $username ) ) {
                $username .= '_' . strtolower( wp_generate_password( 4, false, false ) );
            }
            $uid = wp_create_user( $username, $password, $email );
            if ( is_wp_error( $uid ) ) {
                set_transient( 'smeazy_auth_err_' . md5( Smeazy_Lic_Licenses::client_ip() ), $uid->get_error_message(), 60 );
                return;
            }
            wp_update_user( array(
                'ID'           => $uid,
                'display_name' => $full_name,
                'role'         => 'smeazy_customer',
            ) );
            update_user_meta( $uid, '_smeazy_phone', $phone );

            wp_set_current_user( $uid );
            wp_set_auth_cookie( $uid, true );
            wp_safe_redirect( $redirect );
            exit;
        }
    }

    public static function render_account_auth() {
        self::enqueue_assets();
        $redirect_to = isset( $_GET['redirect_to'] ) // phpcs:ignore WordPress.Security.NonceVerification.Recommended
            ? esc_url_raw( (string) wp_unslash( $_GET['redirect_to'] ) ) // phpcs:ignore WordPress.Security.NonceVerification.Recommended
            : Smeazy_Lic_Vault::get_page_url( 'my_purchases_page_id', '/my-purchases/' );

        if ( is_user_logged_in() ) {
            $u = wp_get_current_user();
            ob_start();
            ?>
            <div class="smz-shell smz-card smz-narrow">
                <span class="smz-kicker">SMEazy Digital Solutions</span>
                <h2 class="smz-title">Signed in as <?php echo esc_html( $u->display_name ); ?></h2>
                <p class="smz-muted"><?php echo esc_html( $u->user_email ); ?></p>
                <div class="smz-actions">
                    <a class="smz-btn smz-btn-primary" href="<?php echo esc_url( $redirect_to ); ?>">Continue</a>
                    <a class="smz-btn smz-btn-ghost" href="<?php echo esc_url( wp_logout_url( home_url( '/' ) ) ); ?>">Sign Out</a>
                </div>
            </div>
            <?php
            return ob_get_clean();
        }

        $err_key = 'smeazy_auth_err_' . md5( Smeazy_Lic_Licenses::client_ip() );
        $err     = get_transient( $err_key );
        if ( $err ) {
            delete_transient( $err_key );
        }
        $active_tab = ( isset( $_GET['tab'] ) && 'register' === $_GET['tab'] ) ? 'register' : 'login'; // phpcs:ignore WordPress.Security.NonceVerification.Recommended

        ob_start();
        ?>
        <div class="smz-shell smz-card smz-narrow" data-smz-auth>
            <span class="smz-kicker">SMEazy Account Portal</span>
            <h2 class="smz-title">Sign In or Create Account</h2>
            <p class="smz-muted">Your account stores your verified software purchases, License Numbers, renewals, and multi-platform installers.</p>

            <?php if ( $err ) : ?>
                <div class="smz-alert smz-alert-error"><?php echo esc_html( (string) $err ); ?></div>
            <?php endif; ?>

            <div class="smz-tabs">
                <button type="button" class="smz-tab <?php echo 'login' === $active_tab ? 'is-active' : ''; ?>" data-smz-tab="login">Sign In</button>
                <button type="button" class="smz-tab <?php echo 'register' === $active_tab ? 'is-active' : ''; ?>" data-smz-tab="register">Create Account</button>
            </div>

            <form method="post" class="smz-form <?php echo 'login' === $active_tab ? '' : 'smz-hidden'; ?>" data-smz-panel="login">
                <?php wp_nonce_field( 'smeazy_auth_login' ); ?>
                <input type="hidden" name="smeazy_auth_mode" value="login" />
                <input type="hidden" name="redirect_to" value="<?php echo esc_attr( $redirect_to ); ?>" />
                <label class="smz-field"><span>Email Address</span><input type="email" name="email" required autocomplete="email" /></label>
                <label class="smz-field"><span>Password</span><input type="password" name="password" required autocomplete="current-password" /></label>
                <button type="submit" class="smz-btn smz-btn-primary smz-full">Sign In &amp; Continue</button>
                <p class="smz-help"><a href="<?php echo esc_url( wp_lostpassword_url( $redirect_to ) ); ?>">Forgot password?</a></p>
            </form>

            <form method="post" class="smz-form <?php echo 'register' === $active_tab ? '' : 'smz-hidden'; ?>" data-smz-panel="register">
                <?php wp_nonce_field( 'smeazy_auth_register' ); ?>
                <input type="hidden" name="smeazy_auth_mode" value="register" />
                <input type="hidden" name="redirect_to" value="<?php echo esc_attr( $redirect_to ); ?>" />
                <label class="smz-field"><span>Full Name</span><input type="text" name="full_name" required /></label>
                <label class="smz-field"><span>Email Address</span><input type="email" name="email" required autocomplete="email" /></label>
                <label class="smz-field"><span>Phone Number (Kenya M-Pesa / Support)</span><input type="tel" name="phone" placeholder="07XXXXXXXX" /></label>
                <label class="smz-field"><span>Password (min. 8 characters)</span><input type="password" name="password" required minlength="8" autocomplete="new-password" /></label>
                <button type="submit" class="smz-btn smz-btn-primary smz-full">Create Account &amp; Continue</button>
            </form>
        </div>
        <?php
        return ob_get_clean();
    }

    public static function render_checkout( $atts = array() ) {
        self::enqueue_assets();
        $atts = shortcode_atts( array( 'product' => '' ), $atts, 'smeazy_checkout' );

        $slug = sanitize_title( (string) ( $_GET['product'] ?? $atts['product'] ?? 'smeazy-pos' ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $order_type = strtoupper( sanitize_text_field( (string) ( $_GET['order_type'] ?? 'NEW_LICENSE' ) ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $target_lic = sanitize_text_field( (string) ( $_GET['license_id'] ?? '' ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $existing_order = sanitize_text_field( (string) ( $_GET['smeazy_order'] ?? '' ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended

        // Step 3 Auth Gate: logged-out visitors go straight to Login / Create Account with ?redirect_to= preserved
        if ( ! is_user_logged_in() ) {
            $current_url = ( is_ssl() ? 'https://' : 'http://' ) . ( $_SERVER['HTTP_HOST'] ?? '' ) . ( $_SERVER['REQUEST_URI'] ?? '/checkout/' );
            $auth_url    = add_query_arg( 'redirect_to', rawurlencode( $current_url ), Smeazy_Lic_Vault::get_page_url( 'auth_page_id', '/account/' ) );
            ob_start();
            ?>
            <div class="smz-shell smz-card smz-narrow">
                <span class="smz-kicker">Account Required</span>
                <h2 class="smz-title">Sign In to Complete Your License Purchase</h2>
                <p class="smz-muted">Sign in or create a free SMEazy account first so your License Number, invoice history, and platform installers are permanently tied to your account.</p>
                <div class="smz-actions">
                    <a class="smz-btn smz-btn-primary" href="<?php echo esc_url( $auth_url ); ?>">Sign In / Create Account</a>
                </div>
            </div>
            <?php
            return ob_get_clean();
        }

        $prod      = Smeazy_Lic_Licenses::get_product_meta( 0, $slug );
        $pricing   = Smeazy_Lic_Licenses::get_product_pricing( (int) $prod['id'], (string) $prod['slug'] );
        if ( empty( $pricing['visible'] ) || empty( $pricing['cycles'] ) ) {
            return '<div class="smz-shell smz-card smz-narrow"><span class="smz-kicker">Unavailable</span><h2 class="smz-title">' . esc_html( $prod['name'] ) . '</h2><p class="smz-muted">This product currently has no active licensing cycles available for checkout. Contact <a href="mailto:' . esc_attr( Smeazy_Lic_Vault::get( 'support_email' ) ) . '">' . esc_html( Smeazy_Lic_Vault::get( 'support_email' ) ) . '</a> for assistance.</p></div>';
        }

        $cycles    = $pricing['cycles'];
        $req_cycle = sanitize_key( (string) ( $_GET['cycle'] ?? '' ) ); // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $active_k  = ( '' !== $req_cycle && isset( $cycles[ $req_cycle ] ) ) ? $req_cycle : (string) $pricing['default_cycle'];
        $active_c  = $cycles[ $active_k ];

        $agreement = Smeazy_Lic_Licenses::get_current_agreement();
        $gateways  = Smeazy_Lic_Gateways::available_gateways();
        $price     = (float) $active_c['final_price_kes'];

        ob_start();
        ?>
        <div class="smz-shell smz-checkout-grid"
             data-smz-checkout
             data-product-id="<?php echo (int) $prod['id']; ?>"
             data-product-slug="<?php echo esc_attr( $prod['slug'] ); ?>"
             data-cycle-code="<?php echo esc_attr( $active_k ); ?>"
             data-order-type="<?php echo esc_attr( $order_type ); ?>"
             data-target-license="<?php echo esc_attr( $target_lic ); ?>"
             data-agreement-version="<?php echo esc_attr( $agreement['version_code'] ); ?>"
             data-agreement-sha256="<?php echo esc_attr( $agreement['content_sha256'] ); ?>"
             data-existing-order="<?php echo esc_attr( $existing_order ); ?>">

            <div class="smz-card">
                <span class="smz-kicker"><?php echo 'RENEWAL' === $order_type ? 'License Renewal Checkout' : 'Software License Checkout'; ?></span>
                <h2 class="smz-title"><?php echo esc_html( $prod['name'] ); ?></h2>

                <div class="smz-section" style="margin-top:14px;">
                    <h3>1. Select Licensing Cycle</h3>
                    <div class="smz-cycle-grid" role="radiogroup" aria-label="Licensing Cycle">
                        <?php foreach ( $cycles as $c_code => $c ) :
                            $is_sel = ( $c_code === $active_k );
                            ?>
                            <label class="smz-cycle-opt <?php echo $is_sel ? 'is-selected' : ''; ?>">
                                <input
                                    type="radio"
                                    name="smz_cycle"
                                    value="<?php echo esc_attr( $c_code ); ?>"
                                    <?php checked( $is_sel ); ?>
                                    data-label="<?php echo esc_attr( $c['label'] ); ?>"
                                    data-period="<?php echo esc_attr( ucfirst( (string) $c['period_text'] ) ); ?>"
                                    data-regular="<?php echo esc_attr( (string) $c['regular_price_kes'] ); ?>"
                                    data-final="<?php echo esc_attr( (string) $c['final_price_kes'] ); ?>"
                                    data-discount="<?php echo esc_attr( (string) $c['discount_kes'] ); ?>"
                                    data-offer-active="<?php echo ! empty( $c['offer_active'] ) ? '1' : '0'; ?>"
                                    data-offer-label="<?php echo esc_attr( (string) $c['offer_label'] ); ?>"
                                />
                                <div class="smz-cycle-opt-body">
                                    <div class="smz-cycle-opt-head">
                                        <strong><?php echo esc_html( $c['short_label'] ); ?></strong>
                                        <?php if ( ! empty( $c['offer_active'] ) ) : ?>
                                            <span class="smz-badge smz-badge-active">-<?php echo esc_html( rtrim( rtrim( number_format( (float) $c['savings_pct'], 1 ), '0' ), '.' ) ); ?>%</span>
                                        <?php endif; ?>
                                    </div>
                                    <div class="smz-cycle-opt-price">
                                        <?php if ( ! empty( $c['offer_active'] ) ) : ?>
                                            <del>KES <?php echo esc_html( number_format( (float) $c['regular_price_kes'], 0 ) ); ?></del>
                                        <?php endif; ?>
                                        <strong>KES <?php echo esc_html( number_format( (float) $c['final_price_kes'], 0 ) ); ?></strong>
                                    </div>
                                    <small><?php echo esc_html( $c['period_text'] ); ?></small>
                                </div>
                            </label>
                        <?php endforeach; ?>
                    </div>
                </div>

                <div class="smz-summary-strip">
                    <div>
                        <span class="smz-label">Total Payable</span>
                        <strong data-smz-co-total>KES <?php echo esc_html( number_format( $price, 0 ) ); ?></strong>
                        <span class="smz-co-offer-note <?php echo empty( $active_c['offer_active'] ) ? 'smz-hidden' : ''; ?>" data-smz-co-offer-note>
                            <?php if ( ! empty( $active_c['offer_active'] ) ) : ?>
                                <?php echo esc_html( $active_c['offer_label'] . ' · Saves KES ' . number_format( (float) $active_c['discount_kes'], 0 ) ); ?>
                            <?php endif; ?>
                        </span>
                    </div>
                    <div><span class="smz-label">License Term</span><strong data-smz-co-term><?php echo esc_html( ucfirst( (string) $active_c['period_text'] ) ); ?></strong></div>
                    <div><span class="smz-label">License Scope</span><strong><?php echo esc_html( $prod['scope_label'] ); ?></strong></div>
                </div>

                <div class="smz-section">
                    <h3>2. Select Payment Method</h3>
                    <div class="smz-gateways">
                        <?php foreach ( $gateways as $idx => $gw ) : ?>
                            <label class="smz-gw-option">
                                <input type="radio" name="smz_gateway" value="<?php echo esc_attr( $gw['id'] ); ?>" <?php checked( 0, $idx ); ?> />
                                <div>
                                    <strong><?php echo esc_html( $gw['label'] ); ?></strong>
                                    <span><?php echo esc_html( $gw['note'] ); ?></span>
                                </div>
                            </label>
                        <?php endforeach; ?>
                    </div>
                    <div class="smz-field smz-hidden" data-smz-mpesa-phone-wrap>
                        <span>M-Pesa Phone Number (2547XXXXXXXX or 07XXXXXXXX)</span>
                        <input type="tel" data-smz-mpesa-phone placeholder="07XXXXXXXX" />
                    </div>
                </div>

                <div class="smz-section">
                    <h3>3. Review Terms of Use &amp; Software License Agreement</h3>
                    <div class="smz-terms-box" tabindex="0" aria-label="Terms of Use"><?php echo esc_html( $agreement['canonical_text'] ); ?></div>
                    <div class="smz-terms-meta">Version: <code><?php echo esc_html( $agreement['version_code'] ); ?></code> &middot; SHA-256: <code><?php echo esc_html( substr( $agreement['content_sha256'], 0, 16 ) ); ?>…</code></div>
                    <label class="smz-checkbox-row">
                        <input type="checkbox" data-smz-terms-checkbox autocomplete="off" />
                        <span>I have read and agree to the <strong>Terms of Use &amp; Software License Agreement</strong> (<?php echo esc_html( $agreement['version_code'] ); ?>).</span>
                    </label>
                </div>

                <div class="smz-alert smz-alert-error smz-hidden" data-smz-checkout-error></div>

                <button type="button" class="smz-btn smz-btn-primary smz-full" data-smz-pay-btn disabled>
                    Purchase &amp; Proceed to Payment — KES <?php echo esc_html( number_format( $price, 0 ) ); ?>
                </button>
            </div>

            <div class="smz-card smz-hidden" data-smz-pending-card>
                <span class="smz-kicker">Payment Verification</span>
                <h2 class="smz-title" data-smz-pending-title>Awaiting Payment Confirmation</h2>
                <p class="smz-muted" data-smz-pending-msg>Checking payment status automatically. You will be redirected straight to My Purchases as soon as your payment is confirmed.</p>
                <div class="smz-pending-ref">Order Reference: <code data-smz-pending-ref>—</code></div>
                <div class="smz-instructions smz-hidden" data-smz-pending-instructions></div>
                <div class="smz-actions">
                    <button type="button" class="smz-btn smz-btn-secondary" data-smz-poll-now>Check Verification Status Now</button>
                    <a class="smz-btn smz-btn-ghost" href="<?php echo esc_url( Smeazy_Lic_Vault::get_page_url( 'my_purchases_page_id', '/my-purchases/' ) ); ?>">Go to My Purchases</a>
                </div>
            </div>
        </div>
        <?php
        return ob_get_clean();
    }

    public static function render_my_purchases() {
        self::enqueue_assets();
        if ( ! is_user_logged_in() ) {
            $auth = add_query_arg( 'redirect_to', rawurlencode( Smeazy_Lic_Vault::get_page_url( 'my_purchases_page_id', '/my-purchases/' ) ), Smeazy_Lic_Vault::get_page_url( 'auth_page_id', '/account/' ) );
            return '<div class="smz-shell smz-card smz-narrow"><h2 class="smz-title">Sign In to View My Purchases</h2><p class="smz-muted">Sign in to access your License Numbers, renewal dates, offline renewal codes, and platform installers.</p><a class="smz-btn smz-btn-primary" href="' . esc_url( $auth ) . '">Sign In</a></div>';
        }

        $purchases = Smeazy_Lic_Licenses::list_user_purchases( get_current_user_id() );
        $highlight = isset( $_GET['highlight'] ) ? sanitize_text_field( (string) wp_unslash( $_GET['highlight'] ) ) : ''; // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $user      = wp_get_current_user();

        ob_start();
        ?>
        <div class="smz-shell" data-smz-purchases>
            <div class="smz-header-bar">
                <div>
                    <span class="smz-kicker">User Account &middot; <?php echo esc_html( $user->user_email ); ?></span>
                    <h2 class="smz-title">My Purchases &amp; Licenses</h2>
                </div>
                <a class="smz-btn smz-btn-ghost" href="<?php echo esc_url( wp_logout_url( home_url( '/' ) ) ); ?>">Sign Out</a>
            </div>

            <?php if ( '' !== $highlight ) : ?>
                <div class="smz-alert smz-alert-success">Payment verified. Your License Number and multi-platform installers are ready below.</div>
            <?php endif; ?>

            <?php if ( empty( $purchases ) ) : ?>
                <div class="smz-card">
                    <p class="smz-muted">No verified product licenses under this account yet. Need help linking an existing purchase? Contact <a href="mailto:<?php echo esc_attr( Smeazy_Lic_Vault::get( 'support_email' ) ); ?>"><?php echo esc_html( Smeazy_Lic_Vault::get( 'support_email' ) ); ?></a>.</p>
                </div>
            <?php else : ?>
                <div class="smz-purchase-list">
                    <?php foreach ( $purchases as $item ) :
                        $is_hl = '' !== $highlight && $highlight === (string) $item['order_id'];
                        $badge_cls = 'smz-badge-' . strtolower( $item['status'] );
                        ?>
                        <article class="smz-card smz-purchase-card <?php echo $is_hl ? 'is-highlighted' : ''; ?>" data-license-id="<?php echo esc_attr( $item['license_id'] ); ?>">
                            <div class="smz-purchase-top">
                                <div>
                                    <div class="smz-badges">
                                        <span class="smz-badge <?php echo esc_attr( $badge_cls ); ?>"><?php echo esc_html( $item['status'] ); ?></span>
                                        <span class="smz-badge smz-badge-neutral"><?php echo esc_html( $item['source_label'] ); ?></span>
                                        <span class="smz-badge smz-badge-info"><?php echo esc_html( (string) ( $item['cycle_label'] ?? 'Annual' ) ); ?></span>
                                        <?php if ( $item['awaiting_bind'] && ! empty( $item['activated_at'] ) ) : ?>
                                            <span class="smz-badge smz-badge-info">Awaiting POS Bind</span>
                                        <?php endif; ?>
                                    </div>
                                    <h3 class="smz-prod-name"><?php echo esc_html( $item['product_name'] ); ?></h3>
                                    <div class="smz-meta-line">Order Ref: <code><?php echo esc_html( $item['order_ref'] ); ?></code> &middot; 1 Company · Unlimited Devices</div>
                                </div>
                                <div class="smz-purchase-cta">
                                    <a class="smz-btn smz-btn-primary" href="<?php echo esc_url( $item['download_url'] ); ?>">Download Installers</a>
                                    <?php if ( ! empty( $item['can_renew'] ) ) : ?>
                                        <a class="smz-btn smz-btn-secondary" href="<?php echo esc_url( $item['checkout_renew_url'] ); ?>">Renew</a>
                                    <?php endif; ?>
                                </div>
                            </div>

                            <div class="smz-key-row">
                                <div>
                                    <span class="smz-label">License Number</span>
                                    <code class="smz-key-code" data-smz-key-display><?php echo esc_html( $item['license_key_masked'] ); ?></code>
                                </div>
                                <div class="smz-key-actions">
                                    <button type="button" class="smz-btn smz-btn-sm smz-btn-ghost" data-smz-reveal="<?php echo esc_attr( $item['license_id'] ); ?>">Reveal</button>
                                    <button type="button" class="smz-btn smz-btn-sm smz-btn-ghost" data-smz-copy-key="<?php echo esc_attr( $item['license_id'] ); ?>">Copy</button>
                                </div>
                            </div>

                            <div class="smz-dates-grid">
                                <div>
                                    <span class="smz-label">Activation Date</span>
                                    <strong><?php echo esc_html( $item['activated_at'] ? substr( $item['activated_at'], 0, 10 ) : 'Pending Activation' ); ?></strong>
                                </div>
                                <div>
                                    <span class="smz-label">Renewal Date</span>
                                    <strong><?php echo ! empty( $item['is_lifetime'] ) ? 'Never Expires' : esc_html( $item['renewal_at'] ? substr( $item['renewal_at'], 0, 10 ) : 'Calculated on activation' ); ?></strong>
                                </div>
                                <div>
                                    <span class="smz-label">Remaining</span>
                                    <strong><?php echo ! empty( $item['is_lifetime'] ) ? 'Lifetime' : ( null !== $item['days_left'] ? esc_html( $item['days_left'] >= 0 ? $item['days_left'] . ' days' : 'Expired' ) : '—' ); ?></strong>
                                </div>
                            </div>

                            <div class="smz-foot-actions">
                                <?php if ( $item['can_offline_cert'] ) : ?>
                                    <button type="button" class="smz-link-btn" data-smz-offline-cert="<?php echo esc_attr( $item['license_id'] ); ?>">Copy Offline Renewal Code (SMZCERT1)</button>
                                <?php endif; ?>
                                <?php if ( $item['can_rebind'] ) : ?>
                                    <button type="button" class="smz-link-btn smz-link-warn" data-smz-rebind="<?php echo esc_attr( $item['license_id'] ); ?>">Re-bind Hardware</button>
                                <?php endif; ?>
                            </div>
                            <div class="smz-inline-feedback smz-hidden" data-smz-card-msg></div>
                        </article>
                    <?php endforeach; ?>
                </div>
            <?php endif; ?>
        </div>
        <?php
        return ob_get_clean();
    }
}
