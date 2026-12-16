/**
 * Arrange — the layout mode of the dashboards page.
 *
 * A dashboard's header button (data-action "edit-layout", admins only, one per
 * dashboard that has tiles) starts the mode for that dashboard: it draws
 * nothing again and reads nothing again — the open detail pane closes, the
 * charts stand as they are — and each tile of the dashboard gets a group
 * (role "group", named "Arrange <title>") above its chart with three pairs of
 * buttons: place (Move earlier / Move later, "2 of 4"), width (Narrower /
 * Wider, "6 of 12", the dashboard's columns) and height (Lower / Taller,
 * "1", its rows). A press acts at once on the tile's own node — the tile
 * changes places with its neighbour, or is one column or one row larger or
 * smaller — and the pressed button stays where it is, keeping the focus. A
 * per-tile status line (role "status", read out but not shown) says where
 * the tile stands now, every standing in a part of its own so the CSS can
 * drop the parts there is no room for. A width a tile stands at below the
 * step's minimum keeps that number — readout, status line and Save all
 * hold it — until a step is pressed, which brings it into the step's range.
 *
 * While the mode is on the tiles stand in their order: a tile that had a
 * start column loses it the moment the mode starts. A click in a tile opens
 * no details, and its title is inert. Where the tiles do not stand on the
 * dashboard's columns (a card of 56 rem or less) the grid resets every
 * placement, so neither the width nor the height is offered; at 900 px and
 * below, where each tile takes a whole row, only the place is.
 *
 * The header's button gives way to a bar — sticky, so it stays in view while
 * the tiles scroll — that says everyone will see the dashboard like this,
 * with Save (data-action "save-layout") and Cancel (data-action
 * "cancel-layout"); the focus goes to the bar. Save sends one
 * PUT /api/dashboards/{id}/arrangement with every tile in its order, a size
 * nobody chose as null; while it is out, no press counts. A refused save
 * shows "Could not save the arrangement." and the server's message in the
 * bar's alert (role "alert"), and the arrangement can be sent again. Cancel
 * puts back the order and the sizes from before and sends nothing. When the
 * mode ends, the header has its button back, with the focus on it.
 *
 * What stands to act on the grid while the mode is on asks it first, and a
 * refusal puts "Save or cancel the arrangement first." in the bar's alert,
 * moves the focus to the bar and answers true, so the ask acts on nothing:
 * the other dashboards' management controls (js/dashboard_manage.js), a
 * tile of another dashboard (js/drilldown.js) and the arrange press of
 * another dashboard. A save still out is a terminating state, and the mode
 * answers false there: the ask goes on where the mode is about to end.
 *
 * A re-render of the grid while the mode is on (a refresh, a list retry)
 * ends it without sending: the unsaved order and size changes are discarded,
 * and when the dashboard remains rendered the header's button stands again,
 * with the focus on it.
 *
 * Talks to the backend only through ApiClient. Every tile title and server
 * message is put in as inert text (textContent or attributes), never as
 * HTML.
 */
const Arrange = {
    _active: false,
    _busy: false,
    _seq: 0,
    _dashboardId: null,
    _columns: 12,
    _tiles: [],
    _order0: null,
    _bar: null,
    _alert: null,
    _headerBtn: null,

    /** The mode's three steps, in the order their pairs stand in. */
    STEPS: [
        { key: 'place', name: 'Place', a: ['earlier', 'Move earlier'], b: ['later', 'Move later'] },
        { key: 'width', name: 'Width', a: ['narrower', 'Narrower'], b: ['wider', 'Wider'] },
        { key: 'height', name: 'Height', a: ['lower', 'Lower'], b: ['taller', 'Taller'] },
    ],

    init() {
        const grid = document.getElementById('dashboards');
        if (!grid) return;
        grid.addEventListener('click', (e) => this._onClick(e), true);
        // A re-render of the grid replaces the tiles the mode holds: it ends
        // with them, without sending, and hands the focus to the dashboard's
        // header button again. The mode's own presses keep every tile
        // connected, so they never look like a re-render.
        const observer = new MutationObserver(() => this._onGridMutated());
        observer.observe(grid, { childList: true, subtree: true });
        // A resize may cross the breakpoints the mode offers its steps at,
        // and changes what the bar has to clear at its top.
        window.addEventListener('resize', () => {
            if (!this._active) return;
            this._syncBarTop();
            this._refreshAll();
        });
    },

    /** True while the mode holds the dashboard the tile stands in. The
     * drill-down asks before it opens a tile (js/drilldown.js). */
    modeHolds(tile) {
        if (!this._active || !tile || !tile.closest) return false;
        const card = tile.closest('.dashboard-card');
        return !!card && card.getAttribute('data-id') === this._dashboardId;
    },

    /** The mode's refusal for what stands to act on the grid while it is
     * on: the bar's alert takes the standing sentence, the focus moves to
     * the bar, and true comes back, so the ask acts on nothing. False
     * where the mode is off, and where a save is out — the mode ends with
     * the save's answer then, and the ask may go. */
    refuses() {
        if (!this._active || this._busy) return false;
        this._alert.textContent = 'Save or cancel the arrangement first.';
        this._bar.focus();
        return true;
    },

    // ---- the mode's controls ------------------------------------------------

    _onClick(e) {
        const btn = e.target.closest ? e.target.closest('[data-action]') : null;
        if (!btn) return;
        const action = btn.getAttribute('data-action');
        if (action !== 'edit-layout' && action !== 'save-layout'
                && action !== 'cancel-layout' && action !== 'arrange-step') {
            return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (action === 'edit-layout') this._start(btn);
        else if (action === 'save-layout') this._save();
        else if (action === 'cancel-layout') this._cancel();
        else this._pressStep(btn);
    },

    _start(btn) {
        if (this._busy) return;
        // The arrangement in hand is asked about before a new one starts:
        // where it refuses, the press stands on its bar, and the one in
        // hand is not dropped.
        if (this._active && this.refuses()) return;
        const card = btn.closest('.dashboard-card');
        const itemsEl = card ? card.querySelector('.wh-items') : null;
        if (!itemsEl) return;
        const tileEls = Array.from(itemsEl.children)
            .filter((el) => el.classList && el.classList.contains('wh-item'));
        if (!tileEls.length) return;

        // The open detail pane closes; the focus takes it with it, to the bar.
        if (typeof Drilldown !== 'undefined') Drilldown.close({ restoreFocus: false });

        this._columns = this._columnsOf(itemsEl);
        this._dashboardId = card.getAttribute('data-id');
        // A tile stands in its order: a start column is lost now, before the
        // tile's state is taken — what the mode ends with on a cancel is the
        // order and the sizes, not a start column the mode discarded.
        for (const el of tileEls) el.style.removeProperty('--wh-start');
        // The order the mode took the tiles in: a cancel puts it back.
        this._order0 = tileEls.slice();
        this._tiles = tileEls.map((el) => this._tileState(el));
        for (const tile of this._tiles) {
            const el = tile.el;
            el.classList.add('wh-arranging');
            if (tile.titleEl) tile.titleEl.setAttribute('inert', '');
            const chart = el.querySelector('[data-testid="chart"]');
            const { group, status } = this._buildGroup(tile);
            el.insertBefore(group, chart);
            el.insertBefore(status, chart);
        }
        this._headerBtn = btn;
        btn.hidden = true;
        const bar = this._buildBar();
        card.insertBefore(bar, itemsEl);
        this._bar = bar;
        this._alert = bar.querySelector('.wh-arrange-alert');
        this._syncBarTop();
        this._active = true;
        this._refreshAll();
        bar.focus();
    },

    _tileState(el) {
        const titleEl = el.querySelector('.wh-title');
        const title = titleEl ? titleEl.textContent : '';
        const widthAttr = el.getAttribute('data-width');
        const heightAttr = el.getAttribute('data-height');
        return {
            id: el.getAttribute('data-id'),
            title,
            el,
            titleEl,
            // The width and rows the tile stands at on screen; the flags say
            // which of them were chosen, so Save sends a null for the rest.
            colSpan: this._int(el.style.getPropertyValue('--wh-span'), 1),
            rowSpan: this._int(el.style.getPropertyValue('--wh-rows'), 1),
            widthChosen: widthAttr !== null && widthAttr !== '',
            heightChosen: heightAttr !== null && heightAttr !== '',
            baselineStyle: el.getAttribute('style'),
            baselineWidth: widthAttr === null ? '' : widthAttr,
            baselineHeight: heightAttr === null ? '' : heightAttr,
            group: null,
            statusEl: null,
            offered: { place: true, width: true, height: true },
            steps: {},
        };
    },

    _buildGroup(tile) {
        const group = document.createElement('div');
        group.className = 'wh-arrange';
        group.setAttribute('role', 'group');
        group.setAttribute('aria-label', 'Arrange ' + tile.title);
        group.setAttribute('data-testid', 'arrange-tile');

        for (const step of this.STEPS) {
            const row = document.createElement('div');
            row.className = 'wh-arrange-step';
            row.dataset.step = step.key;

            const name = document.createElement('span');
            name.className = 'wh-arrange-name';
            name.textContent = step.name;

            const button = (dir, label) => {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'btn btn-secondary wh-arrange-btn';
                b.dataset.action = 'arrange-step';
                b.dataset.step = step.key;
                b.dataset.dir = dir;
                b.textContent = label;
                return b;
            };

            const val = document.createElement('span');
            val.className = 'wh-arrange-val';
            val.setAttribute('aria-hidden', 'true');

            row.append(name, button(step.a[0], step.a[1]), button(step.b[0], step.b[1]), val);
            group.appendChild(row);
            tile.steps[step.key] = { row, a: row.children[1], b: row.children[2], val };
        }

        const status = document.createElement('p');
        status.className = 'wh-arrange-status';
        status.setAttribute('role', 'status');
        status.setAttribute('data-testid', 'arrange-status');

        tile.group = group;
        tile.statusEl = status;
        return { group, status };
    },

    _buildBar() {
        const bar = document.createElement('div');
        bar.className = 'wh-arrange-bar';
        bar.setAttribute('data-testid', 'arrange-bar');
        bar.tabIndex = -1;

        const note = document.createElement('p');
        note.className = 'wh-arrange-note';
        note.textContent = 'Everyone will see the dashboard like this.';

        const actions = document.createElement('div');
        actions.className = 'wh-arrange-actions';
        const make = (action, testid, label, cls) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = cls;
            b.dataset.action = action;
            b.setAttribute('data-testid', testid);
            b.textContent = label;
            return b;
        };
        actions.append(
            make('save-layout', 'arrange-save', 'Save', 'btn btn-primary wh-arrange-btn'),
            make('cancel-layout', 'arrange-cancel', 'Cancel', 'btn btn-secondary wh-arrange-btn')
        );

        const alert = document.createElement('div');
        alert.className = 'wh-arrange-alert';
        alert.setAttribute('role', 'alert');
        alert.setAttribute('data-testid', 'arrange-alert');

        bar.append(note, actions, alert);
        return bar;
    },

    /**
     * Where the mode's bar sticks. On a narrow screen the page itself
     * scrolls, under the shell's sticky top bar, so the mode's bar stands
     * just below that bar; at a wider screen the grid pane is the scroll box
     * and nothing stands above the mode's bar. The top bar's height belongs
     * to the width the page is laid out at now, so it is measured again on
     * every viewport change rather than only when the bar is drawn.
     */
    _syncBarTop() {
        if (!this._bar || !this._bar.isConnected) return;
        const topbar = document.querySelector('.aidw-sidebar');
        const clear = (topbar && window.matchMedia('(max-width: 900px)').matches)
            ? Math.ceil(topbar.getBoundingClientRect().height)
            : 0;
        this._bar.style.top = clear ? clear + 'px' : '';
    },

    // ---- what a press does ---------------------------------------------------

    _pressStep(btn) {
        if (!this._active || this._busy) return;
        if (btn.getAttribute('aria-disabled') === 'true') return;
        const tile = this._tileByButton(btn);
        if (!tile) return;
        const step = btn.dataset.step;
        const dir = btn.dataset.dir;
        // Moving a tile moves the pressed button with it, and the move
        // blurs the button: hand the focus back where the press left it.
        const refocus = btn === document.activeElement;

        if (step === 'place') {
            const index = this._tiles.indexOf(tile);
            const target = dir === 'earlier' ? index - 1 : index + 1;
            if (target < 0 || target >= this._tiles.length) return;
            const other = this._tiles[target].el;
            if (dir === 'earlier') {
                tile.el.parentNode.insertBefore(tile.el, other);
            } else {
                tile.el.parentNode.insertBefore(tile.el, other.nextSibling);
            }
            const swap = this._tiles[index];
            this._tiles[index] = this._tiles[target];
            this._tiles[target] = swap;
        } else if (step === 'width') {
            if (!tile.offered.width) return;
            const next = dir === 'wider' ? tile.colSpan + 1 : tile.colSpan - 1;
            if (next < this._minWidth() || next > this._columns) return;
            tile.colSpan = next;
            tile.widthChosen = true;
            tile.el.style.setProperty('--wh-span', String(next));
            tile.el.setAttribute('data-width', String(next));
        } else if (step === 'height') {
            if (!tile.offered.height) return;
            const next = dir === 'taller' ? tile.rowSpan + 1 : tile.rowSpan - 1;
            if (next < 1 || next > 6) return;
            tile.rowSpan = next;
            tile.heightChosen = true;
            tile.el.style.setProperty('--wh-rows', String(next));
            tile.el.setAttribute('data-height', String(next));
        }
        this._refreshAll();
        if (refocus) btn.focus();
    },

    _tileByButton(btn) {
        const item = btn.closest ? btn.closest('.wh-item') : null;
        if (!item) return null;
        return this._tiles.find((t) => t.el === item) || null;
    },

    // ---- readouts, limits, the status line ----------------------------------

    _refreshAll() {
        if (!this._active) return;
        for (const tile of this._tiles) {
            // The offered steps are the ones the CSS still shows: where the
            // tiles stand in tracks that reset their placements — the narrow
            // card, the narrow page — only the place is offered.
            tile.offered.width = getComputedStyle(tile.steps.width.row).display !== 'none';
            tile.offered.height = getComputedStyle(tile.steps.height.row).display !== 'none';
            this._refreshTile(tile);
        }
    },

    _refreshTile(tile) {
        const index = this._tiles.indexOf(tile);
        const count = this._tiles.length;
        const place = tile.steps.place;
        place.a.setAttribute('aria-disabled', String(index === 0));
        place.b.setAttribute('aria-disabled', String(index === count - 1));
        place.val.textContent = (index + 1) + ' of ' + count;

        const minW = this._minWidth();
        // Only a width past the last column is brought back: one the tile
        // stands at below the step's minimum keeps its number, so the
        // readout, the status line and Save all say where it really stands.
        tile.colSpan = Math.min(this._columns, tile.colSpan);
        tile.steps.width.a.setAttribute('aria-disabled', String(tile.colSpan <= minW));
        tile.steps.width.b.setAttribute('aria-disabled', String(tile.colSpan >= this._columns));
        tile.steps.width.val.textContent = tile.colSpan + ' of ' + this._columns;

        tile.rowSpan = Math.min(6, Math.max(1, tile.rowSpan));
        tile.steps.height.a.setAttribute('aria-disabled', String(tile.rowSpan <= 1));
        tile.steps.height.b.setAttribute('aria-disabled', String(tile.rowSpan >= 6));
        tile.steps.height.val.textContent = String(tile.rowSpan);

        // Every standing is a part of its own with its separator inside
        // it, so the narrow-card CSS can hide the width and height parts
        // with the steps they belong to and leave the place readable.
        const parts = [['place', 'Place ' + (index + 1) + ' of ' + count]];
        if (tile.offered.width) parts.push(['width', 'Width ' + tile.colSpan + ' of ' + this._columns]);
        if (tile.offered.height) parts.push(['height', 'Height ' + tile.rowSpan]);
        tile.statusEl.textContent = tile.title + ': ';
        parts.forEach((part, n) => {
            const el = document.createElement('span');
            el.className = 'wh-arrange-part';
            el.dataset.part = part[0];
            el.textContent = (n ? ', ' : '') + part[1];
            tile.statusEl.appendChild(el);
        });
    },

    // A width runs from a sixth of the columns to all of them.
    _minWidth() {
        return Math.max(1, Math.ceil(this._columns / 6));
    },

    _columnsOf(itemsEl) {
        const n = parseInt(itemsEl.style.getPropertyValue('--wh-cols'), 10);
        return n >= 1 && n <= 12 ? n : 12;
    },

    _int(value, fallback) {
        const n = parseInt(value, 10);
        return Number.isFinite(n) && n >= 1 ? n : fallback;
    },

    // ---- Save and Cancel ------------------------------------------------------

    async _save() {
        if (!this._active || this._busy) return;
        this._busy = true;
        const seq = ++this._seq;
        // Every tile in its order; a size nobody chose goes out as null, not
        // as the number the tile stands at.
        const items = this._tiles.map((t) => ({
            id: t.id,
            grid_col_span: t.widthChosen ? t.colSpan : null,
            grid_row_span: t.heightChosen ? t.rowSpan : null,
        }));
        const res = await ApiClient.put(
            '/dashboards/' + encodeURIComponent(this._dashboardId) + '/arrangement',
            { items }
        );
        if (seq !== this._seq) return; // the mode ended while the request was out
        this._busy = false;
        if (res && res.ok) {
            this._end('saved');
            if (typeof Warehouse !== 'undefined') Warehouse._toast('Arrangement saved.');
        } else {
            // The server's message goes in as text, markup and all.
            const message = this._errMsg(res);
            this._alert.textContent = 'Could not save the arrangement.' + (message ? ' ' + message : '');
        }
    },

    /** The server's message out of an ApiClient failure, as text: a
     * string stands as-is, a number or boolean is stringified, and an
     * object gives its detail or message — the failure's error shapes
     * without assuming one, so a message is never dropped.  Empty where
     * none stands. */
    _errMsg(res) {
        const e = res ? res.error : null;
        if (typeof e === 'string') return e;
        if (typeof e === 'number' || typeof e === 'boolean') return String(e);
        if (e && typeof e === 'object') {
            if (typeof e.detail === 'string') return e.detail;
            if (typeof e.message === 'string') return e.message;
        }
        return '';
    },

    _cancel() {
        if (!this._active || this._busy) return;
        this._end('cancelled');
    },

    /**
     * End the mode. "saved" keeps the tiles as they stand; "cancelled" and
     * "discarded" put back the order and sizes from before — on the fresh
     * grid where a re-render took it, that is what the grid already stands
     * at. Either way the header has its button back, with the focus on it.
     */
    _end(reason) {
        if (!this._active) return;
        this._active = false;
        this._busy = false;
        this._seq += 1; // a save still out changes nothing on landing
        const restore = reason !== 'saved';
        for (const tile of this._tiles) {
            const el = tile.el;
            if (el.isConnected && restore) {
                if (tile.baselineStyle !== null) el.setAttribute('style', tile.baselineStyle);
                else el.removeAttribute('style');
                el.setAttribute('data-width', tile.baselineWidth);
                el.setAttribute('data-height', tile.baselineHeight);
            }
            if (el.isConnected) el.classList.remove('wh-arranging');
            if (tile.group && tile.group.isConnected) tile.group.remove();
            if (tile.statusEl && tile.statusEl.isConnected) tile.statusEl.remove();
            if (tile.titleEl && tile.titleEl.isConnected) tile.titleEl.removeAttribute('inert');
        }
        this._tiles = [];
        if (this._bar && this._bar.isConnected) this._bar.remove();
        this._bar = null;
        this._alert = null;
        this._headerBtn = null;

        const grid = document.getElementById('dashboards');
        const card = grid
            ? Array.from(grid.querySelectorAll('.dashboard-card'))
                .find((c) => c.getAttribute('data-id') === this._dashboardId) || null
            : null;
        // A cancel puts the tiles back in the order the mode took them:
        // the moves are undone on the same nodes the presses moved. Where
        // a re-render took the grid, its fresh nodes already stand in the
        // saved order, and nothing is put back.
        if (restore && this._order0 && card) {
            const itemsEl = card.querySelector('.wh-items');
            if (itemsEl) {
                for (const el of this._order0) if (el.isConnected) itemsEl.appendChild(el);
            }
        }
        this._order0 = null;
        const btn = card ? card.querySelector('[data-action="edit-layout"]') : null;
        if (btn && btn.isConnected) {
            btn.hidden = false;
            btn.focus();
        }
        this._dashboardId = null;
        this._columns = 12;
    },

    // ---- a re-render taking the grid back ------------------------------------

    _onGridMutated() {
        if (!this._active) return;
        const replaced = this._tiles.some((tile) => !tile.el.isConnected);
        if (replaced) this._end('discarded');
    },
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { Arrange };
}
