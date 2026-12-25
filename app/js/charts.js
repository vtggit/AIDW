'use strict';

const Charts = {
  _esc(str) {
    return HtmlEscape.text(str);
  },

  /** A figure stands with thousands separators: whole from 1,000 up,
   * with at most two decimals below.  A value under 0.1, above or below
   * zero, stands with two digits in at most four decimals — 0.0562 reads
   * 0.056, 0.0012 reads 0.0012, -0.0312 reads -0.031; the server sends no
   * more than four decimals.  A value nearer to zero than 0.00005 reads
   * 0, without a sign.  From 0.1 on nothing changes. */
  _fmt(n) {
    if (n === null || n === undefined || isNaN(Number(n))) return '0';
    const num = Number(n);
    if (num !== 0 && Math.abs(num) < 0.1) {
      if (Math.abs(num) < 0.00005) return '0';
      return Number(num.toPrecision(2)).toLocaleString('en-US', { maximumFractionDigits: 4 });
    }
    if (Math.abs(num) >= 1000) return Math.round(num).toLocaleString('en-US');
    if (Number.isInteger(num)) return num.toLocaleString('en-US');
    return Number(num.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 });
  },

  /** Coerce a point's value to a finite number; null, missing, boolean,
   * object or non-numeric reads null — a gap to draw nothing for. */
  _num(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
    return null;
  },

  /** The value axis of a line chart: at most five ticks, evenly spaced at
   * a step of 1, 2, 2.5 or 5 times a power of ten, the steps running down
   * to 0.0001, so a series under 0.1 keeps its bottom tick at 0 —
   * 0.0012, 0.0019 and 0.0014 stand on 0.002, 0.0015, 0.001, 0.0005, 0 —
   * taking in zero and every value; whole values get whole ticks.
   * Ticks run highest first. */
  _lineTicks(values) {
    let hi = 0;
    let lo = 0;
    for (const v of values) {
      if (v > hi) hi = v;
      if (v < lo) lo = v;
    }
    const whole = values.every((v) => Number.isInteger(v));
    for (let exp = -4; exp <= 21; exp++) {
      const p = Math.pow(10, exp);
      for (const m of [1, 2, 2.5, 5]) {
        const s = m * p;
        if (whole && !Number.isInteger(s)) continue;
        const kTop = Math.ceil(hi / s - 1e-9);
        const kBot = Math.floor(lo / s + 1e-9);
        if (kTop - kBot + 1 <= 5) {
          const ticks = [];
          for (let k = kTop; k >= kBot; k--) {
            ticks.push(Number((k * s).toPrecision(12)));
          }
          return { ticks, top: ticks[0], bottom: ticks[ticks.length - 1] };
        }
      }
    }
    return { ticks: [hi, lo].sort((a, b) => b - a), top: hi, bottom: lo };
  },

  /** The texts of a line chart's value axis: while every tick, as
   * Charts._fmt writes it, has at most seven characters, the texts are
   * those — 100,000, 75,000, 50,000; otherwise every tick stands in the
   * short form of Intl.NumberFormat's compact notation — 1.5M, 1M, 500K,
   * 0.  One scale never mixes the two, and only the scale is short: a
   * point's own title, the accessible name, the bars' figures and the
   * table in the detail pane stay in full. */
  _tickTexts(ticks) {
    const nums = (Array.isArray(ticks) ? ticks : []).map((t) => {
      const n = Number(t);
      return Number.isFinite(n) ? n : 0;
    });
    const full = nums.map((n) => this._fmt(n));
    if (full.every((s) => s.length <= 7)) return full;
    const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
    return nums.map((n) => compact.format(n));
  },

  _footer(meta) {
    const parts = [];
    if (meta.total_rows !== undefined && meta.total_rows !== null) {
      parts.push(`${this._fmt(meta.total_rows)} rows`);
    }
    if (meta.refreshed_at) {
      parts.push(`refreshed ${this._esc(String(meta.refreshed_at))}`);
    }
    return parts.join(' \u00b7 ');
  },

  /** What an item's figures are, in words: `Rows` for a count,
   * `Sum of <measure>` for a sum, `Average <measure>` for an average —
   * a sum or an average without a measure name stands bare, `Sum` or
   * `Average` — and the generic label `Value` for any other
   * aggregation. */
  measure(d) {
    const a = (d && typeof d === 'object') ? d : {};
    const agg = String(a.aggregation == null ? '' : a.aggregation).toLowerCase();
    const measure = a.measure === null || a.measure === undefined ? '' : String(a.measure).trim();
    if (agg === 'count') return 'Rows';
    if (agg === 'sum') return measure !== '' ? `Sum of ${measure}` : 'Sum';
    if (agg === 'avg') return measure !== '' ? `Average ${measure}` : 'Average';
    return 'Value';
  },

  /**
   * The sentence a tile or a pane shows for an answer that holds no
   * point to draw: over ingested rows (`source` "landed"),
   * "No values to show." when the read lists rows (`total_rows` above
   * 0) — the rows stand behind no figure — "No rows in this period."
   * where the read stands on a window (`period`), and "No rows to
   * show." where it does not.  Every other answer holds no sentence
   * (null): the tile keeps its standing note, the pane its own.
   */
  emptyNote(d) {
    const a = (d && typeof d === 'object') ? d : {};
    if (a.source !== 'landed') return null;
    const total = Number(a.total_rows);
    if (Number.isFinite(total) && total > 0) return 'No values to show.';
    return (a.period !== null && a.period !== undefined)
      ? 'No rows in this period.'
      : 'No rows to show.';
  },

  /**
   * One /data answer's caption, as its parts in order: what the figures
   * are, which rows they cover, the window the rows stand on, and how
   * fresh they are.  The parts are plain strings, put in as text by
   * the caller.
   *
   * What the figures are: the measure in words (Charts.measure), and
   * for a chart ` by ` its axis: the answer's `grain` when it has one
   * (the periods a temporal axis is folded into), the dimension's name
   * when it does not, and nothing for a single figure.
   *
   * A chart grouped by a field of a linked dataset names that dataset
   * in the first part — `by <dimension> (<dataset>)` where there is no
   * grain — and, right after it, states how many rows the answer
   * reports had no match in that dataset, even when that number is
   * 0. The number is the answer's own, never counted from the series.
   *
   * The currencies a sum or an average is stated in: when the
   * answer's `currencies` lists one currency and no entry without
   * one, the first part says it behind the measure, before the
   * axis — `Sum of Amount in EUR by Country`.  Any other list with
   * at least one currency gives a part of its own, after the first
   * one: `adds` for a sum, `averages` for an average, then the
   * number of currencies when there are several, the first four of
   * them in the list's order with their values as Charts._fmt
   * writes them, `and N more` when there are more than four, and
   * the value without a currency when there is one.  A count, a
   * list naming no currency, an empty list, or no list at all
   * leaves the caption as it stands.  The entries are shown as
   * listed, duplicates included.
   *
   * Which rows they cover: the `total_rows` of the rows when they are
   * ingested (`source` "landed"), a sample of the `sample_size`
   * otherwise; the `undated_rows` without a date when there are any;
   * and `, not a total` when a count or a sum stands over a sample.
   * A single figure that counts ingested rows leaves the part out,
   * since its figure is that number, and a landed answer without a
   * `total_rows` leaves it out rather than fall back to the sample
   * wording.
   *
   * The window the rows stand on: `not limited to the period: no
   * date field` when the answer's `period` is null — the read asked
   * for a window the data's fields cannot filter on — and nothing
   * when the window was applied (a `period` object) or never asked
   * for (no key).
   *
   * A details answer (`columns` is a list) captions differently:
   * its first part is `Newest rows by <sorted_by>` when
   * `sorted_by` names one, `Rows loaded last` for loaded rows
   * without one, and `Rows` for the live sample — loaded exactly
   * when `source` is `landed`, any other value being the live
   * sample.  A non-empty `withheld_columns` adds a part right
   * before the freshness part: `left out, flagged as personal
   * data: ` followed by the names, joined by `, `.  The rows, window,
   * freshness and last-load parts stand as for other answers.
   *
   * How fresh they are: `refreshed <stamp>` for ingested rows with a
   * `refreshed_at`, the stamp as TimeFormat.stamp writes it.
   *
   * The last load, last and after the freshness part, for ingested
   * rows with a `last_load`: `last load failed <stamp>` when its
   * `status` is `failed`, the stamp being its `finished_at` as
   * TimeFormat.stamp writes it, or `last load failed` without one;
   * otherwise `more rows to load` when its `capped` is true; and
   * nothing when the load read to the end, when `last_load` is null
   * or absent, or for an answer that is not ingested rows.
   */
  /** The linked grouping of an answer, as its dataset's name and the
   * number of rows the answer reports had no match there. `present`
   * is false unless the answer carries a linked grouping; the name
   * is '' where the answer names no dataset and the count is null
   * where it reports none, so a caption invents neither. */
  _linked(a) {
    const info = { present: false, dataset: '', count: null };
    const countKeys = ['unlinked_rows', 'unmatched_rows', 'unlinked_count', 'unmatched_count', 'unmatched', 'unlinked'];
    const readCount = (src) => {
      if (!src || typeof src !== 'object') return null;
      for (const key of countKeys) {
        const value = src[key];
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
      }
      return null;
    };
    const readDataset = (src) => {
      if (!src || typeof src !== 'object') return '';
      const dataset = src.dataset;
      if (typeof dataset === 'string' && dataset.trim() !== '') return dataset.trim();
      if (dataset && typeof dataset === 'object' && dataset.name !== null && dataset.name !== undefined && String(dataset.name).trim() !== '') return String(dataset.name).trim();
      for (const key of ['dataset_name', 'datasetName']) {
        if (src[key] !== null && src[key] !== undefined && String(src[key]).trim() !== '') return String(src[key]).trim();
      }
      const linkedDataset = src.linked_dataset;
      if (typeof linkedDataset === 'string' && linkedDataset.trim() !== '') return linkedDataset.trim();
      if (linkedDataset && typeof linkedDataset === 'object' && linkedDataset.name !== null && linkedDataset.name !== undefined && String(linkedDataset.name).trim() !== '') return String(linkedDataset.name).trim();
      return '';
    };
    const linked = a.linked;
    if (linked && typeof linked === 'object') {
      info.present = true;
      info.dataset = readDataset(linked);
      info.count = readCount(linked);
    } else if (typeof linked === 'string' && linked.trim() !== '') {
      info.present = true;
      info.dataset = linked.trim();
    }
    if (!info.present && a.linked_dataset && typeof a.linked_dataset === 'object') {
      info.present = true;
      info.dataset = readDataset(a.linked_dataset);
      info.count = readCount(a.linked_dataset);
    }
    if (!info.present && typeof a.linked_dataset === 'string' && a.linked_dataset.trim() !== '') {
      info.present = true;
      info.dataset = a.linked_dataset.trim();
    }
    if (!info.present) {
      const groupLink = a.group_by_link;
      if (groupLink && typeof groupLink === 'object') {
        info.present = true;
        info.dataset = readDataset(groupLink);
        info.count = readCount(groupLink);
      }
    }
    if (info.count === null) {
      const topCount = readCount(a);
      if (topCount !== null) info.count = topCount;
    }
    if (info.count !== null) info.present = true;
    if (info.present && info.dataset === '') {
      info.dataset = readDataset(a);
      if (info.dataset === '' && linked && typeof linked === 'object' && linked.name !== null && linked.name !== undefined && String(linked.name).trim() !== '') {
        info.dataset = String(linked.name).trim();
      }
    }
    return info;
  },

  caption(d) {
    const a = (d && typeof d === 'object') ? d : {};
    const agg = String(a.aggregation == null ? '' : a.aggregation).toLowerCase();
    const landed = a.source === 'landed';
    const details = Array.isArray(a.columns);

    let what = Charts.measure(a);
    // The answer's currencies, as listed: the named ones and the
    // values of the entries that name none.  Only a sum or an
    // average reads them; every other aggregation leaves the
    // caption as it stands.
    const named = [];
    const unnamed = [];
    if (agg === 'sum' || agg === 'avg') {
      const entries = Array.isArray(a.currencies) ? a.currencies : [];
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const code = entry.currency === null || entry.currency === undefined
          ? '' : String(entry.currency).trim();
        if (code === '') unnamed.push(entry.value);
        else named.push({ code, value: entry.value });
      }
    }
    let currencyPart = null;
    if (named.length === 1 && unnamed.length === 0) {
      what += ` in ${named[0].code}`;
    } else if (named.length > 0) {
      const verb = agg === 'avg' ? 'averages' : 'adds';
      const shown = named.slice(0, 4)
        .map((e) => `${e.code} ${Charts._fmt(e.value)}`).join(', ');
      currencyPart = named.length > 1
        ? `${verb} ${named.length} currencies: ${shown}`
        : `${verb} ${shown}`;
      if (named.length > 4) currencyPart += `, and ${named.length - 4} more`;
      for (const value of unnamed) {
        currencyPart += `, ${Charts._fmt(value)} without a currency`;
      }
    }
    const grain = a.grain === null || a.grain === undefined ? '' : String(a.grain);
    const dimension = a.dimension === null || a.dimension === undefined ? '' : String(a.dimension);
    const axis = grain !== '' ? grain : dimension;
    const linked = this._linked(a);
    const axisLabel = (linked.present && linked.dataset !== '' && grain === '' && axis !== '')
      ? `${dimension} (${linked.dataset})` : axis;
    if (axisLabel !== '') what += ` by ${axisLabel}`;

    let parts;
    if (details) {
      const sortedBy = a.sorted_by === null || a.sorted_by === undefined
        ? '' : String(a.sorted_by).trim();
      parts = [sortedBy !== ''
        ? `Newest rows by ${sortedBy}`
        : (landed ? 'Rows loaded last' : 'Rows')];
    } else {
      parts = [what];
      if (linked.present && linked.count !== null) {
        const countText = `${Charts._fmt(linked.count)} ${linked.count === 1 ? 'row' : 'rows'} had no match`;
        parts.push(linked.dataset !== '' ? `${countText} in ${linked.dataset}` : countText);
      }
      if (currencyPart !== null) parts.push(currencyPart);
    }
    // A single figure — no axis — is the only count that leaves the
    // rows part out: its figure is that number.
    if (!(landed && agg === 'count' && axis === '')) {
      let rows;
      if (landed) {
        const total = Number(a.total_rows);
        rows = Number.isFinite(total) ? `${Charts._fmt(total)} rows` : null;
      } else {
        const sample = Number(a.sample_size);
        rows = `a sample of ${Charts._fmt(Number.isFinite(sample) ? sample : 0)} rows`;
      }
      if (rows !== null) {
        const undated = Number(a.undated_rows);
        if (Number.isFinite(undated) && undated > 0) rows += `, ${Charts._fmt(undated)} without a date`;
        if (!landed && (agg === 'count' || agg === 'sum')) rows += ', not a total';
        parts.push(rows);
      }
    }

    // A windowed read over data no date field can filter on answers a
    // null period: the rows stand on no window, and the part says so.
    if (a.period === null) {
      parts.push('not limited to the period: no date field');
    }

    if (details) {
      const withheld = (Array.isArray(a.withheld_columns) ? a.withheld_columns : [])
        .filter((v) => v !== null && v !== undefined && String(v).trim() !== '')
        .map((v) => String(v));
      if (withheld.length) {
        parts.push(`left out, flagged as personal data: ${withheld.join(', ')}`);
      }
    }

    const refreshed = a.refreshed_at;
    if (landed && refreshed !== null && refreshed !== undefined && String(refreshed).trim() !== '') {
      parts.push(`refreshed ${Charts._stamp(refreshed)}`);
    }

    if (landed && a.last_load !== null && a.last_load !== undefined && typeof a.last_load === 'object') {
      const load = a.last_load;
      if (String(load.status == null ? '' : load.status).toLowerCase() === 'failed') {
        const finished = load.finished_at;
        parts.push(finished !== null && finished !== undefined && String(finished).trim() !== ''
          ? `last load failed ${Charts._stamp(finished)}`
          : 'last load failed');
      } else if (load.capped === true) {
        parts.push('more rows to load');
      }
    }

    return parts;
  },

  /** A refreshed_at stamp as TimeFormat.stamp writes it, or the value's
   * own text on a page that loaded charts.js without time_format.js —
   * the caption must never throw over a missing formatter. */
  _stamp(value) {
    if (typeof TimeFormat !== 'undefined' && TimeFormat !== null && typeof TimeFormat.stamp === 'function') {
      return TimeFormat.stamp(value);
    }
    return String(value);
  },

  renderBar(series, meta, chartWidth, chartHeight) {
    const W = chartWidth !== undefined && chartWidth !== null ? Number(chartWidth) : 640;
    const H = chartHeight !== undefined && chartHeight !== null ? Number(chartHeight) : 360;
    const padTop = 50;
    const padRight = 20;
    const padBottom = 80;
    const padLeft = 70;
    const plotWidth = W - padLeft - padRight;
    const plotHeight = H - padTop - padBottom;

    let maxVal = 0;
    for (let i = 0; i < series.length; i++) {
      if (series[i][1] > maxVal) maxVal = series[i][1];
    }
    if (maxVal === 0) maxVal = 1;

    const yTicks = [0, maxVal * 0.33, maxVal * 0.67, maxVal];

    let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">`;

    if (meta.title) {
      svg += `<text x="${W / 2}" y="25" text-anchor="middle" font-size="16" font-weight="bold">${this._esc(meta.title)}</text>`;
    }

    for (let i = 0; i < yTicks.length; i++) {
      const val = yTicks[i];
      const y = padTop + plotHeight - (val / maxVal) * plotHeight;
      svg += `<line x1="${padLeft}" y1="${y}" x2="${W - padRight}" y2="${y}" stroke="#e0e0e0" stroke-width="1"/>`;
      svg += `<text x="${padLeft - 8}" y="${y + 4}" text-anchor="end" font-size="11">${this._fmt(val)}</text>`;
    }

    const barCount = series.length || 1;
    const gap = 8;
    const barW = Math.max(2, (plotWidth - gap * (barCount + 1)) / barCount);

    for (let i = 0; i < series.length; i++) {
      const label = String(series[i][0]);
      const value = Number(series[i][1]) || 0;
      const x = padLeft + gap + i * (barW + gap);
      const barH = (value / maxVal) * plotHeight;
      const y = padTop + plotHeight - barH;

      let fill = '#4a90d9';
      if (label === 'Other') {
        fill = '#b0b0b0';
      }

      svg += `<rect x="${x}" y="${y}" width="${barW}" height="${barH}" fill="${fill}">`;
      svg += `<title>${this._esc(label)}: ${this._fmt(value)}</title>`;
      svg += `</rect>`;

      const valY = Math.max(y - 4, padTop + 2);
      svg += `<text x="${x + barW / 2}" y="${valY}" text-anchor="middle" font-size="10">${this._fmt(value)}</text>`;

      const truncated = label.length > 12 ? label.slice(0, 12) : label;
      svg += `<text x="${x + barW / 2}" y="${padTop + plotHeight + 16}" text-anchor="middle" font-size="11">${this._esc(truncated)}</text>`;
    }

    const footer = this._footer(meta);
    if (footer) {
      svg += `<text x="${W / 2}" y="${H - 10}" text-anchor="middle" font-size="11" fill="#666">${this._esc(footer)}</text>`;
    }

    svg += `</svg>`;
    return svg;
  },

  /**
   * One line chart over {label, value} points in time order, evenly
   * spaced.  The drawing is an inline SVG without a viewBox — marks stand
   * in percentages of the plot, so the chart fills its width and nothing
   * scales; the value axis and the date labels are 12 px HTML.  A point
   * whose value is null, missing or no number is a gap: no dot, and no
   * line to it.
   */
  renderLine(points) {
    const pts = (Array.isArray(points) ? points : []).map((p) => {
      const src = (p && typeof p === 'object') ? p : {};
      const label = (src.label === null || src.label === undefined) ? '' : String(src.label);
      return { label, value: Charts._num(src.value) };
    });
    const values = pts.filter((p) => p.value !== null).map((p) => p.value);
    if (!values.length) return '';

    const { ticks, top, bottom } = Charts._lineTicks(values);
    const tickTexts = Charts._tickTexts(ticks);
    // The value axis column stands eight ch wide (charts.css), and a
    // tick stands 8 px from its right edge: a tick text of seven
    // characters or more would reach past the column's left edge, so
    // the column then stands as wide as the longest text plus that
    // offset, and the plot gives it the room.
    const maxTickChars = Math.max(...tickTexts.map((t) => t.length));
    const yCol = maxTickChars >= 7
      ? ` style="grid-template-columns: ${maxTickChars + 2}ch minmax(0, 1fr)"`
      : '';
    const n = pts.length;
    // The first point stands at the left edge of the plot, the last at the
    // right; a lone point stands at the centre.
    const xPct = (i) => (n === 1 ? 50 : (i / (n - 1)) * 100);
    const yPct = (v) => (top === bottom ? 0 : ((top - v) / (top - bottom)) * 100);
    const pct = (x) => `${Math.round(x * 1000) / 1000}%`;

    let marks = '';
    for (const t of ticks) {
      marks += `<line class="ch-grid-line" x1="0" y1="${pct(yPct(t))}" x2="100%" y2="${pct(yPct(t))}"></line>`;
    }

    for (let i = 0; i + 1 < n; i++) {
      if (pts[i].value === null || pts[i + 1].value === null) continue;
      marks += `<line class="ch-line-mark" x1="${pct(xPct(i))}" y1="${pct(yPct(pts[i].value))}" x2="${pct(xPct(i + 1))}" y2="${pct(yPct(pts[i + 1].value))}"></line>`;
    }

    for (let i = 0; i < n; i++) {
      if (pts[i].value === null) continue;
      const reached = (i > 0 && pts[i - 1].value !== null) || (i + 1 < n && pts[i + 1].value !== null);
      if (n > 12 && reached) continue;
      marks += `<circle class="wh-svg-dot" cx="${pct(xPct(i))}" cy="${pct(yPct(pts[i].value))}" r="3"></circle>`;
    }

    // A point's column: from the midpoint with its left neighbour (or the
    // left edge) to the midpoint with its right neighbour (or the right
    // edge); its title names the label and the figure, or the gap.
    for (let i = 0; i < n; i++) {
      const left = i === 0 ? 0 : (xPct(i - 1) + xPct(i)) / 2;
      const right = i + 1 === n ? 100 : (xPct(i) + xPct(i + 1)) / 2;
      const fig = pts[i].value === null ? 'no value' : Charts._fmt(pts[i].value);
      marks += `<rect class="ch-hit" x="${pct(left)}" y="0" width="${pct(right - left)}" height="100%"><title>${Charts._esc(pts[i].label)}: ${Charts._esc(fig)}</title></rect>`;
    }

    let highest = null;
    for (let i = 0; i < n; i++) {
      if (pts[i].value !== null && (highest === null || pts[i].value > pts[highest].value)) highest = i;
    }
    let latest = null;
    for (let i = n - 1; i >= 0; i--) {
      if (pts[i].value !== null) {
        latest = i;
        break;
      }
    }
    const name = `From ${pts[0].label} to ${pts[n - 1].label}: the highest is `
      + `${Charts._fmt(pts[highest].value)} (${pts[highest].label}), the latest `
      + `${Charts._fmt(pts[latest].value)} (${pts[latest].label}).`;

    const yTicks = ticks.map((t, i) =>
      `<span class="ch-y-tick" style="top:${pct(yPct(t))}">${Charts._esc(tickTexts[i])}</span>`).join('');

    let xLabs;
    if (n === 1) {
      xLabs = `<span class="ch-x-lab ch-x-solo" style="left:50%">${Charts._esc(pts[0].label)}</span>`;
    } else {
      xLabs = `<span class="ch-x-lab ch-x-first" style="left:0%">${Charts._esc(pts[0].label)}</span>`;
      // A series of five points or more, labels of at most 10 characters,
      // also gets its middle label; css drops it when too narrow for three.
      if (n >= 5 && pts.every((p) => p.label.length <= 10)) {
        const mid = Math.floor(n / 2);
        xLabs += `<span class="ch-x-lab ch-x-mid" style="left:${pct(xPct(mid))}">${Charts._esc(pts[mid].label)}</span>`;
      }
      xLabs += `<span class="ch-x-lab ch-x-last" style="right:0%">${Charts._esc(pts[n - 1].label)}</span>`;
    }

    return `<div class="ch-line"${yCol}>
  <div class="ch-line-y" data-testid="chart-y">${yTicks}</div>
  <div class="ch-line-plot"><svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${Charts._esc(name)}" data-testid="chart-svg">${marks}</svg></div>
  <div class="ch-line-x" data-testid="chart-x">${xLabs}</div>
</div>`;
  },

  /** One bar chart over {label, value} points, the largest first.  A row
   * for each of the first `limit` points: the name on the left, the bar,
   * the figure on the right.  The names are the dt and the figures the
   * dd of one dl; the bars are one inline svg beside the rows, without a
   * viewBox, one rect per row, each centred on its row.  A bar's length
   * is its figure's share of the range from the lowest value, or zero,
   * to the highest, and every bar stands on the same zero: a value below
   * zero runs to the left of it.  A value that is null, missing or no
   * number stands as 0: its row is kept, its figure reads 0, and its bar
   * has no length at the shared zero.  When there are more categories
   * than rows, a line under the chart says how many; `total` is the
   * number of categories, which can be more than the points given.  A
   * name is put in as text, never as HTML; the figures stand as in the
   * line chart.  The svg is hidden from assistive technology: the list
   * beside it says the same.
   */
  renderBars(points, limit, total) {
    const rows = (Array.isArray(points) ? points : []).map((p) => {
      const src = (p && typeof p === 'object') ? p : {};
      const label = (src.label === null || src.label === undefined) ? '' : String(src.label);
      const value = Charts._num(src.value);
      return { label, value: value === null ? 0 : value };
    });
    if (!rows.length) return '';
    rows.sort((a, b) => b.value - a.value);
    const lim = Number(limit);
    const n = Math.min(rows.length, Number.isFinite(lim) && lim >= 1 ? Math.floor(lim) : rows.length);
    const shown = rows.slice(0, n);
    let lo = 0;
    let hi = 0;
    for (const r of shown) {
      if (r.value < lo) lo = r.value;
      if (r.value > hi) hi = r.value;
    }
    const range = hi - lo;
    // The zero baseline, in percent of the bar area; every bar starts on
    // it, and a value below zero runs to the left of it.
    const zero = range > 0 ? ((0 - lo) / range) * 100 : 0;
    const rowPct = 100 / n;
    const barPct = rowPct * 0.6; // the bar stands 60 % of its row's height
    const pct = (x) => `${Math.round(x * 1000) / 1000}%`;

    let bars = '';
    let list = '';
    for (let i = 0; i < n; i += 1) {
      const v = shown[i].value;
      let x = zero;
      let w = 0;
      if (range > 0 && v !== 0) {
        if (v > 0) {
          w = (v / range) * 100;
        } else {
          x += (v / range) * 100;
          w = (-v / range) * 100;
        }
      }
      bars += `<rect class="ch-bar" data-testid="chart-bar" x="${pct(x)}" y="${pct(i * rowPct + (rowPct - barPct) / 2)}" width="${pct(w)}" height="${pct(barPct)}">`
        + `<title>${Charts._esc(shown[i].label)}: ${Charts._esc(Charts._fmt(v))}</title></rect>`;
      list += `<dt class="ch-bars-name" title="${Charts._esc(shown[i].label)}" style="grid-column: 1; grid-row: ${i + 1}">${Charts._esc(shown[i].label)}</dt>`
        + `<dd class="ch-bars-fig" style="grid-column: 3; grid-row: ${i + 1}">${Charts._esc(Charts._fmt(v))}</dd>`;
    }

    const t = Number(total);
    const leftN = Number.isFinite(t) && t > n ? Math.round(t - n) : 0;
    const left = leftN > 0
      ? `<div class="ch-bars-left" data-testid="chart-left" style="grid-column: 1 / -1; grid-row: ${n + 1}">and ${Charts._fmt(leftN)} more</div>`
      : '';

    return `<div class="ch-bars" data-testid="chart-bars">
  <svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" data-testid="chart-svg" style="grid-column: 2; grid-row: 1 / span ${n}">${bars}</svg>
  <dl class="ch-bars-dl">${list}</dl>
  ${left}
</div>`;
  },

  renderKpi(value, meta) {
    const W = 640;
    const H = 160;

    let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">`;

    svg += `<text x="${W / 2}" y="60" text-anchor="middle" font-size="48" font-weight="bold">${this._fmt(value)}</text>`;

    if (meta.measure_label) {
      svg += `<text x="${W / 2}" y="95" text-anchor="middle" font-size="16" fill="#666">${this._esc(meta.measure_label)}</text>`;
    }

    const footer = this._footer(meta);
    if (footer) {
      svg += `<text x="${W / 2}" y="${H - 15}" text-anchor="middle" font-size="11" fill="#888">${this._esc(footer)}</text>`;
    }

    svg += `</svg>`;
    return svg;
  },
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { Charts };
}
