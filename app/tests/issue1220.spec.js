'use strict';

// Proof for issue #1220 — details answers as tables.  The API is
// mocked through one page.route('**/api/**'), with an admin signed
// in and one dashboard of 12 columns holding six tiles: a details
// table of eight columns and 12 of 830 rows, a 4-column table with
// no date and two columns left out, a 4-column table from the live
// sample, a 4-column table with no rows, a bar chart, and a table
// whose answer holds a series.  At 1440 px the captions, the first
// table's headings and first eight rows, the side each column
// stands on and one line a row are checked, with the empty note
// and the last tile's plain list; the detail pane of the first
// table lists all 12 rows, wraps the long text, says the first 12
// are listed, and has Rename and Remove but no chart and no
// Export CSV; beside the open pane and at 390 px no table reaches
// out of its tile and the page does not scroll sideways; the first
// table's box scrolls with the arrow key once it has the focus.
// Then a non-admin (role 'user'), booted the production way on a
// full reload, carries no admin-only control while the page still
// renders.  No page error is raised.

const { test, expect } = require('@playwright/test');

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus || page.isClosed()) return;
  const stuck = await page.evaluate((markers) => Array.from(document.querySelectorAll('body *')).filter((el) => {
    if (el.children.length || el.closest('[data-loading-ok]')) return false;
    const t = (el.textContent || '').trim();
    if (!t || !markers.some((m) => t === m || t.startsWith(m))) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }).map((el) => {
    const p = el.closest('[data-panel]');
    const cls = (el.getAttribute('class') || '').trim().split(/\s+/)[0];
    return (p && p.getAttribute('data-panel')) || (el.tagName.toLowerCase() + (cls ? '.' + cls : ''));
  }), ["Loading data\u2026", "Loading data...", "Loading\u2026", "Loading..."]).catch(() => []);
  test.expect(stuck, `element(s) still showing a loading placeholder after the proof: ${stuck.join(', ')} -- every render path must reach a terminal state (data, an empty note or an error), or declare data-loading-ok`).toEqual([]);
});

test.setTimeout(120 * 1000);

const BOOT_STATE = 'ca-boot';
const ADMIN_JWT = 'ca1220-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1220-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

const DASH_ID = 'dash-1220';
const REFRESHED = '2026-12-17T06:00:00Z';
const REFRESHED_PART = 'refreshed 2026-12-17 06:00 UTC';
const SEP = ' \u00b7 ';

const ORDERS_ID = 'item-1220-orders';
const UNDATED_ID = 'item-1220-undated';
const LIVE_ID = 'item-1220-live';
const EMPTY_ID = 'item-1220-empty';
const BARS_ID = 'item-1220-bars';
const SERIES_ID = 'item-1220-series';

const LONG_TEXT = 'This order was placed by a customer who asked for the delivery to be left with the reception desk and called twice to confirm the address before the courier arrived.';
const HTML_TEXT = '<img src=x onerror=window.__pwned=1>';

const ORDERS_COLUMNS = [
  { name: 'OrderID', kind: 'number' },
  { name: 'Amount', kind: 'number' },
  { name: 'Price', kind: 'text' },
  { name: 'Note', kind: 'text' },
  { name: 'Shipped', kind: 'boolean' },
  { name: 'Comment', kind: 'text' },
  { name: 'Region', kind: 'text' },
  { name: 'Customer', kind: 'text' },
];

function orderRow(OrderID, Amount, Price, Note, Shipped, Comment, Region, Customer) {
  return { OrderID, Amount, Price, Note, Shipped, Comment, Region, Customer };
}

const ORDERS_ROWS = [
  orderRow(1001, 1234567, '12.3400', null, true, HTML_TEXT, 'North', 'Acme'),
  orderRow(1002, 42, '9.99', '', false, LONG_TEXT, 'South', 'Beta'),
  orderRow(1003, 1500.5, '100.00', 'Plain note', true, 'Second row comment', 'East', 'Gamma'),
  orderRow(1004, 77, '3.25', 'Checked', false, 'No comment', 'West', 'Delta'),
  orderRow(1005, 900, '19.99', 'Gift', true, 'Leave at door', 'North', 'Epsilon'),
  orderRow(1006, 1234, '45.10', null, false, 'Ring bell', 'South', 'Zeta'),
  orderRow(1007, 58, '7.50', 'Fragile', true, 'Keep upright', 'East', 'Eta'),
  orderRow(1008, 2200, '89.00', '', false, 'Second delivery', 'West', 'Theta'),
  orderRow(1009, 310, '12.00', 'Paid', true, 'Call on arrival', 'North', 'Iota'),
  orderRow(1010, 640, '27.75', null, true, 'Gate code noted', 'South', 'Kappa'),
  orderRow(1011, 91, '5.20', 'Reorder', false, 'Short address', 'East', 'Lambda'),
  orderRow(1012, 4800, '199.99', 'Bulk order', true, 'Forklift needed', 'West', 'Mu'),
];

const ORDERS = {
  item_id: ORDERS_ID,
  title: 'Orders detail',
  item_type: 'table',
  source: 'landed',
  sorted_by: 'OrderDate',
  total_rows: 830,
  refreshed_at: REFRESHED,
  last_load: { status: 'succeeded', capped: true, finished_at: REFRESHED },
  truncated: true,
  columns: ORDERS_COLUMNS,
  rows: ORDERS_ROWS,
};

const UNDATED = {
  item_id: UNDATED_ID,
  title: 'Undated detail',
  item_type: 'table',
  source: 'landed',
  period: null,
  refreshed_at: REFRESHED,
  withheld_columns: ['Email', 'Phone'],
  truncated: false,
  columns: [
    { name: 'Customer', kind: 'text' },
    { name: 'Region', kind: 'text' },
    { name: 'Quantity', kind: 'number' },
    { name: 'Note', kind: 'text' },
  ],
  rows: [
    { Customer: 'Acme', Region: 'North', Quantity: 3, Note: 'First' },
    { Customer: 'Beta', Region: 'South', Quantity: 5, Note: 'Second' },
    { Customer: 'Gamma', Region: 'East', Quantity: 2, Note: 'Third' },
  ],
};

const LIVE = {
  item_id: LIVE_ID,
  title: 'Live detail',
  item_type: 'table',
  source: 'live',
  sample_size: 200,
  withheld_columns: [],
  truncated: false,
  columns: [
    { name: 'OrderID', kind: 'number' },
    { name: 'Region', kind: 'text' },
    { name: 'Amount', kind: 'number' },
    { name: 'Note', kind: 'text' },
  ],
  rows: [
    { OrderID: 2001, Region: 'North', Amount: 120, Note: 'Live first' },
    { OrderID: 2002, Region: 'South', Amount: 95, Note: 'Live second' },
  ],
};

const EMPTY = {
  item_id: EMPTY_ID,
  title: 'Empty detail',
  item_type: 'table',
  source: 'landed',
  refreshed_at: REFRESHED,
  truncated: false,
  columns: [
    { name: 'OrderID', kind: 'number' },
    { name: 'Region', kind: 'text' },
    { name: 'Amount', kind: 'number' },
    { name: 'Note', kind: 'text' },
  ],
  rows: [],
};

const BARS = {
  item_id: BARS_ID,
  title: 'Orders by region',
  item_type: 'bar',
  aggregation: 'count',
  dimension: 'Region',
  measure: null,
  source: 'landed',
  total_rows: 830,
  refreshed_at: REFRESHED,
  truncated: false,
  buckets_total: 3,
  series: [
    { label: 'North', value: 42 },
    { label: 'South', value: 31 },
    { label: 'East', value: 18 },
  ],
};

const SERIES_TABLE = {
  item_id: SERIES_ID,
  title: 'Series as table',
  item_type: 'table',
  aggregation: 'count',
  dimension: 'Region',
  measure: null,
  source: 'landed',
  total_rows: 830,
  refreshed_at: REFRESHED,
  truncated: false,
  buckets_total: 3,
  series: [
    { label: 'North', value: 42 },
    { label: 'South', value: 31 },
    { label: 'East', value: 18 },
  ],
};

const DASHBOARDS = [{ id: DASH_ID, name: 'Operations', grid_columns: 12 }];

const ITEMS = [
  { id: ORDERS_ID, dashboard_id: DASH_ID, name: 'Orders detail', title: 'Orders detail', item_type: 'table', position: 1 },
  { id: UNDATED_ID, dashboard_id: DASH_ID, name: 'Undated detail', title: 'Undated detail', item_type: 'table', grid_col_span: 4, position: 2 },
  { id: LIVE_ID, dashboard_id: DASH_ID, name: 'Live detail', title: 'Live detail', item_type: 'table', grid_col_span: 4, position: 3 },
  { id: EMPTY_ID, dashboard_id: DASH_ID, name: 'Empty detail', title: 'Empty detail', item_type: 'table', grid_col_span: 4, position: 4 },
  { id: BARS_ID, dashboard_id: DASH_ID, name: 'Orders by region', title: 'Orders by region', item_type: 'bar', position: 5 },
  { id: SERIES_ID, dashboard_id: DASH_ID, name: 'Series as table', title: 'Series as table', item_type: 'table', position: 6 },
];

const DATA = {
  [ORDERS_ID]: ORDERS,
  [UNDATED_ID]: UNDATED,
  [LIVE_ID]: LIVE,
  [EMPTY_ID]: EMPTY,
  [BARS_ID]: BARS,
  [SERIES_ID]: SERIES_TABLE,
};

const EXPECTED_CAPTIONS = {
  [ORDERS_ID]: ['Newest rows by OrderDate', REFRESHED_PART, 'more rows to load'],
  [UNDATED_ID]: ['Rows loaded last', 'left out, flagged as personal data: Email, Phone', REFRESHED_PART],
  [LIVE_ID]: ['Rows'],
  [EMPTY_ID]: ['Rows loaded last', REFRESHED_PART],
  [BARS_ID]: ['Rows by Region', '830 rows', REFRESHED_PART],
  [SERIES_ID]: ['Rows by Region', '830 rows', REFRESHED_PART],
};

function formatCell(value) {
  if (value === null || value === undefined || value === '') return '\u2014';
  if (value === true) return 'Yes';
  if (value === false) return 'No';
  return String(value);
}

test('issue1220 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const auth = request.headers()['authorization'] || null;
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      meAuthorizations.push(auth);
      return auth === 'Bearer ' + expectedToken ? json(200, meBody) : json(401, { detail: 'Not authenticated' });
    }
    if (auth !== 'Bearer ' + expectedToken) return json(401, { detail: 'Not authenticated' });
    if (method === 'GET' && url.pathname === '/api/dashboards') return json(200, DASHBOARDS);
    if (method === 'GET' && url.pathname === '/api/dashboard-items') return json(200, ITEMS);
    if (method === 'GET' && url.pathname === '/api/dashboard-item-layouts') return json(200, []);
    if (method === 'GET' && url.pathname === '/api/suggestions') return json(200, []);
    const dataMatch = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)\/data$/);
    if (method === 'GET' && dataMatch) {
      const answer = DATA[decodeURIComponent(dataMatch[1])];
      if (answer) return json(200, JSON.parse(JSON.stringify(answer)));
    }
    return json(200, []);
  });

  const tile = (id) => page.locator('[data-testid="dashboard-item"][data-id="' + id + '"]');

  const checkCaptions = async () => {
    for (const id of Object.keys(EXPECTED_CAPTIONS)) {
      await expect.poll(
        () => tile(id).locator('[data-testid="chart-meta"] .wh-chart-meta-part').allTextContents(),
        id + ' caption renders'
      ).toEqual(EXPECTED_CAPTIONS[id]);
      await expect(tile(id).locator('[data-testid="chart-meta"]'),
        id + ' whole caption').toHaveText(EXPECTED_CAPTIONS[id].join(SEP));
    }
  };

  // Admin boot, production way.
  await page.goto('/#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in')
    .toContain('Bearer ' + ADMIN_JWT);
  await expect(page.locator('#auth-status'), 'signed in as the admin').toContainText('Signed in \u00b7 admin');
  await expect.poll(() => page.locator('[data-testid="dashboard-item"]').count(), 'six tiles render').toBe(6);
  await checkCaptions();

  // The tiles span 12, 4, 4, 4, 6 and 12 columns.
  expect(await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="dashboard-item"]'))
    .map((el) => el.style.getPropertyValue('--wh-span').trim())), 'tile spans')
    .toEqual(['12', '4', '4', '4', '6', '12']);

  // The first table: box, headings, first eight rows, column sides,
  // and one line a row.
  const ordersTile = tile(ORDERS_ID);
  const scrollBox = ordersTile.locator('[data-testid="detail-table"]');
  await expect(scrollBox, 'the first table box renders').toBeVisible();
  await expect(scrollBox).toHaveAttribute('role', 'group');
  await expect(scrollBox).toHaveAttribute('tabindex', '0');
  await expect(scrollBox).toHaveAttribute('aria-label', 'Rows of Orders detail');
  expect(await scrollBox.evaluate((el) => el.classList.contains('dt-scroll')),
    'the box carries dt-scroll').toBe(true);
  const table = scrollBox.locator('table.dt-table');
  expect(await table.locator('thead th').allTextContents(), 'headings by column name')
    .toEqual(ORDERS_COLUMNS.map((c) => c.name));
  expect(await table.locator('thead th').evaluateAll((ths) => ths.map((th) => th.getAttribute('scope'))),
    'headings are column headers').toEqual(ORDERS_COLUMNS.map(() => 'col'));
  expect(await table.locator('tbody tr').count(), 'the tile lists the first eight rows').toBe(8);
  const firstEight = await table.evaluate((el) => Array.from(el.querySelectorAll('tbody tr'))
    .map((tr) => Array.from(tr.cells).map((td) => td.textContent)));
  expect(firstEight, 'the first eight rows, keyed by column name')
    .toEqual(ORDERS_ROWS.slice(0, 8).map((row) => ORDERS_COLUMNS.map((c) => formatCell(row[c.name]))));
  expect(firstEight[0][1], 'a number above a million keeps all its digits').toBe('1234567');
  expect(firstEight[0][2], 'a decimal as text keeps its digits').toBe('12.3400');
  expect(firstEight[0][3], 'null reads as a dash').toBe('\u2014');
  expect(firstEight[1][3], 'an empty text reads as a dash').toBe('\u2014');
  expect(firstEight[0][4], 'true reads Yes').toBe('Yes');
  expect(firstEight[1][4], 'false reads No').toBe('No');
  expect(firstEight[0][5], 'the HTML text stays a text').toBe(HTML_TEXT);
  expect(await table.locator('img').count(), 'no element is built from the HTML text').toBe(0);
  expect(await page.evaluate(() => window.__pwned), 'the HTML handler never runs').toBeUndefined();

  const sides = await table.evaluate((el, columns) => columns.map((c, i) => {
    const th = el.querySelectorAll('thead th')[i];
    const td = el.querySelectorAll('tbody tr')[0].cells[i];
    const thStyle = getComputedStyle(th);
    const tdStyle = getComputedStyle(td);
    return {
      name: c.name,
      thAlign: thStyle.textAlign, thFont: thStyle.fontFamily,
      tdAlign: tdStyle.textAlign, tdFont: tdStyle.fontFamily,
      thNum: th.classList.contains('dt-num'), tdNum: td.classList.contains('dt-num'),
    };
  }), ORDERS_COLUMNS);
  for (const s of sides) {
    const isNum = ORDERS_COLUMNS.find((c) => c.name === s.name).kind === 'number';
    expect(s.thNum, s.name + ' heading dt-num').toBe(isNum);
    expect(s.tdNum, s.name + ' cell dt-num').toBe(isNum);
    expect(s.thAlign, s.name + ' heading side').toBe(isNum ? 'right' : 'left');
    expect(s.tdAlign, s.name + ' cell side').toBe(isNum ? 'right' : 'left');
    if (isNum) {
      expect(s.thFont, s.name + ' heading figure font').toContain('IBM Plex Mono');
      expect(s.tdFont, s.name + ' cell figure font').toContain('IBM Plex Mono');
    } else {
      expect(s.tdFont, s.name + ' cell is not the figure font').not.toContain('IBM Plex Mono');
    }
  }

  const lineMetrics = await table.evaluate((el) => {
    const rows = Array.from(el.querySelectorAll('tbody tr'));
    const long = el.querySelector('tbody tr:nth-child(2) td:nth-child(6) .dt-text');
    const style = long ? getComputedStyle(long) : null;
    return {
      heights: rows.map((r) => r.getBoundingClientRect().height),
      whiteSpace: style ? style.whiteSpace : null,
      textOverflow: style ? style.textOverflow : null,
      maxWidth: style ? style.maxWidth : null,
      longText: long ? long.textContent : null,
    };
  });
  expect(LONG_TEXT.length, 'the long text is over 110 characters').toBeGreaterThan(110);
  expect(lineMetrics.whiteSpace, 'a tile text does not wrap').toBe('nowrap');
  expect(lineMetrics.textOverflow, 'a tile text ends in an ellipsis').toBe('ellipsis');
  expect(lineMetrics.maxWidth, 'a tile text is capped at 16rem').toBe('256px');
  expect(lineMetrics.longText, 'the long text stands in a dt-text span').toBe(LONG_TEXT);
  expect(Math.max(...lineMetrics.heights) - Math.min(...lineMetrics.heights) <= 1,
    'each tile row is one line').toBe(true);

  // The empty table and the last tile's plain list.
  await expect(tile(EMPTY_ID).locator('[data-testid="detail-table-empty"]'),
    'the empty table note').toHaveText('No rows to show.');
  await expect(tile(EMPTY_ID).locator('[data-testid="detail-table"]'),
    'the empty table has no box').toHaveCount(0);
  await expect(tile(BARS_ID).locator('[data-testid="chart-bars"]'), 'the bar chart renders').toBeVisible();
  await expect(tile(SERIES_ID).locator('[data-testid="detail-table"]'),
    'a series answer is not a details table').toHaveCount(0);
  expect(await tile(SERIES_ID).locator('.wh-chart-row').count(), 'the last tile is a plain list').toBe(3);

  const expectTablesInsideTiles = async (label) => {
    const out = await page.evaluate(() => Array.from(document.querySelectorAll('#dashboards [data-testid="detail-table"]')).map((box) => {
      const tileEl = box.closest('[data-testid="dashboard-item"]');
      const b = box.getBoundingClientRect();
      const t = tileEl ? tileEl.getBoundingClientRect() : null;
      return { left: b.left, right: b.right, tileLeft: t ? t.left : null, tileRight: t ? t.right : null };
    }));
    for (const m of out) {
      expect(m.left >= m.tileLeft - 1, label + ': a table box stays inside its tile (left)').toBe(true);
      expect(m.right <= m.tileRight + 1, label + ': a table box stays inside its tile (right)').toBe(true);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth),
      label + ': the page does not scroll sideways').toBeLessThanOrEqual(
        await page.evaluate(() => document.documentElement.clientWidth));
  };

  // The detail pane of the first table.
  await ordersTile.locator('.wh-title').click();
  await expect(page.locator('#drilldown-body h3'), 'the pane shows the first table').toHaveText('Orders detail');
  await expect.poll(() => page.locator('#drilldown-body .dd-provenance .dd-prov-part').allTextContents(),
    'the pane caption').toEqual(EXPECTED_CAPTIONS[ORDERS_ID]);
  const paneTable = page.locator('#drilldown-body [data-testid="drilldown-table-card"] table.dt-table');
  await expect.poll(() => paneTable.locator('tbody tr').count(), 'the pane lists all 12 rows').toBe(12);
  expect(await paneTable.evaluate((el) => Array.from(el.querySelectorAll('tbody tr'))
    .map((tr) => Array.from(tr.cells).map((td) => td.textContent))),
    'the pane rows, keyed by column name')
    .toEqual(ORDERS_ROWS.map((row) => ORDERS_COLUMNS.map((c) => formatCell(row[c.name]))));
  const paneLong = await paneTable.evaluate((el) => {
    const long = el.querySelector('tbody tr:nth-child(2) td:nth-child(6) .dt-text');
    const style = long ? getComputedStyle(long) : null;
    return {
      whiteSpace: style ? style.whiteSpace : null,
      textOverflow: style ? style.textOverflow : null,
      height: long ? long.getBoundingClientRect().height : 0,
      lineHeight: style ? parseFloat(style.lineHeight) : 0,
      text: long ? long.textContent : null,
    };
  });
  expect(paneLong.whiteSpace, 'a pane text wraps').toBe('normal');
  expect(paneLong.textOverflow, 'a pane text is not cut with an ellipsis').toBe('clip');
  expect(paneLong.text, 'the whole long text is read in the pane').toBe(LONG_TEXT);
  expect(paneLong.height, 'the pane long text takes more than one line').toBeGreaterThan(paneLong.lineHeight * 1.5);
  await expect(page.locator('[data-testid="detail-table-more"]'),
    'the pane says how many rows are listed').toHaveText('The first 12 are listed.');
  await expect(page.locator('[data-testid="drilldown-rename-tile"]'), 'the pane has Rename').toBeVisible();
  await expect(page.locator('[data-testid="drilldown-remove-tile"]'), 'the pane has Remove').toBeVisible();
  await expect(page.locator('[data-testid="drilldown-chart"]'), 'the pane has no chart').toHaveCount(0);
  await expect(page.locator('[data-testid="drilldown-export-csv"]'), 'the pane has no Export CSV').toHaveCount(0);
  await expectTablesInsideTiles('beside the open pane');

  // The detail pane of the second table says nothing of more rows.
  await tile(UNDATED_ID).locator('.wh-title').click();
  await expect(page.locator('#drilldown-body h3'), 'the pane shows the second table').toHaveText('Undated detail');
  await expect.poll(() => page.locator('#drilldown-body .dd-provenance .dd-prov-part').allTextContents(),
    'the second pane caption').toEqual(EXPECTED_CAPTIONS[UNDATED_ID]);
  await expect.poll(() => page.locator('#drilldown-body [data-testid="drilldown-table-card"] tbody tr').count(),
    'the second pane lists its rows').toBe(UNDATED.rows.length);
  await expect(page.locator('[data-testid="detail-table-more"]'),
    'the second pane says nothing of more rows').toHaveCount(0);

  await page.locator('#drilldown-close').click();
  await expect(page.locator('#drilldown'), 'the pane closes').toBeHidden();

  // At 390 px: no table reaches out of its tile, and the first
  // table's box scrolls with the arrow key once it has the focus.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.locator('[data-testid="chart-meta"]').count(),
    'every tile caption still renders at 390 px').toBe(6);
  await expectTablesInsideTiles('at 390 px');
  const narrowBox = tile(ORDERS_ID).locator('[data-testid="detail-table"]');
  await narrowBox.scrollIntoViewIfNeeded();
  const before = await narrowBox.evaluate((el) => el.scrollLeft);
  expect(await narrowBox.evaluate((el) => el.scrollWidth), 'the first table overflows its box at 390 px')
    .toBeGreaterThan(await narrowBox.evaluate((el) => el.clientWidth));
  await narrowBox.focus();
  expect(await narrowBox.evaluate((el, id) => document.activeElement === document.querySelector('[data-testid="dashboard-item"][data-id="' + id + '"] [data-testid="detail-table"]'), ORDERS_ID),
    'the box has the focus').toBe(true);
  for (let i = 0; i < 10; i += 1) await page.keyboard.press('ArrowRight');
  await expect.poll(() => narrowBox.evaluate((el) => el.scrollLeft),
    'the box scrolls with the arrow key').toBeGreaterThan(before);

  // A non-admin, booted the production way on a full reload.
  expectedToken = USER_JWT;
  meBody = USER_ME;
  await page.goto('/#access_token=' + encodeURIComponent(USER_JWT) + '&state=' + BOOT_STATE);
  await page.reload();
  await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the viewer')
    .toContain('Bearer ' + USER_JWT);
  await expect.poll(() => page.locator('[data-testid="dashboard-item"]').count(),
    'the page still renders for the viewer').toBe(6);
  await expect(page.locator('[data-testid="rename-dashboard"]'),
    'no admin-only Rename for the viewer').toHaveCount(0);
  await expect(page.locator('[data-testid="delete-dashboard"]'),
    'no admin-only Delete for the viewer').toHaveCount(0);
  await expect(page.locator('[data-testid="arrange-tiles"]'),
    'no admin-only Arrange tiles for the viewer').toHaveCount(0);

  expect(pageErrors, 'no page error is raised').toEqual([]);
});
