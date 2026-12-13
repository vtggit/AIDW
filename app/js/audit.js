/**
 * Audit history — Studio panel (issue #754, refit by issue #816).
 *
 * Read-only admin panel over GET /api/audit (limit=100), through the
 * existing ApiClient (never fetch() directly).  For an admin it renders,
 * inside an element marked data-requires-role="admin":
 *   • a block element (data-testid="audit-filter-row") holding a select
 *     that lists "All entity types" plus the entity types of the first
 *     load; the chosen type stays a choice while it is shown.  Choosing
 *     a type asks the server for GET /api/audit?entity_type=<type>
 *     &limit=100 (the type URL-encoded) and shows the events that
 *     answer returns, newest first; choosing "All entity types" again
 *     asks for GET /api/audit?limit=100.  A count line in the filter
 *     row reads "1 event" for a single event, "N events" for any other
 *     number below 100, and "Latest 100 events" when the server
 *     returned exactly 100, so a capped list says it is capped.  While
 *     a request is out the select stays usable, and only the newest
 *     request's answer is shown: an answer for an older request
 *     changes nothing — it neither fills a region nor clears a busy
 *     mark (request-sequence guard — the request counter is never
 *     reset when the panel loads again, and the first load uses it
 *     too, so an answer to a request made before a reload is always
 *     dropped).
 *   • while a request is out its region is busy (aria-busy="true") —
 *     a load (the first load, its Retry, or init() running again)
 *     marks the section's body and a choice marks the table's region —
 *     and whatever the answer, the newest request's answer removes
 *     both marks.  While a load is out and no history is on screen
 *     (the administrators-only line, the empty line or the error
 *     note), the body holds only skeleton rows — one element
 *     (data-testid "audit-loading", aria-hidden) with three .wh-skel
 *     bars and no text; while a choice's read is out, the table's
 *     region holds the same skeleton in place of the previous
 *     choice's rows or note, the count line is emptied, and the
 *     filter row stays, so another choice can be made.  While a load
 *     is out and the history is on screen (the panel loading again),
 *     the body keeps it, its filter usable, until the answer.
 *   • after that block, in document order, the events table inside its
 *     own scroll region (css/audit.css): the header row stays in view at
 *     the top of the region while the rows scroll, and every row is one
 *     line — the Time cell does not wrap and the Entity id, Actor and
 *     Details cells are cut with an ellipsis whose title carries the
 *     full value (Details up to 2,000 characters)
 * of the events ordered newest first by timestamp — ISO strings and
 * numeric epoch values (seconds or milliseconds) compare chronologically
 * — with one row per event showing the time, action, entity type,
 * entity id, the actor's username (or actor_sub when there is none) and
 * the details as compact "key: value" pairs.  The time is rendered as a
 * deterministic UTC-formatted string ("YYYY-MM-DD HH:MM:SS UTC"), never
 * as the raw timestamp value.
 *
 * Security contract:
 *   • Every dynamic value is written with textContent (never innerHTML),
 *     so hostile field values render as inert text.
 *   • The actor's email is never read or rendered — only actor_username
 *     (falling back to actor_sub) is shown.
 *   • When the current user is not an admin, the section shows only
 *     "Audit history is available to administrators." and renders no
 *     element marked data-requires-role="admin".  The same fail-closed
 *     note is the section's static default, so a rejected/throwing
 *     Auth.init() (which never reaches this init) leaves the note in
 *     place as well.  In every fail-closed case no request to
 *     /api/audit is made.
 *   • With no events the section shows, in place of the line, the
 *     shared empty state: one .wh-empty-state element (data-testid
 *     "audit-empty") holding the h3.wh-empty-state-title "No audit
 *     events yet" and the p.wh-empty-state-copy's one sentence; for a
 *     chosen type whose answer is empty, the table's place instead
 *     holds that type's shared empty state (data-testid
 *     "audit-empty-choice"), the h3 "No events of this type" and the
 *     p.wh-empty-state-copy's one sentence, the filter row staying
 *     with its choice and the count line reading "0 events"; neither
 *     empty state holds anything to press.  A failed read shows a note
 *     (data-testid "audit-load-error") holding the
 *     sentence "Could not load audit history." in its own audit-note
 *     paragraph (data-testid "audit-error"), the server's message — the
 *     ApiClient's error, nothing when there is none — as text in a
 *     second audit-note paragraph (data-testid "audit-error-message"),
 *     and a Retry button (data-testid "audit-retry").  For a failed
 *     first load the note fills the section's body and its Retry loads
 *     the panel again (init()); for a failed filter read the note takes
 *     the table's place in the table's region, the count line is
 *     emptied, and the filter row stays, so another choice can be made,
 *     and its Retry reads the same choice again; once a read answers,
 *     the events replace the note and the answer refills the count line.
 *   • Nothing in this section changes data: it renders, it does not
 *     write (no forms, no mutation endpoints); its only button is the
 *     load-failure note's Retry, which re-runs the same read.
 */
'use strict';

const AuditView = {
    /** Fail-closed notice for non-admins and failed auth (AC-1). */
    ADMIN_ONLY_NOTE: 'Audit history is available to administrators.',
    ERROR_NOTE: 'Could not load audit history.',
    /** The shared empty state's heading and one sentence, for a list
     *  with no events at all. */
    EMPTY_STATE_TITLE: 'No audit events yet',
    EMPTY_STATE_COPY:
        'Changes to sources, pipelines, PII flags, retention policies and other settings appear here as people make them.',
    /** The shared empty state's heading and one sentence, for a chosen
     *  entity type whose answer is empty. */
    EMPTY_CHOICE_STATE_TITLE: 'No events of this type',
    EMPTY_CHOICE_STATE_COPY:
        'Choose another entity type above, or All entity types, to see other events.',
    ALL_TYPES_LABEL: 'All entity types',
    /** The page size every audit request asks for. */
    PAGE_SIZE: 100,
    /** "N events" reads "Latest 100 events" when the server returned
     *  exactly one page, so a capped list says it is capped. */
    CAPPED_COUNT: 'Latest 100 events',
    /** The Details cell's title carries the full details text, up to
     *  this many characters. */
    DETAILS_TITLE_LIMIT: 2000,

    // Panel state, set when the admin content renders:
    _knownTypes: [], // the entity types of the first load (the choices)
    _requestSeq: 0,  // the newest audit request's sequence number
    _select: null,
    _countEl: null,
    _tableWrap: null,
    _host: null,

    /** The panel section from studio.html, or null when absent. */
    _section() {
        return document.querySelector('[data-panel="audit"]');
    },

    /** True when the current user holds the admin role.  Never throws:
     *  a missing Auth or a throwing Auth.isAdmin() degrades to false,
     *  which keeps the fail-closed note and sends no request. */
    _isAdmin() {
        try {
            return (
                typeof Auth !== 'undefined' &&
                typeof Auth.isAdmin === 'function' &&
                Auth.isAdmin() === true
            );
        } catch (e) {
            return false;
        }
    },

    /** null/undefined -> '' so missing fields render empty instead of throwing. */
    _text(value) {
        if (value === null || value === undefined) return '';
        return String(value);
    },

    /**
     * Normalize a timestamp to milliseconds since the epoch so that ISO
     * strings and numeric epoch values compare chronologically.
     *
     * Numbers below 1e12 in magnitude are epoch seconds (1e12 seconds is
     * the year 33658); larger magnitudes are epoch milliseconds.  Strings
     * are parsed with Date.parse (ISO 8601), with purely numeric strings
     * routed through the same seconds/milliseconds rule.  Unparseable
     * values sort as oldest.
     */
    _timestampMillis(value) {
        const asEpochNumber = (n) => (Math.abs(n) < 1e12 ? n * 1000 : n);
        if (typeof value === 'number' && isFinite(value)) {
            return asEpochNumber(value);
        }
        if (typeof value === 'string') {
            const trimmed = value.trim();
            if (trimmed === '') return -Infinity;
            if (/^[+-]?\d+(\.\d+)?$/.test(trimmed)) {
                const n = Number(trimmed);
                return isFinite(n) ? asEpochNumber(n) : -Infinity;
            }
            const parsed = Date.parse(trimmed);
            return isNaN(parsed) ? -Infinity : parsed;
        }
        return -Infinity;
    },

    /**
     * Display form of a timestamp: deterministic UTC
     * "YYYY-MM-DD HH:MM:SS UTC".  ISO strings and numeric epoch values
     * format to the same human-readable moment; the raw value is never
     * shown.  Unparseable values fall back to the raw text so a hostile
     * timestamp still renders as inert text instead of an error.
     */
    _timeText(value) {
        const millis = this._timestampMillis(value);
        if (!isFinite(millis)) return this._text(value);
        const d = new Date(millis);
        if (isNaN(d.getTime())) return this._text(value);
        const pad = (n) => String(n).padStart(2, '0');
        return (
            d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) +
            ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()) +
            ' UTC'
        );
    },

    /**
     * Return a copy of the events ordered newest first by timestamp,
     * comparing ISO strings and numeric epoch values chronologically.
     * Events with equal or unparseable timestamps keep their original
     * relative order (stable).
     */
    _sortedNewestFirst(events) {
        const list = Array.isArray(events) ? events : [];
        const decorated = [];
        for (let i = 0; i < list.length; i++) {
            const event = list[i] && typeof list[i] === 'object' ? list[i] : {};
            decorated.push({ event, index: i, millis: this._timestampMillis(event.timestamp) });
        }
        decorated.sort((a, b) => {
            if (a.millis !== b.millis) return b.millis - a.millis;
            return a.index - b.index;
        });
        return decorated.map((d) => d.event);
    },

    /** The distinct entity types in first-seen (sorted) order. */
    _distinctEntityTypes(events) {
        const types = [];
        for (let i = 0; i < events.length; i++) {
            const record = events[i] && typeof events[i] === 'object' ? events[i] : {};
            const type = this._text(record.entity_type);
            if (type !== '' && types.indexOf(type) === -1) types.push(type);
        }
        return types;
    },

    /**
     * The count line's text: "1 event" for a single event, "N events"
     * for any other number below the page size, and "Latest 100
     * events" when the server returned exactly one page, so a capped
     * list says it is capped.
     */
    _countText(events) {
        const count = events.length;
        if (count === this.PAGE_SIZE) return this.CAPPED_COUNT;
        return count + (count === 1 ? ' event' : ' events');
    },

    /**
     * Actor cell text: the username, or actor_sub when there is no
     * username.  The actor's email is never read or shown.
     */
    _actorLabel(event) {
        const record = event && typeof event === 'object' ? event : {};
        const username = this._text(record.actor_username).trim();
        if (username !== '') return username;
        return this._text(record.actor_sub);
    },

    /** Details as compact "key: value" pairs joined by "; ". */
    _detailsText(event) {
        const details =
            event && typeof event === 'object' && event.details && typeof event.details === 'object'
                ? event.details
                : null;
        if (!details) return '';
        const pairs = [];
        for (const key of Object.keys(details)) {
            const value = details[key];
            let text;
            if (value === null || value === undefined) {
                text = '';
            } else if (typeof value === 'object') {
                try {
                    text = JSON.stringify(value);
                } catch (e) {
                    text = String(value);
                }
            } else {
                text = String(value);
            }
            pairs.push(key + ': ' + text);
        }
        return pairs.join('; ');
    },

    /** One <tr> per event.  Every value is written with textContent.
     *  The Entity id and Actor cells carry their whole value in their
     *  title, and the Details cell carries the full details text in
     *  its title (up to DETAILS_TITLE_LIMIT characters); the CSS cuts
     *  the visible text with an ellipsis so the row stays one line. */
    _renderRow(event) {
        const record = event && typeof event === 'object' ? event : {};
        // A third cell entry is the title: the Entity id and Actor
        // cells carry their whole value there (the CSS clips the
        // visible text, css/audit.css); the other cells carry none.
        const cells = [
            ['audit-time', this._timeText(record.timestamp)],
            ['audit-action', this._text(record.action)],
            ['audit-entity-type', this._text(record.entity_type)],
            ['audit-entity-id', this._text(record.entity_id), this._text(record.entity_id)],
            ['audit-actor', this._actorLabel(record), this._actorLabel(record)],
        ];
        const tr = document.createElement('tr');
        tr.setAttribute('data-testid', 'audit-row');
        for (let i = 0; i < cells.length; i++) {
            const td = document.createElement('td');
            td.setAttribute('data-testid', cells[i][0]);
            td.textContent = cells[i][1];
            if (cells[i][2] !== undefined) td.title = cells[i][2];
            tr.appendChild(td);
        }
        const detailsText = this._detailsText(record);
        const detailsTd = document.createElement('td');
        detailsTd.setAttribute('data-testid', 'audit-details');
        detailsTd.textContent = detailsText;
        detailsTd.title = detailsText.slice(0, this.DETAILS_TITLE_LIMIT);
        tr.appendChild(detailsTd);
        return tr;
    },

    /** The events table: a six-column header plus one row per event.
     *  Built entirely with createElement/textContent. */
    _renderTable(events) {
        const table = document.createElement('table');
        table.className = 'wh-audit-table';
        table.setAttribute('data-testid', 'audit-table');

        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        const headers = ['Time', 'Action', 'Entity type', 'Entity id', 'Actor', 'Details'];
        for (let i = 0; i < headers.length; i++) {
            const th = document.createElement('th');
            th.textContent = headers[i];
            headRow.appendChild(th);
        }
        thead.appendChild(headRow);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        for (let i = 0; i < events.length; i++) {
            tbody.appendChild(this._renderRow(events[i]));
        }
        table.appendChild(tbody);
        return table;
    },

    /** Rebuild the select's options: "All entity types" plus the
     *  first load's types; the chosen type stays a choice while it is
     *  shown. */
    _rebuildChoices(types, selected) {
        const select = this._select;
        select.textContent = '';
        const allOption = document.createElement('option');
        allOption.value = '';
        allOption.textContent = this.ALL_TYPES_LABEL;
        select.appendChild(allOption);
        for (let i = 0; i < types.length; i++) {
            const option = document.createElement('option');
            option.value = types[i];
            option.textContent = types[i];
            select.appendChild(option);
        }
        if (selected !== '' && types.indexOf(selected) === -1) {
            const option = document.createElement('option');
            option.value = selected;
            option.textContent = selected;
            select.appendChild(option);
        }
        select.value = selected;
    },

    /** Show one answer: for events the table (re)renders them newest
     *  first, for an empty answer the region's shared empty state
     *  takes the table's place — the "no events at all" state when the
     *  choice is "All entity types", the "no events of this type"
     *  state otherwise — the count line reads what is shown, and the
     *  select keeps its choices with the answer's choice selected. */
    _showEvents(selected, events) {
        this._rebuildChoices(this._knownTypes, selected);
        this._countEl.textContent = this._countText(events);
        this._tableWrap.textContent = '';
        if (events.length === 0) {
            this._tableWrap.appendChild(
                selected === ''
                    ? this._emptyState('audit-empty', this.EMPTY_STATE_TITLE, this.EMPTY_STATE_COPY)
                    : this._emptyState('audit-empty-choice', this.EMPTY_CHOICE_STATE_TITLE, this.EMPTY_CHOICE_STATE_COPY)
            );
            return;
        }
        this._tableWrap.appendChild(this._renderTable(events));
    },

    /** The failed read's note in place of the table, inside the table's
     *  region — the filter row above it stays (with the count line
     *  emptied, so the count says nothing while no events are shown),
     *  so another choice can be made; the note's Retry reads the same
     *  choice again, and the next answer refills the count line. */
    _showLoadErrorInTableRegion(selected, message) {
        this._countEl.textContent = '';
        this._tableWrap.textContent = '';
        this._tableWrap.appendChild(
            this._buildLoadErrorNote(message, () => this._loadEvents(selected))
        );
    },

    /** One shared empty state: a .wh-empty-state element (the given
     *  data-testid) holding an h3.wh-empty-state-title and a
     *  p.wh-empty-state-copy, styled by the shared empty state alone
     *  (css/warehouse.css) and centred in its region.  It holds
     *  nothing to press.  Built with createElement like the rest of
     *  the module. */
    _emptyState(testid, title, copy) {
        const empty = document.createElement('div');
        empty.className = 'wh-empty-state';
        empty.setAttribute('data-testid', testid);

        const heading = document.createElement('h3');
        heading.className = 'wh-empty-state-title';
        heading.textContent = title;
        empty.appendChild(heading);

        const sentence = document.createElement('p');
        sentence.className = 'wh-empty-state-copy';
        sentence.textContent = copy;
        empty.appendChild(sentence);
        return empty;
    },

    /** The skeleton rows while a read is out: one .wh-skel-list
     *  element (data-testid "audit-loading", aria-hidden) holding
     *  three .wh-skel bars and no text, so the region never empties
     *  and refills.  Built with createElement like the rest of the
     *  module; it carries no form control, button or link. */
    _skeleton() {
        const list = document.createElement('div');
        list.className = 'wh-skel-list';
        list.setAttribute('data-testid', 'audit-loading');
        list.setAttribute('aria-hidden', 'true');
        const bars = [
            'wh-skel',
            'wh-skel wh-skel-short',
            'wh-skel wh-skel-wide',
        ];
        for (let i = 0; i < bars.length; i++) {
            const bar = document.createElement('div');
            bar.className = bars[i];
            list.appendChild(bar);
        }
        return list;
    },

    /** Remove both busy marks — the section body's (a load is out)
     *  and the table's region's (a choice is out) — so the newest
     *  request's answer, whatever it is, leaves nothing busy. */
    _clearBusy() {
        if (this._host) this._host.removeAttribute('aria-busy');
        if (this._tableWrap) this._tableWrap.removeAttribute('aria-busy');
    },

    /**
     * Ask the server for the audit events of one choice.
     *
     * `selected` is '' for "All entity types" (GET /api/audit?limit=100)
     * or a type, URL-encoded, for GET /api/audit?entity_type=<type>
     * &limit=100.  While the read is out the table's region is busy,
     * holds the skeleton rows in place of the previous choice's rows
     * or note, and the count line is empty; the filter row stays, so
     * another choice can be made.  A request-sequence guard drops an
     * answer that is no longer the newest request's — it neither fills
     * the region nor clears a busy mark — and the newest request's
     * answer, whatever it is, removes both marks before it shows the
     * events or the failed read's note.
     */
    async _loadEvents(selected) {
        const seq = ++this._requestSeq;
        const query =
            selected === ''
                ? '/audit?limit=100'
                : '/audit?entity_type=' + encodeURIComponent(selected) + '&limit=100';

        // While the choice's read is out the table's region is busy:
        // in place of the previous choice's rows or note it holds the
        // skeleton rows, the count line is emptied, and the filter row
        // stays, so another choice can be made.
        this._tableWrap.setAttribute('aria-busy', 'true');
        this._countEl.textContent = '';
        this._tableWrap.textContent = '';
        this._tableWrap.appendChild(this._skeleton());

        let res;
        try {
            res = await ApiClient.get(query);
        } catch (e) {
            res = null;
        }
        if (seq !== this._requestSeq) return; // a superseded answer changes nothing
        this._clearBusy();
        if (res && res.ok && Array.isArray(res.data)) {
            this._showEvents(selected, this._sortedNewestFirst(res.data));
            return;
        }
        this._showLoadErrorInTableRegion(selected, res && res.error);
    },

    /**
     * The admin content: a data-requires-role="admin" wrapper holding
     * the filter row (block element with the entity-type select and the
     * count line) and, after it in document order, the events table in
     * its own scroll region.
     */
    _renderAdmin(events, types) {
        const wrapper = document.createElement('div');
        wrapper.className = 'audit-admin';
        wrapper.setAttribute('data-requires-role', 'admin');
        wrapper.setAttribute('data-testid', 'audit-admin');

        const filterRow = document.createElement('div');
        filterRow.className = 'audit-filter-row';
        filterRow.setAttribute('data-testid', 'audit-filter-row');
        const select = document.createElement('select');
        select.className = 'audit-entity-filter';
        select.setAttribute('data-testid', 'audit-entity-type-filter');
        const count = document.createElement('div');
        count.className = 'audit-count';
        count.setAttribute('data-testid', 'audit-count');
        count.textContent = this._countText(events);
        filterRow.appendChild(select);
        filterRow.appendChild(count);
        wrapper.appendChild(filterRow);

        const tableWrap = document.createElement('div');
        tableWrap.className = 'audit-table-wrap';
        tableWrap.setAttribute('data-testid', 'audit-table-wrap');
        tableWrap.appendChild(this._renderTable(events));
        wrapper.appendChild(tableWrap);

        this._select = select;
        this._countEl = count;
        this._tableWrap = tableWrap;
        this._rebuildChoices(types, '');
        select.addEventListener('change', () => this._loadEvents(select.value));

        return wrapper;
    },

    /** Replace the section body with a single note paragraph. */
    _setNote(host, testId, text) {
        host.textContent = '';
        const note = document.createElement('p');
        note.className = 'audit-note';
        note.setAttribute('data-testid', testId);
        note.textContent = text;
        host.appendChild(note);
    },

    /** The failed read's note (data-testid "audit-load-error"): the
     *  sentence in its own paragraph (class "audit-note", data-testid
     *  "audit-error"), the read's message — the ApiClient's error,
     *  nothing when there is none — as text in a second audit-note
     *  paragraph (data-testid "audit-error-message") when the read
     *  carries one, and a Retry button (data-testid "audit-retry") that
     *  runs `onRetry`.  The message is assigned as text, so a payload
     *  of markup renders literally instead of becoming elements. */
    _buildLoadErrorNote(message, onRetry) {
        const note = document.createElement('div');
        note.setAttribute('data-testid', 'audit-load-error');

        const sentence = document.createElement('p');
        sentence.className = 'audit-note';
        sentence.setAttribute('data-testid', 'audit-error');
        sentence.textContent = this.ERROR_NOTE;
        note.appendChild(sentence);

        const text = this._text(message);
        if (text !== '') {
            const messageEl = document.createElement('p');
            messageEl.className = 'audit-note';
            messageEl.setAttribute('data-testid', 'audit-error-message');
            messageEl.textContent = text;
            note.appendChild(messageEl);
        }

        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn';
        retry.setAttribute('data-testid', 'audit-retry');
        retry.textContent = 'Retry';
        retry.addEventListener('click', () => { onRetry(); });
        note.appendChild(retry);
        return note;
    },

    /**
     * Boot the panel.  Called from studio.html on Studio boot after
     * Auth.init(), like the other Studio modules; the failed first
     * load's Retry and a repeated call load the panel the same way.
     *
     * Non-admin (or a throwing Auth.isAdmin()): the section shows only
     * "Audit history is available to administrators." and renders no
     * element marked data-requires-role="admin"; no request is made.
     * Admin: fetches GET /api/audit?limit=100 through ApiClient —
     * while the load is out the section's body is busy, holds only the
     * skeleton rows with no history on screen, and keeps the history,
     * its filter usable, with it on screen — and then renders the
     * filter row + events table, the shared empty state in place of
     * the line for an empty list, or — on failure — the failed read's
     * note filling the section's body: the sentence, the server's
     * message when the read carries one, and a Retry that loads the
     * panel again.  Whatever the answer, the newest request's answer
     * removes both busy marks, and a superseded one clears none.
     */
    async init() {
        const section = this._section();
        if (!section) return;
        const host = section.querySelector('[data-testid="audit-body"]');
        if (!host) return;
        this._host = host;

        if (!this._isAdmin()) {
            this._setNote(host, 'audit-admin-only-note', this.ADMIN_ONLY_NOTE);
            return;
        }

        // The first load goes through the request counter like every
        // other request, and the counter is never reset when the panel
        // loads again: a late answer to an older first load — or to a
        // choice made before the reload — is dropped instead of
        // overwriting a newer choice's.
        const seq = ++this._requestSeq;

        // While the load is out the body is busy: with no history on
        // screen (the administrators-only line, the empty line or the
        // error note) it holds only the skeleton rows, and with the
        // history on screen (the panel loading again) it keeps it, its
        // filter usable, until the answer.
        host.setAttribute('aria-busy', 'true');
        if (!host.querySelector('[data-testid="audit-admin"]')) {
            host.textContent = '';
            host.appendChild(this._skeleton());
        }

        let res;
        try {
            res = await ApiClient.get('/audit?limit=100');
        } catch (e) {
            res = null;
        }
        if (seq !== this._requestSeq) return; // a superseded answer changes nothing
        this._clearBusy();

        if (res && res.ok && Array.isArray(res.data)) {
            if (res.data.length === 0) {
                // In place of the line: the shared empty state, which
                // holds nothing to press.
                host.textContent = '';
                host.appendChild(this._emptyState('audit-empty', this.EMPTY_STATE_TITLE, this.EMPTY_STATE_COPY));
                return;
            }
            const events = this._sortedNewestFirst(res.data);
            this._knownTypes = this._distinctEntityTypes(events);
            host.textContent = '';
            host.appendChild(this._renderAdmin(events, this._knownTypes));
            return;
        }

        // The note's Retry loads the panel again: init() re-asks the
        // server, and the answer's events (or the next failure's note)
        // replace the note.
        host.textContent = '';
        host.appendChild(this._buildLoadErrorNote(res && res.error, () => this.init()));
    },
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { AuditView };
}
