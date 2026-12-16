/**
 * Ingestion — Studio panel.
 *
 * Renders pipelines in a table (GET /api/pipelines) with each pipeline's
 * dataset name (GET /api/datasets; the dataset id when no dataset matches),
 * its change-capture pattern, its schedule and its enabled state.  When a
 * pipeline row is selected, the panel shows that pipeline's runs
 * (GET /api/runs?pipeline_id=<the selected id>, the id URL-encoded; the
 * client-side pipeline_id filter stays as a guard, newest started_at
 * first, runs without a started_at last).
 *
 * The runs stand in a table (a .wh-ingestion-table
 * .wh-ingestion-runs-table element, data-testid "ingestion-runs-table")
 * with the columns Status, Trigger, Started, Finished, Took, Read,
 * Written, Suppressed and Notes, one row per run in the order given.
 * Started and Finished read their stamp through TimeFormat (the
 * server's original value in the stamp's title); Took reads the time
 * between the start and the finish, and Read, Written and Suppressed
 * read their count with thousands separators; a missing or non-finite
 * numeric value reads an em dash.  A run's completeness notes stand in
 * its Notes cell, and a run with an error detail marks its row
 * has-error and puts the detail in a row of its own right after the
 * run's row.
 *
 * An empty list shows the shared empty state in place of the line: one
 * .wh-empty-state element (data-testid "<name>-empty") with a
 * h3.wh-empty-state-title and a p.wh-empty-state-copy whose one
 * sentence is role-aware — an admin is told how the rows are created,
 * anyone else that an admin does — and nothing to press; the shared
 * style alone styles it.
 *
 * A read that fails fills its region with a note (a .wh-empty.wh-err
 * element, data-testid "<name>-load-error") that holds the sentence in
 * its own element (the region's existing "<name>-error" test id and
 * text), the read's message as text in its own element when the read
 * carries one, and a Retry button (data-testid "<name>-retry").  The
 * Retry reissues only that read: the pipelines note's re-runs the
 * table's own load (the pipelines read), the runs note's re-reads the
 * runs of the pipeline whose read failed, and the selection stays on
 * it.  A read that answers replaces the note with its rows.
 *
 * While a read is out, its region is busy (aria-busy="true") and,
 * with no rows of its own on screen — nothing yet, the empty line or
 * the error note — holds a skeleton instead (a .wh-skel-list element,
 * data-testid "<name>-loading", aria-hidden, three .wh-skel bars, no
 * text); rows already on screen (a re-read after the toggle's or the
 * run-now's reload) stay until the answer.  The latest answer removes
 * the busy mark whatever it is; an answer a newer read superseded
 * changes nothing — it neither fills the region nor clears its busy
 * mark, its skeleton or its note.
 *
 * The rows are keyboard-operable: each is focusable (tabindex="0") and
 * Enter or Space on a focused row does what a click on it does — select
 * it and load its runs — with the key's own default action prevented, so
 * Space does not scroll.  A key pressed in a control inside the row
 * (Run now, the Enable/Disable toggle) is left to that control.  The
 * selected row carries aria-current="true" beside aria-selected="true"
 * and data-selected="true"; the row selected before loses all three,
 * and a table re-render re-applies them to the selected row.
 *
 * Admin-only controls (rendered only when Auth.isAdmin() is true):
 *   • "Run now" button per row (data-requires-role="admin").  Clicking it
 *     disables the button while the request is open and sends POST
 *     /api/pipelines/<id>/runs with no body.  The row then shows the
 *     outcome: a 201 shows "Run finished: <status>" with the returned
 *     run's status, a 202 shows "Run queued", a 503 shows "Ingest is not
 *     enabled on this server.", and any other failure shows the response's
 *     detail or "Could not start the run." when there is none.  After any
 *     outcome the button is enabled again, and the runs list reloads when
 *     this pipeline is the selected one.  Clicking it never changes the
 *     row selection.  In-flight ids are tracked on the module (not on the
 *     row), so a table re-render mid-request (the toggle's reload) keeps
 *     the button disabled, the outcome is applied to the row's live DOM
 *     once the request settles, and the row selection survives the
 *     re-render.
 *   • An Enable/Disable toggle in the row's Enabled/Disabled cell
 *     (data-requires-role="admin"), labelled "Disable" when the pipeline
 *     is enabled and "Enable" when it is not.  The label rides on the
 *     button's data-label/aria-label attributes (painted through a
 *     ::before rule) rather than on DOM text, so the cell's textContent
 *     stays exactly the "Enabled"/"Disabled" state word — the issue
 *     #692 proof pins that exact cell text, and the toggle shares the
 *     cell with the state word.  Clicking it sends PUT
 *     /api/pipelines/<id> with only {"is_enabled": <the opposite value>}
 *     and reloads the table; a failure shows "Could not update the
 *     pipeline." in the row — written to the row's live DOM, because
 *     the row is re-resolved after the request settles: a concurrent
 *     table reload (another row's toggle) may have replaced the row's
 *     nodes mid-request, and the element captured at click time is then
 *     detached.
 *
 * Non-admins see neither control: the Enabled/Disabled cell holds only
 * the plain text, and there is no Run now button.
 *
 * The run-now request goes through fetch() directly (headers mirror
 * ApiClient._headers()) because ApiClient's normalized success result
 * drops the HTTP status code the outcome mapping needs — the UI must tell
 * a 201 from a 202.  Every other request uses the shared ApiClient.
 * Every free-text value from the backend renders as inert text —
 * escaped before it is embedded in innerHTML, or assigned as text on
 * the failed-read note — so a hostile payload never becomes markup.
 * Null or missing fields render as empty text without raising.
 */
'use strict';

// The figure for a count that reads no number (null, a missing value
// or a non-finite numeric value).
const EM_DASH = '\u2014';

const Ingestion = {
    // Pipeline ids whose "Run now" request is currently open.  The flag
    // lives here, not on the row's DOM, because a table re-render
    // mid-request replaces the row's nodes: the renderer disables the
    // button for every in-flight id, and the handler re-applies the
    // outcome to the row's live DOM after the request settles.
    _runNowInFlight: new Set(),

    // ---- helpers -----------------------------------------------------------

    /** Escape a value for safe embedding in HTML (never inject raw strings). */
    _esc(value) {
        return HtmlEscape.text(value);
    },

    /** null/undefined -> '' so missing fields render empty instead of throwing. */
    _text(value) {
        if (value === null || value === undefined) return '';
        return String(value);
    },

    /** Figure for a count: a finite number reads with thousands
     *  separators (toLocaleString('en-US'), so 5000 reads "5,000");
     *  null, a missing value, or a non-finite numeric value (NaN,
     *  Infinity, -Infinity) reads an em dash; any other value reads
     *  as text.  Never throws. */
    _figure(value) {
        if (value === null || value === undefined) return EM_DASH;
        if (typeof value === 'number') {
            return Number.isFinite(value) ? value.toLocaleString('en-US') : EM_DASH;
        }
        return String(value);
    },

    /** Completeness notes for a run row: a "Stopped at the row cap:
     *  more rows to read" span when capped is exactly true, then a
     *  "Skipped (no key): N" span when rows_skipped_no_key is a whole
     *  number above 0; '' when neither applies. Never throws. */
    _completenessSpans(run) {
        let html = '';
        if (run !== null && typeof run === 'object') {
            if (run.capped === true) {
                html += '<span data-testid="ingestion-run-capped">'
                    + this._esc('Stopped at the row cap: more rows to read')
                    + '</span>';
            }
            const skipped = run.rows_skipped_no_key;
            if (typeof skipped === 'number' && Number.isInteger(skipped) && skipped > 0) {
                html += '<span data-testid="ingestion-run-skipped">'
                    + this._esc('Skipped (no key): ' + skipped)
                    + '</span>';
            }
        }
        return html;
    },

    /** Enabled/Disabled label for a truthy/falsy, boolean-ish is_enabled:
     *  true/1/"true"/"yes"/"1"/"enabled" -> Enabled; everything else
     *  (false, 0, null, missing, "false", ...) -> Disabled. Never throws. */
    _enabledLabel(value) {
        if (typeof value === 'boolean') return value ? 'Enabled' : 'Disabled';
        if (typeof value === 'number') return value !== 0 ? 'Enabled' : 'Disabled';
        if (typeof value === 'string') {
            const normalized = value.trim().toLowerCase();
            if (
                normalized === 'true' ||
                normalized === 'yes' ||
                normalized === '1' ||
                normalized === 'enabled'
            ) {
                return 'Enabled';
            }
        }
        return 'Disabled';
    },

    /** True when the current user is an admin; guards the row controls.
     *  Never throws when Auth is unavailable. */
    _isAdmin() {
        return (
            typeof Auth !== 'undefined' &&
            typeof Auth.isAdmin === 'function' &&
            Auth.isAdmin()
        );
    },

    /** The response's `detail` as display text: a non-empty string passes
     *  through, an array of {msg} entries joins with '; ' (mirroring
     *  ApiClient._parseErrorResponse); anything else -> ''.  Never throws. */
    _detailText(body) {
        if (!body || typeof body !== 'object') return '';
        const detail = body.detail;
        if (typeof detail === 'string') return detail.trim();
        if (Array.isArray(detail)) {
            const parts = [];
            for (let i = 0; i < detail.length; i++) {
                const entry = detail[i];
                if (
                    entry &&
                    typeof entry === 'object' &&
                    entry.msg !== null &&
                    entry.msg !== undefined
                ) {
                    const part = String(entry.msg).trim();
                    if (part !== '') parts.push(part);
                }
            }
            return parts.join('; ');
        }
        return '';
    },

    /** Row outcome text for a run-now result (see the module header for the
     *  full mapping).  Never throws on odd results. */
    _runNowOutcome(result) {
        const res = result || {};
        if (res.ok) {
            if (res.status === 202) return 'Run queued';
            const data = res.data && typeof res.data === 'object' ? res.data : {};
            const runStatus =
                data.status === null || data.status === undefined
                    ? 'unknown'
                    : String(data.status);
            return 'Run finished: ' + runStatus;
        }
        if (res.status === 503) return 'Ingest is not enabled on this server.';
        const detail = this._detailText(res.body);
        return detail !== '' ? detail : 'Could not start the run.';
    },

    /** The failed read's note for one region: a .wh-empty.wh-err
     *  element (data-testid "<name>-load-error") holding the sentence
     *  in its own element (the region's existing "<name>-error" test
     *  id and text), the read's message as text in its own element
     *  when the read carries one, and a Retry button
     *  (data-testid "<name>-retry") that reissues only that read.
     *  The message is assigned as text, so a payload of markup renders
     *  literally instead of becoming elements. */
    _buildLoadErrorNote(name, sentence, message, onRetry) {
        const note = document.createElement('div');
        note.className = 'wh-empty wh-err';
        note.dataset.testid = name + '-load-error';

        const sentenceEl = document.createElement('p');
        sentenceEl.dataset.testid = name + '-error';
        sentenceEl.textContent = sentence;
        note.appendChild(sentenceEl);

        const text = this._text(message);
        if (text !== '') {
            const messageEl = document.createElement('p');
            messageEl.dataset.testid = name + '-error-message';
            messageEl.textContent = text;
            note.appendChild(messageEl);
        }

        const retry = document.createElement('button');
        retry.type = 'button';
        retry.dataset.testid = name + '-retry';
        retry.textContent = 'Retry';
        retry.addEventListener('click', () => {
            onRetry();
        });
        note.appendChild(retry);
        return note;
    },

    /** The region's skeleton while its read is out and no rows of its
     *  own are on screen: one .wh-skel-list element (data-testid
     *  "<name>-loading", aria-hidden) holding three .wh-skel bars and
     *  no text, so the region never empties and refills. */
    _skeletonRows(name) {
        return '<div class="wh-skel-list" data-testid="' + name + '-loading" aria-hidden="true">'
            + '<div class="wh-skel"></div>'
            + '<div class="wh-skel wh-skel-short"></div>'
            + '<div class="wh-skel wh-skel-wide"></div>'
            + '</div>';
    },

    /** The empty list's state: one .wh-empty-state element (the given
     *  data-testid) holding an h3.wh-empty-state-title and a
     *  p.wh-empty-state-copy, styled by the shared empty state alone,
     *  and nothing to press. */
    _emptyState(testid, title, copy) {
        return '<div class="wh-empty-state" data-testid="' + testid + '">'
            + '<h3 class="wh-empty-state-title">' + this._esc(title) + '</h3>'
            + '<p class="wh-empty-state-copy">' + this._esc(copy) + '</p>'
            + '</div>';
    },

    /**
     * POST /api/pipelines/<id>/runs with no body, through fetch() directly
     * so the response status code survives (ApiClient drops it on success).
     * Headers mirror ApiClient._headers().  Resolves with
     * { ok, status, data, body } and never throws — a network failure
     * resolves with ok:false, status:0.
     */
    async _postRunNow(pipelineId) {
        const url =
            ApiClient.BASE_URL +
            '/pipelines/' +
            encodeURIComponent(pipelineId) +
            '/runs';
        const headers = { 'Content-Type': 'application/json' };
        const authHeader = Auth.getAuthorizationHeader();
        if (authHeader) headers['Authorization'] = authHeader;
        let response;
        try {
            response = await fetch(url, { method: 'POST', headers });
        } catch (e) {
            return { ok: false, status: 0, data: null, body: null };
        }
        let body = null;
        try {
            const text = await response.text();
            if (text !== '') {
                const parsed = JSON.parse(text);
                body = parsed && typeof parsed === 'object' ? parsed : null;
            }
        } catch (_) {
            body = null; // non-JSON error body: nothing to display
        }
        return { ok: response.ok, status: response.status, data: body, body };
    },

    /** Dataset label for a pipeline: the name of the dataset whose id matches
     *  the pipeline's dataset_id, or the raw dataset id when no dataset
     *  matches (empty text when the pipeline has no dataset_id at all). */
    _datasetLabel(pipeline, datasetNamesById) {
        const datasetId = pipeline ? pipeline.dataset_id : null;
        if (datasetId === null || datasetId === undefined) return '';
        const name = datasetNamesById.get(String(datasetId));
        return name !== undefined ? name : String(datasetId);
    },

    /** Build id -> name for every dataset that carries an id; duplicate ids
     *  keep the first name. Hostile entries (no id, odd types) are skipped
     *  or stringified rather than raising. */
    _datasetNameMap(datasets) {
        const map = new Map();
        if (!Array.isArray(datasets)) return map;
        for (let i = 0; i < datasets.length; i++) {
            const dataset = datasets[i];
            if (!dataset || typeof dataset !== 'object') continue;
            if (dataset.id === null || dataset.id === undefined) continue;
            const key = String(dataset.id);
            if (!map.has(key)) {
                map.set(key, dataset.name === null || dataset.name === undefined ? '' : String(dataset.name));
            }
        }
        return map;
    },

    /** Normalize a run's started_at to a finite number (newer = larger):
     *  finite numbers pass through, numeric strings are parsed, date strings
     *  are Date.parse'd; anything missing/invalid -> null (sorts last). */
    _startedKey(run) {
        const value = run && run.started_at;
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (typeof value === 'string') {
            const trimmed = value.trim();
            if (trimmed !== '') {
                const numeric = Number(trimmed);
                if (Number.isFinite(numeric)) return numeric;
                const parsed = Date.parse(trimmed);
                if (!Number.isNaN(parsed)) return parsed;
            }
        }
        return null;
    },

    /** Sort runs newest started_at first; runs without a usable started_at
     *  sort last, stable on ties. */
    _sortNewestFirst(runs) {
        return runs.slice().sort((left, right) => {
            const a = this._startedKey(left);
            const b = this._startedKey(right);
            if (a === null && b === null) return 0;
            if (a === null) return 1;
            if (b === null) return -1;
            return b - a;
        });
    },

    // ---- renderers (data -> HTML) ------------------------------------------

    _renderPipelineTable(pipelines, datasetNamesById) {
        const isAdmin = this._isAdmin();
        let html = '<table class="wh-ingestion-table" data-testid="ingestion-pipeline-table">';
        html += '<thead><tr>'
            + '<th>Name</th>'
            + '<th>Dataset</th>'
            + '<th>Change-capture pattern</th>'
            + '<th>Schedule</th>'
            + '<th>Status</th>'
            + (isAdmin ? '<th>Actions</th>' : '')
            + '</tr></thead>';
        html += '<tbody>';
        for (let i = 0; i < pipelines.length; i++) {
            const pipeline = pipelines[i] || {};
            const enabled = this._enabledLabel(pipeline.is_enabled) === 'Enabled';
            // A run-now request still open for this pipeline keeps the
            // button disabled across table re-renders.
            const runNowInFlight =
                this._runNowInFlight !== null &&
                this._runNowInFlight !== undefined &&
                this._runNowInFlight.has(this._text(pipeline.id));
            // The Enabled/Disabled cell holds the plain state word for
            // every role; for admins the admin-only toggle shares the
            // cell.  The toggle carries no DOM text — its label rides
            // on data-label/aria-label (painted through ::before) — so
            // the cell's textContent stays exactly the state word (the
            // issue #692 proof pins it).
            const toggleLabel = enabled ? 'Disable' : 'Enable';
            const enabledCell =
                this._esc(this._enabledLabel(pipeline.is_enabled))
                + (isAdmin
                    ? '<button type="button" class="wh-ingestion-enabled-toggle" data-testid="ingestion-enabled-toggle"'
                        + ' data-requires-role="admin"'
                        + ' data-label="' + this._esc(toggleLabel) + '"'
                        + ' aria-label="' + this._esc(toggleLabel) + '"'
                        + ' title="' + this._esc(toggleLabel) + '"'
                        + '></button>'
                        + '<span data-testid="ingestion-enabled-status"></span>'
                    : '');
            // The admin-only Actions cell carries the "Run now" button.
            const actionsCell = isAdmin
                ? '<td data-testid="ingestion-pipeline-actions">'
                    + '<button type="button" data-testid="ingestion-run-now" data-requires-role="admin"'
                    + (runNowInFlight ? ' disabled' : '')
                    + '>Run now</button>'
                    + '<span data-testid="ingestion-run-now-status"></span>'
                    + '</td>'
                : '';
            html += '<tr class="wh-ingestion-row" data-testid="ingestion-pipeline-row" data-id="'
                + this._esc(this._text(pipeline.id)) + '" tabindex="0">'
                + '<td data-testid="ingestion-pipeline-name">' + this._esc(this._text(pipeline.name)) + '</td>'
                + '<td data-testid="ingestion-pipeline-dataset">' + this._esc(this._datasetLabel(pipeline, datasetNamesById)) + '</td>'
                + '<td data-testid="ingestion-pipeline-cdc-pattern">' + this._esc(this._text(pipeline.cdc_pattern)) + '</td>'
                + '<td data-testid="ingestion-pipeline-schedule">' + this._esc(this._text(pipeline.schedule)) + '</td>'
                + '<td data-testid="ingestion-pipeline-enabled">' + enabledCell + '</td>'
                + actionsCell
                + '</tr>';
        }
        html += '</tbody></table>';
        return html;
    },

    /** Readable stamp for a timestamp: the server's original value
     *  (or an em dash when missing) through TimeFormat; the raw value
     *  when TimeFormat is not loaded.  Never throws. */
    _stamp(value) {
        if (typeof TimeFormat !== 'undefined' && TimeFormat !== null) {
            return TimeFormat.stamp(value);
        }
        return this._text(value);
    },

    /** The run's took figure: the span TimeFormat.span returns for
     *  the start and finish ("5 min 30 s"), or an em dash when there
     *  is no span (a missing or unreadable time, or the finish before
     *  the start) or TimeFormat is not loaded.  Never throws. */
    _took(run) {
        if (typeof TimeFormat === 'undefined' || TimeFormat === null) return EM_DASH;
        const span = TimeFormat.span(run.started_at, run.finished_at);
        return span === '' ? EM_DASH : span;
    },

    /** The runs table: one <table class="wh-ingestion-table
     *  wh-ingestion-runs-table" data-testid="ingestion-runs-table"> —
     *  a header row of the nine columns (Status, Trigger, Started,
     *  Finished, Took, Read, Written, Suppressed, Notes; Read, Written
     *  and Suppressed classed is-num) and one body row per run, in the
     *  order given.  A run with an error detail marks its row
     *  has-error and puts the detail in a row of its own
     *  (wh-ingestion-run-error-row) right after the run's row. */
    _renderRunRows(runs) {
        let html =
            '<table class="wh-ingestion-table wh-ingestion-runs-table" data-testid="ingestion-runs-table">'
            + '<thead><tr>'
            + '<th scope="col">Status</th>'
            + '<th scope="col">Trigger</th>'
            + '<th scope="col">Started</th>'
            + '<th scope="col">Finished</th>'
            + '<th scope="col">Took</th>'
            + '<th scope="col" class="is-num">Read</th>'
            + '<th scope="col" class="is-num">Written</th>'
            + '<th scope="col" class="is-num">Suppressed</th>'
            + '<th scope="col">Notes</th>'
            + '</tr></thead><tbody>';
        for (let i = 0; i < runs.length; i++) {
            const run = runs[i] || {};
            const detail = this._text(run.error_detail);
            html += '<tr class="wh-ingestion-run-row' + (detail !== '' ? ' has-error' : '') + '" data-testid="ingestion-run-row" data-id="'
                + this._esc(this._text(run.id)) + '">'
                + '<td data-testid="ingestion-run-status">' + this._esc(this._text(run.status)) + '</td>'
                + '<td data-testid="ingestion-run-trigger">' + this._esc(this._text(run.trigger)) + '</td>'
                + '<td data-testid="ingestion-run-started" title="' + this._esc(this._text(run.started_at)) + '">'
                    + this._esc(this._stamp(run.started_at)) + '</td>'
                + '<td data-testid="ingestion-run-finished" title="' + this._esc(this._text(run.finished_at)) + '">'
                    + this._esc(this._stamp(run.finished_at)) + '</td>'
                + '<td data-testid="ingestion-run-duration">' + this._esc(this._took(run)) + '</td>'
                + '<td class="is-num" data-testid="ingestion-run-read">' + this._esc(this._figure(run.rows_read)) + '</td>'
                + '<td class="is-num" data-testid="ingestion-run-written">' + this._esc(this._figure(run.rows_written)) + '</td>'
                + '<td class="is-num" data-testid="ingestion-run-suppressed">' + this._esc(this._figure(run.rows_suppressed)) + '</td>'
                + '<td class="wh-ingestion-run-notes" data-testid="ingestion-run-notes">' + this._completenessSpans(run) + '</td>'
                + '</tr>';
            if (detail !== '') {
                html += '<tr class="wh-ingestion-run-error-row">'
                    + '<td class="wh-ingestion-run-error" data-testid="ingestion-run-error" colspan="9">'
                    + this._esc(detail) + '</td></tr>';
            }
        }
        html += '</tbody></table>';
        return html;
    },

    // ---- init ----------------------------------------------------------------

    /**
     * Boot the panel: load the pipeline and dataset lists and wire row
     * selection plus the admin controls (Run now, Enable/Disable toggle).
     * Called from studio.html on DOMContentLoaded like the other
     * Studio modules.
     */
    async init() {
        const section = document.querySelector('[data-panel="ingestion"]');
        if (!section) return;
        const tableHost = section.querySelector('[data-testid="ingestion-pipeline-table-wrap"]');
        const runsHost = section.querySelector('[data-testid="ingestion-runs"]');
        if (!tableHost || !runsHost) return;

        // The toggle's visible label is painted through ::before (see
        // _renderPipelineTable), so the Enabled/Disabled cell's
        // textContent stays exactly the state word.  Injected once per
        // document.
        if (!document.getElementById('ingestion-toggle-style')) {
            const styleEl = document.createElement('style');
            styleEl.id = 'ingestion-toggle-style';
            styleEl.textContent =
                '.wh-ingestion-enabled-toggle::before { content: attr(data-label); }';
            document.head.appendChild(styleEl);
        }

        let renderSeq = 0;
        // The table's own read counter: an answer a newer table read
        // superseded must neither update the region nor clear its busy
        // mark, so the table keeps a counter separate from the runs'.
        let tableSeq = 0;
        // The id of the pipeline whose run rows are on screen, or null
        // (the prompt, the skeleton, the empty line or the error note).
        // A re-read of that pipeline's runs (the run-now reload) keeps
        // the rows on screen until the answer; any other read goes to
        // the skeleton.
        let runsForPipelineId = null;
        // The selected pipeline's id (the string rendered into data-id), or
        // null when nothing is selected.  Kept in the closure, not on the
        // row, so a table re-render (the toggle's reload) does not drop the
        // selection; loadTable re-applies the marker after every render.
        let selectedPipelineId = null;

        /** The live row for a pipeline id (dataset.id match), or null. */
        const findPipelineRow = (id) => {
            const rows = tableHost.querySelectorAll('[data-testid="ingestion-pipeline-row"]');
            for (let i = 0; i < rows.length; i++) {
                if (rows[i].dataset.id === id) return rows[i];
            }
            return null;
        };

        const renderRuns = async (pipelineId) => {
            const seq = ++renderSeq;
            runsHost.setAttribute('aria-busy', 'true');
            // The same pipeline's runs on screen (a re-read after Run
            // now) stay until the answer; anything else — another
            // pipeline's runs, the empty line, the error note or the
            // prompt — holds the skeleton.
            const samePipelineRuns =
                runsForPipelineId !== null &&
                String(runsForPipelineId) === String(pipelineId) &&
                runsHost.querySelector('[data-testid="ingestion-run-row"]') !== null;
            if (!samePipelineRuns) {
                runsHost.innerHTML = this._skeletonRows('ingestion-runs');
            }
            const res = await ApiClient.get(
                '/runs?pipeline_id=' + encodeURIComponent(pipelineId)
            );
            if (seq !== renderSeq) return; // a newer selection superseded this one
            runsHost.removeAttribute('aria-busy');
            runsForPipelineId = null;
            if (!res.ok) {
                runsHost.replaceChildren(
                    this._buildLoadErrorNote(
                        'ingestion-runs',
                        'Could not load runs.',
                        res.error,
                        () => { renderRuns(pipelineId); }
                    )
                );
                return;
            }
            const allRuns = Array.isArray(res.data) ? res.data : [];
            // row.dataset.id is always a string, so normalize both sides with
            // String(): numeric backend ids (7 vs "7") must match as well.
            const selectedId = String(
                pipelineId === null || pipelineId === undefined ? '' : pipelineId
            );
            const runs = this._sortNewestFirst(
                allRuns.filter(
                    (run) =>
                        run &&
                        run.pipeline_id !== null &&
                        run.pipeline_id !== undefined &&
                        String(run.pipeline_id) === selectedId
                )
            );
            runsHost.innerHTML = runs.length
                ? this._renderRunRows(runs)
                : this._emptyState(
                    'ingestion-runs-empty',
                    'No runs for this pipeline yet',
                    this._isAdmin()
                        ? "Each run appears here, started by Run now in the pipeline's row or by a load sequence."
                        : 'Each run appears here, started by an admin or by a load sequence.'
                );
            if (runs.length) runsForPipelineId = pipelineId;
        };

        const loadTable = async () => {
            const seq = ++tableSeq;
            tableHost.setAttribute('aria-busy', 'true');
            // With no pipeline row on screen (nothing yet, the empty
            // line or the error note) the region holds its skeleton; a
            // re-read (the toggle's reload) keeps the rows until the
            // answer.
            if (!tableHost.querySelector('[data-testid="ingestion-pipeline-row"]')) {
                tableHost.innerHTML = this._skeletonRows('ingestion-pipelines');
            }
            const [pipelinesRes, datasetsRes] = await Promise.all([
                ApiClient.get('/pipelines'),
                ApiClient.get('/datasets'),
            ]);
            if (seq !== tableSeq) return; // a newer read superseded this one
            tableHost.removeAttribute('aria-busy');
            if (!pipelinesRes.ok) {
                tableHost.replaceChildren(
                    this._buildLoadErrorNote(
                        'ingestion-pipelines',
                        'Could not load pipelines.',
                        pipelinesRes.error,
                        () => { loadTable(); }
                    )
                );
                return;
            }
            const pipelines = Array.isArray(pipelinesRes.data) ? pipelinesRes.data : [];
            if (pipelines.length === 0) {
                tableHost.innerHTML = this._emptyState(
                    'ingestion-pipelines-empty',
                    'No pipelines yet',
                    this._isAdmin()
                        ? 'Pipelines appear here once you create them through the API (POST /api/pipelines).'
                        : 'Pipelines appear here once an admin creates one.'
                );
                return;
            }
            const datasets =
                datasetsRes && datasetsRes.ok && Array.isArray(datasetsRes.data)
                    ? datasetsRes.data
                    : [];
            tableHost.innerHTML = this._renderPipelineTable(pipelines, this._datasetNameMap(datasets));
            if (selectedPipelineId !== null) {
                const selectedRow = findPipelineRow(selectedPipelineId);
                if (selectedRow) {
                    selectedRow.classList.add('wh-ingestion-row-selected');
                    selectedRow.setAttribute('data-selected', 'true');
                    selectedRow.setAttribute('aria-selected', 'true');
                    selectedRow.setAttribute('aria-current', 'true');
                }
            }
        };

        /** Select a pipeline row: the row carries the selection class and
         *  the data-selected, aria-selected and aria-current marks, the
         *  row selected before loses all three, and the panel loads the
         *  pipeline's runs.  Shared by the row's click and its Enter and
         *  Space keys. */
        const selectPipeline = async (row) => {
            const pipelineId = row.dataset.id;
            selectedPipelineId = pipelineId;
            const rows = tableHost.querySelectorAll('[data-testid="ingestion-pipeline-row"]');
            for (let i = 0; i < rows.length; i++) {
                const selected = rows[i] === row;
                rows[i].classList.toggle('wh-ingestion-row-selected', selected);
                if (selected) {
                    rows[i].setAttribute('data-selected', 'true');
                    rows[i].setAttribute('aria-selected', 'true');
                    rows[i].setAttribute('aria-current', 'true');
                } else {
                    rows[i].removeAttribute('data-selected');
                    rows[i].removeAttribute('aria-selected');
                    rows[i].removeAttribute('aria-current');
                }
            }
            await renderRuns(pipelineId);
        };

        /** "Run now": POST /api/pipelines/<id>/runs (no body); the row shows
         *  the outcome, the button is disabled while open and re-enabled
         *  after any outcome, and the runs list reloads when this pipeline
         *  is the selected one.  Never changes the selection.  The in-flight
         *  flag is kept on the module so a table re-render mid-request keeps
         *  the button disabled; after the request settles the outcome is
         *  applied to the row's live DOM (the row captured at click time may
         *  have been replaced by a re-render). */
        const handleRunNow = async (row) => {
            const pipelineId = row.dataset.id;
            if (this._runNowInFlight.has(pipelineId)) return; // already open
            this._runNowInFlight.add(pipelineId);
            const button = row.querySelector('[data-testid="ingestion-run-now"]');
            const statusEl = row.querySelector('[data-testid="ingestion-run-now-status"]');
            if (button) button.disabled = true;
            if (statusEl) statusEl.textContent = '';
            let result;
            try {
                result = await this._postRunNow(pipelineId);
            } finally {
                this._runNowInFlight.delete(pipelineId);
            }
            const liveRow = findPipelineRow(pipelineId) || row;
            const liveButton = liveRow.querySelector('[data-testid="ingestion-run-now"]');
            const liveStatus = liveRow.querySelector('[data-testid="ingestion-run-now-status"]');
            if (liveButton) liveButton.disabled = false;
            if (liveStatus) liveStatus.textContent = this._runNowOutcome(result);
            if (selectedPipelineId === pipelineId) {
                await renderRuns(pipelineId);
            }
        };

        /** Enable/Disable toggle: PUT /api/pipelines/<id> with only
         *  {"is_enabled": <opposite of the rendered state>}; the table
         *  reloads on success, a failure shows "Could not update the
         *  pipeline." in the row.  The row is re-resolved after the
         *  request settles: a concurrent table reload (another row's
         *  toggle, a run-now outcome) may have replaced the row's nodes
         *  mid-request, and the message must land on the row the user
         *  sees — the element captured at click time is then
         *  detached.  Never changes the selection. */
        const handleToggle = async (row) => {
            const pipelineId = row.dataset.id;
            const button = row.querySelector('[data-testid="ingestion-enabled-toggle"]');
            const label =
                button && button.getAttribute('data-label') === 'Enable' ? 'Enable' : 'Disable';
            const payload = { is_enabled: label === 'Enable' };
            const result = await ApiClient.put(
                '/pipelines/' + encodeURIComponent(pipelineId),
                payload
            );
            const liveRow = findPipelineRow(pipelineId) || row;
            if (result.ok) {
                await loadTable();
            } else {
                const liveStatus = liveRow.querySelector('[data-testid="ingestion-enabled-status"]');
                if (liveStatus) liveStatus.textContent = 'Could not update the pipeline.';
            }
        };

        tableHost.addEventListener('click', async (event) => {
            const target = event.target;
            if (!target || typeof target.closest !== 'function') return;
            const row = target.closest('[data-testid="ingestion-pipeline-row"]');
            if (!row) return;
            // Admin controls act on the row without touching the selection.
            if (target.closest('[data-testid="ingestion-run-now"]')) {
                await handleRunNow(row);
                return;
            }
            if (target.closest('[data-testid="ingestion-enabled-toggle"]')) {
                await handleToggle(row);
                return;
            }
            await selectPipeline(row);
        });

        // Enter or Space on a focused row does what a click on the row
        // does: it selects the row and loads its runs.  The key's own
        // default action is prevented, so Space does not scroll.  A key
        // pressed in a control inside the row (Run now, the
        // Enable/Disable toggle) is left to that control.
        tableHost.addEventListener('keydown', async (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            const target = event.target;
            if (!target || typeof target.closest !== 'function') return;
            const row = target.closest('[data-testid="ingestion-pipeline-row"]');
            if (!row || target !== row) return;
            event.preventDefault();
            await selectPipeline(row);
        });

        await loadTable();
    },
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { Ingestion };
}
if (typeof window !== 'undefined') {
    window.Ingestion = Ingestion;
}
