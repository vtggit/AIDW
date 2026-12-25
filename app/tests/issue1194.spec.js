'use strict';

// Proof for issue #1194 — the caption's last-load part
// (app/js/charts.js, Charts.caption): for an answer from landed
// rows with a `last_load`, one more part stands last, after the
// refreshed part — `last load failed <stamp>` when the load failed
// (its `finished_at` stamped as the refreshed part stamps its time,
// or `last load failed` without one), and otherwise
// `more rows to load` when the load was capped; a load that read to
// the end, a null or absent `last_load`, and an answer from the live
// sample get no such part. The tile and the detail pane draw the
// parts Charts.caption returns, so both show it.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, an admin for /api/auth/me, one dashboard with one tile per
// case — a failed load on a sum, on a count and on bars by country;
// a failed load marked capped too; a failed load without a time;
// three tiles with no extra part (a load that read to the end,
// `last_load` null, and `last_load` absent); a capped load on a
// line by day; and a live sample holding a failed `last_load`. At
// 1440 and at 390 px wide each caption has its whole text, each
// part stands in a SPAN of its own and inside its tile; the detail
// pane of the bars shows the same caption as their tile. Then a
// non-admin (role 'user'), booted the production way on a full
// reload, carries no admin-only control while the page still
// renders. No page error is raised.

const { test, expect } = require('@playwright/test');

test.setTimeout(120 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts one only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1194-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1194-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

const DASH_ID = 'dash-1194';
const REFRESHED = '2026-12-17T06:00:00Z';
const REFRESHED_PART = 'refreshed 2026-12-17 06:00 UTC';
const FAILED_AT = '2026-12-17T06:01:00Z';
const FAILED_PART = 'last load failed 2026-12-17 06:01 UTC';
const SEP = '\u00a0\u00b7 '; // a no-break space: the dot stays with the part before it

// One tile per case, with its whole expected caption as its parts.
// `includeLastLoad` is false only for the case whose answer has no
// `last_load` key at all; `lastLoad` may itself be null.
const CASES = [
  {
    id: 'sum-failed', title: 'Freight (sum)', item_type: 'kpi',
    aggregation: 'sum', measure: 'Freight', dimension: null, grain: null,
    series: [{ label: 'Freight', value: 1234 }],
    includeLastLoad: true,
    lastLoad: { status: 'failed', capped: false, finished_at: FAILED_AT },
    expected: ['Sum of Freight', '200 rows', REFRESHED_PART, FAILED_PART],
  },
  {
    id: 'count-failed', title: 'Rows by country', item_type: 'bar',
    aggregation: 'count', measure: null, dimension: 'ShipCountry', grain: null,
    series: [{ label: 'France', value: 42 }, { label: 'Germany', value: 31 }],
    includeLastLoad: true,
    lastLoad: { status: 'failed', capped: false, finished_at: FAILED_AT },
    expected: ['Rows by ShipCountry', '200 rows', REFRESHED_PART, FAILED_PART],
  },
  {
    id: 'bars-failed', title: 'Freight by country', item_type: 'bar',
    aggregation: 'sum', measure: 'Freight', dimension: 'ShipCountry', grain: null,
    series: [{ label: 'France', value: 1234 }, { label: 'Germany', value: 987 }],
    includeLastLoad: true,
    lastLoad: { status: 'failed', capped: false, finished_at: FAILED_AT },
    expected: ['Sum of Freight by ShipCountry', '200 rows', REFRESHED_PART, FAILED_PART],
  },
  {
    id: 'failed-capped', title: 'Freight (failed, capped)', item_type: 'kpi',
    aggregation: 'sum', measure: 'Freight', dimension: null, grain: null,
    series: [{ label: 'Freight', value: 1234 }],
    includeLastLoad: true,
    lastLoad: { status: 'failed', capped: true, finished_at: FAILED_AT },
    expected: ['Sum of Freight', '200 rows', REFRESHED_PART, FAILED_PART],
  },
  {
    id: 'failed-no-time', title: 'Freight (failed, no time)', item_type: 'kpi',
    aggregation: 'sum', measure: 'Freight', dimension: null, grain: null,
    series: [{ label: 'Freight', value: 1234 }],
    includeLastLoad: true,
    lastLoad: { status: 'failed', capped: false, finished_at: null },
    expected: ['Sum of Freight', '200 rows', REFRESHED_PART, 'last load failed'],
  },
  {
    id: 'read-to-end', title: 'Freight (load read to end)', item_type: 'kpi',
    aggregation: 'sum', measure: 'Freight', dimension: null, grain: null,
    series: [{ label: 'Freight', value: 1234 }],
    includeLastLoad: true,
    lastLoad: { status: 'succeeded', capped: false, finished_at: FAILED_AT },
    expected: ['Sum of Freight', '200 rows', REFRESHED_PART],
  },
  {
    id: 'last-load-null', title: 'Freight (no finished load)', item_type: 'kpi',
    aggregation: 'sum', measure: 'Freight', dimension: null, grain: null,
    series: [{ label: 'Freight', value: 1234 }],
    includeLastLoad: true,
    lastLoad: null,
    expected: ['Sum of Freight', '200 rows', REFRESHED_PART],
  },
  {
    id: 'last-load-absent', title: 'Freight (no last load key)', item_type: 'kpi',
    aggregation: 'sum', measure: 'Freight', dimension: null, grain: null,
    series: [{ label: 'Freight', value: 1234 }],
    includeLastLoad: false,
    expected: ['Sum of Freight', '200 rows', REFRESHED_PART],
  },
  {
    id: 'capped-line', title: 'Freight by day', item_type: 'line',
    aggregation: 'sum', measure: 'Freight', dimension: 'OrderDate', grain: 'day',
    series: [
      { label: '2026-12-15', value: 100 },
      { label: '2026-12-16', value: 120 },
      { label: '2026-12-17', value: 110 },
    ],
    includeLastLoad: true,
    lastLoad: { status: 'succeeded', capped: true, finished_at: FAILED_AT },
    expected: ['Sum of Freight by day', '200 rows', REFRESHED_PART, 'more rows to load'],
  },
  {
    // The live sample: no `source`, no `total_rows` — a failed
    // `last_load` (and a `refreshed_at`) change nothing.
    id: 'live-failed', title: 'Freight (live sample)', item_type: 'kpi',
    aggregation: 'sum', measure: 'Freight', dimension: null, grain: null,
    series: [{ label: 'Freight', value: 1234 }],
    includeLastLoad: true,
    lastLoad: { status: 'failed', capped: false, finished_at: FAILED_AT },
    live: true,
    expected: ['Sum of Freight', 'a sample of 200 rows, not a total'],
  },
];

const DASHBOARDS = [{ id: DASH_ID, name: 'Operations', grid_columns: 12 }];
const ITEMS = CASES.map((c, i) => ({
  id: c.id,
  dashboard_id: DASH_ID,
  name: c.title,
  title: c.title,
  item_type: c.item_type,
  aggregation: c.aggregation,
  measure: c.measure,
  dimension: c.dimension,
  position: i + 1,
}));

function dataFor(c) {
  const answer = {
    item_id: c.id,
    title: c.title,
    item_type: c.item_type,
    aggregation: c.aggregation,
    dimension: c.dimension,
    measure: c.measure,
    grain: c.grain,
    sample_size: 200,
    series: c.series,
    buckets_total: c.series.length,
    truncated: false,
    refreshed_at: REFRESHED,
  };
  if (!c.live) {
    answer.source = 'landed';
    answer.total_rows = 200;
  }
  if (c.includeLastLoad) answer.last_load = c.lastLoad;
  return answer;
}

const DATA = {};
for (const c of CASES) DATA[c.id] = dataFor(c);

test('issue1194 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so a JWT in the hash is adopted only
  // against it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];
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
      return auth === 'Bearer ' + expectedToken
        ? json(200, meBody)
        : json(401, { detail: 'Not authenticated' });
    }
    if (auth !== 'Bearer ' + expectedToken) {
      return json(401, { detail: 'Not authenticated' });
    }
    if (method === 'GET' && url.pathname === '/api/dashboards') return json(200, DASHBOARDS);
    if (method === 'GET' && url.pathname === '/api/dashboard-items') return json(200, ITEMS);
    if (method === 'GET' && url.pathname === '/api/dashboard-item-layouts') return json(200, []);
    if (method === 'GET' && url.pathname === '/api/suggestions') return json(200, []);
    const dataMatch = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)\/data$/);
    if (method === 'GET' && dataMatch) {
      const answer = DATA[decodeURIComponent(dataMatch[1])];
      if (answer) return json(200, answer);
    }
    return json(200, []); // any other read
  });

  const tile = (id) => page.locator('[data-testid="dashboard-item"][data-id="' + id + '"]');
  const caseById = (id) => CASES.find((c) => c.id === id);

  // Every caption: its whole text, one SPAN per part, and every
  // part inside its tile.
  const checkCaptions = async () => {
    for (const c of CASES) {
      await expect(tile(c.id).locator('[data-testid="chart-meta"]'),
        c.id + ' caption renders').toBeVisible();
      const geom = await tile(c.id).evaluate((el) => {
        const box = el.getBoundingClientRect();
        const meta = el.querySelector('[data-testid="chart-meta"]');
        return {
          text: meta ? meta.textContent : null,
          tile: { left: box.left, right: box.right, top: box.top, bottom: box.bottom },
          parts: meta ? [...meta.querySelectorAll('.wh-chart-meta-part')].map((p) => {
            const r = p.getBoundingClientRect();
            return {
              tag: p.tagName, text: p.textContent,
              left: r.left, right: r.right, top: r.top, bottom: r.bottom,
            };
          }) : [],
        };
      });
      expect(geom.text, c.id + ' whole caption').toBe(c.expected.join(SEP));
      expect(geom.parts.map((p) => p.text), c.id + ' caption parts').toEqual(c.expected);
      for (const p of geom.parts) {
        expect(p.tag, c.id + ' part ' + JSON.stringify(p.text) + ' stands in a SPAN').toBe('SPAN');
        expect(p.left >= geom.tile.left - 1, c.id + ' part ' + JSON.stringify(p.text) + ' stays inside its tile')
          .toBe(true);
        expect(p.right <= geom.tile.right + 1, c.id + ' part ' + JSON.stringify(p.text) + ' stays inside its tile')
          .toBe(true);
        expect(p.top >= geom.tile.top - 1, c.id + ' part ' + JSON.stringify(p.text) + ' stays inside its tile')
          .toBe(true);
        expect(p.bottom <= geom.tile.bottom + 1, c.id + ' part ' + JSON.stringify(p.text) + ' stays inside its tile')
          .toBe(true);
      }
    }
  };

  await page.goto('/#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in')
    .toContain('Bearer ' + ADMIN_JWT);
  await expect(page.locator('#auth-status'), 'signed in as the admin')
    .toContainText('Signed in · admin');
  await expect.poll(
    () => page.locator('[data-testid="chart-meta"]').count(),
    'every tile caption renders'
  ).toBe(CASES.length);

  // ------------------------------------------------------------------
  // 1440 px: every case's whole caption, part by part, inside tile.
  // ------------------------------------------------------------------
  await checkCaptions();

  // ------------------------------------------------------------------
  // The detail pane of the bars shows the same caption as their tile.
  // ------------------------------------------------------------------
  const bars = caseById('bars-failed');
  await tile(bars.id).locator('.wh-title').click();
  await expect(page.locator('#drilldown-body h3'), 'the pane shows the bars')
    .toHaveText(bars.title);
  await expect.poll(
    () => page.locator('#drilldown-body .dd-provenance .dd-prov-part').allTextContents(),
    'the pane caption answers'
  ).toEqual(bars.expected);
  await expect(page.locator('#drilldown-body .dd-provenance'), 'the pane whole caption')
    .toHaveText(bars.expected.join(SEP));
  const paneTags = await page.evaluate(
    () => [...document.querySelectorAll('#drilldown-body .dd-provenance .dd-prov-part')]
      .map((p) => p.tagName)
  );
  expect(paneTags, 'each pane part stands in a SPAN of its own')
    .toEqual(bars.expected.map(() => 'SPAN'));
  await page.locator('#drilldown-close').click();
  await expect(page.locator('#drilldown'), 'the pane closes').toBeHidden();

  // ------------------------------------------------------------------
  // 390 px: the same captions, parts still inside their tiles.
  // ------------------------------------------------------------------
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(
    () => page.locator('[data-testid="chart-meta"]').count(),
    'every tile caption still renders at 390 px'
  ).toBe(CASES.length);
  await checkCaptions();
  expect(await page.evaluate(() => document.documentElement.scrollWidth),
    'the document does not scroll sideways at 390 px').toBeLessThanOrEqual(390);

  // ------------------------------------------------------------------
  // A non-admin (role 'user'), booted the production way on a full
  // reload: no admin-only control, and the page still renders.
  // ------------------------------------------------------------------
  expectedToken = USER_JWT;
  meBody = USER_ME;
  await page.goto('/#access_token=' + encodeURIComponent(USER_JWT) + '&state=' + BOOT_STATE);
  await page.reload();
  await expect.poll(() => meAuthorizations, 'the non-admin sign-in reaches /api/auth/me')
    .toContain('Bearer ' + USER_JWT);
  await expect(page.locator('#auth-status'), 'signed in as the user')
    .toContainText('Signed in · user');
  await expect.poll(
    () => page.locator('[data-testid="chart-meta"]').count(),
    'every tile caption renders for the user'
  ).toBe(CASES.length);
  await expect(page.locator('[data-requires-role="admin"]'), 'no admin-only control for the user')
    .toHaveCount(0);
  await expect(page.locator('[data-testid="arrange-tiles"]'), 'no Arrange tiles for the user')
    .toHaveCount(0);
  await expect(page.locator('[data-testid="rename-dashboard"]'), 'no Rename for the user')
    .toHaveCount(0);
  await expect(page.locator('[data-testid="delete-dashboard"]'), 'no Delete for the user')
    .toHaveCount(0);
  await expect(page.locator('[data-testid="dashboard"]'), 'the dashboard still renders')
    .toHaveCount(1);
  await expect(page.locator('[data-testid="dashboard-item"]'), 'every tile still renders')
    .toHaveCount(CASES.length);
  await checkCaptions();

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
