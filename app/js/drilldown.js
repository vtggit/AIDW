const Drilldown = {
  _esc(s) {
    return s == null ? '' : HtmlEscape.text(s);
  },

  /**
   * Display form of an API value for the table and the provenance line.
   * Numbers and numeric strings — including values that carry thousands
   * separators such as "1,234" — render as grouped digits. A numeric string
   * is grouped from its own digits, never through a float: past a float's
   * 15-odd significant digits that rewrites them, and past its range the
   * value is not a number at all. Any other value is text and comes back
   * verbatim (the caller inserts it as escaped text), so a value is never
   * silently dropped.
   */
  _fmt(v) {
    if (v === null || v === undefined) return '—';
    if (typeof v === 'number') {
      return Number.isFinite(v)
        ? v.toLocaleString('en-US', { maximumFractionDigits: 2 })
        : '—';
    }
    const s = String(v).trim();
    if (s === '') return '—';
    // Grouped decimal notation: 123,456.78 (optionally signed). Only a
    // shape-valid numeric string is grouped, so text like "1,2,3" or "N/A"
    // is kept as-is rather than mangled or dropped.
    const decimal = /^([+-]?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?$/.exec(s);
    if (decimal) return this._groupDigits(decimal[2], decimal[3] || '', decimal[1] === '-');
    return s;
  },

  /** Grouped form of an exact decimal: its integer digits regrouped as
   * text, with the carry of rounding its fraction to two digits folded back
   * into them. Arbitrary precision throughout, so no digit is lost. */
  _groupDigits(intDigits, fracDigits, negative) {
    let whole = intDigits.replace(/,/g, '').replace(/^0+(?=\d)/, '');
    let kept = fracDigits.slice(0, 2);
    if (fracDigits.length > 2 && fracDigits[2] >= '5') {
      const bumped = BigInt(kept.padEnd(2, '0')) + 1n;
      if (bumped > 99n) {
        whole = String(BigInt(whole) + 1n);
        kept = '';
      } else {
        kept = String(bumped).padStart(2, '0');
      }
    }
    const grouped = this._thousands(whole);
    const tail = kept.replace(/0+$/, '');
    return `${negative ? '-' : ''}${grouped}${tail ? `.${tail}` : ''}`;
  },

  /** A digit string with a separator in front of every group of three but
   * the first, walked from the right so the first group may be short. */
  _thousands(digits) {
    const groups = [];
    for (let end = digits.length; end > 0; end -= 3) {
      groups.push(digits.slice(end > 3 ? end - 3 : 0, end));
    }
    return groups.reverse().join(',');
  },

  // The pane's error state: a fixed sentence, the failed read's message
  // as text, and a Retry that re-opens the same item — the only data
  // the retry reads is that item's.
  _fail(message, id) {
    const body = document.getElementById('drilldown-body');
    body.innerHTML =
      `<div class="dd-error" data-testid="drilldown-error">` +
      `<p>Could not load this item's data.</p>` +
      `<p>${this._esc(message)}</p>` +
      `<button type="button" class="btn" data-testid="drilldown-retry">Retry</button>` +
      `</div>`;
    body.querySelector('[data-testid="drilldown-retry"]')
      .addEventListener('click', () => this.open(id));
  },

  /** The one element the pane holds while an item's data read is out:
   * bars only, so it carries no text, and aria-hidden while it stands in
   * for the detail. */
  _loadingSkeleton() {
    return '<div class="wh-skel-list" data-testid="drilldown-loading" aria-hidden="true">'
      + '<div class="wh-skel"></div>'
      + '<div class="wh-skel wh-skel-wide"></div>'
      + '<div class="wh-skel wh-skel-short"></div>'
      + '</div>';
  },

  /** The table's first column, named after the axis the figures stand
   * on: the grain with a capital when the answer has one, the
   * dimension's name when it does not, and `Figure` for a single
   * figure. */
  _axisName(d) {
    const grain = d.grain === null || d.grain === undefined ? '' : String(d.grain).trim();
    if (grain !== '') return grain.charAt(0).toUpperCase() + grain.slice(1);
    const dimension = d.dimension === null || d.dimension === undefined ? '' : String(d.dimension).trim();
    return dimension !== '' ? dimension : 'Figure';
  },

  /** The pane's detail, top to bottom: the title, once; the caption of
   * the tile, from Charts.caption — its parts with a " · " between them,
   * each in a span of its own and put in as text, never as HTML, so they
   * break across lines as they do in the tile (css); the chart, in the
   * pane's full width — the line for a line item, the bars with 8 rows
   * and the answer's buckets_total otherwise, and no drawing for an item
   * without a dimension, a kpi item, or one whose values are all
   * missing — the tile's stored width plays no part; the table of every
   * value, its first column named after the axis and its second after
   * the measure, the figures keeping their digits and standing
   * right-aligned in the design system's font for figures; and, when the
   * read is truncated, the number of buckets the listed rows leave out.
   * An item whose series is empty gets the note "No values to show."
   * under its caption, and no chart and no table.  An answer with no
   * series at all throws, and the pane shows its error with the Retry. */
  renderDetail(d) {
    let html = '';
    html += `<h3>${this._esc(d.title)}</h3>`;

    if (typeof Charts !== 'undefined' && typeof Charts.caption === 'function') {
      const parts = Charts.caption(d);
      html += `<p class="dd-provenance">${parts
        .map((p) => `<span class="dd-prov-part">${this._esc(p)}</span>`)
        .join(' \u00b7 ')}</p>`;
    } else if (d.source === 'landed') {
      html += `<p class="dd-provenance">${this._esc(this._fmt(d.total_rows))} rows · refreshed ${this._esc(d.refreshed_at)}</p>`;
    } else {
      html += '<p class="dd-provenance">Live sample</p>';
    }

    // Every value the read carries, in the order the read gave them; an
    // entry that is not an object keeps no name and no figure.  An
    // answer with no series at all throws here — the pane's error state
    // wants it.
    const points = d.series.map((s) => {
      const src = (s && typeof s === 'object') ? s : {};
      const label = (src.label === null || src.label === undefined) ? '' : String(src.label);
      return { label, value: src.value };
    });

    // An item without any value: the note under the caption, and no
    // chart and no table.
    if (!points.length) {
      html += '<p class="dd-note" data-testid="drilldown-empty">No values to show.</p>';
      return html;
    }

    if (typeof Charts !== 'undefined') {
      const hasDimension = d.dimension !== null && d.dimension !== undefined && String(d.dimension).trim() !== '';
      const hasValues = points.some((p) => Charts._num(p.value) !== null);
      const noChart = !hasValues || !hasDimension || String(d.item_type) === 'kpi';
      if (!noChart) {
        const chart = String(d.item_type) === 'line'
          ? Charts.renderLine(points)
          : Charts.renderBars(points, 8, d.buckets_total);
        if (chart) {
          html += `<div class="dd-chart" data-testid="drilldown-chart">${chart}</div>`;
        }
      }
    }

    html += '<div class="dd-card" data-testid="drilldown-table-card">';
    html += '<table class="dd-table" data-testid="drilldown-table">';
    const measureName = (typeof Charts !== 'undefined' && typeof Charts.measure === 'function')
      ? Charts.measure(d)
      : String(d.aggregation == null ? 'Value' : d.aggregation);
    html += `<thead><tr><th>${this._esc(this._axisName(d))}</th><th>${this._esc(measureName)}</th></tr></thead>`;
    html += '<tbody>';
    for (const p of points) {
      html += `<tr><td>${this._esc(p.label)}</td><td class="dd-fig">${this._esc(this._fmt(p.value))}</td></tr>`;
    }
    html += '</tbody></table>';
    html += '</div>';

    // What the read leaves out: the buckets the listed rows do not cover
    // — every bucket but the rows above the "Other" row, or but every
    // row when the read lists no "Other"; 0 when the read lists them
    // all.
    if (d.truncated) {
      let listed = points.length;
      for (let i = 0; i < points.length; i += 1) {
        if (points[i].label === 'Other') {
          listed = i;
          break;
        }
      }
      const total = Number(d.buckets_total);
      const rest = Number.isFinite(total) ? Math.max(0, Math.round(total - listed)) : 0;
      html += `<p class="dd-note" data-testid="drilldown-rest">Other stands for ${rest} that are not listed.</p>`;
    }

    return html;
  },

  _currentId: null,

  // Monotonic open/close sequence: a /data response may only touch the
  // pane if the request that produced it is still the newest one. A
  // slower response for an earlier item (or for an item the user has
  // already closed) is stale and is dropped instead of overwriting the
  // pane's content or state.
  _seq: 0,

  /**
   * aria-current bookkeeping for the split pane: the tile whose drill-down is
   * open carries aria-current="true"; closing clears it from every tile.
   */
  _markCurrent(id) {
    const grid = document.getElementById('dashboards');
    if (!grid) return;
    for (const tile of grid.querySelectorAll('.wh-item')) {
      if (tile.getAttribute('data-id') === String(id)) {
        tile.setAttribute('aria-current', 'true');
      } else if (tile.hasAttribute('aria-current')) {
        tile.removeAttribute('aria-current');
      }
    }
  },

  _clearCurrent() {
    const grid = document.getElementById('dashboards');
    if (!grid) return;
    for (const tile of grid.querySelectorAll('.wh-item[aria-current]')) {
      tile.removeAttribute('aria-current');
    }
  },

  init() {
    const panel = document.getElementById('drilldown');
    if (!panel) return;

    const grid = document.getElementById('dashboards');
    // A click anywhere in a tile opens it — the tile's title button
    // (Enter and Space among the rest, as the click they fire) and the
    // chart. The layout editor's controls stop their own clicks
    // (warehouse.js), so none of them reaches here.
    grid.addEventListener('click', (e) => {
      const item = e.target.closest('.wh-item');
      if (!item) return;
      const id = item.getAttribute('data-id');
      this.open(id);
    });

    // Layout editing re-renders the grid: close the pane first so the grid
    // keeps the full width while editing — without the focus going back to a
    // title, which the editor takes over. The editor's own handler
    // (warehouse.js) is a capture listener on #dashboards that stops
    // propagation, so this one listens on document capture — the first node
    // in the path, before any grid handler.
    document.addEventListener('click', (e) => {
      if (e.target instanceof Element && e.target.closest('[data-action="edit-layout"]')) {
        this.close({ restoreFocus: false });
      }
    }, true);

    // A grid (re)render replaces the tile nodes (deeplink open racing the
    // initial render, layout save, refresh): re-mark the open tile once the
    // fresh DOM is in place. Attribute changes do not retrigger the observer.
    const observer = new MutationObserver(() => {
      if (this._currentId !== null && !panel.hidden) {
        this._markCurrent(this._currentId);
      }
    });
    observer.observe(grid, { childList: true, subtree: true });

    document.getElementById('drilldown-close').addEventListener('click', () => {
      this.close();
    });

    // Escape closes the pane only while the focus is in it — the pane is a
    // region the user moved into, not a dialog over the page: an Escape aimed
    // at a control elsewhere (a tile's title, the shell) leaves it open.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || panel.hidden) return;
      const active = document.activeElement;
      if (active !== panel && !panel.contains(active)) return;
      this.close();
    });
  },

  open(id) {
    const panel = document.getElementById('drilldown');
    const body = document.getElementById('drilldown-body');
    panel.hidden = false;
    this._currentId = String(id);
    this._seq += 1;
    const seq = this._seq;
    this._markCurrent(id);
    body.setAttribute('aria-busy', 'true');
    body.innerHTML = this._loadingSkeleton();
    // The pane takes the focus, so the Escape and the close action find it
    // there, and stands up from its top: on a narrow screen the pane stacks
    // under the grid and the page scrolls to it, on a wide one it stands
    // beside the grid and nothing moves.
    panel.focus();
    this._toView(panel);

    ApiClient.get(`/dashboard-items/${encodeURIComponent(id)}/data`)
      .then((res) => {
        // A later open() or close() superseded this request: its response must
        // neither overwrite the pane's content for another item nor touch the
        // pane's state after it was closed.
        if (seq !== this._seq) return;
        body.removeAttribute('aria-busy');
        if (!res.ok) {
          this._fail(res.error || 'Request failed', id);
          this._toView(panel);
          return;
        }
        body.innerHTML = this.renderDetail(res.data);
        this._toView(panel);
      })
      .catch((err) => {
        if (seq !== this._seq) return;
        body.removeAttribute('aria-busy');
        this._fail(err.message || 'Unknown error', id);
        this._toView(panel);
      });
  },

  /**
   * Stand the open pane up from its top: the page scrolls so the pane's top
   * stands at the screen's top — only where there is room to scroll, which
   * on a narrow screen is once the content the pane holds has arrived and
   * given it the height to stand up by; on a wide screen the pane stands
   * beside the grid and nothing moves.
   */
  _toView(panel) {
    panel.scrollIntoView({ block: 'start' });
  },

  /**
   * Close the pane. The focus goes back to the title of the tile that was
   * open, which brings the tile back into view on a narrow screen — unless
   * the close is the one the layout editor triggers, which takes the focus
   * with it ({ restoreFocus: false }) and never sends it to a title.
   */
  close(options = {}) {
    const { restoreFocus = true } = options;
    const panel = document.getElementById('drilldown');
    const openId = this._currentId;
    const wasOpen = !panel.hidden;
    panel.hidden = true;
    this._seq += 1; // drop every in-flight /data response
    this._currentId = null;
    this._clearCurrent();
    const body = document.getElementById('drilldown-body');
    body.removeAttribute('aria-busy');
    body.innerHTML = '';
    if (wasOpen && restoreFocus && openId !== null) {
      const grid = document.getElementById('dashboards');
      if (grid) {
        for (const tile of grid.querySelectorAll('.wh-item')) {
          if (tile.getAttribute('data-id') !== openId) continue;
          const title = tile.querySelector('.wh-title');
          if (title) title.focus();
          break;
        }
      }
    }
  },
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { Drilldown };
}
