/**
 * Suggestion outcomes — the Studio tool that shows what became of the
 * dashboard suggestions the engine made: every suggestion counted by
 * the kind it is — its item type and aggregation, read "Bar chart ·
 * count" — split across made, open, stale, dismissed and accepted, and,
 * of the accepted ones, how many tiles kept the suggestion, changed it
 * or were retitled from it, the kept share as a whole percent.  One row
 * per kind in the answer's order, then a totals row over every kind;
 * the table stands in a card of its own (css/outcomes.css).
 *
 * When it reads: GET /suggestions/outcomes, through the existing
 * ApiClient (never fetch() directly), at init() when the tool's section
 * is shown, and each time the shell shows the section again (the
 * section's `hidden` attribute is watched); it never reads while the
 * section is hidden, and hiding it never cancels a read that is out —
 * if the read is still the newest when it resolves, its answer draws
 * into the hidden region and clears the busy mark.  When reads overlap,
 * only the newest one's answer is drawn: a superseded answer changes
 * nothing — it neither fills the region nor clears the busy mark.
 *
 * While a read is out the region (#outcomes-body) carries
 * aria-busy="true", which the newest answer removes whatever the answer
 * is; with no table on screen the region holds skeleton bars (one
 * aria-hidden .wh-skel-list, no text), and a table already on screen
 * stays until the answer replaces it.
 *
 * The page trusts neither the shape nor the order of the answer.  The
 * counts are an object with a `kinds` list and a `total` object; an
 * entry of the list that is not an object is left out.  A kind's name
 * is its item type and aggregation joined by " · ": the item type
 * reads bar "Bar chart", kpi "KPI", line "Line chart", pie "Pie
 * chart", table "Table", the aggregation reads count "count", sum
 * "sum", avg "average", none "no aggregation", and any other value
 * reads as it is; a missing item type reads "Unspecified", a missing
 * aggregation "unspecified", and a kind with neither reads
 * "Unspecified" alone.  A count is a whole number with thousands
 * separators ("1,200"); anything that is not a number reads "—".  The
 * kept share is kept over accepted as a whole percent ("64%"), "—"
 * with none accepted.  An empty `kinds` list shows the shared empty
 * state with its link to Data sources; a failed read, or an answer that
 * is not the counts, shows the failed read's note — the sentence, the
 * server's message as text when the failed read carries one (an answer
 * that is not the counts shows none), and a Retry that reads again.
 *
 * Security contract: every value the server sends is written with
 * textContent (never innerHTML), so a hostile kind part or message
 * renders as inert text.
 */
const SuggestionOutcomes = {
    _section: null,
    _body: null,
    _observer: null,
    _requestSeq: 0,

    _HEADERS: [
        'Kind',
        'Made',
        'Open',
        'Withdrawn',
        'Dismissed',
        'Accepted',
        'Kept',
        'Changed',
        'Retitled',
        'Kept as suggested',
    ],
    _COUNT_FIELDS: ['made', 'open', 'stale', 'dismissed', 'accepted', 'kept', 'changed', 'retitled'],
    _CHART_LABELS: { bar: 'Bar chart', kpi: 'KPI', line: 'Line chart', pie: 'Pie chart', table: 'Table' },
    _AGGREGATION_LABELS: { count: 'count', sum: 'sum', avg: 'average', none: 'no aggregation' },

    /**
     * Boot the tool: remember the section and its region, read the
     * counts now when the section is shown, and watch the section's
     * `hidden` attribute so each time the shell shows the section
     * again it reads again — never while the section is hidden.
     */
    init() {
        if (this._section) return;
        const section = document.querySelector('section.wh-panel[data-panel="outcomes"]');
        const body = document.getElementById('outcomes-body');
        if (!section || !body) return;
        this._section = section;
        this._body = body;

        let wasShown = !section.hidden;
        if (wasShown) this._load();
        if (typeof MutationObserver === 'undefined') return;
        const self = this;
        this._observer = new MutationObserver(function () {
            const shown = !section.hidden;
            if (shown && !wasShown) self._load();
            wasShown = shown;
        });
        this._observer.observe(section, { attributes: true, attributeFilter: ['hidden'] });
    },

    /**
     * Ask the server for the counts.  While the read is out the region
     * is busy: with no table on screen it holds only the skeleton
     * bars, and with a table on screen it keeps it until the answer.
     * A superseded answer changes nothing; the newest answer, whatever
     * it is, clears the busy mark and draws the table, the shared
     * empty state or the failed read's note.
     */
    async _load() {
        const seq = ++this._requestSeq;
        const body = this._body;
        body.setAttribute('aria-busy', 'true');
        if (!body.querySelector('[data-testid="outcomes-table"]')) {
            body.textContent = '';
            body.appendChild(this._skeleton());
        }

        let res = null;
        try {
            res = await ApiClient.get('/suggestions/outcomes');
        } catch (e) {
            res = null;
        }
        if (seq !== this._requestSeq) return; // a superseded answer changes nothing
        body.removeAttribute('aria-busy');
        this._render(res);
    },

    /**
     * Draw the newest answer: the table (an empty `kinds` list — the
     * shared empty state) when the answer is the counts, the failed
     * read's note otherwise (the server's message only when the read
     * failed and carries one).
     */
    _render(res) {
        const body = this._body;
        body.textContent = '';

        if (res && res.ok && this._isCounts(res.data)) {
            const kinds = res.data.kinds.filter(
                (kind) => kind !== null && typeof kind === 'object' && !Array.isArray(kind)
            );
            if (kinds.length === 0) {
                body.appendChild(this._emptyState());
            } else {
                body.appendChild(this._table(kinds, res.data.total));
            }
            return;
        }

        body.appendChild(this._loadErrorNote(res && res.error, () => this._load()));
    },

    /** The counts: an object with a `kinds` list and a `total` object. */
    _isCounts(data) {
        return (
            data !== null &&
            typeof data === 'object' &&
            !Array.isArray(data) &&
            Array.isArray(data.kinds) &&
            data.total !== null &&
            typeof data.total === 'object' &&
            !Array.isArray(data.total)
        );
    },

    /**
     * A kind's name: its item type and aggregation joined by " · "
     * ("Bar chart · count"), the mapped values read as the design
     * names them, any other value as it is, a missing item type
     * "Unspecified", a missing aggregation "unspecified", and a kind
     * with neither "Unspecified" alone.
     */
    _kindName(kind) {
        const chart = this._partLabel(kind.item_type, this._CHART_LABELS);
        const aggregation = this._partLabel(kind.aggregation, this._AGGREGATION_LABELS);
        if (chart.missing && aggregation.missing) return 'Unspecified';
        return (
            (chart.missing ? 'Unspecified' : chart.label) +
            ' · ' +
            (aggregation.missing ? 'unspecified' : aggregation.label)
        );
    },

    _partLabel(value, labels) {
        const missing = value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
        if (missing) return { missing: true, label: '' };
        const text = String(value);
        return {
            missing: false,
            label: Object.prototype.hasOwnProperty.call(labels, text) ? labels[text] : text,
        };
    },

    /** A count: a whole number with thousands separators, or "—". */
    _figure(value) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return '\u2014';
        return Math.round(value).toLocaleString('en-US');
    },

    /** The kept share: kept over accepted as a whole percent, "—" with none accepted. */
    _keptShare(counts) {
        const kept = counts && counts.kept;
        const accepted = counts && counts.accepted;
        if (
            typeof kept !== 'number' ||
            typeof accepted !== 'number' ||
            !Number.isFinite(kept) ||
            !Number.isFinite(accepted) ||
            accepted <= 0
        ) {
            return '\u2014';
        }
        return Math.round((kept / accepted) * 100) + '%';
    },

    /**
     * The table in its own card (the .outcomes-region): the header row
     * (Kind, then the count headings, the last "Kept as suggested"),
     * one row per kind in the answer's order — the kind's name in a
     * th[scope=row], then its figures, each in a .outcomes-num cell —
     * and the footer row (class outcomes-total) over the answer's
     * `total`.  Every value is set as text.
     */
    _table(kinds, total) {
        const region = document.createElement('div');
        region.className = 'outcomes-region';
        region.setAttribute('data-testid', 'outcomes-region');

        const table = document.createElement('table');
        table.setAttribute('data-testid', 'outcomes-table');

        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        this._HEADERS.forEach((label) => {
            const th = document.createElement('th');
            th.setAttribute('scope', 'col');
            th.textContent = label;
            headRow.appendChild(th);
        });
        thead.appendChild(headRow);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        kinds.forEach((kind) => tbody.appendChild(this._countRow(kind, this._kindName(kind), '')));
        table.appendChild(tbody);

        const tfoot = document.createElement('tfoot');
        tfoot.appendChild(this._countRow(total, 'All suggestions', 'outcomes-total'));
        table.appendChild(tfoot);

        region.appendChild(table);
        return region;
    },

    /** One counts row: the name (a th[scope=row]) and the figures. */
    _countRow(counts, name, rowClass) {
        const row = document.createElement('tr');
        if (rowClass) row.className = rowClass;
        const th = document.createElement('th');
        th.setAttribute('scope', 'row');
        th.textContent = name;
        row.appendChild(th);
        this._COUNT_FIELDS.forEach((field) => {
            const cell = document.createElement('td');
            cell.className = 'outcomes-num';
            cell.textContent = this._figure(counts && counts[field]);
            row.appendChild(cell);
        });
        const share = document.createElement('td');
        share.className = 'outcomes-num';
        share.textContent = this._keptShare(counts);
        row.appendChild(share);
        return row;
    },

    /**
     * The shared empty state: the heading, its one sentence and the
     * link to Data sources.  It stands in place of the table when the
     * answer's `kinds` list is empty.
     */
    _emptyState() {
        const empty = document.createElement('div');
        empty.className = 'wh-empty-state';
        empty.setAttribute('data-testid', 'outcomes-empty');

        const heading = document.createElement('h3');
        heading.className = 'wh-empty-state-title';
        heading.textContent = 'No suggestions yet';
        empty.appendChild(heading);

        const sentence = document.createElement('p');
        sentence.className = 'wh-empty-state-copy';
        sentence.textContent =
            'Suggestions appear once a data source is discovered, and what becomes of each kind is counted here.';
        empty.appendChild(sentence);

        const link = document.createElement('a');
        link.className = 'btn btn-secondary';
        link.setAttribute('data-testid', 'outcomes-open-sources');
        link.href = 'studio.html?panel=sources';
        link.textContent = 'Open Data sources';
        empty.appendChild(link);
        return empty;
    },

    /**
     * The failed read's note: the sentence, the server's message as
     * text when the failed read carries one, and a Retry that reads
     * again.  The message is assigned as text, so a payload of markup
     * renders literally instead of becoming elements.
     */
    _loadErrorNote(message, onRetry) {
        const note = document.createElement('div');
        note.setAttribute('data-testid', 'outcomes-load-error');
        note.setAttribute('role', 'alert');

        const sentence = document.createElement('p');
        sentence.setAttribute('data-testid', 'outcomes-error');
        sentence.textContent = 'Could not load suggestion outcomes.';
        note.appendChild(sentence);

        if (this._text(message) !== '') {
            const messageEl = document.createElement('p');
            messageEl.setAttribute('data-testid', 'outcomes-error-message');
            messageEl.textContent = this._text(message);
            note.appendChild(messageEl);
        }

        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn';
        retry.setAttribute('data-testid', 'outcomes-retry');
        retry.textContent = 'Retry';
        retry.addEventListener('click', () => {
            onRetry();
        });
        note.appendChild(retry);
        return note;
    },

    /** The skeleton bars while a read is out: no text, aria-hidden. */
    _skeleton() {
        const list = document.createElement('div');
        list.className = 'wh-skel-list';
        list.setAttribute('data-testid', 'outcomes-loading');
        list.setAttribute('aria-hidden', 'true');
        ['wh-skel', 'wh-skel wh-skel-short', 'wh-skel wh-skel-wide'].forEach((barClass) => {
            const bar = document.createElement('div');
            bar.className = barClass;
            list.appendChild(bar);
        });
        return list;
    },

    _text(value) {
        if (value === null || value === undefined) return '';
        return String(value).trim();
    },
};

window.SuggestionOutcomes = SuggestionOutcomes;

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { SuggestionOutcomes };
}
