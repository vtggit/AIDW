/**
 * Warehouse UI — the schema-tier suggestion inbox + dashboards.
 *
 * Renders the two halves of the differentiator loop and wires the accept/dismiss actions:
 *   • Inbox     — GET /suggestions, show the 'suggested' ones with Accept / Dismiss buttons.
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
        const inbox = document.getElementById('inbox');
        if (inbox) inbox.addEventListener('click', (e) => this._onCardClick(e));
        const filters = document.querySelector('[data-testid="suggestions-filters"]');
        if (filters) filters.addEventListener('click', (e) => this._onFilterClick(e));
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
     * backend's auth mode). If still unauthenticated: dev-token in development mode; in production
     * (Keycloak) leave it to _renderAuth to show a Log in button that redirects to the IdP.
     */
    async _ensureAuth() {
        if (typeof Auth === 'undefined') return;
        await Auth.init();
        if (!Auth.isAuthenticated() && !Auth.isProductionAuth()) {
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
        await Promise.all([this.loadInbox(), this.loadDashboards(), this.loadPiiFlags()]);
    },

    async loadInbox() {
        const el = document.getElementById('inbox');
        if (!el) return;
        el.setAttribute('aria-busy', 'true');
        if (!el.querySelector('[data-testid="suggestion"]')) {
            this._clearSuggestionCounts();
            el.innerHTML = Warehouse._suggestionsSkeleton();
        }
        const res = await ApiClient.get('/suggestions');
        el.removeAttribute('aria-busy');
        if (!res.ok) {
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
        this._renderInbox();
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
        const dashboards = dRes.data || [];
        const items = iRes.data || [];
        const layouts = (lRes && lRes.ok ? (lRes.data || []) : []);
        el.innerHTML = this.renderDashboards(dashboards, items, layouts);
        Warehouse.bindLayoutEditor(el, dashboards, items, layouts);
        await this._fillCharts(el, items);
    },

    /**
     * Read every tile's chart series and fill its placeholder, item by item.
     * Runs after every render of the grid, layout redraws included, so a tile
     * never sits on a placeholder whose read the page no longer holds.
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
            res = await ApiClient.get(`/dashboard-items/${encodeURIComponent(item.id)}/data`);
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

    /**
     * One compact inbox row: type, suggested item, aggregation, the
     * confidence chip and the Accept / Dismiss actions, on the same grid
     * columns as the sticky header. Every API value goes through
     * _esc/_attr — the row is never built from raw HTML.
     */
    renderSuggestionRow(s) {
        const conf = Warehouse._confidence(s.score);
        return `<div class="wh-sug-row" data-testid="suggestion" data-id="${Warehouse._attr(s.id)}">
      <span class="wh-sug-type">${Warehouse._esc(Warehouse._chartLabel(s.item_type))}</span>
      <span class="wh-sug-title">${Warehouse._esc(s.title || s.name || '')}</span>
      <span class="wh-sug-agg">${Warehouse._esc(s.aggregation || '')}</span>
      <span class="wh-conf ${conf.cls}" data-testid="confidence" title="score ${conf.value}">${conf.label}</span>
      <span class="wh-sug-actions">
        <button type="button" class="btn btn-primary btn-sm" data-action="accept" data-id="${Warehouse._attr(s.id)}">Accept</button>
        <button type="button" class="btn btn-secondary btn-sm" data-action="dismiss" data-id="${Warehouse._attr(s.id)}">Dismiss</button>
      </span>
    </div>`;
    },

    /** The sticky column header: ONE element holding the five labels, in column order. */
    _inboxHead() {
        return '<div class="wh-inbox-head" data-testid="inbox-header">'
            + '<span class="wh-inbox-col">Type</span>'
            + '<span class="wh-inbox-col">Suggested item</span>'
            + '<span class="wh-inbox-col">Aggregation</span>'
            + '<span class="wh-inbox-col">Confidence</span>'
            + '<span class="wh-inbox-col">Actions</span>'
            + '</div>';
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
        const row = '<div class="wh-skel-row">' + bar + bar + bar + bar + bar + '</div>';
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
     * then the rows for the active confidence filter (highest confidence
     * first), or the matching empty state. Also updates the #inbox-count
     * badge, every chip's own count and its aria-pressed state.
     */
    _renderInbox() {
        const el = document.getElementById('inbox');
        if (!el) return;
        const all = Array.isArray(this._suggestions) ? this._suggestions : [];
        const filter = this._confidenceFilter || 'all';
        const tierOf = (s) => Warehouse._confidence(s.score).tier;
        const counts = { all: all.length, high: 0, medium: 0, low: 0 };
        for (const s of all) counts[tierOf(s)] += 1;
        const visible = filter === 'all' ? all : all.filter((s) => tierOf(s) === filter);
        const badge = document.getElementById('inbox-count');
        if (badge) badge.textContent = String(counts.all);
        for (const key of ['all', 'high', 'medium', 'low']) {
            const countEl = document.getElementById('filter-' + key + '-count');
            if (countEl) countEl.textContent = String(counts[key]);
            const chip = document.querySelector('[data-testid="filter-' + key + '"]');
            if (chip) chip.setAttribute('aria-pressed', String(chip.getAttribute('data-filter') === filter));
        }
        const body = visible.length
            ? visible.map((s) => Warehouse.renderSuggestionRow(s)).join('')
            : (counts.all
                ? '<div class="wh-sug-empty" data-testid="inbox-empty-filter"><p class="wh-sug-empty-copy">No suggestions at this confidence.</p></div>'
                : Warehouse._inboxEmpty());
        el.innerHTML = Warehouse._inboxHead() + body;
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
        this._renderInbox();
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
        const sync = () => main.classList.toggle('suggestions-open', !section.hidden);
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

    renderDashboards(dashboards, items, layouts = [], editingId = null) {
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
                    return Warehouse.renderDashboardItem(merged, C, editingId);
                }).join('')
                : '<div class="wh-empty">Empty</div>';
            return `<div class="dashboard-card" data-testid="dashboard" data-id="${Warehouse._attr(d.id)}">
        <h3>${Warehouse._esc(d.name || '')}</h3>
        <div class="wh-items" style="--wh-cols: ${C}">${body}</div>
      </div>`;
        }).join('');
    },

    renderDashboardItem(i, C, editingId = null) {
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
        const effStart = (S === 'auto') ? 1 : S;
        const isAdmin = typeof Auth !== 'undefined' && Auth.isAdmin();
        const editorHtml = (isAdmin && String(i.id) === String(editingId))
            ? `<div class="wh-layout-editor" data-requires-role="admin">
      <input type="number" data-testid="layout-col-start" min="1" max="${C}" value="${effStart}">
      <input type="number" data-testid="layout-col-span" min="1" max="${C}" value="${W}">
      <input type="number" data-testid="layout-row-span" min="1" max="6" value="${R}">
      <button type="button" class="btn btn-sm" data-action="save-layout">Save</button>
      <button type="button" class="btn btn-sm" data-action="cancel-layout">Cancel</button>
    </div>`
            : '';
        const editBtn = isAdmin ? `<button type="button" class="btn btn-sm" data-action="edit-layout" data-requires-role="admin">Edit layout</button>` : '';
        return `<div class="wh-item" data-testid="dashboard-item" data-id="${Warehouse._attr(i.id)}" style="${style}">
      <span class="badge wh-chart">${Warehouse._esc(Warehouse._chartLabel(i.item_type))}</span>
      <button type="button" class="wh-title">${Warehouse._esc(i.title || i.name || '')}</button>
      <div class="wh-item-chart" data-testid="chart" data-id="${Warehouse._attr(i.id)}">${Warehouse._chartSkeleton()}</div>
      ${editorHtml}
      ${editBtn}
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
        if (!series.length) return Warehouse._chartNote('No data in the sample.');
        const meta = Warehouse._chartMeta(d, series);
        if (d.item_type === 'bar' || d.item_type === 'pie') return Warehouse._renderBarItem(series, d, meta);
        if (d.item_type === 'kpi' || !d.dimension) return Warehouse.renderKpi(series[0], meta);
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

    renderKpi(point, meta) {
        const v = Number(point.value);
        return `<div class="wh-kpi" data-testid="chart-kpi">${Warehouse._esc(Warehouse._figure(Number.isFinite(v) ? v : 0))}</div>${meta}`;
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
     * between its parts (css), and inside a part only when that part
     * alone is wider than the tile.  A page without the charts module
     * falls back to the legacy one-line caption. */
    _chartMeta(d, series) {
        if (typeof Charts !== 'undefined' && typeof Charts.caption === 'function') {
            const parts = Charts.caption(d);
            if (parts.length) {
                const spans = parts
                    .map((p) => `<span class="wh-chart-meta-part">${Warehouse._esc(p)}</span>`)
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

    /** Draw the grid again for a layout edit — opening the editor, canceling
     * it, saving it or failing to — with every tile back on its skeleton, and
     * read every tile's series again, so a redraw never leaves a tile holding
     * a chart or a busy mark that no read of its own answers. */
    _renderLayoutGrid(container, dashboards, items, layouts, editingId) {
        container.innerHTML = Warehouse.renderDashboards(dashboards, items, layouts, editingId);
        return Warehouse._fillCharts(container, items);
    },

    bindLayoutEditor(container, dashboards, items, layouts) {
        // A refresh re-reads the grid's data and re-renders it without
        // re-binding; the one bound handler must always redraw from the
        // latest read, never the arrays it first closed over.
        container._layoutData = { dashboards, items, layouts };
        if (container._boundLayoutEditor) return;
        container._boundLayoutEditor = true;
        const handler = async (e) => {
            const { dashboards, items, layouts } = container._layoutData;
            const btn = e.target.closest('[data-action]');
            const inEditor = e.target.closest('.wh-layout-editor');
            if (btn) {
                const action = btn.getAttribute('data-action');
                if (['edit-layout', 'save-layout', 'cancel-layout'].includes(action)) {
                    e.stopPropagation();
                    if (action === 'edit-layout') {
                        await Warehouse._renderLayoutGrid(container, dashboards, items, layouts, btn.closest('.wh-item').dataset.id);
                    } else if (action === 'cancel-layout') {
                        await Warehouse._renderLayoutGrid(container, dashboards, items, layouts, null);
                    } else if (action === 'save-layout') {
                        const tileEl = btn.closest('.wh-item');
                        const itemId = tileEl.dataset.id;
                        const colStart = parseInt(tileEl.querySelector('[data-testid="layout-col-start"]').value, 10);
                        const colSpan = parseInt(tileEl.querySelector('[data-testid="layout-col-span"]').value, 10);
                        const rowSpan = parseInt(tileEl.querySelector('[data-testid="layout-row-span"]').value, 10);

                        const existingIdx = layouts.findIndex(l => l.dashboard_item_id === itemId);
                        let res;
                        if (existingIdx !== -1) {
                            const body = { grid_col_start: colStart, grid_col_span: colSpan, grid_row_span: rowSpan };
                            res = await ApiClient.put('/dashboard-item-layouts/' + layouts[existingIdx].id, body);
                            if (res.ok) {
                                layouts[existingIdx].grid_col_start = res.data.grid_col_start;
                                layouts[existingIdx].grid_col_span = res.data.grid_col_span;
                                layouts[existingIdx].grid_row_span = res.data.grid_row_span;
                                await Warehouse._renderLayoutGrid(container, dashboards, items, layouts, null);
                            } else {
                                await Warehouse._renderLayoutGrid(container, dashboards, items, layouts, itemId);
                            }
                        } else {
                            const itemObj = items.find(i => i.id === itemId);
                            const name = (itemObj && itemObj.title) || 'layout';
                            const body = { dashboard_item_id: itemId, name, grid_col_start: colStart, grid_col_span: colSpan, grid_row_span: rowSpan };
                            res = await ApiClient.post('/dashboard-item-layouts', body);
                            if (res.ok) {
                                layouts.unshift(res.data);
                                await Warehouse._renderLayoutGrid(container, dashboards, items, layouts, null);
                            } else {
                                await Warehouse._renderLayoutGrid(container, dashboards, items, layouts, itemId);
                            }
                        }
                    }
                }
            } else if (inEditor) {
                e.stopPropagation();
            }
        };
        container.addEventListener('click', handler, true);
    },

    // ---- actions ------------------------------------------------------------

    _onCardClick(e) {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        const id = btn.getAttribute('data-id');
        const action = btn.getAttribute('data-action');
        if (action === 'accept') this.accept(id);
        else if (action === 'dismiss') this.dismiss(id);
    },

    async accept(id) {
        const res = await ApiClient.post(`/suggestions/${encodeURIComponent(id)}/accept`);
        if (res.ok) {
            this._removeSuggestion(id, 'Accepted — added to a dashboard.');
        } else {
            this._toast('Accept failed.', true);
        }
    },

    async dismiss(id) {
        const res = await ApiClient.post(`/suggestions/${encodeURIComponent(id)}/dismiss`);
        if (res.ok) {
            this._removeSuggestion(id, 'Dismissed.');
        } else {
            this._toast('Dismiss failed.', true);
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
