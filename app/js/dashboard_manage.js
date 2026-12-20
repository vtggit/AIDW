/**
 * Dashboard management — the admin's create, rename and delete.
 *
 * The "New dashboard" button stands in the shell's page header (at the
 * head of the dashboards section where the page has no header) only
 * while the signed-in user is an admin: it is mounted into the DOM for
 * an admin and removed from it for anyone else, so a non-admin's page
 * carries no admin control in it at all.  It opens the create form
 * (data-testid "dashboard-create-form") at the head of the grid: a name
 * and an optional description, a Create that sends POST /api/dashboards,
 * a Cancel and an Escape that close the form without sending.  An empty
 * or whitespace name stops at "Dashboard name is required." and sends
 * nothing; a refused send shows the server's message in the form's
 * alert and keeps the typed name and description, so the send may be
 * made again — a validation refusal shows the `msg` of its `detail`
 * array, not a standing sentence.  The form's alert line stands directly
 * after the name field, and while it speaks of the name that field
 * carries the invalid mark and the described-by pointing at the line's
 * own id — a clean send lifts both.
 *
 * Every rendered dashboard card's head (Warehouse.renderDashboards)
 * carries a Rename and a Delete for an admin.  Rename opens the form
 * (data-testid "dashboard-rename-form") directly after the card's head,
 * prefilled with the dashboard's name: Save sends
 * PUT /api/dashboards/{id} with the typed name, an empty name sends
 * nothing, and a refusal keeps the typed name beside the server's
 * message.  Delete opens the confirmation (data-testid
 * "dashboard-delete-confirm") that states the card's tile count;
 * confirming sends DELETE /api/dashboards/{id}, closes the open
 * drill-down, and reloads the list.
 *
 * A send goes once: while a create, a rename's Save or a delete's
 * confirmation is out its box is busy (aria-busy) and its button reads
 * disabled (aria-disabled), so a second press, a double click or
 * another Enter in the form lands on the request already made.  Both
 * marks go with the answer, and a card with a send still out keeps the
 * box it stands in, so the head's Rename or Delete cannot stand a fresh
 * one that would send the same write a second time.  Closing a box hands
 * the focus to the control it began from — the header's button for the
 * create form, the card's own Rename or Delete for its form or
 * confirmation — and a create or a delete hands it to the header's
 * button and a saved rename to the card's Rename, the card looked up by
 * its id in the list that has just reloaded.
 *
 * While an arrangement stands unsaved (js/arrange.js), opening a form or
 * confirmation, submitting a form, and confirming a delete all ask the
 * mode first and act on nothing where it refuses — the bar's alert and
 * the focus take the word instead, and a form or confirmation that stood
 * before the mode kept standing.
 *
 * A role change that settles without a reload takes every management
 * control with it — the header's button, an open create or rename form,
 * an open confirmation, and any per-card Rename, Delete or Arrange tiles
 * the last render left in the DOM — and puts the header's button back
 * when the user regains the role.
 *
 * Talks to the backend only through ApiClient.  Every name, description
 * and server message is put in as inert text, never as HTML.
 */
const DashboardManage = {
    _createBtn: null,
    _lastAdmin: null,
    _gridObserver: null,
    _roleTimer: null,
    _errorSeq: 0,
    // What each send still waiting for its answer writes: a dashboard id
    // for a rename or a delete, 'create' for a new dashboard.
    _outstanding: new Set(),

    init() {
        const grid = document.getElementById('dashboards');
        if (!grid) return;
        grid.addEventListener('click', (e) => this._onClick(e));
        grid.addEventListener('submit', (e) => this._onSubmit(e));
        grid.addEventListener('keydown', (e) => this._onKeyDown(e));
        // The grid's re-render is where the list — and with it the
        // per-card controls — settles: re-assert the header's button on
        // it, so a render that ran before the role was known cannot
        // outlive the button's gate.
        if (typeof MutationObserver !== 'undefined') {
            this._gridObserver = new MutationObserver(() => this._syncCreateButton());
            this._gridObserver.observe(grid, { childList: true, subtree: true });
        }
        // The role settles asynchronously after the boot reads, and it
        // can change in place, without a reload: watch it on a tick.
        this._lastAdmin = this._isAdmin();
        this._syncCreateButton();
        this._roleTimer = setInterval(() => this._watchRole(), 250);
    },

    _isAdmin() {
        try {
            return typeof Auth !== 'undefined'
                && typeof Auth.isAdmin === 'function'
                && Auth.isAdmin() === true;
        } catch (e) {
            return false;
        }
    },

    /** The arrange mode's refusal for an admin action (js/arrange.js):
     * true stands the mode's sentence on the bar's alert with the focus
     * on the bar, and the action goes nowhere. */
    _arrangeRefuses() {
        return typeof Arrange !== 'undefined'
            && typeof Arrange.refuses === 'function'
            && Arrange.refuses() === true;
    },

    /** A role that changed in place: re-assert the header's button and,
     * where the user lost the role, strip every management control the
     * last admin render left in the DOM. */
    _watchRole() {
        const admin = this._isAdmin();
        if (admin === this._lastAdmin) return;
        this._lastAdmin = admin;
        this._syncCreateButton();
        if (!admin) this._stripControls();
    },

    _stripControls() {
        const grid = document.getElementById('dashboards');
        if (!grid) return;
        const selectors = [
            '.dash-manage-form',
            '.dash-manage-confirm',
            '[data-action="rename-dashboard"]',
            '[data-action="delete-dashboard"]',
            '[data-action="edit-layout"]',
        ].join(', ');
        for (const el of grid.querySelectorAll(selectors)) el.remove();
    },

    /**
     * Stand the header's "New dashboard" button while the signed-in
     * user is an admin, remove it from the DOM otherwise.  The button's
     * home is the shell's page header, the dashboards section where the
     * page has no header, and a header that appears after the button
     * stood in the fallback takes it back.
     */
    _syncCreateButton() {
        const button = this._createButtonNode();
        if (!button) return;
        const header = document.querySelector('.aidw-main-header');
        const panel = document.querySelector('.dd-grid-panel');
        const home = header || panel;
        if (!home) return; // neither container stands yet; the next sync takes it
        if (button.parentNode !== home) home.appendChild(button);
    },

    /** The header's button node, created once: in the DOM for an admin,
     * out of it for anyone else. */
    _createButtonNode() {
        const admin = this._isAdmin();
        if (!admin) {
            if (this._createBtn && this._createBtn.isConnected) this._createBtn.remove();
            return null;
        }
        if (!this._createBtn || !this._createBtn.isConnected) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn btn-primary dd-new-dash-btn';
            button.setAttribute('data-testid', 'new-dashboard-btn');
            button.setAttribute('data-requires-role', 'admin');
            button.textContent = 'New dashboard';
            button.addEventListener('click', () => this._openCreateForm());
            this._createBtn = button;
        }
        return this._createBtn;
    },

    // ---- the per-card controls (rendered by Warehouse.renderDashboards) --

    _onClick(e) {
        const btn = e.target.closest ? e.target.closest('[data-action]') : null;
        if (!btn) return;
        const action = btn.getAttribute('data-action');
        if (action !== 'rename-dashboard' && action !== 'delete-dashboard') return;
        e.preventDefault();
        e.stopPropagation();
        // A control the role no longer holds sends nothing.
        if (!this._isAdmin()) return;
        // The arrangement in hand is asked about before a card's control
        // opens: a refusal stands on its bar, and nothing opens.
        if (this._arrangeRefuses()) return;
        const card = btn.closest ? btn.closest('.dashboard-card') : null;
        if (!card) return;
        if (action === 'rename-dashboard') this._openRename(card);
        else this._openDeleteConfirm(card);
    },

    _onSubmit(e) {
        const form = e.target.closest ? e.target.closest('form.dash-manage-form') : null;
        if (!form) return;
        e.preventDefault();
        if (!this._isAdmin()) return;
        // The arrangement in hand is asked about before a send goes out:
        // a refusal stands on its bar, and nothing sends.
        if (this._arrangeRefuses()) return;
        const id = form.getAttribute('data-testid');
        if (id === 'dashboard-create-form') this._submitCreate(form);
        else if (id === 'dashboard-rename-form') this._submitRename(form);
    },

    /** Escape closes the form or confirmation the focus stands in and
     * hands the focus back where it came from; the card's data stays. */
    _onKeyDown(e) {
        if (e.key !== 'Escape') return;
        const box = e.target.closest
            ? e.target.closest('.dash-manage-form, .dash-manage-confirm')
            : null;
        if (!box) return;
        this._closeBox(box);
    },

    // ---- the create form ----------------------------------------------------

    _openCreateForm() {
        // The arrangement in hand is asked about before the form opens:
        // a refusal stands on its bar, and nothing opens.
        if (this._arrangeRefuses()) return;
        const grid = document.getElementById('dashboards');
        if (!grid || this._isOut('create')
            || grid.querySelector('[data-testid="dashboard-create-form"]')) return;
        const form = document.createElement('form');
        form.className = 'dash-manage-form dd-manage-form';
        form.setAttribute('data-testid', 'dashboard-create-form');
        form.setAttribute('aria-label', 'New dashboard');
        form.setAttribute('data-return-focus', 'new-dashboard-btn');

        const nameField = this._field('Dashboard name', 'dash-create-name');
        const descField = this._field('Description (optional)', 'dash-create-desc');
        // The name's alert line follows the name it refuses, before the
        // description.
        form.append(nameField, this._errorLine('dash-create-error'), descField);
        form.appendChild(this._actions(
            this._button('submit', 'btn btn-primary dash-manage-btn', 'dash-create-submit', 'Create', () => {}),
            this._button('button', 'btn btn-secondary dash-manage-btn', 'dash-create-cancel', 'Cancel', () => this._closeBox(form)),
        ));

        grid.insertBefore(form, grid.firstChild);
        nameField.querySelector('input').focus();
    },

    async _submitCreate(form) {
        const nameInput = form.querySelector('[data-testid="dash-create-name"]');
        const descInput = form.querySelector('[data-testid="dash-create-desc"]');
        const error = form.querySelector('[data-testid="dash-create-error"]');
        const button = form.querySelector('[data-testid="dash-create-submit"]');
        if (this._isBusy(form) || this._isOut('create')) return;
        const name = (nameInput.value || '').trim();
        if (name === '') {
            this._showNameError(error, nameInput, 'Dashboard name is required.');
            if (nameInput) nameInput.focus();
            return;
        }
        const body = { name };
        const description = (descInput.value || '').trim();
        if (description !== '') body.description = description;
        this._clearNameError(error, nameInput);
        const res = await this._send('create', form, button,
            () => ApiClient.post('/dashboards', body));
        if (!res.ok) {
            // The typed name and description stand: the send may be made again.
            this._showNameError(error, nameInput, this._errText(res));
            return;
        }
        form.remove();
        if (typeof Warehouse !== 'undefined') {
            Warehouse._toast('Dashboard created.');
            await Warehouse.loadDashboards();
        }
        this._returnFocus(form);
    },

    // ---- the rename form ----------------------------------------------------

    _openRename(card) {
        const head = card.querySelector('.dash-head');
        if (!head) return;
        if (!this._closeManage(card)) return;
        const form = document.createElement('form');
        form.className = 'dash-manage-form dd-manage-form';
        form.setAttribute('data-testid', 'dashboard-rename-form');
        form.setAttribute('data-dashboard-id', card.getAttribute('data-id') || '');
        form.setAttribute('aria-label', 'Rename dashboard');
        form.setAttribute('data-return-focus', 'rename-dashboard');

        const nameField = this._field('Dashboard name', 'dash-rename-input');
        const heading = head.querySelector('h3');
        nameField.querySelector('input').value = heading ? heading.textContent : '';
        form.append(nameField, this._errorLine('dash-rename-error'));
        form.appendChild(this._actions(
            this._button('submit', 'btn btn-primary dash-manage-btn', 'dash-rename-save', 'Save', () => {}),
            this._button('button', 'btn btn-secondary dash-manage-btn', 'dash-rename-cancel', 'Cancel', () => this._closeBox(form)),
        ));

        head.insertAdjacentElement('afterend', form);
        nameField.querySelector('input').focus();
    },

    async _submitRename(form) {
        const input = form.querySelector('[data-testid="dash-rename-input"]');
        const error = form.querySelector('[data-testid="dash-rename-error"]');
        const button = form.querySelector('[data-testid="dash-rename-save"]');
        const id = form.getAttribute('data-dashboard-id') || '';
        if (this._isBusy(form) || this._isOut('rename:' + id)) return;
        const name = (input.value || '').trim();
        if (name === '') {
            this._showNameError(error, input, 'Dashboard name is required.');
            if (input) input.focus();
            return;
        }
        this._clearNameError(error, input);
        const res = await this._send('rename:' + id, form, button,
            () => ApiClient.put(`/dashboards/${encodeURIComponent(id)}`, { name }));
        if (!res.ok) {
            this._showNameError(error, input, this._errText(res));
            return;
        }
        form.remove();
        if (typeof Warehouse !== 'undefined') {
            Warehouse._toast('Dashboard renamed.');
            await Warehouse.loadDashboards();
        }
        this._returnFocus(form);
    },

    // ---- the delete confirmation --------------------------------------------

    _openDeleteConfirm(card) {
        const head = card.querySelector('.dash-head');
        if (!head) return;
        if (!this._closeManage(card)) return;
        const tiles = card.querySelectorAll('.wh-items .wh-item').length;
        const sentence = tiles === 0
            ? 'Delete this empty dashboard?'
            : tiles === 1
                ? 'Delete this dashboard and its 1 tile?'
                : `Delete this dashboard and its ${tiles} tiles?`;
        const box = document.createElement('div');
        box.className = 'dash-manage-confirm dd-manage-confirm';
        box.setAttribute('data-testid', 'dashboard-delete-confirm');
        box.setAttribute('data-dashboard-id', card.getAttribute('data-id') || '');
        box.setAttribute('data-return-focus', 'delete-dashboard');

        const text = document.createElement('p');
        text.className = 'dash-manage-confirm-text';
        text.setAttribute('data-testid', 'dash-delete-confirm-text');
        text.textContent = sentence;
        box.append(text, this._errorLine('dash-delete-error'));
        box.appendChild(this._actions(
            this._button('button', 'btn btn-danger dash-manage-btn', 'dash-delete-confirm-btn', 'Confirm delete', () => this._confirmDelete(box)),
            this._button('button', 'btn btn-secondary dash-manage-btn', 'dash-delete-cancel', 'Cancel', () => this._closeBox(box)),
        ));

        head.insertAdjacentElement('afterend', box);
        box.querySelector('[data-testid="dash-delete-confirm-btn"]').focus();
    },

    async _confirmDelete(box) {
        // The arrangement in hand is asked about before the write goes
        // out: a refusal stands on its bar, and nothing sends.
        if (this._arrangeRefuses()) return;
        const error = box.querySelector('[data-testid="dash-delete-error"]');
        const button = box.querySelector('[data-testid="dash-delete-confirm-btn"]');
        const id = box.getAttribute('data-dashboard-id') || '';
        if (this._isBusy(box) || this._isOut('delete:' + id)) return;
        this._clearError(error);
        const res = await this._send('delete:' + id, box, button,
            () => ApiClient.delete(`/dashboards/${encodeURIComponent(id)}`));
        if (!res.ok) {
            this._showError(error, this._errText(res));
            return;
        }
        box.remove();
        if (typeof Drilldown !== 'undefined') Drilldown.close({ restoreFocus: false });
        if (typeof Warehouse !== 'undefined') {
            Warehouse._toast('Dashboard deleted.');
            await Warehouse.loadDashboards();
        }
        // The card left the grid with its Delete: the header's button
        // carries the focus on.
        this._focusControl('new-dashboard-btn', '');
    },

    /** One management form or confirmation at a time per card: the open
     * one makes way for the one the head's button asks for — and a card
     * with a send still out keeps the box it stands in, so the ask lands
     * on that send instead of standing a fresh box that would send the
     * same write a second time.  False when the ask must be dropped. */
    _closeManage(card) {
        const id = card.getAttribute('data-id') || '';
        if (this._isOut('rename:' + id) || this._isOut('delete:' + id)) return false;
        const open = card.querySelector('.dash-manage-form, .dash-manage-confirm');
        if (open) {
            if (this._isBusy(open)) return false;
            open.remove();
        }
        return true;
    },

    // ---- one send, one focus -------------------------------------------------

    /** A box whose send is still out: another ask lands on that send. */
    _isBusy(box) {
        return box.getAttribute('aria-busy') === 'true';
    },

    /** A write the backend has not answered yet, whatever became of the
     * box it was sent from: another ask for the same thing lands on it. */
    _isOut(key) {
        return this._outstanding.has(key);
    },

    /** Make one send, marked while it waits: the box is busy and its
     * button reads disabled until the answer comes, and `key` holds the
     * write for as long as it does — so no second press, double click or
     * Enter, and no box reopened or redrawn over a send still out, reaches
     * the backend ahead of the answer.  Both marks go with the answer,
     * refusal or not, and the box may be sent again. */
    async _send(key, box, button, request) {
        this._outstanding.add(key);
        box.setAttribute('aria-busy', 'true');
        if (button) button.setAttribute('aria-disabled', 'true');
        try {
            return await request();
        } finally {
            this._outstanding.delete(key);
            box.removeAttribute('aria-busy');
            if (button) button.removeAttribute('aria-disabled');
        }
    },

    /** Close a form or confirmation without sending, the focus going
     * back to the control that opened it. */
    _closeBox(box) {
        box.remove();
        this._returnFocus(box);
    },

    /** The focus for a box that has closed: the control it names as its
     * opener, in the card it belongs to. */
    _returnFocus(box) {
        const testid = box.getAttribute('data-return-focus');
        if (!testid) return;
        this._focusControl(testid, box.getAttribute('data-dashboard-id') || '');
    },

    /** Focus a control by its test id — inside the card of `dashId`
     * where one is named, in the page otherwise.  The card is looked up
     * by its id, so a grid redrawn since the box opened loses nothing.
     * The focus goes only where it stands nowhere — the active element
     * the body: a user who has gone on to another control stays there. */
    _focusControl(testid, dashId) {
        if (document.activeElement !== document.body) return;
        const scope = dashId === '' ? document : this._cardById(dashId);
        if (!scope) return;
        const control = scope.querySelector(`[data-testid="${testid}"]`);
        if (control) control.focus();
    },

    /** The grid's card of a dashboard id, as it stands after a redraw. */
    _cardById(dashId) {
        for (const card of document.querySelectorAll('[data-testid="dashboard"]')) {
            if (card.getAttribute('data-id') === dashId) return card;
        }
        return null;
    },

    // ---- the forms' pieces ----------------------------------------------------

    /** One labelled, full-width text input of a management form. */
    _field(labelText, testid) {
        const label = document.createElement('label');
        label.className = 'dash-manage-field';
        const caption = document.createElement('span');
        caption.textContent = labelText;
        const input = document.createElement('input');
        input.type = 'text';
        input.setAttribute('data-testid', testid);
        label.append(caption, input);
        return label;
    },

    /** The form's or confirmation's error line: an alert, empty and out
     * of the flow until a send is refused. */
    _errorLine(testid) {
        const error = document.createElement('p');
        error.className = 'dash-manage-error';
        error.setAttribute('role', 'alert');
        error.setAttribute('data-testid', testid);
        // The line's id is its own and unique on the page, so a field's
        // described-by can name it while two forms of one kind stand.
        this._errorSeq += 1;
        error.setAttribute('id', `${testid}-${this._errorSeq}`);
        error.hidden = true;
        return error;
    },

    _actions(...buttons) {
        const actions = document.createElement('div');
        actions.className = 'dash-manage-actions';
        buttons.forEach((b) => actions.appendChild(b));
        return actions;
    },

    _button(type, className, testid, text, onClick) {
        const button = document.createElement('button');
        button.type = type;
        button.className = className;
        button.setAttribute('data-testid', testid);
        button.textContent = text;
        button.addEventListener('click', onClick);
        return button;
    },

    _showError(el, message) {
        if (!el) return;
        el.textContent = message;
        el.hidden = false;
    },

    _clearError(el) {
        if (!el) return;
        el.textContent = '';
        el.hidden = true;
    },

    /** The error about a form's name: the sentence in the line, the
     * invalid mark and the described-by naming that line on the input. */
    _showNameError(error, input, message) {
        this._showError(error, message);
        if (!error || !input) return;
        input.setAttribute('aria-invalid', 'true');
        if (error.id) input.setAttribute('aria-describedby', error.id);
    },

    /** The name's line emptied and its field's marks lifted: a send that
     * is accepted. */
    _clearNameError(error, input) {
        this._clearError(error);
        if (!input) return;
        input.removeAttribute('aria-invalid');
        input.removeAttribute('aria-describedby');
    },

    /** The server's message out of an ApiClient refusal, in its own words
     * when it carries one: the refused body's `detail` first, the
     * normalized result's words after, and the standing sentence only for
     * a body that speaks none. */
    _errText(res) {
        if (!res) return 'The request failed.';
        const body = this._detailText(res._responseBody) || this._detailText(res.responseBody);
        if (body !== '') return body;
        const error = this._detailText(res.error);
        if (error !== '') return error;
        const e = res.error;
        if (typeof e === 'string' && e !== '') return e;
        if (e && typeof e.detail === 'string' && e.detail !== '') return e.detail;
        if (e && typeof e.message === 'string' && e.message !== '') return e.message;
        return 'The request failed.';
    },

    /** A refusal body's `detail` as display text: a string as it stands,
     * and FastAPI's validation array in its entries' own `msg`, joined as
     * ApiClient joins them.  '' when the body carries no readable detail
     * — an odd or hostile body is read, never thrown on. */
    _detailText(body) {
        if (!body || typeof body !== 'object') return '';
        const detail = body.detail;
        if (typeof detail === 'string') return detail.trim();
        if (!Array.isArray(detail)) return '';
        const parts = [];
        for (const entry of detail) {
            if (entry && typeof entry === 'object' && typeof entry.msg === 'string') {
                const part = entry.msg.trim();
                if (part !== '') parts.push(part);
            }
        }
        return parts.join('; ');
    },
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { DashboardManage };
}
