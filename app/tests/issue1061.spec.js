'use strict';

// Proof for issue #1061 — the caption in words.  Charts.caption(d) takes
// an item's /data answer and answers its caption's parts, in order:
// what the figures are — `Rows` for a count, `Sum of Freight` for a sum,
// `Average Days` for an average, the generic label `Value` for any other
// aggregation, and a bare `Sum` or `Average` for a sum or an average
// without a measure name — with the axis the chart draws, ` by day` the
// answer's grain when it has one and ` by Supplier` the dimension's
// name when it does not; which rows they cover — `24,299 rows` from
// total_rows when they are ingested (source "landed"), a sample of the
// sample_size otherwise, `, N without a date` when undated_rows is
// above 0, and `, not a total` when a count or a sum stands over a
// sample; and how fresh they are — `refreshed 2026-12-12 07:30 UTC`,
// as TimeFormat.stamp writes it, for ingested rows with a refreshed_at.
// A single figure that counts ingested rows leaves the rows part out,
// since it is that number, and a landed answer without a total_rows
// leaves it out rather than fall back to the sample wording.  Counts
// stand with thousands separators.
//
// The tile (data-testid "chart-meta") shows those parts with a " · "
// between them, each in a span of its own and put in as text, never as
// HTML: a caption that needs a second line breaks between its parts,
// and inside a part only when that part alone is wider than the tile.
// A single figure (data-testid "chart-kpi") stands as the charts'
// figures — 24,299 and 1,264,943 — in the ink colour and the design
// system's font for figures, and the plain list that other item types
// get writes its figures the same way.  A tile with rows but no value
// has the note "No values to show." above its caption, which says why;
// without any row in the live sample it has the note "No data in the
// sample." alone, with no caption.  Caption rendering must not throw
// when TimeFormat is unavailable.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, an admin for /api/auth/me, one dashboard with an item per
// case below, and each item's data.  On the dashboard page, at 1440x900
// and at 390x844: a sum by day over ingested rows, three without a
// date; an average by category over ingested rows; a single count and
// a single sum over ingested rows, under their figures; a single count
// over a sample; an average and a sum by month over a sample, two rows
// without a date; ingested rows, none with a date, under the note
// "No values to show."; an empty sample; a measure that holds
// <img src=x onerror=...>, which shows as text and whose handler never
// runs; and an aggregation with no label of its own, standing under the
// generic `Value`; a sum and an average without a measure name,
// standing bare under `Sum` and `Average`; and a count chart over
// ingested rows, which keeps the total-rows part.  In two tiles the
// test makes 230 px wide, the first
// caption has two lines or more, with each of its three parts on one
// line, and the sum over a sample has a part that is wider than its
// tile: it stays inside.  No page error is raised.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// A JWT-shaped token: the hash adopts it only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1061-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

const DASH_ID = 'dash-1061';
const XSS_MEASURE = '<img src=x onerror=window.__x=1>';
const REFRESHED = '2026-12-12T07:30:00Z';
const STAMP = '2026-12-12 07:30 UTC'; // TimeFormat.stamp of REFRESHED

// The ingested answer: the full landed row set, refreshed at REFRESHED.
const LANDED = { source: 'landed', total_rows: 24299, sample_size: 24299, refreshed_at: REFRESHED };
// The live-sample answer: 200 sampled rows, not the whole dataset.
const SAMPLE = { sample_size: 200 };

const ITEMS = [
  { id: 'item-1061-day', dashboard_id: DASH_ID, item_type: 'line', title: 'Freight by day', position: 1 },
  { id: 'item-1061-supplier', dashboard_id: DASH_ID, item_type: 'bar', title: 'Days by supplier', position: 2 },
  { id: 'item-1061-count', dashboard_id: DASH_ID, item_type: 'kpi', title: 'Rows', position: 3 },
  { id: 'item-1061-sum', dashboard_id: DASH_ID, item_type: 'kpi', title: 'Freight', position: 4 },
  { id: 'item-1061-sample-count', dashboard_id: DASH_ID, item_type: 'kpi', title: 'Sampled rows', position: 5 },
  { id: 'item-1061-avg-month', dashboard_id: DASH_ID, item_type: 'line', title: 'Days by month', position: 6 },
  { id: 'item-1061-sum-month', dashboard_id: DASH_ID, item_type: 'line', title: 'Freight by month', position: 7 },
  { id: 'item-1061-no-values', dashboard_id: DASH_ID, item_type: 'line', title: 'Freight by ship date', position: 8 },
  { id: 'item-1061-empty', dashboard_id: DASH_ID, item_type: 'line', title: 'Nothing in the sample', position: 9 },
  { id: 'item-1061-xss', dashboard_id: DASH_ID, item_type: 'table', title: 'Hostile measure', position: 10 },
  { id: 'item-1061-value', dashboard_id: DASH_ID, item_type: 'kpi', title: 'Median freight', position: 11 },
  { id: 'item-1061-sum-nom', dashboard_id: DASH_ID, item_type: 'kpi', title: 'Sum, no measure', position: 12 },
  { id: 'item-1061-avg-nom', dashboard_id: DASH_ID, item_type: 'kpi', title: 'Average, no measure', position: 13 },
  { id: 'item-1061-count-by', dashboard_id: DASH_ID, item_type: 'bar', title: 'Rows by supplier', position: 14 },
];

const DATA = {
  // A sum by day over ingested rows, three without a date.
  'item-1061-day': Object.assign({
    item_type: 'line',
    aggregation: 'sum',
    dimension: 'ShipDate',
    measure: 'Freight',
    grain: 'day',
    undated_rows: 3,
    series: [
      { label: '2026-12-09', value: 48211.4 },
      { label: '2026-12-10', value: 51003.1 },
      { label: '2026-12-11', value: 49547.7 },
    ],
    buckets_total: 3,
    truncated: false,
  }, LANDED),
  // An average by category over ingested rows.
  'item-1061-supplier': Object.assign({
    item_type: 'bar',
    aggregation: 'avg',
    dimension: 'Supplier',
    measure: 'Days',
    undated_rows: 0,
    series: [
      { label: 'Romeral', value: 4.1 },
      { label: 'Vaughan', value: 3.2 },
      { label: 'Bertrand', value: 2.8 },
    ],
    buckets_total: 3,
    truncated: false,
  }, LANDED),
  // A single count over ingested rows: the figure is the row count.
  'item-1061-count': Object.assign({
    item_type: 'kpi',
    aggregation: 'count',
    series: [{ label: 'Rows', value: 24299 }],
    buckets_total: 1,
    truncated: false,
  }, LANDED),
  // A single sum over ingested rows.
  'item-1061-sum': Object.assign({
    item_type: 'kpi',
    aggregation: 'sum',
    measure: 'Freight',
    series: [{ label: 'Freight', value: 1264943 }],
    buckets_total: 1,
    truncated: false,
  }, LANDED),
  // A single count over a sample: not a total.
  'item-1061-sample-count': Object.assign({
    item_type: 'kpi',
    aggregation: 'count',
    series: [{ label: 'Rows', value: 187 }],
    buckets_total: 1,
    truncated: false,
  }, SAMPLE),
  // An average by month over a sample, two rows without a date.
  'item-1061-avg-month': Object.assign({
    item_type: 'line',
    aggregation: 'avg',
    dimension: 'OrderDate',
    measure: 'Days',
    grain: 'month',
    undated_rows: 2,
    series: [
      { label: '2026-10', value: 3.4 },
      { label: '2026-11', value: 3.1 },
      { label: '2026-12', value: 3.7 },
    ],
    buckets_total: 3,
    truncated: false,
  }, SAMPLE),
  // A sum by month over a sample, two rows without a date: not a total.
  'item-1061-sum-month': Object.assign({
    item_type: 'line',
    aggregation: 'sum',
    dimension: 'OrderDate',
    measure: 'Freight',
    grain: 'month',
    undated_rows: 2,
    series: [
      { label: '2026-10', value: 412.3 },
      { label: '2026-11', value: 388.9 },
      { label: '2026-12', value: 201.5 },
    ],
    buckets_total: 3,
    truncated: false,
  }, SAMPLE),
  // Ingested rows, none with a date: rows but no value.  The grain is
  // none — no row names a date — so the axis is the dimension's name.
  'item-1061-no-values': Object.assign({
    item_type: 'line',
    aggregation: 'sum',
    dimension: 'ShipDate',
    measure: 'Freight',
    grain: null,
    undated_rows: 24299,
    series: [{ label: 'no date', value: null }],
    buckets_total: 1,
    truncated: false,
  }, LANDED),
  // An empty sample: no row at all.
  'item-1061-empty': Object.assign({
    item_type: 'line',
    aggregation: 'sum',
    dimension: 'ShipDate',
    measure: 'Freight',
    series: [],
    buckets_total: 0,
    truncated: false,
  }, { sample_size: 0 }),
  // A measure that holds a handler, over a sample.
  'item-1061-xss': Object.assign({
    item_type: 'table',
    aggregation: 'sum',
    dimension: 'Supplier',
    measure: XSS_MEASURE,
    series: [
      { label: 'Vaughan', value: 1234 },
      { label: 'Bertrand', value: 56 },
    ],
    buckets_total: 2,
    truncated: false,
  }, SAMPLE),
  // An aggregation with no caption label of its own: the generic Value.
  'item-1061-value': Object.assign({
    item_type: 'kpi',
    aggregation: 'median',
    measure: 'Freight',
    series: [{ label: 'Freight', value: 918 }],
    buckets_total: 1,
    truncated: false,
  }, LANDED),
  // A sum with no measure name: the label stands bare, not the generic
  // Value.
  'item-1061-sum-nom': Object.assign({
    item_type: 'kpi',
    aggregation: 'sum',
    measure: null,
    series: [{ label: 'Sum', value: 48211 }],
    buckets_total: 1,
    truncated: false,
  }, SAMPLE),
  // An average with an empty measure name: the label stands bare.
  'item-1061-avg-nom': Object.assign({
    item_type: 'kpi',
    aggregation: 'avg',
    measure: '',
    series: [{ label: 'Average', value: 3.4 }],
    buckets_total: 1,
    truncated: false,
  }, SAMPLE),
  // A count chart over ingested rows, not a single figure: it keeps
  // the total-rows part.
  'item-1061-count-by': Object.assign({
    item_type: 'bar',
    aggregation: 'count',
    dimension: 'Supplier',
    series: [
      { label: 'Romeral', value: 9120 },
      { label: 'Vaughan', value: 8203 },
      { label: 'Bertrand', value: 6976 },
    ],
    buckets_total: 3,
    truncated: false,
  }, LANDED),
};

const CAPTIONS = {
  'item-1061-day': `Sum of Freight by day · 24,299 rows, 3 without a date · refreshed ${STAMP}`,
  'item-1061-supplier': `Average Days by Supplier · 24,299 rows · refreshed ${STAMP}`,
  'item-1061-count': `Rows · refreshed ${STAMP}`,
  'item-1061-sum': `Sum of Freight · 24,299 rows · refreshed ${STAMP}`,
  'item-1061-sample-count': 'Rows · a sample of 200 rows, not a total',
  'item-1061-avg-month': 'Average Days by month · a sample of 200 rows, 2 without a date',
  'item-1061-sum-month': 'Sum of Freight by month · a sample of 200 rows, 2 without a date, not a total',
  'item-1061-no-values': `Sum of Freight by ShipDate · 24,299 rows, 24,299 without a date · refreshed ${STAMP}`,
  'item-1061-xss': `Sum of ${XSS_MEASURE} by Supplier · a sample of 200 rows, not a total`,
  'item-1061-value': `Value · 24,299 rows · refreshed ${STAMP}`,
  'item-1061-sum-nom': 'Sum · a sample of 200 rows, not a total',
  'item-1061-avg-nom': 'Average · a sample of 200 rows',
  'item-1061-count-by': `Rows by Supplier · 24,299 rows · refreshed ${STAMP}`,
};

test('issue1061 freeform', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push((err && err.message) || String(err)));

  await page.setViewportSize({ width: 1440, height: 900 });

  // The web fonts are aborted: the proof needs no external network.
  await page.route('**/fonts.googleapis.com/**', (route) => route.abort());
  await page.route('**/fonts.gstatic.com/**', (route) => route.abort());

  // The document route, registered before the api route: it rewrites
  // only the root document — the api route, registered after, keeps the
  // /api/** requests for the mock, and every other read keeps going to
  // the server.
  const stripTimeFormat = async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/') {
      route.continue();
      return;
    }
    const response = await route.fetch();
    const html = (await response.text())
      .replace(/<script[^>]*js\/time_format\.js[^>]*><\/script>\s*/g, '');
    route.fulfill({ response, body: html });
  };
  await page.route('**/', stripTimeFormat);

  // The production boot: the tab's pending-login state is stored before
  // every document load, so the token in the hash is judged against it.
  await page.addInitScript((state) => {
    sessionStorage.setItem('aicrm_oidc_state', state);
  }, BOOT_STATE);

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const auth = request.headers()['authorization'] || null;
    // The glob also matches URLs that carry /api/ only in their query or
    // fragment; those are not API calls, so they keep going to the server.
    if (!url.pathname.startsWith('/api/')) {
      route.continue();
      return;
    }
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      return auth === 'Bearer ' + ADMIN_JWT
        ? json(200, ADMIN_ME)
        : json(401, { detail: 'Not authenticated' });
    }
    if (auth !== 'Bearer ' + ADMIN_JWT) return json(401, { detail: 'Not authenticated' });
    const dataMatch = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)\/data$/);
    if (dataMatch) {
      const id = decodeURIComponent(dataMatch[1]);
      return DATA[id] ? json(200, DATA[id]) : json(404, { detail: 'Not found' });
    }
    if (url.pathname === '/api/dashboards') {
      return json(200, [{ id: DASH_ID, name: 'Operations', grid_columns: 1 }]);
    }
    if (url.pathname === '/api/dashboard-items') return json(200, ITEMS);
    return json(200, []); // layouts, suggestions, pii flags, and any other read
  });

  const gotoDashboard = () =>
    page.goto('/#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);

  const tile = (id) => page.locator(`[data-testid="dashboard-item"][data-id="${id}"]`);
  const meta = (id) => tile(id).locator('[data-testid="chart-meta"]');
  const kpi = (id) => tile(id).locator('[data-testid="chart-kpi"]');
  const note = (id) => tile(id).locator('[data-testid="chart-note"]');
  // The caption's parts: its element children, each a span holding one
  // part as text.
  const partsOf = (id) => meta(id).evaluate((el) =>
    [...el.children].map((c) => ({ tag: c.tagName, text: c.textContent })));

  // ------------------------------------------------------------------
  // The same page without js/time_format.js: TimeFormat is unavailable,
  // and the caption still renders — the freshness part stands on the
  // value's own text, and no page error is raised.
  // ------------------------------------------------------------------
  await gotoDashboard();
  await expect(page.locator('#auth-status'), 'signed in as the admin').toHaveText('Signed in · admin');
  await expect(page.locator('[data-testid="dashboard-item"]'), 'a tile per case').toHaveCount(14);
  await expect(page.locator('[data-testid="chart"] .wh-skel'), 'every tile filled').toHaveCount(0);
  expect(await page.evaluate(() => typeof window.TimeFormat), 'TimeFormat is unavailable')
    .toBe('undefined');
  await expect(meta('item-1061-day'), 'the caption renders without TimeFormat')
    .toHaveText(`Sum of Freight by day · 24,299 rows, 3 without a date · refreshed ${REFRESHED}`);
  await expect(meta('item-1061-count'))
    .toHaveText(`Rows · refreshed ${REFRESHED}`);
  expect(pageErrors, 'no page error without TimeFormat').toEqual([]);
  await page.unroute('**/', stripTimeFormat);

  // ------------------------------------------------------------------
  // The page as it ships: time_format.js before charts.js, the stamped
  // freshness part and every caption.
  // ------------------------------------------------------------------
  // The signed-in token stands in the session, so a plain reload of the
  // shipped page (time_format.js included) signs the tab back in.
  await page.reload();
  await expect(page.locator('#auth-status'), 'signed in as the admin').toHaveText('Signed in · admin');
  await expect(page.locator('[data-testid="dashboard"]'), 'the dashboard renders').toHaveCount(1);
  await expect(page.locator('[data-testid="dashboard-item"]'), 'a tile per case').toHaveCount(14);
  await expect(page.locator('[data-testid="chart"] .wh-skel'), 'every tile filled').toHaveCount(0);

  // The test makes two tiles 230 px wide: the three-part caption and
  // the sum over a sample.
  await tile('item-1061-day').evaluate((el) => { el.style.maxWidth = '230px'; });
  await tile('item-1061-sum-month').evaluate((el) => { el.style.maxWidth = '230px'; });

  const checkScenario = async () => {
    // ------------------------------------------------------------------
    // Every caption, with a " · " between its parts.
    // ------------------------------------------------------------------
    for (const [id, text] of Object.entries(CAPTIONS)) {
      await expect(meta(id), `the caption of ${id}`).toHaveText(text);
    }

    // ------------------------------------------------------------------
    // Each part in a span of its own.
    // ------------------------------------------------------------------
    expect(await partsOf('item-1061-day'), 'each part in a span of its own, as text')
      .toEqual([
        { tag: 'SPAN', text: 'Sum of Freight by day' },
        { tag: 'SPAN', text: '24,299 rows, 3 without a date' },
        { tag: 'SPAN', text: `refreshed ${STAMP}` },
      ]);
    expect(await partsOf('item-1061-sample-count'), 'the count over a sample: two parts')
      .toEqual([
        { tag: 'SPAN', text: 'Rows' },
        { tag: 'SPAN', text: 'a sample of 200 rows, not a total' },
      ]);

    // ------------------------------------------------------------------
    // A sum or an average without a measure name stands under its own
    // label, not the generic Value; a count chart over ingested rows
    // keeps the total-rows part.
    // ------------------------------------------------------------------
    expect((await partsOf('item-1061-sum-nom'))[0].text, 'a sum without a measure name is not the generic Value')
      .toBe('Sum');
    expect((await partsOf('item-1061-avg-nom'))[0].text, 'an average without a measure name is not the generic Value')
      .toBe('Average');
    expect((await partsOf('item-1061-count-by'))[1].text, 'the count chart keeps its total-rows part')
      .toBe('24,299 rows');

    // ------------------------------------------------------------------
    // The single figures, as the charts' figures — thousands separators
    // in the ink colour and the design system's font for figures — with
    // the caption under them.
    // ------------------------------------------------------------------
    await expect(kpi('item-1061-count'), 'the count stands with its separators').toHaveText('24,299');
    await expect(kpi('item-1061-sum'), 'the sum stands with its separators').toHaveText('1,264,943');

    const figureStyle = await kpi('item-1061-count').evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        fontFamily: cs.fontFamily,
        color: cs.color,
        fontVariantNumeric: cs.fontVariantNumeric,
      };
    });
    expect(figureStyle.fontFamily, 'the design system\'s font for figures')
      .toContain('IBM Plex Mono');
    expect(figureStyle.color, 'the ink colour').toBe('rgb(23, 33, 43)');
    expect(figureStyle.fontVariantNumeric, 'tabular figures').toContain('tabular-nums');

    for (const id of ['item-1061-count', 'item-1061-sum']) {
      const pos = await tile(id).evaluate((el) => {
        const k = el.querySelector('[data-testid="chart-kpi"]').getBoundingClientRect();
        const m = el.querySelector('[data-testid="chart-meta"]').getBoundingClientRect();
        return { kpiBottom: k.bottom, metaTop: m.top };
      });
      expect(pos.metaTop >= pos.kpiBottom - 1, `the caption of ${id} stands under its figure`)
        .toBe(true);
    }

    // ------------------------------------------------------------------
    // The plain list writes its figures the same way.
    // ------------------------------------------------------------------
    const xssTile = tile('item-1061-xss');
    const figs = xssTile.locator('.wh-chart-row-fig');
    await expect(figs, 'the list\'s figures stand with separators')
      .toHaveText(['1,234', '56']);
    const listFigureStyle = await figs.first().evaluate((el) => {
      const cs = getComputedStyle(el);
      return { fontFamily: cs.fontFamily, color: cs.color };
    });
    expect(listFigureStyle.fontFamily, 'the list\'s figures take the figure font')
      .toContain('IBM Plex Mono');
    expect(listFigureStyle.color, 'in the ink colour').toBe('rgb(23, 33, 43)');

    // ------------------------------------------------------------------
    // Rows but no value: the note above the caption, which says why.
    // ------------------------------------------------------------------
    const noValues = tile('item-1061-no-values');
    await expect(note('item-1061-no-values'), 'the note for rows without a value')
      .toHaveText('No values to show.');
    await expect(noValues.locator('[data-testid="chart"] svg'), 'no drawing at all').toHaveCount(0);
    const noValuesPos = await noValues.evaluate((el) => {
      const n = el.querySelector('[data-testid="chart-note"]').getBoundingClientRect();
      const m = el.querySelector('[data-testid="chart-meta"]').getBoundingClientRect();
      return { noteBottom: n.bottom, metaTop: m.top };
    });
    expect(noValuesPos.metaTop >= noValuesPos.noteBottom - 1, 'the note stands above its caption')
      .toBe(true);

    // ------------------------------------------------------------------
    // An empty sample: the note alone, and no caption.
    // ------------------------------------------------------------------
    await expect(note('item-1061-empty'), 'the note for the empty sample')
      .toHaveText('No data in the sample.');
    await expect(meta('item-1061-empty'), 'no caption').toHaveCount(0);

    // ------------------------------------------------------------------
    // The measure that holds <img src=x onerror=...> shows as text, and
    // its handler never runs.
    // ------------------------------------------------------------------
    const xssMeta = xssTile.locator('[data-testid="chart-meta"]');
    expect((await partsOf('item-1061-xss'))[0].text, 'the measure shows as text')
      .toBe(`Sum of ${XSS_MEASURE} by Supplier`);
    await expect(xssTile.locator('img'), 'no element is injected').toHaveCount(0);
    expect(await page.evaluate(() => window.__x), 'the handler never runs').toBeUndefined();

    // ------------------------------------------------------------------
    // In the 230 px tiles: the first caption has two lines or more,
    // each of its three parts on one line.
    // ------------------------------------------------------------------
    const dayCap = await tile('item-1061-day').evaluate((el) => {
      const metaEl = el.querySelector('[data-testid="chart-meta"]');
      const parts = [...metaEl.children].map((p) => ({
        text: p.textContent,
        h: p.getBoundingClientRect().height,
      }));
      return { metaH: metaEl.getBoundingClientRect().height, parts };
    });
    expect(dayCap.parts.length, 'the first caption has its three parts').toBe(3);
    const oneLine = Math.min(...dayCap.parts.map((p) => p.h));
    expect(dayCap.metaH >= 2 * oneLine - 1, 'the first caption has two lines or more')
      .toBe(true);
    for (const p of dayCap.parts) {
      expect(p.h <= oneLine * 1.5 + 1, `the part ${JSON.stringify(p.text)} stands on one line`)
        .toBe(true);
    }

    // ------------------------------------------------------------------
    // The sum over a sample has a part that is wider than its tile: it
    // wraps inside itself and stays inside the tile.
    // ------------------------------------------------------------------
    const sumCap = await tile('item-1061-sum-month').evaluate((el) => {
      const box = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const contentWidth = box.width
        - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const parts = [...el.querySelector('[data-testid="chart-meta"]').children].map((p) => {
        const r = p.getBoundingClientRect();
        const saved = p.style.cssText;
        p.style.cssText += '; width: max-content; max-width: none;';
        const natural = p.getBoundingClientRect().width;
        p.style.cssText = saved;
        return { text: p.textContent, left: r.left, right: r.right, h: r.height, natural };
      });
      return {
        tileLeft: box.left,
        tileRight: box.right,
        contentWidth,
        parts,
      };
    });
    const widePart = sumCap.parts.find(
      (p) => p.text === 'a sample of 200 rows, 2 without a date, not a total'
    );
    const snugPart = sumCap.parts.find((p) => p.text === 'Sum of Freight by month');
    expect(widePart, 'the rows part of the sum over a sample').toBeDefined();
    expect(widePart.natural > sumCap.contentWidth, 'that part is wider than its tile')
      .toBe(true);
    expect(
      widePart.left >= sumCap.tileLeft - 1 && widePart.right <= sumCap.tileRight + 1,
      'the wider part stays inside the tile'
    ).toBe(true);
    expect(widePart.h >= 2 * snugPart.h - 1, 'the wider part wraps inside itself')
      .toBe(true);
  };

  await checkScenario();

  // ------------------------------------------------------------------
  // The same dashboard at 390x844.
  // ------------------------------------------------------------------
  await page.setViewportSize({ width: 390, height: 844 });
  await checkScenario();

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
