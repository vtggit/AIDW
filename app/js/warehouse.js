/**
 * Warehouse UI — the schema-tier suggestion inbox + dashboards.
 *
 * Renders the two halves of the differentiator loop and wires the accept/dismiss actions:
 *   • Inbox     — GET /suggestions, show the 'suggested' ones with Accept / Dismiss buttons;
 *                 an admin's Accept targets the dashboard chosen in the top bar's selector,
 *                 whose GET /dashboards runs in parallel, never blocks the list, and fills
 *                 the selector only when it answers a list.
 *   • Dashboards— GET /dashboards + /dashboard-items, show accepted items grouped by dashboard,
 *                 then fill each item's chart from GET /dashboard-items/{id}/data (sampled,
 *                 suppression-filtered series; SVG drawn in-house, no chart library).
 *
 * Talks to the backend only through ApiClient (never fetch() directly). Render helpers are pure
 * (data -> HTML string) so they can be unit-tested; init()/refresh() do the I/O + DOM wiring.
 * All user/text values are escaped before insertion (no innerHTML injection).
 *
 * A read that fails fills the list's region with a note (a .wh-empty.wh-err
 * element, data-testid "<name>-error") that holds the sentence the list
 * shows now, the failed read's message as text when one carries it — the
 * first failed read in the list's own read order: the dashboards read
 * before the dashboard items read, the flags read before the datasets
 * read before the fields read — and a Retry button (data-testid
 * "<name>-retry") that runs the list's own load again, never another
 * list's.  A read that answers replaces the note.  A failed
 * /dashboard-item-layouts read is not one of the dashboards list's reads
 * and never fills its note.
 *
 * While a list's reads are out its region carries aria-busy="true", which
 * every answer removes whatever it is.  With no row of the list on screen
 * — nothing yet, its empty state or its error note — the region holds
 * skeleton bars instead (one aria-hidden element, data-testid
 * "<name>-loading", no text) in the list's layout, and the list's counts —
 * its badge and its chips' own counts — hold no number then, nor after a
 * failed read, whose PII category chips go with them.  Rows already on
 * screen (a re-read after a PII confirm or dismiss) stay, and with them the
 * region's scroll position, until the answer replaces them.
 */
const Warehouse = {
    async init() {
        await this._ensureAuth();
        this._renderAuth();
        // The dashboards page alone escapes the main column's 960 px cap and
        // takes the page's full width; the inbox page keeps the cap.
        const main = document.querySelector('main.wh-main');
        if (main && document.getElementById('dashboards')) {
            main.classList.add('wh-full-bleed');
        }
        this._suggestions = [];
        this._confidenceFilter = 'all';
        this._searchQuery = '';
        this._suggestionsLoaded = false;
        this._datasetsById = {};
        this._sourcesById = {};
        this._originPending = false;
        this._originStarted = false;
        this._originPrimed = false;
        this._pendingDecisions = new Set();
        this._targetUserChosen = false;
        const inbox = document.getElementById('inbox');
        if (inbox) inbox.addEventListener('click', (e) => this._onCardClick(e));
        const filters = document.querySelector('[data-testid="suggestions-filters"]');
        if (filters) filters.addEventListener('click', (e) => this._onFilterClick(e));
        const search = document.getElementById('suggestions-search');
        if (search) search.addEventListener('input', (e) => this._onSearchInput(e));
        this._bindSuggestionsFit();
        this._piiFlags = [];
        this._piiFilter = 'all';
        const pii = document.getElementById('pii-inbox');
        if (pii) pii.addEventListener('click', (e) => this._onPiiClick(e));
        const piiFilters = document.querySelector('[data-testid="pii-filters"]');
        if (piiFilters) piiFilters.addEventListener('click', (e) => this._onPiiFilterClick(e));
        this._bindPiiFit();
        await this.refresh();
    },

    /**
     * Resolve auth. init() first (adopts a #access_token from an OIDC redirect and reads the
     * backend's auth mode). The dev token is tried only when the server has said nobody is
     * signed in AND it confirmed the development mode.  A server that did not answer — no
     * mode, no word from /auth/me, or an error from either — gets no token: a missing answer
     * is not a sign-out, and the token the tab already holds must survive it.  In production
     * (Keycloak) leave it to _renderAuth to show a Log in button that redirects to the IdP.
     */
    async _ensureAuth() {
        if (typeof Auth === 'undefined') return;
        await Auth.init();
        if (Auth.isSignedOut() && Auth.isDevelopmentAuth()) {
            await Auth.loginWithToken('dev-secret-token:admin');
        }
    },

    _renderAuth() {
        const el = document.getElementById('auth-status');
        if (!el) return;
        const user = Auth.getCurrentUser && Auth.getCurrentUser();
        if (user) {
            el.textContent = `Signed in · ${user.username || user.sub || 'user'}`;
        } else if (Auth.isProductionAuth && Auth.isProductionAuth()) {
            el.innerHTML = '<button class="btn btn-primary" id="wh-login">Log in</button>';
            const b = document.getElementById('wh-login');
            if (b) b.addEventListener('click', () => Auth.login());
        } else {
            el.textContent = 'Not signed in';
        }
    },

    async refresh() {
        this._originPrimed = true;
        this._originPending = true;
        this._requestOriginLoad();
        await Promise.all([this.loadInbox(), this.loadDashboards(), this.loadPiiFlags()]);
    },

    async loadInbox() {
        const el = document.getElementById('inbox');
        const topbar = document.querySelector('[data-testid="suggestions-topbar"]');
        // The target-dashboard selector is admin-only: mounted in the top
        // bar for an admin, removed from the DOM for everyone else, so no
        // admin-only node survives for a non-admin.
        const isAdmin = typeof Auth !== 'undefined' && Auth.isAdmin();
        let target = null;
        if (isAdmin) {
            if (topbar) target = this._mountSuggestionsTarget(topbar);
        } else if (topbar) {
            const stale = topbar.querySelector('[data-testid="suggestions-target"]');
            if (stale) stale.remove();
        }
        if (!el) return;
        el.setAttribute('aria-busy', 'true');
        el.classList.toggle('wh-inbox-no-actions', Warehouse._isKnownNonAdmin());
        if (!el.querySelector('[data-testid="suggestion"]')) {
            this._clearSuggestionCounts();
            el.innerHTML = Warehouse._suggestionsSkeleton();
        }
        // The selector's dashboards read runs in parallel with the inbox's
        // own read, so the inbox's render never waits on it. Only an answer
        // that is a list fills the select: a read that refuses, that never
        // answers, or that answers something other than a list leaves the
        // options and the admin's choice standing, and the next Accept goes
        // to the dashboard chosen then.
        if (target) {
            const generation = (this._targetGeneration = (this._targetGeneration || 0) + 1);
            ApiClient.get('/dashboards')
                .catch(() => ({ ok: false }))
                .then((res) => {
                    if (generation !== this._targetGeneration) return;
                    if (res && res.ok && Array.isArray(res.data)) {
                        this._populateTargetDashboards(res.data);
                    }
                });
        }
        let res;
        try {
            res = await ApiClient.get('/suggestions');
        } catch (err) {
            res = { ok: false, error: (err && err.message) || 'Request failed' };
        }
        if (!res || typeof res !== 'object') res = { ok: false };
        el.removeAttribute('aria-busy');
        if (!res.ok) {
            this._suggestionsLoaded = false;
            this._suggestions = [];
            this._clearSuggestionCounts();
            el.replaceChildren(this._buildListErrorNote(
                'suggestions',
                'Could not load suggestions.',
                [res],
                () => { this.loadInbox(); }
            ));
            return;
        }
        // Cache the pending suggestions (highest confidence first) so the
        // confidence chips and accept/dismiss re-render from state — no new
        // request — and _renderInbox() does the DOM update.
        const data = Array.isArray(res.data) ? res.data : [];
        this._suggestions = data
            .filter((s) => s && s.status === 'suggested')
            .sort((a, b) => Warehouse._scoreNumber(b.score) - Warehouse._scoreNumber(a.score));
        this._suggestionsLoaded = true;
        this._renderInbox();
    },

    /**
     * The admin's target-dashboard control in the top bar, mounted once
     * and reused by later reads: the role-marked div holding the label
     * and the select, whose options are built as DOM nodes (never raw
     * HTML) and start on the "Default dashboard" option alone.
     */
    _mountSuggestionsTarget(topbar) {
        const existing = topbar.querySelector('[data-testid="suggestions-target"]');
        if (existing) return existing;
        const target = document.createElement('div');
        target.className = 'wh-suggestions-target';
        target.dataset.testid = 'suggestions-target';
        target.setAttribute('data-requires-role', 'admin');
        const label = document.createElement('label');
        label.className = 'wh-suggestions-target-label';
        label.setAttribute('for', 'accept-dashboard-select');
        label.textContent = 'Add accepted items to';
        const select = document.createElement('select');
        select.id = 'accept-dashboard-select';
        select.className = 'wh-suggestions-target-select';
        select.dataset.testid = 'accept-dashboard-select';
        select.addEventListener('change', () => { this._targetUserChosen = true; });
        select.appendChild(Warehouse._targetOption('', 'Default dashboard'));
        target.appendChild(label);
        target.appendChild(select);
        topbar.appendChild(target);
        return target;
    },

    /**
     * Fill the select from a dashboards read that answered a list: the
     * "Default dashboard" option first, then one inert option per
     * dashboard (the name, or the id where the name is missing), but
     * with no leading option once a dashboard is named exactly
     * "Default Dashboard". Keeping the current choice when the new
     * list still holds it; with no choice made yet the list stands
     * on the leading option, or on that dashboard wherever it stands.
     */
    _populateTargetDashboards(dashboards) {
        const select = document.getElementById('accept-dashboard-select');
        if (!select) return;
        const previous = select.value;
        const list = Array.isArray(dashboards)
            ? dashboards.filter((d) => d && typeof d === 'object')
            : [];
        const hasDefault = list.some((d) => d.name === 'Default Dashboard');
        const options = [];
        if (!hasDefault) options.push(Warehouse._targetOption('', 'Default dashboard'));
        for (const d of list) {
            options.push(Warehouse._targetOption(String(d.id), String(d.name || d.id)));
        }
        select.replaceChildren(...options);
        let targetValue = null;
        if (!this._targetUserChosen) {
            const wanted = Warehouse._dashboardParam();
            if (wanted && options.some((o) => o.value === wanted)) targetValue = wanted;
        }
        if (targetValue === null) {
            if (previous !== '' && options.some((o) => o.value === previous)) {
                targetValue = previous;
            } else if (!hasDefault) {
                targetValue = '';
            } else {
                const def = options.find((o) => o.textContent === 'Default Dashboard');
                targetValue = def ? def.value : (options.length ? options[0].value : '');
            }
        }
        if (targetValue !== null && options.some((o) => o.value === targetValue)) {
            select.value = targetValue;
        }
    },

    /** The dashboard id named by the page's own ?dashboard= parameter, or ''. */
    _dashboardParam() {
        try {
            if (typeof window === 'undefined') return '';
            return new URLSearchParams(window.location.search).get('dashboard') || '';
        } catch {
            return '';
        }
    },

    /** Re-read the dashboards for the target select, keeping the
     *  choice the current read still holds. */
    async _reloadTargetDashboards() {
        if (!document.getElementById('accept-dashboard-select')) return;
        const generation = (this._targetGeneration = (this._targetGeneration || 0) + 1);
        let res;
        try {
            res = await ApiClient.get('/dashboards');
        } catch {
            return;
        }
        if (generation !== this._targetGeneration) return;
        if (res && res.ok && Array.isArray(res.data)) {
            this._populateTargetDashboards(res.data);
        }
    },

    /** One inert option node of the target select. */
    _targetOption(value, text) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = text;
        return option;
    },

    async loadDashboards() {
        const el = document.getElementById('dashboards');
        if (!el) return;
        el.setAttribute('aria-busy', 'true');
        if (!el.querySelector('[data-testid="dashboard"]')) {
            el.innerHTML = Warehouse._dashboardsSkeleton();
        }
        const [dRes, iRes, lRes] = await Promise.all([
            ApiClient.get('/dashboards'),
            ApiClient.get('/dashboard-items'),
            ApiClient.get('/dashboard-item-layouts'),
        ]);
        el.removeAttribute('aria-busy');
        if (!dRes.ok || !iRes.ok) {
            // A layouts failure is not one of the list's reads: the note
            // reflects only the dashboards and dashboard items reads, in
            // that order.
            el.replaceChildren(this._buildListErrorNote(
                'dashboards',
                'Could not load dashboards.',
                [dRes, iRes].filter((r) => !r.ok),
                () => { this.loadDashboards(); }
            ));
            return;
        }
        // A list that answers null, or not a list at all, holds no
        // entry, and an entry that is not an object stands out — the
        // grid draws what the lists hold, and no hostile answer throws.
        const dashboards = (Array.isArray(dRes.data) ? dRes.data : [])
            .filter((d) => d !== null && typeof d === 'object');
        const items = (Array.isArray(iRes.data) ? iRes.data : [])
            .filter((i) => i !== null && typeof i === 'object');
        const layouts = (lRes && lRes.ok && Array.isArray(lRes.data) ? lRes.data : [])
            .filter((l) => l !== null && typeof l === 'object');
        // The grid's container and its items, remembered so the period
        // bar's reloadCharts can re-read every tile against the window
        // it shows without rebuilding this DOM.
        this._dashboardsEl = el;
        this._dashboardsItems = items;
        el.innerHTML = this.renderDashboards(dashboards, items, layouts);
        // The grid stands, and the load is done with it: the tiles'
        // reads go out without the load waiting for them, so a change
        // that hands the focus back lands at once, the first answers
        // still out.
        this._fillCharts(el, items);
    },

    /**
     * Re-run every remembered tile's chart read against the stored grid,
     * without rebuilding the dashboard DOM: the period bar's window or
     * compare change lands here, so the tiles stand on the window the
     * bar shows while the grid's layout and scroll stay put.
     */
    async reloadCharts() {
        if (this._dashboardsEl && Array.isArray(this._dashboardsItems)) {
            await this._fillCharts(this._dashboardsEl, this._dashboardsItems);
        }
    },

    /**
     * Read every tile's chart series and fill its placeholder, item by
     * item. Runs after every render of the grid, so a tile never sits on a
     * placeholder whose read the page no longer holds.
     */
    async _fillCharts(root, items) {
        await Promise.all(items.map((i) => this._fillChart(root, i)));
    },

    /**
     * One item's chart. Its holder carries aria-busy="true" and holds only the
     * skeleton from the moment its /data read goes out until that read answers,
     * and the answer — whatever it is — draws over the skeleton and clears the
     * busy mark. A failed read — neither a 503 nor a 422 — leaves the error
     * note in the placeholder: the sentence, the server's message as text when
     * the read carries one, and a Retry (data-testid "chart-retry") that
     * re-reads this item's series and no other item's; its click ends at the
     * button, the tile's drill-down never opens. An answer whose holder a
     * redraw replaced, or whose read a newer read of the same tile superseded,
     * is stale: it neither fills the tile nor clears its busy mark.
     * A request that breaks before it answers at all — a rejection rather
     * than a response — is a failed read too, so no tile keeps waiting on a
     * read that can no longer answer.
     */
    async _fillChart(root, item) {
        const holder = Array.from(root.querySelectorAll('[data-testid="chart"]'))
            .find((n) => n.getAttribute('data-id') === String(item.id));
        if (!holder) return;
        const read = {};
        holder._whChartRead = read;
        holder.innerHTML = Warehouse._chartSkeleton();
        holder.setAttribute('aria-busy', 'true');
        let res;
        try {
            // The read stands on the period bar's window: the bar's query
            // form, empty while the window is "All time".
            const qs = (typeof Period !== 'undefined' && typeof Period.queryString === 'function')
                ? Period.queryString()
                : '';
            res = await ApiClient.get(`/dashboard-items/${encodeURIComponent(item.id)}/data${qs}`);
        } catch (err) {
            res = { ok: false, error: (err && err.message) || 'Request failed' };
        }
        // An answer of a read this holder no longer waits for — a redraw took
        // the tile back, or a newer read of it is out — changes nothing here.
        if (!holder.isConnected || holder._whChartRead !== read) return;
        holder.removeAttribute('aria-busy');
        if (res.ok) {
            holder.innerHTML = Warehouse.renderChart(res.data || {});
        } else if (res.status === 503) {
            holder.innerHTML = Warehouse._chartNote('Live data is off for this environment.');
        } else if (res.status === 422) {
            holder.innerHTML = Warehouse._chartNote(Warehouse._errText(res, 'Not chartable.'));
        } else {
            const message = Warehouse._errText(res, '');
            holder.innerHTML = Warehouse._chartNote(
                message ? `Could not load data. ${message}` : 'Could not load data.',
                true
            ) + '<button type="button" class="btn btn-sm" data-testid="chart-retry">Retry</button>';
            holder.querySelector('[data-testid="chart-retry"]').addEventListener('click', (e) => {
                e.stopPropagation();
                this._fillChart(root, item);
            });
        }
    },

    /** Best-effort human text out of an ApiClient failure without assuming its error shape. */
    _errText(res, fallback) {
        const e = res && res.error;
        if (typeof e === 'string' && e) return e;
        if (e && typeof e.detail === 'string') return e.detail;
        if (e && typeof e.message === 'string') return e.message;
        return fallback;
    },

    // ---- pure render helpers (data -> HTML) ---------------------------------

    /** True only when the signed-in user is known and is not an admin. */
    _isKnownNonAdmin() {
        try {
            return typeof Auth !== 'undefined' && Auth
                && typeof Auth.isAuthenticated === 'function'
                && typeof Auth.isAdmin === 'function'
                && Auth.isAuthenticated() && !Auth.isAdmin();
        } catch {
            return false;
        }
    },

    /** The suggestions section is on screen when the shell has not hidden it. */
    _suggestionsVisible() {
        const section = document.querySelector('section.wh-panel[data-panel="suggestions"]');
        return !!section && !section.hidden;
    },

    /** Read the dataset and source names for suggestion origins, at once
     *  when the list is on screen, else when it next comes there. */
    _requestOriginLoad() {
        if (this._suggestionsVisible()) {
            this._loadSuggestionOrigins();
        } else {
            this._originPending = true;
        }
    },

    /** Read /datasets and /sources in their own reads: the list never
     *  waits for them, and each answer re-renders the rows it fills.
     *  An answer to a read a newer read of the same kind superseded
     *  changes nothing. */
    _loadSuggestionOrigins() {
        this._originPending = false;
        this._originStarted = true;
        const dsGeneration = (this._datasetsGeneration = (this._datasetsGeneration || 0) + 1);
        const srcGeneration = (this._sourcesGeneration = (this._sourcesGeneration || 0) + 1);
        Promise.resolve(ApiClient.get('/datasets'))
            .catch(() => ({ ok: false }))
            .then((res) => {
                if (dsGeneration !== this._datasetsGeneration) return;
                this._datasetsById = (res && res.ok && Array.isArray(res.data))
                    ? Warehouse._originDatasetMap(res.data)
                    : {};
                if (this._suggestionsLoaded) this._renderInbox();
            });
        Promise.resolve(ApiClient.get('/sources'))
            .catch(() => ({ ok: false }))
            .then((res) => {
                if (srcGeneration !== this._sourcesGeneration) return;
                this._sourcesById = (res && res.ok && Array.isArray(res.data))
                    ? Warehouse._originSourceMap(res.data)
                    : {};
                if (this._suggestionsLoaded) this._renderInbox();
            });
    },

    _originName(value) {
        return typeof value === 'string' && value.trim() !== '' ? value : '';
    },

    _originDatasetMap(list) {
        const map = {};
        for (const d of Array.isArray(list) ? list : []) {
            if (!d || typeof d !== 'object' || d.id == null || d.id === '') continue;
            map[String(d.id)] = {
                name: Warehouse._originName(d.name),
                source_id: d.source_id == null ? null : d.source_id,
            };
        }
        return map;
    },

    _originSourceMap(list) {
        const map = {};
        for (const s of Array.isArray(list) ? list : []) {
            if (!s || typeof s !== 'object' || s.id == null || s.id === '') continue;
            map[String(s.id)] = { name: Warehouse._originName(s.name) };
        }
        return map;
    },

    /** The dataset and source names behind a suggestion, in that order,
     *  with a missing or unreadable name left out. */
    _originParts(s) {
        if (!s || s.dataset_id == null || s.dataset_id === '') return [];
        const ds = this._datasetsById && this._datasetsById[String(s.dataset_id)];
        if (!ds) return [];
        const parts = [];
        if (ds.name) parts.push(ds.name);
        if (ds.source_id != null && ds.source_id !== '') {
            const src = this._sourcesById && this._sourcesById[String(ds.source_id)];
            if (src && src.name) parts.push(src.name);
        }
        return parts;
    },

    /**
     * One compact inbox row: type, suggested item, aggregation, the
     * confidence chip and the Accept / Dismiss actions, on the same grid
     * columns as the sticky header. Every API value goes through
     * _esc/_attr — the row is never built from raw HTML.
     */
    renderSuggestionRow(s) {
        const conf = Warehouse._confidence(s.score);
        const origin = Warehouse._originParts(s).join(' · ');
        const actions = Warehouse._isKnownNonAdmin() ? '' :
            '<span class="wh-sug-actions">'
            + `<button type="button" class="btn btn-primary btn-sm" data-action="accept" data-id="${Warehouse._attr(s.id)}">Accept</button>`
            + `<button type="button" class="btn btn-secondary btn-sm" data-action="dismiss" data-id="${Warehouse._attr(s.id)}">Dismiss</button>`
            + '</span>';
        return `<div class="wh-sug-row" data-testid="suggestion" data-id="${Warehouse._attr(s.id)}">
      <span class="wh-sug-type">${Warehouse._esc(Warehouse._chartLabel(s.item_type))}</span>
      <span class="wh-sug-item"><span class="wh-sug-title">${Warehouse._esc(s.title || s.name || '')}</span><span class="wh-sug-origin" data-testid="suggestion-origin">${Warehouse._esc(origin)}</span></span>
      <span class="wh-sug-agg">${Warehouse._esc(s.aggregation || '')}</span>
      <span class="wh-conf ${conf.cls}" data-testid="confidence" title="score ${conf.value}">${conf.label}</span>
      ${actions}
    </div>`;
    },

    /** The sticky column header: ONE element holding the column labels, in column order. */
    _inboxHead() {
        const head = '<div class="wh-inbox-head" data-testid="inbox-header">'
            + '<span class="wh-inbox-col">Type</span>'
            + '<span class="wh-inbox-col">Suggested item</span>'
            + '<span class="wh-inbox-col">Aggregation</span>'
            + '<span class="wh-inbox-col">Confidence</span>';
        return head + (Warehouse._isKnownNonAdmin() ? '' : '<span class="wh-inbox-col">Actions</span>') + '</div>';
    },

    /** The nothing-to-review empty state: the centred heading and the
     * sentence that says how an item gets here — and, for an admin only,
     * the link into the Data sources tool. */
    _inboxEmpty() {
        const isAdmin = typeof Auth !== 'undefined' && Auth.isAdmin();
        const copy = isAdmin
            ? 'Discover a data source to get suggested dashboard items.'
            : 'Suggested dashboard items appear here once an admin discovers a data source.';
        const link = isAdmin
            ? '<a class="btn btn-primary" data-testid="open-sources" href="studio.html?panel=sources">Open Data sources</a>'
            : '';
        return '<div class="wh-sug-empty" data-testid="inbox-empty">'
            + '<span class="wh-sug-empty-eyebrow">No pending suggestions</span>'
            + '<h3 class="wh-sug-empty-title">No suggestions to review</h3>'
            + '<p class="wh-sug-empty-copy">' + copy + '</p>'
            + link
            + '</div>';
    },

    /** The one element a list's skeleton sits in: bars only, so it carries
     * no text, and aria-hidden while it stands in for the list. */
    _skeletonShell(name, cls, bars) {
        return '<div class="' + cls + '" data-testid="' + name + '-loading" aria-hidden="true">'
            + bars + '</div>';
    },

    /** The dashboards skeleton: one card of bars, the shape the grid fills
     * with dashboard cards. */
    _dashboardsSkeleton() {
        return Warehouse._skeletonShell('dashboards', 'wh-skel-card',
            '<div class="wh-skel wh-skel-short"></div>'
            + '<div class="wh-skel"></div>'
            + '<div class="wh-skel wh-skel-wide"></div>');
    },

    /** The chart skeleton a tile holds while its series is read: three bars
     * stacked where the chart will draw. */
    _chartSkeleton() {
        return Warehouse._skeletonShell('chart', 'wh-skel-list',
            '<div class="wh-skel"></div>'
            + '<div class="wh-skel wh-skel-wide"></div>'
            + '<div class="wh-skel wh-skel-short"></div>');
    },

    /** The suggestions skeleton: the inbox's column header over three rows
     * of bars, a bar per column, in the row layout. The header stands
     * beside the skeleton element, which holds bars only. */
    _suggestionsSkeleton() {
        const bar = '<div class="wh-skel"></div>';
        const columns = Warehouse._isKnownNonAdmin() ? 4 : 5;
        const row = '<div class="wh-skel-row">' + bar.repeat(columns) + '</div>';
        return Warehouse._inboxHead()
            + Warehouse._skeletonShell('suggestions', 'wh-skel-rows', row + row + row);
    },

    /** The PII skeleton: two dataset groups of bars, each a group header
     * bar with two rows of bars under it. */
    _piiSkeleton() {
        const head = '<div class="wh-skel-group-head">'
            + '<div class="wh-skel wh-skel-short"></div>'
            + '<div class="wh-skel wh-skel-short"></div>'
            + '</div>';
        const row = '<div class="wh-skel-pii-row">'
            + '<div class="wh-skel"></div>'
            + '<div class="wh-skel wh-skel-short"></div>'
            + '<div class="wh-skel wh-skel-short"></div>'
            + '</div>';
        const group = '<div class="wh-skel-group">' + head + row + row + '</div>';
        return Warehouse._skeletonShell('pii', 'wh-skel-groups', group + group);
    },

    /**
     * Render #inbox from the cached suggestions: the sticky column header,
     * then the rows for the active confidence filter and typed search
     * (highest confidence first),
     * or the matching empty state. Also updates the #inbox-count
     * badge, every chip's own count and its aria-pressed state.
     */
    _renderInbox() {
        const el = document.getElementById('inbox');
        if (!el) return;
        el.classList.toggle('wh-inbox-no-actions', Warehouse._isKnownNonAdmin());
        const focused = Warehouse._captureInboxFocus(el);
        const scrollTop = el.scrollTop;
        const total = Array.isArray(this._suggestions) ? this._suggestions : [];
        const filter = this._confidenceFilter || 'all';
        const tierOf = (s) => Warehouse._confidence(s.score).tier;
        const words = Warehouse._searchWords(this._searchQuery);
        const found = words.length ? total.filter((s) => Warehouse._matchesSearch(s, words)) : total;
        const counts = { all: found.length, high: 0, medium: 0, low: 0 };
        for (const s of found) counts[tierOf(s)] += 1;
        const visible = filter === 'all' ? found : found.filter((s) => tierOf(s) === filter);
        const badge = document.getElementById('inbox-count');
        if (badge) {
            badge.textContent = (words.length && found.length < total.length)
                ? `${found.length} of ${total.length}`
                : String(total.length);
        }
        for (const key of ['all', 'high', 'medium', 'low']) {
            const countEl = document.getElementById('filter-' + key + '-count');
            if (countEl) countEl.textContent = String(counts[key]);
        }
        Warehouse._syncFilterChips(filter);
        const body = visible.length
            ? visible.map((s) => Warehouse.renderSuggestionRow(s)).join('')
            : (words.length && !found.length
                ? '<div class="wh-sug-empty" data-testid="inbox-empty-search"><p class="wh-sug-empty-copy">No suggestion has these words in its item, dataset or source.</p><button type="button" class="btn" data-action="show-all">Show all</button></div>'
                : (found.length
                ? '<div class="wh-sug-empty" data-testid="inbox-empty-filter"><p class="wh-sug-empty-copy">No suggestions at this confidence.</p></div>'
                : Warehouse._inboxEmpty()));
        el.innerHTML = Warehouse._inboxHead() + body;
        el.scrollTop = scrollTop;
        Warehouse._restoreInboxFocus(el, focused, filter);
    },

    /** The typed words of a search, lower-cased and in typed order. */
    _searchWords(query) {
        return String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    },

    /** A row matches when every word appears in its title, dataset or source. */
    _matchesSearch(s, words) {
        if (!words || !words.length) return true;
        const haystack = [s.title || s.name || '', ...Warehouse._originParts(s)]
            .join(' ').toLowerCase();
        return words.every((w) => haystack.includes(w));
    },

    _syncFilterChips(filter) {
        for (const key of ['all', 'high', 'medium', 'low']) {
            const chip = document.querySelector('[data-testid="filter-' + key + '"]');
            if (chip) chip.setAttribute('aria-pressed', String(chip.getAttribute('data-filter') === filter));
        }
    },

    /** Remember a row button that holds the keyboard, if one does. */
    _captureInboxFocus(el) {
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        if (!active || !el.contains(active)) return null;
        const btn = active.closest ? active.closest('button[data-action]') : null;
        if (!btn) return null;
        const row = active.closest ? active.closest('[data-testid="suggestion"]') : null;
        if (!row) return null;
        const rows = Array.from(el.querySelectorAll('[data-testid="suggestion"]'));
        return {
            id: row.getAttribute('data-id'),
            action: btn.getAttribute('data-action'),
            index: rows.indexOf(row),
        };
    },

    /** Give the keyboard back to the same button of the same row, of
     *  the row now in its place, or of the last row; with no row left,
     *  to the pressed chip. Never scrolls for it. */
    _restoreInboxFocus(el, focused, filter) {
        if (!focused || !focused.action) return;
        const rows = Array.from(el.querySelectorAll('[data-testid="suggestion"]'));
        let target = rows.find((r) => r.getAttribute('data-id') === focused.id);
        if (!target && rows.length) {
            target = rows[Math.min(Math.max(focused.index, 0), rows.length - 1)];
        }
        if (target) {
            const btn = target.querySelector(`button[data-action="${focused.action}"]`);
            if (btn) { btn.focus({ preventScroll: true }); return; }
        }
        const chip = document.querySelector('[data-testid="filter-' + filter + '"]');
        if (chip) chip.focus({ preventScroll: true });
    },

    /** The suggestions' counts — the #inbox-count badge and the four
     * confidence chips' own counts — hold no number while the list is not on
     * screen; _renderInbox() refills them when it shows. */
    _clearSuggestionCounts() {
        const ids = ['inbox-count', 'filter-all-count', 'filter-high-count',
            'filter-medium-count', 'filter-low-count'];
        for (const id of ids) {
            const el = document.getElementById(id);
            if (el) el.textContent = '';
        }
    },

    /** A confidence chip narrows the list client-side: no request is sent. */
    _onFilterClick(e) {
        const chip = e.target.closest('.wh-filter-chip');
        if (!chip) return;
        const filter = chip.getAttribute('data-filter');
        if (!filter || filter === this._confidenceFilter) return;
        this._confidenceFilter = filter;
        if (!this._suggestionsLoaded) {
            Warehouse._syncFilterChips(filter);
            return;
        }
        this._renderInbox();
    },

    /** The search follows each key, client-side only; before a list
     *  has been read, or after a failed read, it only keeps the words. */
    _onSearchInput(e) {
        this._searchQuery = e.target.value;
        if (!this._suggestionsLoaded) return;
        this._renderInbox();
    },

    /** Clear the search, press "All" and put the keyboard in the search. */
    _showAll() {
        this._searchQuery = '';
        this._confidenceFilter = 'all';
        const search = document.getElementById('suggestions-search');
        if (search) search.value = '';
        this._renderInbox();
        if (search) search.focus({ preventScroll: true });
    },

    /**
     * While the shell shows the suggestions section, mark main.wh-main so
     * css/suggestions.css can lock the panel to the viewport height
     * (desktop): the document and the main .aidw-scroll region must not
     * scroll — only #inbox does. The shell toggles the section's hidden
     * attribute when switching tools; the observer follows it.
     */
    _bindSuggestionsFit() {
        const section = document.querySelector('section.wh-panel[data-panel="suggestions"]');
        if (!section) return;
        const main = section.closest ? section.closest('main.wh-main') : null;
        if (!main) return;
        const sync = () => {
            main.classList.toggle('suggestions-open', !section.hidden);
            if (!section.hidden && this._originPrimed
                && (this._originPending || !this._originStarted)) {
                this._loadSuggestionOrigins();
            }
        };
        sync();
        if (typeof MutationObserver === 'undefined') return;
        this._suggestionsFitObserver = new MutationObserver(sync);
        this._suggestionsFitObserver.observe(section, { attributes: true, attributeFilter: ['hidden'] });
    },

    /**
     * Coerce an API score to a finite number: finite numbers pass through,
     * numeric strings are parsed (a score that arrives as "0.9" sorts AND
     * tiers as 0.9 — the two can never disagree), and anything else —
     * missing, empty, non-numeric, control characters, NUL, Infinity/NaN —
     * reads 0.
     */
    _scoreNumber(score) {
        if (typeof score === 'number' && Number.isFinite(score)) return score;
        if (typeof score === 'string' && score.trim() !== '') {
            const n = Number(score);
            if (Number.isFinite(n)) return n;
        }
        return 0;
    },

    /** Map a suggestion score to a confidence chip. Profile-tier's re-scoring surfaces here: a
     * data-confirmed low-arity dimension reads High; a demoted near-unique field reads Low. */
    _confidence(score) {
        const v = Warehouse._scoreNumber(score);
        const value = v.toFixed(2);
        if (v >= 0.7) return { label: 'High', cls: 'wh-conf-high', tier: 'high', value };
        if (v >= 0.4) return { label: 'Medium', cls: 'wh-conf-med', tier: 'medium', value };
        return { label: 'Low', cls: 'wh-conf-low', tier: 'low', value };
    },

    /** The empty grid's state, in place of the line: the centred heading,
     * the sentence that says how a dashboard appears — and, for an admin
     * only, the link into the suggestions tool. */
    _dashboardsEmpty() {
        const isAdmin = typeof Auth !== 'undefined' && Auth.isAdmin();
        const copy = isAdmin
            ? 'A dashboard appears here once you accept a suggested item.'
            : 'Dashboards appear here once an admin accepts a suggested item.';
        const link = isAdmin
            ? '<a class="btn btn-primary" data-testid="dashboards-start" href="studio.html?panel=suggestions">Review suggestions</a>'
            : '';
        return '<div class="wh-empty-state" data-testid="notice">'
            + '<h3 class="wh-empty-state-title">No dashboards yet</h3>'
            + '<p class="wh-empty-state-copy">' + copy + '</p>'
            + link
            + '</div>';
    },

    /** A dashboard's empty tiles grid: the shared empty state in place of
     * the line — the centred heading, the sentence that says how a tile
     * gets on this dashboard, and, for an admin only, the link into the
     * suggestions tool. */
    _dashboardItemsEmpty(dashboard) {
        const isAdmin = typeof Auth !== 'undefined' && Auth.isAdmin();
        const copy = isAdmin
            ? 'Tiles appear here once you accept a suggested item for this dashboard.'
            : 'Tiles appear here once an admin accepts a suggested item for this dashboard.';
        const dashId = dashboard && dashboard.id != null ? dashboard.id : '';
        const link = isAdmin
            ? '<a class="btn btn-primary" data-testid="dashboard-items-start" href="studio.html?panel=suggestions&dashboard=' + Warehouse._attr(dashId) + '">Review suggestions</a>'
            : '';
        return '<div class="wh-empty-state" data-testid="dashboard-items-empty">'
            + '<h4 class="wh-empty-state-title">No tiles yet</h4>'
            + '<p class="wh-empty-state-copy">' + copy + '</p>'
            + link
            + '</div>';
    },

    renderDashboards(dashboards, items, layouts = []) {
        if (!dashboards.length) {
            return Warehouse._dashboardsEmpty();
        }
        const overlayIdx = {};
        for (const lo of layouts) {
            if (lo.dashboard_item_id && !overlayIdx[lo.dashboard_item_id]) {
                overlayIdx[lo.dashboard_item_id] = lo;
            }
        }
        const byDash = {};
        for (const it of items) {
            (byDash[it.dashboard_id] = byDash[it.dashboard_id] || []).push(it);
        }
        return dashboards.map((d) => {
            const C = (typeof d.grid_columns === 'number' && Number.isInteger(d.grid_columns) && d.grid_columns >= 1 && d.grid_columns <= 12) ? d.grid_columns : 12;
            const its = (byDash[d.id] || []).slice().sort(
                (a, b) => (a.position || 0) - (b.position || 0)
            );
            const body = its.length
                ? its.map((it) => {
                    const lo = overlayIdx[it.id];
                    let merged = Object.assign({}, it);
                    if (lo) {
                        ['grid_col_start', 'grid_col_span', 'grid_row_span'].forEach(k => {
                            if (typeof lo[k] === 'number' && Number.isInteger(lo[k]) && lo[k] >= 1) {
                                merged[k] = lo[k];
                            }
                        });
                    }
                    return Warehouse.renderDashboardItem(merged, C);
                }).join('')
                : Warehouse._dashboardItemsEmpty(d);
            // The header's controls stand with the dashboard, for an
            // admin only: the layout control where there are tiles to
            // arrange, and the Rename and Delete of the dashboard
            // itself (js/dashboard_manage.js acts on both).
            const isAdmin = typeof Auth !== 'undefined' && Auth.isAdmin();
            const arrangeBtn = (isAdmin && its.length)
                ? '<button type="button" class="btn btn-secondary wh-arrange-entry dash-head-btn" data-action="edit-layout" data-requires-role="admin" data-testid="arrange-tiles">Arrange tiles</button>'
                : '';
            const manageBtns = isAdmin
                ? '<button type="button" class="btn btn-secondary dash-head-btn" data-action="rename-dashboard" data-requires-role="admin" data-testid="rename-dashboard">Rename</button>'
                + '<button type="button" class="btn btn-danger dash-head-btn" data-action="delete-dashboard" data-requires-role="admin" data-testid="delete-dashboard">Delete</button>'
                : '';
            const headActions = (arrangeBtn || manageBtns)
                ? `<div class="dash-head-actions">${arrangeBtn}${manageBtns}</div>`
                : '';
            return `<div class="dashboard-card" data-testid="dashboard" data-id="${Warehouse._attr(d.id)}">
        <div class="dash-head">
          <h3>${Warehouse._esc(d.name || '')}</h3>${headActions}
        </div>
        <div class="wh-items" style="--wh-cols: ${C}">${body}</div>
      </div>`;
        }).join('');
    },

    renderDashboardItem(i, C) {
        const isPosInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1;
        // A width the tile was given stays; one it was not, a single figure
        // takes a quarter of the columns, any other type half — floored, at
        // least one.
        const W = isPosInt(i.grid_col_span)
            ? Math.min(C, Math.max(1, i.grid_col_span))
            : Math.max(1, Math.floor(C / (i.item_type === 'kpi' ? 4 : 2)));
        let S = 'auto';
        if (isPosInt(i.grid_col_start)) {
            const maxStart = C - W + 1;
            S = Math.min(maxStart, Math.max(1, i.grid_col_start));
        }
        const R = isPosInt(i.grid_row_span) ? Math.min(6, Math.max(1, i.grid_row_span)) : 1;
        // The placement rides in custom properties the tile's CSS consumes,
        // and grid-* never comes from inline styles, so the responsive
        // collapse (warehouse.css) can override every placement.
        const style = `--wh-span: ${W}`
            + (S === 'auto' ? '' : `; --wh-start: ${S}`)
            + (R === 1 ? '' : `; --wh-rows: ${R}`);
        // The tile says which of its sizes were chosen: a number where one
        // was, empty where it is automatic.
        return `<div class="wh-item" data-testid="dashboard-item" data-id="${Warehouse._attr(i.id)}" data-width="${isPosInt(i.grid_col_span) ? String(W) : ''}" data-height="${isPosInt(i.grid_row_span) ? String(R) : ''}" style="${style}">
      <span class="badge wh-chart">${Warehouse._esc(Warehouse._chartLabel(i.item_type))}</span>
      <button type="button" class="wh-title">${Warehouse._esc(i.title || i.name || '')}</button>
      <div class="wh-item-chart" data-testid="chart" data-id="${Warehouse._attr(i.id)}">${Warehouse._chartSkeleton()}</div>
    </div>`;
    },

    // ---- chart rendering (pure; SVG built in-house, values escaped/coerced) --

    /** Dispatch a /data payload to the item_type's renderer. A sampled series
     * can hold holes — a null entry where a sampled row carried neither a
     * label nor a value — and a hole is no point to draw: it is dropped and
     * the rest of the series renders. */
    renderChart(d) {
        const series = (Array.isArray(d.series) ? d.series : [])
            .filter((p) => p !== null && typeof p === 'object');
        if (!series.length) {
            // The note an answer without points says: the sentence its
            // own rows stand behind (Charts.emptyNote) over the
            // answer's caption — or the standing one, where the answer
            // holds none, where it stands alone.
            const note = (typeof Charts !== 'undefined' && typeof Charts.emptyNote === 'function')
                ? Charts.emptyNote(d)
                : null;
            return note !== null
                ? Warehouse._chartNote(note) + Warehouse._chartMeta(d, series)
                : Warehouse._chartNote('No data in the sample.');
        }
        const meta = Warehouse._chartMeta(d, series);
        if (d.item_type === 'bar' || d.item_type === 'pie') return Warehouse._renderBarItem(series, d, meta);
        if (d.item_type === 'kpi' || !d.dimension) return Warehouse.renderKpi(series[0], meta, d.comparison);
        if (d.item_type === 'line') return Warehouse._renderLineItem(series, meta);
        return Warehouse.renderValueList(series, meta);
    },

    /** A line item's chart: Charts.renderLine above the caption.  When no
     * point has a value there is nothing to draw: the note stands above
     * the caption instead, and no drawing at all. */
    _renderLineItem(series, meta) {
        if (typeof Charts === 'undefined') return Warehouse.renderValueList(series, meta);
        if (!series.some((p) => Charts._num(p ? p.value : null) !== null)) {
            return Warehouse._chartNote('No values to show.') + meta;
        }
        return Charts.renderLine(series) + meta;
    },

    /** A bar or pie item's tile chart: Charts.renderBars above the caption
     * — its series, 8 rows and the answer's buckets_total.  The tile's
     * heading says the title, so the chart does not repeat it. */
    _renderBarItem(series, d, meta) {
        if (typeof Charts === 'undefined') return Warehouse.renderValueList(series, meta);
        return Charts.renderBars(series, 8, d.buckets_total) + meta;
    },

    renderKpi(point, meta, comparison = null) {
        const p = (point && typeof point === 'object') ? point : {};
        // A null or missing value is the mean of no number: the figure
        // stands as its dash, and no delta stands on a figure that is
        // not one.
        const empty = p.value === null || p.value === undefined;
        const v = Number(p.value);
        // The figure's own character count stands in --fig-chars: the
        // tile sizes the figure to the smaller of its size and the size
        // at which that many characters fit the tile (warehouse.css).
        const figure = empty ? '—' : Warehouse._figure(Number.isFinite(v) ? v : 0);
        let html = `<div class="wh-kpi" data-testid="chart-kpi" style="--fig-chars: ${String(figure).length}">${Warehouse._esc(figure)}</div>`;
        if (!empty && typeof Period !== 'undefined' && typeof Period.formatComparison === 'function') {
            // The window's prior-period delta under the figure — no badge
            // while the answer carries no comparison to stand on.
            const fmt = Period.formatComparison(comparison, false);
            if (fmt) {
                html += `<div class="wh-kpi-compare wh-kpi-compare-${Warehouse._esc(fmt.direction)}" data-testid="chart-comparison">${Warehouse._esc(fmt.text)}</div>`;
            }
        }
        return `${html}${meta}`;
    },

    /** Fallback for table/unknown item types: a compact label -> value
     * list, its figures standing as the charts' figures. */
    renderValueList(series, meta) {
        const rows = series.map((p) =>
            `<div class="wh-chart-row"><span>${Warehouse._esc(Warehouse._trim(p.label, 32))}</span>`
            + `<span class="wh-chart-row-fig">${Warehouse._esc(Warehouse._figure(Number(p.value) || 0))}</span></div>`).join('');
        return `${rows}${meta}`;
    },

    /** The caption under a tile's chart: the answer's parts — what the
     * figures are, which rows they cover, how fresh they are — with a
     * " · " between them, each part in a span of its own and put in as
     * text, never as HTML.  A caption that needs a second line breaks
     * between its parts (css); a part of more than 32 characters
     * carries the wh-chart-meta-flows class and flows as inline text,
     * breaking at its spaces, while a shorter part stays in a box of
     * its own.  A page without the charts module falls back to the
     * legacy one-line caption. */
    _chartMeta(d, series) {
        if (typeof Charts !== 'undefined' && typeof Charts.caption === 'function') {
            const parts = Charts.caption(d);
            if (parts.length) {
                const spans = parts
                    .map((p) => `<span class="wh-chart-meta-part${p.length > 32 ? ' wh-chart-meta-flows' : ''}">${Warehouse._esc(p)}</span>`)
                    .join(' \u00b7 ');
                return `<div class="wh-chart-meta" data-testid="chart-meta">${spans}</div>`;
            }
        }
        const what = `${d.aggregation || ''}(${d.measure || 'rows'})${d.dimension ? ` by ${d.dimension}` : ''}`;
        const sampled = `${Number(d.sample_size) || 0} sampled rows`;
        const cap = d.truncated ? ` · top ${series.length} of ${Number(d.buckets_total) || 0}` : '';
        return `<div class="wh-chart-meta" data-testid="chart-meta">${Warehouse._esc(`${what} · ${sampled}${cap}`)}</div>`;
    },

    /** One figure as the charts' figures stand — whole values with
     * thousands separators — or the list's own form on a page without
     * the charts module. */
    _figure(v) {
        if (typeof Charts !== 'undefined' && typeof Charts._fmt === 'function') return Charts._fmt(v);
        return Warehouse._fmtNum(v);
    },

    _chartNote(msg, isError) {
        return `<span class="wh-chart-note${isError ? ' wh-err' : ''}" data-testid="chart-note">${Warehouse._esc(msg)}</span>`;
    },

    _fmtNum(v) {
        const n = Number(v);
        if (!Number.isFinite(n)) return '0';
        return Number.isInteger(n) ? String(n) : n.toFixed(2);
    },

    _trim(s, n) {
        const str = String(s == null ? '' : s);
        return str.length > n ? `${str.slice(0, n - 1)}…` : str;
    },

    // ---- actions ------------------------------------------------------------

    _onCardClick(e) {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        const id = btn.getAttribute('data-id');
        const action = btn.getAttribute('data-action');
        if (action === 'show-all') this._showAll();
        else if (action === 'accept') this.accept(id);
        else if (action === 'dismiss') this.dismiss(id);
    },

    async accept(id) {
        const key = String(id);
        if (!this._pendingDecisions) this._pendingDecisions = new Set();
        if (this._pendingDecisions.has(key)) return;
        this._pendingDecisions.add(key);
        try {
            await this._accept(id);
        } finally {
            this._pendingDecisions.delete(key);
        }
    },

    async _accept(id) {
        // The admin's selector (absent for everyone else) targets a
        // specific dashboard; its "Default dashboard" option, like its
        // absence, keeps the bare accept.
        const select = document.getElementById('accept-dashboard-select');
        const dashId = select && select.value !== '' ? String(select.value) : '';
        const dashName = dashId !== '' && select.selectedOptions.length > 0
            ? select.selectedOptions[0].textContent
            : '';
        const res = await ApiClient.post(
            dashId !== ''
                ? `/suggestions/${encodeURIComponent(id)}/accept?dashboard_id=${encodeURIComponent(dashId)}`
                : `/suggestions/${encodeURIComponent(id)}/accept`
        );
        if (res.ok) {
            this._removeSuggestion(id, dashId !== ''
                ? `Accepted — added to ${dashName}.`
                : 'Accepted — added to a dashboard.');
            if (dashId === '') await this._reloadTargetDashboards();
        } else {
            const reason = Warehouse._errText(res, '');
            this._toast(reason ? `Accept failed. ${reason}` : 'Accept failed.', true);
        }
    },

    async dismiss(id) {
        const key = String(id);
        if (!this._pendingDecisions) this._pendingDecisions = new Set();
        if (this._pendingDecisions.has(key)) return;
        this._pendingDecisions.add(key);
        try {
            await this._dismiss(id);
        } finally {
            this._pendingDecisions.delete(key);
        }
    },

    async _dismiss(id) {
        const res = await ApiClient.post(`/suggestions/${encodeURIComponent(id)}/dismiss`);
        if (res.ok) {
            this._removeSuggestion(id, 'Dismissed.');
        } else {
            const reason = Warehouse._errText(res, '');
            this._toast(reason ? `Dismiss failed. ${reason}` : 'Dismiss failed.', true);
        }
    },

    /**
     * Drop a suggestion after a successful accept/dismiss: the row leaves
     * the list, the badge and chip counts update, and #inbox keeps its
     * scroll position — no page reload, no re-fetch.
     */
    _removeSuggestion(id, toastMsg) {
        const el = document.getElementById('inbox');
        const scrollTop = el ? el.scrollTop : 0;
        if (Array.isArray(this._suggestions)) {
            this._suggestions = this._suggestions.filter((s) => s && String(s.id) !== String(id));
        }
        this._renderInbox();
        if (el) el.scrollTop = scrollTop;
        this._toast(toastMsg);
    },

    // ---- PII flags review ---------------------------------------------------

    /** The PII counts — the #pii-count badge and the category chips — hold no
     * number while the list is not on screen; _renderPii() refills them, the
     * chips included, when it shows. */
    _clearPiiCounts() {
        const badge = document.getElementById('pii-count');
        if (badge) badge.textContent = '';
        const chips = document.querySelector('[data-testid="pii-filters"]');
        if (chips) chips.innerHTML = '';
    },

    /**
     * Fetch pending PII flags (plus the dataset and field name maps) and render
     * the panel. Only 'flagged' rows are pending — confirmed/dismissed/stale
     * are decided. The list keeps its scroll position across the re-render:
     * acting on a visible row must not yank the list back to the top.
     */
    async loadPiiFlags() {
        const el = document.getElementById('pii-inbox');
        if (!el) return;
        el.setAttribute('aria-busy', 'true');
        if (!el.querySelector('[data-testid="pii-flag"]')) {
            this._clearPiiCounts();
            el.innerHTML = Warehouse._piiSkeleton();
        }
        const [fRes, dRes, dfRes] = await Promise.all([
            ApiClient.get('/pii-flags'),
            ApiClient.get('/datasets'),
            ApiClient.get('/discovered-fields'),
        ]);
        el.removeAttribute('aria-busy');
        if (!fRes.ok || !dRes.ok || !dfRes.ok) {
            this._clearPiiCounts();
            el.replaceChildren(this._buildListErrorNote(
                'pii',
                'Could not load PII flags.',
                [fRes, dRes, dfRes].filter((r) => !r.ok),
                () => { this.loadPiiFlags(); }
            ));
            return;
        }
        this._piiFlags = (fRes.data || []).filter((f) => f && f.status === 'flagged');
        const dsById = {};
        for (const d of dRes.data || []) dsById[d.id] = d.name;
        this._piiDs = dsById;
        const fieldById = {};
        for (const f of dfRes.data || []) fieldById[f.id] = f.name;
        this._piiFields = fieldById;
        this._renderPii();
    },

    /**
     * Render the whole PII panel from the cached pending flags: the #pii-count
     * badge (total pending), the category chips — All (default) first, then
     * one chip per category present among the pending flags, each with its
     * own count and aria-pressed state — and the dataset groups or the
     * matching empty state. A category that the active filter still points at
     * but has run out of flags keeps its (0-count) chip, so "No flags in this
     * category." stays reachable. The list keeps its scroll position.
     */
    _renderPii() {
        const el = document.getElementById('pii-inbox');
        if (!el) return;
        const all = Array.isArray(this._piiFlags) ? this._piiFlags : [];
        const filter = this._piiFilter || 'all';
        const categoryOf = (f) => Warehouse._piiFilterKey(f.category);
        const counts = { all: all.length };
        for (const f of all) counts[categoryOf(f)] = (counts[categoryOf(f)] || 0) + 1;
        const categories = Object.keys(counts).filter((c) => c !== 'all').sort();
        if (filter !== 'all' && !counts[filter]) categories.push(filter);
        const visible = filter === 'all' ? all : all.filter((f) => categoryOf(f) === filter);
        const badge = document.getElementById('pii-count');
        if (badge) badge.textContent = String(all.length);
        const chips = document.querySelector('[data-testid="pii-filters"]');
        if (chips) chips.innerHTML = this._piiChips(counts, categories, filter);
        const scrollTop = el.scrollTop;
        el.innerHTML = visible.length
            ? this.renderPiiGroups(visible, this._piiDs, this._piiFields)
            : (all.length
                ? '<div class="wh-pii-empty" data-testid="pii-empty-category"><p class="wh-pii-empty-copy">No flags in this category.</p></div>'
                : this._piiEmpty());
        el.scrollTop = scrollTop;
    },

    /** The category filter chips: All first, then one chip per category;
     * each shows its own count and carries its state via aria-pressed. */
    _piiChips(counts, categories, filter) {
        const chip = (key, label, count) => {
            const pressed = String(key === filter);
            return '<button type="button" class="wh-filter-chip wh-pii-chip" data-pii-filter="'
                + Warehouse._attr(key) + '" data-testid="pii-filter-' + Warehouse._attr(key)
                + '" aria-pressed="' + pressed + '">'
                + Warehouse._esc(label)
                + ' <span class="wh-filter-count" data-testid="pii-filter-' + Warehouse._attr(key)
                + '-count">' + String(count) + '</span></button>';
        };
        return [chip('all', 'All', counts.all || 0)]
            .concat(categories.map((c) => chip(c, Warehouse._piiCategory(c), counts[c] || 0)))
            .join('');
    },

    /**
     * Group pending flags by dataset: each dataset is a group — sticky header
     * with the dataset name and that dataset's pending count — whose compact
     * rows scroll under the header inside #pii-inbox. A group with no rows is
     * not rendered, so an emptied group disappears.
     */
    renderPiiGroups(flags, dsById, fieldById) {
        const byDs = {};
        for (const f of flags) {
            const key = f.dataset_id || '';
            (byDs[key] = byDs[key] || []).push(f);
        }
        return Object.keys(byDs).map((dsId) => {
            const name = (dsById && dsById[dsId]) || 'Unknown dataset';
            const rows = byDs[dsId]
                .map((f) => Warehouse.renderPiiRow(f, fieldById && fieldById[f.discovered_field_id]))
                .join('');
            return `<div class="wh-pii-group" data-testid="pii-group" data-id="${Warehouse._attr(dsId)}">
        <div class="wh-pii-group-head" data-testid="pii-group-head">
          <span class="wh-pii-group-name">${Warehouse._esc(name)}</span>
          <span class="badge wh-count wh-pii-group-count" data-testid="pii-group-count">${String(byDs[dsId].length)}</span>
        </div>
        <div class="wh-pii-group-rows">${rows}</div>
      </div>`;
        }).join('');
    },

    /** One compact flag row: the column name with the muted detection-tier /
     * rationale detail line under it, the category, and — before the Confirm /
     * Dismiss actions — the confidence chip. Every API value goes through
     * _esc/_attr (including the detail line's title) — the row is never built
     * from raw HTML. A flag with no tier and no rationale shows no detail
     * line; a flag without a category reads 'Uncategorised'. */
    renderPiiRow(f, fieldName) {
        const field = fieldName || f.discovered_field_id || '(unbound field)';
        const conf = Warehouse._confidence(f.confidence);
        const tier = String((f && f.detection_tier) || '').trim();
        const rationale = String((f && f.rationale) || '').trim();
        const detail = tier || rationale
            ? `<span class="wh-pii-detail" data-testid="pii-detail"${rationale
                ? ` title="${Warehouse._attr(rationale)}"`
                : ''}>${tier
                ? `<span class="wh-pii-tier" data-testid="pii-tier">${Warehouse._esc(tier)}</span>`
                : ''}${tier && rationale ? ' · ' : ''}${rationale
                ? `<span class="wh-pii-rationale" data-testid="pii-rationale">${Warehouse._esc(rationale)}</span>`
                : ''}</span>`
            : '';
        return `<div class="wh-pii-row" data-testid="pii-flag" data-id="${Warehouse._attr(f.id)}">
        <div class="wh-pii-main">
          <span class="wh-pii-field" data-testid="pii-field">${Warehouse._esc(field)}</span>
          ${detail}
        </div>
        <span class="wh-pii-category" data-testid="pii-category">${Warehouse._esc(Warehouse._piiCategory(f.category))}</span>
        <span class="wh-pii-actions">
          <span class="wh-conf ${conf.cls}" data-testid="pii-confidence" title="score ${conf.value}">${conf.label}</span>
          <button type="button" class="btn btn-primary btn-sm" data-action="pii-confirm" data-id="${Warehouse._attr(f.id)}">Confirm</button>
          <button type="button" class="btn btn-secondary btn-sm" data-action="pii-dismiss" data-id="${Warehouse._attr(f.id)}">Dismiss</button>
        </span>
      </div>`;
    },

    /** The nothing-pending empty state: the centred heading, the sentence
     * that says what will appear here — and, for an admin only, the link
     * into the Data sources tool. */
    _piiEmpty() {
        const isAdmin = typeof Auth !== 'undefined' && Auth.isAdmin();
        const link = isAdmin
            ? '<a class="btn btn-primary" data-testid="pii-open-sources" href="studio.html?panel=sources">Open Data sources</a>'
            : '';
        return '<div class="wh-pii-empty" data-testid="pii-empty">'
            + '<h3 class="wh-pii-empty-title">No PII flags to review</h3>'
            + '<p class="wh-pii-empty-copy">Flags appear here when discovery finds personal data in a source.</p>'
            + link
            + '</div>';
    },

    /** A category chip narrows the list client-side: no request is sent. */
    _onPiiFilterClick(e) {
        const chip = e.target.closest('.wh-pii-chip');
        if (!chip) return;
        const filter = chip.getAttribute('data-pii-filter');
        if (filter === null || filter === this._piiFilter) return;
        this._piiFilter = filter;
        this._renderPii();
    },

    /**
     * While the shell shows the PII section, mark main.wh-main so
     * css/pii.css can lock the panel to the viewport height (desktop):
     * the document and the main .aidw-scroll region must not scroll —
     * only #pii-inbox does. The shell toggles the section's hidden
     * attribute when switching tools; the observer follows it.
     */
    _bindPiiFit() {
        const section = document.querySelector('section.wh-panel[data-panel="pii"]');
        if (!section) return;
        const main = section.closest ? section.closest('main.wh-main') : null;
        if (!main) return;
        const sync = () => main.classList.toggle('pii-open', !section.hidden);
        sync();
        if (typeof MutationObserver === 'undefined') return;
        this._piiFitObserver = new MutationObserver(sync);
        this._piiFitObserver.observe(section, { attributes: true, attributeFilter: ['hidden'] });
    },

    /** The no-category chip's filter key: a plain, non-empty word. It must
     * survive the HTML attribute round trip intact — the click handler
     * matches the value read back from data-pii-filter against the
     * in-memory keys, and the parser rewrites a NUL (or any other
     * replacement-prone byte) into U+FFFD inside attribute values, so the
     * sentinel must be exactly what the DOM carries. It must not be 'all',
     * and a real category literally equal to it is an accepted cosmetic
     * collision (it then reads 'Uncategorised' like the rest). The chip
     * and the rows still read the human label (see _piiCategory). */
    _piiNoCategoryKey: 'pii-no-category',

    /** The chip's filter key for a category: the trimmed category when it
     * has one, or the non-empty sentinel when it is missing or
     * empty — no-category flags collect under one chip, a literal
     * 'uncategorised' category stays its own category, and no filter value
     * is ever the empty string. */
    _piiFilterKey(c) {
        const raw = String(c || '').trim();
        return raw === '' ? Warehouse._piiNoCategoryKey : raw;
    },

    /** The chip's and the row's label for a category: 'Uncategorised' for a
     * missing or empty one (or its sentinel key, which the chip list passes
     * as the category), the category with underscores read as spaces
     * otherwise — a literal 'uncategorised' category keeps its own label. */
    _piiCategory(c) {
        const raw = String(c || '').trim();
        if (raw === '' || c === Warehouse._piiNoCategoryKey) return 'Uncategorised';
        return raw.replace(/_/g, ' ');
    },

    _onPiiClick(e) {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        const id = btn.getAttribute('data-id');
        const action = btn.getAttribute('data-action');
        if (action === 'pii-confirm') this.confirmPii(id);
        else if (action === 'pii-dismiss') this.dismissPii(id);
    },

    async confirmPii(id) {
        const res = await ApiClient.post(`/pii-flags/${encodeURIComponent(id)}/confirm`);
        if (res.ok) {
            this._toast('Confirmed — this field is personal data.');
            await this.loadPiiFlags();
        } else {
            this._toast('Confirm failed.', true);
        }
    },

    async dismissPii(id) {
        const res = await ApiClient.post(`/pii-flags/${encodeURIComponent(id)}/dismiss`);
        if (res.ok) {
            this._toast('Dismissed — not personal data.');
            await this.loadPiiFlags();
        } else {
            this._toast('Dismiss failed.', true);
        }
    },

    // ---- small utilities ----------------------------------------------------

    _chartLabel(t) {
        const LABELS = { kpi: 'KPI', bar: 'Bar', line: 'Line', pie: 'Pie', table: 'Table' };
        const key = String(t || '');
        // Own-property lookup only: a prototype name ("constructor",
        // "toString", "__proto__"...) must fall through to the upper-cased
        // name, never resolve to a native function on Object.prototype.
        return Object.prototype.hasOwnProperty.call(LABELS, key)
            ? LABELS[key]
            : key.toUpperCase();
    },

    /** HTML-escape text for safe insertion into element content. */
    _esc(s) {
        return HtmlEscape.text(s);
    },

    /** Escape a value destined for a double-quoted HTML attribute. */
    _attr(s) {
        return this._esc(s);
    },

    /** The failed read's note for one list region: a .wh-empty.wh-err
     *  element (data-testid "<name>-error") holding the sentence the
     *  list shows now, the failed reads' message as text in its own
     *  element when one carries it — the first one in the order the
     *  reads were passed — and a Retry button (data-testid
     *  "<name>-retry") that runs the list's own load again.  The
     *  message is assigned as text, so a payload of markup renders
     *  literally instead of becoming elements. */
    _buildListErrorNote(name, sentence, failed, onRetry) {
        const note = document.createElement('div');
        note.className = 'wh-empty wh-err';
        note.dataset.testid = name + '-error';

        const sentenceEl = document.createElement('p');
        sentenceEl.textContent = sentence;
        note.appendChild(sentenceEl);

        const message = failed.map((res) => this._errText(res, '')).find((t) => t !== '') || '';
        if (message !== '') {
            const messageEl = document.createElement('p');
            messageEl.textContent = message;
            note.appendChild(messageEl);
        }

        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn';
        retry.dataset.testid = name + '-retry';
        retry.textContent = 'Retry';
        retry.addEventListener('click', () => { onRetry(); });
        note.appendChild(retry);
        return note;
    },

    _toast(msg, isError) {
        const el = document.getElementById('toast');
        if (!el) return;
        el.textContent = msg;
        el.hidden = false;
        el.classList.toggle('wh-err', !!isError);
        clearTimeout(this._toastTimer);
        this._toastTimer = setTimeout(() => { el.hidden = true; }, 2500);
    },
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { Warehouse };
}
