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

  renderDetail(d) {
    let html = '';
    html += `<h3>${this._esc(d.title)}</h3>`;

    if (d.source === 'landed') {
      html += `<p class="dd-provenance">${this._esc(this._fmt(d.total_rows))} rows · refreshed ${this._esc(d.refreshed_at)}</p>`;
    } else {
      html += '<p class="dd-provenance">Live sample</p>';
    }

    if (typeof Charts !== 'undefined' && d.dimension) {
      const seriesPairs = d.series.map((s) => [s.label, s.value]);
      const meta = {
        title: d.title,
        measure_label: `${d.aggregation} by ${d.dimension}`,
        total_rows: d.source === 'landed' ? d.total_rows : null,
        refreshed_at: d.source === 'landed' ? d.refreshed_at : null,
      };

      // 160 pixels per column; clamped to [640, 1280] so a 1-col tile still gets 640
      // and a 12-col tile caps at 1280 rather than overflowing the pane. The pane
      // itself is --detail-width (440 px) and the SVG scales down to it via CSS
      // (viewBox keeps the art); the intrinsic width only sets the aspect ratio.
      let chartWidth;
      if (d.grid_col_span != null) {
        const raw = d.grid_col_span * 160;
        chartWidth = Math.max(640, Math.min(1280, raw));
      }

      html += Charts.renderBar(seriesPairs, meta, chartWidth);
    }

    html += '<div class="dd-card" data-testid="drilldown-table-card">';
    html += '<table class="dd-table" data-testid="drilldown-table">';
    html += '<thead><tr><th>Label</th><th>Value</th></tr></thead>';
    html += '<tbody>';
    for (const s of d.series) {
      html += `<tr><td>${this._esc(s.label)}</td><td>${this._esc(this._fmt(s.value))}</td></tr>`;
    }
    html += '</tbody></table>';
    html += '</div>';

    if (d.truncated) {
      html += `<p class="dd-note">${this._esc(d.buckets_total)} distinct values exist.</p>`;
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
    grid.addEventListener('click', (e) => {
      const item = e.target.closest('.wh-item');
      if (!item) return;
      const id = item.getAttribute('data-id');
      this.open(id);
    });

    // Layout editing re-renders the grid: close the pane first so the grid keeps
    // the full width while editing. The editor's own handler (warehouse.js) is a
    // capture listener on #dashboards that stops propagation, so this one listens
    // on document capture — the first node in the path, before any grid handler.
    document.addEventListener('click', (e) => {
      if (e.target instanceof Element && e.target.closest('[data-action="edit-layout"]')) {
        this.close();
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

    ApiClient.get(`/dashboard-items/${encodeURIComponent(id)}/data`)
      .then((res) => {
        // A later open() or close() superseded this request: its response must
        // neither overwrite the pane's content for another item nor touch the
        // pane's state after it was closed.
        if (seq !== this._seq) return;
        body.removeAttribute('aria-busy');
        if (!res.ok) {
          this._fail(res.error || 'Request failed', id);
          return;
        }
        body.innerHTML = this.renderDetail(res.data);
      })
      .catch((err) => {
        if (seq !== this._seq) return;
        body.removeAttribute('aria-busy');
        this._fail(err.message || 'Unknown error', id);
      });
  },

  close() {
    const panel = document.getElementById('drilldown');
    panel.hidden = true;
    this._seq += 1; // drop every in-flight /data response
    this._currentId = null;
    this._clearCurrent();
    const body = document.getElementById('drilldown-body');
    body.removeAttribute('aria-busy');
    body.innerHTML = '';
  },
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { Drilldown };
}
