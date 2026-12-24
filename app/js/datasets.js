'use strict';

/**
 * Datasets — Studio panel.
 *
 * Reads GET /datasets/overview when the shell shows the tool, and
 * again each time it shows it; it never reads while the tool is out.
 * The answer is a bare array in server order.  The list shows one
 * button per dataset — name, row count, source and last load — and
 * the detail pane shows the chosen dataset's last load, the pipelines
 * that load it and the tiles that show it; under those pipelines it
 * also shows, when the answer carries `loads_by` and a pipeline
 * loads the dataset, a sentence saying how each load takes its rows.
 * Filtering and searching narrow the cached answer only; they never
 * read again.
 *
 * Every value from the answer is written as text, so a hostile name,
 * tile name or load reason renders literally.  A read that fails, or
 * answers something other than a list, shows the failed read's note
 * and empties the badge, the chip counts and the pane; entries that
 * are not objects are left out.  A read a newer read has overtaken
 * changes nothing.
 */
const Datasets = {
    _started: false,
    _section: null,
    _list: null,
    _detail: null,
    _badge: null,
    _search: null,
    _datasets: [],
    _filter: 'all',
    _query: '',
    _selectedId: null,
    _requestSeq: 0,

    /** null/undefined -> ''; anything else reads as text. Never throws. */
    _text(value) {
        if (value === null || value === undefined) return '';
        try {
            return String(value);
        } catch (_err) {
            return '';
        }
    },

    _esc(value) {
        return typeof HtmlEscape !== 'undefined' && HtmlEscape && typeof HtmlEscape.text === 'function'
            ? HtmlEscape.text(this._text(value))
            : this._text(value)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');
    },

    _stamp(value) {
        if (typeof TimeFormat !== 'undefined' && TimeFormat && typeof TimeFormat.stamp === 'function') {
            return TimeFormat.stamp(value);
        }
        return this._text(value);
    },

    /** A count as a whole number with thousands separators, or "—". */
    _figure(value) {
        const num = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
        if (!Number.isFinite(num)) return '\u2014';
        return Math.round(num).toLocaleString('en-US');
    },

    /** A count with its noun: "1 row", "44,587 rows", or "—". */
    _counted(value, singular, plural) {
        const num = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
        if (!Number.isFinite(num)) return '\u2014';
        const whole = Math.round(num);
        return this._figure(whole) + ' ' + (whole === 1 ? singular : plural);
    },

    /** A field of an overview entry, or undefined when the entry has none. */
    _pick(obj, keys) {
        if (!obj || typeof obj !== 'object') return undefined;
        for (let i = 0; i < keys.length; i++) {
            if (obj[keys[i]] !== undefined) return obj[keys[i]];
        }
        return undefined;
    },

    /** The dataset's source name, or "No source" when it has none. */
    _sourceName(dataset) {
        const raw = this._pick(dataset, ['source_name']);
        if (typeof raw === 'string' && raw.trim() !== '') return raw;
        if (raw !== undefined && raw !== null && this._text(raw).trim() !== '') return this._text(raw);
        return 'No source';
    },

    /** The last load as an object, or null when there is none. */
    _lastLoad(dataset) {
        const load = dataset && typeof dataset === 'object' ? dataset.last_load : null;
        return load !== null && typeof load === 'object' && !Array.isArray(load) ? load : null;
    },

    _isFailed(load) {
        return !!load && this._text(this._pick(load, ['status'])).toLowerCase() === 'failed';
    },

    _isNotLoaded(dataset) {
        return this._lastLoad(dataset) === null;
    },

    /** The last load's one-line text, as the row and the pane read it. */
    _loadText(dataset) {
        const load = this._lastLoad(dataset);
        if (!load) return 'Not loaded yet';
        if (this._isFailed(load)) {
            return 'Last load failed ' + this._stamp(this._pick(load, ['finished_at']));
        }
        let text = 'Loaded ' + this._stamp(this._pick(load, ['finished_at']));
        if (this._pick(load, ['capped']) === true) text += ', more rows to load';
        return text;
    },

    /** The reason a failed load left, or '' when it left none. */
    _loadReason(load) {
        if (!load) return '';
        const reason = this._pick(load, ['error_detail']);
        return typeof reason === 'string' ? reason : (reason === null || reason === undefined ? '' : this._text(reason));
    },

    /** True when a pipeline's switch is explicitly off. */
    _pipelineOff(pipeline) {
        const value = this._pick(pipeline, ['is_enabled']);
        if (value === null || value === undefined) return false;
        if (typeof value === 'boolean') return !value;
        if (typeof value === 'number') return value === 0;
        if (typeof value === 'string') {
            const normalized = value.trim().toLowerCase();
            return normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'disabled' || normalized === 'off';
        }
        return false;
    },

    /** The skeleton Ingestion draws, with the datasets prefix. */
    _skeletonRows(name) {
        if (typeof Ingestion !== 'undefined' && Ingestion && typeof Ingestion._skeletonRows === 'function') {
            return Ingestion._skeletonRows(name);
        }
        return '<div class="wh-skel-list" data-testid="' + name + '-loading" aria-hidden="true">'
            + '<div class="wh-skel"></div>'
            + '<div class="wh-skel wh-skel-short"></div>'
            + '<div class="wh-skel wh-skel-wide"></div>'
            + '</div>';
    },

    /** The empty state's markup Ingestion draws. */
    _emptyState(testid, title, copy) {
        if (typeof Ingestion !== 'undefined' && Ingestion && typeof Ingestion._emptyState === 'function') {
            return Ingestion._emptyState(testid, title, copy);
        }
        return '<div class="wh-empty-state" data-testid="' + this._esc(testid) + '">'
            + '<h3 class="wh-empty-state-title">' + this._esc(title) + '</h3>'
            + '<p class="wh-empty-state-copy">' + this._esc(copy) + '</p>'
            + '</div>';
    },

    _loadErrorNote(name, sentence, message, onRetry) {
        if (typeof Ingestion !== 'undefined' && Ingestion && typeof Ingestion._buildLoadErrorNote === 'function') {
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
     * Boot the tool: wire the chips, the search and the list, draw the
     * detail prompt, then read now when the shell already shows the
     * section, and watch the section's `hidden` attribute so each time
     * the shell shows it again it reads again — never while hidden.
     */
    init() {
        if (this._started) return;
        const section = document.querySelector('section.wh-panel[data-panel="datasets"]');
        const list = document.getElementById('datasets');
        const detail = document.getElementById('dataset-detail');
        if (!section || !list || !detail) return;
        this._started = true;
        this._section = section;
        this._list = list;
        this._detail = detail;
        this._badge = document.getElementById('datasets-count');
        this._search = document.getElementById('datasets-search');

        const filters = section.querySelector('[data-testid="datasets-filters"]');
        if (filters) {
            filters.addEventListener('click', (event) => {
                const chip = event.target && typeof event.target.closest === 'function'
                    ? event.target.closest('button[data-filter]')
                    : null;
                if (!chip) return;
                const filter = chip.getAttribute('data-filter');
                if (!filter || filter === this._filter) return;
                this._filter = filter;
                this._renderList();
            });
        }

        if (this._search) {
            this._search.addEventListener('input', () => {
                this._query = this._search.value;
                this._renderList();
            });
        }

        list.addEventListener('click', (event) => {
            const target = event.target;
            if (!target || typeof target.closest !== 'function') return;
            const showAll = target.closest('[data-testid="datasets-show-all"]');
            if (showAll) {
                this._showAll();
                return;
            }
            const row = target.closest('[data-testid="dataset-row"]');
            if (row) this._select(row.dataset.id);
        });

        this._renderPrompt();

        let wasShown = !section.hidden;
        if (wasShown) this._load();
        if (typeof MutationObserver === 'undefined') return;
        const self = this;
        const observer = new MutationObserver(() => {
            const shown = !section.hidden;
            if (shown && !wasShown) self._load();
            wasShown = shown;
        });
        observer.observe(section, { attributes: true, attributeFilter: ['hidden'] });
    },

    _showAll() {
        this._filter = 'all';
        this._query = '';
        if (this._search) this._search.value = '';
        this._renderList();
        if (this._search) this._search.focus();
    },

    /**
     * Read the overview.  While the read is out the list is busy and
     * rows already on screen stay; with no rows on screen it holds
     * the skeleton.  A superseded answer changes nothing; the newest
     * answer, whatever it is, clears the busy mark.
     */
    async _load() {
        const seq = ++this._requestSeq;
        const list = this._list;
        if (!list) return;
        list.setAttribute('aria-busy', 'true');
        if (!list.querySelector('[data-testid="dataset-row"]')) {
            list.innerHTML = this._skeletonRows('datasets');
        }
        let res = null;
        try {
            res = await ApiClient.get('/datasets/overview');
        } catch (_err) {
            res = null;
        }
        if (seq !== this._requestSeq) return;
        list.removeAttribute('aria-busy');
        if (!res || !res.ok || !Array.isArray(res.data)) {
            this._renderError(res && !res.ok ? res.error : '');
            return;
        }
        this._datasets = res.data.filter((entry) =>
            entry !== null && typeof entry === 'object' && !Array.isArray(entry)
            && entry.id !== null && entry.id !== undefined && this._text(entry.id) !== '');
        this._renderList();
        if (this._selectedId !== null && this._selectedId !== undefined) {
            const chosen = this._findDataset(this._selectedId);
            if (chosen) {
                this._renderDetail(chosen);
            } else {
                this._selectedId = null;
                this._renderPrompt();
            }
        } else {
            this._renderPrompt();
        }
    },

    /** The failed read: the note in the list, badge, chip counts and pane emptied. */
    _renderError(message) {
        this._datasets = [];
        if (this._badge) this._badge.textContent = '';
        for (const key of ['all', 'failed', 'not-loaded']) {
            const countEl = document.getElementById('datasets-' + key + '-count');
            if (countEl) countEl.textContent = '';
        }
        this._list.replaceChildren(
            this._loadErrorNote('datasets', 'Could not load the datasets.', message, () => { this._load(); })
        );
        if (this._detail) this._detail.innerHTML = '';
    },

    _findDataset(id) {
        const wanted = this._text(id);
        for (let i = 0; i < this._datasets.length; i++) {
            if (this._text(this._datasets[i].id) === wanted) return this._datasets[i];
        }
        return null;
    },

    _searchWords() {
        return this._text(this._query).toLowerCase().split(/\s+/).filter(Boolean);
    },

    /** Every typed word appears in the name or in the source's name. */
    _matchesSearch(dataset, words) {
        if (!words.length) return true;
        const rawSource = this._pick(dataset, ['source_name']);
        const sourceName = typeof rawSource === 'string' ? rawSource : '';
        const haystack = (this._text(dataset.name) + ' ' + sourceName).toLowerCase();
        return words.every((word) => haystack.includes(word));
    },

    _passesFilter(dataset) {
        if (this._filter === 'failed') return this._isFailed(this._lastLoad(dataset));
        if (this._filter === 'not-loaded') return this._isNotLoaded(dataset);
        return true;
    },

    /** Draw the list from the cached answer: badge, chip counts, rows. */
    _renderList() {
        const list = this._list;
        if (!list) return;
        const all = Array.isArray(this._datasets) ? this._datasets : [];
        const words = this._searchWords();
        const visible = all.filter((dataset) => this._matchesSearch(dataset, words) && this._passesFilter(dataset));

        if (this._badge) {
            this._badge.textContent = visible.length < all.length
                ? visible.length + ' of ' + all.length
                : String(all.length);
        }
        const counts = {
            all: all.length,
            failed: all.filter((d) => this._isFailed(this._lastLoad(d))).length,
            'not-loaded': all.filter((d) => this._isNotLoaded(d)).length,
        };
        for (const key of ['all', 'failed', 'not-loaded']) {
            const countEl = document.getElementById('datasets-' + key + '-count');
            if (countEl) countEl.textContent = String(counts[key]);
            const chip = document.querySelector('[data-testid="datasets-' + key + '"]');
            if (chip) chip.setAttribute('aria-pressed', String(chip.getAttribute('data-filter') === this._filter));
        }

        if (all.length === 0) {
            list.innerHTML = this._emptyState(
                'datasets-empty',
                'No datasets yet',
                'Datasets appear here once a data source has been discovered.'
            );
            const emptyEl = list.querySelector('[data-testid="datasets-empty"]');
            if (emptyEl) {
                const link = document.createElement('a');
                link.className = 'btn btn-secondary';
                link.setAttribute('data-testid', 'datasets-open-sources');
                link.setAttribute('href', 'studio.html?panel=sources');
                link.textContent = 'Open Data sources';
                emptyEl.appendChild(link);
            }
            return;
        }

        if (visible.length === 0) {
            list.innerHTML = '';
            const noneFit = document.createElement('div');
            noneFit.className = 'datasets-none-fit';
            noneFit.setAttribute('data-testid', 'datasets-none-fit');
            const line = document.createElement('p');
            line.textContent = 'No dataset fits';
            noneFit.appendChild(line);
            const showAll = document.createElement('button');
            showAll.type = 'button';
            showAll.className = 'btn btn-secondary';
            showAll.setAttribute('data-testid', 'datasets-show-all');
            showAll.textContent = 'Show all datasets';
            noneFit.appendChild(showAll);
            list.appendChild(noneFit);
            return;
        }

        list.innerHTML = '';
        const ul = document.createElement('ul');
        ul.className = 'datasets-rows';
        for (let i = 0; i < visible.length; i++) {
            ul.appendChild(this._rowElement(visible[i]));
        }
        list.appendChild(ul);
    },

    _rowElement(dataset) {
        const li = document.createElement('li');
        li.className = 'datasets-row-item';
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'dataset-row';
        row.setAttribute('data-testid', 'dataset-row');
        row.dataset.id = this._text(dataset.id);
        if (this._selectedId !== null && this._selectedId !== undefined
            && this._text(dataset.id) === this._text(this._selectedId)) {
            row.setAttribute('aria-current', 'true');
        }
        const name = document.createElement('span');
        name.setAttribute('data-testid', 'dataset-row-name');
        name.className = 'dataset-row-name';
        name.textContent = this._text(dataset.name);
        row.appendChild(name);
        const rows = document.createElement('span');
        rows.setAttribute('data-testid', 'dataset-row-rows');
        rows.className = 'dataset-row-rows';
        rows.textContent = this._counted(this._pick(dataset, ['rows']), 'row', 'rows');
        row.appendChild(rows);
        const source = document.createElement('span');
        source.setAttribute('data-testid', 'dataset-row-source');
        source.className = 'dataset-row-source';
        source.textContent = this._sourceName(dataset);
        row.appendChild(source);
        const load = document.createElement('span');
        load.setAttribute('data-testid', 'dataset-row-load');
        load.className = 'dataset-row-load' + (this._isFailed(this._lastLoad(dataset)) ? ' is-failed' : '');
        load.textContent = this._loadText(dataset);
        row.appendChild(load);
        li.appendChild(row);
        return li;
    },

    /** Mark the row and fill the pane for the dataset with this id. */
    _select(id) {
        if (id === null || id === undefined) return;
        this._selectedId = this._text(id);
        if (this._list) {
            const rows = this._list.querySelectorAll('[data-testid="dataset-row"]');
            for (let i = 0; i < rows.length; i++) {
                if (rows[i].dataset.id === this._selectedId) {
                    rows[i].setAttribute('aria-current', 'true');
                } else {
                    rows[i].removeAttribute('aria-current');
                }
            }
        }
        const dataset = this._findDataset(this._selectedId);
        if (dataset) this._renderDetail(dataset);
    },

    _renderPrompt() {
        const detail = this._detail;
        if (!detail) return;
        detail.innerHTML = '';
        const prompt = document.createElement('p');
        prompt.className = 'datasets-prompt';
        prompt.setAttribute('data-testid', 'dataset-prompt');
        prompt.textContent = 'Select a dataset to see its last load, what loads it and what shows it.';
        detail.appendChild(prompt);
    },

    _renderDetail(dataset) {
        const detail = this._detail;
        if (!detail) return;
        detail.innerHTML = '';

        const name = document.createElement('h3');
        name.className = 'dataset-name';
        name.setAttribute('data-testid', 'dataset-name');
        name.textContent = this._text(dataset.name);
        detail.appendChild(name);

        const holds = document.createElement('p');
        holds.className = 'dataset-holds';
        holds.setAttribute('data-testid', 'dataset-holds');
        holds.textContent = this._sourceName(dataset) + ' \u00b7 '
            + this._counted(this._pick(dataset, ['fields']), 'field', 'fields') + ' \u00b7 '
            + this._counted(this._pick(dataset, ['rows']), 'row', 'rows');
        detail.appendChild(holds);

        const load = this._lastLoad(dataset);
        const loadEl = document.createElement('p');
        loadEl.className = 'dataset-load' + (this._isFailed(load) ? ' is-failed' : '');
        loadEl.setAttribute('data-testid', 'dataset-load');
        loadEl.textContent = this._loadText(dataset);
        detail.appendChild(loadEl);

        if (this._isFailed(load)) {
            const reason = this._loadReason(load);
            if (reason !== '') {
                const reasonEl = document.createElement('p');
                reasonEl.className = 'dataset-reason';
                reasonEl.setAttribute('data-testid', 'dataset-reason');
                reasonEl.textContent = reason;
                detail.appendChild(reasonEl);
            }
        }

        const groups = document.createElement('div');
        groups.className = 'datasets-detail-groups';
        groups.appendChild(this._pipelinesGroup(dataset));
        groups.appendChild(this._tilesGroup(dataset));
        detail.appendChild(groups);

        const link = document.createElement('a');
        link.className = 'btn btn-secondary';
        link.setAttribute('data-testid', 'dataset-open-ingestion');
        link.setAttribute('href', 'studio.html?panel=ingestion');
        link.textContent = 'Open Ingestion';
        detail.appendChild(link);
    },

    _groupHeading(text) {
        const heading = document.createElement('h4');
        heading.textContent = text;
        return heading;
    },

    _pipelinesGroup(dataset) {
        const group = document.createElement('section');
        group.className = 'dataset-group';
        group.appendChild(this._groupHeading('Loaded by'));
        const raw = this._pick(dataset, ['pipelines']);
        const pipelines = Array.isArray(raw)
            ? raw.filter((p) => p !== null && typeof p === 'object' && !Array.isArray(p))
            : [];
        if (!pipelines.length) {
            const none = document.createElement('p');
            none.textContent = 'No pipeline loads it.';
            group.appendChild(none);
            return group;
        }
        const ul = document.createElement('ul');
        ul.className = 'dataset-pipelines';
        ul.setAttribute('data-testid', 'dataset-pipelines');
        for (let i = 0; i < pipelines.length; i++) {
            const li = document.createElement('li');
            const nameSpan = document.createElement('span');
            nameSpan.textContent = this._text(pipelines[i].name);
            li.appendChild(nameSpan);
            if (this._pipelineOff(pipelines[i])) {
                const off = document.createElement('span');
                off.className = 'dataset-pipeline-off';
                off.textContent = ' switched off';
                li.appendChild(off);
            }
            ul.appendChild(li);
        }
        group.appendChild(ul);
        const sentence = this._loadsBySentence(dataset);
        if (sentence !== null) {
            const sentenceEl = document.createElement('p');
            sentenceEl.className = 'dataset-loads-by';
            sentenceEl.setAttribute('data-testid', 'dataset-loads-by');
            sentenceEl.textContent = sentence;
            group.appendChild(sentenceEl);
        }
        return group;
    },

    /** The sentence under the pipeline list for `loads_by`, or null. */
    _loadsBySentence(dataset) {
        if (!dataset || typeof dataset !== 'object') return null;
        const loadsBy = this._pick(dataset, ['loads_by']);
        if (loadsBy === null) {
            return 'Each load reads the whole dataset: its source names no date it last changed a row on.';
        }
        if (!loadsBy || typeof loadsBy !== 'object' || Array.isArray(loadsBy)) return null;
        const name = this._pick(loadsBy, ['name']);
        if (typeof name !== 'string' || name.trim() === '') return null;
        if (loadsBy.change_date === true) {
            return 'Each load reads the rows changed since the load before, by ' + name + '.';
        }
        return 'Each load goes by ' + name
            + ', which is not the date its source last changed a row on: a change to an older row may not arrive.';
    },

    _tilesGroup(dataset) {
        const group = document.createElement('section');
        group.className = 'dataset-group';
        group.appendChild(this._groupHeading('Shown on'));
        const raw = this._pick(dataset, ['tiles']);
        const tiles = Array.isArray(raw)
            ? raw.filter((t) => t !== null && typeof t === 'object' && !Array.isArray(t)
                && t.id !== null && t.id !== undefined && this._text(t.id) !== '')
            : [];
        if (!tiles.length) {
            const none = document.createElement('p');
            none.textContent = 'No tile shows it.';
            group.appendChild(none);
            return group;
        }
        const ul = document.createElement('ul');
        ul.className = 'dataset-tiles';
        ul.setAttribute('data-testid', 'dataset-tiles');
        for (let i = 0; i < tiles.length; i++) {
            const li = document.createElement('li');
            const link = document.createElement('a');
            link.setAttribute('href', 'index.html?item=' + encodeURIComponent(this._text(tiles[i].id)));
            link.textContent = this._text(tiles[i].name);
            li.appendChild(link);
            const rawDashboard = this._pick(tiles[i], ['dashboard_name']);
            let dashboard = '';
            if (typeof rawDashboard === 'string' && rawDashboard.trim() !== '') {
                dashboard = rawDashboard;
            } else if (rawDashboard !== null && rawDashboard !== undefined && this._text(rawDashboard).trim() !== '') {
                dashboard = this._text(rawDashboard);
            }
            const where = document.createElement('span');
            where.textContent = ' \u00b7 ' + (dashboard !== '' ? dashboard : 'on no dashboard');
            li.appendChild(where);
            ul.appendChild(li);
        }
        group.appendChild(ul);
        return group;
    },
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { Datasets };
}
if (typeof window !== 'undefined') {
    window.Datasets = Datasets;
}
