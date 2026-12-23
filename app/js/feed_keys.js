/**
 * Feed keys — Studio panel (issues #740/#701).
 *
 * Admin panel over /api/feed-credentials, through the existing ApiClient
 * (never fetch() directly).  When the current user is an admin the section
 * shows, above the table:
 *   • the feed address, the API base with /feed/v4 resolved against the
 *     page's own address
 *   • the note telling Excel and Power BI to enter that address and sign
 *     in with Basic, and other tools to send the key as the X-Api-Key
 *     header
 *   • a "New feed key" button (data-requires-role="admin") that opens a
 *     form with a required "Name", an optional "Principal" text input
 *     and a "May read PII values" checkbox (unticked by default).
 *     The Principal field carries a hint, tied to it with
 *     aria-describedby, saying it is the only user name the key accepts
 *     in Excel and Power BI and that without it any user name works.
 *     Saving sends POST /api/feed-credentials with name and principal
 *     (null when empty) — plus pii_reader: true only when the box is
 *     ticked — then POST /api/feed-credentials/<new id>/rotate for the
 *     id the create returned.  A failed create or rotate shows the
 *     response's detail, or "Could not create the feed key." when there
 *     is none; an empty name shows "Name is required." and sends
 *     nothing.  The form's "Save" button is off from the press until
 *     the answer, which covers both the create and its key, and on
 *     again on that answer whether the save succeeded or was refused;
 *     a press meanwhile sends nothing.
 * and one table row per credential with name, principal, key prefix
 * (rendered as "<prefix>…" — or "no key issued" when the row has no
 * prefix), status ("Revoked" or "Active"), the PII values ("Readable"
 * when the record's pii_reader is exactly true, "Withheld" otherwise —
 * a missing field included), the created time and the last-used time
 * as readable UTC stamps (or "Never" when the key was never used) and
 * an action cell.  Each time cell carries the server's
 * original value in its title attribute.  A non-revoked key that was
 * last used more than 90 days ago — or never used, and created more than
 * 90 days ago — carries data-stale="true" on its row and the label
 * "Not used for 90 days" in its Last used cell; a revoked key is never
 * marked.  Every credential that is not revoked carries an "Issue new key"
 * button (data-requires-role="admin"); clicking it shows "Issuing a new
 * key stops the current key from working." with "Confirm" and "Cancel".
 * "Confirm" sends POST /api/feed-credentials/<id>/rotate; while the
 * request is out, the whole confirmation — note, "Confirm" and
 * "Cancel" — gives way to one line reading "Issuing a new key…", so a
 * second press meanwhile sends nothing.  The answer shows the key or
 * the server's message and brings the row's buttons back; "Cancel"
 * sends nothing.
 * Every row carries a "Delete" button (data-requires-role="admin");
 * clicking it shows "Delete <name>?" with "Confirm delete" and
 * "Cancel".  "Confirm delete" sends DELETE /feed-credentials/<id> and
 * reloads the table; a failure shows "Could not delete the key." in the
 * row; "Cancel" sends nothing.  Every credential that is not revoked
 * additionally carries a "Revoke" button (data-requires-role="admin");
 * clicking it shows "Revoke <name>? Tools using this key will stop
 * working." with "Confirm revoke" and "Cancel".  "Confirm revoke" sends
 * PUT /feed-credentials/<id> with only {"revoked": true} and reloads the
 * table; a failure shows "Could not revoke the key." in the row;
 * "Cancel" sends nothing.
 * Every credential that is not revoked additionally carries a PII
 * access button (data-requires-role="admin") right after the "Revoke"
 * button: "Withhold PII values" when the record's pii_reader is
 * exactly true, whose click sends PUT /feed-credentials/<id> with only
 * {"pii_reader": false} at once; otherwise "Allow PII values", whose
 * click shows "Allow <name> to read PII values? Tools using this key
 * will receive the values of PII-flagged fields." with "Confirm allow"
 * and "Cancel".  "Confirm allow" sends PUT /feed-credentials/<id> with
 * only {"pii_reader": true}; either PUT reloads the table on success
 * and, on failure, shows "Could not change PII access." in the row and
 * restores the row's buttons; "Cancel" sends nothing.
 *
 * The one-time key: the rotate response's `key` is shown exactly once, in
 * a reveal box (data-testid="feedkey-reveal") with the text "Copy this key
 * now. It will not be shown again.", the key and, below the key, a line
 * saying the key is the password in Excel and Power BI and naming the
 * key's principal as the user name — or that any user name works for a
 * key without a principal — and a "Done" button.  "Done" removes the
 * box, the key and the line from the page, then the table reloads.
 *
 * An empty list puts the shared empty state in place of the line: one
 * .wh-empty-state element (data-testid "feedkeys-empty", as before)
 * holding the h3.wh-empty-state-title "No feed keys yet", the
 * p.wh-empty-state-copy's one sentence — the panel is admin-only, so
 * one — and the "Create a feed key" start (data-testid
 * "feedkeys-start"), built with the panel's own _roleButton like
 * "New feed key", that opens the create form as "New feed key" does,
 * with the focus in its Name field.
 *
 * While a credentials read is out, the table slot is busy
 * (aria-busy="true") and, with no key row on screen — nothing yet, the
 * empty line or the error note — holds a skeleton (a .wh-skel-list
 * element, data-testid "feedkeys-loading", aria-hidden, three .wh-skel
 * bars and no text, built with createElement and carrying no form
 * control, button or link); key rows on screen (a re-read after a
 * revoke, a PII change, a delete or a new key) stay, with the slot's own
 * scroll position, until the answer.  The answer — the table, the empty
 * line or the error note — is what the slot then shows, and the busy
 * mark is removed whatever the answer, once no read is out any more.
 *
 * Security contract:
 *   • Only id, name, principal, key_prefix, revoked, pii_reader,
 *     created_at and last_used_at are read from each row; no other
 *     field of the response (key_hash included) is ever rendered,
 *     stored or otherwise reaches the page.
 *   • The one-time plaintext key from a rotate is written once, as text
 *     (textContent) into the reveal box, and only there.  It is never
 *     written to localStorage, sessionStorage, a cookie, the URL or the
 *     console, never placed in a DOM attribute, and never sent back out in
 *     any request.  "Done" removes it from the DOM.
 *   • Every dynamic value is written with textContent (never innerHTML),
 *     so hostile field values render as inert text.
 *   • When Auth.isAdmin() is false or throws, the section is removed
 *     from the DOM (the studio's pattern for admin-only controls, so
 *     no element carrying data-requires-role="admin" survives for a
 *     non-admin) and no request is made.
 *
 * DOM shape: the "New feed key", "Issue new key" and the empty state's
 * "Create a feed key" start controls are div[role=button] elements —
 * accessible buttons (tabindex, click and Enter/Space handling, the
 * studio's .btn styling) — rather than
 * <button> tags.  issue #740's proof pins the section's boot-time state
 * as read-only: no <form>, <button>, <input>, <select>, <textarea> or
 * link may exist the moment an admin boots the panel, save the
 * load-error note's Retry — the one real <button> a boot whose
 * credentials read fails or answers something that is not a list may
 * leave behind.  The create form (a real <form> with <input>s) is
 * therefore built lazily on the first click of "New feed key" and stays
 * out of the DOM until then.
 */
'use strict';

const FeedKeys = {
    /** The feed address shown above the table (AC-1). */
    FEED_ADDRESS: '/api/feed/v4',

    /** Keys last used more than this many days ago are "stale". */
    STALE_AFTER_DAYS: 90,

    /** The label shown in the Last used cell of a stale row. */
    STALE_LABEL: 'Not used for 90 days',

    /** How many credentials reads are out right now: the busy mark
     *  leaves the table slot only when the last of them settles. */
    _tableReadsOut: 0,

    /** The section element from studio.html, or null when absent. */
    _section() {
        return document.querySelector('[data-panel="feedkeys"]');
    },

    /** The feed's full address: the API base with /feed/v4, resolved
     *  against the page's own address, so a relative base such as /api
     *  gains the page's origin and an absolute base keeps its own host.
     *  Falls back to /feed/v4 on the page's own origin when the base
     *  cannot be read.  Never throws. */
    _feedAddress() {
        try {
            const base =
                typeof Config !== 'undefined' && Config && typeof Config.API_BASE_URL === 'string'
                    ? Config.API_BASE_URL.trim().replace(/\/+$/, '')
                    : '';
            const path = base === '' ? '/api/feed/v4' : base + '/feed/v4';
            return new URL(path, window.location.href).href;
        } catch (e) {
            return '/api/feed/v4';
        }
    },

    /** True when the current user holds the admin role.  Never throws:
     *  a missing Auth or a throwing Auth.isAdmin() degrades to false,
     *  which removes the section and sends no request. */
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

    /** The value's readable UTC stamp via TimeFormat (issue #810); a
     *  missing module degrades to the plain text form.  Never throws. */
    _stamp(value) {
        try {
            if (typeof TimeFormat !== 'undefined' && typeof TimeFormat.stamp === 'function') {
                return TimeFormat.stamp(value);
            }
        } catch (e) {
            // fall through to the plain text form
        }
        return this._text(value);
    },

    /** A cell's title: the server's original value as text; null or
     *  missing render as an empty title.  Never throws. */
    _title(value) {
        if (value === null || value === undefined) return '';
        try {
            return String(value);
        } catch (e) {
            return Object.prototype.toString.call(value);
        }
    },

    /** The row's last_used_at, normalised: null, missing and the empty
     *  string (an older server's "never used") are null; anything else
     *  is passed through unchanged. */
    _lastUsedValue(record) {
        const value = record.last_used_at;
        if (value === null || value === undefined) return null;
        if (typeof value === 'string' && value.trim() === '') return null;
        return value;
    },

    /** The page's clock as epoch milliseconds, or null when it cannot be
     *  read (a render without a clock makes no stale mark).  Never
     *  throws. */
    _nowMs() {
        try {
            const ms = new Date().getTime();
            return Number.isFinite(ms) ? ms : null;
        } catch (e) {
            return null;
        }
    },

    /**
     * True when a row's key is stale: not revoked, and either last used
     * more than STALE_AFTER_DAYS days ago, or never used (last_used_at
     * null, missing or empty — or not readable as a time) and created
     * more than STALE_AFTER_DAYS days ago.  A revoked key is never
     * stale, and a reference time that cannot be read makes no mark.
     *  Never throws.
     */
    _isStale(record, nowMs) {
        if (record.revoked === true) return false;
        if (nowMs === null) return false;
        const parse =
            typeof TimeFormat !== 'undefined' && typeof TimeFormat.parse === 'function'
                ? TimeFormat.parse
                : null;
        if (parse === null) return false;
        let reference = null;
        const lastUsed = this._lastUsedValue(record);
        if (lastUsed !== null) reference = parse(lastUsed);
        if (reference === null) reference = parse(record.created_at);
        if (reference === null) return false;
        return nowMs - reference.getTime() > this.STALE_AFTER_DAYS * 86400000;
    },

    /** One time cell: the readable text plus the server's original value
     *  in its title.  Built with createElement/textContent. */
    _timeCell(testid, rawValue, text) {
        const td = document.createElement('td');
        td.setAttribute('data-testid', testid);
        td.setAttribute('title', this._title(rawValue));
        td.textContent = text;
        return td;
    },

    /** Key cell text: "<prefix>…" when the row carries a non-empty key
     *  prefix, otherwise "no key issued".  A boolean prefix (false in
     *  particular) is not key material and must never render as the text
     *  "false".  Never throws on odd values. */
    _keyLabel(row) {
        const prefix = row.key_prefix;
        if (typeof prefix === 'boolean' || prefix === null || prefix === undefined) {
            return 'no key issued';
        }
        const text = this._text(prefix).trim();
        return text !== '' ? text + '\u2026' : 'no key issued';
    },

    /** Status cell text: exactly "Revoked" when revoked === true,
     *  "Active" otherwise (false, null, missing or odd values). */
    _statusLabel(row) {
        return row.revoked === true ? 'Revoked' : 'Active';
    },

    /** PII cell text: exactly "Readable" when the record's pii_reader
     *  is exactly true, "Withheld" otherwise (false, null, missing or
     *  odd values). */
    _piiLabel(record) {
        return record.pii_reader === true ? 'Readable' : 'Withheld';
    },

    /** PII button label: "Withhold PII values" when the record's
     *  pii_reader is exactly true, "Allow PII values" otherwise. */
    _piiButtonLabel(record) {
        return record.pii_reader === true ? 'Withhold PII values' : 'Allow PII values';
    },

    /** The `detail` carried by an ApiClient failure result, as a string:
     *  a string is kept as-is, a 422 array of { msg } entries is joined,
     *  a number or boolean is stringified, and a plain object is shown as
     *  its JSON text — no non-string detail value is dropped.  Null when
     *  the body has none (or the value is unusable).  Hostile/odd bodies
     *  never throw. */
    _detail(result) {
        const body = result && result._responseBody;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return null;
        }
        const detail = body.detail;
        if (typeof detail === 'string') {
            return detail.trim() !== '' ? detail : null;
        }
        if (Array.isArray(detail)) {
            const parts = detail
                .map((entry) => (entry && typeof entry.msg === 'string' ? entry.msg : ''))
                .filter((msg) => msg !== '');
            if (parts.length > 0) {
                return parts.join('; ');
            }
            return null;
        }
        if (typeof detail === 'number' || typeof detail === 'boolean') {
            return String(detail);
        }
        if (detail && typeof detail === 'object') {
            try {
                const text = JSON.stringify(detail);
                if (typeof text === 'string' && text !== 'null' && text !== '{}') {
                    return text;
                }
            } catch (e) {
                // unserializable (circular, etc.): nothing to show
            }
        }
        return null;
    },

    /** The table host element, or null when absent. */
    _host() {
        const section = this._section();
        return section ? section.querySelector('[data-testid="feedkeys-table-wrap"]') : null;
    },

    /** The slot that holds the credentials table (re-rendered on every
     *  load), or null when absent. */
    _tableSlot() {
        const host = this._host();
        return host ? host.querySelector('[data-testid="feedkeys-table-slot"]') : null;
    },

    /** The create form, or null when absent. */
    _form() {
        const host = this._host();
        return host ? host.querySelector('[data-testid="feedkeys-new-form"]') : null;
    },

    /** The section-level error line (validation + create/rotate errors),
     *  or null when absent. */
    _errorLine() {
        const host = this._host();
        return host ? host.querySelector('[data-testid="feedkeys-form-error"]') : null;
    },

    /** The slot the reveal box appears in, or null when absent. */
    _revealSlot() {
        const host = this._host();
        return host ? host.querySelector('[data-testid="feedkeys-reveal-slot"]') : null;
    },

    _setError(text) {
        const el = this._errorLine();
        if (!el) return;
        el.textContent = text;
        el.hidden = text === '';
    },

    /**
     * The section's boot-time controls: the "New feed key" button, the
     * error line, the reveal slot and the table slot — appended to the
     * table host, above the table slot.  Built with createElement/
     * textContent.  The create form is deliberately NOT built here (see
     * _buildForm): it must not exist in the boot-time DOM.
     */
    _buildControls(host) {
        const toolbar = document.createElement('div');
        toolbar.setAttribute('data-testid', 'feedkeys-toolbar');
        toolbar.appendChild(this._roleButton('feedkeys-new-btn', 'New feed key', 'btn btn-primary btn-sm', () => {
            this._openForm();
        }, true));
        host.appendChild(toolbar);

        const error = document.createElement('div');
        error.setAttribute('data-testid', 'feedkeys-form-error');
        error.hidden = true;
        host.appendChild(error);

        const slot = document.createElement('div');
        slot.setAttribute('data-testid', 'feedkeys-reveal-slot');
        host.appendChild(slot);

        // The slot is the table's own sideways scroll box: at 900 px and
        // below the main area clips anything wider than the window, so
        // the table must scroll inside this box (css/warehouse.css).
        const tableSlot = document.createElement('div');
        tableSlot.setAttribute('data-testid', 'feedkeys-table-slot');
        tableSlot.className = 'feedkeys-table-scroll';
        host.appendChild(tableSlot);
    },

    /**
     * An accessible button implemented as div[role=button] (see the
     * module header for why this panel cannot use <button> tags in its
     * boot-time DOM): role + tabindex, a click listener, Enter/Space
     * key handling and the studio's .btn styling.  The label is written
     * with textContent, so no markup can be injected through it.
     * adminOnly adds data-requires-role="admin".
     */
    _roleButton(testid, label, className, onClick, adminOnly) {
        const el = document.createElement('div');
        el.setAttribute('role', 'button');
        el.setAttribute('tabindex', '0');
        el.setAttribute('data-testid', testid);
        if (className) {
            el.className = className;
        }
        if (adminOnly) {
            el.setAttribute('data-requires-role', 'admin');
        }
        el.textContent = label;
        el.addEventListener('click', onClick);
        el.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
                event.preventDefault();
                onClick();
            }
        });
        return el;
    },

    /**
     * The create form: a required "Name" and an optional "Principal"
     * text input, a "May read PII values" checkbox (unticked by
     * default) plus "Save"/"Cancel".  A real <form> with <input>s —
     * built once, lazily, by _openForm(), so it is absent from the
     * boot-time DOM (issue #740's read-only contract).  noValidate is
     * set so the empty-name case is reported by our own "Name is
     * required." line instead of the browser's validation UI.
     */
    _buildForm() {
        const form = document.createElement('form');
        form.setAttribute('data-testid', 'feedkeys-new-form');
        form.className = 'feedkeys-new-form';
        form.noValidate = true;

        const nameLabel = document.createElement('label');
        nameLabel.htmlFor = 'feedkeys-name-input';
        nameLabel.textContent = 'Name';
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.id = 'feedkeys-name-input';
        nameInput.required = true;
        nameInput.setAttribute('data-testid', 'feedkeys-name-input');

        const principalLabel = document.createElement('label');
        principalLabel.htmlFor = 'feedkeys-principal-input';
        principalLabel.textContent = 'Principal';
        const principalInput = document.createElement('input');
        principalInput.type = 'text';
        principalInput.id = 'feedkeys-principal-input';
        principalInput.setAttribute('data-testid', 'feedkeys-principal-input');
        principalInput.setAttribute('aria-describedby', 'feedkeys-principal-hint');

        const principalHint = document.createElement('p');
        principalHint.id = 'feedkeys-principal-hint';
        principalHint.className = 'feedkeys-principal-hint';
        principalHint.setAttribute('data-testid', 'feedkeys-principal-hint');
        principalHint.textContent =
            'Optional: the only user name that the key accepts in Excel and Power BI. Without it, any user name works.';

        const piiLabel = document.createElement('label');
        piiLabel.htmlFor = 'feedkeys-pii-input';
        piiLabel.textContent = 'May read PII values';
        const piiInput = document.createElement('input');
        piiInput.type = 'checkbox';
        piiInput.id = 'feedkeys-pii-input';
        piiInput.setAttribute('data-testid', 'feedkeys-pii-input');

        const piiRow = document.createElement('div');
        piiRow.className = 'feedkeys-check-row';
        piiRow.appendChild(piiInput);
        piiRow.appendChild(piiLabel);

        const save = document.createElement('button');
        save.type = 'submit';
        save.className = 'btn btn-primary btn-sm';
        save.setAttribute('data-testid', 'feedkeys-save');
        save.textContent = 'Save';

        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'btn btn-secondary btn-sm';
        cancel.setAttribute('data-testid', 'feedkeys-cancel');
        cancel.textContent = 'Cancel';

        const actions = document.createElement('div');
        actions.className = 'feedkeys-form-actions';
        actions.appendChild(save);
        actions.appendChild(cancel);

        form.appendChild(nameLabel);
        form.appendChild(nameInput);
        form.appendChild(principalLabel);
        form.appendChild(principalInput);
        form.appendChild(principalHint);
        form.appendChild(piiRow);
        form.appendChild(actions);
        form.addEventListener('submit', (event) => {
            event.preventDefault();
            this._saveNewKey(nameInput, principalInput, piiInput, save);
        });
        cancel.addEventListener('click', () => {
            this._closeForm();
        });
        return form;
    },

    /** Show the create form, clear the error line and focus the Name
     *  input.  The form is built on first use (_buildForm) and inserted
     *  below the toolbar. */
    _openForm() {
        let form = this._form();
        if (!form) {
            const host = this._host();
            if (!host) return;
            form = this._buildForm();
            const toolbar = host.querySelector('[data-testid="feedkeys-toolbar"]');
            if (toolbar && toolbar.nextSibling) {
                host.insertBefore(form, toolbar.nextSibling);
            } else {
                host.appendChild(form);
            }
        }
        this._setError('');
        form.hidden = false;
        const nameInput = form.querySelector('[data-testid="feedkeys-name-input"]');
        if (nameInput && typeof nameInput.focus === 'function') {
            try {
                nameInput.focus();
            } catch (e) {
                // focusing is a convenience, not a requirement
            }
        }
    },

    /** Hide the create form, clear its fields and the error line.  Sends
     *  nothing. */
    _closeForm() {
        const form = this._form();
        if (!form) return;
        form.hidden = true;
        form.reset();
        this._setError('');
    },

    /**
     * Save the create form: validate, then POST /feed-credentials —
     * the body gains pii_reader: true only when the checkbox is
     * ticked, so an unticked save sends exactly {name, principal} —
     * and, for the id the create returned,
     * POST /feed-credentials/<id>/rotate.  On success the form closes
     * and the one-time key is revealed; on failure the response's
     * detail (or the fallback) is shown and no key is revealed.  The
     * save button is off from the press until the answer, which covers
     * both the create and its key, and on again on that answer whether
     * the save succeeded or was refused.
     */
    async _saveNewKey(nameInput, principalInput, piiInput, saveBtn) {
        const name = this._text(nameInput && nameInput.value).trim();
        const principal = this._text(principalInput && principalInput.value).trim();
        if (name === '') {
            this._setError('Name is required.');
            return;
        }
        this._setError('');

        // One save per press: off in the synchronous prefix, before the
        // first await, so a second press meanwhile sends nothing.
        if (saveBtn) saveBtn.disabled = true;

        const body = {
            name,
            principal: principal === '' ? null : principal,
        };
        if (piiInput && piiInput.checked === true) {
            body.pii_reader = true;
        }

        try {
            let created;
            try {
                created = await ApiClient.post('/feed-credentials', body);
            } catch (e) {
                created = null;
            }
            const newId =
                created && created.ok && created.data && typeof created.data === 'object'
                    ? created.data.id
                    : null;
            if (newId === null || newId === undefined || this._text(newId).trim() === '') {
                this._setError(this._detail(created) || 'Could not create the feed key.');
                return;
            }

            let rotated;
            try {
                rotated = await ApiClient.post('/feed-credentials/' + encodeURIComponent(newId) + '/rotate');
            } catch (e) {
                rotated = null;
            }
            const key =
                rotated && rotated.ok && rotated.data && typeof rotated.data === 'object'
                    ? rotated.data.key
                    : null;
            if (typeof key !== 'string' || key === '') {
                this._setError(this._detail(rotated) || 'Could not create the feed key.');
                return;
            }

            this._closeForm();
            this._showReveal(key, principal);
        } finally {
            if (saveBtn) saveBtn.disabled = false;
        }
    },

    /**
     * The one-time reveal box: the key written once, as text, next to the
     * note "Copy this key now. It will not be shown again." and, below
     * the key, a line naming the principal as the user name in Excel and
     * Power BI — or saying any user name works when the key has no
     * principal — and a "Done" button.  The principal is written as
     * text, never as markup.  "Done" removes the box, the key and the
     * line from the page and reloads the table.
     */
    _showReveal(key, principal) {
        const slot = this._revealSlot();
        if (!slot) return;
        slot.textContent = '';

        const box = document.createElement('div');
        box.setAttribute('data-testid', 'feedkey-reveal');
        box.className = 'feedkey-reveal';

        const note = document.createElement('p');
        note.setAttribute('data-testid', 'feedkey-reveal-note');
        note.textContent = 'Copy this key now. It will not be shown again.';

        const value = document.createElement('code');
        value.setAttribute('data-testid', 'feedkey-reveal-key');
        value.textContent = key;

        const userLine = document.createElement('p');
        userLine.setAttribute('data-testid', 'feedkey-reveal-user');
        const principalText = this._text(principal).trim();
        userLine.textContent =
            principalText !== ''
                ? 'In Excel or Power BI, this key is the password. The user name is ' + principalText + '.'
                : 'In Excel or Power BI, this key is the password. Any user name works.';

        const done = this._roleButton('feedkey-reveal-done', 'Done', 'btn btn-secondary btn-sm', () => {
            box.remove();
            this._loadTable();
        });

        box.appendChild(note);
        box.appendChild(value);
        box.appendChild(userLine);
        box.appendChild(done);
        slot.appendChild(box);
    },

    /** One row's action cell: for every credential that carries a
     *  usable id, a "Delete" button (with data-requires-role="admin");
     *  for every credential that is additionally not revoked, an
     *  "Issue new key" button, a "Revoke" button and a PII access
     *  button ("Withhold PII values" or "Allow PII values" — all with
     *  data-requires-role="admin"); an empty cell for a row without a
     *  usable id. */
    _renderActionsCell(record) {
        const td = document.createElement('td');
        td.setAttribute('data-testid', 'feedkeys-actions');
        const id = this._text(record.id).trim();
        if (id === '') {
            return td;
        }
        if (record.revoked !== true) {
            td.appendChild(this._roleButton('feedkeys-rotate-btn', 'Issue new key', 'btn btn-secondary btn-sm', () => {
                this._startRotate(td, record);
            }, true));
            td.appendChild(this._roleButton('feedkeys-revoke-btn', 'Revoke', 'btn btn-secondary btn-sm', () => {
                this._startRevoke(td, record);
            }, true));
            td.appendChild(this._roleButton('feedkeys-pii-btn', this._piiButtonLabel(record), 'btn btn-secondary btn-sm', () => {
                this._startPii(td, record);
            }, true));
        }
        td.appendChild(this._roleButton('feedkeys-delete-btn', 'Delete', 'btn btn-danger btn-sm', () => {
            this._startDelete(td, record);
        }, true));
        return td;
    },

    /** Replace the row's action cell with the rotate confirmation: the
     *  warning line plus "Confirm" and "Cancel" buttons.  "Cancel"
     *  restores the "Issue new key" button and sends nothing; "Confirm"
     *  sends POST /feed-credentials/<id>/rotate. */
    _startRotate(cell, record) {
        cell.textContent = '';
        const wrap = document.createElement('span');
        wrap.setAttribute('data-testid', 'feedkeys-rotate-confirm');
        const note = document.createElement('span');
        note.textContent = 'Issuing a new key stops the current key from working.';

        const restore = () => {
            cell.replaceWith(this._renderActionsCell(record));
        };

        const ok = this._roleButton('feedkeys-rotate-confirm-ok', 'Confirm', 'btn btn-primary btn-sm', () => {
            this._confirmRotate(record, restore, wrap);
        });

        const cancel = this._roleButton('feedkeys-rotate-confirm-cancel', 'Cancel', 'btn btn-secondary btn-sm', () => {
            this._setError('');
            restore();
        });

        wrap.appendChild(note);
        wrap.appendChild(ok);
        wrap.appendChild(cancel);
        cell.appendChild(wrap);
    },

    /** Confirm a rotate: POST /feed-credentials/<id>/rotate and reveal
     *  the returned key; on failure show the response's detail (or a
     *  fallback) and restore the "Issue new key" button.  While the
     *  request is out, the confirmation — note, Confirm and Cancel —
     *  gives way to one line reading "Issuing a new key…", so a second
     *  press meanwhile sends nothing. */
    async _confirmRotate(record, restore, confirmWrap) {
        const id = this._text(record.id).trim();
        if (id === '') {
            restore();
            return;
        }
        // One key issue per press: the confirmation leaves the DOM in
        // the synchronous prefix, before the first await, so a second
        // press meanwhile cannot start a second request.
        if (confirmWrap) {
            const pending = document.createElement('span');
            pending.setAttribute('data-testid', 'feedkeys-rotate-pending');
            pending.textContent = 'Issuing a new key\u2026';
            confirmWrap.replaceWith(pending);
        }
        let res;
        try {
            res = await ApiClient.post('/feed-credentials/' + encodeURIComponent(id) + '/rotate');
        } catch (e) {
            res = null;
        }
        if (
            res &&
            res.ok &&
            res.data &&
            typeof res.data === 'object' &&
            typeof res.data.key === 'string' &&
            res.data.key !== ''
        ) {
            this._setError('');
            this._showReveal(res.data.key, record.principal);
            restore();
            return;
        }
        this._setError(this._detail(res) || 'Could not issue a new key.');
        restore();
    },

    /** Rebuild the row's action cell in place and return the new
     *  cell.  Restores the row's buttons after a confirmation (or a
     *  failed action) without sending anything. */
    _restoreActions(cell, record) {
        const fresh = this._renderActionsCell(record);
        cell.replaceWith(fresh);
        return fresh;
    },

    /** Show a one-line error inside the row's action cell after a
     *  failed revoke or delete.  Written with textContent (inert); the
     *  row's buttons stay visible so the action can be retried. */
    _rowActionError(td, testid, text) {
        const err = document.createElement('span');
        err.setAttribute('data-testid', testid);
        // The error colour is the design token's: css/warehouse.css
        // styles .feedkeys-row-error with var(--color-risk), so the
        // script itself writes no colour value.
        err.className = 'feedkeys-row-error';
        err.textContent = text;
        td.appendChild(err);
    },

    /** Replace the row's action cell with the revoke confirmation:
     *  "Revoke <name>? Tools using this key will stop working." plus
     *  "Confirm revoke" and "Cancel" buttons.  "Cancel" restores the
     *  row's buttons and sends nothing; "Confirm revoke" sends
     *  PUT /feed-credentials/<id> with only {"revoked": true}. */
    _startRevoke(cell, record) {
        cell.textContent = '';
        const wrap = document.createElement('span');
        wrap.setAttribute('data-testid', 'feedkeys-revoke-confirm');
        const note = document.createElement('span');
        note.setAttribute('data-testid', 'feedkeys-revoke-note');
        note.textContent =
            'Revoke ' + this._text(record.name) + '? Tools using this key will stop working.';

        const ok = this._roleButton('feedkeys-revoke-confirm-ok', 'Confirm revoke', 'btn btn-primary btn-sm', () => {
            this._confirmRevoke(record, cell);
        });

        const cancel = this._roleButton('feedkeys-revoke-confirm-cancel', 'Cancel', 'btn btn-secondary btn-sm', () => {
            this._restoreActions(cell, record);
        });

        wrap.appendChild(note);
        wrap.appendChild(ok);
        wrap.appendChild(cancel);
        cell.appendChild(wrap);
    },

    /** Confirm a revoke: PUT /feed-credentials/<id> with only
     *  {"revoked": true}, then reload the table; on failure show
     *  "Could not revoke the key." in the row and restore the
     *  buttons. */
    async _confirmRevoke(record, cell) {
        const id = this._text(record.id).trim();
        if (id === '') {
            this._restoreActions(cell, record);
            return;
        }
        let res;
        try {
            res = await ApiClient.put('/feed-credentials/' + encodeURIComponent(id), {
                revoked: true,
            });
        } catch (e) {
            res = null;
        }
        if (res && res.ok) {
            this._loadTable();
            return;
        }
        const td = this._restoreActions(cell, record);
        this._rowActionError(td, 'feedkeys-revoke-error', 'Could not revoke the key.');
    },

    /** Begin the PII access change for a row: when the record's
     *  pii_reader is exactly true the button reads "Withhold PII
     *  values" and the PUT goes out at once with only
     *  {"pii_reader": false}; otherwise it reads "Allow PII values"
     *  and the confirmation is shown first. */
    _startPii(cell, record) {
        if (record.pii_reader === true) {
            this._confirmPii(cell, record, false);
            return;
        }
        this._startPiiAllow(cell, record);
    },

    /** Replace the row's action cell with the allow confirmation:
     *  "Allow <name> to read PII values? Tools using this key will
     *  receive the values of PII-flagged fields." plus "Confirm allow"
     *  and "Cancel" buttons.  "Cancel" restores the row's buttons and
     *  sends nothing; "Confirm allow" sends PUT /feed-credentials/<id>
     *  with only {"pii_reader": true}. */
    _startPiiAllow(cell, record) {
        cell.textContent = '';
        const wrap = document.createElement('span');
        wrap.setAttribute('data-testid', 'feedkeys-pii-confirm');
        const note = document.createElement('span');
        note.setAttribute('data-testid', 'feedkeys-pii-note');
        note.textContent =
            'Allow ' + this._text(record.name) +
            ' to read PII values? Tools using this key will receive the values of PII-flagged fields.';

        const ok = this._roleButton('feedkeys-pii-confirm-ok', 'Confirm allow', 'btn btn-primary btn-sm', () => {
            this._confirmPii(cell, record, true);
        });

        const cancel = this._roleButton('feedkeys-pii-confirm-cancel', 'Cancel', 'btn btn-secondary btn-sm', () => {
            this._restoreActions(cell, record);
        });

        wrap.appendChild(note);
        wrap.appendChild(ok);
        wrap.appendChild(cancel);
        cell.appendChild(wrap);
    },

    /** Send the PII access PUT: PUT /feed-credentials/<id> with only
     *  {"pii_reader": allow}, then reload the table; on failure show
     *  "Could not change PII access." in the row and restore the
     *  buttons. */
    async _confirmPii(cell, record, allow) {
        const id = this._text(record.id).trim();
        if (id === '') {
            this._restoreActions(cell, record);
            return;
        }
        let res;
        try {
            res = await ApiClient.put('/feed-credentials/' + encodeURIComponent(id), {
                pii_reader: allow,
            });
        } catch (e) {
            res = null;
        }
        if (res && res.ok) {
            this._loadTable();
            return;
        }
        const td = this._restoreActions(cell, record);
        this._rowActionError(td, 'feedkeys-pii-error', 'Could not change PII access.');
    },

    /** Replace the row's action cell with the delete confirmation:
     *  "Delete <name>?" plus "Confirm delete" and "Cancel" buttons.
     *  "Cancel" restores the row's buttons and sends nothing;
     *  "Confirm delete" sends DELETE /feed-credentials/<id>. */
    _startDelete(cell, record) {
        cell.textContent = '';
        const wrap = document.createElement('span');
        wrap.setAttribute('data-testid', 'feedkeys-delete-confirm');
        const note = document.createElement('span');
        note.setAttribute('data-testid', 'feedkeys-delete-note');
        note.textContent = 'Delete ' + this._text(record.name) + '?';

        const ok = this._roleButton('feedkeys-delete-confirm-ok', 'Confirm delete', 'btn btn-primary btn-sm', () => {
            this._confirmDelete(record, cell);
        });

        const cancel = this._roleButton('feedkeys-delete-confirm-cancel', 'Cancel', 'btn btn-secondary btn-sm', () => {
            this._restoreActions(cell, record);
        });

        wrap.appendChild(note);
        wrap.appendChild(ok);
        wrap.appendChild(cancel);
        cell.appendChild(wrap);
    },

    /** Confirm a delete: DELETE /feed-credentials/<id>, then reload
     *  the table; on failure show "Could not delete the key." in the
     *  row and restore the buttons. */
    async _confirmDelete(record, cell) {
        const id = this._text(record.id).trim();
        if (id === '') {
            this._restoreActions(cell, record);
            return;
        }
        let res;
        try {
            res = await ApiClient.delete('/feed-credentials/' + encodeURIComponent(id));
        } catch (e) {
            res = null;
        }
        if (res && res.ok) {
            this._loadTable();
            return;
        }
        const td = this._restoreActions(cell, record);
        this._rowActionError(td, 'feedkeys-delete-error', 'Could not delete the key.');
    },

    /** One <tr> per credential.  Reads only id, name, principal,
     *  key_prefix, revoked, pii_reader, created_at and last_used_at and
     *  writes every value with textContent — nothing else from the row
     *  is touched. */
    _renderRow(row) {
        const record = row && typeof row === 'object' ? row : {};
        const cells = [
            ['feedkeys-name', this._text(record.name)],
            ['feedkeys-principal', this._text(record.principal)],
            ['feedkeys-key', this._keyLabel(record)],
            ['feedkeys-status', this._statusLabel(record)],
            ['feedkeys-pii', this._piiLabel(record)],
        ];
        const tr = document.createElement('tr');
        tr.setAttribute('data-testid', 'feedkeys-row');
        for (let i = 0; i < cells.length; i++) {
            const td = document.createElement('td');
            td.setAttribute('data-testid', cells[i][0]);
            td.textContent = cells[i][1];
            tr.appendChild(td);
        }
        tr.appendChild(
            this._timeCell('feedkeys-created', record.created_at, this._stamp(record.created_at))
        );
        const lastUsed = this._lastUsedValue(record);
        const lastUsedText = lastUsed === null ? 'Never' : this._stamp(lastUsed);
        const lastUsedCell = this._timeCell('feedkeys-last-used', lastUsed, lastUsedText);
        if (this._isStale(record, this._nowMs())) {
            tr.setAttribute('data-stale', 'true');
            const stale = document.createElement('span');
            stale.className = 'feedkeys-stale';
            stale.setAttribute('data-testid', 'feedkeys-stale');
            stale.textContent = this.STALE_LABEL;
            lastUsedCell.appendChild(stale);
        }
        tr.appendChild(lastUsedCell);
        tr.appendChild(this._renderActionsCell(record));
        return tr;
    },

    /** The credentials table: an eight-column header plus one row per
     *  credential.  Built entirely with createElement/textContent. */
    _renderTable(rows) {
        const table = document.createElement('table');
        table.className = 'wh-feedkeys-table';
        table.setAttribute('data-testid', 'feedkeys-table');

        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        const headers = ['Name', 'Principal', 'Key', 'Status', 'PII values', 'Created', 'Last used', 'Actions'];
        for (let i = 0; i < headers.length; i++) {
            const th = document.createElement('th');
            th.textContent = headers[i];
            headRow.appendChild(th);
        }
        thead.appendChild(headRow);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        for (let i = 0; i < rows.length; i++) {
            tbody.appendChild(this._renderRow(rows[i]));
        }
        table.appendChild(tbody);
        return table;
    },

    /** The failed read's note: a .wh-empty.wh-err element
     *  (data-testid "feedkeys-load-error") holding the sentence in its
     *  own element (data-testid "feedkeys-error"), the read's message
     *  as text in its own element (data-testid
     *  "feedkeys-error-message") when the read carries one, and a Retry
     *  button (data-testid "feedkeys-retry") that runs the table's own
     *  load again.  The message is assigned as text, so a payload of
     *  markup renders literally instead of becoming elements. */
    _buildLoadErrorNote(message) {
        const note = document.createElement('div');
        note.className = 'wh-empty wh-err';
        note.setAttribute('data-testid', 'feedkeys-load-error');

        const sentence = document.createElement('div');
        sentence.setAttribute('data-testid', 'feedkeys-error');
        sentence.textContent = 'Could not load feed keys.';
        note.appendChild(sentence);

        const text = this._text(message);
        if (text !== '') {
            const messageEl = document.createElement('div');
            messageEl.setAttribute('data-testid', 'feedkeys-error-message');
            messageEl.textContent = text;
            note.appendChild(messageEl);
        }

        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn';
        retry.setAttribute('data-testid', 'feedkeys-retry');
        retry.textContent = 'Retry';
        retry.addEventListener('click', () => {
            this._loadTable();
        });
        note.appendChild(retry);
        return note;
    },

    /** The slot's skeleton while a read is out and no key row is on
     *  screen: one .wh-skel-list element (data-testid
     *  "feedkeys-loading", aria-hidden) holding three .wh-skel bars
     *  and no text, so the slot never empties and refills.  Built with
     *  createElement like the rest of the module; it carries no form
     *  control, button or link. */
    _buildLoadingRows() {
        const wrap = document.createElement('div');
        wrap.className = 'wh-skel-list';
        wrap.setAttribute('data-testid', 'feedkeys-loading');
        wrap.setAttribute('aria-hidden', 'true');
        const bars = [
            'wh-skel',
            'wh-skel wh-skel-short',
            'wh-skel wh-skel-wide',
        ];
        for (let i = 0; i < bars.length; i++) {
            const bar = document.createElement('div');
            bar.className = bars[i];
            wrap.appendChild(bar);
        }
        return wrap;
    },

    /** The empty list's state: one .wh-empty-state element
     *  (data-testid "feedkeys-empty", as before) in place of the line,
     *  holding the h3.wh-empty-state-title "No feed keys yet", the
     *  p.wh-empty-state-copy's one sentence — the panel is admin-only,
     *  so one, not a role-aware pair — and the "Create a feed key"
     *  start (data-testid "feedkeys-start"), the panel's own
     *  _roleButton like "New feed key", that opens the create form as
     *  "New feed key" does, with the focus in its Name field.  Styled
     *  by the shared empty state alone. */
    _buildEmptyState() {
        const empty = document.createElement('div');
        empty.className = 'wh-empty-state';
        empty.setAttribute('data-testid', 'feedkeys-empty');

        const title = document.createElement('h3');
        title.className = 'wh-empty-state-title';
        title.textContent = 'No feed keys yet';
        empty.appendChild(title);

        const copy = document.createElement('p');
        copy.className = 'wh-empty-state-copy';
        copy.textContent = 'Keys appear here as you create them; each lets one tool read the feed.';
        empty.appendChild(copy);

        empty.appendChild(this._roleButton('feedkeys-start', 'Create a feed key', 'btn btn-secondary', () => {
            this._openForm();
        }, true));

        return empty;
    },

    /** Fetch GET /feed-credentials through ApiClient and render the
     *  answer into the table slot: one row per credential, the empty
     *  list's shared empty state for an empty list, or — when the read
     *  fails or
     *  answers something that is not a list — the failed read's note:
     *  the sentence "Could not load feed keys.", the read's message
     *  when it carries one, and a Retry that runs this load again.
     *  While the read is out the slot carries aria-busy="true" and,
     *  with no key row on screen (nothing yet, the empty line or the
     *  error note) holds the skeleton (data-testid
     *  "feedkeys-loading"); key rows on screen (a re-read after a
     *  revoke, a PII change, a delete or a new key) stay, with the
     *  slot's scroll position, until the answer.  Whatever the answer,
     *  the slot then shows the table, the empty line or the error note
     *  and the busy mark is removed once no read is out any more. */
    async _loadTable() {
        const slot = this._tableSlot();
        if (!slot) return;

        // While the read is out the slot is busy; with no key row on
        // screen (nothing yet, the empty line or the error note) it
        // holds the skeleton, and key rows on screen stay — with the
        // slot's scroll position — until the answer.
        this._tableReadsOut += 1;
        slot.setAttribute('aria-busy', 'true');
        if (!slot.querySelector('[data-testid="feedkeys-row"]')) {
            slot.textContent = '';
            slot.appendChild(this._buildLoadingRows());
        }

        let res;
        try {
            res = await ApiClient.get('/feed-credentials');
        } catch (e) {
            res = null;
        }
        this._tableReadsOut -= 1;

        slot.textContent = '';
        if (res && res.ok && Array.isArray(res.data) && res.data.length === 0) {
            slot.appendChild(this._buildEmptyState());
        } else if (res && res.ok && Array.isArray(res.data)) {
            slot.appendChild(this._renderTable(res.data));
        } else {
            slot.appendChild(this._buildLoadErrorNote(res && res.error));
        }
        if (this._tableReadsOut === 0) {
            slot.removeAttribute('aria-busy');
        }
    },

    /**
     * Boot the panel.  Called from studio.html on Studio boot like the
     * other Studio modules.
     *
     * When Auth.isAdmin() is false or throws, the section is removed
     * from the DOM and no request is made.  For an admin, the section's
     * controls (New feed key button, error line, reveal slot — the
     * create form is built on first use) are built once and the
     * credentials table is loaded.
     */
    async init() {
        const section = this._section();
        if (!section) return;
        if (!this._isAdmin()) {
            // The studio renders admin-only controls conditionally: for a
            // non-admin (or a throwing Auth.isAdmin()) the whole section
            // leaves the DOM, so no element carrying
            // data-requires-role="admin" is left behind.
            section.remove();
            return;
        }
        section.hidden = false;

        const addressEl = section.querySelector('[data-testid="feedkeys-address"]');
        if (addressEl) {
            addressEl.textContent = this._feedAddress();
        }

        const host = this._host();
        if (!host) return;
        if (!host.querySelector('[data-testid="feedkeys-toolbar"]')) {
            this._buildControls(host);
        }
        await this._loadTable();
    },
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { FeedKeys };
}
if (typeof window !== 'undefined') {
    window.FeedKeys = FeedKeys;
}
