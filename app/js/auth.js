/**
 * Frontend Authentication State
 *
 * Minimal auth-awareness layer.  Stores the current authentication state
 * in memory and exposes helpers the rest of the app can use to decide
 * whether protected operations are available.
 *
 * Contract consumption:
 *   • Consumes /api/auth/me through ApiClient (never fetch() directly)
 *   • Uses ApiClient.assertAuthMe() for explicit response shape validation
 *   • Stores tokens in sessionStorage only (never localStorage)
 *
 * Design goals:
 *   - Know whether auth is enabled on the backend
 *   - Fetch /api/auth/me to establish identity from a real IdP token
 *   - Expose getCurrentUser() and isAuthenticated()
 *   - Handle 401 failures honestly (no silent retries)
 *   - Support tokens from sessionStorage or URL hash fragment (OIDC)
 *
 * Full SSO / OIDC redirect flow is deferred to a later step.
 */
const Auth = {
    // In-memory auth state (never persisted to localStorage for security)
    _user: null,
    // The server's word that nobody is signed in — a 401, or a /auth/me
    // answer that names no user.  Noted by _setUserFromAuthResult; a
    // missing answer or another error never sets it.
    _signedOut: false,
    _initialized: false,

    /**
     * Initialize auth state by calling /api/auth/me.
     *
     * Should be called once during app startup.  If the backend rejects
     * the call (no token or invalid token), the app is left in an
     * unauthenticated state and the UI will reflect that.
     *
     * Token resolution order:
     *   1. URL hash fragment (e.g. after OIDC redirect: #access_token=...)
     *   2. sessionStorage  (set by loginWithToken or manual injection)
     */
    async init() {
        if (this._initialized) return this._user;
        this._initialized = true;

        // Migrate a token from the URL hash fragment into sessionStorage
        // so subsequent page loads don't lose it.
        this._migrateTokenFromHash();

        // First, fetch public auth config to confirm auth is enabled + cache it
        // for login() (issuer/clientId drive the OIDC redirect).
        try {
            const configResult = await ApiClient.get('/auth/config');
            if (configResult.ok && configResult.data) {
                this._publicConfig = configResult.data;
                // Config.AUTH_ENABLED is a compile-time default; the
                // backend's runtime value is authoritative.
                if (configResult.data.authEnabled === false) {
                    console.info('Auth is disabled on the backend.');
                    return this._user;
                }
            }
        } catch {
            // If /auth/config is unreachable, proceed — /me will fail
            // if auth is actually required.
        }

        // Attempt to resolve the current user
        this._setUserFromAuthResult(await ApiClient.get('/auth/me'));
        return this._user;
    },

    /** Is the backend running real IdP (production) auth? Drives dev-token vs redirect. */
    isProductionAuth() {
        return (this._publicConfig || {}).authMode === 'production';
    },

    /**
     * Is the backend running development auth?  Careful by design: only a
     * successful /auth/config answer that names the development mode
     * counts.  A missing answer or an error says nothing, and treating
     * silence as development would let the dev token be tried against a
     * production deployment the tab cannot see.
     */
    isDevelopmentAuth() {
        return (this._publicConfig || {}).authMode === 'development';
    },

    /**
     * Has the server said nobody is signed in?  Careful by design: only
     * the server's own word counts — a 401, or a /auth/me answer that
     * names no user, which _setUserFromAuthResult notes.  Without an
     * answer, or when the server answers with another error, it is false:
     * treating that as a sign-out would let the page clear a token the
     * server may still accept.
     */
    isSignedOut() {
        return this._signedOut === true;
    },

    /**
     * Parse /api/auth/me response and update local auth state.
     *
     * Expected response shape (governed by backend contract):
     *   { authenticated: boolean, user: { username, roles, ... } | null }
     *
     * A 401 and a successful answer that names no user are the server
     * saying nobody is signed in; both are noted for isSignedOut().  Any
     * other outcome — another error, a failed read, a malformed answer —
     * clears the auth state without that note.
     */
    _setUserFromAuthResult(meResult) {
        try {
            const parsed = ApiClient.assertAuthMe(meResult);
            if (parsed.authenticated && parsed.user) {
                this._user = parsed.user;
                this._signedOut = false;
                console.info(`Authenticated as: ${this._user.username || this._user.sub}`);
            } else {
                this._user = null;
                this._signedOut = true;
                console.warn('No authenticated user — protected operations will be blocked.');
            }
        } catch (e) {
            // Auth response shape mismatch or failed read.  A 401 is the
            // server saying nobody is signed in; any other failure is no
            // answer and is not noted.
            this._user = null;
            this._signedOut = !!(e && e.status === 401);
            console.warn('Auth initialization failed:', e.message);
        }
    },

    /**
     * Return the current authenticated user, or null.
     */
    getCurrentUser() {
        return this._user;
    },

    /**
     * Return true when a valid user context is present.
     */
    isAuthenticated() {
        return this._user !== null;
    },

    /**
     * Return true when the current user holds the specified role.
     */
    hasRole(role) {
        if (!this._user || !this._user.roles) return false;
        return this._user.roles.includes(role);
    },

    /**
     * Convenience helper — return true when the current user is an admin.
     */
    isAdmin() {
        return this.hasRole('admin');
    },

    /**
     * Clear the auth state (logout).
     */
    logout() {
        this._setToken(null);
        this._user = null;
        console.info('Logged out.');
    },

    /**
     * Return the Authorization header value if a token is available,
     * or undefined when not.
     */
    getAuthorizationHeader() {
        const token = this._getToken();
        return token ? `Bearer ${token}` : undefined;
    },

    /**
     * Retrieve the bearer token.
     *
     * Resolution order:
     *   1. sessionStorage  (set by loginWithToken or OIDC redirect)
     */
    _getToken() {
        try {
            return sessionStorage.getItem('aicrm_token');
        } catch {
            // sessionStorage may be unavailable in some contexts
        }
        return null;
    },

    /**
     * Set (or clear) the bearer token in sessionStorage.
     */
    _setToken(token) {
        try {
            if (token) {
                sessionStorage.setItem('aicrm_token', token);
            } else {
                sessionStorage.removeItem('aicrm_token');
            }
        } catch {
            console.warn('Could not store token in sessionStorage.');
        }
    },

    /**
     * Answer whether the token this tab holds under the key
     * 'aicrm_token' in sessionStorage is a JWT, i.e. has at least
     * three `.`-separated parts.  Refuses the easy answer when the
     * store cannot be read: a throwing read is answered as a held JWT
     * (true), so nothing arriving in the URL is adopted — the same
     * fail-closed posture as the pending-login state.
     */
    _holdsJwt() {
        try {
            const token = sessionStorage.getItem('aicrm_token');
            return !!token && token.split('.').length >= 3;
        } catch {
            // Fail closed: a read that throws must not open the gate.
            return true;
        }
    },

    /**
     * If the URL contains an access_token in the hash fragment
     * (common after an OIDC implicit-flow redirect), decide whether this
     * tab may adopt it.  The pending-login state set by login()
     * (aicrm_oidc_state) is single-use and is consumed before anything
     * else; if reading it throws, the token is not adopted.  The URL is
     * cleaned whether or not the token is adopted.  A token that is not
     * a JWT (fewer than three `.`-separated parts) arriving while this
     * tab already holds a JWT under 'aicrm_token' is refused in every
     * auth mode — it is not stored, so the token in the URL never
     * displaces the session this tab is already signed in with.  A JWT
     * — the only token kind production auth accepts — is stored only
     * when the hash's state equals the consumed state, in every auth
     * mode, so a stateless or foreign JWT is never stored whether or
     * not the backend's auth mode can be learned.  Any other token (a
     * development token) is stored as before, with the backend's
     * /auth/me as the final gate, unless the auth mode is known to be
     * production.
     *
     * Example hash:
     *   #access_token=eyJ...&state=<state>&token_type=Bearer&expires_in=3600
     */
    _migrateTokenFromHash() {
        if (!window.location.hash) return;

        const hash = window.location.hash.slice(1); // strip leading '#'
        const params = new URLSearchParams(hash);
        const token = params.get('access_token');

        if (token) {
            // The pending-login state answers exactly one redirect, so it
            // is consumed before the arriving token is judged.  If it
            // cannot even be read, the callback cannot be validated: fail
            // closed and adopt nothing.
            let pendingState = null;
            let stateReadable = true;
            try {
                pendingState = sessionStorage.getItem('aicrm_oidc_state');
                if (pendingState !== null) {
                    sessionStorage.removeItem('aicrm_oidc_state');
                }
            } catch {
                stateReadable = false;
            }

            // Clean the URL so the token doesn't sit in the address bar,
            // whether the token is stored or refused.
            const cleanUrl = window.location.pathname + window.location.search;
            window.history.replaceState({}, document.title, cleanUrl);

            if (!stateReadable) {
                console.warn('Could not read the pending login state from sessionStorage; the access_token in the URL was ignored.');
                return;
            }

            // Refused here: a token that is not a JWT (fewer than three
            // `.`-separated parts — a development token) arriving while
            // this tab holds a JWT.  The URL's token must not displace
            // the session this tab is already signed in with, in every
            // auth mode, so the held JWT stays the one /auth/me settles.
            if (token.split('.').length < 3 && this._holdsJwt()) {
                console.warn('The access_token in the URL was ignored because this tab already holds a signed-in session.');
                return;
            }

            // A JWT is the only token kind production auth accepts, and
            // only the one answering this tab's own login (matching state)
            // is stored — in every auth mode, so a config outage cannot
            // silently disable the gate.  Any other token (a development
            // token) is stored as before, with the backend's /auth/me as
            // the final gate, unless the auth mode is known to be
            // production.
            const isJwt = token.split('.').length >= 3;
            const answersOwnLogin = pendingState !== null
                && params.get('state') === pendingState;
            const adopt = isJwt ? answersOwnLogin : !this.isProductionAuth();
            if (!adopt) {
                console.warn('The access_token in the URL was ignored because it does not answer a login this tab started.');
                return;
            }

            console.info('Migrating access_token from URL hash fragment.');
            this._setToken(token);
        }
    },

    /**
     * Authenticate with a bearer token (real IdP JWT or dev token).
     *
     * Stores the token, calls /api/auth/me to validate it, and updates
     * local auth state.  Works for both development tokens and real
     * IdP JWTs — the backend decides which validation path to use.
     */
    /**
     * Redirect the browser to the IdP's OIDC implicit-flow authorize endpoint.
     * A single-use `state` (16 random bytes as 32 lowercase hex chars) is
     * generated, stored as aicrm_oidc_state, and appended to the URL; the
     * IdP echoes it back and _migrateTokenFromHash() must match it before
     * adopting the arriving token. Comes back to this exact page with
     * `#access_token=...&state=...`. Driven entirely by the backend's
     * public /auth/config (issuer + clientId), so no per-app IdP config.
     */
    async login() {
        let cfg = this._publicConfig;
        if (!cfg) {
            const res = await ApiClient.get('/auth/config');
            cfg = (res.ok && res.data) || {};
        }
        if (!cfg.issuer || !cfg.clientId) {
            console.error('Cannot start login — /auth/config lacks issuer/clientId', cfg);
            return;
        }
        // Single-use CSRF state: 16 random bytes as 32 lowercase hex chars.
        // The IdP echoes it back in the redirect and _migrateTokenFromHash()
        // compares it before adopting the arriving token.
        const stateBytes = crypto.getRandomValues(new Uint8Array(16));
        const state = Array.from(stateBytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
        try {
            sessionStorage.setItem('aicrm_oidc_state', state);
        } catch {
            // The login goes ahead without a stored state; the backend's
            // /auth/me remains the final gate.
            console.warn('Could not store the OIDC login state in sessionStorage; the redirect cannot be validated against it.');
        }
        const redirect = window.location.origin + window.location.pathname;
        const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
        const url = cfg.issuer.replace(/\/+$/, '')
            + '/protocol/openid-connect/auth'
            + '?response_type=token'
            + '&client_id=' + encodeURIComponent(cfg.clientId)
            + '&redirect_uri=' + encodeURIComponent(redirect)
            + '&scope=' + encodeURIComponent('openid profile email')
            + '&nonce=' + encodeURIComponent(nonce)
            + '&state=' + state;
        window.location.assign(url);
    },

    /** True once init() has resolved a valid user. */
    isAuthenticated() {
        return !!this._user;
    },

    async loginWithToken(token) {
        this._setToken(token);
        const meResult = await ApiClient.get('/auth/me');
        try {
            const parsed = ApiClient.assertAuthMe(meResult);
            if (parsed.authenticated && parsed.user) {
                this._user = parsed.user;
                this._signedOut = false;
                return { ok: true, user: this._user };
            }
        } catch (e) {
            console.warn('Auth response parse failed during login:', e.message);
        }
        this._user = null;
        this._setToken(null); // clear invalid token
        return { ok: false, error: meResult.error || 'Invalid token' };
    },
};
