/**
 * Source edit UI — change one source's set-up in place.
 *
 * Opening a row's Edit button reads the source's set-up
 * (GET /api/sources/{id}/setup) and, on a good answer, shows a card in
 * place of the add form, which is hidden and keeps what was typed in
 * it.  The card edits the set-up as one whole: name, endpoint,
 * protocol version and sign-in.  A save sends all four fields in one
 * PUT to the same setup route; a removal asks first and then sends
 * one DELETE to the source.  A read, save or removal that is refused
 * leaves the page where it was, with the server's message shown as
 * text.  Only the newest read owns the card: an answer to a read that
 * was superseded, or that lands after the card was closed, changes
 * nothing.
 */
const SourceEdit = {
    _currentToken: null,
    _card: null,
    _sourceId: null,
    _datasets: 0,
    _storedName: '',
    _saving: false,
    _deleting: false,
    _keyHandler: null,
    _toastTimer: null,

    open(button) {
        if (!button) return;
        const id = button.getAttribute('data-id');
        if (!id) return;
        const datasets = Number.parseInt(button.getAttribute('data-datasets'), 10);
        this._datasets = Number.isFinite(datasets) && datasets >= 0 ? datasets : 0;
        this._sourceId = id;
        this._saving = false;
        this._deleting = false;
        if (this._card) this._destroyCard();
        const token = { closed: false };
        this._currentToken = token;
        this._hideAddForm();
        this._load(id, token);
    },

    async _load(id, token) {
        let res;
        try {
            res = await ApiClient.get('/sources/' + encodeURIComponent(id) + '/setup');
        } catch (e) {
            res = { ok: false, error: e && e.message ? String(e.message) : '' };
        }
        if (!this._isCurrent(token)) return;
        if (!res || !res.ok || !res.data || typeof res.data !== 'object' ||
            Array.isArray(res.data)) {
            this._currentToken = null;
            this._showAddForm();
            this._toast('Could not read the source — ' + this._errorMessage(res), true);
            this._focusRowControl(id);
            return;
        }
        this._render(res.data, id, token);
    },

    _render(data, id, token) {
        const card = document.createElement('div');
        card.className = 'src-edit-card';
        card.setAttribute('data-testid', 'source-edit');
        card.setAttribute('role', 'group');
        const name = typeof data.name === 'string' ? data.name : '';
        const endpoint = typeof data.endpoint === 'string' ? data.endpoint : '';
        const version = typeof data.protocol_version === 'string'
            ? data.protocol_version
            : (data.protocol_version == null ? null : String(data.protocol_version));
        const signIn = (data.sign_in && typeof data.sign_in === 'object' &&
            !Array.isArray(data.sign_in)) ? data.sign_in : null;
        const principal = signIn && typeof signIn.principal === 'string'
            ? signIn.principal : '';
        const secretRef = signIn && typeof signIn.secret_ref === 'string'
            ? signIn.secret_ref : '';
        this._storedName = name;
        card.setAttribute('aria-label', name ? 'Edit ' + name : 'Edit');

        const heading = document.createElement('h3');
        heading.className = 'src-edit-heading';
        heading.textContent = name ? 'Edit ' + name : 'Edit';
        card.appendChild(heading);

        const fields = document.createElement('div');
        fields.className = 'src-edit-fields';

        const nameField = this._field(fields, 'source-edit-name', 'Name', 'text');
        nameField.value = name;
        const endpointField = this._field(fields, 'source-edit-endpoint', 'Endpoint URL', 'url');
        endpointField.value = endpoint;

        const versionField = this._selectField(fields, 'source-edit-version', 'OData version');
        versionField.appendChild(this._option('v4', 'v4'));
        versionField.appendChild(this._option('v2', 'v2'));
        if (version !== 'v4' && version !== 'v2') {
            if (version === null) {
                versionField.appendChild(this._option('', 'not set'));
            } else {
                versionField.appendChild(this._option(version, version));
            }
        }
        versionField.value = version === null ? '' : version;

        const signinField = this._selectField(fields, 'source-edit-signin', 'Sign-in');
        signinField.appendChild(this._option('none', 'None'));
        signinField.appendChild(this._option('basic', 'User and password'));
        signinField.value = signIn ? 'basic' : 'none';

        const userWrapper = this._fieldWrapper(fields, 'source-edit-user');
        const userField = document.createElement('input');
        userField.type = 'text';
        userField.id = 'source-edit-user';
        userField.setAttribute('data-testid', 'source-edit-user');
        userField.autocomplete = 'off';
        userField.value = principal;
        userWrapper.appendChild(userField);

        const secretWrapper = this._fieldWrapper(fields, 'source-edit-secret');
        const secretField = document.createElement('input');
        secretField.type = 'text';
        secretField.id = 'source-edit-secret';
        secretField.setAttribute('data-testid', 'source-edit-secret');
        secretField.placeholder = 'SOURCE_SECRET_ERP';
        secretField.autocomplete = 'off';
        secretField.setAttribute('aria-describedby', 'source-edit-secret-hint');
        secretField.value = secretRef;
        secretWrapper.appendChild(secretField);

        const hint = document.createElement('p');
        hint.id = 'source-edit-secret-hint';
        hint.className = 'src-signin-hint';
        hint.textContent = "The password stays on the server, as a line SOURCE_SECRET_ERP='…' in its file .env.sources.local. Enter only the variable's name here.";
        fields.appendChild(hint);
        card.appendChild(fields);

        const actions = document.createElement('div');
        actions.className = 'src-edit-actions';
        const saveBtn = this._button(actions, 'source-edit-save', 'Save', 'btn btn-primary');
        const cancelBtn = this._button(actions, 'source-edit-cancel', 'Cancel', 'btn btn-secondary');
        const removeBtn = this._button(actions, 'source-edit-remove', 'Remove source', 'btn btn-secondary');
        removeBtn.classList.add('src-edit-remove');
        card.appendChild(actions);

        const question = document.createElement('div');
        question.className = 'src-edit-question';
        question.setAttribute('data-testid', 'source-edit-question');
        question.hidden = true;
        const questionText = document.createElement('p');
        question.appendChild(questionText);
        const questionActions = document.createElement('div');
        questionActions.className = 'src-edit-question-actions';
        const yesBtn = this._button(questionActions, 'source-edit-remove-yes', 'Remove', 'btn btn-primary');
        const noBtn = this._button(questionActions, 'source-edit-remove-no', 'Cancel', 'btn btn-secondary');
        question.appendChild(questionActions);
        card.appendChild(question);

        this._card = card;
        const form = document.getElementById('source-form');
        const list = document.getElementById('sources');
        if (form && form.parentElement) form.insertAdjacentElement('beforebegin', card);
        else if (list && list.parentElement) list.insertAdjacentElement('beforebegin', card);
        else document.body.appendChild(card);
        this._syncSignin(card);
        this._bind(card, id, token, {
            fields, actions, question, questionText, nameField, endpointField,
            versionField, signinField, userField, secretField,
            saveBtn, cancelBtn, removeBtn, yesBtn, noBtn,
        });
        nameField.focus();
    },

    _field(parent, id, labelText, type) {
        const wrapper = this._fieldWrapper(parent, id);
        const input = document.createElement('input');
        input.type = type;
        input.id = id;
        input.setAttribute('data-testid', id);
        wrapper.appendChild(input);
        return input;
    },

    _fieldWrapper(parent, id) {
        const wrapper = document.createElement('div');
        wrapper.className = 'src-edit-field';
        wrapper.dataset.fieldFor = id;
        const label = document.createElement('label');
        label.className = 'src-field-label';
        label.setAttribute('for', id);
        label.textContent = {
            'source-edit-name': 'Name',
            'source-edit-endpoint': 'Endpoint URL',
            'source-edit-version': 'OData version',
            'source-edit-signin': 'Sign-in',
            'source-edit-user': 'User',
            'source-edit-secret': 'Password variable',
        }[id] || id;
        wrapper.appendChild(label);
        parent.appendChild(wrapper);
        return wrapper;
    },

    _selectField(parent, id, labelText) {
        const wrapper = this._fieldWrapper(parent, id);
        const select = document.createElement('select');
        select.id = id;
        select.setAttribute('data-testid', id);
        wrapper.appendChild(select);
        return select;
    },

    _option(value, label) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        return option;
    },

    _button(parent, testId, text, className) {
        const button = document.createElement('button');
        button.type = 'button';
        button.id = testId;
        button.className = className;
        button.setAttribute('data-testid', testId);
        button.textContent = text;
        parent.appendChild(button);
        return button;
    },

    _bind(card, id, token, refs) {
        card.addEventListener('input', (e) => {
            const target = e.target;
            if (!target || typeof target.id !== 'string') return;
            if (target.id !== 'source-edit-name' && target.id !== 'source-edit-endpoint' &&
                target.id !== 'source-edit-user' && target.id !== 'source-edit-secret') return;
            if (!document.getElementById(target.id + '-error')) return;
            if (typeof target.value !== 'string' || target.value === '') return;
            if (target.value.trim() === '' &&
                (target.id === 'source-edit-name' || target.id === 'source-edit-endpoint')) return;
            this._clearFieldError(target);
        });
        refs.signinField.addEventListener('change', () => {
            this._clearFieldError(refs.userField);
            this._clearFieldError(refs.secretField);
            this._syncSignin(card);
        });
        refs.saveBtn.addEventListener('click', () => this._onSave(id, token, card, refs));
        refs.cancelBtn.addEventListener('click', () => this._close(id, true));
        refs.removeBtn.addEventListener('click', () => this._showQuestion(card, refs));
        refs.yesBtn.addEventListener('click', () => this._onRemove(id, token, card, refs));
        refs.noBtn.addEventListener('click', () => this._showFields(card, refs));
        this._keyHandler = (e) => {
            if (e.key !== 'Escape' || this._card !== card || this._saving || this._deleting) return;
            const target = e.target;
            const active = document.activeElement;
            const inside = (target && card.contains(target)) || (active && card.contains(active));
            if (!inside) return;
            if (!refs.question.hidden) {
                this._showFields(card, refs);
                return;
            }
            this._close(id, true);
        };
        document.addEventListener('keydown', this._keyHandler);
    },

    _syncSignin(card) {
        const signin = card.querySelector('#source-edit-signin');
        if (!signin) return;
        const on = signin.value === 'basic';
        for (const wrapper of card.querySelectorAll('.src-edit-field[data-field-for]')) {
            if (wrapper.dataset.fieldFor === 'source-edit-user' ||
                wrapper.dataset.fieldFor === 'source-edit-secret') {
                wrapper.hidden = !on;
            }
        }
        const hint = card.querySelector('#source-edit-secret-hint');
        if (hint) hint.hidden = !on;
    },

    _onSave(id, token, card, refs) {
        if (this._saving || this._card !== card || !this._isCurrent(token)) return;
        this._removeAlert(card);
        for (const field of [refs.nameField, refs.endpointField, refs.userField, refs.secretField]) {
            this._clearFieldError(field);
        }
        const name = refs.nameField.value.trim();
        const endpoint = refs.endpointField.value.trim();
        const version = refs.versionField.value;
        const withSignin = refs.signinField.value === 'basic';
        const user = refs.userField.value.trim();
        const secret = refs.secretField.value.trim();
        const problems = [];
        if (!name) problems.push([refs.nameField, 'Enter a source name.']);
        if (!endpoint) problems.push([refs.endpointField, 'Enter an endpoint URL.']);
        else if (!this._isWebAddress(endpoint)) {
            problems.push([refs.endpointField, 'Enter the endpoint URL as a web address that starts with https:// or http://.']);
        }
        if (withSignin) {
            if (!user) problems.push([refs.userField, 'Enter the user.']);
            if (!secret) problems.push([refs.secretField, 'Enter the password variable.']);
            else if (!this._isSecretRef(secret)) {
                problems.push([refs.secretField, "Enter the variable's name, not the password: capital letters, digits and underscores, as in SOURCE_SECRET_ERP."]);
            }
        }
        if (problems.length) {
            for (const [field, message] of problems) this._showFieldError(field, message);
            problems[0][0].focus();
            return;
        }
        this._saving = true;
        card.setAttribute('aria-busy', 'true');
        this._setButtons(card, false);
        const payload = {
            name,
            endpoint,
            protocol_version: version === '' ? null : version,
            sign_in: withSignin ? { principal: user, secret_ref: secret } : null,
        };
        this._put(id, token, card, payload, name, refs).catch(() => {});
    },

    async _put(id, token, card, payload, name, refs) {
        let res;
        try {
            res = await ApiClient.put('/sources/' + encodeURIComponent(id) + '/setup', payload);
        } catch (e) {
            res = { ok: false, error: e && e.message ? String(e.message) : '' };
        }
        if (!this._isCurrent(token) || this._card !== card) return;
        this._saving = false;
        if (!res || !res.ok) {
            card.removeAttribute('aria-busy');
            this._setButtons(card, true);
            this._showAlert(card, this._errorMessage(res));
            if (refs && refs.saveBtn) refs.saveBtn.focus();
            return;
        }
        this._close(id, false);
        this._toast('Saved — ' + name, false);
        await this._refreshAndFocus(id);
    },

    _showQuestion(card, refs) {
        if (this._saving || this._deleting || this._card !== card) return;
        const nameField = card.querySelector('#source-edit-name');
        const name = (nameField && nameField.value.trim()) || this._storedName;
        let text;
        if (this._datasets === 0) {
            text = 'Remove ' + name + '? This cannot be undone.';
        } else if (this._datasets === 1) {
            text = 'Remove ' + name + ' with its 1 dataset and the suggestions for it? This cannot be undone.';
        } else {
            text = 'Remove ' + name + ' with its ' + this._datasets +
                ' datasets and the suggestions for them? This cannot be undone.';
        }
        refs.questionText.textContent = text;
        refs.fields.hidden = true;
        if (refs.actions) refs.actions.hidden = true;
        refs.question.hidden = false;
        refs.yesBtn.focus();
    },

    _showFields(card, refs) {
        if (this._card !== card) return;
        this._removeAlert(card);
        refs.question.hidden = true;
        refs.fields.hidden = false;
        if (refs.actions) refs.actions.hidden = false;
        refs.removeBtn.focus();
    },

    _onRemove(id, token, card, refs) {
        if (this._deleting || this._card !== card || !this._isCurrent(token)) return;
        this._removeAlert(card);
        this._deleting = true;
        card.setAttribute('aria-busy', 'true');
        this._setButtons(card, false);
        this._delete(id, token, card, refs).catch(() => {});
    },

    async _delete(id, token, card, refs) {
        let res;
        try {
            res = await ApiClient.delete('/sources/' + encodeURIComponent(id));
        } catch (e) {
            res = { ok: false, error: e && e.message ? String(e.message) : '' };
        }
        if (!this._isCurrent(token) || this._card !== card) return;
        this._deleting = false;
        if (!res || !res.ok) {
            card.removeAttribute('aria-busy');
            this._setButtons(card, true);
            this._showAlert(card, this._errorMessage(res));
            refs.yesBtn.focus();
            return;
        }
        const nameField = card.querySelector('#source-edit-name');
        const name = (nameField && nameField.value.trim()) || this._storedName;
        this._close(id, false);
        this._toast('Removed — ' + name, false);
        try {
            if (typeof Sources !== 'undefined' && typeof Sources.refresh === 'function') {
                await Sources.refresh();
            }
        } catch (e) {
            // The row is gone from the mock's list either way; the focus
            // below still moves to the add form's name field.
        }
        const nameInput = document.getElementById('src-name');
        if (nameInput) nameInput.focus();
    },

    close(id) {
        this._close(id, true);
    },

    _close(id, focusReturn) {
        if (this._currentToken) this._currentToken.closed = true;
        this._currentToken = null;
        if (this._keyHandler) {
            document.removeEventListener('keydown', this._keyHandler);
            this._keyHandler = null;
        }
        if (this._card) this._card.remove();
        this._card = null;
        this._saving = false;
        this._deleting = false;
        this._showAddForm();
        if (focusReturn && id) this._focusRowControl(id);
    },

    _destroyCard() {
        if (this._currentToken) this._currentToken.closed = true;
        this._currentToken = null;
        if (this._keyHandler) {
            document.removeEventListener('keydown', this._keyHandler);
            this._keyHandler = null;
        }
        if (this._card) this._card.remove();
        this._card = null;
        this._saving = false;
        this._deleting = false;
    },

    async _refreshAndFocus(id) {
        try {
            if (typeof Sources !== 'undefined' && typeof Sources.refresh === 'function') {
                await Sources.refresh();
            }
        } catch (e) {
            // Focus still moves to the row's Edit control when it exists.
        }
        this._focusRowControl(id);
    },

    _focusRowControl(id) {
        for (const candidate of document.querySelectorAll('.src-edit-open')) {
            if (candidate.dataset && candidate.dataset.id === id) {
                candidate.focus();
                return;
            }
        }
    },

    _hideAddForm() {
        const form = document.getElementById('source-form');
        if (form) form.hidden = true;
    },

    _showAddForm() {
        const form = document.getElementById('source-form');
        if (form) form.hidden = false;
    },

    _isCurrent(token) {
        return !!token && this._currentToken === token && !token.closed;
    },

    _setButtons(card, enabled) {
        for (const button of card.querySelectorAll('button')) {
            button.disabled = !enabled;
        }
    },

    _showFieldError(field, message) {
        const existing = document.getElementById(field.id + '-error');
        if (existing) existing.remove();
        const line = document.createElement('p');
        line.id = field.id + '-error';
        line.setAttribute('data-testid', field.id + '-error');
        line.className = 'src-edit-field-error';
        line.textContent = message;
        field.insertAdjacentElement('afterend', line);
        field.setAttribute('aria-invalid', 'true');
        if (field.id === 'source-edit-secret') {
            field.setAttribute('aria-describedby', 'source-edit-secret-hint ' + field.id + '-error');
        } else {
            field.setAttribute('aria-describedby', field.id + '-error');
        }
    },

    _clearFieldError(field) {
        if (!field) return;
        const existing = document.getElementById(field.id + '-error');
        if (existing) existing.remove();
        field.removeAttribute('aria-invalid');
        if (field.id === 'source-edit-secret') {
            field.setAttribute('aria-describedby', 'source-edit-secret-hint');
        } else {
            field.removeAttribute('aria-describedby');
        }
    },

    _showAlert(card, message) {
        let alert = card.querySelector('[data-testid="source-edit-alert"]');
        if (!alert) {
            alert = document.createElement('div');
            alert.id = 'source-edit-alert';
            alert.setAttribute('data-testid', 'source-edit-alert');
            alert.setAttribute('role', 'alert');
            alert.className = 'src-edit-alert';
            const heading = card.querySelector('.src-edit-heading');
            if (heading) heading.insertAdjacentElement('afterend', alert);
            else card.insertBefore(alert, card.firstChild);
        }
        alert.textContent = message;
    },

    _removeAlert(card) {
        if (!card) return;
        const alert = card.querySelector('[data-testid="source-edit-alert"]');
        if (alert) alert.remove();
    },

    _errorMessage(res) {
        const err = res && res.error;
        return (typeof err === 'string' && err !== '') ? err : 'The server did not say why.';
    },

    _isWebAddress(endpoint) {
        if (typeof Sources !== 'undefined' && typeof Sources._isWebAddress === 'function') {
            return Sources._isWebAddress(endpoint);
        }
        let url;
        try {
            url = new URL(endpoint);
        } catch (e) {
            return false;
        }
        const scheme = url.protocol.toLowerCase();
        return (scheme === 'http:' || scheme === 'https:') && url.host !== '';
    },

    _isSecretRef(secret) {
        if (typeof Sources !== 'undefined' && typeof Sources._isSecretRef === 'function') {
            return Sources._isSecretRef(secret);
        }
        return /^[A-Z][A-Z0-9_]{2,63}$/.test(secret);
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
    module.exports = { SourceEdit };
}
