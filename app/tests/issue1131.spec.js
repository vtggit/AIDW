'use strict';

// Proof for issue #1131 — the caption's part for a windowed read the
// data's fields cannot filter on (app/js/charts.js, Charts.caption):
//   • a /data answer whose `period` is null — the read sent from or to
//     over data with no date field — gets the part
//     `not limited to the period: no date field` as a part of its own,
//     standing after the part that says what is counted (or after its
//     rows part, when there is one) and before `refreshed …`; the
//     tile's caption (data-testid "chart-meta") and the detail pane's
//     caption both come from Charts.caption, so both show the part,
//     and a change of the period re-reads the answers, adding or
//     dropping it
//   • an answer with no `period` key (All time) or with a period
//     object (the window applied) gets no such part
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, an admin for /api/auth/me, one dashboard with two tiles —
// the bar d-1 over data with a date field, whose answers under a
// window echo {"field": "OrderDate", "from", "to"}, and the
// single-figure count u-1 over data without one, whose answers under
// a window carry "period": null — and each item's data.  Both answers
// carry the keys the server's landed answer carries, `period` only
// when the read sent from or to.  Under All time, u-1's caption parts
// are `Rows` and `refreshed …`, and d-1's have no note; under Last 30
// days, u-1's are `Rows`, the note, `refreshed …`, and d-1's still
// have no note; with u-1 open in the detail pane under Last 30 days,
// the pane's caption parts are the same three; choosing All time
// re-reads the open pane, and the note leaves both the pane and the
// tile; under Last 90 days, d-1's pane has no note; at 390x844, the
// note shows in u-1's caption and the document does not scroll
// sideways.  No page error is raised.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// A JWT-shaped token: the hash adopts it only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1131-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

const DASH_ID = 'dash-1131';
const DASHBOARDS = [{ id: DASH_ID, name: 'Operations', grid_columns: 12 }];

const D1_ID = 'd-1';
const U1_ID = 'u-1';
const DASHBOARD_ITEMS = [
  {
    id: D1_ID,
    dashboard_id: DASH_ID,
    name: 'Orders by region',
    title: 'Orders by region',
    item_type: 'bar',
    aggregation: 'count',
    measure: null,
    dimension: 'Region',
    position: 1,
  },
  {
    id: U1_ID,
    dashboard_id: DASH_ID,
    name: 'Rows',
    title: 'Rows',
    item_type: 'kpi',
    aggregation: 'count',
    measure: null,
    dimension: null,
    position: 2,
  },
];

// The part the caption adds for a windowed read the data's fields
// cannot filter on.
const NOTE = 'not limited to the period: no date field';
const REFRESHED = '2026-12-12T07:30:00Z';

const DAY_MS = 86400000;

// The UTC date of the day `n` days before today — the presets' anchor.
function daysAgoUTC(n) {
  const now = new Date();
  const utc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - n * DAY_MS;
  return new Date(utc).toISOString().slice(0, 10);
}

// One /data answer: the keys the server's landed answer carries,
// `period` only when the read sent from or to.  d-1's data has a date
// field, so the window applies and the answer echoes it back; u-1's
// has none, so the window cannot reach the rows and the answer says
// period null.
function dataFor(id, search) {
  const from = search.get('from');
  const to = search.get('to');
  const bounded = Boolean(from) || Boolean(to);
  const item = DASHBOARD_ITEMS.find((i) => i.id === id);
  const series = id === D1_ID
    ? [{ label: 'North', value: 42 }, { label: 'South', value: 17 }]
    : [{ label: 'Total', value: 59 }];
  const answer = {
    item_id: id,
    title: item.title,
    item_type: item.item_type,
    aggregation: item.aggregation,
    dimension: item.dimension,
    measure: item.measure,
    sample_size: 256,
    series,
    buckets_total: series.length,
    truncated: false,
    total_rows: 59,
    refreshed_at: REFRESHED,
    source: 'landed',
    grid_col_span: null,
    grid_row_span: null,
  };
  if (bounded) {
    answer.period = id === D1_ID ? { field: 'OrderDate', from, to } : null;
  }
  return answer;
}

test('issue1131 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so a JWT in the hash is adopted only against
  // it.
  await page.addInitScript((state) => sessionStorage.setItem('aicrm_oidc_state', state), BOOT_STATE);

  const meAuthorizations = [];
  const dataReads = []; // every /data read: { id, from, to }
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const auth = request.headers()['authorization'] || null;
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      meAuthorizations.push(auth);
      if (auth === 'Bearer ' + ADMIN_JWT) return json(200, ADMIN_ME);
      return json(401, { detail: 'Not authenticated' });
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
      const id = decodeURIComponent(dataMatch[1]);
      if (id === D1_ID || id === U1_ID) {
        dataReads.push({ id, from: url.searchParams.get('from'), to: url.searchParams.get('to') });
        return json(200, dataFor(id, url.searchParams));
      }
    }
    return json(200, []); // any other read
  });

  const tile = (id) => page.locator('[data-testid="dashboard-item"][data-id="' + id + '"]');
  const tileParts = (id) =>
    tile(id).locator('[data-testid="chart-meta"] .wh-chart-meta-part').allTextContents();
  const paneParts = () =>
    page.locator('#drilldown-body .dd-provenance .dd-prov-part').allTextContents();
  const preset = (id) => page.locator('[data-testid="period-bar"] button[data-period="' + id + '"]');
  // The preset's window, recomputed where it is used: the proof may
  // span a day boundary.
  const windowReads = (days, itemId) => {
    const from = daysAgoUTC(days - 1);
    const to = daysAgoUTC(0);
    return dataReads.filter(
      (r) => (!itemId || r.id === itemId) && r.from === from && r.to === to
    ).length;
  };

  await page.goto('/#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in')
    .toContain('Bearer ' + ADMIN_JWT);
  await expect(page.locator('#auth-status'), 'signed in as the admin')
    .toContainText('Signed in · admin');

  // ------------------------------------------------------------------
  // All time: the boot reads carry no window, u-1's caption parts are
  // `Rows` and `refreshed …`, and d-1's caption has no note.
  // ------------------------------------------------------------------
  await expect.poll(
    () => dataReads.filter((r) => r.from === null && r.to === null).length,
    'the default All time boot reads both tiles with no window'
  ).toBe(2);
  await expect(tile(D1_ID).locator('[data-testid="chart-meta"]'), 'the d-1 tile renders')
    .toBeVisible();
  await expect(tile(U1_ID).locator('[data-testid="chart-meta"]'), 'the u-1 tile renders')
    .toBeVisible();

  let parts = await tileParts(U1_ID);
  expect(parts.length, "u-1's caption under All time has its two parts").toBe(2);
  expect(parts[0], 'the first part says what is counted').toBe('Rows');
  expect(parts[1], 'the second part is the freshness').toMatch(/^refreshed /);

  parts = await tileParts(D1_ID);
  expect(parts.includes(NOTE), "d-1's caption under All time has no note").toBe(false);

  // ------------------------------------------------------------------
  // Last 30 days: the re-reads carry from and to, u-1's caption parts
  // are `Rows`, the note, `refreshed …`, and d-1's still have no note.
  // ------------------------------------------------------------------
  await preset('30d').click();
  await expect.poll(
    () => windowReads(30),
    'both tiles re-read on the 30-day window'
  ).toBe(2);
  await expect(tile(U1_ID).locator('[data-testid="chart-meta"]'), 'the u-1 tile re-renders')
    .toBeVisible();
  await expect(tile(D1_ID).locator('[data-testid="chart-meta"]'), 'the d-1 tile re-renders')
    .toBeVisible();

  parts = await tileParts(U1_ID);
  expect(parts.length, "u-1's caption under the 30-day window has its three parts").toBe(3);
  expect(parts[0], 'the first part says what is counted').toBe('Rows');
  expect(parts[1], 'the second part is the note').toBe(NOTE);
  expect(parts[2], 'the third part is the freshness').toMatch(/^refreshed /);

  parts = await tileParts(D1_ID);
  expect(parts.includes(NOTE), "d-1's caption under the 30-day window still has no note")
    .toBe(false);

  // ------------------------------------------------------------------
  // u-1 open in the detail pane under Last 30 days: the pane's
  // caption parts are the same three.
  // ------------------------------------------------------------------
  await tile(U1_ID).locator('.wh-title').click();
  await expect(page.locator('#drilldown-body h3'), 'the pane shows u-1')
    .toHaveText('Rows');
  await expect.poll(
    () => windowReads(30, U1_ID),
    'the pane read u-1 on the 30-day window'
  ).toBe(2);

  parts = await paneParts();
  expect(parts.length, "the pane's caption has the same three parts").toBe(3);
  expect(parts[0], 'the first part says what is counted').toBe('Rows');
  expect(parts[1], 'the second part is the note').toBe(NOTE);
  expect(parts[2], 'the third part is the freshness').toMatch(/^refreshed /);

  // ------------------------------------------------------------------
  // All time: the open pane re-reads with no window, and the note
  // leaves both the pane and the tile.
  // ------------------------------------------------------------------
  await preset('all').click();
  await expect.poll(
    () => dataReads.filter((r) => r.id === U1_ID && r.from === null && r.to === null).length,
    'choosing All time re-reads the u-1 tile and the open pane'
  ).toBe(3);
  await expect(page.locator('#drilldown-body h3'), 'the pane re-reads u-1')
    .toHaveText('Rows');
  await expect(tile(U1_ID).locator('[data-testid="chart-meta"]'), 'the u-1 tile re-renders')
    .toBeVisible();

  expect((await tileParts(U1_ID)).includes(NOTE), 'the note leaves the u-1 tile').toBe(false);
  expect((await paneParts()).includes(NOTE), 'the note leaves the pane').toBe(false);

  // ------------------------------------------------------------------
  // Last 90 days with d-1 open in the pane: the pane's caption has no
  // note.
  // ------------------------------------------------------------------
  await preset('90d').click();
  await expect.poll(
    () => windowReads(90),
    'the tiles and the open pane re-read on the 90-day window'
  ).toBe(3);
  await tile(D1_ID).locator('.wh-title').click();
  await expect.poll(
    () => windowReads(90, D1_ID),
    'the pane read d-1 on the 90-day window'
  ).toBe(2);
  await expect(page.locator('#drilldown-body h3'), 'the pane shows d-1')
    .toHaveText('Orders by region');

  expect((await paneParts()).includes(NOTE), "d-1's pane under the 90-day window has no note")
    .toBe(false);

  // ------------------------------------------------------------------
  // 390x844: the note shows in u-1's caption, and the document does
  // not scroll sideways.
  // ------------------------------------------------------------------
  await expect(tile(U1_ID).locator('[data-testid="chart-meta"]'), 'the u-1 tile re-renders')
    .toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect((await tileParts(U1_ID)).includes(NOTE), "the note shows in u-1's caption at 390x844")
    .toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth),
    'the document does not scroll sideways at 390x844')
    .toBeLessThanOrEqual(390);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
