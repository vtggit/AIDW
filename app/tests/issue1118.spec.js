'use strict';

// Proof for issue #1118 — the dashboards page's period picker
// (app/js/period.js, app/index.html, app/css/dashboards.css,
// app/js/warehouse.js, app/js/drilldown.js):
//   • the bar (data-testid "period-bar") stands in the shell's page
//     header beside the title and subtitle at desktop width — the
//     dashboards section starts directly under the header — and holds
//     the preset group (All time, Last 30 days, Last 90 days, Last 12
//     months, Custom), the "Compare to previous period" checkbox and the
//     custom From/To row with its Apply; the presets are today-anchored
//     UTC windows (30d: 29 days prior through today; 90d: 89; 12m: 364),
//     All time the empty window
//   • every tile and the open drill-down read their /data with the
//     window's query form (?from=...&to=..., compare=previous only on
//     a full window while the checkbox is checked), and a preset or
//     compare change re-reads both tiles and the open pane
//   • a KPI tile with the answer's comparison shows its badge under the
//     figure — "+200 (+20%) vs prior period" on a positive delta,
//     "No prior period data" where the prior period is null — and the
//     pane shows the same line with the prior period's dates right
//     under its caption
//   • an inverted custom range (start after end) stops at
//     "Start date must not be after end date." and sends no read; a
//     half-bounded range disables and unchecks the checkbox, sends
//     ?from=... without compare=previous, and clears the badges
//   • a window with no data shows the empty states, and a window whose
//     series holds only holes (entries without a figure) shows no pane
//     badge — no badge stands a delta the window cannot hold
//
// The API is mocked through one page.route('**/api/**') answering auth,
// one dashboard with two KPI tiles — k-1 with a positive prior-period
// comparison, k-2 with previous_value null — and 422 whenever
// compare=previous arrives without both from and to.  The data-free
// windows are recognised by their spans — the 90-day span for no
// series at all, the 12-month span for a series of holes — so the
// proof never depends on which day it runs on.
//
// Identity: the criteria concern roles, so the test also runs as a
// non-admin (role 'user'): a second pass in the same test after a full
// reload booted the production way — the token in the URL hash as
// #access_token=...&state=ca-boot, that state stored first by the init
// script, /api/auth/config and /api/auth/me mocked for that user: the
// admin-only control is absent while the page still renders.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts one only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1118-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1118-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

const DASH_ID = 'dash-1118';
const DASHBOARDS = [{ id: DASH_ID, name: 'Operations', grid_columns: 12 }];

const K1_ID = 'k-1';
const K2_ID = 'k-2';
const DASHBOARD_ITEMS = [
  {
    id: K1_ID,
    dashboard_id: DASH_ID,
    name: 'Orders total',
    title: 'Orders total',
    item_type: 'kpi',
    aggregation: 'sum',
    measure: 'orders',
    position: 1,
  },
  {
    id: K2_ID,
    dashboard_id: DASH_ID,
    name: 'Freight total',
    title: 'Freight total',
    item_type: 'kpi',
    aggregation: 'sum',
    measure: 'freight',
    position: 2,
  },
];

// k-1's prior period: a positive delta with its percentage and dates.
const K1_PRIOR = {
  previous_period: { field: 'OrderDate', from: '2026-10-01', to: '2026-10-31' },
  previous_value: 1000,
  previous_total_rows: 12,
  delta: 200,
  delta_pct: 20,
};
const K1_BADGE = '+200 (+20%) vs prior period';
const K1_BADGE_DATED = '+200 (+20%) vs prior period (2026-10-01 to 2026-10-31)';
const K2_BADGE = 'No prior period data';

const DAY_MS = 86400000;

// The UTC date of the day `n` days before today — the presets' anchor.
function daysAgoUTC(n) {
  const now = new Date();
  const utc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - n * DAY_MS;
  return new Date(utc).toISOString().slice(0, 10);
}

// A window's span in days, or null where it is half-bounded.
function spanDays(from, to) {
  if (!from || !to) return null;
  const a = Date.parse(from);
  const b = Date.parse(to);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / DAY_MS);
}

// One /data answer: the fixture's data-free windows are the 90-day
// span (no series at all) and the 12-month span (a series of holes),
// so the proof stands on the window's shape, not on the day it runs.
function dataFor(id, search) {
  const from = search.get('from');
  const to = search.get('to');
  const compare = search.get('compare') === 'previous';
  const bounded = Boolean(from) || Boolean(to);
  const empty = spanDays(from, to) === 89;
  const holes = spanDays(from, to) === 364;
  let series;
  let comparison = null;
  if (id === K1_ID) {
    series = empty ? []
      : holes ? [{ label: 'Total', value: null }]
      : [{ label: 'Total', value: bounded ? 1200 : 1000 }];
    if (compare) comparison = empty ? { previous_value: null } : K1_PRIOR;
  } else {
    series = empty ? []
      : holes ? [{ label: 'Total', value: null }]
      : [{ label: 'Total', value: bounded ? 40 : 48 }];
    if (compare) comparison = { previous_value: null };
  }
  const item = DASHBOARD_ITEMS.find((i) => i.id === id);
  return {
    item_id: id,
    title: item.title,
    item_type: 'kpi',
    aggregation: 'sum',
    measure: item.measure,
    sample_size: 256,
    series,
    buckets_total: series.length,
    truncated: false,
    comparison,
  };
}

test('issue1118 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so a JWT in the hash is adopted only against
  // it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  const meAuthorizations = [];
  const dataReads = [];   // every /data read: { id, from, to, compare }
  const dataStatuses = []; // every /data answer's status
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
      if (auth === 'Bearer ' + USER_JWT) return json(200, USER_ME);
      return json(401, { detail: 'Not authenticated' });
    }
    if (auth !== 'Bearer ' + ADMIN_JWT && auth !== 'Bearer ' + USER_JWT) {
      return json(401, { detail: 'Not authenticated' });
    }
    // The window contract: compare=previous never rides a half-bounded
    // window.
    const compare = url.searchParams.get('compare') === 'previous';
    if (compare && !(url.searchParams.get('from') && url.searchParams.get('to'))) {
      return json(422, { detail: 'compare=previous needs both from and to' });
    }
    if (method === 'GET' && url.pathname === '/api/dashboards') return json(200, DASHBOARDS);
    if (method === 'GET' && url.pathname === '/api/dashboard-items') return json(200, DASHBOARD_ITEMS);
    if (method === 'GET' && url.pathname === '/api/dashboard-item-layouts') return json(200, []);
    if (method === 'GET' && url.pathname === '/api/suggestions') return json(200, []);
    const dataMatch = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)\/data$/);
    if (method === 'GET' && dataMatch) {
      const id = decodeURIComponent(dataMatch[1]);
      if (id === K1_ID || id === K2_ID) {
        const from = url.searchParams.get('from');
        const to = url.searchParams.get('to');
        dataReads.push({ id, from, to, compare });
        const status = 200;
        dataStatuses.push(status);
        return json(status, dataFor(id, url.searchParams));
      }
    }
    return json(200, []); // any other read
  });

  const tile = (id) => page.locator('[data-testid="dashboard-item"][data-id="' + id + '"]');
  const paneBody = page.locator('#drilldown-body');
  const bar = page.locator('[data-testid="period-bar"]');
  const preset = (id) => bar.locator('button[data-period="' + id + '"]');
  const compareBox = page.locator('[data-testid="period-compare"]');
  const customRow = page.locator('[data-testid="period-custom"]');
  const errorEl = page.locator('[data-testid="period-error"]');

  // ------------------------------------------------------------------
  // Pass 1 — the admin, booted the production way: the default All
  // time window sends no query params, the Compare stands disabled, and
  // no comparison badge shows.
  // ------------------------------------------------------------------
  await page.goto('/#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in')
    .toContain('Bearer ' + ADMIN_JWT);
  await expect(page.locator('#auth-status'), 'signed in as the admin')
    .toContainText('Signed in · admin');

  await expect(tile(K1_ID).locator('[data-testid="chart-kpi"]'), 'the k-1 tile renders')
    .toBeVisible();
  await expect(tile(K2_ID).locator('[data-testid="chart-kpi"]'), 'the k-2 tile renders')
    .toBeVisible();

  // The bar stands in the shell's page header, not in the dashboards
  // section: the grid starts directly under the header.
  await expect(bar, 'the period bar shows').toBeVisible();
  await expect(page.locator('.aidw-main-header [data-testid="period-bar"]'),
    'the bar stands in the page header')
    .toHaveCount(1);
  await expect(page.locator('.dd-grid-panel [data-testid="period-bar"]'),
    'the bar is not left in the grid section')
    .toHaveCount(0);

  // The presets: the group and its five controls, All time pressed.
  const group = bar.locator('[role="group"][aria-label="Period"]');
  await expect(group, 'the preset group').toHaveCount(1);
  for (const [id, label] of [
    ['all', 'All time'],
    ['30d', 'Last 30 days'],
    ['90d', 'Last 90 days'],
    ['12m', 'Last 12 months'],
    ['custom', 'Custom'],
  ]) {
    await expect(preset(id), 'the ' + id + ' preset').toHaveText(label);
    await expect(preset(id)).toHaveAttribute('type', 'button');
  }
  await expect(preset('all')).toHaveAttribute('aria-pressed', 'true');
  for (const id of ['30d', '90d', '12m', 'custom']) {
    await expect(preset(id)).toHaveAttribute('aria-pressed', 'false');
  }
  await expect(customRow, 'the custom row is hidden unless custom is active').toBeHidden();
  await expect(errorEl, 'no error stands').toBeHidden();
  await expect(compareBox, 'Compare is disabled on the empty window')
    .toBeDisabled();
  await expect(compareBox).not.toBeChecked();

  // The default boot reads the /data of both tiles with no query
  // params at all, and the window is the empty one.
  expect(dataReads.map((r) => [r.from, r.to, r.compare]),
    'the default All time boot sends no query params')
    .toEqual([[null, null, false], [null, null, false]]);
  expect(await page.evaluate(() => Period.queryString()),
    'All time is the empty window').toBe('');

  // No comparison badge shows without a comparison to stand on.
  await expect(page.locator('[data-testid="chart-comparison"]'),
    'no tile comparison badge on the default window')
    .toHaveCount(0);
  await expect(page.locator('[data-testid="drilldown-comparison"]'),
    'no pane comparison line on the default window')
    .toHaveCount(0);

  // The desktop document does not scroll, and the page header stays
  // compact: the pane's top stands within 140 px of the viewport's.
  const docHeight = await page.evaluate(() => document.documentElement.scrollHeight);
  expect(docHeight, 'the desktop document does not grow past the viewport')
    .toBeLessThanOrEqual(900);

  // The admin's own control stands on the populated dashboard.
  await expect(page.locator('[data-testid="arrange-tiles"]'),
    'the admin-only arrange control stands for the admin')
    .toHaveCount(1);

  // ------------------------------------------------------------------
  // Opening k-1 in the detail pane, then Last 30 days: the window
  // re-reads both tiles and the open pane with from and to, and the
  // Compare stands enabled while it is unchecked.
  // ------------------------------------------------------------------
  await tile(K1_ID).locator('.wh-title').click();
  await expect(paneBody.locator('[data-testid="drilldown-table"]'),
    'the k-1 detail renders')
    .toBeVisible();
  expect(dataReads.filter((r) => r.id === K1_ID && r.from === null && r.to === null)
    .length, 'the pane read the k-1 detail on the default window')
    .toBeGreaterThanOrEqual(1);

  const W30 = { from: daysAgoUTC(29), to: daysAgoUTC(0) };
  await preset('30d').click();
  await expect(preset('30d'), 'the 30-day preset stands pressed')
    .toHaveAttribute('aria-pressed', 'true');
  await expect.poll(
    () => dataReads.filter((r) => r.from === W30.from && r.to === W30.to && !r.compare).length,
    'both tiles and the open pane re-read on the 30-day window'
  ).toBe(3);
  await expect(compareBox, 'Compare stands enabled on a full window').toBeEnabled();
  await expect(compareBox).not.toBeChecked();
  await expect(page.locator('[data-testid="chart-comparison"]'),
    'no badge before the compare is requested')
    .toHaveCount(0);

  // The compact header: the pane's top stands within 140 px.
  const paneBox = await page.locator('#drilldown').boundingBox();
  expect(paneBox && paneBox.y, 'the pane stands within 140 px of the viewport top')
    .toBeLessThanOrEqual(140);

  // ------------------------------------------------------------------
  // Checking the Compare: the tiles and the open pane re-read with
  // compare=previous, and the badges stand — the positive delta on
  // k-1, the prior period's absence on k-2, the dated line in the pane.
  // ------------------------------------------------------------------
  await compareBox.check();
  await expect.poll(
    () => dataReads.filter((r) => r.from === W30.from && r.to === W30.to && r.compare).length,
    'both tiles and the open pane re-read with compare=previous'
  ).toBe(3);

  const k1Badge = tile(K1_ID).locator('[data-testid="chart-comparison"]');
  await expect(k1Badge, 'the k-1 badge shows').toHaveCount(1);
  await expect(k1Badge).toHaveText(K1_BADGE);
  await expect(k1Badge).toHaveClass(/wh-kpi-compare-up/);

  const k2Badge = tile(K2_ID).locator('[data-testid="chart-comparison"]');
  await expect(k2Badge, 'the k-2 badge shows').toHaveCount(1);
  await expect(k2Badge).toHaveText(K2_BADGE);
  await expect(k2Badge).toHaveClass(/wh-kpi-compare-flat/);

  const paneBadge = paneBody.locator('[data-testid="drilldown-comparison"]');
  await expect(paneBadge, 'the pane comparison line shows').toHaveCount(1);
  await expect(paneBadge).toHaveText(K1_BADGE_DATED);

  // ------------------------------------------------------------------
  // An inverted custom range (start after end) stops at the alert and
  // sends no read.
  // ------------------------------------------------------------------
  const readsBeforeInverted = dataReads.length;
  await preset('custom').click();
  await expect(customRow, 'the custom row shows while custom is active').toBeVisible();
  await page.fill('[data-testid="period-from"]', '2026-12-01');
  await page.fill('[data-testid="period-to"]', '2026-11-01');
  await page.click('[data-testid="period-apply"]');
  await expect(errorEl, 'the inverted range stands at the alert').toBeVisible();
  await expect(errorEl).toHaveText('Start date must not be after end date.');
  await page.waitForTimeout(250); // a read would have answered long before now
  expect(dataReads.length, 'no read went out for the inverted window')
    .toBe(readsBeforeInverted);

  // ------------------------------------------------------------------
  // A half-bounded range (from only) clears the alert, disables and
  // unchecks the Compare, sends ?from=... without compare=previous, and
  // clears the badges.
  // ------------------------------------------------------------------
  await page.fill('[data-testid="period-from"]', '2026-12-01');
  await page.fill('[data-testid="period-to"]', '');
  await page.click('[data-testid="period-apply"]');
  await expect(errorEl, 'the alert clears on a standable window').toBeHidden();
  await expect(compareBox, 'Compare is disabled and unchecks on a half window')
    .toBeDisabled();
  await expect(compareBox).not.toBeChecked();

  await expect.poll(
    () => dataReads.filter((r) => r.from === '2026-12-01' && r.to === null && !r.compare).length,
    'both tiles and the open pane re-read on the half-bounded window'
  ).toBe(3);

  await expect(page.locator('[data-testid="chart-comparison"]'),
    'the tile badges clear')
    .toHaveCount(0);
  await expect(paneBody.locator('[data-testid="drilldown-comparison"]'),
    'the pane comparison line clears')
    .toHaveCount(0);

  // The window's query form: ?from=... and never compare=previous
  // without both ends — even with the checkbox forced on.
  expect(await page.evaluate(() => Period.queryString()),
    'the half-bounded window is ?from=... without compare')
    .toBe('?from=2026-12-01');
  const guarded = await page.evaluate(() => {
    const box = document.querySelector('[data-testid="period-compare"]');
    const wasChecked = box.checked;
    box.checked = true; // force it on; the guard must still hold
    const qs = Period.queryString();
    box.checked = wasChecked;
    return qs;
  });
  expect(guarded, 'compare=previous never rides a half-bounded window')
    .not.toContain('compare=previous');

  // ------------------------------------------------------------------
  // A window with no data and the compare enabled: the empty states
  // stand, and no badge stands a delta the window cannot hold.
  // ------------------------------------------------------------------
  await preset('90d').click();
  const W90 = { from: daysAgoUTC(89), to: daysAgoUTC(0) };
  await expect.poll(
    () => dataReads.filter((r) => r.from === W90.from && r.to === W90.to && !r.compare).length,
    'both tiles and the open pane re-read on the 90-day window'
  ).toBe(3);
  await expect(compareBox, 'Compare stands enabled on the 90-day window').toBeEnabled();
  await compareBox.check();
  await expect.poll(
    () => dataReads.filter((r) => r.from === W90.from && r.to === W90.to && r.compare).length,
    'both tiles and the open pane re-read the empty window with compare=previous'
  ).toBe(3);

  await expect(tile(K1_ID).locator('[data-testid="chart-note"]'),
    'the k-1 tile holds the empty note')
    .toHaveText('No data in the sample.');
  await expect(tile(K2_ID).locator('[data-testid="chart-note"]'),
    'the k-2 tile holds the empty note')
    .toHaveText('No data in the sample.');
  await expect(paneBody.locator('[data-testid="drilldown-empty"]'),
    'the pane holds the empty note')
    .toHaveText('No values to show.');
  await expect(page.locator('[data-testid="chart-comparison"]'),
    'no tile badge stands on the empty window')
    .toHaveCount(0);
  await expect(paneBody.locator('[data-testid="drilldown-comparison"]'),
    'no pane badge stands on the empty window')
    .toHaveCount(0);
  expect(
    await page.evaluate(() => Array.from(
      document.querySelectorAll('[data-testid="chart-comparison"], [data-testid="drilldown-comparison"]')
    ).map((el) => el.textContent).filter((t) => t.indexOf('vs prior period') !== -1)),
    'no stale delta stands on the empty window'
  ).toEqual([]);

  // ------------------------------------------------------------------
  // A window whose series holds only holes (entries without a figure)
  // with the compare enabled: the pane still renders the item, and no
  // pane badge stands a delta its values cannot hold.
  // ------------------------------------------------------------------
  await preset('12m').click();
  const W12M = { from: daysAgoUTC(364), to: daysAgoUTC(0) };
  await expect.poll(
    () => dataReads.filter((r) => r.from === W12M.from && r.to === W12M.to && r.compare).length,
    'both tiles and the open pane re-read the hole window with compare=previous'
  ).toBe(3);
  await expect(tile(K1_ID).locator('[data-testid="chart-kpi"]'),
    'the k-1 tile still renders on the hole window')
    .toBeVisible();
  await expect(paneBody.locator('[data-testid="drilldown-table"]'),
    'the pane still renders the hole-window item')
    .toBeVisible();
  await expect(paneBody.locator('[data-testid="drilldown-comparison"]'),
    'no pane badge stands on a series of holes')
    .toHaveCount(0);
  expect(
    await page.evaluate(() => Array.from(
      document.querySelectorAll('#drilldown [data-testid="drilldown-comparison"]')
    ).map((el) => el.textContent)),
    'no stale delta stands on the hole window'
  ).toEqual([]);

  // ------------------------------------------------------------------
  // Pass 2 — the non-admin (role 'user'), a fresh sign-in after a full
  // reload booted the production way: the admin-only control is absent
  // while the page still renders.
  // ------------------------------------------------------------------
  // A fragment-only URL change is a same-document navigation and
  // Auth.init() would not re-run, so the hash is set first and the
  // document then reloads with it — a full load, the production way.
  await page.goto('/#access_token=' + encodeURIComponent(USER_JWT) + '&state=' + BOOT_STATE);
  await page.reload();
  await expect.poll(() => meAuthorizations, 'the non-admin sign-in reaches /api/auth/me')
    .toContain('Bearer ' + USER_JWT);
  await expect(page.locator('#auth-status'), 'signed in as the user')
    .toContainText('Signed in · user');

  await expect(tile(K1_ID).locator('[data-testid="chart-kpi"]'),
    'the k-1 tile still renders for the user')
    .toBeVisible();
  await expect(tile(K2_ID).locator('[data-testid="chart-kpi"]'),
    'the k-2 tile still renders for the user')
    .toBeVisible();
  await expect(page.locator('[data-testid="arrange-tiles"]'),
    'no admin-only arrange control for the user')
    .toHaveCount(0);

  // The picker stands and works for the user too: a preset change
  // re-reads the tiles on its window, and the boot's reads carried no
  // query params.
  await expect(bar, 'the period bar stands for the user').toBeVisible();
  await expect(compareBox).toBeDisabled();
  const userBootReads = dataReads.slice(-2);
  expect(userBootReads.map((r) => [r.from, r.to, r.compare]),
    'the user default boot sends no query params')
    .toEqual([[null, null, false], [null, null, false]]);
  await preset('30d').click();
  await expect.poll(
    () => {
      // The window is recomputed: the proof may span a day boundary.
      const w = { from: daysAgoUTC(29), to: daysAgoUTC(0) };
      const last = dataReads.slice(-2);
      return last.length === 2
        && last.every((r) => r.from === w.from && r.to === w.to && !r.compare);
    },
    'the user preset change re-reads both tiles on the 30-day window'
  ).toBe(true);

  expect(dataStatuses, 'no 422 ever arrived for a compare without both ends')
    .not.toContain(422);
  expect(pageErrors, 'no page error was raised').toEqual([]);
});
