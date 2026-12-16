/**
 * Sources UI — register a data server and discover its schema (the missing front door).
 *
 * One panel, two halves:
 *   • Add form — labelled name + endpoint + OData version fields; submit chains
 *     the backend flow (POST /sources → /source-connections → /odata-service-configs
 *     → /sources/{id}/discover) with per-step failure reporting — each refused
 *     step toasts its label and the server's reason (ApiClient's error), and a
 *     create that answers with no source object is refused at the first step —
 *     then refreshes the whole app (the inbox and PII panels populate from
 *     discovery's side effects).
 *     A refused submit posts nothing: one alert directly after the form
 *     says what is wrong — which field is blank, or that the endpoint is
 *     not a web address — the refused fields carry the invalid mark
 *     pointing at it, and the focus lands on the first field needing a
 *     value (the endpoint when only its address is malformed); a value
 *     typed into a marked field lifts its marks, and the last one to lift
 *     takes the alert with it.  An accepted endpoint reaches the
 *     connection as typed, without its outer spaces.
 *     The form stays at the top of the tool; it is admin-only (data-requires-role)
 *     and leaves the DOM for a non-admin.
 *   • List — every registered source in ONE line: name, type badge, endpoint,
 *     dataset count, the newest discovery run's stamp (muted, red when the
 *     run failed; no cell when the source has no run), and — for an admin
 *     only — a Discover button at the row's right edge (idempotent
 *     server-side: reconcile, not duplicate).  Long names and endpoints cut
 *     with an ellipsis; the full text rides the element's title.
 *     The discovery status line (#src-status-<id>) shows under its row while it
 *     has text.  At desktop width the list scrolls in its own region under the
 *     form (css/sources.css) — the document and the main region do not scroll.
 *     While its reads are out the list is busy (aria-busy="true") and, with no
 *     source row on screen — nothing yet, the empty state or the error note —
 *     stands in for itself with skeleton rows: one aria-hidden element
 *     (data-testid "sources-loading", no text) of three .wh-skel bars, never a
 *     .src-row, which marks a source.  Rows already on screen (a re-read after
 *     a discovery or a new source) stay until the answer, and with them the
 *     list's scroll position.  #sources-count holds a number only for a list
 *     on screen.
 *     A read that fails fills the list with the error note: the sentence
 *     the list shows now, the server's message as text when the read
 *     carries one — a markup payload renders literally, never as
 *     elements — and a Retry that re-runs the list's own reads and no
 *     other list's.  A read that answers replaces the note.
 *
 * House conventions (mirrors warehouse.js): ApiClient only, pure render helpers,
 * everything escaped, toast feedback.  Admin-only controls are rendered
 * conditionally (never merely hidden) and carry data-requires-role="admin", so
 * no role-gated element survives for a non-admin.  Anonymous-auth servers only
 * in v1 — credentialed sources (auth_scheme/secret_ref) are a follow-up.
 */
const Sources = {
    async init() {
        // The page signs itself in the way the Warehouse does (Auth.init
        // plus the development token in development mode); only then is
        // the role read, and it is read once: an admin gets the submit
        // handler and its button on, a non-admin leaves the form to the
        // DOM.  The button comes on with the handler — it does not wait
        // for any other tool's reads.
        if (typeof Warehouse !== 'undefined' && typeof Warehouse._ensureAuth === 'function') {
            await Warehouse._ensureAuth();
        } else {
            await Auth.init();
        }
        const isAdmin = this._isAdmin();
        const form = document.getElementById('source-form');
        if (form) {
            if (!isAdmin) {
                form.remove();
                const submit = document.getElementById('src-submit');
                if (submit) submit.remove();
            } else {
                // The browser's validation UI must not speak for the form:
                // a blank submit, and an endpoint that is not a web
                // address, get the form's own one-line alert.
                form.noValidate = true;
                form.addEventListener('submit', (e) => this._onSubmit(e));
                form.addEventListener('input', (e) => this._onFieldInput(e));
                const submit = document.getElementById('src-submit');
                if (submit) submit.disabled = false;
            }
        }
        const list = document.getElementById('sources');
        if (list) list.addEventListener('click', (e) => this._onListClick(e));
        await this.refresh();
    },

    async refresh() {
        const el = document.getElementById('sources');
        if (!el) return;
        // Reads overlap (a Discover landing while a Retry is still out): the
        // newest read owns the list, so an answer to a read it superseded is
        // dropped — rendering it would show a stale list and clear the busy
        // mark the newer read put up.
        const read = (this._readSeq = (this._readSeq || 0) + 1);
        const superseded = () => this._readSeq !== read;
        // No source row on screen: the list stands in for itself with its
        // skeleton rows, and the count keeps no number until a list is on
        // screen to count.  Rows on screen stay as they are — the same
        // elements, so the list keeps its scroll position too — until the
        // answer replaces them.
        if (!el.querySelector('.src-row')) {
            el.innerHTML = this._skeletonRows();
            this._setCount('');
        }
        el.setAttribute('aria-busy', 'true');
        // The note is the sources read's own verdict: a refused read
        // fills the list the moment that read settles, while the three
        // reads that only feed the row cells keep running in the
        // background — a slow or hung one must not keep the note
        // from showing.
        const srcPromise = ApiClient.get('/sources');
        const cellsPromise = Promise.all([
            ApiClient.get('/source-connections'),
            ApiClient.get('/datasets'),
            ApiClient.get('/discovery-runs'),
        ]);
        const srcRes = await srcPromise;
        if (superseded()) return;
        if (!srcRes.ok) {
            el.removeAttribute('aria-busy');
            this._setCount('');
            el.innerHTML = this._loadErrorNote(srcRes);
            return;
        }
        const [connRes, dsRes, runsRes] = await cellsPromise;
        if (superseded()) return;
        el.removeAttribute('aria-busy');
        // A list endpoint answers an array of source objects; a payload of
        // any other shape (contract drift) — or a null entry in the array —
        // holds no source, so the count keeps a number and the empty notice
        // shows instead of the list rendering a fragment.
        const sources = Array.isArray(srcRes.data)
            ? srcRes.data.filter((s) => s && typeof s === 'object')
            : [];
        const conns = connRes.ok && Array.isArray(connRes.data) ? connRes.data : [];
        const datasets = dsRes.ok && Array.isArray(dsRes.data) ? dsRes.data : [];
        // A failed (or non-array) read degrades to "no runs": the list
        // renders exactly as before, with no last-discovery cell.
        const runs = runsRes.ok && Array.isArray(runsRes.data) ? runsRes.data : [];
        this._setCount(String(sources.length));
        el.innerHTML = sources.length
            ? sources.map((s) => this._sourceRow(s, conns, datasets, runs)).join('')
            : this._emptyState();
    },

    _sourceRow(s, conns, datasets, runs) {
        const esc = this._esc;
        const conn = conns.find((c) => c && c.source_id === s.id);
        const dsCount = datasets.filter((d) => d && d.source_id === s.id).length;
        const latestRun = this._latestRun(s.id, runs);
        const lastDiscovery = latestRun === null
            ? ''
            : this._lastDiscoveryCell(latestRun);
        const name = s.name || '(unnamed)';
        const endpoint = (conn && conn.endpoint) || 'no connection';
        // Admin-only control: for a non-admin the button is not rendered at
        // all (AC: query count 0, never a CSS-hidden element); for an admin
        // it carries the fail-closed marker.
        const discoverBtn = this._isAdmin()
            ? `<button class="btn btn-secondary src-discover" data-id="${esc(s.id)}"
                    data-requires-role="admin"
                    ${conn ? '' : 'disabled title="add a connection first"'}>Discover</button>`
            : '';
        // ONE line at desktop width: the two groups (.src-l1/.src-l2)
        // flatten into the line (css/sources.css), name and endpoint
        // ellipsize, Discover sits at the row's right edge.  At 900 px
        // and below each group takes its own line (two lines per row).
        return `
          <div class="src-row" data-id="${esc(s.id)}">
            <div class="src-line">
              <div class="src-l1">
                <strong class="src-name" title="${esc(name)}">${esc(name)}</strong>
                <span class="badge src-type">${esc(s.type || '?')}</span>
              </div>
              <div class="src-l2">
                <span class="src-endpoint" title="${esc(endpoint)}">${esc(endpoint)}</span>
                <span class="src-ds-count">${dsCount} dataset${dsCount === 1 ? '' : 's'}</span>
                ${lastDiscovery}
                ${discoverBtn}
              </div>
            </div>
            <div class="src-status" id="src-status-${esc(s.id)}"></div>
          </div>`;
    },

    /** The source's newest run: the greatest created_at, ties broken by
     *  the greatest id.  Non-object entries and other sources' runs are
     *  skipped. */
    _latestRun(sourceId, runs) {
        let latest = null;
        for (const run of runs) {
            if (!run || typeof run !== 'object' || run.source_id !== sourceId) continue;
            if (latest === null || this._runIsNewer(run, latest)) latest = run;
        }
        return latest;
    },

    _runIsNewer(a, b) {
        const aCreated = a.created_at == null ? '' : String(a.created_at);
        const bCreated = b.created_at == null ? '' : String(b.created_at);
        if (aCreated !== bCreated) return aCreated > bCreated;
        return this._idIsGreater(a.id, b.id);
    },

    /** Id tiebreak: ids ride the wire as strings (VARCHAR column), but
     *  integer ids must compare by value — string order puts "9" after
     *  "10".  BigInt keeps the order exact for any length of integer id;
     *  non-integer ids keep plain string order. */
    _idIsGreater(aId, bId) {
        const a = aId == null ? '' : String(aId);
        const b = bId == null ? '' : String(bId);
        if (/^-?\d+$/.test(a) && /^-?\d+$/.test(b)) return BigInt(a) > BigInt(b);
        return a > b;
    },

    /** The newest run's cell: after the dataset count, before the Discover
     *  button.  One muted stamp (the danger colour when the run failed),
     *  its full text in the title; all text and attributes escaped. */
    _lastDiscoveryCell(run) {
        const esc = this._esc;
        const status = run.status == null ? '' : String(run.status);
        const stamp = (typeof TimeFormat !== 'undefined' && TimeFormat !== null)
            ? TimeFormat.stamp(run.created_at)
            : (run.created_at == null ? '' : String(run.created_at));
        let text;
        let title;
        if (status === 'succeeded') {
            text = `discovered ${stamp}`;
            title = `Last discovery: succeeded, ${stamp}`;
        } else if (status === 'failed') {
            text = `discovery failed ${stamp}`;
            title = `Last discovery: failed, ${stamp}`;
        } else if (status === 'running') {
            text = `discovering since ${stamp}`;
            title = `Last discovery: running, ${stamp}`;
        } else {
            text = status ? `discovery ${status} ${stamp}` : `discovery ${stamp}`;
            title = status ? `Last discovery: ${status}, ${stamp}` : `Last discovery: ${stamp}`;
        }
        return `<span class="src-last-discovery" data-status="${esc(status)}" title="${esc(title)}">${esc(text)}</span>`;
    },

    /**
     * The form's one validation line, directly after #source-form:
     * created when absent and moved back into place when anything else
     * holds it, so a repeated submit reuses the line rather than
     * drawing a second.  Carries the alert role and the id the
     * fields' described-by point at.
     */
    _formErrorLine() {
        const form = document.getElementById('source-form');
        if (!form || !form.parentElement) return null;
        let line = form.parentElement.querySelector('[data-testid="source-form-error"]');
        if (!line) {
            line = document.createElement('div');
            line.setAttribute('data-testid', 'source-form-error');
            line.setAttribute('id', 'source-form-error');
            form.insertAdjacentElement('afterend', line);
        } else if (form.nextElementSibling !== line) {
            form.insertAdjacentElement('afterend', line);
        }
        line.setAttribute('role', 'alert');
        return line;
    },

    /**
     * The missing-fields alert: the fixed sentence in the form's line
     * for what is empty — both fields, the name alone or the endpoint
     * alone — the invalid mark and described-by on each missing field
     * pointing at the line's id, the marks off the field that holds a
     * value, and the focus in the first missing field.
     */
    _showFormError(nameEl, endpointEl, name, endpoint) {
        const line = this._formErrorLine();
        if (!line) return;
        line.textContent = (!name && !endpoint)
            ? 'Enter a source name and an endpoint URL.'
            : (!name ? 'Enter a source name.' : 'Enter an endpoint URL.');
        this._markField(nameEl, !name);
        this._markField(endpointEl, !endpoint);
        (name ? endpointEl : nameEl).focus();
    },

    /**
     * The endpoint that is not a web address: the form's line says so, the
     * endpoint alone carries the invalid mark and described-by — the name
     * holds a value, so it keeps neither — and the focus lands on the
     * endpoint.
     */
    _showEndpointAddressError(nameEl, endpointEl) {
        const line = this._formErrorLine();
        if (!line) return;
        line.textContent = 'Enter the endpoint URL as a web address that starts with https:// or http://.';
        this._markField(nameEl, false);
        this._markField(endpointEl, true);
        endpointEl.focus();
    },

    /** The invalid mark pointing at the form's alert line: on a refused
     *  field, off the fields it no longer concerns. */
    _markField(input, isInvalid) {
        if (!input) return;
        if (isInvalid) {
            input.setAttribute('aria-invalid', 'true');
            input.setAttribute('aria-describedby', 'source-form-error');
        } else {
            input.removeAttribute('aria-invalid');
            input.removeAttribute('aria-describedby');
        }
    },

    /**
     * The endpoint the form accepts: an absolute URL whose scheme is http
     * or https, in any case, and which has a host.  A bare host, a
     * relative or protocol-relative reference and any other scheme fail
     * here; the parsing is on the trimmed value.
     */
    _isWebAddress(endpoint) {
        let url;
        try {
            url = new URL(endpoint);
        } catch (err) {
            return false;
        }
        const scheme = url.protocol.toLowerCase();
        return (scheme === 'http:' || scheme === 'https:') && url.host !== '';
    },

    /** Remove the form's validation line, if it is there. */
    _removeFormError() {
        const form = document.getElementById('source-form');
        if (!form || !form.parentElement) return;
        const line = form.parentElement.querySelector('[data-testid="source-form-error"]');
        if (line) line.remove();
    },

    /**
     * The valid submit's clear: the form's validation line goes with
     * the post, and so do the fields' marks.
     */
    _clearFormError() {
        this._removeFormError();
        for (const id of ['src-name', 'src-endpoint']) {
            const input = document.getElementById(id);
            if (input) {
                input.removeAttribute('aria-invalid');
                input.removeAttribute('aria-describedby');
            }
        }
    },

    /**
     * A name or endpoint typed non-blank lifts that field's invalid
     * mark and described-by the moment it happens; when the last mark
     * is off, the form's alert line goes with it.  The clear is local
     * to the form and sends nothing.
     */
    _onFieldInput(event) {
        const input = event.target;
        if (!input || (input.id !== 'src-name' && input.id !== 'src-endpoint')) return;
        if (typeof input.value !== 'string' || input.value.trim() === '') return;
        input.removeAttribute('aria-invalid');
        input.removeAttribute('aria-describedby');
        const name = document.getElementById('src-name');
        const endpoint = document.getElementById('src-endpoint');
        const anyInvalid = (name && name.getAttribute('aria-invalid') === 'true') ||
            (endpoint && endpoint.getAttribute('aria-invalid') === 'true');
        if (!anyInvalid) this._removeFormError();
    },

    async _onSubmit(e) {
        e.preventDefault();
        const nameEl = document.getElementById('src-name');
        const endpointEl = document.getElementById('src-endpoint');
        if (!nameEl || !endpointEl) return;
        const name = nameEl.value.trim();
        const endpoint = endpointEl.value.trim();
        if (!name || !endpoint) {
            this._showFormError(nameEl, endpointEl, name, endpoint);
            return;
        }
        if (!this._isWebAddress(endpoint)) {
            this._showEndpointAddressError(nameEl, endpointEl);
            return;
        }
        this._clearFormError();
        const version = document.getElementById('src-version').value;
        const btn = document.getElementById('src-submit');
        const btnLabel = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = 'Adding…'; }
        try {
            const src = await ApiClient.post('/sources', { name, type: 'odata' });
            // A 2xx that carries no source object is a refused create: the
            // chain stops at the first step with its toast and posts no
            // connection.
            if (!src.ok || !src.data || src.data.id == null) return this._toastStep('Creating the source failed', src);
            const sid = src.data.id;
            const conn = await ApiClient.post('/source-connections', {
                name: `${name} connection`, source_id: sid, endpoint,
                protocol_version: version, verify_tls: true, timeout_seconds: 30,
            });
            if (!conn.ok) return this._toastStep('Saving the connection failed', conn);
            const cfg = await ApiClient.post('/odata-service-configs', {
                name: `${name} odata config`, source_id: sid,
                metadata_path: '/$metadata', supports_delta: false,
            });
            if (!cfg.ok) return this._toastStep('Saving the OData config failed', cfg);
            this._toast('Registered — discovering schema…');
            await this._discover(sid);
            e.target.reset();
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = btnLabel; }
            await this._refreshAll();
        }
    },

    async _onListClick(e) {
        // The empty state's start control: move the focus to the form's
        // name field, where the admin adds the first source.
        const start = e.target.closest('[data-testid="sources-start"]');
        if (start) {
            const name = document.getElementById('src-name');
            if (name) name.focus();
            return;
        }
        // The failed read's note: re-run the list's own reads — the
        // Studio's other lists keep what they show.
        const retry = e.target.closest('[data-testid="sources-retry"]');
        if (retry) {
            await this.refresh();
            return;
        }
        const btn = e.target.closest('.src-discover');
        if (!btn) return;
        btn.disabled = true;
        try {
            await this._discover(btn.getAttribute('data-id'));
        } finally {
            btn.disabled = false;
            await this._refreshAll();
        }
    },

    /** Run discovery and toast the outcome (dataset/field/suggestion counts). */
    async _discover(sourceId) {
        const status = document.getElementById(`src-status-${sourceId}`);
        if (status) status.textContent = 'Discovering… (calls the server live)';
        const res = await ApiClient.post(`/sources/${encodeURIComponent(sourceId)}/discover`);
        if (!res.ok) {
            if (status) status.textContent = '';
            return this._toast(this._stepMessage('Discovery failed', res).slice(0, 140), true);
        }
        const d = res.data || {};
        if (status) status.textContent = '';
        this._toast(`Discovered ${d.datasets_discovered ?? '?'} datasets / ` +
                    `${d.fields_discovered ?? '?'} fields — ` +
                    `${d.suggestions_created ?? 0} new suggestions, ` +
                    `${d.pii_flags_created ?? 0} PII flags.`);
    },

    /** Discovery populates suggestions + PII flags — refresh the sibling panels too. */
    async _refreshAll() {
        await this.refresh();
        if (typeof Warehouse !== 'undefined' && Warehouse.refresh) await Warehouse.refresh();
    },

    /**
     * The list's empty state, in place of the line: one .wh-empty-state
     * element (data-testid "sources-empty") holding the heading, the
     * role-aware sentence (an admin is told adding a source also finds
     * its datasets) and, for an admin only, the "Add a source" button
     * (data-testid "sources-start"), whose press moves the focus to the
     * form's name field.  The shared .wh-empty-state style centres it in
     * the region alone.
     */
    _emptyState() {
        const copy = this._isAdmin()
            ? 'Sources appear here as you add them above; adding one also finds its datasets.'
            : 'Sources appear here once an admin adds one.';
        const start = this._isAdmin()
            ? ' <button type="button" class="btn btn-secondary" data-testid="sources-start" data-requires-role="admin">Add a source</button>'
            : '';
        return '<div class="wh-empty-state" data-testid="sources-empty">'
            + '<h3 class="wh-empty-state-title">No sources yet</h3>'
            + '<p class="wh-empty-state-copy">' + copy + '</p>'
            + start
            + '</div>';
    },

    /**
     * The error notice.  The error colour is the risk token from
     * css/tokens.css applied through a class (css/sources.css) — never an
     * inline style.
     */
    _notice(text, isError) {
        const cls = isError ? 'wh-sub src-notice-error' : 'wh-sub';
        return `<p class="${cls}">${this._esc(text)}</p>`;
    },

    /**
     * The skeleton the list stands in for itself with while its reads are out
     * and it has no source row on screen: one aria-hidden element holding
     * three bars and no text, in the .wh-skel layout the other Studio lists
     * use (css/warehouse.css) — never a .src-row, which marks a source.
     */
    _skeletonRows() {
        return '<div class="wh-skel-list" data-testid="sources-loading" aria-hidden="true">'
            + '<div class="wh-skel"></div>'
            + '<div class="wh-skel wh-skel-short"></div>'
            + '<div class="wh-skel wh-skel-wide"></div>'
            + '</div>';
    },

    /**
     * #sources-count: a number only for a list on screen.  An empty count is
     * hidden (css/warehouse.css), so emptying it is how the badge leaves the
     * header while a read with no rows on screen is out and after a refusal.
     */
    _setCount(text) {
        const el = document.getElementById('sources-count');
        if (el) el.textContent = text;
    },

    /**
     * The failed read's note: the sentence the list shows now (the error
     * colour through the sentence's own class), the server's message as
     * text in a plain wh-sub paragraph — a markup payload renders
     * literally, never as elements — and a Retry that re-runs the
     * list's own reads and no other list's.
     */
    _loadErrorNote(res) {
        return `<div data-testid="sources-load-error">` +
            this._notice('Could not load sources.', true) +
            `<p class="wh-sub" data-testid="sources-error-message">${this._esc(this._loadErrorMessage(res))}</p>` +
            `<button type="button" class="btn" data-testid="sources-retry">Retry</button>` +
            `</div>`;
    },

    /** The read's server message — the ApiClient's error — or a stable
     *  fallback when the client carries none. */
    _loadErrorMessage(res) {
        const err = res && res.error;
        return (typeof err === 'string' && err !== '') ? err : 'The server did not say why.';
    },

    /** Fail-closed admin check (mirrors the other Studio panels). */
    _isAdmin() {
        try {
            return typeof Auth !== 'undefined' &&
                typeof Auth.isAdmin === 'function' &&
                Auth.isAdmin() === true;
        } catch (e) {
            return false;
        }
    },

    _esc(s) {
        return HtmlEscape.text(s);
    },

    /**
     * A refused step's toast text: the step's label and the server's
     * reason — ApiClient's error — when the client carries one, e.g.
     * `Saving the connection failed — <reason>`; with no reason the
     * label alone, `Saving the connection failed.`.
     */
    _stepMessage(what, res) {
        const reason = (res && res.error) ? String(res.error) : '';
        return reason ? `${what} — ${reason}` : `${what}.`;
    },

    /** Refused step: error-styled toast carrying the server's reason. */
    _toastStep(what, res) {
        return this._toast(this._stepMessage(what, res), true);
    },

    _toast(msg, isError) {
        const el = document.getElementById('toast');
        if (!el) return;
        el.textContent = msg;
        el.hidden = false;
        el.classList.toggle('wh-err', !!isError);
        clearTimeout(this._toastTimer);
        this._toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
    },
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { Sources };
}
