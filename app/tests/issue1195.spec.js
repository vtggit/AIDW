'use strict';

// Proof for issue #1195 — the currencies in a caption, and a long part
// breaking well.  Charts.caption(d) reads the answer's `currencies`:
// one entry per currency with its value, and one whose currency is
// null for the rows that name none.  One currency and no entry
// without one stands behind the measure, before the axis — `Sum of
// Amount in EUR by Country`; any other list with at least one
// currency gives a part of its own after the first one — `adds` for
// a sum, `averages` for an average, the number of currencies when
// there are several, the first four of them in list order with their
// values as the charts' figures stand, `and N more` when there are
// more than four, and the value without a currency when there is
// one.  Without the key, with an empty list, with a list naming no
// currency, or for a count, the caption stands as before, and the
// live sample is read the same way.  A part of more than 32
// characters flows as inline text, breaking at its spaces, while a
// shorter part stays in a box of its own; every dot stands on the
// line of the word before it.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, an admin for /api/auth/me, one dashboard with a tile per
// case below, and each item's data.  On the dashboard page, at
// 1440x900 and at 390x844: every caption with its whole text, each
// part in a span of its own and inside its tile, every dot on the
// line of the word before it, a part of at most 32 characters on one
// line, a list of currencies breaking on the phone, and the detail
// pane of the six currencies showing the same caption by the same
// rules.  Then, as a role 'user' non-admin booted the production
// way, the admin-only controls are absent while the page still
// renders.  No page error is raised.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
const ADMIN_JWT = 'ca1195-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const VIEWER_JWT = 'ca1195-viewer.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const VIEWER_ME = { authenticated: true, user: { id: 9, username: 'user', roles: ['user'] } };

const DASH_ID = 'dash-1195';
const REFRESHED = '2026-12-12T07:30:00Z';
const STAMP = '2026-12-12 07:30 UTC';
const LANDED = { source: 'landed', total_rows: 24299, sample_size: 24299, refreshed_at: REFRESHED };
const SAMPLE = { sample_size: 200 };

const THREE = [
  { currency: 'USD', value: 150, rows: 2 },
  { currency: 'EUR', value: 20.5, rows: 1 },
  { currency: 'JPY', value: 9000, rows: 1 },
];
const THREE_WITH_NONE = [
  { currency: 'USD', value: 150, rows: 2 },
  { currency: null, value: 10, rows: 2 },
  { currency: 'EUR', value: 20.5, rows: 1 },
  { currency: 'JPY', value: 9000, rows: 1 },
];
const SIX_WITH_NONE = [
  { currency: 'USD', value: 150, rows: 2 },
  { currency: null, value: 10, rows: 2 },
  { currency: 'EUR', value: 20.5, rows: 1 },
  { currency: 'JPY', value: 9000, rows: 1 },
  { currency: 'CHF', value: 42, rows: 1 },
  { currency: 'GBP', value: 33.25, rows: 1 },
  { currency: 'AUD', value: 100, rows: 1 },
];

const ITEMS = [
  { id: 'item-1195-eur-kpi', dashboard_id: DASH_ID, item_type: 'kpi', title: 'Amount in EUR', position: 1 },
  { id: 'item-1195-eur-bar', dashboard_id: DASH_ID, item_type: 'bar', title: 'Amount by country', position: 2 },
  { id: 'item-1195-three-kpi', dashboard_id: DASH_ID, item_type: 'kpi', title: 'Amount, three currencies', position: 3 },
  { id: 'item-1195-three-line', dashboard_id: DASH_ID, item_type: 'line', title: 'Amount by day', position: 4 },
  { id: 'item-1195-three-bar-null', dashboard_id: DASH_ID, item_type: 'bar', title: 'Amount by supplier', position: 5 },
  { id: 'item-1195-avg-three', dashboard_id: DASH_ID, item_type: 'kpi', title: 'Average amount', position: 6 },
  { id: 'item-1195-six-null', dashboard_id: DASH_ID, item_type: 'bar', title: 'Amount by country, six currencies', position: 7 },
  { id: 'item-1195-one-plus-null', dashboard_id: DASH_ID, item_type: 'kpi', title: 'Amount, one currency and none', position: 8 },
  { id: 'item-1195-null-only', dashboard_id: DASH_ID, item_type: 'kpi', title: 'Amount, no currency', position: 9 },
  { id: 'item-1195-empty-list', dashboard_id: DASH_ID, item_type: 'kpi', title: 'Amount, empty currencies', position: 10 },
  { id: 'item-1195-no-key', dashboard_id: DASH_ID, item_type: 'kpi', title: 'Amount, no currencies key', position: 11 },
  { id: 'item-1195-live-three', dashboard_id: DASH_ID, item_type: 'line', title: 'Live amount by day', position: 12 },
  { id: 'item-1195-count', dashboard_id: DASH_ID, item_type: 'bar', title: 'Rows by country', position: 13 },
  { id: 'item-1195-duplicates', dashboard_id: DASH_ID, item_type: 'kpi', title: 'Amount, duplicate currencies', position: 14 },
];

const KPI_SERIES = [{ label: 'Total Amount', value: 9171 }];
const COUNTRY_SERIES = [
  { label: 'France', value: 4821 },
  { label: 'Germany', value: 2913 },
  { label: 'Spain', value: 1437 },
];
const SUPPLIER_SERIES = [
  { label: 'Romeral', value: 4123 },
  { label: 'Vaughan', value: 2876 },
  { label: 'Bertrand', value: 2172 },
];
const DAY_SERIES = [
  { label: '2026-12-09', value: 4821.4 },
  { label: '2026-12-10', value: 5103.1 },
  { label: '2026-12-11', value: 4954.7 },
];

const DATA = {
  'item-1195-eur-kpi': Object.assign({
    title: 'Amount in EUR', item_type: 'kpi', aggregation: 'sum', measure: 'Amount',
    series: KPI_SERIES, buckets_total: 1, truncated: false,
    currencies: [{ currency: 'EUR', value: 9171, rows: 24 }],
  }, LANDED),
  'item-1195-eur-bar': Object.assign({
    title: 'Amount by country', item_type: 'bar', aggregation: 'sum', measure: 'Amount',
    dimension: 'Country', series: COUNTRY_SERIES, buckets_total: 3, truncated: false,
    currencies: [{ currency: 'EUR', value: 9171, rows: 24 }],
  }, LANDED),
  'item-1195-three-kpi': Object.assign({
    title: 'Amount, three currencies', item_type: 'kpi', aggregation: 'sum', measure: 'Amount',
    series: KPI_SERIES, buckets_total: 1, truncated: false, currencies: THREE,
  }, LANDED),
  'item-1195-three-line': Object.assign({
    title: 'Amount by day', item_type: 'line', aggregation: 'sum', measure: 'Amount',
    dimension: 'OrderDate', grain: 'day', series: DAY_SERIES, buckets_total: 3, truncated: false,
    currencies: THREE,
  }, LANDED),
  'item-1195-three-bar-null': Object.assign({
    title: 'Amount by supplier', item_type: 'bar', aggregation: 'sum', measure: 'Amount',
    dimension: 'Supplier', series: SUPPLIER_SERIES, buckets_total: 3, truncated: false,
    currencies: THREE_WITH_NONE,
  }, LANDED),
  'item-1195-avg-three': Object.assign({
    title: 'Average amount', item_type: 'kpi', aggregation: 'avg', measure: 'Amount',
    series: [{ label: 'Average Amount', value: 310.5 }], buckets_total: 1, truncated: false,
    currencies: [
      { currency: 'USD', value: 75, rows: 2 },
      { currency: 'EUR', value: 20.5, rows: 1 },
      { currency: 'JPY', value: 9000, rows: 1 },
    ],
  }, LANDED),
  'item-1195-six-null': Object.assign({
    title: 'Amount by country, six currencies', item_type: 'bar', aggregation: 'sum',
    measure: 'Amount', dimension: 'Country', series: COUNTRY_SERIES, buckets_total: 3,
    truncated: false, currencies: SIX_WITH_NONE,
  }, LANDED),
  'item-1195-one-plus-null': Object.assign({
    title: 'Amount, one currency and none', item_type: 'kpi', aggregation: 'sum', measure: 'Amount',
    series: KPI_SERIES, buckets_total: 1, truncated: false,
    currencies: [
      { currency: 'EUR', value: 9171, rows: 24 },
      { currency: null, value: 10, rows: 2 },
    ],
  }, LANDED),
  'item-1195-null-only': Object.assign({
    title: 'Amount, no currency', item_type: 'kpi', aggregation: 'sum', measure: 'Amount',
    series: KPI_SERIES, buckets_total: 1, truncated: false,
    currencies: [{ currency: null, value: 10, rows: 2 }],
  }, LANDED),
  'item-1195-empty-list': Object.assign({
    title: 'Amount, empty currencies', item_type: 'kpi', aggregation: 'sum', measure: 'Amount',
    series: KPI_SERIES, buckets_total: 1, truncated: false, currencies: [],
  }, LANDED),
  'item-1195-no-key': Object.assign({
    title: 'Amount, no currencies key', item_type: 'kpi', aggregation: 'sum', measure: 'Amount',
    series: KPI_SERIES, buckets_total: 1, truncated: false,
  }, LANDED),
  'item-1195-live-three': Object.assign({
    title: 'Live amount by day', item_type: 'line', aggregation: 'sum', measure: 'Amount',
    dimension: 'OrderDate', grain: 'day', series: DAY_SERIES, buckets_total: 3, truncated: false,
    currencies: THREE,
  }, SAMPLE),
  'item-1195-count': Object.assign({
    title: 'Rows by country', item_type: 'bar', aggregation: 'count', dimension: 'Country',
    series: COUNTRY_SERIES, buckets_total: 3, truncated: false,
    currencies: [
      { currency: 'EUR', value: 9171, rows: 24 },
      { currency: 'USD', value: 150, rows: 2 },
    ],
  }, LANDED),
  'item-1195-duplicates': Object.assign({
    title: 'Amount, duplicate currencies', item_type: 'kpi', aggregation: 'sum', measure: 'Amount',
    series: KPI_SERIES, buckets_total: 1, truncated: false,
    currencies: [
      { currency: 'USD', value: 150, rows: 2 },
      { currency: 'USD', value: 150, rows: 2 },
      { currency: 'EUR', value: 20.5, rows: 1 },
    ],
  }, LANDED),
};

const THREE_PART = 'adds 3 currencies: USD 150, EUR 20.5, JPY 9,000';
const CAPTIONS = {
  'item-1195-eur-kpi': `Sum of Amount in EUR · 24,299 rows · refreshed ${STAMP}`,
  'item-1195-eur-bar': `Sum of Amount in EUR by Country · 24,299 rows · refreshed ${STAMP}`,
  'item-1195-three-kpi': `Sum of Amount · ${THREE_PART} · 24,299 rows · refreshed ${STAMP}`,
  'item-1195-three-line': `Sum of Amount by day · ${THREE_PART} · 24,299 rows · refreshed ${STAMP}`,
  'item-1195-three-bar-null': `Sum of Amount by Supplier · adds 3 currencies: USD 150, EUR 20.5, JPY 9,000, 10 without a currency · 24,299 rows · refreshed ${STAMP}`,
  'item-1195-avg-three': `Average Amount · averages 3 currencies: USD 75, EUR 20.5, JPY 9,000 · 24,299 rows · refreshed ${STAMP}`,
  'item-1195-six-null': `Sum of Amount by Country · adds 6 currencies: USD 150, EUR 20.5, JPY 9,000, CHF 42, and 2 more, 10 without a currency · 24,299 rows · refreshed ${STAMP}`,
  'item-1195-one-plus-null': `Sum of Amount · adds EUR 9,171, 10 without a currency · 24,299 rows · refreshed ${STAMP}`,
  'item-1195-null-only': `Sum of Amount · 24,299 rows · refreshed ${STAMP}`,
  'item-1195-empty-list': `Sum of Amount · 24,299 rows · refreshed ${STAMP}`,
  'item-1195-no-key': `Sum of Amount · 24,299 rows · refreshed ${STAMP}`,
  'item-1195-live-three': `Sum of Amount by day · ${THREE_PART} · a sample of 200 rows, not a total`,
  'item-1195-count': `Rows by Country · 24,299 rows · refreshed ${STAMP}`,
  'item-1195-duplicates': `Sum of Amount · adds 3 currencies: USD 150, USD 150, EUR 20.5 · 24,299 rows · refreshed ${STAMP}`,
};

test('issue1195 freeform', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await page.setViewportSize({ width: 1440, height: 900 });

  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const auth = request.headers()['authorization'] || null;
    if (!url.pathname.startsWith('/api/')) {
      route.continue();
      return;
    }
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      if (auth === 'Bearer ' + ADMIN_JWT) return json(200, ADMIN_ME);
      if (auth === 'Bearer ' + VIEWER_JWT) return json(200, VIEWER_ME);
      return json(401, { detail: 'Not authenticated' });
    }
    if (auth !== 'Bearer ' + ADMIN_JWT && auth !== 'Bearer ' + VIEWER_JWT) {
      return json(401, { detail: 'Not authenticated' });
    }
    const dataMatch = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)\/data$/);
    if (dataMatch) {
      const id = decodeURIComponent(dataMatch[1]);
      return DATA[id] ? json(200, DATA[id]) : json(404, { detail: 'Not found' });
    }
    if (url.pathname === '/api/dashboards') {
      return json(200, [{ id: DASH_ID, name: 'Operations', grid_columns: 12 }]);
    }
    if (url.pathname === '/api/dashboard-items') return json(200, ITEMS);
    return json(200, []);
  });

  const gotoDashboard = (token) =>
    page.goto('/#access_token=' + encodeURIComponent(token) + '&state=' + BOOT_STATE);
  const tile = (id) => page.locator(`[data-testid="dashboard-item"][data-id="${id}"]`);
  const meta = (id) => tile(id).locator('[data-testid="chart-meta"]');

  // A caption's parts and its dots, measured as they stand: each
  // part's fragments, and each separator's fragments against the
  // last fragment of the part before it.
  const inspect = (rootSelector, boundarySelector) => page.evaluate(
    ([rootSelector, boundarySelector]) => {
      const root = document.querySelector(rootSelector);
      const boundary = document.querySelector(boundarySelector);
      const b = boundary.getBoundingClientRect();
      const parts = [];
      const separators = [];
      let prev = null;
      // Each part stands in one group with the dot behind it.
      for (const node of [...root.childNodes].flatMap((group) => [...group.childNodes])) {
        if (node.nodeType === 1) {
          parts.push({
            tag: node.tagName,
            text: node.textContent,
            classes: [...node.classList],
            display: getComputedStyle(node).display,
            rects: [...node.getClientRects()].map((r) => ({
              top: r.top, bottom: r.bottom, left: r.left, right: r.right,
            })),
          });
          prev = node;
        } else if (node.nodeType === 3 && node.textContent.includes('·')) {
          const range = document.createRange();
          range.selectNodeContents(node);
          separators.push({
            text: node.textContent,
            rects: [...range.getClientRects()].map((r) => ({
              top: r.top, bottom: r.bottom, left: r.left, right: r.right,
            })),
            prevRects: prev ? [...prev.getClientRects()].map((r) => ({
              top: r.top, bottom: r.bottom, left: r.left, right: r.right,
            })) : [],
          });
        }
      }
      return { boundaryLeft: b.left, boundaryRight: b.right, parts, separators };
    },
    [rootSelector, boundarySelector]);

  const checkCaption = (info, text, flowsClass, label) => {
    const expected = text.split(' · ');
    expect(info.parts.map((p) => p.text), `${label}: each part, in order`)
      .toEqual(expected);
    for (const p of info.parts) {
      expect(p.tag, `${label}: the part ${JSON.stringify(p.text)} stands in a span of its own`)
        .toBe('SPAN');
      expect(p.rects.length, `${label}: the part ${JSON.stringify(p.text)} has fragments`)
        .toBeGreaterThan(0);
      for (const r of p.rects) {
        expect(r.left >= info.boundaryLeft - 1 && r.right <= info.boundaryRight + 1,
          `${label}: the part ${JSON.stringify(p.text)} stays inside its boundary`)
          .toBe(true);
      }
      if (p.text.length > 32) {
        expect(p.classes, `${label}: the part ${JSON.stringify(p.text)} flows`)
          .toContain(flowsClass);
        expect(p.display, `${label}: the flowing part ${JSON.stringify(p.text)} is inline`)
          .toBe('inline');
      } else {
        expect(p.classes, `${label}: the part ${JSON.stringify(p.text)} does not flow`)
          .not.toContain(flowsClass);
        expect(p.display, `${label}: the short part ${JSON.stringify(p.text)} stands in a box`)
          .toBe('inline-block');
        expect(p.rects.length, `${label}: the part ${JSON.stringify(p.text)} stands on one line`)
          .toBe(1);
      }
    }
    expect(info.separators.length, `${label}: one dot between each pair of parts`)
      .toBe(expected.length - 1);
    for (const sep of info.separators) {
      expect(sep.rects.length, `${label}: the dot has a fragment`).toBeGreaterThan(0);
      const lastPrev = sep.prevRects[sep.prevRects.length - 1];
      expect(lastPrev, `${label}: a part stands before the dot`).toBeDefined();
      expect(sep.rects.some((r) => Math.abs(r.top - lastPrev.top) <= 1.5),
        `${label}: the dot stands on the line of the word before it`)
        .toBe(true);
    }
  };

  // Whatever the font and however wide the caption is: a line may
  // break behind a dot, never before one.
  const dotsAtLineStart = (selector) => page.evaluate((selector) => {
    const root = document.querySelector(selector);
    const width = root.style.width;
    const found = [];
    for (let px = 160; px <= 480; px += 1) {
      root.style.width = px + 'px';
      for (const group of root.children) {
        const [part, dot] = group.childNodes;
        if (!dot) continue;
        const range = document.createRange();
        range.selectNodeContents(part);
        const lastLine = [...range.getClientRects()].pop();
        const at = dot.textContent.indexOf('\u00b7');
        range.setStart(dot, at);
        range.setEnd(dot, at + 1);
        if (range.getBoundingClientRect().top > lastLine.bottom - 3) {
          found.push(px + ' px: before the dot behind ' + part.textContent);
        }
      }
    }
    root.style.width = width;
    return found;
  }, selector);

  const checkPane = async () => {
    await tile('item-1195-six-null').locator('.wh-title').click();
    await expect(page.locator('#drilldown'), 'the detail pane opens').toBeVisible();
    const paneCaption = page.locator('#drilldown-body .dd-provenance');
    await expect(paneCaption, 'the pane shows the six-currencies caption')
      .toHaveText(CAPTIONS['item-1195-six-null']);
    const info = await inspect('#drilldown-body .dd-provenance', '#drilldown');
    expect(await dotsAtLineStart('#drilldown-body .dd-provenance'),
      'detail pane: no line starts with a dot').toEqual([]);
    expect(await dotsAtLineStart('[data-id="item-1195-six-null"] [data-testid="chart-meta"]'),
      'tile: no line starts with a dot').toEqual([]);
    checkCaption(info, CAPTIONS['item-1195-six-null'], 'dd-prov-flows', 'detail pane');
    const currencyPart = info.parts[1];
    expect(currencyPart.text, 'the pane currency part').toBe(
      'adds 6 currencies: USD 150, EUR 20.5, JPY 9,000, CHF 42, and 2 more, 10 without a currency');
    expect(currencyPart.rects.length, 'the pane currency list breaks')
      .toBeGreaterThan(1);
    await page.locator('#drilldown-close').click();
    await expect(page.locator('#drilldown'), 'the detail pane closes').toBeHidden();
  };

  const checkScenario = async () => {
    for (const [id, text] of Object.entries(CAPTIONS)) {
      await expect(meta(id), `the caption of ${id}`).toHaveText(text);
    }
    for (const [id, text] of Object.entries(CAPTIONS)) {
      const info = await inspect(
        `[data-testid="dashboard-item"][data-id="${id}"] [data-testid="chart-meta"]`,
        `[data-testid="dashboard-item"][data-id="${id}"]`);
      checkCaption(info, text, 'wh-chart-meta-flows', id);
    }
    await checkPane();
  };

  // ------------------------------------------------------------------
  // As the admin, at 1440x900 and then at 390x844.
  // ------------------------------------------------------------------
  await gotoDashboard(ADMIN_JWT);
  await expect(page.locator('#auth-status'), 'signed in as the admin').toHaveText('Signed in · admin');
  await expect(page.locator('[data-testid="dashboard-item"]'), 'a tile per case').toHaveCount(ITEMS.length);
  await expect(page.locator('[data-testid="chart"] .wh-skel'), 'every tile filled').toHaveCount(0);
  await checkScenario();

  await page.setViewportSize({ width: 390, height: 844 });
  await checkScenario();
  // On the phone a list of currencies breaks: the six-currencies
  // part flows over more than one line.
  const sixInfo = await inspect(
    '[data-testid="dashboard-item"][data-id="item-1195-six-null"] [data-testid="chart-meta"]',
    '[data-testid="dashboard-item"][data-id="item-1195-six-null"]');
  expect(sixInfo.parts[1].rects.length, 'on the phone the list of currencies breaks')
    .toBeGreaterThan(1);

  // ------------------------------------------------------------------
  // Identity — a role 'user' non-admin, a second pass after a full
  // reload booted the production way: the token in the URL hash
  // against the stored state, /api/auth/config and /api/auth/me
  // answered for that user — the admin-only controls are absent
  // while the page still renders.
  // ------------------------------------------------------------------
  await page.goto('/studio.html');
  await gotoDashboard(VIEWER_JWT);
  await expect(page.locator('#auth-status'), 'the page renders, signed in as the non-admin')
    .toHaveText('Signed in · user');
  await expect(page.locator('[data-testid="dashboard-item"]'), 'the tiles still render for a non-admin')
    .toHaveCount(ITEMS.length);
  await expect(page.locator('[data-testid="chart"] .wh-skel'), 'every tile filled for a non-admin')
    .toHaveCount(0);
  await expect(meta('item-1195-six-null'), 'the six-currencies caption still shows')
    .toHaveText(CAPTIONS['item-1195-six-null']);
  await expect(page.locator('[data-requires-role="admin"]'), 'no admin-only control for a non-admin')
    .toHaveCount(0);
  await expect(page.locator('[data-testid="arrange-tiles"]'), 'no arrange control for a non-admin')
    .toHaveCount(0);
  await expect(page.locator('[data-testid="rename-dashboard"]'), 'no rename control for a non-admin')
    .toHaveCount(0);
  await expect(page.locator('[data-testid="delete-dashboard"]'), 'no delete control for a non-admin')
    .toHaveCount(0);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
