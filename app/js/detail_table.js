'use strict';

/** A details answer's rows as a table: one heading per column, rows
 * keyed by column name.  Numbers keep every digit the answer carries,
 * text stands in a span the stylesheet truncates in a tile and wraps
 * in the detail pane, and every name, cell and label goes through
 * HtmlEscape.text. */
const DetailTable = {
  TILE_ROWS: 8,

  holds(d) {
    return !!d && typeof d === 'object' && Array.isArray(d.columns);
  },

  render(d, limit) {
    const a = (d && typeof d === 'object') ? d : {};
    const columns = (Array.isArray(a.columns) ? a.columns : [])
      .filter((c) => c !== null && typeof c === 'object' && c.name !== null && c.name !== undefined);
    const rows = Array.isArray(a.rows) ? a.rows : [];
    if (!rows.length) {
      return '<p data-testid="detail-table-empty">No rows to show.</p>';
    }
    const shown = limit === null || limit === undefined
      ? rows
      : (Number.isFinite(Number(limit)) && Number(limit) >= 0
          ? rows.slice(0, Math.floor(Number(limit)))
          : rows);
    const title = a.title === null || a.title === undefined ? '' : String(a.title);
    const head = columns.map((c) => {
      const cls = c.kind === 'number' ? ' class="dt-num"' : '';
      return `<th scope="col"${cls}>${HtmlEscape.text(String(c.name))}</th>`;
    }).join('');
    const body = shown.map((row) => {
      const src = (row !== null && typeof row === 'object') ? row : {};
      const cells = columns.map((c) => {
        const cls = c.kind === 'number' ? ' class="dt-num"' : '';
        return `<td${cls}>${this._cell(src[c.name])}</td>`;
      }).join('');
      return `<tr>${cells}</tr>`;
    }).join('');
    return `<div class="dt-scroll" role="group" tabindex="0" aria-label="${HtmlEscape.text('Rows of ' + title)}" data-testid="detail-table">`
      + `<table class="dt-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
  },

  _cell(value) {
    if (value === null || value === undefined) return '—';
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (typeof value === 'string') {
      if (value === '') return '—';
      return `<span class="dt-text">${HtmlEscape.text(value)}</span>`;
    }
    if (typeof value === 'number') {
      return HtmlEscape.text(Number.isFinite(value) ? String(value) : '—');
    }
    return HtmlEscape.text(String(value));
  },
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DetailTable };
}
