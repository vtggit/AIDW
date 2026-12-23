/**
 * Ingestion — Studio panel.
 *
 * Renders pipelines in a table (GET /api/pipelines) with each pipeline's
 * dataset name (GET /api/datasets; the dataset id when no dataset matches),
 * its change-capture pattern, its schedule and its enabled state.  When a
 * pipeline row is selected, the panel shows that pipeline's runs
 * (GET /api/runs?pipeline_id=<the selected id>, the id URL-encoded; the
 * client-side pipeline_id filter stays as a guard, newest started_at
 * first — a run without one by its created_at — runs with neither last).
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
 *   • A "Load a dataset" button in the panel head (data-testid
 *     "ingestion-load-open"), mounted through LoadDataset with this
 *     panel's onCreated: a new pipeline's table is read again, its
 *     row is chosen and focused, and its first run is started
 *     through the same Run now path.
 *   • "Run now" button per row (data-requires-role="admin").  Clicking it
 *     sends POST /api/pipelines/<id>/runs with no body; while the request
 *     is open the button carries aria-disabled (and looks faded) instead
 *     of disabled, so it keeps the keyboard, a press does nothing, and
 *     the second click of a double click (detail above 1) starts no
 *     second run.  An answer that carries a pending or running run is
 *     followed from the row: the page asks the server for the run
 *     (GET /api/runs/<the run's id>) every two seconds — every five
 *     seconds after fifteen rounds without a change of state, a change
 *     or a newly followed run bringing the two seconds back — and the
 *     row's note (role="status") says "Run queued" while it waits,
 *     "Running\u2026" while it runs and "Run finished: <status>" at the
 *     end; any other answer shows the outcome instead: a 201 that is not
 *     an open run shows "Run finished: <status>" with the returned run's
 *     status, a 202 that is not an open run shows "Run queued", a 503
 *     shows "Ingest is not enabled on this server.", and any other
 *     failure shows the response's detail or "Could not start the run."
 *     when there is none.  The note lives on the module keyed by the
 *     pipeline id, so a table re-render (the toggle's reload) restores
 *     it; a further press empties it first, so from then on it tells of
 *     the new run only.  A read that fails is tried again in the next
 *     round and the note stays; a run the server no longer knows (404)
 *     is let go and its note is emptied.  While the chosen pipeline's
 *     runs are on screen and any of them waits or runs, the page asks
 *     for the oldest of them too (the worker takes runs in turn) —
 *     whoever started it; when the state of a run of the chosen
 *     pipeline changes, its list is read once more (the rows stay until
 *     the answer), and the end of another pipeline's run reads no list;
 *     when another pipeline is chosen, runs of the former one that were
 *     not started here are no longer asked for.  Nothing is asked while
 *     no run is open, while another tool of Studio is in front (the
 *     section is hidden) or while the tab is hidden (document.hidden);
 *     looking at the tool again reads the pipelines and the chosen
 *     pipeline's runs once.  After any answer the runs list reloads when
 *     this pipeline is the selected one.  Clicking it never changes the
 *     row selection.  In-flight ids are tracked on the module (not on
 *     the row), so a table re-render mid-request (the toggle's reload)
 *     keeps the button faded, the outcome is applied to the row's live
 *     DOM once the request settles, and the row selection survives the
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
    // mid-request replaces the row's nodes: the renderer fades the button
    // for every in-flight id (aria-disabled, keeping the keyboard), and
    // the handler re-applies the outcome to the row's live DOM after the
    // request settles.
    _runNowInFlight: new Set(),

    // The run-now note per pipeline id: { runId, text }.  It lives here,
    // not on the row's DOM, so a table re-render (the toggle's reload)
    // restores the current note, and a further press on Run now clears
    // only that pipeline's note.
    _runNowNotes: new Map(),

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
     *  null or missing -> Enabled, because no switch has been set yet
     *  and the server treats an unset switch as on — only an explicit
     *  false refuses a load.  true/1/"true"/"yes"/"1"/"enabled" ->
     *  Enabled; everything else (false, 0, "false", ...) -> Disabled.
     *  Never throws. */
    _enabledLabel(value) {
        if (value === null || value === undefined) return 'Enabled';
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

    /** Normalize a timestamp to a finite number (newer = larger):
     *  finite numbers pass through, numeric strings are parsed, date
     *  strings are Date.parse'd; anything missing/invalid -> null.
     *  Never throws on hostile values. */
    _timeKey(value) {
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

    /** A run's ordering key: its started_at when it carries one,
     *  otherwise its created_at; null when neither is usable (such runs
     *  sort last).  Never throws on hostile runs. */
    _runOrderKey(run) {
        if (run === null || typeof run !== 'object') return null;
        const started = this._timeKey(run.started_at);
        return started !== null ? started : this._timeKey(run.created_at);
    },

    /** Sort runs newest first: by started_at when present, otherwise by
     *  created_at; runs with neither usable key sort last, stable on
     *  ties. */
    _sortNewestFirst(runs) {
        return runs.slice().sort((left, right) => {
            const a = this._runOrderKey(left);
            const b = this._runOrderKey(right);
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
            + (isAdmin ? '<th class="wh-ingestion-actions-col">Actions</th>' : '')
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
            // cell, with the state word, in one .wh-ingestion-cell
            // element.  The toggle carries no DOM text — its label rides
            // on data-label/aria-label (painted through ::before) — so
            // the cell's textContent stays exactly the state word (the
            // issue #692 proof pins it).
            const toggleLabel = enabled ? 'Disable' : 'Enable';
            const stateWord = this._esc(this._enabledLabel(pipeline.is_enabled));
            const enabledCell = isAdmin
                ? '<div class="wh-ingestion-cell">'
                    + stateWord
                    + '<button type="button" class="wh-ingestion-enabled-toggle" data-testid="ingestion-enabled-toggle"'
                        + ' data-requires-role="admin"'
                        + ' data-label="' + this._esc(toggleLabel) + '"'
                        + ' aria-label="' + this._esc(toggleLabel) + '"'
                        + ' title="' + this._esc(toggleLabel) + '"'
                        + '></button>'
                    + '<span data-testid="ingestion-enabled-status"></span>'
                    + '</div>'
                : stateWord;
            // The admin-only Actions cell carries the "Run now" button
            // and its note in one .wh-ingestion-cell element; the
            // column holds its 18 rem width from the first draw (the
            // th and the td share the class), so a note coming or
            // changing never moves the button.  The note stands again
            // here from the module state after every re-render.
            const note = this._runNowNotes.get(this._text(pipeline.id));
            const actionsCell = isAdmin
                ? '<td data-testid="ingestion-pipeline-actions" class="wh-ingestion-actions-col">'
                    + '<div class="wh-ingestion-cell">'
                    + '<button type="button" data-testid="ingestion-run-now" data-requires-role="admin"'
                    + (runNowInFlight ? ' aria-disabled="true"' : '')
                    + '>Run now</button>'
                    + '<span data-testid="ingestion-run-now-status" role="status">'
                    + (note ? this._esc(this._text(note.text)) : '')
                    + '</span>'
                    + '</div>'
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

        // ---- run following: the open runs this page asks for -----------

        // The open runs the page is asking for: runId (string) ->
        // { runId, pipelineId, status, startedHere }.  startedHere
        // marks the run this row's Run now started — only it gets the
        // row's note and the finished sentence; the others (open runs
        // of the chosen pipeline, which the worker takes in turn) are
        // asked for without one.
        const followedRuns = new Map();
        // The open wait between rounds, or null: one round at a time —
        // the next wait begins when the round before has all its
        // answers.
        let pollTimer = null;
        let pollWaitMs = 0;
        let roundInFlight = false;
        // Rounds without a change of state: after fifteen of them the
        // rounds slow from two seconds to five.
        let quietRounds = 0;

        const pollingPaused = () =>
            section.hasAttribute('hidden') || document.hidden === true;

        const setRunNowNote = (pipelineId, runId, text) => {
            const key = String(pipelineId);
            this._runNowNotes.set(key, {
                runId: runId === null || runId === undefined ? null : String(runId),
                text: text === null || text === undefined ? '' : String(text),
            });
            const liveRow = findPipelineRow(key);
            const span =
                liveRow && liveRow.querySelector('[data-testid="ingestion-run-now-status"]');
            if (span) span.textContent = this._text(this._runNowNotes.get(key).text);
        };

        // The note of a run the page follows: written only when the
        // note still tells of that run — a further press on Run now
        // emptied it and started a new run, which the note tells of
        // only.
        const setRunNowNoteIfCurrent = (pipelineId, runId, text) => {
            const note = this._runNowNotes.get(String(pipelineId));
            if (!note || note.runId !== String(runId)) return false;
            setRunNowNote(pipelineId, runId, text);
            return true;
        };

        // The 404's letting go: the note that tells of the run is
        // emptied; a note that already tells of a newer run stands.
        const clearRunNowNoteIfCurrent = (pipelineId, runId) => {
            const key = String(pipelineId);
            const note = this._runNowNotes.get(key);
            if (!note || note.runId !== String(runId)) return;
            this._runNowNotes.delete(key);
            const liveRow = findPipelineRow(key);
            const span =
                liveRow && liveRow.querySelector('[data-testid="ingestion-run-now-status"]');
            if (span) span.textContent = '';
        };

        const followRun = (runId, pipelineId, startedHere) => {
            if (runId === null || runId === undefined || runId === '') return;
            const key = String(runId);
            const known = followedRuns.get(key);
            if (known) {
                if (startedHere) known.startedHere = true;
                return;
            }
            followedRuns.set(key, {
                runId: key,
                pipelineId: String(pipelineId),
                status: null,
                startedHere: !!startedHere,
            });
            // A run the page did not ask for before brings the two
            // seconds back.
            quietRounds = 0;
            schedulePolling();
        };

        const schedulePolling = () => {
            if (followedRuns.size === 0 || pollingPaused()) return;
            const waitMs = quietRounds >= 15 ? 5000 : 2000;
            if (pollTimer !== null && pollWaitMs <= waitMs) return;
            if (pollTimer !== null) {
                clearTimeout(pollTimer);
                pollTimer = null;
            }
            pollWaitMs = waitMs;
            pollTimer = setTimeout(() => {
                pollTimer = null;
                runRound();
            }, waitMs);
        };

        const runRound = async () => {
            if (roundInFlight || followedRuns.size === 0 || pollingPaused()) return;
            roundInFlight = true;
            try {
                const openRuns = Array.from(followedRuns.values());
                let changed = false;
                let reread = false;
                const answers = await Promise.all(
                    openRuns.map((info) =>
                        ApiClient.get('/runs/' + encodeURIComponent(info.runId))
                    )
                );
                for (let i = 0; i < openRuns.length; i++) {
                    const info = openRuns[i];
                    const res = answers[i];
                    if (!followedRuns.has(info.runId)) continue; // let go meanwhile
                    if (res.status === 404) {
                        // The server no longer knows the run: let it go,
                        // and empty the note that tells of it.
                        followedRuns.delete(info.runId);
                        if (info.startedHere) clearRunNowNoteIfCurrent(info.pipelineId, info.runId);
                        continue;
                    }
                    const data =
                        res.ok && res.data && typeof res.data === 'object' && !Array.isArray(res.data)
                            ? res.data
                            : null;
                    if (data === null) {
                        // A read that fails (or answers no run object) is
                        // tried again in the next round; the note stays.
                        continue;
                    }
                    const status =
                        data.status === null || data.status === undefined
                            ? null
                            : String(data.status);
                    if (status === 'pending' || status === 'running') {
                        if (status !== info.status) {
                            info.status = status;
                            changed = true;
                            if (info.startedHere) {
                                setRunNowNoteIfCurrent(
                                    info.pipelineId,
                                    info.runId,
                                    status === 'pending' ? 'Run queued' : 'Running\u2026'
                                );
                            }
                            if (info.pipelineId === String(selectedPipelineId)) reread = true;
                        }
                    } else {
                        followedRuns.delete(info.runId);
                        changed = true;
                        if (info.startedHere) {
                            setRunNowNoteIfCurrent(
                                info.pipelineId,
                                info.runId,
                                'Run finished: ' + (status === null ? 'unknown' : status)
                            );
                        }
                        if (info.pipelineId === String(selectedPipelineId)) reread = true;
                    }
                }
                quietRounds = changed ? 0 : quietRounds + 1;
                if (reread && selectedPipelineId !== null) {
                    // The chosen pipeline's run changed state: its list
                    // is read once more (the rows stay until the
                    // answer); the end of another pipeline's run reads
                    // no list.
                    await renderRuns(selectedPipelineId);
                }
            } finally {
                roundInFlight = false;
                schedulePolling();
            }
        };

        // The keyboard's seat in the table: the row a focus sits in,
        // and the control (Run now, the toggle) when it sits in one.
        // A table re-render re-applies it — without scrolling — so the
        // keyboard never leaves where it was when the row or the button
        // in it is drawn again.
        const captureFocusSeat = () => {
            const active = document.activeElement;
            if (!active || typeof active.closest !== 'function') return null;
            if (!tableHost.contains(active)) return null;
            const row = active.closest('[data-testid="ingestion-pipeline-row"]');
            if (!row) return null;
            const seat = { rowId: row.dataset.id, control: null };
            if (active !== row) {
                const testid =
                    typeof active.getAttribute === 'function'
                        ? active.getAttribute('data-testid')
                        : null;
                if (testid === 'ingestion-run-now' || testid === 'ingestion-enabled-toggle') {
                    seat.control = testid;
                }
            }
            return seat;
        };

        const restoreFocusSeat = (seat) => {
            if (!seat) return;
            const row = findPipelineRow(seat.rowId);
            if (!row) return;
            const target = seat.control
                ? row.querySelector('[data-testid="' + seat.control + '"]')
                : row;
            if (target && typeof target.focus === 'function') {
                target.focus({ preventScroll: true });
            }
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
            // The list is on screen: a run nobody started here belongs
            // to the pipeline on screen only — when another pipeline is
            // chosen, the former one's are no longer asked for — and
            // the oldest open run the list shows is asked for, the one
            // the worker takes first, when it is not asked for already.
            followedRuns.forEach((info, runId) => {
                if (!info.startedHere && info.pipelineId !== String(pipelineId)) {
                    followedRuns.delete(runId);
                }
            });
            if (runs.length) {
                let oldestOpen = null;
                for (let i = runs.length - 1; i >= 0; i--) {
                    const status =
                        runs[i].status === null || runs[i].status === undefined
                            ? ''
                            : String(runs[i].status);
                    if (status === 'pending' || status === 'running') {
                        oldestOpen = runs[i];
                        break;
                    }
                }
                if (
                    oldestOpen !== null &&
                    oldestOpen.id !== null &&
                    oldestOpen.id !== undefined &&
                    !followedRuns.has(String(oldestOpen.id))
                ) {
                    followRun(oldestOpen.id, pipelineId, false);
                }
            }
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
                        ? 'Load a dataset: its pipeline appears here, with its runs.'
                        : 'Pipelines appear here once an admin creates one.'
                );
                return;
            }
            const datasets =
                datasetsRes && datasetsRes.ok && Array.isArray(datasetsRes.data)
                    ? datasetsRes.data
                    : [];
            // The keyboard's seat is captured before the re-render
            // replaces the row's nodes, and re-applied after it.
            const seat = captureFocusSeat();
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
            restoreFocusSeat(seat);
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

        /** "Run now": POST /api/pipelines/<id>/runs (no body), for the
         *  given pipeline id; the row is found itself before and after
         *  the request, so a run starts even when no row is on screen.
         *  The button takes aria-disabled (and looks faded) while the
         *  request is open — disabled would take the keyboard with it —
         *  and a press while it is open does nothing.  An answer that
         *  carries a pending or running run is followed from this row:
         *  the note (role="status") says "Run queued" while it waits
         *  and "Running\u2026" while it runs, and the round that finds
         *  it over says "Run finished: <status>"; any other answer
         *  shows the outcome text instead.  The note lives on the
         *  module keyed by the pipeline id — it stands again when the
         *  table is drawn anew — and is emptied first, so from then on
         *  it tells of the new run only.  The runs list reloads when
         *  this pipeline is the selected one.  Never changes the
         *  selection.  The in-flight flag is kept on the module so a
         *  table re-render mid-request keeps the button faded; after
         *  the request settles the outcome is applied to the row's
         *  live DOM (the row found before the request may have been
         *  replaced by a re-render). */
        const handleRunNow = async (pipelineId) => {
            const id = String(
                pipelineId === null || pipelineId === undefined ? '' : pipelineId
            );
            if (id === '') return;
            if (this._runNowInFlight.has(id)) return;
            this._runNowInFlight.add(id);
            // From this answer on the note tells of the new run only.
            this._runNowNotes.delete(id);
            const rowBefore = findPipelineRow(id);
            const button = rowBefore && rowBefore.querySelector('[data-testid="ingestion-run-now"]');
            const statusEl = rowBefore && rowBefore.querySelector('[data-testid="ingestion-run-now-status"]');
            if (button) button.setAttribute('aria-disabled', 'true');
            if (statusEl) statusEl.textContent = '';
            let result;
            try {
                result = await this._postRunNow(id);
            } finally {
                this._runNowInFlight.delete(id);
            }
            const liveRow = findPipelineRow(id);
            const liveButton = liveRow && liveRow.querySelector('[data-testid="ingestion-run-now"]');
            if (liveButton) liveButton.removeAttribute('aria-disabled');
            const run =
                result && result.ok && result.data && typeof result.data === 'object' && !Array.isArray(result.data)
                    ? result.data
                    : null;
            const runStatus =
                run && run.status !== null && run.status !== undefined
                    ? String(run.status)
                    : null;
            if (run && (runStatus === 'pending' || runStatus === 'running')) {
                const runId =
                    run.id !== null && run.id !== undefined ? String(run.id) : null;
                setRunNowNote(
                    id,
                    runId,
                    runStatus === 'pending' ? 'Run queued' : 'Running\u2026'
                );
                if (runId !== null) followRun(runId, id, true);
            } else {
                setRunNowNote(id, null, this._runNowOutcome(result));
            }
            if (selectedPipelineId !== null && String(selectedPipelineId) === id) {
                await renderRuns(id);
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
                // The second click of a double click (event.detail above
                // 1) starts no second run.
                if (event.detail > 1) return;
                await handleRunNow(row.dataset.id);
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

        // The shell hides this tool with the section's hidden attribute
        // while another tool of Studio is in front: the asks stop with
        // it, and looking at the tool again reads the pipelines and the
        // chosen pipeline's runs once.
        const sectionWatcher = new MutationObserver(() => {
            if (!section.hasAttribute('hidden')) {
                loadTable();
                if (selectedPipelineId !== null) renderRuns(selectedPipelineId);
            }
            schedulePolling();
        });
        sectionWatcher.observe(section, {
            attributes: true,
            attributeFilter: ['hidden'],
        });

        // Another tab of the browser in front (document.hidden) stops
        // the asks too; the next round starts when the tab is looked at
        // again.
        document.addEventListener('visibilitychange', () => {
            schedulePolling();
        });

        if (typeof LoadDataset !== 'undefined' && typeof LoadDataset.mount === 'function') {
            await LoadDataset.mount(section, async (newId) => {
                if (newId === null || newId === undefined || newId === '') return;
                const id = String(newId);
                await loadTable();
                const row = findPipelineRow(id);
                if (row) {
                    await selectPipeline(row);
                    const liveRow = findPipelineRow(id);
                    if (liveRow) liveRow.focus();
                } else {
                    // No row on screen (the table read failed): the
                    // first run still starts, and the runs read
                    // again after it.
                    selectedPipelineId = id;
                }
                await handleRunNow(id);
            });
        }

        await loadTable();
    },
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { Ingestion };
}
if (typeof window !== 'undefined') {
    window.Ingestion = Ingestion;
}
