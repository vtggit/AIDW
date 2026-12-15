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
 * made again.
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
        const id = form.getAttribute('data-testid');
        if (id === 'dashboard-create-form') this._submitCreate(form);
        else if (id === 'dashboard-rename-form') this._submitRename(form);
    },

    /** Escape closes the form or confirmation the focus stands in; the
     * card's data stays. */
    _onKeyDown(e) {
        if (e.key !== 'Escape') return;
        const box = e.target.closest
            ? e.target.closest('.dash-manage-form, .dash-manage-confirm')
            : null;
        if (!box) return;
        box.remove();
    },

    // ---- the create form ----------------------------------------------------

    _openCreateForm() {
        const grid = document.getElementById('dashboards');
        if (!grid || grid.querySelector('[data-testid="dashboard-create-form"]')) return;
        const form = document.createElement('form');
        form.className = 'dash-manage-form dd-manage-form';
        form.setAttribute('data-testid', 'dashboard-create-form');
        form.setAttribute('aria-label', 'New dashboard');

        const nameField = this._field('Dashboard name', 'dash-create-name');
        const descField = this._field('Description (optional)', 'dash-create-desc');
        form.append(nameField, descField, this._errorLine('dash-create-error'));
        form.appendChild(this._actions(
            this._button('submit', 'btn btn-primary dash-manage-btn', 'dash-create-submit', 'Create', () => {}),
            this._button('button', 'btn btn-secondary dash-manage-btn', 'dash-create-cancel', 'Cancel', () => form.remove()),
        ));

        grid.insertBefore(form, grid.firstChild);
        nameField.querySelector('input').focus();
    },

    async _submitCreate(form) {
        const nameInput = form.querySelector('[data-testid="dash-create-name"]');
        const descInput = form.querySelector('[data-testid="dash-create-desc"]');
        const error = form.querySelector('[data-testid="dash-create-error"]');
        const name = (nameInput.value || '').trim();
        if (name === '') {
            this._showError(error, 'Dashboard name is required.');
            return;
        }
        const body = { name };
        const description = (descInput.value || '').trim();
        if (description !== '') body.description = description;
        this._clearError(error);
        const res = await ApiClient.post('/dashboards', body);
        if (!res.ok) {
            // The typed name and description stand: the send may be made again.
            this._showError(error, this._errText(res));
            return;
        }
        form.remove();
        if (typeof Warehouse !== 'undefined') {
            Warehouse._toast('Dashboard created.');
            await Warehouse.loadDashboards();
        }
    },

    // ---- the rename form ----------------------------------------------------

    _openRename(card) {
        const head = card.querySelector('.dash-head');
        if (!head) return;
        this._closeManage(card);
        const form = document.createElement('form');
        form.className = 'dash-manage-form dd-manage-form';
        form.setAttribute('data-testid', 'dashboard-rename-form');
        form.setAttribute('data-dashboard-id', card.getAttribute('data-id') || '');
        form.setAttribute('aria-label', 'Rename dashboard');

        const nameField = this._field('Dashboard name', 'dash-rename-input');
        const heading = head.querySelector('h3');
        nameField.querySelector('input').value = heading ? heading.textContent : '';
        form.append(nameField, this._errorLine('dash-rename-error'));
        form.appendChild(this._actions(
            this._button('submit', 'btn btn-primary dash-manage-btn', 'dash-rename-save', 'Save', () => {}),
            this._button('button', 'btn btn-secondary dash-manage-btn', 'dash-rename-cancel', 'Cancel', () => form.remove()),
        ));

        head.insertAdjacentElement('afterend', form);
        nameField.querySelector('input').focus();
    },

    async _submitRename(form) {
        const input = form.querySelector('[data-testid="dash-rename-input"]');
        const error = form.querySelector('[data-testid="dash-rename-error"]');
        const name = (input.value || '').trim();
        if (name === '') {
            this._showError(error, 'Dashboard name is required.');
            return;
        }
        const id = form.getAttribute('data-dashboard-id') || '';
        this._clearError(error);
        const res = await ApiClient.put(`/dashboards/${encodeURIComponent(id)}`, { name });
        if (!res.ok) {
            this._showError(error, this._errText(res));
            return;
        }
        form.remove();
        if (typeof Warehouse !== 'undefined') {
            Warehouse._toast('Dashboard renamed.');
            await Warehouse.loadDashboards();
        }
    },

    // ---- the delete confirmation --------------------------------------------

    _openDeleteConfirm(card) {
        const head = card.querySelector('.dash-head');
        if (!head) return;
        this._closeManage(card);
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

        const text = document.createElement('p');
        text.className = 'dash-manage-confirm-text';
        text.setAttribute('data-testid', 'dash-delete-confirm-text');
        text.textContent = sentence;
        box.append(text, this._errorLine('dash-delete-error'));
        box.appendChild(this._actions(
            this._button('button', 'btn btn-danger dash-manage-btn', 'dash-delete-confirm-btn', 'Confirm delete', () => this._confirmDelete(box)),
            this._button('button', 'btn btn-secondary dash-manage-btn', 'dash-delete-cancel', 'Cancel', () => box.remove()),
        ));

        head.insertAdjacentElement('afterend', box);
        box.querySelector('[data-testid="dash-delete-confirm-btn"]').focus();
    },

    async _confirmDelete(box) {
        const error = box.querySelector('[data-testid="dash-delete-error"]');
        const id = box.getAttribute('data-dashboard-id') || '';
        this._clearError(error);
        const res = await ApiClient.delete(`/dashboards/${encodeURIComponent(id)}`);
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
    },

    /** One management form or confirmation at a time per card: the open
     * one makes way for the one the head's button asks for. */
    _closeManage(card) {
        const open = card.querySelector('.dash-manage-form, .dash-manage-confirm');
        if (open) open.remove();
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

    /** The server's message out of an ApiClient refusal, in its own words
     * when it carries one. */
    _errText(res) {
        const e = res && res.error;
        if (typeof e === 'string' && e !== '') return e;
        if (e && typeof e.detail === 'string' && e.detail !== '') return e.detail;
        if (e && typeof e.message === 'string' && e.message !== '') return e.message;
        return 'The request failed.';
    },
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { DashboardManage };
}
