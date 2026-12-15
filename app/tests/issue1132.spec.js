'use strict';

// Proof for issue #1132 — the period picker's prior-period badge and
// its preset windows (app/js/period.js):
//   • the badge takes the prior window's dates from the answer's
//     comparison.previous_period, as the server sends them: the pane's
//     line stands on the tile's badge with the prior window's dates
//     behind it, and a missing or malformed previous_period shows no
//     dates and throws nothing
//   • the delta and the percentage stand as the tiles' figures do:
//     thousands separators, whole from 1,000 up, at most two decimals
//     below — +1,234,568, -2,501, +200
//   • the presets end on today in the browser's own time zone and
//     start 29, 89 and 364 calendar days before it: with the page's
//     clock fixed at 23:30 on 15 December 2026 in America/New_York,
//     Last 30 days reads 2026-11-16 to 2026-12-15, Last 90 days reads
//     2026-09-17 to 2026-12-15 across the change of clocks on
//     1 November, and Last 12 months reads 2025-12-16 to 2026-12-15
//     — no read ends on 2026-12-16
//
// The proof runs in its own context with the page's clock fixed — the
// fake clock is installed before the fixed time and before any
// navigation, so no page-side timer can fire before the clock is
// controlled — and the API is mocked through one page.route('**/api/**')
// answering auth and two single-figure KPI tiles with the landed
// answer's keys, each comparison's previous_period the equal window
// before the one asked.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-1132';
// JWT-shaped token: the hash adopts it only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1132-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

const DASH_ID = 'dash-1132';
const DASHBOARDS = [{ id: DASH_ID, name: 'Operations', grid_columns: 12 }];

// The two single-figure tiles: each /data answer carries the landed
// answer's keys, and under compare=previous the comparison stands on
// the equal window before the one asked.
const TILES = [
  {
    id: 'k-1',
    title: 'Orders total',
    measure: 'orders',
    value: 2234567.891,
    previous_value: 1000000,
    previous_total_rows: 38,
    delta: 1234567.891,
    delta_pct: 123.46,
  },
  {
    id: 'k-2',
    title: 'Freight total',
    measure: 'freight',
    value: 7500,
    previous_value: 10000.5,
    previous_total_rows: 41,
    delta: -2500.5,
    delta_pct: -25,
  },
];
const DASHBOARD_ITEMS = TILES.map((t, i) => ({
  id: t.id,
  dashboard_id: DASH_ID,
  name: t.title,
  title: t.title,
  item_type: 'kpi',
  aggregation: 'sum',
  measure: t.measure,
  position: i + 1,
}));

// The badges as they must stand: the signed figures as the tiles'
// figures do, the signed percentage, the prior window's dates in the
// pane's line alone.
const K1_TILE_BADGE = '+1,234,568 (+123.46%) vs prior period';
const K2_TILE_BADGE = '-2,501 (-25%) vs prior period';
const K1_PANE_30D = '+1,234,568 (+123.46%) vs prior period (2026-10-17 to 2026-11-15)';
const K1_PANE_90D = '+1,234,568 (+123.46%) vs prior period (2026-06-19 to 2026-09-16)';

const DAY_MS = 86400000;

// The equal window before the one asked: the same span of calendar
// days ending the day before the asked window starts — the calendar,
// not the clock, counts the days.
function priorWindow(from, to) {
  const a = Date.parse(from + 'T00:00:00Z');
  const b = Date.parse(to + 'T00:00:00Z');
  const span = Math.round((b - a) / DAY_MS) + 1;
  return {
    from: new Date(a - span * DAY_MS).toISOString().slice(0, 10),
    to: new Date(a - DAY_MS).toISOString().slice(0, 10),
  };
}

// One /data answer: the landed answer's keys, the period while the
// read is windowed, the comparison under compare=previous on a full
// window.
function dataFor(tile, search) {
  const from = search.get('from');
  const to = search.get('to');
  const compare = search.get('compare') === 'previous';
  const body = {
    item_id: tile.id,
    title: tile.title,
    item_type: 'kpi',
    aggregation: 'sum',
    dimension: null,
    measure: tile.measure,
    sample_size: 256,
    series: [{ label: tile.title, value: tile.value }],
    buckets_total: 1,
    truncated: false,
    total_rows: 256,
    refreshed_at: '2026-12-15T22:10:00Z',
    source: 'landed',
    grid_col_span: null,
    grid_row_span: null,
  };
  if (from || to) body.period = { field: 'OrderDate', from, to };
  if (compare && from && to) {
    const prior = priorWindow(from, to);
    body.comparison = {
      previous_period: { field: 'OrderDate', from: prior.from, to: prior.to },
      previous_value: tile.previous_value,
      previous_total_rows: tile.previous_total_rows,
      delta: tile.delta,
      delta_pct: tile.delta_pct,
    };
  }
  return body;
}

test('issue1132 freeform', async ({ browser, baseURL }) => {
  const context = await browser.newContext({
    baseURL,
    timezoneId: 'America/New_York',
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The fake clock is installed before the fixed time and before any
  // navigation, so no page-side timer can fire before the clock is
  // controlled.  The fixed instant is 23:30 on 15 December in New
  // York, so the page's today is 15 December 2026 — not 16 December
  // in Greenwich.
  await page.clock.install();
  await page.clock.setFixedTime(new Date('2026-12-16T04:30:00Z'));

  // The production boot: the pending-login state is stored before
  // every document load, so a JWT in the hash is adopted only against
  // it.
  await page.addInitScript((state) => sessionStorage.setItem('aicrm_oidc_state', state), BOOT_STATE);

  const dataReads = []; // every /data read: { id, from, to, compare }
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const auth = request.headers()['authorization'] || null;
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      if (auth !== 'Bearer ' + ADMIN_JWT) return json(401, { detail: 'Not authenticated' });
      return json(200, ADMIN_ME);
    }
    if (auth !== 'Bearer ' + ADMIN_JWT) {
      return json(401, { detail: 'Not authenticated' });
    }
    if (method === 'GET' && url.pathname === '/api/dashboards') return json(200, DASHBOARDS);
    if (method === 'GET' && url.pathname === '/api/dashboard-items') return json(200, DASHBOARD_ITEMS);
    if (method === 'GET' && url.pathname === '/api/dashboard-item-layouts') return json(200, []);
    if (method === 'GET' && url.pathname === '/api/suggestions') return json(200, []);
    const dataMatch = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)\/data$/);
    if (method === 'GET' && dataMatch) {
      const tile = TILES.find((t) => t.id === decodeURIComponent(dataMatch[1]));
      if (tile) {
        dataReads.push({
          id: tile.id,
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
          compare: url.searchParams.get('compare') === 'previous',
        });
        return json(200, dataFor(tile, url.searchParams));
      }
    }
    return json(200, []); // any other read
  });

  const tile = (id) => page.locator('[data-testid="dashboard-item"][data-id="' + id + '"]');
  const paneBody = page.locator('#drilldown-body');
  const bar = page.locator('[data-testid="period-bar"]');
  const preset = (id) => bar.locator('button[data-period="' + id + '"]');
  const compareBox = page.locator('[data-testid="period-compare"]');

  // The page boots signed in, and both tiles stand on the empty
  // window.
  await page.goto('/#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect(tile('k-1').locator('[data-testid="chart-kpi"]'),
    'the k-1 tile renders').toBeVisible();
  await expect(tile('k-2').locator('[data-testid="chart-kpi"]'),
    'the k-2 tile renders').toBeVisible();

  // The pane opens on k-1, so the pane's line stands on the same
  // window the bar shows.
  await tile('k-1').locator('.wh-title').click();
  await expect(paneBody.locator('[data-testid="drilldown-table"]'),
    'the k-1 detail renders').toBeVisible();

  // ------------------------------------------------------------------
  // Last 30 days in New York on 15 December 2026: 29 calendar days
  // before it through it — 2026-11-16 to 2026-12-15.
  // ------------------------------------------------------------------
  await preset('30d').click();
  await expect.poll(
    () => dataReads.filter((r) => r.from === '2026-11-16' && r.to === '2026-12-15' && !r.compare).length,
    'both tiles and the open pane re-read the 30-day window'
  ).toBe(3);
  await expect(compareBox, 'Compare stands enabled on a full window').toBeEnabled();

  // ------------------------------------------------------------------
  // The compare on: the badges stand on the signed figures as the
  // tiles' figures do, and the pane's line carries the prior window's
  // dates.
  // ------------------------------------------------------------------
  await compareBox.check();
  await expect.poll(
    () => dataReads.filter((r) => r.from === '2026-11-16' && r.to === '2026-12-15' && r.compare).length,
    'both tiles and the open pane re-read with compare=previous'
  ).toBe(3);

  const k1Badge = tile('k-1').locator('[data-testid="chart-comparison"]');
  await expect(k1Badge, 'the k-1 badge shows').toHaveCount(1);
  await expect(k1Badge).toHaveText(K1_TILE_BADGE);
  const k2Badge = tile('k-2').locator('[data-testid="chart-comparison"]');
  await expect(k2Badge, 'the k-2 badge shows').toHaveCount(1);
  await expect(k2Badge).toHaveText(K2_TILE_BADGE);

  const paneBadge = paneBody.locator('[data-testid="drilldown-comparison"]');
  await expect(paneBadge, 'the pane line shows').toHaveCount(1);
  await expect(paneBadge).toHaveText(K1_PANE_30D);

  // ------------------------------------------------------------------
  // Last 90 days: 89 calendar days before 15 December through it —
  // 2026-09-17 to 2026-12-15, across the change of clocks on
  // 1 November.  Neither end moves with the clocks.
  // ------------------------------------------------------------------
  await preset('90d').click();
  await expect.poll(
    () => dataReads.filter((r) => r.from === '2026-09-17' && r.to === '2026-12-15' && r.compare).length,
    'both tiles and the open pane re-read the 90-day window with compare=previous'
  ).toBe(3);
  await expect(paneBadge, 'the pane line stands on the 90-day prior window')
    .toHaveText(K1_PANE_90D);

  // ------------------------------------------------------------------
  // Last 12 months: 364 calendar days before 15 December through it —
  // 2025-12-16 to 2026-12-15.
  // ------------------------------------------------------------------
  await preset('12m').click();
  await expect.poll(
    () => dataReads.filter((r) => r.from === '2025-12-16' && r.to === '2026-12-15' && r.compare).length,
    'both tiles and the open pane re-read the 12-month window with compare=previous'
  ).toBe(3);

  // No read ends on 16 December — the page's today is the 15th in
  // New York, not the 16th in Greenwich.
  expect(
    dataReads.filter((r) => r.to === '2026-12-16'),
    'no read ends on 2026-12-16'
  ).toEqual([]);

  // ------------------------------------------------------------------
  // A missing or malformed previous_period shows no dates and throws
  // nothing: the badge stands on its numbers alone.
  // ------------------------------------------------------------------
  const noDates = await page.evaluate(() => [
    Period.formatComparison(
      { previous_value: 1000, previous_period: null, delta: 200, delta_pct: 20 }, true).text,
    Period.formatComparison(
      { previous_value: 1000, delta: 200, delta_pct: 20 }, true).text,
    Period.formatComparison(
      { previous_value: 1000, previous_period: 'malformed', delta: 200, delta_pct: 20 }, true).text,
    Period.formatComparison(
      { previous_value: 1000, previous_period: { from: 'not a date', to: null }, delta: 200, delta_pct: 20 }, true).text,
    Period.formatComparison(
      { previous_value: 1000, previous_period: { field: 'OrderDate', from: '2026-10-01', to: 'not a date' }, delta: 200, delta_pct: 20 }, true).text,
    Period.formatComparison(
      { previous_value: 1000, previous_period: { field: 'OrderDate', from: null, to: '2026-10-31' }, delta: 200, delta_pct: 20 }, true).text,
  ]);
  expect(noDates, 'no prior dates without a standable previous_period — a lone valid date shows none').toEqual([
    '+200 (+20%) vs prior period',
    '+200 (+20%) vs prior period',
    '+200 (+20%) vs prior period',
    '+200 (+20%) vs prior period',
    '+200 (+20%) vs prior period',
    '+200 (+20%) vs prior period',
  ]);

  expect(pageErrors, 'no page error was raised').toEqual([]);
  await context.close();
});
