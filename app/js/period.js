/**
 * Dashboard period picker — the window of time every dashboard read
 * stands on, chosen from the page header's bar (js/shell.js'
 * .aidw-main-header, where the bar stands beside the page title; on a
 * page without that header the bar stays in its markup position, in the
 * dashboards section above the grid).
 *
 * The presets are inclusive windows ending on today in the browser's
 * own time zone — 30d: 29 calendar days before it through it, 90d: 89,
 * 12m: 364 — counted on the calendar, so a change of clocks inside a
 * window moves neither end — and "All time" is the empty window.
 * Custom is a pair of
 * date fields committed by Apply; a window the fields cannot stand on
 * (start after end) stops at the alert and sends no read.  The compare
 * checkbox stands on both window ends: it is enabled only while both
 * are set, and a change of either — a preset, an applied custom range,
 * the checkbox itself — re-reads every tile (Warehouse.reloadCharts)
 * and the open drill-down item, so the tiles and the pane stand on the
 * same window the bar shows.
 *
 * queryString() is the window's query form for the /data reads: '' for
 * the empty window, ?from=...&to=... omitting any end that is empty,
 * plus compare=previous only while both ends are set and the checkbox
 * is checked — the parameter never rides a half-bounded window.
 */
const Period = {
    _active: 'all',
    _from: '',
    _to: '',
    _bar: null,
    _buttons: [],
    _compare: null,
    _customRow: null,
    _fromInput: null,
    _toInput: null,
    _error: null,
    _subscribers: [],

    /**
     * Wire the bar's controls from their markup and stand the bar in the
     * shell header: the header is built by js/shell.js in its own
     * DOMContentLoaded listener, which registers after this one, so the
     * move waits one frame — by then the header exists when the shell is
     * on the page, and without it the bar keeps its markup position.
     */
    init() {
        const bar = document.querySelector('[data-testid="period-bar"]');
        if (!bar || this._bar) return;
        this._bar = bar;
        this._buttons = Array.from(bar.querySelectorAll('button[data-period]'));
        this._compare = bar.querySelector('[data-testid="period-compare"]');
        this._customRow = bar.querySelector('[data-testid="period-custom"]');
        this._fromInput = bar.querySelector('#period-from');
        this._toInput = bar.querySelector('#period-to');
        const apply = bar.querySelector('[data-testid="period-apply"]');
        this._error = bar.querySelector('[data-testid="period-error"]');

        this._buttons.forEach((btn) => {
            btn.addEventListener('click', () => this._selectPreset(btn.getAttribute('data-period')));
        });
        if (apply) apply.addEventListener('click', () => this._applyCustom());
        if (this._compare) this._compare.addEventListener('change', () => this._emit());

        requestAnimationFrame(() => {
            const header = document.querySelector('.aidw-main-header');
            if (header && this._bar && this._bar.isConnected) {
                header.appendChild(this._bar);
            }
        });
    },

    /**
     * The YYYY-MM-DD of the day `days` calendar days before today, in
     * the browser's own time zone: the days are counted on the
     * calendar, so a change of clocks inside the span moves neither
     * end.
     */
    _daysAgo(days) {
        const now = new Date();
        const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
        return day.getFullYear() + '-'
            + String(day.getMonth() + 1).padStart(2, '0') + '-'
            + String(day.getDate()).padStart(2, '0');
    },

    /** The preset's window: today-anchored for the ranges, empty for all. */
    _presetRange(id) {
        switch (id) {
            case '30d': return { from: this._daysAgo(29), to: this._daysAgo(0) };
            case '90d': return { from: this._daysAgo(89), to: this._daysAgo(0) };
            case '12m': return { from: this._daysAgo(364), to: this._daysAgo(0) };
            case 'all':
            default: return { from: '', to: '' };
        }
    },

    _selectPreset(id) {
        if (!this._bar) return;
        // Custom is the fields' own stage: it opens the row, prefilled
        // with the window that stands, and commits nothing — Apply does.
        if (id === 'custom') {
            this._active = 'custom';
            this._setError('');
            if (this._customRow) this._customRow.hidden = false;
            if (this._fromInput) this._fromInput.value = this._from;
            if (this._toInput) this._toInput.value = this._to;
            this._syncButtons();
            return;
        }
        const range = this._presetRange(id);
        this._active = id;
        this._from = range.from;
        this._to = range.to;
        this._setError('');
        if (this._customRow) this._customRow.hidden = true;
        this._syncButtons();
        this._syncCompare();
        this._emit();
    },

    /**
     * Commit the custom row's fields: start after end stops at the
     * alert and sends no read; anything the fields stand on becomes the
     * window, clears the alert, and re-reads.
     */
    _applyCustom() {
        if (!this._bar) return;
        const from = this._fromInput ? this._fromInput.value : '';
        const to = this._toInput ? this._toInput.value : '';
        if (from && to && from > to) {
            this._setError('Start date must not be after end date.');
            return;
        }
        this._active = 'custom';
        this._from = from;
        this._to = to;
        this._setError('');
        this._syncButtons();
        this._syncCompare();
        this._emit();
    },

    /** The checkbox stands on both window ends; a half-bounded window
     *  disables it and unchecks it, so compare rides no half window. */
    _syncCompare() {
        if (!this._compare) return;
        const both = this._from !== '' && this._to !== '';
        this._compare.disabled = !both;
        if (!both) this._compare.checked = false;
    },

    _syncButtons() {
        this._buttons.forEach((btn) => {
            btn.setAttribute('aria-pressed',
                btn.getAttribute('data-period') === this._active ? 'true' : 'false');
        });
    },

    _setError(message) {
        if (!this._error) return;
        if (message) {
            this._error.textContent = message;
            this._error.hidden = false;
        } else {
            this._error.textContent = '';
            this._error.hidden = true;
        }
    },

    /**
     * The window's query form for the /data reads: '' for the empty
     * window, ?from=...&to=... omitting any end that is empty, plus
     * compare=previous only while both ends are set and the checkbox is
     * checked.
     */
    queryString() {
        const parts = [];
        if (this._from) parts.push('from=' + encodeURIComponent(this._from));
        if (this._to) parts.push('to=' + encodeURIComponent(this._to));
        let qs = parts.length ? '?' + parts.join('&') : '';
        if (this._from && this._to && this._compare && this._compare.checked) {
            qs += (qs ? '&' : '?') + 'compare=previous';
        }
        return qs;
    },

    /**
     * The answer's comparison as the badge's text and direction, or
     * null where there is nothing to show: null and non-objects are no
     * comparison at all, and a null previous_value is the prior
     * period's absence — "No prior period data", standing flat.
     * Otherwise the signed delta, the signed percentage while the
     * answer carries one, and the prior window's dates from the
     * answer's previous_period — as the server sends them — while the
     * caller asks for them; a missing or malformed previous_period
     * shows no dates, and each part is formatted from numbers alone
     * so a hostile value formats as its number, never as markup.
     */
    formatComparison(comparison, includeDates = false) {
        if (comparison === null || comparison === undefined
            || typeof comparison !== 'object') {
            return null;
        }
        if (comparison.previous_value === null || comparison.previous_value === undefined) {
            return { text: 'No prior period data', direction: 'flat' };
        }
        const delta = Number(comparison.delta);
        const d = Number.isFinite(delta) ? delta : 0;
        let text = this._signed(d) + ' vs prior period';
        const pctRaw = comparison.delta_pct;
        if (pctRaw !== null && pctRaw !== undefined && pctRaw !== '') {
            const pct = Number(pctRaw);
            if (Number.isFinite(pct)) text = this._signed(d) + ' (' + this._signed(pct) + '%) vs prior period';
        }
        if (includeDates) {
            const prior = comparison.previous_period;
            const from = prior && typeof prior === 'object' ? this._dateText(prior.from) : '';
            const to = prior && typeof prior === 'object' ? this._dateText(prior.to) : '';
            if (from && to) text += ' (' + from + ' to ' + to + ')';
        }
        return { text, direction: d > 0 ? 'up' : d < 0 ? 'down' : 'flat' };
    },

    /** A finite number as its signed text, standing as the tiles'
     *  figures do: thousands separators, whole from 1,000 up, at most
     *  two decimals below — +1,234,568, -2,501, +200, 0; a value that
     *  is not a number stands as 0 rather than throwing. */
    _signed(value) {
        const num = Number(value);
        if (!Number.isFinite(num)) return '0';
        const abs = Math.abs(num);
        let digits;
        if (abs >= 1000) digits = Math.round(abs).toLocaleString('en-US');
        else if (Number.isInteger(abs)) digits = abs.toLocaleString('en-US');
        else digits = Number(abs.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 });
        return (num < 0 ? '-' : num > 0 ? '+' : '') + digits;
    },

    /** The prior period's date end as YYYY-MM-DD, or '' where the value
     *  is not a date at all: the badge shows dates, nothing else. */
    _dateText(value) {
        if (value === null || value === undefined) return '';
        const s = String(value).trim();
        if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
        return '';
    },

    /**
     * Subscribe to a window or compare change: the callback runs on
     * every change that re-reads the tiles, and a callback that throws
     * leaves the other subscribers their change.
     */
    onChange(fn) {
        this._subscribers.push(fn);
    },

    _emit() {
        this._subscribers.slice().forEach((fn) => {
            try {
                fn();
            } catch (err) {
                console.warn('Period change listener failed:', err);
            }
        });
    },
};
