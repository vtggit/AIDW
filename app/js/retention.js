/**
 * Data retention — Studio panel.
 *
 * Renders retention policies in a table (GET /api/retention-policies) and,
 * when a policy row is selected, that policy's sweep runs
 * (GET /api/retention-runs, filtered by policy_id, newest created_at first).
 *
 * The runs stand in a table (a .wh-retention-table
 * .wh-retention-runs-table element, data-testid "retention-runs-table")
 * with the columns Run, Trigger, Status, Purged, Anonymized and Ran at,
 * one row per run in the order given.  Ran at reads its stamp through
 * TimeFormat (the server's original value in the stamp's title), and
 * Purged and Anonymized read their count with thousands separators;
 * a missing count or creation time reads an em dash.  A run with an
 * error detail marks its row has-error and puts the detail in a row of
 * its own right after the run's row.
 *
 * An empty list shows the shared empty state in place of the line: one
 * .wh-empty-state element (data-testid "<name>-empty") with a
 * h3.wh-empty-state-title ("No retention policies yet" or "No runs for
 * this policy yet") and a p.wh-empty-state-copy whose one sentence is
 * role-aware — an admin is told the policies appear as they add them,
 * anyone else that an admin adds one — and nothing to press; in the
 * policies' state an admin only also gets an "Add a policy" button
 * (data-testid "retention-policies-start") that opens the form as Add
 * policy does, the Add policy toolbar staying above the state.  When
 * the form opens — from the empty state's button, Add policy or a
 * policy's Edit — the focus moves to its first field, the policy's
 * name.
 *
 * While a read is out, its region is busy (aria-busy="true") and,
 * with no rows of its own on screen — nothing yet, the empty line,
 * the error note or the form — holds a skeleton instead (a
 * .wh-skel-list element, data-testid "<name>-loading", aria-hidden,
 * three .wh-skel bars, no text); for the table the Add policy toolbar
 * is not shown with the skeleton, so no form can be opened that the
 * answer would then replace.  Rows already on screen (a table re-read
 * after a toggle or a delete; the same policy's runs after a
 * re-selection or a sweep) stay until the answer.  The latest answer
 * removes the busy mark whatever it is; an answer a newer read
 * superseded changes nothing — it neither fills the region nor clears
 * its busy mark, its skeleton or its note.
 *
 * A read that fails fills its region with a note (a .wh-empty.wh-err
 * element, data-testid "<name>-load-error") that holds the sentence in
 * its own element (the region's existing "<name>-error" test id and
 * text), the read's message as text in its own element when the read
 * carries one, and a Retry button (data-testid "<name>-retry").  The
 * policies note shows on the first load and on a reload alike, with
 * the admin's Add policy button above it; its Retry re-runs the
 * table's own load (the policies read) and sends no runs read.  The
 * runs note's Retry re-reads the runs of the policy whose read failed
 * and sends no policies read.  A read that answers replaces the note
 * with its rows.
 *
 * The rows are keyboard-operable: each is focusable (tabindex="0") and
 * Enter or Space on a focused row does what a click on it does — select
 * it and load its runs — with the key's own default action prevented, so
 * Space does not scroll.  A key pressed in a control inside the row
 * (the action buttons, the sweep confirmation's name field, where a
 * typed space stays a space) is left to that control.  The selected row
 * carries aria-current="true" beside aria-selected="true" and
 * data-selected="true"; the row selected before loses all three.
 *
 * Admin controls (issue #729, rendered only when Auth.isAdmin() is true):
 *   • "Add policy" button (data-requires-role="admin") that opens the form
 *     data-testid="retention-policy-form"; the form's Enabled box starts
 *     unchecked — a new policy starts off — and the hint _ENABLED_HINT
 *     (set as text) stands under the box in the same field, the box's
 *     aria-describedby pointing at the hint's id; when a policy's Edit
 *     opens the form the box shows the policy's own state.  Saving posts
 *     POST /api/retention-policies with exactly { name, table_class,
 *     action, retention_period_days, scope, dataset_id, is_enabled }
 *     (dataset_id is null when scope is "class"), then closes the form and
 *     reloads the policies table; a failure keeps the form open and shows
 *     the response's detail (or "Could not save the policy.").
 *   • a "Cancel" button (data-testid "retention-form-cancel") after the
 *     form's Save button, in one wrapping row: pressing it, or Escape
 *     anywhere inside the open form, closes it without sending a request
 *     and restores the last rendered policies list — the table or the
 *     empty state — with the focus back on the edited row's Edit button
 *     or, when adding, on Add policy (and when the edited row is no
 *     longer on screen).  While no list stands — none rendered yet, or
 *     the last policies read failed — the table's own read runs first
 *     and the focus goes there once it answers.
 *   • a "Delete" button (data-requires-role="admin") per policy row;
 *     clicking it replaces the row's actions with "Delete <name>?", the
 *     consequence sentence _DELETE_CONSEQUENCE (set as text) in a span of
 *     its own on a line of its own, plus "Confirm delete" and "Cancel".
 *     Confirm sends
 *     DELETE /api/retention-policies/<id> and reloads the table; Cancel
 *     restores the row unchanged without sending a request.  Cancel and
 *     a failed delete both restore the row's full actions, so the Edit
 *     button is never lost from the row.
 *   • an "Edit" button (data-requires-role="admin") per policy row
 *     (issue #699) that opens the same
 *     data-testid="retention-policy-form" as "Add policy", pre-filled
 *     with the policy's current name, table class, action, retention
 *     period, scope, dataset and enabled state — a policy whose dataset
 *     is not among the loaded datasets keeps it, offered under its raw
 *     id, so a save cannot move the policy to another dataset; saving puts
 *     PUT /api/retention-policies/<id> with exactly the fields the
 *     create request sends; success closes the form and reloads the
 *     table, a failure keeps it open and shows the same
 *     data-testid="retention-form-error" as on create; the click never
 *     selects the row.
 *   • an "Enable"/"Disable" toggle (data-requires-role="admin") in
 *     each row's Enabled/Disabled cell (issue #699), labelled "Disable"
 *     for an enabled policy and "Enable" for a disabled one; "Disable"
 *     puts {"is_enabled": false} and reloads the table, while "Enable"
 *     opens the enable confirmation with the preview figures and only
 *     its "Confirm enable" puts {"is_enabled": true}; a failure shows
 *     "Could not update the policy." in the row.  A non-admin row
 *     shows only the "Enabled"/"Disabled" text.
 *   • a "Run sweep now" button (data-requires-role="admin") in each
 *     enabled row's actions cell (issue #703) that opens the row's
 *     confirmation area (data-testid="retention-sweep-confirm"): a
 *     purge policy reads "This permanently deletes <table class>
 *     records older than <n> days. Type the policy name to confirm.",
 *     an anonymize policy "This anonymizes ...", and a null/empty
 *     policy name "Policy name is required to run a sweep." with the
 *     "Run sweep" button disabled forever (a null/empty name never
 *     matches); "Run sweep" (enabled only when the typed name equals
 *     the policy's name exactly) POSTs
 *     /api/retention-policies/<id>/sweep with no body while disabled,
 *     shows "Sweep <status>: <n> purged, <n> anonymized" on a 200
 *     (plus the run's error_detail when present) and then selects the
 *     row and reloads its runs, shows "A sweep for this policy is
 *     already running." on a 409 and the response's detail (or
 *     "Could not run the sweep.") on any other failure; "Cancel"
 *     closes the area without a request.  No "Run sweep now" button
 *     for a non-admin or a disabled policy, and clicking the button
 *     never selects the row.
 *
 * Every free-text value from the backend passes through
 * _esc() before it is embedded in innerHTML, so hostile payloads render as
 * inert text.  Null or missing fields render as empty text without raising.
 */
'use strict';

const Retention = {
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

    /** Retention period label: a finite number (or numeric string) -> "30 days";
     *  anything else -> '' so hostile/missing values render empty instead of throwing. */
    _periodLabel(days) {
        if (typeof days === 'number' && Number.isFinite(days)) {
            return days + ' days';
        }
        if (typeof days === 'string') {
            const trimmed = days.trim();
            if (trimmed !== '' && Number.isFinite(Number(trimmed))) {
                return trimmed + ' days';
            }
        }
        return '';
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

    /** Figure for a run's count: a finite number with thousands
     *  separators (toLocaleString('en-US'), so 1200 reads "1,200");
     *  null or a missing value an em dash; any other value as text.
     *  Never throws. */
    _figure(value) {
        if (value === null || value === undefined) return '\u2014';
        if (typeof value === 'number' && Number.isFinite(value)) {
            return value.toLocaleString('en-US');
        }
        return String(value);
    },

    /** Normalize a run's created_at to a finite number (newer = larger):
     *  finite numbers pass through, numeric strings are parsed, date strings
     *  are Date.parse'd; anything missing/invalid -> null (sorts last). */
    _createdKey(run) {
        const value = run && run.created_at;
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

    /** Sort runs newest created_at first (numbers and date strings);
     *  missing/invalid timestamps sort last, stable on ties. */
    _sortNewestFirst(runs) {
        return runs.slice().sort((left, right) => {
            const a = this._createdKey(left);
            const b = this._createdKey(right);
            if (a === null && b === null) return 0;
            if (a === null) return 1;
            if (b === null) return -1;
            return b - a;
        });
    },

    /** Boolean form of a truthy/falsy, boolean-ish is_enabled:
     *  true/1/"true"/"yes"/"1"/"enabled" -> true; everything else
     *  (false, 0, null, missing, "false", ...) -> false. Never throws. */
    _enabledBoolean(value) {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'number') return value !== 0;
        if (typeof value === 'string') {
            const normalized = value.trim().toLowerCase();
            return (
                normalized === 'true' ||
                normalized === 'yes' ||
                normalized === '1' ||
                normalized === 'enabled'
            );
        }
        return false;
    },

    /** "Enabled"/"Disabled" label for a boolean-ish is_enabled. */
    _enabledLabel(value) {
        return this._enabledBoolean(value) ? 'Enabled' : 'Disabled';
    },

    /** True when the current user holds the admin role (guarded so the
     *  panel degrades to read-only when Auth is unavailable). */
    _isAdmin() {
        return (
            typeof Auth !== 'undefined' &&
            typeof Auth.isAdmin === 'function' &&
            Auth.isAdmin()
        );
    },

    /** The response's `detail` as display text: a non-empty string passes
     *  through, FastAPI validation arrays are joined with "; ", anything
     *  else -> ''.  Never throws on odd bodies. */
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

    // ---- admin controls (issue #729) ----------------------------------------

    /** The Enabled box's hint in the add/edit form: a new policy starts
     *  off, and once on the worker applies it on its next pass; a purge
     *  permanently deletes the records it covers.  Set as text, never
     *  HTML. */
    _ENABLED_HINT:
        'A new policy starts off. Once on, the worker applies it on its next pass; a purge permanently deletes the records it covers.',

    /** The delete confirmation's consequence: the policy's sweeps stop,
     *  so the records it covers are kept unless another policy covers
     *  them; its past runs stay in the run history.  Set as text, never
     *  HTML. */
    _DELETE_CONSEQUENCE:
        'Its sweeps stop, so the records it covers are kept unless another policy covers them; its past runs stay in the run history.',

    _TABLE_CLASSES: [
        'connection_tests',
        'runs',
        'discovery_runs',
        'ingested_records',
        'ingested_payloads',
        'field_profiles',
    ],
    _ACTIONS: ['purge', 'anonymize'],
    _SCOPES: ['class', 'dataset'],

    /** Word form of a table class, or the stored value when it has no
     *  word form. */
    _classLabel(value) {
        const known = {
            connection_tests: 'Connection tests',
            runs: 'Pipeline runs',
            discovery_runs: 'Discovery runs',
            ingested_records: 'Load log entries',
            ingested_payloads: 'Loaded rows',
            field_profiles: 'Field profiles',
        };
        return typeof value === 'string' && Object.prototype.hasOwnProperty.call(known, value)
            ? known[value]
            : this._text(value);
    },

    /** Word form of an action, or the stored value when it has no
     *  word form. */
    _actionLabel(value) {
        const known = { purge: 'Purge', anonymize: 'Anonymize' };
        return typeof value === 'string' && Object.prototype.hasOwnProperty.call(known, value)
            ? known[value]
            : this._text(value);
    },

    /** Word form of a scope, or the stored value when it has no word
     *  form. */
    _scopeLabel(value) {
        const known = { class: 'All records', dataset: 'One dataset' };
        return typeof value === 'string' && Object.prototype.hasOwnProperty.call(known, value)
            ? known[value]
            : this._text(value);
    },

    /** "Add policy" toolbar button (admin only, rendered by init()). */
    _renderAddButton() {
        return '<div class="wh-retention-toolbar">'
            + '<button type="button" data-action="add-policy"'
            + ' data-testid="retention-add-policy" data-requires-role="admin">Add policy</button>'
            + '</div>';
    },

    /** The policies' empty state's "Add a policy" button (admin only,
     *  rendered with the empty state): opens the form exactly as the
     *  toolbar's Add policy does. */
    _renderPoliciesStartButton() {
        return ' <button type="button" class="btn btn-secondary"'
            + ' data-action="add-policy" data-testid="retention-policies-start"'
            + ' data-requires-role="admin">Add a policy</button>';
    },

    /** The row's "Delete" button (admin only). */
    _renderDeleteButton() {
        return '<button type="button" data-action="delete"'
            + ' data-testid="retention-policy-delete" data-requires-role="admin">Delete</button>';
    },

    /** The row's "Run sweep now" button (admin only, issue #703);
     *  rendered only for an enabled policy. */
    _renderSweepNowButton() {
        return ' <button type="button" data-action="sweep-now"'
            + ' data-testid="retention-policy-sweep-now" data-requires-role="admin">Run sweep now</button>';
    },

    /** The row's "Edit" button (admin only, issue #699). */
    _renderEditButton() {
        return '<button type="button" data-action="edit"'
            + ' data-testid="retention-policy-edit" data-requires-role="admin">Edit</button> ';
    },

    /** The row's full admin actions cell: the "Edit" then "Delete"
     *  buttons (issue #729/#699) and, for an enabled policy, the
     *  "Run sweep now" button (issue #703).  The delete confirm UI
     *  temporarily replaces this cell, and Cancel and a failed delete
     *  restore it complete, so the Edit button is never lost from the
     *  row. */
    _renderRowActions(policy) {
        let html = this._renderEditButton() + this._renderDeleteButton();
        if (this._enabledBoolean(policy && policy.is_enabled)) {
            html += this._renderSweepNowButton();
        }
        return html;
    },

    /** The row's "Enable"/"Disable" toggle (admin only, issue #699):
     *  "Disable" when the policy is enabled, "Enable" when disabled. */
    _renderToggleEnabledButton(policy) {
        const label = this._enabledBoolean(policy && policy.is_enabled)
            ? 'Disable'
            : 'Enable';
        return ' <button type="button" data-action="toggle-enabled"'
            + ' data-testid="retention-policy-toggle" data-requires-role="admin">'
            + label + '</button>';
    },

    /** Inline delete confirmation: the question "Delete <name>?" (name
     *  escaped) in its own span, the consequence sentence
     *  _DELETE_CONSEQUENCE (set as text) in a span of its own on a line of
     *  its own, then the "Confirm delete" and "Cancel" buttons.  Its
     *  sibling in the module is the form's Enabled hint _ENABLED_HINT
     *  (set as text), standing under the Enabled box in the same field,
     *  the box's aria-describedby pointing at the hint's id. */
    _renderDeleteConfirm(policy) {
        const name = this._text(policy && policy.name);
        const safeId = this._safeId(policy && policy.id);
        return '<div class="wh-retention-delete-confirm">'
            + '<span id="retention-policy-delete-text-' + safeId + '" data-testid="retention-policy-delete-text">Delete '
            + this._esc(name) + '?</span> '
            + '<span id="retention-policy-delete-consequence-' + safeId + '" class="wh-retention-delete-consequence"'
            + ' data-testid="retention-policy-delete-consequence">'
            + this._esc(this._DELETE_CONSEQUENCE) + '</span> '
            + '<div class="wh-retention-confirm-actions">'
            + '<button type="button" data-action="delete-confirm"'
            + ' data-testid="retention-policy-delete-confirm">Confirm delete</button> '
            + '<button type="button" data-action="delete-cancel"'
            + ' data-testid="retention-policy-delete-cancel"'
            + ' aria-describedby="retention-policy-delete-text-' + safeId + ' retention-policy-delete-consequence-' + safeId + '">Cancel</button>'
            + '</div></div>';
    },

    /** A stable suffix for an element id derived from a policy id. */
    _safeId(value) {
        const safe = this._text(value).replace(/[^A-Za-z0-9_-]/g, '-');
        return safe === '' ? 'row' : safe;
    },

    /** The records named in words for a table class. */
    _recordPhrase(tableClass) {
        const known = {
            connection_tests: 'connection tests',
            runs: 'pipeline runs',
            discovery_runs: 'discovery runs',
            ingested_records: 'load log entries',
            ingested_payloads: 'loaded rows',
            field_profiles: 'field profiles',
        };
        if (typeof tableClass === 'string' && Object.prototype.hasOwnProperty.call(known, tableClass)) {
            return known[tableClass];
        }
        return this._text(tableClass) + ' records';
    },

    /** The first sentence of the sweep confirmation: the verb for the
     *  action, the records in words and the retention period.  A null
     *  table class or period renders as empty text without throwing. */
    _sweepFirstSentence(policy) {
        const action = policy && typeof policy.action === 'string'
            ? policy.action
            : '';
        const verb = action === 'purge'
            ? 'permanently deletes'
            : action === 'anonymize'
                ? 'anonymizes'
                : 'sweeps';
        return 'This ' + verb + ' '
            + this._recordPhrase(policy && policy.table_class)
            + ' older than '
            + this._text(policy && policy.retention_period_days)
            + ' days.';
    },

    /** The sweep confirmation sentence for a policy with a non-empty
     *  name: the first sentence plus "Type the policy name to confirm."
     *  A null table class or period renders as empty text without throwing. */
    _sweepConfirmSentence(policy) {
        return this._sweepFirstSentence(policy) + ' Type the policy name to confirm.';
    },

    /** The row's sweep confirmation area (issue #703): the confirm
     *  sentence (or "Policy name is required to run a sweep." when the
     *  policy's name is null/empty), the name input, the "Run sweep"
     *  button (disabled until the input equals the policy's name
     *  exactly; a null/empty name never matches) and the "Cancel"
     *  button. */
    _renderSweepConfirm(policy) {
        const name = policy && policy.name !== null && policy.name !== undefined
            ? String(policy.name)
            : '';
        const sentence = name === ''
            ? 'Policy name is required to run a sweep.'
            : this._sweepConfirmSentence(policy);
        const safeId = this._safeId(policy && policy.id);
        return '<div class="wh-retention-sweep-confirm" data-testid="retention-sweep-confirm">'
            + '<span id="retention-sweep-confirm-text-' + safeId + '" data-testid="retention-sweep-confirm-text">'
            + this._esc(sentence) + '</span> '
            + '<span class="wh-retention-figures" data-testid="retention-figures" role="status">Counting the rows that a sweep would delete\u2026</span> '
            + '<input type="text" data-testid="retention-sweep-name"'
            + ' aria-label="Policy name" aria-describedby="retention-sweep-confirm-text-' + safeId + '" autocomplete="off" spellcheck="false"> '
            + '<div class="wh-retention-confirm-actions">'
            + '<button type="button" data-action="sweep-run"'
            + ' data-testid="retention-sweep-run" disabled>Run sweep</button> '
            + '<button type="button" data-action="sweep-cancel"'
            + ' data-testid="retention-sweep-cancel">Cancel</button>'
            + '</div>'
            + '</div>';
    },

    /** The enable confirmation for a disabled policy: the question,
     *  the preview figures (loading until the preview answers) and the
     *  Confirm enable / Cancel buttons.  Confirm enable starts locked
     *  with aria-disabled while the preview is out. */
    _renderEnableConfirm(policy) {
        const name = this._text(policy && policy.name);
        const safeId = this._safeId(policy && policy.id);
        const text = 'Enable ' + name + '? The worker then sweeps it on its next pass, and again on schedule. '
            + this._sweepFirstSentence(policy);
        return '<div class="wh-retention-enable-confirm" data-testid="retention-enable-confirm">'
            + '<span id="retention-enable-text-' + safeId + '" data-testid="retention-enable-text">'
            + this._esc(text) + '</span> '
            + '<span class="wh-retention-figures" data-testid="retention-figures" role="status">Counting the rows that a sweep would delete\u2026</span> '
            + '<div class="wh-retention-confirm-actions">'
            + '<button type="button" data-action="enable-yes"'
            + ' data-testid="retention-enable-yes" aria-disabled="true">Confirm enable</button> '
            + '<button type="button" data-action="enable-cancel"'
            + ' data-testid="retention-enable-cancel"'
            + ' aria-describedby="retention-enable-text-' + safeId + '">Cancel</button>'
            + '</div></div>';
    },

    /** The row's sweep result note after a 200 (issue #703):
     *  "Sweep <status>: <n> purged, <n> anonymized" from the returned
     *  run's status, records_purged and records_anonymized, plus its
     *  error_detail as a second line when present. */
    _renderSweepResult(run) {
        const detail = this._text(run && run.error_detail);
        return '<span data-testid="retention-sweep-result">Sweep '
            + this._esc(this._text(run && run.status))
            + ': '
            + this._esc(this._text(run && run.records_purged))
            + ' purged, '
            + this._esc(this._text(run && run.records_anonymized))
            + ' anonymized</span>'
            + (detail === ''
                ? ''
                : '<div class="wh-retention-run-error" data-testid="retention-sweep-error">'
                    + this._esc(detail) + '</div>');
    },

    /** Options for the dataset select: a "Choose a dataset" placeholder
     *  (value "") first, then each dataset sorted by display label
     *  with its label (from `labelFor`, or its name) and its id as
     *  value; entries without an id are skipped. */
    _renderDatasetOptions(datasets, labelFor) {
        let html = '<option value="">Choose a dataset</option>';
        if (!Array.isArray(datasets)) return html;
        const entries = [];
        for (let i = 0; i < datasets.length; i++) {
            const dataset = datasets[i];
            if (!dataset || typeof dataset !== 'object') continue;
            if (dataset.id === null || dataset.id === undefined) continue;
            entries.push(dataset);
        }
        const labelOf = (dataset) => {
            const label = typeof labelFor === 'function' ? labelFor(dataset) : '';
            if (typeof label === 'string' && label !== '') return label;
            return dataset.name === null || dataset.name === undefined ? '' : String(dataset.name);
        };
        entries.sort((left, right) => {
            const byLabel = labelOf(left).toLowerCase().localeCompare(labelOf(right).toLowerCase());
            return byLabel !== 0 ? byLabel : String(left.id).localeCompare(String(right.id));
        });
        for (let i = 0; i < entries.length; i++) {
            const dataset = entries[i];
            const id = String(dataset.id);
            let label = labelOf(dataset);
            if (label === '') label = id;
            html += '<option value="' + this._esc(id) + '">'
                + this._esc(label) + '</option>';
        }
        return html;
    },

    /** The add-policy form plus its (initially hidden) error note.
     *  `datasetsFailed` (no successful GET /api/datasets list yet)
     *  disables the dataset select and makes its placeholder say so.
     *  The action select offers Purge only, plus the edited policy's
     *  own action when it differs.  The Enabled box carries no checked
     *  attribute (a new policy starts off), and the hint _ENABLED_HINT
     *  (set as text) stands under the box in the same field, the box's
     *  aria-describedby pointing at the hint's id; an edit pre-fills
     *  the box with the policy's own state.  The error note stands
     *  beside the buttons, inside the form.  The form is novalidate so
     *  the JS validation below surfaces problems in
     *  data-testid="retention-form-error" instead of a native bubble. */
    _renderForm(datasets, datasetsFailed, labelFor, ownAction) {
        const optionHtml = (values, labelFn) => values
            .map(
                (value) =>
                    '<option value="' + this._esc(value) + '">'
                    + this._esc(labelFn(value)) + '</option>'
            )
            .join('');
        const actionValues = ['purge'];
        if (ownAction && String(ownAction) !== 'purge') actionValues.push(String(ownAction));
        const datasetDisabled = datasetsFailed ? ' disabled' : '';
        const datasetOptions = datasetsFailed
            ? '<option value="">Could not load datasets.</option>'
            : this._renderDatasetOptions(datasets, labelFor);
        return '<form class="wh-retention-form" data-testid="retention-policy-form" novalidate>'
            + '<div class="wh-retention-field"><label>Policy name'
            + '<input type="text" data-testid="retention-form-name" required></label></div>'
            + '<div class="wh-retention-field"><label>Records'
            + '<select data-testid="retention-form-table-class">'
            + optionHtml(this._TABLE_CLASSES, (value) => this._classLabel(value)) + '</select></label></div>'
            + '<div class="wh-retention-field"><label>Action'
            + '<select data-testid="retention-form-action">'
            + optionHtml(actionValues, (value) => this._actionLabel(value)) + '</select></label></div>'
            + '<div class="wh-retention-field"><label>Retention period (days)'
            + '<input type="number" data-testid="retention-form-period" required min="1"></label></div>'
            + '<div class="wh-retention-field" data-testid="retention-form-scope-wrap" hidden><label>Applies to'
            + '<select data-testid="retention-form-scope">'
            + optionHtml(this._SCOPES, (value) => this._scopeLabel(value)) + '</select></label></div>'
            + '<div class="wh-retention-field" data-testid="retention-form-dataset-wrap" hidden>'
            + '<label>Dataset'
            + '<select data-testid="retention-form-dataset"' + datasetDisabled + '>'
            + datasetOptions + '</select></label></div>'
            + '<div class="wh-retention-field wh-retention-field-enabled"><label><input type="checkbox"'
            + ' data-testid="retention-form-enabled"'
            + ' aria-describedby="retention-form-enabled-hint"> Enabled</label>'
            + '<p class="wh-retention-hint" id="retention-form-enabled-hint"'
            + ' data-testid="retention-form-enabled-hint">'
            + this._esc(this._ENABLED_HINT) + '</p></div>'
            + '<div class="wh-retention-form-figures" data-testid="retention-form-figures" role="status"></div>'
            + '<div class="wh-retention-form-actions">'
            + '<button type="submit" data-testid="retention-form-save">Save policy</button>'
            + '<button type="button" data-action="cancel-policy"'
            + ' data-testid="retention-form-cancel">Cancel</button>'
            + '<div class="wh-retention-form-error" id="retention-form-error"'
            + ' data-testid="retention-form-error" role="alert" hidden></div>'
            + '</div>'
            + '</form>';
    },

    /** Pre-fill the add/edit form with the policy's current values
     *  (issue #699): name, table class, action, retention period, scope,
     *  dataset and enabled state.  The table class, the action and the
     *  dataset offer the policy's own value when no option matches it (a
     *  legacy value; a dataset that is deleted or whose list is still
     *  out), so the form shows what the policy holds and a save cannot
     *  substitute another value. */
    _prefillForm(form, policy) {
        /** Set `select` to `value` when an option matches it.  With
         *  offerMissing, a non-empty value with no matching option is
         *  offered as a new option and selected (property assignment, so
         *  hostile values stay inert text). */
        const setSelect = (selector, value, offerMissing, labelFor) => {
            const select = form.querySelector(selector);
            if (!select || value === null || value === undefined) return;
            const wanted = String(value);
            for (let i = 0; i < select.options.length; i++) {
                if (select.options[i].value === wanted) {
                    select.value = wanted;
                    return;
                }
            }
            if (!offerMissing || wanted === '') return;
            const option = document.createElement('option');
            option.value = wanted;
            option.textContent = typeof labelFor === 'function' ? labelFor(wanted) : wanted;
            select.appendChild(option);
            select.value = wanted;
        };
        const nameInput = form.querySelector('[data-testid="retention-form-name"]');
        if (nameInput) nameInput.value = this._text(policy && policy.name);
        const periodInput = form.querySelector('[data-testid="retention-form-period"]');
        if (periodInput) {
            periodInput.value = this._text(policy && policy.retention_period_days);
        }
        // The table class and action are fixed option lists: the policy's
        // actual value is offered when it is not among them, so the form
        // shows what the policy holds and a save preserves it.
        setSelect('[data-testid="retention-form-table-class"]', policy && policy.table_class, true,
            (value) => this._classLabel(value));
        setSelect('[data-testid="retention-form-action"]', policy && policy.action, true,
            (value) => this._actionLabel(value));
        setSelect(
            '[data-testid="retention-form-scope"]',
            policy && policy.scope === 'dataset' ? 'dataset' : 'class'
        );
        // The dataset select lists the loaded datasets, which need not hold
        // the policy's own; offering it under its raw id keeps the form on
        // that dataset, so saving the rest of the policy cannot silently
        // move it to another one.
        setSelect('[data-testid="retention-form-dataset"]', policy && policy.dataset_id, true);
        const enabledInput = form.querySelector('[data-testid="retention-form-enabled"]');
        if (enabledInput) {
            enabledInput.checked = this._enabledBoolean(policy && policy.is_enabled);
        }
    },

    /** Handle an add-policy or edit-policy form submission: validate in
     *  order (name, period below 1, period not whole or over 36,500,
     *  then a dataset scope with no list or no dataset chosen), then
     *  send exactly { name, table_class, action, retention_period_days
     *  (number), scope, dataset_id, is_enabled } -- POST
     *  /api/retention-policies to create, or PUT
     *  /api/retention-policies/<id> when policyId is present.  On
     *  success the saved policy is returned and the caller closes the
     *  form; on failure the form stays open and the error note shows
     *  (a 409 reads "These records already have a policy.", any other
     *  refusal its detail or "Could not save the policy.").  `ui`
     *  carries the form's error, saving and preview-lock handling.
     *  Never throws on hostile input. */
    async _savePolicy(form, errEl, datasetsFailed, onSaved, policyId, ui) {
        const options = ui || {};
        const showError = typeof options.showError === 'function'
            ? options.showError
            : (message) => { errEl.textContent = message; errEl.hidden = false; };
        const setSaving = typeof options.setSaving === 'function' ? options.setSaving : () => {};
        const previewLocked = typeof options.previewLocked === 'function'
            ? options.previewLocked : () => false;
        const getDatasetsFailed = typeof options.getDatasetsFailed === 'function'
            ? options.getDatasetsFailed : () => datasetsFailed;
        const nameInput = form.querySelector('[data-testid="retention-form-name"]');
        const tableClassSel = form.querySelector('[data-testid="retention-form-table-class"]');
        const actionSel = form.querySelector('[data-testid="retention-form-action"]');
        const periodInput = form.querySelector('[data-testid="retention-form-period"]');
        const scopeSel = form.querySelector('[data-testid="retention-form-scope"]');
        const scopeWrap = form.querySelector('[data-testid="retention-form-scope-wrap"]');
        const datasetSel = form.querySelector('[data-testid="retention-form-dataset"]');
        const enabledInput = form.querySelector('[data-testid="retention-form-enabled"]');

        const name = (nameInput && nameInput.value ? nameInput.value : '').trim();
        if (name === '') {
            showError('Name is required.', nameInput);
            return null;
        }
        const periodRaw = (periodInput && periodInput.value ? periodInput.value : '').trim();
        const period = Number(periodRaw);
        if (periodRaw === '' || !Number.isFinite(period) || period < 1) {
            showError('Retention period must be at least 1 day.', periodInput);
            return null;
        }
        if (!Number.isInteger(period) || period > 36500) {
            showError('Retention period must be a whole number of days, at most 36,500.', periodInput);
            return null;
        }
        const scope = scopeWrap && scopeWrap.hidden
            ? 'class'
            : (scopeSel && scopeSel.value === 'dataset' ? 'dataset' : 'class');
        if (scope === 'dataset' && getDatasetsFailed()) {
            showError('Could not load datasets.', scopeSel);
            return null;
        }
        if (scope === 'dataset' && (!datasetSel || datasetSel.value === '')) {
            showError('Choose a dataset.', datasetSel);
            return null;
        }
        if (previewLocked()) return null;
        const body = {
            name: name,
            table_class: tableClassSel ? tableClassSel.value : '',
            action: actionSel ? actionSel.value : '',
            retention_period_days: period,
            scope: scope,
            dataset_id:
                scope === 'dataset' && datasetSel && datasetSel.value !== ''
                    ? datasetSel.value
                    : null,
            is_enabled: enabledInput ? enabledInput.checked === true : false,
        };
        setSaving(true);
        let res;
        try {
            res = policyId
                ? await ApiClient.put(
                      '/retention-policies/' + encodeURIComponent(policyId),
                      body
                  )
                : await ApiClient.post('/retention-policies', body);
        } catch (_err) {
            setSaving(false);
            showError('Could not save the policy.');
            return null;
        }
        setSaving(false);
        if (res && res.ok) {
            const saved = res.data && typeof res.data === 'object' && !Array.isArray(res.data)
                ? res.data : {};
            if (saved.id === null || saved.id === undefined) {
                saved.id = policyId;
                saved.name = name;
            }
            if (typeof onSaved === 'function') await onSaved(saved);
            return saved;
        }
        if (res && res.status === 409) {
            showError('These records already have a policy.', tableClassSel);
            return null;
        }
        const detail = res ? this._detailText(res._responseBody) : '';
        showError(detail !== '' ? detail : 'Could not save the policy.');
        return null;
    },

    // ---- renderers (data -> HTML) ------------------------------------------

    /** Build id -> display label for the table's Dataset column:
     *  every dataset carrying an id is mapped under String(ds.id) to
     *  its trimmed, non-empty name; when several datasets share a
     *  name, each with a known source gets " (source name)" appended.
     *  Entries without an id or without a usable name are skipped.
     *  Hostile entries (odd types) never raise. */
    _datasetNameMap(datasets, sourcesById) {
        const map = new Map();
        if (!Array.isArray(datasets)) return map;
        const counts = new Map();
        const usable = [];
        for (let i = 0; i < datasets.length; i++) {
            const dataset = datasets[i];
            if (!dataset || typeof dataset !== 'object') continue;
            if (dataset.id === null || dataset.id === undefined) continue;
            const name = dataset.name === null || dataset.name === undefined
                ? ''
                : String(dataset.name).trim();
            if (name === '') continue;
            usable.push({ id: String(dataset.id), name, sourceId: dataset.source_id });
            counts.set(name, (counts.get(name) || 0) + 1);
        }
        for (let i = 0; i < usable.length; i++) {
            const entry = usable[i];
            let label = entry.name;
            if ((counts.get(entry.name) || 0) > 1
                && entry.sourceId !== null && entry.sourceId !== undefined
                && String(entry.sourceId) !== ''
                && sourcesById && typeof sourcesById.get === 'function') {
                const source = sourcesById.get(String(entry.sourceId));
                const sourceName = source && typeof source === 'object'
                    ? (source.name === null || source.name === undefined ? '' : String(source.name).trim())
                    : '';
                if (sourceName !== '') label = entry.name + ' (' + sourceName + ')';
            }
            map.set(entry.id, label);
        }
        return map;
    },

    /** Dataset column label for a policy's dataset_id: '' for a
     *  null/empty id (a class-scoped policy), the dataset's name when
     *  its id is in datasetNames, otherwise the id itself as text — a
     *  deleted dataset shows its raw id, not nothing. */
    _datasetLabel(datasetId, datasetNames) {
        if (datasetId === null || datasetId === undefined) return '';
        const id = String(datasetId);
        if (id === '') return '';
        if (datasetNames && typeof datasetNames.get === 'function') {
            const name = datasetNames.get(id);
            if (name !== undefined) return name;
        }
        return id;
    },

    _renderPolicyTable(policies, isAdmin, datasetNames) {
        const admin = isAdmin === true;
        let html = '<table class="wh-retention-table" data-testid="retention-policy-table">';
        html += '<colgroup><col style="width:14%"><col style="width:10%"><col style="width:11%"><col style="width:9%"><col style="width:11%"><col style="width:8%"><col style="width:13%"><col style="width:24%"></colgroup>';
        html += '<thead><tr>'
            + '<th>Name</th>'
            + '<th>Dataset</th>'
            + '<th>Records</th>'
            + '<th>Action</th>'
            + '<th>Retention period</th>'
            + '<th>Applies to</th>'
            + '<th>Status</th>'
            + '<th>' + (admin ? 'Actions' : '') + '</th>'
            + '</tr></thead>';
        html += '<tbody>';
        for (let i = 0; i < policies.length; i++) {
            const policy = policies[i] || {};
            html += '<tr class="wh-retention-row" data-testid="retention-policy-row" data-id="'
                + this._esc(this._text(policy.id)) + '" tabindex="0">'
                + '<td data-testid="retention-policy-name">' + this._esc(this._text(policy.name)) + '</td>'
                + '<td data-testid="retention-policy-dataset">' + this._esc(this._datasetLabel(policy.dataset_id, datasetNames)) + '</td>'
                + '<td data-testid="retention-policy-table-class">' + this._esc(this._classLabel(policy.table_class)) + '</td>'
                + '<td data-testid="retention-policy-action">' + this._esc(this._actionLabel(policy.action)) + '</td>'
                + '<td data-testid="retention-policy-period">' + this._esc(this._periodLabel(policy.retention_period_days)) + '</td>'
                + '<td data-testid="retention-policy-scope">' + this._esc(this._scopeLabel(policy.scope)) + '</td>'
                + '<td data-testid="retention-policy-enabled">'
                + '<div class="wh-retention-enabled-group">'
                + '<span data-testid="retention-policy-enabled-label">'
                + this._enabledLabel(policy.is_enabled) + '</span>'
                + (admin ? this._renderToggleEnabledButton(policy) : '')
                + '</div>'
                + '</td>'
                + '<td data-testid="retention-policy-actions">'
                + '<div class="wh-retention-actions-group">'
                + (admin ? this._renderRowActions(policy) : '')
                + '</div>'
                + '</td>'
                + '</tr>';
        }
        html += '</tbody></table>';
        return html;
    },

    /** The runs table: one <table class="wh-retention-table
     *  wh-retention-runs-table" data-testid="retention-runs-table"> — a
     *  header row of the six columns (Run, Trigger, Status, Purged,
     *  Anonymized, Ran at; Purged and Anonymized classed is-num) and one
     *  body row per run, in the order given.  A run with an error detail
     *  marks its row has-error and puts the detail in a row of its own
     *  (wh-retention-run-error-row) right after the run's row. */
    _renderRunRows(runs) {
        let html = '<table class="wh-retention-table wh-retention-runs-table" data-testid="retention-runs-table">';
        html += '<thead><tr>'
            + '<th scope="col">Run</th>'
            + '<th scope="col">Trigger</th>'
            + '<th scope="col">Status</th>'
            + '<th scope="col" class="is-num">Purged</th>'
            + '<th scope="col" class="is-num">Anonymized</th>'
            + '<th scope="col">Ran at</th>'
            + '</tr></thead><tbody>';
        for (let i = 0; i < runs.length; i++) {
            const run = runs[i] || {};
            const detail = this._text(run.error_detail);
            html += '<tr class="wh-retention-run-row' + (detail !== '' ? ' has-error' : '') + '" data-testid="retention-run-row" data-id="'
                + this._esc(this._text(run.id)) + '">'
                + '<td data-testid="retention-run-name">' + this._esc(this._text(run.name)) + '</td>'
                + '<td data-testid="retention-run-trigger">' + this._esc(this._text(run.trigger)) + '</td>'
                + '<td data-testid="retention-run-status">' + this._esc(this._text(run.status)) + '</td>'
                + '<td class="is-num" data-testid="retention-run-purged">' + this._esc(this._figure(run.records_purged)) + '</td>'
                + '<td class="is-num" data-testid="retention-run-anonymized">' + this._esc(this._figure(run.records_anonymized)) + '</td>'
                + '<td data-testid="retention-run-created" title="' + this._esc(this._text(run.created_at)) + '">'
                    + this._esc(this._stamp(run.created_at)) + '</td>'
                + '</tr>';
            if (detail !== '') {
                html += '<tr class="wh-retention-run-error-row">'
                    + '<td class="wh-retention-run-error" data-testid="retention-run-error" colspan="6">'
                    + this._esc(detail) + '</td></tr>';
            }
        }
        html += '</tbody></table>';
        return html;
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
     *  no text, so the region never empties and refills.  It carries
     *  no form control, button or link. */
    _skeletonRows(name) {
        return '<div class="wh-skel-list" data-testid="' + name + '-loading" aria-hidden="true">'
            + '<div class="wh-skel"></div>'
            + '<div class="wh-skel wh-skel-short"></div>'
            + '<div class="wh-skel wh-skel-wide"></div>'
            + '</div>';
    },

    /** The empty list's state: one .wh-empty-state element (the given
     *  data-testid) holding an h3.wh-empty-state-title and a
     *  p.wh-empty-state-copy, styled by the shared empty state alone;
     *  `startHtml` (the policies' admin-only "Add a policy" button) is
     *  appended when given, so there is nothing else to press. */
    _emptyState(testid, title, copy, startHtml) {
        return '<div class="wh-empty-state" data-testid="' + testid + '">'
            + '<h3 class="wh-empty-state-title">' + this._esc(title) + '</h3>'
            + '<p class="wh-empty-state-copy">' + this._esc(copy) + '</p>'
            + (startHtml || '')
            + '</div>';
    },

    // ---- init ----------------------------------------------------------------

    /**
     * Boot the panel: load the policy list and the dataset list (the
     * Dataset column's names for every signed-in user, the add-policy
     * form's select for an admin), wire row selection plus the admin
     * add/delete controls.  Called from studio.html on DOMContentLoaded
     * like the other Studio modules.
     */
    async init() {
        const section = document.querySelector('[data-panel="retention"]');
        if (!section) return;
        const tableHost = section.querySelector('[data-testid="retention-policy-table-wrap"]');
        const runsHost = section.querySelector('[data-testid="retention-runs"]');
        if (!tableHost || !runsHost) return;

        const isAdmin = this._isAdmin();
        let datasets = [];
        let datasetsFailed = false;
        let hasDatasets = false;
        let sourcesById = new Map();
        let datasetsSeq = 0;
        let sourcesSeq = 0;
        let sourcesSignature = null;
        let sourcesLoadingSignature = null;
        let latestPolicies = null;
        let deferredPolicies = null;
        let deferredFailed = false;
        let deferredRes = null;
        let formClosing = false;
        let formCleanup = null;
        // The Dataset column's names by dataset id, filled when
        // GET /api/datasets answers; a row whose id has no name (or
        // whose read failed) falls back to the raw id.
        let datasetNameById = new Map();
        let policyById = new Map();

        let renderSeq = 0;

        // The table's own read counter: an answer a newer table read
        // superseded must neither update the region nor clear its busy
        // mark, so the table keeps a counter separate from the runs'.
        let policiesSeq = 0;
        // The id of the policy whose run rows are on screen, or null
        // (the prompt, the skeleton, the empty line or the error note).
        // A re-read of that policy's runs (a re-selection or a sweep)
        // keeps the rows on screen until the answer; any other read
        // goes to the skeleton.
        let runsForPolicyId = null;
        // The policies list the table last rendered (null before the
        // first successful read and again after a failed one): closing
        // the open form restores it instead of sending another read.
        let lastPolicies = null;
        // The id of the policy the open form edits (null when adding):
        // closing the form returns the focus to that row's Edit button.
        let formPolicyId = null;
        // The id of the policy whose row is chosen, kept across redraws
        // of the table so the choice survives a re-read.
        let selectedPolicyId = null;
        // Where the focus should go after the next redraw: set by a
        // successful toggle or delete, and consumed by renderTable
        // only when the keyboard is still with the action's row (or
        // on nothing at all); otherwise the focus captured at the
        // redraw is restored as after any redraw.
        let pendingFocus = null;
        // The ids of rows with a question open: while any is open the
        // section carries the marker the narrow-height layout keys on
        // and the table fits the visible region.
        const openConfirmIds = new Set();
        const previewSeqById = new Map();

        const policyFromId = (id) => policyById.get(String(id)) || {};

        const datasetLabelFor = (dataset) => {
            if (!dataset || typeof dataset !== 'object' || dataset.id === null || dataset.id === undefined) return '';
            const label = this._datasetNameMap(datasets, sourcesById).get(String(dataset.id));
            if (label) return label;
            return dataset.name === null || dataset.name === undefined ? '' : String(dataset.name).trim();
        };

        const refreshFormDatasets = (form) => {
            if (!form || !form.isConnected) return;
            const datasetSel = form.querySelector('[data-testid="retention-form-dataset"]');
            if (!datasetSel) return;
            const previous = datasetSel.value;
            datasetSel.innerHTML = datasetsFailed
                ? '<option value="">Could not load datasets.</option>'
                : this._renderDatasetOptions(datasets, datasetLabelFor);
            datasetSel.disabled = datasetsFailed;
            if (previous !== '') {
                let found = false;
                for (let i = 0; i < datasetSel.options.length; i++) {
                    if (datasetSel.options[i].value === previous) { found = true; break; }
                }
                if (found) {
                    datasetSel.value = previous;
                } else {
                    const option = document.createElement('option');
                    option.value = previous;
                    option.textContent = previous;
                    datasetSel.appendChild(option);
                    datasetSel.value = previous;
                }
            }
        };

        const loadSourcesIfNeeded = async () => {
            if (!Array.isArray(datasets)) return;
            const counts = new Map();
            for (let i = 0; i < datasets.length; i++) {
                const dataset = datasets[i];
                if (!dataset || typeof dataset !== 'object' || dataset.id === null || dataset.id === undefined) continue;
                if (dataset.name === null || dataset.name === undefined) continue;
                const name = String(dataset.name).trim();
                if (name !== '') counts.set(name, (counts.get(name) || 0) + 1);
            }
            const duplicateSourceIds = [];
            for (let i = 0; i < datasets.length; i++) {
                const dataset = datasets[i];
                if (!dataset || typeof dataset !== 'object') continue;
                if (dataset.name === null || dataset.name === undefined) continue;
                const name = String(dataset.name).trim();
                if ((counts.get(name) || 0) > 1
                    && dataset.source_id !== null && dataset.source_id !== undefined
                    && String(dataset.source_id) !== '') {
                    duplicateSourceIds.push(String(dataset.source_id));
                }
            }
            if (!duplicateSourceIds.length) return;
            const signature = Array.from(new Set(duplicateSourceIds)).sort().join('\n');
            if (signature === sourcesSignature || signature === sourcesLoadingSignature) return;
            sourcesLoadingSignature = signature;
            const seq = ++sourcesSeq;
            let res = null;
            try { res = await ApiClient.get('/sources'); } catch (_err) { res = null; }
            if (seq !== sourcesSeq || sourcesLoadingSignature !== signature) return;
            sourcesLoadingSignature = null;
            if (!res || !res.ok || !Array.isArray(res.data)) return;
            sourcesSignature = signature;
            const next = new Map();
            for (let i = 0; i < res.data.length; i++) {
                const source = res.data[i];
                if (!source || typeof source !== 'object') continue;
                if (source.id === null || source.id === undefined) continue;
                next.set(String(source.id), {
                    name: source.name === null || source.name === undefined ? '' : String(source.name).trim(),
                });
            }
            sourcesById = next;
            datasetNameById = this._datasetNameMap(datasets, sourcesById);
            applyDatasetNames(datasetNameById);
            const openFormEl = tableHost.querySelector('[data-testid="retention-policy-form"]');
            if (openFormEl) refreshFormDatasets(openFormEl);
        };

        const loadDatasets = async () => {
            const seq = ++datasetsSeq;
            let res = null;
            try { res = await ApiClient.get('/datasets'); } catch (_err) { res = null; }
            if (seq !== datasetsSeq) return res;
            if (!res || !res.ok || !Array.isArray(res.data)) {
                if (!hasDatasets) {
                    datasetsFailed = true;
                    datasets = [];
                }
                const openFormEl = tableHost.querySelector('[data-testid="retention-policy-form"]');
                if (openFormEl && !hasDatasets) refreshFormDatasets(openFormEl);
                return res;
            }
            datasets = res.data;
            hasDatasets = true;
            datasetsFailed = false;
            datasetNameById = this._datasetNameMap(datasets, sourcesById);
            applyDatasetNames(datasetNameById);
            const openFormEl = tableHost.querySelector('[data-testid="retention-policy-form"]');
            if (openFormEl) refreshFormDatasets(openFormEl);
            loadSourcesIfNeeded();
            return res;
        };

        const captureFocus = () => {
            const active = document.activeElement;
            if (!active || active === document.body) return { kind: 'none' };
            if (!tableHost.contains(active)) return { kind: 'outside' };
            const row = typeof active.closest === 'function'
                ? active.closest('[data-testid="retention-policy-row"]')
                : null;
            if (!row) {
                return {
                    rowId: null,
                    testid: typeof active.getAttribute === 'function'
                        ? active.getAttribute('data-testid') : null,
                    action: typeof active.getAttribute === 'function'
                        ? active.getAttribute('data-action') : null,
                };
            }
            if (active === row) return { rowId: String(row.dataset.id), kind: 'row' };
            return {
                rowId: String(row.dataset.id),
                kind: 'control',
                testid: typeof active.getAttribute === 'function'
                    ? active.getAttribute('data-testid') : null,
                action: typeof active.getAttribute === 'function'
                    ? active.getAttribute('data-action') : null,
            };
        };

        const focusInRow = (row, testid, action) => {
            if (!row) return false;
            let target = null;
            if (testid) target = row.querySelector('[data-testid="' + testid + '"]');
            if (!target && action) target = row.querySelector('[data-action="' + action + '"]');
            if (target) { target.focus(); return true; }
            row.focus();
            return true;
        };

        const restoreFocus = (snapshot) => {
            if (pendingFocus) {
                const wanted = pendingFocus;
                pendingFocus = null;
                const stillWithAction = !snapshot || snapshot.kind === 'none'
                    || (wanted.rowId !== null && wanted.rowId !== undefined
                        && snapshot.rowId !== null && snapshot.rowId !== undefined
                        && String(snapshot.rowId) === String(wanted.rowId));
                if (stillWithAction) {
                    const rows = tableHost.querySelectorAll('[data-testid="retention-policy-row"]');
                    if (wanted.kind === 'delete') {
                        let row = null;
                        if (wanted.index >= 0 && wanted.index < rows.length) row = rows[wanted.index];
                        if (!row && rows.length) row = rows[rows.length - 1];
                        if (row) { focusInRow(row, wanted.testid, wanted.action); return; }
                        const addBtn = tableHost.querySelector('[data-testid="retention-add-policy"]')
                            || tableHost.querySelector('[data-testid="retention-policies-start"]');
                        if (addBtn) addBtn.focus();
                        return;
                    }
                    const row = wanted.rowId !== null && wanted.rowId !== undefined
                        ? tableHost.querySelector('[data-testid="retention-policy-row"][data-id="'
                            + String(wanted.rowId).replace(/"/g, '') + '"]')
                        : null;
                    if (row) focusInRow(row, wanted.testid, wanted.action);
                    return;
                }
            }
            if (!snapshot) return;
            if (snapshot.kind === 'none' || snapshot.kind === 'outside') return;
            if (snapshot.rowId === null || snapshot.rowId === undefined) {
                if (snapshot.testid) {
                    const target = tableHost.querySelector('[data-testid="' + snapshot.testid + '"]');
                    if (target) target.focus();
                } else if (snapshot.action) {
                    const target = tableHost.querySelector('[data-action="' + snapshot.action + '"]');
                    if (target) target.focus();
                }
                return;
            }
            const row = tableHost.querySelector('[data-testid="retention-policy-row"][data-id="'
                + String(snapshot.rowId).replace(/"/g, '') + '"]');
            if (!row) return;
            if (snapshot.kind === 'row') { row.focus(); return; }
            focusInRow(row, snapshot.testid, snapshot.action);
        };

        const renderTable = (policies) => {
            const snapshot = captureFocus();
            // A redraw ends any question that was open on the old rows.
            openConfirmIds.clear();
            section.classList.remove('retention-confirm-open');
            section.classList.remove('retention-hide-runs');
            lastPolicies = policies;
            latestPolicies = policies;
            policyById = new Map();
            for (let i = 0; i < policies.length; i++) {
                const policy = policies[i];
                if (policy && policy.id !== null && policy.id !== undefined) {
                    policyById.set(String(policy.id), policy);
                }
            }
            const toolbar = isAdmin ? this._renderAddButton() : '';
            if (policies.length === 0) {
                tableHost.innerHTML = toolbar + this._emptyState(
                    'retention-policies-empty',
                    'No retention policies yet',
                    isAdmin
                        ? 'Policies appear here as you add them; each says how long one class of records is kept.'
                        : 'Policies appear here once an admin adds one; each says how long one class of records is kept.',
                    isAdmin ? this._renderPoliciesStartButton() : ''
                );
                selectedPolicyId = null;
                restoreFocus(snapshot);
                return;
            }
            tableHost.innerHTML = toolbar + this._renderPolicyTable(policies, isAdmin, datasetNameById);
            if (selectedPolicyId !== null && selectedPolicyId !== undefined) {
                const chosen = tableHost.querySelector('[data-testid="retention-policy-row"][data-id="'
                    + String(selectedPolicyId).replace(/"/g, '') + '"]');
                if (chosen) {
                    chosen.classList.add('wh-retention-row-selected');
                    chosen.setAttribute('data-selected', 'true');
                    chosen.setAttribute('aria-selected', 'true');
                    chosen.setAttribute('aria-current', 'true');
                } else {
                    selectedPolicyId = null;
                }
            }
            restoreFocus(snapshot);
        };

        const showPoliciesError = (res) => {
            if (!isAdmin && res && res.status === 403) {
                section.classList.add('retention-hide-runs');
                tableHost.innerHTML = this._emptyState(
                    'retention-admins-only',
                    'Retention policies are available to administrators',
                    'Each one says how long one kind of record is kept.'
                );
                return;
            }
            // The failed read's note keeps the admin's Add policy
            // button above it, as the table's other states do.
            section.classList.remove('retention-hide-runs');
            tableHost.innerHTML = isAdmin ? this._renderAddButton() : '';
            tableHost.appendChild(
                this._buildLoadErrorNote(
                    'retention-policies',
                    'Could not load retention policies.',
                    res.error,
                    () => { reloadTable(); }
                )
            );
        };

        const reloadTable = async () => {
            const seq = ++policiesSeq;
            const formOpen = !formClosing
                && tableHost.querySelector('[data-testid="retention-policy-form"]') !== null;
            if (!formOpen) tableHost.setAttribute('aria-busy', 'true');
            // With no policy row on screen (nothing yet, the empty
            // line, the error note or the form) the region holds only
            // its skeleton rows — the Add policy toolbar is not shown,
            // so no form can be opened that the answer would then
            // replace; with policy rows on screen (a re-read after a
            // toggle or a delete) the region keeps them until the
            // answer.
            if (!formOpen && !tableHost.querySelector('[data-testid="retention-policy-row"]')) {
                tableHost.innerHTML = this._skeletonRows('retention-policies');
            }
            const res = await ApiClient.get('/retention-policies');
            if (seq !== policiesSeq) return null; // a newer read superseded this one
            const stillOpen = !formClosing
                && tableHost.querySelector('[data-testid="retention-policy-form"]') !== null;
            if (stillOpen) {
                if (res.ok) {
                    const policies = Array.isArray(res.data) ? res.data : [];
                    latestPolicies = policies;
                    deferredPolicies = policies;
                    deferredFailed = false;
                    deferredRes = null;
                } else {
                    lastPolicies = null;
                    deferredPolicies = null;
                    deferredFailed = true;
                    deferredRes = res;
                }
                return res;
            }
            tableHost.removeAttribute('aria-busy');
            if (!res.ok) {
                // A failed read leaves no trustworthy list on screen, so
                // the one the table last drew is forgotten: closing a form
                // opened from this note reads again instead of redrawing
                // rows that may no longer exist.
                lastPolicies = null;
                latestPolicies = null;
                showPoliciesError(res);
                return res;
            }
            renderTable(Array.isArray(res.data) ? res.data : []);
            return res;
        };

        const renderRuns = async (policyId) => {
            const seq = ++renderSeq;
            runsHost.setAttribute('aria-busy', 'true');
            // The same policy's run rows on screen (a re-read after a
            // re-selection or a sweep) stay until the answer; anything
            // else — another policy's runs, the "no runs" line, the
            // error note or the prompt — holds the skeleton rows.
            const samePolicyRuns =
                runsForPolicyId !== null &&
                String(runsForPolicyId) === String(policyId) &&
                runsHost.querySelector('[data-testid="retention-run-row"]') !== null;
            if (!samePolicyRuns) {
                runsHost.innerHTML = this._skeletonRows('retention-runs');
            }
            const res = await ApiClient.get('/retention-runs');
            if (seq !== renderSeq) return; // a newer selection superseded this one
            runsHost.removeAttribute('aria-busy');
            runsForPolicyId = null;
            if (!res.ok) {
                runsHost.replaceChildren(
                    this._buildLoadErrorNote(
                        'retention-runs',
                        'Could not load retention runs.',
                        res.error,
                        () => { renderRuns(policyId); }
                    )
                );
                return;
            }
            const allRuns = Array.isArray(res.data) ? res.data : [];
            // row.dataset.id is always a string, so normalize both sides with
            // String(): numeric backend ids (7 vs "7") must match as well.
            const selectedId = String(
                policyId === null || policyId === undefined ? '' : policyId
            );
            const runs = this._sortNewestFirst(
                allRuns.filter(
                    (run) =>
                        run &&
                        run.policy_id !== null &&
                        run.policy_id !== undefined &&
                        String(run.policy_id) === selectedId
                )
            );
            runsHost.innerHTML = runs.length
                ? this._renderRunRows(runs)
                : this._emptyState(
                    'retention-runs-empty',
                    'No runs for this policy yet',
                    'Each sweep of this policy appears here; an enabled policy is swept on schedule, or when an admin presses Run sweep now.'
                );
            if (runs.length) runsForPolicyId = policyId;
        };

        // ---- admin add/delete control wiring (issue #729) ------------------

        const openForm = (policy) => {
            formPolicyId = policy && policy.id !== null && policy.id !== undefined
                ? String(policy.id)
                : null;
            deferredPolicies = null;
            deferredFailed = false;
            deferredRes = null;
            formClosing = false;
            section.classList.add('retention-form-open');
            section.classList.remove('retention-hide-runs');
            tableHost.innerHTML = this._renderForm(
                datasets, datasetsFailed, datasetLabelFor,
                policy ? policy.action : null
            );
            const form = tableHost.querySelector('[data-testid="retention-policy-form"]');
            const errEl = tableHost.querySelector('[data-testid="retention-form-error"]');
            if (!form || !errEl) return;
            if (policy) {
                this._prefillForm(form, policy);
            }
            const nameInput = form.querySelector('[data-testid="retention-form-name"]');
            const tableClassSel = form.querySelector('[data-testid="retention-form-table-class"]');
            const actionSel = form.querySelector('[data-testid="retention-form-action"]');
            const periodInput = form.querySelector('[data-testid="retention-form-period"]');
            const scopeSel = form.querySelector('[data-testid="retention-form-scope"]');
            const scopeWrap = form.querySelector('[data-testid="retention-form-scope-wrap"]');
            const datasetWrap = form.querySelector('[data-testid="retention-form-dataset-wrap"]');
            const datasetSel = form.querySelector('[data-testid="retention-form-dataset"]');
            const enabledInput = form.querySelector('[data-testid="retention-form-enabled"]');
            const figuresEl = form.querySelector('[data-testid="retention-form-figures"]');
            const saveBtn = form.querySelector('[data-testid="retention-form-save"]');
            const cancelBtn = form.querySelector('[data-testid="retention-form-cancel"]');
            const formFields = [nameInput, tableClassSel, actionSel, periodInput, scopeSel, datasetSel, enabledInput]
                .filter((el) => el !== null && el !== undefined);
            let saving = false;
            let previewState = 'idle';
            let previewTimer = null;
            let previewSeq = 0;
            const clearFormError = () => {
                errEl.textContent = '';
                errEl.hidden = true;
                for (let i = 0; i < formFields.length; i++) {
                    formFields[i].removeAttribute('aria-invalid');
                    if (formFields[i] === enabledInput) {
                        formFields[i].setAttribute('aria-describedby', 'retention-form-enabled-hint');
                    } else {
                        formFields[i].removeAttribute('aria-describedby');
                    }
                }
            };
            const showFormError = (message, field) => {
                clearFormError();
                errEl.textContent = message;
                errEl.hidden = false;
                if (field) {
                    field.setAttribute('aria-invalid', 'true');
                    field.setAttribute('aria-describedby', errEl.id || 'retention-form-error');
                    field.focus();
                }
            };
            // Locked from the change on: while the count waits its 400 ms,
            // while it is out, and when a sweep cannot carry the policy out.
            const previewLocked = () => {
                return enabledInput && enabledInput.checked === true
                    && (previewState === 'waiting' || previewState === 'pending'
                        || previewState === 'blocked');
            };
            const syncButtons = () => {
                if (saveBtn) {
                    if (saving || previewLocked()) saveBtn.setAttribute('aria-disabled', 'true');
                    else saveBtn.removeAttribute('aria-disabled');
                }
                if (cancelBtn) {
                    if (saving) cancelBtn.setAttribute('aria-disabled', 'true');
                    else cancelBtn.removeAttribute('aria-disabled');
                }
            };
            const setSaving = (value) => {
                saving = value;
                if (value) form.dataset.saving = 'true'; else delete form.dataset.saving;
                syncButtons();
            };
            const readFields = () => {
                const periodRaw = periodInput && periodInput.value ? String(periodInput.value).trim() : '';
                const period = Number(periodRaw);
                const scopeEffective = scopeWrap && scopeWrap.hidden
                    ? 'class'
                    : (scopeSel && scopeSel.value === 'dataset' ? 'dataset' : 'class');
                return {
                    periodRaw,
                    period,
                    tableClass: tableClassSel ? tableClassSel.value : '',
                    action: actionSel ? actionSel.value : '',
                    scope: scopeEffective,
                    datasetId: scopeEffective === 'dataset' && datasetSel && datasetSel.value !== ''
                        ? datasetSel.value : null,
                };
            };
            const previewCheck = () => {
                const fields = readFields();
                if (fields.periodRaw === '' || !Number.isFinite(fields.period) || fields.period < 1
                    || !Number.isInteger(fields.period) || fields.period > 36500) {
                    return { text: 'Choose the records and the period to see what a sweep would delete now.', state: 'prompt' };
                }
                if (fields.scope === 'dataset' && !fields.datasetId) {
                    return { text: 'Choose the records and the period to see what a sweep would delete now.', state: 'prompt' };
                }
                if (Array.isArray(latestPolicies)) {
                    for (let i = 0; i < latestPolicies.length; i++) {
                        const other = latestPolicies[i];
                        if (!other || typeof other !== 'object') continue;
                        if (formPolicyId !== null && String(other.id) === String(formPolicyId)) continue;
                        const otherDataset = other.dataset_id === null || other.dataset_id === undefined
                            || String(other.dataset_id) === '' ? null : String(other.dataset_id);
                        if (this._text(other.table_class) === fields.tableClass
                            && otherDataset === fields.datasetId) {
                            return {
                                text: 'These records already have a policy: ' + this._text(other.name) + '.',
                                state: 'prompt',
                            };
                        }
                    }
                }
                return { fields };
            };
            const runPreview = async () => {
                if (!form.isConnected) return;
                const check = previewCheck();
                if (!check.fields) {
                    previewState = 'prompt';
                    if (figuresEl) figuresEl.textContent = check.text;
                    syncButtons();
                    return;
                }
                const fields = check.fields;
                previewState = 'pending';
                if (figuresEl) figuresEl.textContent = 'Counting the rows that a sweep would delete\u2026';
                syncButtons();
                const seq = ++previewSeq;
                const params = [
                    'table_class=' + encodeURIComponent(fields.tableClass),
                    'action=' + encodeURIComponent(fields.action),
                    'scope=' + encodeURIComponent(fields.scope),
                ];
                if (fields.scope === 'dataset' && fields.datasetId) {
                    params.push('dataset_id=' + encodeURIComponent(fields.datasetId));
                }
                params.push('retention_period_days=' + encodeURIComponent(String(fields.period)));
                let res = null;
                try { res = await ApiClient.get('/retention-preview?' + params.join('&')); }
                catch (_err) { res = null; }
                if (seq !== previewSeq || !form.isConnected) return;
                if (!res || !res.ok) {
                    previewState = 'failed';
                    if (figuresEl) figuresEl.textContent = 'Could not count the rows that a sweep would delete.';
                } else {
                    const result = previewText(
                        { table_class: fields.tableClass, action: fields.action, scope: fields.scope, dataset_id: fields.datasetId },
                        res.data
                    );
                    previewState = result.state;
                    if (figuresEl) figuresEl.textContent = result.text;
                }
                syncButtons();
            };
            const schedulePreview = () => {
                if (previewTimer !== null) clearTimeout(previewTimer);
                const check = previewCheck();
                if (!check.fields) {
                    previewState = 'prompt';
                    if (figuresEl) figuresEl.textContent = check.text;
                } else {
                    previewState = 'waiting';
                    if (figuresEl) figuresEl.textContent = 'Counting the rows that a sweep would delete\u2026';
                }
                syncButtons();
                previewTimer = setTimeout(() => { previewTimer = null; runPreview(); }, 400);
            };
            formCleanup = () => {
                if (previewTimer !== null) { clearTimeout(previewTimer); previewTimer = null; }
                previewSeq += 1;
            };
            const syncScope = (initial) => {
                if (!scopeSel || !scopeWrap || !datasetWrap) return;
                const eligible = tableClassSel && (tableClassSel.value === 'ingested_records'
                    || tableClassSel.value === 'ingested_payloads');
                const showScope = eligible || (initial && policy && policy.scope === 'dataset');
                scopeWrap.hidden = !showScope;
                if (!showScope) scopeSel.value = 'class';
                datasetWrap.hidden = !(showScope && scopeSel.value === 'dataset');
            };
            if (tableClassSel) {
                tableClassSel.addEventListener('change', () => {
                    syncScope(false); clearFormError(); schedulePreview();
                });
            }
            if (scopeSel) {
                scopeSel.addEventListener('change', () => {
                    syncScope(false); clearFormError(); schedulePreview();
                });
            }
            if (datasetSel) {
                datasetSel.addEventListener('change', () => { clearFormError(); schedulePreview(); });
            }
            if (actionSel) {
                actionSel.addEventListener('change', () => { clearFormError(); schedulePreview(); });
            }
            if (enabledInput) {
                enabledInput.addEventListener('change', () => { clearFormError(); syncButtons(); schedulePreview(); });
            }
            if (nameInput) {
                nameInput.addEventListener('input', () => { clearFormError(); schedulePreview(); });
            }
            if (periodInput) {
                periodInput.addEventListener('input', () => { clearFormError(); schedulePreview(); });
            }
            syncScope(true);
            schedulePreview();
            loadDatasets();
            form.addEventListener('submit', async (event) => {
                event.preventDefault();
                if (saving || previewLocked()) return;
                const policyId =
                    policy && policy.id !== null && policy.id !== undefined
                        ? String(policy.id)
                        : null;
                const saved = await this._savePolicy(form, errEl, datasetsFailed, null, policyId, {
                    showError: showFormError,
                    setSaving: setSaving,
                    previewLocked: previewLocked,
                    getDatasetsFailed: () => datasetsFailed,
                });
                if (!saved) return;
                if (formCleanup) { formCleanup(); formCleanup = null; }
                formClosing = true;
                section.classList.remove('retention-form-open');
                if ((await reloadTable()) === null) return;
                focusSavedPolicy(saved);
            });
            // Whichever control opened the form (the empty state's
            // button, Add policy, a policy's Edit), the focus moves to
            // its first field, the policy's name.
            if (nameInput) nameInput.focus();
        };

        /** Focus the Edit button of the policy just saved. */
        const focusSavedPolicy = (saved) => {
            let row = null;
            if (saved && saved.id !== null && saved.id !== undefined) {
                row = tableHost.querySelector(
                    '[data-testid="retention-policy-row"][data-id="'
                    + String(saved.id).replace(/"/g, '') + '"]'
                );
            }
            if (!row && saved && saved.name) {
                const rows = tableHost.querySelectorAll('[data-testid="retention-policy-row"]');
                for (let i = 0; i < rows.length; i++) {
                    const cell = rows[i].querySelector('[data-testid="retention-policy-name"]');
                    if (cell && cell.textContent === saved.name) { row = rows[i]; break; }
                }
            }
            const editBtn = row ? row.querySelector('[data-testid="retention-policy-edit"]') : null;
            if (editBtn) editBtn.focus();
        };

        /** The focus's home once the add/edit form is closed: the edited
         *  row's Edit button, or the Add policy button when adding — or
         *  when that row is not on screen. */
        const focusFormOpener = (editedId) => {
            let focusTarget = null;
            if (editedId !== null) {
                const row = tableHost.querySelector(
                    '[data-testid="retention-policy-row"][data-id="' + editedId + '"]'
                );
                const editBtn = row
                    ? row.querySelector('[data-testid="retention-policy-edit"]')
                    : null;
                if (editBtn) focusTarget = editBtn;
            }
            if (!focusTarget) {
                focusTarget = tableHost.querySelector('[data-testid="retention-add-policy"]');
            }
            if (focusTarget) focusTarget.focus();
        };

        /** Close the open add/edit form without sending a request:
         *  restore the last rendered policies list (the table or the
         *  empty state) and return the focus to the edited row's Edit
         *  button, or to the Add policy button when adding — or when
         *  the edited row is no longer on screen.  While no list stands
         *  — none rendered yet, or the last policies read failed — the
         *  table's own read runs first and the focus goes there once it
         *  answers; an answer a newer read superseded leaves the region,
         *  and the focus, to that read. */
        const closeForm = async () => {
            const openFormEl = tableHost.querySelector('[data-testid="retention-policy-form"]');
            if (!openFormEl) return;
            if (openFormEl.dataset.saving === 'true') return;
            const editedId = formPolicyId;
            if (formCleanup) { formCleanup(); formCleanup = null; }
            const wasDeferredPolicies = deferredPolicies;
            const wasDeferredFailed = deferredFailed;
            const wasDeferredRes = deferredRes;
            deferredPolicies = null;
            deferredFailed = false;
            deferredRes = null;
            section.classList.remove('retention-form-open');
            if (wasDeferredPolicies !== null) {
                tableHost.removeAttribute('aria-busy');
                renderTable(wasDeferredPolicies);
            } else if (wasDeferredFailed) {
                showPoliciesError(wasDeferredRes);
            } else if (lastPolicies !== null) {
                tableHost.removeAttribute('aria-busy');
                renderTable(lastPolicies);
            } else {
                formClosing = true;
                const res = await reloadTable();
                formClosing = false;
                if (res === null) return;
            }
            focusFormOpener(editedId);
        };

        const actionsCellOf = (row) =>
            row.querySelector('[data-testid="retention-policy-actions"]');

        const syncConfirmOpenState = () => {
            section.classList.toggle('retention-confirm-open', openConfirmIds.size > 0);
            const table = tableHost.querySelector('[data-testid="retention-policy-table"]');
            if (table) table.classList.toggle('wh-retention-table-confirm-open', openConfirmIds.size > 0);
        };

        // A question takes every column but the name: the other cells
        // leave the row and one cell spanning the rest carries the
        // question.  The Dataset cell stays in the row, hidden, so a
        // late datasets answer can still fill it while a question is
        // open; the row's buttons leave the row with the other cells.
        const expandRow = (row, html) => {
            if (!row) return null;
            if (row.dataset.confirmOpen === 'true') restoreRowLayout(row);
            const cells = Array.from(row.children).filter((el) => el.tagName === 'TD');
            if (cells.length < 2) {
                const cell = actionsCellOf(row);
                if (cell) cell.innerHTML = html;
                return cell;
            }
            const spanCell = document.createElement('td');
            spanCell.className = 'wh-retention-confirm-span';
            spanCell.setAttribute('colspan', String(cells.length - 1));
            spanCell.innerHTML = html;
            row._confirmHiddenCells = [cells[1]];
            row._confirmRemovedCells = cells.slice(2);
            cells[0].after(spanCell);
            cells[1].classList.add('wh-retention-cell-hidden');
            cells[1].hidden = true;
            for (let i = 2; i < cells.length; i++) cells[i].remove();
            row.dataset.confirmOpen = 'true';
            openConfirmIds.add(String(row.dataset.id));
            syncConfirmOpenState();
            return spanCell;
        };

        const restoreRowLayout = (row) => {
            if (!row) return;
            const span = row.querySelector('.wh-retention-confirm-span');
            if (span) span.remove();
            const hidden = row._confirmHiddenCells;
            if (Array.isArray(hidden) && hidden.length) {
                for (let i = 0; i < hidden.length; i++) {
                    hidden[i].classList.remove('wh-retention-cell-hidden');
                    hidden[i].hidden = false;
                }
                delete row._confirmHiddenCells;
            }
            const removed = row._confirmRemovedCells;
            if (Array.isArray(removed) && removed.length) {
                const anchor = Array.isArray(hidden) && hidden.length
                    ? hidden[hidden.length - 1]
                    : Array.from(row.children).find((el) => el.tagName === 'TD');
                if (anchor) {
                    for (let i = removed.length - 1; i >= 0; i--) anchor.after(removed[i]);
                } else {
                    for (let i = 0; i < removed.length; i++) row.appendChild(removed[i]);
                }
                delete row._confirmRemovedCells;
            }
            delete row.dataset.confirmOpen;
            openConfirmIds.delete(String(row.dataset.id));
            syncConfirmOpenState();
        };

        const setConfirmBusy = (confirmEl, busy) => {
            if (!confirmEl) return;
            const buttons = confirmEl.querySelectorAll('button');
            for (let i = 0; i < buttons.length; i++) {
                if (busy) {
                    buttons[i].removeAttribute('disabled');
                    buttons[i].setAttribute('aria-disabled', 'true');
                } else {
                    buttons[i].removeAttribute('aria-disabled');
                }
            }
        };

        const scrollConfirmIntoView = (row) => {
            if (!row || !row.isConnected) return;
            const confirmEl = row.querySelector('[data-testid="retention-enable-confirm"], [data-testid="retention-sweep-confirm"], .wh-retention-delete-confirm');
            if (!confirmEl || !confirmEl.isConnected) return;
            confirmEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            const wrapRect = tableHost.getBoundingClientRect();
            const toolbar = tableHost.querySelector('.wh-retention-toolbar');
            const headerCell = tableHost.querySelector('.wh-retention-table thead th');
            let stickyHeight = 0;
            if (toolbar) stickyHeight += toolbar.getBoundingClientRect().height;
            if (headerCell) stickyHeight += headerCell.getBoundingClientRect().height;
            let rect = confirmEl.getBoundingClientRect();
            if (rect.top < wrapRect.top + stickyHeight + 1) {
                tableHost.scrollTop -= (wrapRect.top + stickyHeight + 1 - rect.top);
            }
            rect = confirmEl.getBoundingClientRect();
            if (rect.bottom > wrapRect.bottom - 1) {
                tableHost.scrollTop += (rect.bottom - wrapRect.bottom + 1);
            }
            rect = confirmEl.getBoundingClientRect();
            if (rect.left < wrapRect.left + 1) {
                tableHost.scrollLeft -= (wrapRect.left + 1 - rect.left);
            }
            rect = confirmEl.getBoundingClientRect();
            if (rect.right > wrapRect.right - 1 && rect.width <= wrapRect.width) {
                tableHost.scrollLeft += (rect.right - wrapRect.right + 1);
            }
        };

        const _previewCount = (value) => {
            if (typeof value === 'number' && Number.isFinite(value)) return value;
            if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value.trim()))) {
                return Number(value.trim());
            }
            return null;
        };

        const previewText = (policy, data) => {
            const failure = 'Could not count the rows that a sweep would delete.';
            if (!data || typeof data !== 'object' || Array.isArray(data)) return { text: failure, state: 'failed' };
            const errorDetail = this._text(data.error_detail).trim();
            if (data.error_detail !== null && data.error_detail !== undefined) {
                return { text: 'No sweep can carry out this policy: ' + errorDetail + '.', state: 'blocked' };
            }
            const total = _previewCount(data.records_total);
            const purge = _previewCount(data.records_to_purge);
            if (total === null || purge === null) return { text: failure, state: 'failed' };
            let prefix = 'Rows that a sweep would delete now: ';
            if (policy && policy.scope === 'dataset') {
                const datasetName = this._datasetLabel(policy.dataset_id, datasetNameById);
                if (datasetName !== '') prefix = 'Rows of ' + datasetName + ' that a sweep would delete now: ';
            }
            let first = prefix + purge.toLocaleString('en-US') + ' of ' + total.toLocaleString('en-US');
            if (purge > 0) {
                if (policy && (policy.table_class === 'ingested_records' || policy.table_class === 'ingested_payloads')) {
                    first += ', those not loaded again since ' + this._stamp(data.cutoff);
                } else if (policy && policy.table_class === 'field_profiles') {
                    first += ', those not renewed since ' + this._stamp(data.cutoff);
                } else {
                    first += ', those from before ' + this._stamp(data.cutoff);
                }
            }
            first += '.';
            const kept = _previewCount(data.records_kept);
            if (kept !== null && kept > 0) {
                let keptSentence = 'Old rows that would stay: ' + kept.toLocaleString('en-US');
                if (Array.isArray(data.kept_datasets)) {
                    const names = [];
                    for (let i = 0; i < data.kept_datasets.length; i++) {
                        const name = this._text(data.kept_datasets[i]).trim();
                        if (name !== '') names.push(name);
                    }
                    if (names.length) {
                        const shown = names.slice(0, 3).join(', ');
                        keptSentence += names.length > 3
                            ? ' (' + shown + ' and ' + (names.length - 3) + ' more)'
                            : ' (' + shown + ')';
                    }
                }
                first += ' ' + keptSentence + '. A load asks for changed rows only, so an old row may still be current.';
            }
            return { text: first, state: 'ready' };
        };

        const loadPreview = async (row, kind) => {
            if (!row) return;
            const selector = kind === 'enable'
                ? '[data-testid="retention-enable-confirm"]'
                : '[data-testid="retention-sweep-confirm"]';
            const confirmEl = row.querySelector(selector);
            if (!confirmEl) return;
            const figuresEl = confirmEl.querySelector('[data-testid="retention-figures"]');
            if (figuresEl) figuresEl.textContent = 'Counting the rows that a sweep would delete\u2026';
            if (kind === 'enable') {
                const yesBtn = confirmEl.querySelector('[data-testid="retention-enable-yes"]');
                if (yesBtn) yesBtn.setAttribute('aria-disabled', 'true');
            }
            const id = String(row.dataset.id);
            const seq = (previewSeqById.get(id) || 0) + 1;
            previewSeqById.set(id, seq);
            let res = null;
            try {
                res = await ApiClient.get('/retention-policies/' + encodeURIComponent(id) + '/preview');
            } catch (_err) {
                res = { ok: false };
            }
            if (previewSeqById.get(id) !== seq) return;
            if (!row.isConnected) return;
            const currentConfirm = row.querySelector(selector);
            if (!currentConfirm || !currentConfirm.isConnected) return;
            const currentFigures = currentConfirm.querySelector('[data-testid="retention-figures"]');
            if (!currentFigures) return;
            let result;
            if (!res || !res.ok) {
                result = { text: 'Could not count the rows that a sweep would delete.', state: 'failed' };
            } else {
                result = previewText(policyFromId(id), res.data);
            }
            currentFigures.textContent = result.text;
            if (kind === 'enable' && result.state !== 'blocked') {
                const yesBtn = currentConfirm.querySelector('[data-testid="retention-enable-yes"]');
                if (yesBtn) yesBtn.removeAttribute('aria-disabled');
            }
            const active = document.activeElement;
            if (active && row.contains(active)) scrollConfirmIntoView(row);
        };

        const startDelete = (row) => {
            expandRow(row, this._renderDeleteConfirm(policyFromId(row.dataset.id)));
            const cancelBtn = row.querySelector('[data-testid="retention-policy-delete-cancel"]');
            if (cancelBtn) cancelBtn.focus();
            scrollConfirmIntoView(row);
        };

        const cancelDelete = (row) => {
            restoreRowLayout(row);
            const deleteBtn = row.querySelector('[data-testid="retention-policy-delete"]');
            if (deleteBtn) deleteBtn.focus();
        };

        const confirmDelete = async (row) => {
            if (row.dataset.deleteBusy === 'true') return;
            const confirmEl = row.querySelector('.wh-retention-delete-confirm');
            if (!confirmEl) return;
            if (confirmEl.querySelector('[data-testid="retention-policy-delete-confirm"]')
                && confirmEl.querySelector('[data-testid="retention-policy-delete-confirm"]').getAttribute('aria-disabled') === 'true') return;
            row.dataset.deleteBusy = 'true';
            setConfirmBusy(confirmEl, true);
            const id = row.dataset.id;
            const rowsBefore = tableHost.querySelectorAll('[data-testid="retention-policy-row"]');
            let indexBefore = -1;
            for (let i = 0; i < rowsBefore.length; i++) {
                if (rowsBefore[i] === row) indexBefore = i;
            }
            const wasSelected = selectedPolicyId !== null && String(selectedPolicyId) === String(id);
            const res = await ApiClient.delete('/retention-policies/' + encodeURIComponent(id));
            delete row.dataset.deleteBusy;
            if (!row.isConnected && !res.ok) return;
            if (res.ok) {
                if (wasSelected) {
                    selectedPolicyId = null;
                    runsForPolicyId = null;
                    runsHost.innerHTML = 'Select a policy to see its runs.';
                }
                pendingFocus = { kind: 'delete', rowId: String(id), index: indexBefore, testid: 'retention-policy-delete', action: 'delete' };
                await reloadTable();
                return;
            }
            if (!row.isConnected) return;
            restoreRowLayout(row);
            const cell = actionsCellOf(row);
            if (cell) {
                cell.classList.add('wh-retention-actions-stacked');
                cell.innerHTML = '<div class="wh-retention-action-note">'
                    + '<span data-testid="retention-policy-delete-error">'
                    + this._esc('Could not delete the policy.') + '</span></div>'
                    + '<div class="wh-retention-action-buttons">'
                    + this._renderRowActions(policyFromId(id)) + '</div>';
            }
            const deleteBtn = row.querySelector('[data-testid="retention-policy-delete"]');
            if (deleteBtn) deleteBtn.focus();
        };

        const showUpdateError = (row) => {
            const cell = row.querySelector('[data-testid="retention-policy-enabled"]');
            if (!cell || !cell.isConnected) return;
            if (cell.querySelector('[data-testid="retention-policy-update-error"]')) return;
            const note = document.createElement('span');
            note.setAttribute('data-testid', 'retention-policy-update-error');
            note.textContent = 'Could not update the policy.';
            const group = cell.querySelector('.wh-retention-enabled-group') || cell;
            group.appendChild(note);
        };

        const startEnable = (row) => {
            expandRow(row, this._renderEnableConfirm(policyFromId(row.dataset.id)));
            loadPreview(row, 'enable');
            const cancelBtn = row.querySelector('[data-testid="retention-enable-cancel"]');
            if (cancelBtn) cancelBtn.focus();
            scrollConfirmIntoView(row);
        };

        const cancelEnable = (row) => {
            restoreRowLayout(row);
            const toggle = row.querySelector('[data-testid="retention-policy-toggle"]');
            if (toggle) toggle.focus();
        };

        const confirmEnable = async (row) => {
            if (row.dataset.enableBusy === 'true') return;
            const confirmEl = row.querySelector('[data-testid="retention-enable-confirm"]');
            if (!confirmEl) return;
            const yesBtn = confirmEl.querySelector('[data-testid="retention-enable-yes"]');
            if (!yesBtn || yesBtn.getAttribute('aria-disabled') === 'true') return;
            row.dataset.enableBusy = 'true';
            setConfirmBusy(confirmEl, true);
            const res = await ApiClient.put(
                '/retention-policies/' + encodeURIComponent(row.dataset.id),
                { is_enabled: true }
            );
            delete row.dataset.enableBusy;
            // A form opened meanwhile has taken the rows' place: the table is
            // still read again, and what was read is drawn when it closes.
            if (!row.isConnected && !res.ok) return;
            if (res.ok) {
                pendingFocus = { kind: 'control', rowId: String(row.dataset.id), testid: 'retention-policy-toggle', action: 'toggle-enabled' };
                await reloadTable();
                return;
            }
            restoreRowLayout(row);
            showUpdateError(row);
            const toggle = row.querySelector('[data-testid="retention-policy-toggle"]');
            if (toggle) toggle.focus();
        };

        const toggleEnabled = async (row) => {
            const policy = policyFromId(row.dataset.id);
            if (!this._enabledBoolean(policy && policy.is_enabled)) {
                startEnable(row);
                return;
            }
            if (row.dataset.toggleBusy === 'true') return;
            const cell = row.querySelector('[data-testid="retention-policy-enabled"]');
            const button = cell
                ? cell.querySelector('[data-action="toggle-enabled"]')
                : null;
            if (button) {
                button.removeAttribute('disabled');
                button.setAttribute('aria-disabled', 'true');
            }
            row.dataset.toggleBusy = 'true';
            const res = await ApiClient.put(
                '/retention-policies/' + encodeURIComponent(row.dataset.id),
                { is_enabled: false }
            );
            delete row.dataset.toggleBusy;
            // A form opened meanwhile has taken the rows' place: the table is
            // still read again, and what was read is drawn when it closes.
            if (!row.isConnected && !res.ok) return;
            if (res.ok) {
                pendingFocus = { kind: 'control', rowId: String(row.dataset.id), testid: 'retention-policy-toggle', action: 'toggle-enabled' };
                await reloadTable();
                return;
            }
            if (button && button.isConnected) button.removeAttribute('aria-disabled');
            showUpdateError(row);
            if (button && button.isConnected) button.focus();
        };

        const selectRow = (row) => {
            selectedPolicyId = row ? String(row.dataset.id) : null;
            const rows = tableHost.querySelectorAll('[data-testid="retention-policy-row"]');
            for (let i = 0; i < rows.length; i++) {
                const selected = !!row && String(rows[i].dataset.id) === String(selectedPolicyId);
                rows[i].classList.toggle('wh-retention-row-selected', selected);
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
        };

        // ---- sweep controls (issue #703) ----------------------------------

        /** Enable/disable the open confirmation's "Run sweep" button from
         *  the typed name: enabled only while the row is not busy and
         *  the input equals the policy's name exactly (a null/empty
         *  name never matches, so the button stays disabled).  While
         *  the sweep is out, the buttons carry aria-disabled instead. */
        const syncSweepRunState = (row) => {
            const confirmEl = row.querySelector('[data-testid="retention-sweep-confirm"]');
            if (!confirmEl) return;
            const input = confirmEl.querySelector('[data-testid="retention-sweep-name"]');
            const runBtn = confirmEl.querySelector('[data-action="sweep-run"]');
            if (!input || !runBtn) return;
            const cancelBtn = confirmEl.querySelector('[data-action="sweep-cancel"]');
            if (row.dataset.sweepBusy === 'true') {
                runBtn.removeAttribute('disabled');
                runBtn.setAttribute('aria-disabled', 'true');
                if (cancelBtn) cancelBtn.setAttribute('aria-disabled', 'true');
                return;
            }
            runBtn.removeAttribute('aria-disabled');
            if (cancelBtn) cancelBtn.removeAttribute('aria-disabled');
            const policy = policyFromId(row.dataset.id);
            const name = policy && policy.name !== null && policy.name !== undefined
                ? String(policy.name)
                : '';
            runBtn.disabled = name === '' || input.value !== name;
        };

        const startSweep = (row) => {
            expandRow(row, this._renderSweepConfirm(policyFromId(row.dataset.id)));
            syncSweepRunState(row);
            loadPreview(row, 'sweep');
            const input = row.querySelector('[data-testid="retention-sweep-name"]');
            if (input) input.focus();
            scrollConfirmIntoView(row);
        };

        const cancelSweep = (row) => {
            restoreRowLayout(row);
            const sweepNow = row.querySelector('[data-testid="retention-policy-sweep-now"]');
            if (sweepNow) sweepNow.focus();
        };

        const showSweepError = (row, message) => {
            const confirmEl = row.querySelector('[data-testid="retention-sweep-confirm"]');
            if (!confirmEl) return;
            const existing = confirmEl.querySelector('[data-testid="retention-sweep-error"]');
            if (existing) existing.remove();
            const note = document.createElement('span');
            note.className = 'wh-retention-run-error';
            note.setAttribute('data-testid', 'retention-sweep-error');
            note.textContent = message;
            confirmEl.appendChild(note);
        };

        const runSweep = async (row) => {
            const confirmEl = row.querySelector('[data-testid="retention-sweep-confirm"]');
            const runBtn = confirmEl
                ? confirmEl.querySelector('[data-action="sweep-run"]')
                : null;
            if (!confirmEl || !runBtn || runBtn.disabled
                || runBtn.getAttribute('aria-disabled') === 'true'
                || row.dataset.sweepBusy === 'true') return;
            row.dataset.sweepBusy = 'true';
            syncSweepRunState(row);
            const res = await ApiClient.post(
                '/retention-policies/' + encodeURIComponent(row.dataset.id) + '/sweep'
            );
            delete row.dataset.sweepBusy;
            if (!confirmEl.isConnected) return;
            if (res.ok) {
                const run = res.data && typeof res.data === 'object' && !Array.isArray(res.data)
                    ? res.data
                    : {};
                restoreRowLayout(row);
                const cell = actionsCellOf(row);
                if (cell) {
                    cell.classList.add('wh-retention-actions-stacked');
                    cell.innerHTML = '<div class="wh-retention-action-note">'
                        + this._renderSweepResult(run) + '</div>'
                        + '<div class="wh-retention-action-buttons">'
                        + this._renderRowActions(policyFromId(row.dataset.id)) + '</div>';
                }
                // The sweep just ran for this policy: select it and
                // reload its runs so the new run is shown.
                selectRow(row);
                const sweepNow = cell ? cell.querySelector('[data-testid="retention-policy-sweep-now"]') : null;
                if (sweepNow) sweepNow.focus();
                await renderRuns(row.dataset.id);
                return;
            }
            const message = res.status === 409
                ? 'A sweep for this policy is already running.'
                : (() => {
                      const detail = this._detailText(res._responseBody);
                      return detail !== '' ? detail : 'Could not run the sweep.';
                  })();
            showSweepError(row, message);
            syncSweepRunState(row);
        };

        tableHost.addEventListener('input', (event) => {
            const target = event.target;
            if (!target || target.getAttribute('data-testid') !== 'retention-sweep-name') return;
            const row = target.closest('[data-testid="retention-policy-row"]');
            if (row) syncSweepRunState(row);
        });

        tableHost.addEventListener('click', async (event) => {
            const target = event.target;
            if (!target || typeof target.closest !== 'function') return;

            // Admin controls (add policy, edit, toggle, delete flow) are
            // handled here and never select the row.
            const actionEl = target.closest('[data-action]');
            if (actionEl) {
                // A button marked aria-disabled takes no press (#1240): while
                // the request of a question is open its buttons keep the
                // keyboard but act on nothing, "Cancel" included.
                if (actionEl.getAttribute('aria-disabled') === 'true') return;
                const action = actionEl.getAttribute('data-action') || '';
                const actionRow = actionEl.closest('[data-testid="retention-policy-row"]');
                if (action === 'add-policy') {
                    openForm();
                    return;
                }
                if (action === 'cancel-policy') {
                    closeForm();
                    return;
                }
                if (!actionRow) return;
                if (action === 'edit') {
                    openForm(policyFromId(actionRow.dataset.id));
                    return;
                }
                if (action === 'toggle-enabled') {
                    await toggleEnabled(actionRow);
                    return;
                }
                if (action === 'delete') {
                    startDelete(actionRow);
                    return;
                }
                if (action === 'delete-confirm') {
                    await confirmDelete(actionRow);
                    return;
                }
                if (action === 'delete-cancel') {
                    cancelDelete(actionRow);
                    return;
                }
                if (action === 'sweep-now') {
                    startSweep(actionRow);
                    return;
                }
                if (action === 'sweep-run') {
                    await runSweep(actionRow);
                    return;
                }
                if (action === 'sweep-cancel') {
                    cancelSweep(actionRow);
                    return;
                }
                if (action === 'enable-yes') {
                    await confirmEnable(actionRow);
                    return;
                }
                if (action === 'enable-cancel') {
                    cancelEnable(actionRow);
                    return;
                }
            }

            // A click inside an open question (its text, figures or
            // name input) never selects the row either.
            if (target.closest('[data-testid="retention-sweep-confirm"], [data-testid="retention-enable-confirm"], .wh-retention-delete-confirm')) return;

            const row = target.closest('[data-testid="retention-policy-row"]');
            if (!row) return;
            const policyId = row.dataset.id;
            selectRow(row);
            await renderRuns(policyId);
        });

        // Enter in the sweep confirmation's name field does what
        // "Run sweep" does: it sends only when the typed name matches
        // exactly and no sweep is already out.
        tableHost.addEventListener('keydown', async (event) => {
            if (event.key !== 'Enter') return;
            const target = event.target;
            if (!target || typeof target.closest !== 'function') return;
            if (target.getAttribute('data-testid') !== 'retention-sweep-name') return;
            const row = target.closest('[data-testid="retention-policy-row"]');
            if (!row) return;
            event.preventDefault();
            await runSweep(row);
        });

        // Enter or Space on a focused row does what a click on the row
        // does: it selects the row and loads its runs.  The key's own
        // default action is prevented, so Space does not scroll.  A key
        // pressed in a control inside the row — the action buttons, or
        // the sweep confirmation's name field, where a typed space stays
        // a space — is left to that control.
        tableHost.addEventListener('keydown', async (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            const target = event.target;
            if (!target || typeof target.closest !== 'function') return;
            const row = target.closest('[data-testid="retention-policy-row"]');
            if (!row || target !== row) return;
            event.preventDefault();
            selectRow(row);
            await renderRuns(row.dataset.id);
        });

        // Escape inside the open add/edit form closes it without a
        // request, as the form's Cancel button does.
        tableHost.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape') return;
            const target = event.target;
            if (!target || typeof target.closest !== 'function') return;
            const openFormEl = target.closest('[data-testid="retention-policy-form"]');
            if (!openFormEl || openFormEl.dataset.saving === 'true') return;
            event.preventDefault();
            closeForm();
        });

        // The late /api/datasets answer: fold its names into
        // datasetNameById and rewrite only the Dataset cell of every row
        // on screen, so an open row confirmation, the selection, the
        // typed input and the focus all stay where they are.  The open
        // form, the skeleton and the error note hold no rows, so the
        // answer leaves them alone.
        const applyDatasetNames = (names) => {
            names.forEach((name, id) => { datasetNameById.set(id, name); });
            const rows = tableHost.querySelectorAll('[data-testid="retention-policy-row"]');
            for (let i = 0; i < rows.length; i++) {
                const cell = rows[i].querySelector('[data-testid="retention-policy-dataset"]');
                const policy = policyById.get(String(rows[i].getAttribute('data-id')));
                if (!cell || !policy) continue;
                cell.textContent = this._datasetLabel(policy.dataset_id, datasetNameById);
            }
        };

        // ---- initial load ---------------------------------------------------

        // The dataset list serves every signed-in user's Dataset
        // column, not just the admin's add-policy form.
        const policiesPromise = reloadTable();
        const datasetsPromise = loadDatasets();
        const policiesRes = await policiesPromise;
        await datasetsPromise;
        if (!policiesRes) return; // a newer read superseded the first one
        if (!policiesRes.ok) return; // the error note is already on screen
    },
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { Retention };
}
if (typeof window !== 'undefined') {
    window.Retention = Retention;
}
