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

  /** The figure's number: a finite number, or a numeric string, is a
   * figure; everything else — a hole's null, a text value — is not.
   * Mirrors Charts._num, so the pane's data test and the charts'
   * agree. */
  _num(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
    return null;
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

  // The pane's error state: the title the grid's tile shows for the
  // item, as the heading; the fixed sentence, the failed read's message
  // as text, and a Retry that re-opens the same item — the only data
  // the retry reads is that item's; and, for an admin, the same Rename
  // and Remove controls a pane with data shows, standing on the grid's
  // title, where the failed read carries none.
  _fail(message, id) {
    const body = document.getElementById('drilldown-body');
    const title = this._titleFromGrid(id);
    let html = `<h3>${this._esc(title)}</h3>`;
    html +=
      `<div class="dd-error" data-testid="drilldown-error">` +
      `<p>Could not load this item's data.</p>` +
      `<p>${this._esc(message)}</p>` +
      `<button type="button" class="btn" data-testid="drilldown-retry">Retry</button>` +
      `</div>`;
    html += this._manageForms({ title });
    if (this._canManage()) {
      html += `<div class="dd-actions">${this._manageButtons()}</div>`;
    }
    body.innerHTML = html;
    body.querySelector('[data-testid="drilldown-retry"]')
      .addEventListener('click', () => this.open(id));
    this._bindManageControls(id);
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

  /** The table's second column header and the CSV's measure header, the
   * same name in both: the measure in words from Charts.measure, or the
   * item's aggregation name when Charts is not on the page. */
  _measureName(d) {
    if (typeof Charts !== 'undefined' && typeof Charts.measure === 'function') {
      return Charts.measure(d);
    }
    return String(d.aggregation == null ? 'Value' : d.aggregation);
  },

  /** The pane's values as rows: the series' entries in the order the read
   * gave them, each as a { label, value } pair — an entry that is not an
   * object keeps no name and no figure. A read without a series throws
   * here, and the pane's error state wants it. */
  _seriesPoints(series) {
    return series.map((s) => {
      const src = (s && typeof s === 'object') ? s : {};
      const label = (src.label === null || src.label === undefined) ? '' : String(src.label);
      return { label, value: src.value };
    });
  },

  /** One CSV cell, RFC 4180: null and undefined stand for nothing; a text
   * cell starting with a character a spreadsheet reads as a formula or a
   * command (=, +, -, @, tab or carriage return) stands behind a leading
   * apostrophe; a cell that carries a comma, a double quote or a line
   * break is wrapped in double quotes, its own quotes doubled. */
  _csvCell(value, isText = true) {
    if (value === null || value === undefined) return '';
    let text = String(value);
    if (isText && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  },

  /** One CSV cell for a figure: null, undefined and a non-finite number
   * stand for nothing; a number stands as its own text; a numeric string
   * stands as its digits, its thousands separators stripped and a
   * leading plus dropped — a minus kept, unguarded, a negative is a
   * figure, not a formula; any other text stands as a text cell. */
  _csvValueCell(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
    const s = String(v).trim();
    if (s === '') return '';
    const decimal = /^([+-]?)(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)$/.exec(s);
    if (decimal) {
      const body = decimal[2].replace(/,/g, '');
      return decimal[1] === '-' ? `-${body}` : body;
    }
    return this._csvCell(s, true);
  },

  /** The window part of an exported file's name, from the answer's
   * `period`: `_<from>_to_<to>` when the read answers on both ends,
   * `_from_<from>` when it answers on the start alone, `_until_<to>`
   * when on the end alone, and nothing when it answers on neither — no
   * `period` at all (the read asked for no window), a null one (the data
   * holds no date field the window could limit), or an object whose ends
   * are no text. The ends go into a file name, so the characters a file
   * name cannot hold drop out. */
  _csvWindowPart(period) {
    if (period === null || typeof period !== 'object') return '';
    const end = (v) => (v === null || v === undefined
      ? '' : String(v).trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ''));
    const from = end(period.from);
    const to = end(period.to);
    if (from !== '' && to !== '') return `_${from}_to_${to}`;
    if (from !== '') return `_from_${from}`;
    if (to !== '') return `_until_${to}`;
    return '';
  },

  /** The CSV's file name: the title lowercased, every run of the
   * characters outside a-z and 0-9 one hyphen, the edge hyphens trimmed,
   * the rest capped at 64 characters — a title that leaves nothing to
   * name the file stands as dashboard-item.csv — then the window the
   * answer stands on, whole after the cap, and .csv on the end. */
  _csvFilename(title, period) {
    const t = (title === null || title === undefined) ? '' : String(title);
    const base = t.toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64);
    const stem = base === '' ? 'dashboard-item' : base;
    return `${stem}${this._csvWindowPart(period)}.csv`;
  },

  /** The CSV the Export CSV control saves, RFC 4180: the header row the
   * table's two column headers, each a text cell; every point a row of
   * its label, a text cell, and its figure, a value cell; CRLF ends
   * every row, the last included. */
  _buildCsv(d, points) {
    const rows = [[this._csvCell(this._axisName(d), true), this._csvCell(this._measureName(d), true)]];
    for (const p of points) {
      rows.push([this._csvCell(p.label, true), this._csvValueCell(p.value)]);
    }
    return rows.map((row) => row.join(',')).join('\r\n') + '\r\n';
  },

  /** Save the pane's values as a CSV file named after the title the
   * pane's heading shows — a rename saved into the heading names the
   * file without a re-read — and after the window the answer stands on:
   * the CSV behind a UTF-8 byte order mark, the two held as separate
   * parts of one Blob so a spreadsheet reads the file as UTF-8, one
   * object URL, a temporary <a download> that stands in the body's
   * string-built DOM like everything else here, clicks itself and is
   * removed, and the URL revoked after the click — the browser does the
   * saving, the pane only hands it the bytes. */
  _exportCsv(d) {
    const item = (d && typeof d === 'object') ? d : {};
    const points = this._seriesPoints(item.series || []);
    const blob = new Blob(['\uFEFF', this._buildCsv(item, points)],
      { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const body = document.getElementById('drilldown-body');
    body.insertAdjacentHTML('beforeend', '<a class="dd-csv-link"></a>');
    const link = body.lastElementChild;
    const heading = body.querySelector('h3');
    link.href = url;
    link.download = this._csvFilename(heading ? heading.textContent : item.title, item.period);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  },

  /** The pane's detail, top to bottom: the title, once; the caption of
   * the tile, from Charts.caption — its parts with a " · " between them,
   * each in a span of its own and put in as text, never as HTML, so they
   * break across lines as they do in the tile (css): a part of more
   * than 32 characters carries the dd-prov-flows class and flows as
   * inline text, while a shorter part stays in a box of its own; the
   * chart, in the
   * pane's full width — the line for a line item, the bars with 8 rows
   * and the answer's buckets_total otherwise, and no drawing for an item
   * without a dimension, a kpi item, or one whose values are all
   * missing — the tile's stored width plays no part; the Export CSV row,
   * standing right above the table's card; the table of every value, its
   * first column named after the axis and its second after the measure,
   * the figures keeping their digits and standing right-aligned in the
   * design system's font for figures; and, when the read is truncated,
   * the number of buckets the listed rows leave out; and, while the
   * answer carries a comparison and the item holds at least one
   * figure, the window's prior-period delta right under the caption —
   * a hole in the series is an entry without a figure, and a series of
   * holes holds no badge, never a delta its values cannot stand.  An
   * item without a figure — its series empty, or every entry a hole —
   * gets the note under its caption, the answer's own sentence where
   * it has one and "No values to show." where it does not, and no
   * chart and no badge; the empty series stands no table, the series
   * of holes its table of blanks.  An answer
   * with no series at all throws, and the pane shows its error with
   * the Retry.
   *
   * A details answer (`columns` is a list, as DetailTable.holds
   * says) stands differently: after the title and caption, the
   * admin's forms and buttons, then every row in a dd-card — no
   * chart and no Export CSV — and, when the answer is truncated,
   * a note under the card saying how many rows are listed. */
  renderDetail(d) {
    let html = '';
    html += `<h3>${this._esc(d.title)}</h3>`;

    if (typeof Charts !== 'undefined' && typeof Charts.caption === 'function') {
      const parts = Charts.caption(d);
      html += `<p class="dd-provenance">${parts
        .map((p) => `<span class="dd-prov-part${p.length > 32 ? ' dd-prov-flows' : ''}">${this._esc(p)}</span>`)
        .join(' \u00b7 ')}</p>`;
    } else if (d.source === 'landed') {
      html += `<p class="dd-provenance">${this._esc(this._fmt(d.total_rows))} rows · refreshed ${this._esc(d.refreshed_at)}</p>`;
    } else {
      html += '<p class="dd-provenance">Live sample</p>';
    }

    if (typeof DetailTable !== 'undefined' && typeof DetailTable.holds === 'function'
        && DetailTable.holds(d)) {
      html += this._manageForms(d);
      if (this._canManage()) {
        html += `<div class="dd-actions">${this._manageButtons()}</div>`;
      }
      html += '<div class="dd-card" data-testid="drilldown-table-card">'
        + DetailTable.render(d) + '</div>';
      if (d.truncated) {
        const count = Array.isArray(d.rows) ? d.rows.length : 0;
        html += `<p class="dd-note" data-testid="detail-table-more">The first ${this._esc(String(count))} are listed.</p>`;
      }
      return html;
    }

    // Every value the read carries, in the order the read gave them. An
    // answer with no series at all throws here — the pane's error state
    // wants it.
    const points = this._seriesPoints(d.series);

    // A series' hole is an entry without a figure: a null point, or
    // one whose value is not a number.  The delta stands on figures, so
    // an item without one — no series at all, or a series of holes —
    // shows no badge, never a delta its values cannot hold.
    const hasValues = points.some((p) => this._num(p.value) !== null);

    // The window's prior-period delta, right under the caption.
    if (hasValues
        && typeof Period !== 'undefined'
        && typeof Period.formatComparison === 'function') {
      const fmt = Period.formatComparison(d.comparison, true);
      if (fmt) {
        html += `<p class="dd-comparison dd-comparison-${this._esc(fmt.direction)}" data-testid="drilldown-comparison">${this._esc(fmt.text)}</p>`;
      }
    }

    // An item without a figure — no series at all, or a series of
    // holes: the note under the caption, the answer's own sentence
    // where it has one (Charts.emptyNote), and the standing one where
    // it does not.  No series at all stands no chart and no table,
    // and the admin's tile controls stand under the note: an item with
    // nothing to show still gets renamed or removed.  A series of
    // holes keeps its table of blanks, the note above it.
    if (!hasValues) {
      const note = (typeof Charts !== 'undefined' && typeof Charts.emptyNote === 'function')
        ? (Charts.emptyNote(d) || 'No values to show.')
        : 'No values to show.';
      html += `<p class="dd-note" data-testid="drilldown-empty">${this._esc(note)}</p>`;
      if (!points.length) {
        html += this._manageForms(d);
        if (this._canManage()) {
          html += `<div class="dd-actions">${this._manageButtons()}</div>`;
        }
        return html;
      }
    }

    if (typeof Charts !== 'undefined') {
      const hasDimension = d.dimension !== null && d.dimension !== undefined && String(d.dimension).trim() !== '';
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

    // The admin's forms stand directly above the actions row, so the
    // row keeps its place against the table's card with them between
    // it and whatever stands above.
    html += this._manageForms(d);
    html += '<div class="dd-actions">';
    html += '<button type="button" class="btn btn-secondary dd-export-btn" data-testid="drilldown-export-csv">Export CSV</button>';
    html += this._manageButtons();
    html += '</div>';
    html += '<div class="dd-card" data-testid="drilldown-table-card">';
    html += '<table class="dd-table" data-testid="drilldown-table">';
    html += `<thead><tr><th>${this._esc(this._axisName(d))}</th><th>${this._esc(this._measureName(d))}</th></tr></thead>`;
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

  /**
   * Whether the signed-in user manages the tile: the Rename and Remove
   * controls, and the forms they open, render for an admin only — for
   * anyone else the pane holds neither the buttons nor the forms.
   */
  _canManage() {
    return typeof Auth !== 'undefined' && Auth.isAdmin();
  },

  /** The admin's Change chart, Rename and Remove buttons for the
   * actions row, which reads Export CSV, Change chart, Rename, Remove
   * where the row's Export CSV stands on an item with values to
   * export. */
  _manageButtons() {
    if (!this._canManage()) return '';
    return '<button type="button" class="btn btn-secondary dd-action-btn" data-testid="drilldown-chart-tile">Change chart</button>'
      + '<button type="button" class="btn btn-secondary dd-action-btn" data-testid="drilldown-rename-tile">Rename</button>'
      + '<button type="button" class="btn btn-danger dd-action-btn" data-testid="drilldown-remove-tile">Remove</button>';
  },

  /** The admin's hidden inline forms, which the render stands directly
   * above the actions row: the chart form first, its Show and Group
   * by lists staying empty until the Change chart button reads the
   * tile's chart; then the rename form and the remove confirmation.
   * Each title input is prefilled with the item's current title,
   * escaped — a title is hostile input until the read says otherwise.
   */
  _manageForms(d) {
    if (!this._canManage()) return '';
    const title = (d.title === null || d.title === undefined) ? '' : String(d.title);
    return '<form class="dd-manage-form dd-chart-form" data-testid="tile-chart-form" hidden>'
      + '<label for="tile-chart-show">Show</label>'
      + '<select id="tile-chart-show" data-testid="tile-chart-show"></select>'
      + '<label for="tile-chart-group">Group by</label>'
      + '<select id="tile-chart-group" data-testid="tile-chart-group"></select>'
      + '<label for="tile-chart-title">Title</label>'
      + `<input id="tile-chart-title" type="text" data-testid="tile-chart-title" value="${this._esc(title)}" />`
      + '<p class="dd-manage-note" data-testid="tile-chart-withheld" hidden></p>'
      + '<button type="submit" class="btn btn-primary dd-manage-btn" data-testid="tile-chart-save">Save</button>'
      + '<button type="button" class="btn btn-secondary dd-manage-btn" data-testid="tile-chart-cancel">Cancel</button>'
      + '<p class="dd-manage-error" role="alert" data-testid="tile-chart-error" hidden></p>'
      + '</form>'
      + '<form class="dd-manage-form" data-testid="tile-rename-form" hidden>'
      + '<label for="tile-rename-input">Title</label>'
      + `<input id="tile-rename-input" type="text" data-testid="tile-rename-input" value="${this._esc(title)}" />`
      + '<button type="submit" class="btn btn-primary dd-manage-btn" data-testid="tile-rename-save">Save</button>'
      + '<button type="button" class="btn btn-secondary dd-manage-btn" data-testid="tile-rename-cancel">Cancel</button>'
      + '<p class="dd-manage-error" role="alert" data-testid="tile-rename-error" hidden></p>'
      + '</form>'
      + '<div class="dd-manage-confirm" data-testid="tile-remove-confirm" hidden>'
      + '<p class="dd-manage-confirm-text">Remove this tile from the dashboard?</p>'
      + '<button type="button" class="btn btn-danger dd-manage-btn" data-testid="tile-remove-confirm-btn">Confirm remove</button>'
      + '<button type="button" class="btn btn-secondary dd-manage-btn" data-testid="tile-remove-cancel">Cancel</button>'
      + '<p class="dd-manage-error" role="alert" data-testid="tile-remove-error" hidden></p>'
      + '</div>';
  },

  /**
   * The chart form's two lists from the tile's chart read, with the
   * tile's standing choice marked where a list offers it: Show holds
   * "Count of rows" (value `count`) first, then, in field order, a
   * "Sum of <name>" and an "Average of <name>" for every number field
   * that is neither a key nor withheld, valued `sum:<id>` and
   * `avg:<id>`; Group by holds "No grouping" (the empty value) first,
   * then every field a PII flag does not withhold, a date field read
   * "<name> (over time)". A list the tile's choice is not in starts
   * on its first entry. Every label is escaped text — a field's name
   * is hostile input until it is text. The read's withheld field
   * names, in field order, ride back for the note.
   *
   * Group by then holds, as an optgroup under each linked dataset's
   * name, that dataset's fields that are not withheld, read
   * "<dataset>: <name>" (a date field still "<name> (over time)")
   * and valued `link:<dataset id>:<field id>`, the two ids encoded
   * so a field id reused in another dataset cannot stand for the
   * tile dataset's field. A linked dataset with no loaded data
   * holds a single disabled "No data yet" option and no field. The
   * standing grouping marks its optgroup entry where the read
   * names the link or the dataset it came through, and its bare
   * field id where it is the tile dataset's own. Withheld linked
   * fields ride back for the note, named with their dataset.
   */
  _chartOptions(chart) {
    const c = (chart && typeof chart === 'object') ? chart : {};
    const aggregation = String(c.aggregation == null ? '' : c.aggregation).toLowerCase();
    const measureId = (c.measure_field_id === null || c.measure_field_id === undefined)
      ? '' : String(c.measure_field_id);
    const groupId = (c.group_by_field_id === null || c.group_by_field_id === undefined)
      ? '' : String(c.group_by_field_id);
    const groupLinkId = (c.group_by_link_id === null || c.group_by_link_id === undefined)
      ? '' : String(c.group_by_link_id);
    const groupDatasetId = ['group_by_dataset_id', 'group_by_link_dataset_id', 'linked_dataset_id']
      .map((key) => (c[key] === null || c[key] === undefined ? '' : String(c[key])))
      .find((value) => value !== '') || '';
    const parseField = (raw) => {
      if (!raw || typeof raw !== 'object') return null;
      const fid = (raw.id === null || raw.id === undefined) ? '' : String(raw.id);
      if (fid === '') return null;
      return {
        id: fid,
        name: String(raw.name == null ? '' : raw.name),
        kind: String(raw.kind == null ? '' : raw.kind),
        isKey: raw.is_key === true,
        withheld: raw.withheld === true,
      };
    };
    const rawFields = Array.isArray(c.fields) ? c.fields : [];
    const fields = [];
    for (const raw of rawFields) {
      const field = parseField(raw);
      if (field) fields.push(field);
    }
    const datasetName = (c.dataset && typeof c.dataset === 'object' && c.dataset.name !== null
      && c.dataset.name !== undefined) ? String(c.dataset.name) : '';
    const linkedValue = (identifier, fieldId) =>
      `link:${encodeURIComponent(identifier)}:${encodeURIComponent(fieldId)}`;
    const links = [];
    for (const raw of (Array.isArray(c.links) ? c.links : [])) {
      if (!raw || typeof raw !== 'object') continue;
      const dataset = raw.dataset;
      const linkedDataset = raw.linked_dataset;
      const datasetId = (dataset && typeof dataset === 'object' && dataset.id !== null
        && dataset.id !== undefined) ? String(dataset.id)
        : (linkedDataset && typeof linkedDataset === 'object' && linkedDataset.id !== null
          && linkedDataset.id !== undefined) ? String(linkedDataset.id)
        : (raw.dataset_id !== null && raw.dataset_id !== undefined) ? String(raw.dataset_id)
        : (raw.linked_dataset_id !== null && raw.linked_dataset_id !== undefined)
          ? String(raw.linked_dataset_id) : '';
      const nameFrom = (value) => (value !== null && value !== undefined && String(value) !== '')
        ? String(value) : '';
      const datasetFromDataset = dataset && typeof dataset === 'object'
        ? nameFrom(dataset.name) : (typeof dataset === 'string' ? nameFrom(dataset)
        : (linkedDataset && typeof linkedDataset === 'object' ? nameFrom(linkedDataset.name) : ''));
      const linkId = (raw.id === null || raw.id === undefined) ? '' : String(raw.id);
      const datasetNameForLink = datasetFromDataset
        || nameFrom(raw.dataset_name) || nameFrom(raw.name);
      const identifier = datasetId || linkId;
      if (datasetNameForLink === '' && identifier === '') continue;
      const hasData = (() => {
        if (typeof raw.loaded === 'boolean') return raw.loaded;
        if (typeof raw.has_data === 'boolean') return raw.has_data;
        if (typeof raw.hasData === 'boolean') return raw.hasData;
        if (typeof raw.has_rows === 'boolean') return raw.has_rows;
        if (dataset && typeof dataset === 'object') {
          if (typeof dataset.loaded === 'boolean') return dataset.loaded;
          if (typeof dataset.has_data === 'boolean') return dataset.has_data;
        }
        return true;
      })();
      const linkFields = [];
      for (const rawField of (Array.isArray(raw.fields) ? raw.fields : [])) {
        const field = parseField(rawField);
        if (field) linkFields.push(field);
      }
      links.push({ id: linkId, datasetId, identifier, name: datasetNameForLink, hasData, fields: linkFields });
    }
    const show = [{ label: 'Count of rows', value: 'count' }];
    for (const field of fields) {
      if (field.kind !== 'number' || field.isKey || field.withheld) continue;
      show.push({ label: `Sum of ${field.name}`, value: `sum:${field.id}` });
      show.push({ label: `Average of ${field.name}`, value: `avg:${field.id}` });
    }
    const group = [{ label: 'No grouping', value: '' }];
    for (const field of fields) {
      if (field.withheld) continue;
      group.push({
        label: field.kind === 'date' ? `${field.name} (over time)` : field.name,
        value: field.id,
        ...(datasetName !== '' ? { optgroup: datasetName } : {}),
      });
    }
    const withheld = fields.filter((field) => field.withheld).map((field) => field.name);
    for (const link of links) {
      for (const field of link.fields) {
        if (field.withheld) {
          withheld.push(link.name !== '' ? `${field.name} (${link.name})` : field.name);
        }
      }
      if (!link.hasData) {
        group.push({
          label: 'No data yet',
          value: `__no_data__${link.identifier ? ':' + encodeURIComponent(link.identifier) : ''}`,
          disabled: true,
          ...(link.name !== '' ? { optgroup: link.name } : {}),
        });
        continue;
      }
      for (const field of link.fields) {
        if (field.withheld) continue;
        if (link.identifier === '') continue;
        const baseLabel = field.kind === 'date' ? `${field.name} (over time)` : field.name;
        group.push({
          label: link.name !== '' ? `${link.name}: ${baseLabel}` : baseLabel,
          value: linkedValue(link.identifier, field.id),
          ...(link.name !== '' ? { optgroup: link.name } : {}),
        });
      }
    }
    // The tile's standing choice in the lists' own values: `count`, or
     // the aggregation with its measure's id, and the grouping's id —
     // the empty grouping is "No grouping", the list's first entry.
    const showWanted = (aggregation === 'count') ? 'count'
      : (aggregation === 'sum' || aggregation === 'avg') ? `${aggregation}:${measureId}`
      : null;
    let groupWanted = null;
    if (groupId !== '') {
      if (groupLinkId !== '' || groupDatasetId !== '') {
        const matched = links.find((link) => groupLinkId !== '' && link.id !== '' && link.id === groupLinkId)
          || links.find((link) => groupDatasetId !== '' && link.datasetId !== '' && link.datasetId === groupDatasetId);
        groupWanted = (matched && matched.identifier !== '')
          ? linkedValue(matched.identifier, groupId) : null;
      } else {
        groupWanted = groupId;
      }
    }
    const mark = (list, wanted) => {
      let marked = false;
      for (const option of list) {
        if (wanted !== null && !marked && option.value === wanted) {
          option.selected = true;
          marked = true;
        }
      }
      if (!marked) list[0].selected = true;
    };
    mark(show, showWanted);
    mark(group, groupWanted);
    return {
      show,
      group,
      withheld,
      links: links.map((link) => ({ id: link.id, datasetId: link.datasetId })),
    };
  },

  /**
   * Wire the admin's controls the render left in the fresh body — the
   * body is rebuilt for every item, so the listeners bind here, to the
   * item the pane shows now.
   */
  _bindManageControls(id) {
    const body = document.getElementById('drilldown-body');
    const chartForm = body.querySelector('[data-testid="tile-chart-form"]');
    if (chartForm) this._bindChart(id, body, chartForm);
    const renameForm = body.querySelector('[data-testid="tile-rename-form"]');
    if (renameForm) this._bindRename(id, body, renameForm);
    const removeConfirm = body.querySelector('[data-testid="tile-remove-confirm"]');
    if (removeConfirm) this._bindRemove(id, body, removeConfirm);
  },

  /**
   * The chart flow: the Change chart button reads the tile's chart at
   * every press — the button stands disabled while the read is out,
   * and an answer the pane has moved on from is dropped — and opens
   * the form on the answer: the lists filled, the title field reading
   * the pane's heading, the note naming the fields an active PII flag
   * leaves out where there are any, Save enabled and the focus on
   * Show. A failed read opens the form with empty lists, the note
   * hidden and Save disabled, its message in the error line and the
   * focus on Cancel. A submit of a blank title shows its fixed
   * sentence and sends nothing; otherwise the Show value split at its
   * first colon — `count` sends no measure — and the grouping, empty
   * for no grouping, PUT the choice with the title; a linked
   * grouping sends its field id with the dataset the read offered
   * for it, and the link where the read offers one, resolved from
   * the pair its value carries. A refused PUT
   * shows the server's message and keeps the choice where the pane
   * still shows the item; a success hides the form there and re-reads
   * the pane in place with the focus back on Change chart, and it
   * reloads the dashboards and toasts wherever the pane stands by
   * then, as a saved rename does. Closing the form —
   * by its Cancel or by an Escape in it, which stops there so the
   * pane stays open — hands the focus back to the pane's Change chart
   * button and sends nothing.
   */
  _bindChart(id, body, form) {
    const showSelect = form.querySelector('[data-testid="tile-chart-show"]');
    const groupSelect = form.querySelector('[data-testid="tile-chart-group"]');
    const titleInput = form.querySelector('[data-testid="tile-chart-title"]');
    const note = form.querySelector('[data-testid="tile-chart-withheld"]');
    const saveBtn = form.querySelector('[data-testid="tile-chart-save"]');
    const cancelBtn = form.querySelector('[data-testid="tile-chart-cancel"]');
    const error = form.querySelector('[data-testid="tile-chart-error"]');
    const chartBtn = body.querySelector('[data-testid="drilldown-chart-tile"]');
    const showError = (message) => { error.textContent = message; error.hidden = false; };
    const clearError = () => { error.textContent = ''; error.hidden = true; };
    const closeForm = () => {
      clearError();
      form.hidden = true;
      chartBtn.focus();
    };

    let chartLinks = [];
    const renderOptions = (list) => list.map((option) =>
      `<option value="${this._esc(option.value)}"${option.selected ? ' selected' : ''}>${this._esc(option.label)}</option>`
    ).join('');
    const renderGroupOptions = (list) => {
      let html = '';
      let openGroup = null;
      const closeGroup = () => { if (openGroup !== null) { html += '</optgroup>'; openGroup = null; } };
      for (const option of list) {
        const group = (option.optgroup === null || option.optgroup === undefined) ? '' : String(option.optgroup);
        if (group !== openGroup) {
          closeGroup();
          if (group !== '') {
            html += `<optgroup label="${this._esc(group)}">`;
            openGroup = group;
          }
        }
        html += `<option value="${this._esc(option.value)}"${option.selected ? ' selected' : ''}${option.disabled ? ' disabled' : ''}>${this._esc(option.label)}</option>`;
      }
      closeGroup();
      return html;
    };

    chartBtn.addEventListener('click', async () => {
      chartBtn.disabled = true;
      clearError();
      // The pane's sequence at the press: an answer it no longer stands
      // on — a newer read, or a move to another item — changes nothing.
      const seq = this._seq;
      const res = await ApiClient.get(`/dashboard-items/${encodeURIComponent(id)}/chart`);
      chartBtn.disabled = false;
      if (seq !== this._seq) return;
      form.hidden = false;
      if (!res.ok) {
        showSelect.innerHTML = '';
        groupSelect.innerHTML = '';
        chartLinks = [];
        note.textContent = '';
        note.hidden = true;
        saveBtn.disabled = true;
        showError(res.error || 'Request failed');
        cancelBtn.focus();
        return;
      }
      const options = this._chartOptions(res.data);
      chartLinks = Array.isArray(options.links) ? options.links : [];
      showSelect.innerHTML = renderOptions(options.show);
      groupSelect.innerHTML = renderGroupOptions(options.group);
      const heading = body.querySelector('h3');
      titleInput.value = heading ? heading.textContent : '';
      if (options.withheld.length > 0) {
        note.textContent = `Left out for an active PII flag: ${options.withheld.join(', ')}.`;
        note.hidden = false;
      } else {
        note.textContent = '';
        note.hidden = true;
      }
      saveBtn.disabled = false;
      showSelect.focus();
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = String(titleInput.value).trim();
      if (title === '') {
        showError('Title is required.');
        return;
      }
      clearError();
      const showValue = String(showSelect.value);
      const colon = showValue.indexOf(':');
      const measure = colon === -1 ? '' : showValue.slice(colon + 1);
      const groupValue = String(groupSelect.value);
      let groupByFieldId = null;
      let groupByLinkId = null;
      let groupByDatasetId = null;
      if (groupValue !== '' && !groupValue.startsWith('__no_data__')) {
        if (groupValue.startsWith('link:')) {
          const rest = groupValue.slice('link:'.length);
          const split = rest.indexOf(':');
          if (split !== -1) {
            const decode = (part) => { try { return decodeURIComponent(part); } catch (err) { return part; } };
            const identifier = decode(rest.slice(0, split));
            groupByFieldId = decode(rest.slice(split + 1));
            const link = chartLinks.find((entry) =>
              (entry.datasetId !== '' && entry.datasetId === identifier)
              || (entry.id !== '' && entry.id === identifier));
            if (link) {
              if (link.id !== '') groupByLinkId = link.id;
              if (link.datasetId !== '') groupByDatasetId = link.datasetId;
            }
          }
        } else {
          groupByFieldId = groupValue;
        }
      }
      const seq = this._seq;
      const payload = {
        aggregation: colon === -1 ? showValue : showValue.slice(0, colon),
        measure_field_id: measure === '' ? null : measure,
        group_by_field_id: groupByFieldId,
        title,
      };
      if (groupByLinkId !== null) payload.group_by_link_id = groupByLinkId;
      if (groupByDatasetId !== null) payload.group_by_dataset_id = groupByDatasetId;
      const res = await ApiClient.put(`/dashboard-items/${encodeURIComponent(id)}/chart`, payload);
      if (!res.ok) {
        // The pane may have moved on while the PUT was out: the error
        // stands only where its form still does.
        if (seq !== this._seq) return;
        showError(res.error || 'Request failed');
        return;
      }
      if (seq === this._seq) {
        form.hidden = true;
        this.open(id, { inPlace: true, focus: 'drilldown-chart-tile' });
      }
      // The change stands on the server either way: the grid is read
      // again, and the change toasts, also where the pane has moved on.
      if (typeof Warehouse !== 'undefined') {
        if (typeof Warehouse.loadDashboards === 'function') Warehouse.loadDashboards();
        if (typeof Warehouse._toast === 'function') Warehouse._toast('Chart changed.');
      }
    });

    cancelBtn.addEventListener('click', closeForm);

    form.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      closeForm();
    });
  },

  /**
   * The rename flow: the Rename button opens the prefilled form; a
   * submit of a non-blank title PUTs it, and the success updates the
   * pane's heading as text, reloads the dashboards and toasts. A blank
   * title shows its fixed sentence and sends nothing; a refused PUT
   * shows the server's message and keeps what the admin typed. Closing
   * the form — by its Cancel, by an Escape in it, or by a saved title
   * — hands the focus back to the pane's Rename button and sends
   * nothing; the pane's own Escape, the document's, never sees the
   * form's.
   */
  _bindRename(id, body, form) {
    const seq = this._seq;
    const input = form.querySelector('[data-testid="tile-rename-input"]');
    const error = form.querySelector('[data-testid="tile-rename-error"]');
    const renameBtn = body.querySelector('[data-testid="drilldown-rename-tile"]');
    const show = (message) => { error.textContent = message; error.hidden = false; };
    const clear = () => { error.textContent = ''; error.hidden = true; };
    const closeForm = () => {
      clear();
      form.hidden = true;
      renameBtn.focus();
    };

    renameBtn.addEventListener('click', () => {
      clear();
      form.hidden = false;
      input.focus();
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = String(input.value).trim();
      if (title === '') {
        show('Title is required.');
        return;
      }
      clear();
      const res = await ApiClient.put(`/dashboard-items/${encodeURIComponent(id)}`, { title });
      if (!res.ok) {
        // The pane may have moved on while the PUT was out: the error
        // stands only where its form still does.
        if (seq !== this._seq) return;
        show(res.error || 'Request failed');
        return;
      }
      if (seq === this._seq) {
        const heading = body.querySelector('h3');
        if (heading) heading.textContent = title;
        closeForm();
      }
      if (typeof Warehouse !== 'undefined') {
        if (typeof Warehouse.loadDashboards === 'function') Warehouse.loadDashboards();
        if (typeof Warehouse._toast === 'function') Warehouse._toast('Tile renamed.');
      }
    });

    form.querySelector('[data-testid="tile-rename-cancel"]').addEventListener('click', closeForm);

    form.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      closeForm();
    });
  },

  /**
   * The remove flow: the Remove button opens the confirmation; its
   * confirm DELETEs the item, and the success closes the pane — the
   * focus does not go back to a title that is about to leave the grid
   * — toasts, reloads the dashboards, and once the grid stands hands
   * the focus to the title of the tile that takes the removed one's
   * place on its dashboard — the next, or the one before where it
   * stood last — or to the dashboard's link into the suggestions tool
   * where no tile is left, moving it only where it stands nowhere.
   * A refused DELETE shows the server's message and keeps the pane
   * open. Closing the confirmation — by its Cancel or by an Escape in
   * it — hands the focus back to the pane's Remove button, deletes
   * nothing and leaves the pane open.
   */
  _bindRemove(id, body, confirm) {
    const seq = this._seq;
    const error = confirm.querySelector('[data-testid="tile-remove-error"]');
    const confirmBtn = confirm.querySelector('[data-testid="tile-remove-confirm-btn"]');
    const removeBtn = body.querySelector('[data-testid="drilldown-remove-tile"]');
    const closeConfirm = () => {
      error.textContent = '';
      error.hidden = true;
      confirm.hidden = true;
    };
    const dismissConfirm = () => {
      closeConfirm();
      removeBtn.focus();
    };

    body.querySelector('[data-testid="drilldown-remove-tile"]').addEventListener('click', () => {
      closeConfirm();
      confirm.hidden = false;
      confirmBtn.focus();
    });

    confirmBtn.addEventListener('click', async () => {
      const res = await ApiClient.delete(`/dashboard-items/${encodeURIComponent(id)}`);
      if (!res.ok) {
        // The pane may have moved on while the DELETE was out: its
        // error stands only where its confirmation still does.
        if (seq !== this._seq) return;
        error.textContent = res.error || 'Request failed';
        error.hidden = false;
        return;
      }
      if (seq === this._seq) {
        this.close({ restoreFocus: false });
      }
      if (typeof Warehouse !== 'undefined') {
        if (typeof Warehouse._toast === 'function') Warehouse._toast('Tile removed.');
        // The removed tile's place on its dashboard, taken before the
        // redraw: the tile that stands in it is the next, or the one
        // before where the removed one stood last.
        const grid = document.getElementById('dashboards');
        const tiles = grid ? Array.from(grid.querySelectorAll('.wh-item')) : [];
        const tileEl = tiles.find((t) => t.getAttribute('data-id') === String(id));
        const card = tileEl ? tileEl.closest('.dashboard-card') : null;
        const cardId = card ? (card.getAttribute('data-id') || '') : '';
        const inCard = card ? Array.from(card.querySelectorAll('.wh-items .wh-item')) : [];
        const index = Math.max(0, inCard.indexOf(tileEl));
        if (typeof Warehouse.loadDashboards === 'function') await Warehouse.loadDashboards();
        if (!cardId) return;
        // The focus moves only where it stands nowhere: a user who has
        // gone on to another control stays there.
        if (document.activeElement !== document.body) return;
        let freshCard = null;
        for (const c of document.querySelectorAll('[data-testid="dashboard"]')) {
          if (c.getAttribute('data-id') === cardId) { freshCard = c; break; }
        }
        if (!freshCard) return;
        const freshTiles = Array.from(freshCard.querySelectorAll('.wh-items .wh-item'));
        let target = null;
        if (freshTiles.length) {
          const take = freshTiles[Math.min(index, freshTiles.length - 1)];
          target = take ? take.querySelector('.wh-title') : null;
        } else {
          target = freshCard.querySelector('[data-testid="dashboard-items-start"]');
        }
        if (target) target.focus();
      }
    });

    confirm.querySelector('[data-testid="tile-remove-cancel"]').addEventListener('click', dismissConfirm);

    confirm.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      dismissConfirm();
    });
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

  /** The title the grid's tile shows for the item: the pane's heading
   * stands on it while the item's data is out or failed, where the read
   * carries no title of its own. */
  _titleFromGrid(id) {
    const grid = document.getElementById('dashboards');
    if (!grid) return '';
    for (const tile of grid.querySelectorAll('.wh-item')) {
      if (tile.getAttribute('data-id') !== String(id)) continue;
      const title = tile.querySelector('.wh-title');
      return title ? title.textContent : '';
    }
    return '';
  },

  init() {
    const panel = document.getElementById('drilldown');
    if (!panel) return;

    const grid = document.getElementById('dashboards');
    // A click anywhere in a tile opens it — the tile's title button
    // (Enter and Space among the rest, as the click they fire) and the
    // chart. The arrange mode (js/arrange.js) answers first, its own
    // controls stopping their clicks before they reach here: a tile of
    // the dashboard it holds opens nothing, the mode owning the grid,
    // and a tile of another dashboard opens nothing where the mode
    // refuses.
    grid.addEventListener('click', (e) => {
      const item = e.target.closest('.wh-item');
      if (!item) return;
      if (typeof Arrange !== 'undefined' && Arrange.modeHolds(item)) return;
      if (typeof Arrange !== 'undefined' && Arrange.refuses()) return;
      const id = item.getAttribute('data-id');
      this.open(id);
    });

    // A grid (re)render replaces the tile nodes (deeplink open racing the
    // initial render, a refresh): re-mark the open tile once the fresh DOM
    // is in place. Attribute changes do not retrigger the observer.
    const observer = new MutationObserver(() => {
      if (this._currentId !== null && !panel.hidden) {
        this._markCurrent(this._currentId);
      }
    });
    observer.observe(grid, { childList: true, subtree: true });

    document.getElementById('drilldown-close').addEventListener('click', () => {
      this.close();
    });

    // The period bar's window or compare change re-reads the open item
    // in place, so the pane stands on the same window as the tiles it
    // backs where the press left the focus and the scroll.
    if (typeof Period !== 'undefined' && typeof Period.onChange === 'function') {
      Period.onChange(() => {
        if (this._currentId !== null && !document.getElementById('drilldown').hidden) {
          this.open(this._currentId, { inPlace: true });
        }
      });
    }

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

  /**
   * Open the pane on an item's data read: the skeleton stands while the
   * read is out, and the answer — or its failure — rebuilds the body
   * for the item. `inPlace` re-reads the item the pane already shows,
   * so the panel's place, the focus and the scroll stay where the
   * press left them instead of standing the pane up from a tile's
   * press. `focus`, a test id, hands the focus to the control it names
   * once the read's answer has rebuilt the body — data or the error
   * state — so a saved change can return it to the control that
   * triggered the re-read.
   */
  open(id, options = {}) {
    const { inPlace = false, focus = null } = options;
    const panel = document.getElementById('drilldown');
    const body = document.getElementById('drilldown-body');
    if (!inPlace) panel.hidden = false;
    this._currentId = String(id);
    this._seq += 1;
    const seq = this._seq;
    this._markCurrent(id);
    body.setAttribute('aria-busy', 'true');
    body.innerHTML = this._loadingSkeleton();
    // A tile's click takes the focus into the pane, so the Escape and
    // the close action find it there, and stands the pane up from its
    // top: on a narrow screen the pane stacks under the grid and the
    // page scrolls to it, on a wide one it stands beside the grid and
    // nothing moves. A period change re-reads the pane in place: the
    // focus and the scroll stay where the press left them.
    if (!inPlace) {
      panel.focus();
      this._toView(panel);
    }

    // The read stands on the period bar's window: the bar's query form,
    // empty while the window is "All time".
    const qs = (typeof Period !== 'undefined' && typeof Period.queryString === 'function')
      ? Period.queryString()
      : '';
    ApiClient.get(`/dashboard-items/${encodeURIComponent(id)}/data${qs}`)
      .then((res) => {
        // A later open() or close() superseded this request: its response must
        // neither overwrite the pane's content for another item nor touch the
        // pane's state after it was closed.
        if (seq !== this._seq) return;
        body.removeAttribute('aria-busy');
        if (!res.ok) {
          this._fail(res.error || 'Request failed', id);
          this._focusAfter(body, focus);
          if (!inPlace) this._toView(panel);
          return;
        }
        body.innerHTML = this.renderDetail(res.data);
        // The pane's body is rebuilt for every item, so the control's
        // listener is bound to the fresh node here, with the answer it
        // saves: the data of the item the pane shows.
        const exportBtn = body.querySelector('[data-testid="drilldown-export-csv"]');
        if (exportBtn) {
          exportBtn.addEventListener('click', () => this._exportCsv(res.data));
        }
        this._bindManageControls(id);
        this._focusAfter(body, focus);
        if (!inPlace) this._toView(panel);
      })
      .catch((err) => {
        if (seq !== this._seq) return;
        body.removeAttribute('aria-busy');
        this._fail(err.message || 'Unknown error', id);
        this._focusAfter(body, focus);
        if (!inPlace) this._toView(panel);
      });
  },

  /** The focus after a re-read: once the read's answer has rebuilt the
   * body, the control the caller named by its test id takes the focus
   * where it stands, data or the error state. */
  _focusAfter(body, testId) {
    if (testId === null || testId === undefined || String(testId) === '') return;
    const el = body.querySelector(`[data-testid="${String(testId).replace(/["\\]/g, '')}"]`);
    if (el) el.focus();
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
   * the close is the one the arrange mode triggers (js/arrange.js), which
   * takes the focus with it ({ restoreFocus: false }) and never sends it to
   * a title.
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
