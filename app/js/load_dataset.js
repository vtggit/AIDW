/**
 * LoadDataset — the "Load a dataset" form for the Ingestion tool.
 *
 * Mounted into the tool's head for admins only, after auth has
 * resolved.  Opening the form reads the datasets, pipelines and
 * sources, offers the datasets no pipeline loads yet grouped by
 * source, and creates a pipeline for the chosen dataset and name.
 * The new pipeline's id goes to the callback the mount was given.
 */
'use strict';

const LoadDataset = {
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

    /** null/undefined -> '' so missing fields render empty instead of throwing. */
    _text(value) {
        if (value === null || value === undefined) return '';
        return String(value);
    },

    /** The loading skeleton for the open card, from the ingestion
     *  panel's own helper when it is on the page. */
    _skeletonHTML() {
        if (typeof Ingestion !== 'undefined' && typeof Ingestion._skeletonRows === 'function') {
            return Ingestion._skeletonRows('ingestion-load');
        }
        return '<div class="wh-skel-list" data-testid="ingestion-load-loading" aria-hidden="true">'
            + '<div class="wh-skel"></div>'
            + '<div class="wh-skel wh-skel-short"></div>'
            + '<div class="wh-skel wh-skel-wide"></div>'
            + '</div>';
    },

    /** The failed-read note for the open card, from the ingestion
     *  panel's own helper when it is on the page. */
    _buildLoadErrorNote(name, sentence, message, onRetry) {
        if (typeof Ingestion !== 'undefined' && typeof Ingestion._buildLoadErrorNote === 'function') {
            return Ingestion._buildLoadErrorNote(name, sentence, message, onRetry);
        }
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
        retry.addEventListener('click', () => { onRetry(); });
        note.appendChild(retry);
        return note;
    },

    /**
     * Add the "Load a dataset" button to the section's head for an
     * admin, and wire the card it opens.  Adds nothing for anyone
     * else.  `onCreated(id)` receives the new pipeline's id.
     */
    async mount(section, onCreated) {
        if (!section) return;
        try {
            if (typeof Warehouse !== 'undefined' && typeof Warehouse._ensureAuth === 'function') {
                await Warehouse._ensureAuth();
            } else if (typeof Auth !== 'undefined' && typeof Auth.init === 'function') {
                await Auth.init();
            }
        } catch (e) {
            // Auth did not resolve: the guarded role check below
            // fails closed and adds nothing.
        }
        if (!this._isAdmin()) return;
        const head = section.querySelector('.wh-panel-head');
        const split = section.querySelector('.ingestion-split');
        if (!head || !split) return;
        if (head.querySelector('[data-testid="ingestion-load-open"]')) return;

        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-primary';
        button.dataset.testid = 'ingestion-load-open';
        button.setAttribute('data-requires-role', 'admin');
        button.textContent = 'Load a dataset';
        head.appendChild(button);

        let card = null;
        let body = null;
        let loadSeq = 0;

        const closeCard = (focusButton = true) => {
            loadSeq += 1;
            const wasOpen = !!(card && card.isConnected);
            if (card) card.remove();
            card = null;
            body = null;
            button.hidden = false;
            if (focusButton && wasOpen) button.focus();
        };

        const makeCancel = () => {
            const cancel = document.createElement('button');
            cancel.type = 'button';
            cancel.className = 'btn btn-secondary';
            cancel.dataset.testid = 'ingestion-load-cancel';
            cancel.textContent = 'Cancel';
            cancel.addEventListener('click', () => { closeCard(); });
            return cancel;
        };

        const renderNothing = (hasDatasets) => {
            body.replaceChildren();
            const line = document.createElement('p');
            line.dataset.testid = 'ingestion-load-nothing';
            line.textContent = hasDatasets
                ? 'Every dataset has a pipeline already. Run now in its row loads it again.'
                : 'There are no datasets yet. Add a source on Data sources; its datasets can be loaded here.';
            const close = document.createElement('button');
            close.type = 'button';
            close.className = 'btn btn-secondary';
            close.dataset.testid = 'ingestion-load-close';
            close.textContent = 'Close';
            close.addEventListener('click', () => { closeCard(); });
            body.appendChild(line);
            body.appendChild(close);
        };

        const renderForm = (datasets, pipelines, sources) => {
            const isEntry = (entry) =>
                entry !== null && typeof entry === 'object' && !Array.isArray(entry);
            const hasId = (entry) =>
                isEntry(entry) && entry.id !== null && entry.id !== undefined;
            const compareText = (a, b) => {
                const x = this._text(a);
                const y = this._text(b);
                return x < y ? -1 : x > y ? 1 : 0;
            };

            const validDatasets = datasets.filter(hasId);
            const usedIds = new Set();
            for (let i = 0; i < pipelines.length; i++) {
                const pipeline = pipelines[i];
                if (isEntry(pipeline) && pipeline.dataset_id !== null && pipeline.dataset_id !== undefined) {
                    usedIds.add(String(pipeline.dataset_id));
                }
            }
            const available = validDatasets.filter((dataset) => !usedIds.has(String(dataset.id)));
            if (available.length === 0) {
                renderNothing(validDatasets.length > 0);
                return;
            }

            const sourceById = new Map();
            for (let i = 0; i < sources.length; i++) {
                const source = sources[i];
                if (!hasId(source)) continue;
                const key = String(source.id);
                if (!sourceById.has(key)) sourceById.set(key, source);
            }
            const sortedSources = Array.from(sourceById.values()).sort((a, b) => compareText(a.name, b.name));

            const groups = [];
            const groupBySourceId = new Map();
            for (let i = 0; i < sortedSources.length; i++) {
                const group = { source: sortedSources[i], datasets: [] };
                groups.push(group);
                groupBySourceId.set(String(sortedSources[i].id), group);
            }
            const other = [];
            for (let i = 0; i < available.length; i++) {
                const dataset = available[i];
                const group = dataset.source_id !== null && dataset.source_id !== undefined
                    ? groupBySourceId.get(String(dataset.source_id))
                    : undefined;
                if (group) group.datasets.push(dataset);
                else other.push(dataset);
            }
            const datasetByKey = new Map();
            for (let i = 0; i < available.length; i++) {
                datasetByKey.set(String(available[i].id), available[i]);
            }

            const form = document.createElement('form');
            form.className = 'ingestion-load-form';
            form.dataset.testid = 'ingestion-load-form';
            form.setAttribute('novalidate', '');

            const makeField = (labelText, control, errorTestid) => {
                const field = document.createElement('div');
                field.className = 'ingestion-load-field';
                const label = document.createElement('label');
                label.setAttribute('for', control.id);
                label.textContent = labelText;
                const line = document.createElement('p');
                line.className = 'ingestion-load-error-line';
                line.id = errorTestid;
                line.dataset.testid = errorTestid;
                line.hidden = true;
                field.appendChild(label);
                field.appendChild(control);
                field.appendChild(line);
                return { field, line };
            };

            const select = document.createElement('select');
            select.id = 'ingestion-load-dataset';
            select.dataset.testid = 'ingestion-load-dataset';
            const placeholder = document.createElement('option');
            placeholder.value = '';
            placeholder.textContent = 'Choose a dataset';
            select.appendChild(placeholder);
            const addOptions = (parent, list) => {
                const sorted = list.slice().sort((a, b) => compareText(a.name, b.name));
                for (let i = 0; i < sorted.length; i++) {
                    const option = document.createElement('option');
                    option.value = String(sorted[i].id);
                    option.textContent = this._text(sorted[i].name);
                    parent.appendChild(option);
                }
            };
            for (let i = 0; i < groups.length; i++) {
                if (groups[i].datasets.length === 0) continue;
                const optgroup = document.createElement('optgroup');
                optgroup.label = this._text(groups[i].source.name);
                addOptions(optgroup, groups[i].datasets);
                select.appendChild(optgroup);
            }
            if (other.length > 0) {
                const optgroup = document.createElement('optgroup');
                optgroup.label = 'Other';
                addOptions(optgroup, other);
                select.appendChild(optgroup);
            }
            const datasetField = makeField('Dataset', select, 'ingestion-load-dataset-error');

            const nameInput = document.createElement('input');
            nameInput.id = 'ingestion-load-name';
            nameInput.dataset.testid = 'ingestion-load-name';
            nameInput.type = 'text';
            nameInput.setAttribute('maxlength', '255');
            const nameField = makeField('Name', nameInput, 'ingestion-load-name-error');

            const saveButton = document.createElement('button');
            saveButton.type = 'submit';
            saveButton.className = 'btn btn-primary';
            saveButton.dataset.testid = 'ingestion-load-save';
            saveButton.textContent = 'Load';
            const cancelButton = document.createElement('button');
            cancelButton.type = 'button';
            cancelButton.className = 'btn btn-secondary';
            cancelButton.dataset.testid = 'ingestion-load-cancel';
            cancelButton.textContent = 'Cancel';
            cancelButton.addEventListener('click', () => { closeCard(); });
            const actions = document.createElement('div');
            actions.className = 'ingestion-load-actions';
            actions.appendChild(saveButton);
            actions.appendChild(cancelButton);

            const serverError = document.createElement('p');
            serverError.className = 'ingestion-load-server-error';
            serverError.id = 'ingestion-load-error';
            serverError.dataset.testid = 'ingestion-load-error';
            serverError.setAttribute('role', 'alert');
            serverError.hidden = true;

            const showFieldError = (control, line, message) => {
                line.textContent = message;
                line.hidden = false;
                control.setAttribute('aria-invalid', 'true');
                control.setAttribute('aria-describedby', line.id);
            };
            const clearFieldError = (control, line) => {
                line.textContent = '';
                line.hidden = true;
                control.removeAttribute('aria-invalid');
                control.removeAttribute('aria-describedby');
            };

            let nameTyped = false;
            nameInput.addEventListener('input', () => {
                nameTyped = nameInput.value !== '';
                if (nameInput.value.trim() !== '') clearFieldError(nameInput, nameField.line);
            });
            select.addEventListener('change', () => {
                if (select.value !== '') clearFieldError(select, datasetField.line);
                if (!nameTyped) {
                    const dataset = datasetByKey.get(select.value);
                    nameInput.value = dataset ? this._text(dataset.name) : '';
                    if (nameInput.value.trim() !== '') clearFieldError(nameInput, nameField.line);
                }
            });

            let submitting = false;
            form.addEventListener('submit', async (event) => {
                event.preventDefault();
                if (submitting) return;
                serverError.hidden = true;
                serverError.textContent = '';
                let firstInvalid = null;
                if (select.value === '') {
                    showFieldError(select, datasetField.line, 'Choose a dataset.');
                    firstInvalid = select;
                } else {
                    clearFieldError(select, datasetField.line);
                }
                if (nameInput.value.trim() === '') {
                    showFieldError(nameInput, nameField.line, 'Name is required.');
                    if (!firstInvalid) firstInvalid = nameInput;
                } else {
                    clearFieldError(nameInput, nameField.line);
                }
                if (firstInvalid) {
                    firstInvalid.focus();
                    return;
                }
                submitting = true;
                saveButton.disabled = true;
                cancelButton.disabled = true;
                const dataset = datasetByKey.get(select.value);
                const payload = {
                    name: nameInput.value.trim(),
                    dataset_id: dataset ? dataset.id : select.value,
                    is_enabled: true,
                };
                let result;
                try {
                    result = await ApiClient.post('/pipelines', payload);
                } catch (e) {
                    result = { ok: false, error: '' };
                }
                submitting = false;
                if (!card || !card.isConnected) return;
                const created = result && result.ok && result.data
                    && typeof result.data === 'object' && !Array.isArray(result.data)
                    && result.data.id !== null && result.data.id !== undefined
                    ? result.data
                    : null;
                if (created) {
                    const newId = created.id;
                    closeCard(false);
                    if (typeof onCreated === 'function') {
                        try {
                            await onCreated(newId);
                        } catch (e) {
                            // A failed follow-up leaves the new
                            // pipeline created; the card is gone.
                        }
                    }
                    return;
                }
                saveButton.disabled = false;
                cancelButton.disabled = false;
                serverError.textContent = result && typeof result.error === 'string' && result.error !== ''
                    ? result.error
                    : 'Could not create the pipeline.';
                serverError.hidden = false;
                saveButton.focus();
            });

            form.appendChild(datasetField.field);
            form.appendChild(nameField.field);
            form.appendChild(actions);
            body.replaceChildren();
            body.appendChild(form);
            body.appendChild(serverError);
            select.focus();
        };

        const loadLists = async () => {
            if (!card || !card.isConnected || !body) return;
            const seq = ++loadSeq;
            card.setAttribute('aria-busy', 'true');
            body.replaceChildren();
            body.innerHTML = this._skeletonHTML();
            body.appendChild(makeCancel());
            let results;
            try {
                results = await Promise.all([
                    ApiClient.get('/datasets'),
                    ApiClient.get('/pipelines'),
                    ApiClient.get('/sources'),
                ]);
            } catch (e) {
                results = [{ ok: false, error: '' }, { ok: false, error: '' }, { ok: false, error: '' }];
            }
            if (seq !== loadSeq || !card || !card.isConnected || !body) return;
            card.removeAttribute('aria-busy');
            let failed = null;
            for (let i = 0; i < results.length; i++) {
                const res = results[i];
                if (!res || !res.ok || !Array.isArray(res.data)) {
                    failed = res || { ok: false, error: '' };
                    break;
                }
            }
            if (failed) {
                body.replaceChildren();
                body.appendChild(this._buildLoadErrorNote(
                    'ingestion-load-lists',
                    'Could not load the datasets.',
                    failed.error,
                    () => { loadLists(); }
                ));
                body.appendChild(makeCancel());
                return;
            }
            renderForm(results[0].data, results[1].data, results[2].data);
        };

        const openCard = () => {
            if (card && card.isConnected) return;
            loadSeq += 1;
            card = document.createElement('div');
            card.className = 'ingestion-load';
            card.dataset.testid = 'ingestion-load';
            card.setAttribute('role', 'group');
            card.tabIndex = -1;
            const heading = document.createElement('h3');
            heading.id = 'ingestion-load-title';
            heading.textContent = 'Load a dataset';
            card.setAttribute('aria-labelledby', heading.id);
            card.appendChild(heading);
            body = document.createElement('div');
            body.className = 'ingestion-load-body';
            card.appendChild(body);
            split.insertBefore(card, split.firstChild);
            button.hidden = true;
            card.focus();
            loadLists();
        };

        button.addEventListener('click', () => { openCard(); });
    },
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { LoadDataset };
}
if (typeof window !== 'undefined') {
    window.LoadDataset = LoadDataset;
}
