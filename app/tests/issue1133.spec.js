'use strict';

// Proof for issue #1133 — the drill-down pane where an item's data read
// fails, and the pane's box and period behavior (app/js/drilldown.js):
//   • a failed pane names the item and keeps the admin's controls: the
//     heading is the title the grid's tile shows, the error note
//     (data-testid "drilldown-error") carries the failed read's message
//     and its Retry, and an admin gets the same Rename and Remove
//     buttons and forms a pane with data shows — a saved title PUTs and
//     updates the pane's heading and the grid's tile and toasts, and a
//     confirmed removal DELETEs, closes the pane, toasts and leaves the
//     tile the grid; a viewer's failed pane has the heading and the
//     note, with no control and no form
//   • closing the rename form — by its Cancel, by an Escape in it, or
//     by a saved title — puts the focus on the pane's Rename button,
//     and closing the remove confirmation — by its Cancel or by an
//     Escape in it — puts the focus on Remove; Escape in either box
//     leaves the pane open, and closing a box sends nothing
//   • once a rename is saved, Export CSV names its file after the new
//     title: "Revenue (EMEA)" saves as revenue-emea.csv
//   • a period change re-reads the open pane in place: the focus stays
//     on the pressed period control and the page does not scroll, at
//     any width, while opening a tile from the grid still takes the
//     focus into the pane and brings the pane into view
//
// The API is mocked through one page.route('**/api/**'): one dashboard
// with four tiles, each tile's data read answering as the server does —
// t-ok with the landed answer (200), t-off with 503 and the egress
// note, t-gone with 422 "item dataset no longer exists", and t-err with
// a 500 whose body is the text "Internal Server Error" — and the tile
// PUTs answering the updated item and the DELETEs answering 204, both
// changing what later reads return.
//
// Identity: the criteria concern roles, so the test also runs as a
// non-admin (role 'user'): a second pass in the same test after a full
// reload booted the production way — the token in the URL hash as
// #access_token=...&state=ca-boot, that state stored first by the init
// script, /api/auth/config and /api/auth/me mocked for that user: the
// admin-only controls are absent while the page still renders.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts one only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1133-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const VIEWER_JWT = 'ca1133-viewer.eyJzdWIiOiJ2aWV3ZXIifQ.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const VIEWER_ME = { authenticated: true, user: { id: 2, username: 'viewer', roles: ['user'] } };

const DASH_ID = 'dash-1133';
const DASHBOARDS = [{ id: DASH_ID, name: 'Operations', grid_columns: 12 }];

const T_OK = 't-ok';
const T_OFF = 't-off';
const T_GONE = 't-gone';
const T_ERR = 't-err';

// The server's words on the two failed reads whose bodies are JSON.
const OFF_DETAIL =
  'live chart data is disabled (set ENABLE_INAPI_EGRESS=true to enable the interim in-API egress path)';
const GONE_DETAIL = 'item dataset no longer exists';

// The stateful dashboard-items store: the PUT retitles an item, the
// DELETE removes one, and the reads below answer from it — so both
// change what later reads return.
const ITEMS = [
  { id: T_OK, dashboard_id: DASH_ID, name: 'Revenue', title: 'Revenue', item_type: 'bar', aggregation: 'sum', measure: 'revenue', dimension: 'Region', position: 1 },
  { id: T_OFF, dashboard_id: DASH_ID, name: 'Open orders', title: 'Open orders', item_type: 'bar', aggregation: 'sum', measure: 'orders', dimension: 'Region', position: 2 },
  { id: T_GONE, dashboard_id: DASH_ID, name: 'Churned accounts', title: 'Churned accounts', item_type: 'bar', aggregation: 'count', measure: null, dimension: 'Region', position: 3 },
  { id: T_ERR, dashboard_id: DASH_ID, name: 'Latency p95', title: 'Latency p95', item_type: 'bar', aggregation: 'avg', measure: 'latency', dimension: 'Service', position: 4 },
];

const REFRESHED = '2026-12-12T07:30:00Z';

// The one /data answer that lands: the keys the server's landed answer
// carries, the title standing as the store holds it, and the window
// echoed back only when the read sent one.
function okAnswer(item, search) {
  const from = search.get('from');
  const to = search.get('to');
  const answer = {
    item_id: item.id,
    title: item.title,
    item_type: item.item_type,
    aggregation: item.aggregation,
    dimension: item.dimension,
    measure: item.measure,
    sample_size: 256,
    series: [
      { label: 'EMEA', value: 41200 },
      { label: 'APAC', value: 27950 },
      { label: 'AMER', value: 30400 },
    ],
    buckets_total: 3,
    truncated: false,
    total_rows: 99550,
    refreshed_at: REFRESHED,
    source: 'landed',
    grid_col_span: null,
    grid_row_span: null,
  };
  if (from || to) answer.period = { field: 'OrderDate', from, to };
  return answer;
}

// The YYYY-MM-DD of the day `days` calendar days before today, in the
// browser's own time zone — the presets' anchor, recomputed where it is
// used so the proof may span a day boundary.
function daysAgo(days) {
  const now = new Date();
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
  return day.getFullYear() + '-'
    + String(day.getMonth() + 1).padStart(2, '0') + '-'
    + String(day.getDate());
}

test('issue1133 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so a JWT in the hash is adopted only against
  // it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  const items = ITEMS.map((item) => Object.assign({}, item));
  const meAuthorizations = [];
  const dataReads = []; // every /data read: { id, from, to }
  const putBodies = [];
  let deleteCount = 0;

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
      if (auth === 'Bearer ' + VIEWER_JWT) return json(200, VIEWER_ME);
      return json(401, { detail: 'Not authenticated' });
    }
    if (auth !== 'Bearer ' + ADMIN_JWT && auth !== 'Bearer ' + VIEWER_JWT) {
      return json(401, { detail: 'Not authenticated' });
    }
    if (method === 'GET' && url.pathname === '/api/dashboards') return json(200, DASHBOARDS);
    if (method === 'GET' && url.pathname === '/api/dashboard-items') return json(200, items);
    if (method === 'GET' && url.pathname === '/api/dashboard-item-layouts') return json(200, []);
    if (method === 'GET' && url.pathname === '/api/suggestions') return json(200, []);
    const dataMatch = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)\/data$/);
    if (method === 'GET' && dataMatch) {
      const id = decodeURIComponent(dataMatch[1]);
      dataReads.push({ id, from: url.searchParams.get('from'), to: url.searchParams.get('to') });
      const item = items.find((i) => i.id === id);
      if (!item) return json(404, { detail: 'Not found' });
      if (id === T_OK) return json(200, okAnswer(item, url.searchParams));
      if (id === T_OFF) return json(503, { detail: OFF_DETAIL });
      if (id === T_GONE) return json(422, { detail: GONE_DETAIL });
      if (id === T_ERR) {
        return route.fulfill({ status: 500, contentType: 'text/plain; charset=utf-8', body: 'Internal Server Error' });
      }
      return json(404, { detail: 'Not found' });
    }
    const itemMatch = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)$/);
    if (itemMatch) {
      const id = decodeURIComponent(itemMatch[1]);
      const item = items.find((i) => i.id === id);
      if (method === 'PUT') {
        const body = JSON.parse(request.postData() || '{}');
        putBodies.push(body);
        if (!item || typeof body.title !== 'string' || body.title.trim() === '') {
          return json(422, { detail: 'A non-blank title is required.' });
        }
        item.title = body.title;
        item.name = body.title;
        return json(200, item);
      }
      if (method === 'DELETE') {
        deleteCount += 1;
        const idx = items.findIndex((i) => i.id === id);
        if (idx !== -1) items.splice(idx, 1);
        return route.fulfill({ status: 204 });
      }
    }
    return json(200, []); // any other read
  });

  const tile = (id) => page.locator('[data-testid="dashboard-item"][data-id="' + id + '"]');
  const panel = page.locator('#drilldown');
  const paneBody = page.locator('#drilldown-body');
  const preset = (id) => page.locator('[data-testid="period-bar"] button[data-period="' + id + '"]');
  const activeTestId = () =>
    page.evaluate(() => (document.activeElement ? document.activeElement.getAttribute('data-testid') : null));
  const activePeriod = () =>
    page.evaluate(() => (document.activeElement ? document.activeElement.getAttribute('data-period') : null));
  const readsFor = (id, from, to) =>
    dataReads.filter((r) => r.id === id && r.from === from && r.to === to).length;

  // ------------------------------------------------------------------
  // The admin pass, booted the production way.
  // ------------------------------------------------------------------
  await page.goto('/#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in')
    .toContain('Bearer ' + ADMIN_JWT);
  await expect(page.locator('#auth-status'), 'signed in as the admin')
    .toContainText('Signed in · admin');
  for (const id of [T_OK, T_OFF, T_GONE, T_ERR]) {
    await expect(tile(id), 'the ' + id + ' tile renders').toBeVisible();
  }

  // The failed pane, as an admin: the heading is the tile's title, the
  // note stands with its Retry, and the admin's controls keep their
  // place.
  const openFailed = async (id, title) => {
    await tile(id).locator('.wh-title').click();
    await expect(panel, 'the pane opens').toBeVisible();
    await expect(paneBody.locator('h3'), 'the heading is the tile title')
      .toHaveText(title);
    await expect(paneBody.locator('[data-testid="drilldown-error"]'),
      'the error note stands')
      .toBeVisible();
    await expect(paneBody.locator('[data-testid="drilldown-retry"]'),
      'the note keeps its Retry')
      .toBeVisible();
    await expect(paneBody.locator('[data-testid="drilldown-rename-tile"]'),
      'the admin keeps Rename')
      .toBeVisible();
    await expect(paneBody.locator('[data-testid="drilldown-remove-tile"]'),
      'the admin keeps Remove')
      .toBeVisible();
  };

  // ------------------------------------------------------------------
  // AC-1: each failed pane opens with the note, Retry, its title as
  // the heading, and the admin's Rename and Remove.
  // ------------------------------------------------------------------
  await openFailed(T_OFF, 'Open orders');
  await expect(paneBody.locator('[data-testid="drilldown-error"]'),
    'the 503 note carries its message')
    .toContainText(OFF_DETAIL);
  await page.locator('#drilldown-close').click();
  await expect(panel, 'the pane closes').toBeHidden();

  await openFailed(T_GONE, 'Churned accounts');
  await expect(paneBody.locator('[data-testid="drilldown-error"]'),
    'the 422 note carries its message')
    .toContainText(GONE_DETAIL);
  await page.locator('#drilldown-close').click();
  await expect(panel, 'the pane closes').toBeHidden();

  await openFailed(T_ERR, 'Latency p95');
  await expect(paneBody.locator('[data-testid="drilldown-error"]'),
    'the 500 note stands with its Retry')
    .toBeVisible();
  await page.locator('#drilldown-close').click();
  await expect(panel, 'the pane closes').toBeHidden();

  // ------------------------------------------------------------------
  // AC-1: rename on a failed pane — the PUT goes out, the heading and
  // the grid's tile take the title, the toast stands, and the focus is
  // on the Rename button.
  // ------------------------------------------------------------------
  await openFailed(T_OFF, 'Open orders');
  const renameForm = paneBody.locator('[data-testid="tile-rename-form"]');
  await paneBody.locator('[data-testid="drilldown-rename-tile"]').click();
  await expect(renameForm, 'the rename form opens').toBeVisible();
  await renameForm.locator('[data-testid="tile-rename-input"]').fill('Open orders (paused)');
  await renameForm.locator('[data-testid="tile-rename-save"]').click();
  await expect(paneBody.locator('h3'), 'the heading takes the new title')
    .toHaveText('Open orders (paused)');
  expect(putBodies, 'the PUT body is the new title')
    .toEqual([{ title: 'Open orders (paused)' }]);
  await expect(tile(T_OFF).locator('.wh-title'), 'the grid tile takes the new title')
    .toHaveText('Open orders (paused)');
  await expect(page.locator('#toast'), 'the rename toasts').toBeVisible();
  await expect(page.locator('#toast')).toHaveText('Tile renamed.');
  expect(await activeTestId(), 'the focus is on the Rename button')
    .toBe('drilldown-rename-tile');
  await page.locator('#drilldown-close').click();
  await expect(panel, 'the pane closes').toBeHidden();

  // ------------------------------------------------------------------
  // AC-1: remove on a failed pane — one DELETE, the pane closes, the
  // toast stands, and the tile leaves the grid.
  // ------------------------------------------------------------------
  await openFailed(T_GONE, 'Churned accounts');
  const confirmBox = paneBody.locator('[data-testid="tile-remove-confirm"]');
  await paneBody.locator('[data-testid="drilldown-remove-tile"]').click();
  await expect(confirmBox, 'the confirmation opens').toBeVisible();
  await confirmBox.locator('[data-testid="tile-remove-confirm-btn"]').click();
  await expect.poll(() => deleteCount, 'the confirm sent the DELETE').toBe(1);
  await expect(panel, 'the pane closes on the success').toBeHidden();
  await expect(page.locator('#toast'), 'the remove toasts').toBeVisible();
  await expect(page.locator('#toast')).toHaveText('Tile removed.');
  await expect(tile(T_GONE), 'the tile leaves the grid').toHaveCount(0);

  // ------------------------------------------------------------------
  // AC-2: on t-ok, closing the rename form — by Cancel, by an Escape
  // in it — and closing the remove confirmation — by Cancel, by an
  // Escape in it — each hand the focus back to its button and send
  // nothing, the pane staying open.
  // ------------------------------------------------------------------
  await tile(T_OK).locator('.wh-title').click();
  await expect(paneBody.locator('h3'), 'the pane shows t-ok').toHaveText('Revenue');
  await expect(paneBody.locator('[data-testid="drilldown-export-csv"]'),
    'the Export CSV control stands')
    .toBeVisible();
  const putsBefore = putBodies.length;
  const deletesBefore = deleteCount;

  await paneBody.locator('[data-testid="drilldown-rename-tile"]').click();
  await expect(renameForm, 'the rename form opens').toBeVisible();
  await expect(renameForm.locator('[data-testid="tile-rename-input"]'),
    'the form takes the focus')
    .toBeFocused();
  await renameForm.locator('[data-testid="tile-rename-cancel"]').click();
  await expect(renameForm, 'Cancel closes the form').toBeHidden();
  expect(await activeTestId(), 'Cancel hands the focus back to Rename')
    .toBe('drilldown-rename-tile');
  await expect(panel, 'the pane stays open').toBeVisible();

  await paneBody.locator('[data-testid="drilldown-rename-tile"]').click();
  await expect(renameForm, 'the rename form reopens').toBeVisible();
  await renameForm.locator('[data-testid="tile-rename-input"]').press('Escape');
  await expect(renameForm, 'Escape closes the form').toBeHidden();
  expect(await activeTestId(), 'Escape hands the focus back to Rename')
    .toBe('drilldown-rename-tile');
  await expect(panel, 'the pane stays open').toBeVisible();

  await paneBody.locator('[data-testid="drilldown-remove-tile"]').click();
  await expect(confirmBox, 'the confirmation opens').toBeVisible();
  await confirmBox.locator('[data-testid="tile-remove-cancel"]').click();
  await expect(confirmBox, 'Cancel closes the confirmation').toBeHidden();
  expect(await activeTestId(), 'Cancel hands the focus back to Remove')
    .toBe('drilldown-remove-tile');
  await expect(panel, 'the pane stays open').toBeVisible();

  await paneBody.locator('[data-testid="drilldown-remove-tile"]').click();
  await expect(confirmBox, 'the confirmation reopens').toBeVisible();
  await confirmBox.locator('[data-testid="tile-remove-confirm-btn"]').press('Escape');
  await expect(confirmBox, 'Escape closes the confirmation').toBeHidden();
  expect(await activeTestId(), 'Escape hands the focus back to Remove')
    .toBe('drilldown-remove-tile');
  await expect(panel, 'the pane stays open').toBeVisible();

  expect(putBodies.length, 'closing the boxes sent no PUT').toBe(putsBefore);
  expect(deleteCount, 'closing the boxes sent no DELETE').toBe(deletesBefore);

  // ------------------------------------------------------------------
  // AC-3: once the rename to "Revenue (EMEA)" is saved, Export CSV
  // names its file after the new title.
  // ------------------------------------------------------------------
  await paneBody.locator('[data-testid="drilldown-rename-tile"]').click();
  await expect(renameForm, 'the rename form opens').toBeVisible();
  await renameForm.locator('[data-testid="tile-rename-input"]').fill('Revenue (EMEA)');
  await renameForm.locator('[data-testid="tile-rename-save"]').click();
  await expect(paneBody.locator('h3'), 'the heading takes the new title')
    .toHaveText('Revenue (EMEA)');
  expect(putBodies[putBodies.length - 1], 'the PUT body is the new title')
    .toEqual({ title: 'Revenue (EMEA)' });
  await expect(page.locator('#toast'), 'the rename toasts').toHaveText('Tile renamed.');

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    paneBody.locator('[data-testid="drilldown-export-csv"]').click(),
  ]);
  expect(download.suggestedFilename(), 'the file is named after the new title')
    .toBe('revenue-emea.csv');

  // ------------------------------------------------------------------
  // AC-4: a period change re-reads the open pane in place — the focus
  // stays on the pressed control.
  // ------------------------------------------------------------------
  const from30 = daysAgo(29);
  const to30 = daysAgo(0);
  expect(readsFor(T_OK, from30, to30), 'no 30-day read of t-ok yet').toBe(0);
  await preset('30d').click();
  await expect.poll(
    () => readsFor(T_OK, from30, to30),
    'the press re-reads t-ok in the tile and the open pane'
  ).toBe(2);
  expect(await activePeriod(), 'the focus stays on the pressed control')
    .toBe('30d');

  // ------------------------------------------------------------------
  // AC-4 at 390x844: the pane stands under the grid; from the top of
  // the page a period change re-reads without moving the scroll, and
  // opening a tile from the grid still scrolls the page to the pane.
  // ------------------------------------------------------------------
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel, 'the pane stands open under the grid').toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  expect(await page.evaluate(() => window.scrollY), 'the page stands at the top').toBe(0);

  const from90 = daysAgo(89);
  const to90 = daysAgo(0);
  expect(readsFor(T_OK, from90, to90), 'no 90-day read of t-ok yet').toBe(0);
  await preset('90d').click();
  await expect.poll(
    () => readsFor(T_OK, from90, to90),
    'the press re-reads t-ok in the tile and the open pane'
  ).toBe(2);
  expect(await page.evaluate(() => window.scrollY), 'the re-read leaves the scroll where it stands')
    .toBe(0);
  expect(await activePeriod(), 'the focus stays on the pressed control')
    .toBe('90d');

  await tile(T_OFF).locator('.wh-title').click();
  await expect(paneBody.locator('[data-testid="drilldown-error"]'),
    'the failed pane stands')
    .toBeVisible();
  expect(await page.evaluate(() => window.scrollY),
    'opening a tile from the grid scrolls the page to the pane')
    .toBeGreaterThan(0);
  await expect(panel, 'the pane stands in view').toBeInViewport();

  // ------------------------------------------------------------------
  // Identity: the non-admin (role 'user'), a full reload booted the
  // production way — the failed pane shows the note with no control
  // and no form, while the page still renders.
  // ------------------------------------------------------------------
  // A fragment-only URL change is a same-document navigation and
  // Auth.init() would not re-run, so the hash is set first and the
  // document then reloads with it — a full load, the production way.
  await page.goto('/#access_token=' + encodeURIComponent(VIEWER_JWT) + '&state=' + BOOT_STATE);
  await page.reload();
  await expect.poll(() => meAuthorizations, 'the non-admin sign-in reaches /api/auth/me')
    .toContain('Bearer ' + VIEWER_JWT);
  await expect(page.locator('#auth-status'), 'signed in as the viewer')
    .toContainText('Signed in · viewer');
  await expect(tile(T_OFF), 'the page still renders for the viewer').toBeVisible();

  await tile(T_OFF).locator('.wh-title').click();
  await expect(panel, 'the pane opens for the viewer').toBeVisible();
  await expect(paneBody.locator('h3'), 'the heading is the tile title')
    .toHaveText('Open orders (paused)');
  await expect(paneBody.locator('[data-testid="drilldown-error"]'),
    'the note stands for the viewer')
    .toContainText(OFF_DETAIL);
  await expect(paneBody.locator('[data-testid="drilldown-retry"]'),
    'the note keeps its Retry')
    .toBeVisible();
  await expect(paneBody.locator('[data-testid="drilldown-rename-tile"]'),
    'no Rename for a viewer')
    .toHaveCount(0);
  await expect(paneBody.locator('[data-testid="drilldown-remove-tile"]'),
    'no Remove for a viewer')
    .toHaveCount(0);
  await expect(paneBody.locator('[data-testid="tile-rename-form"]'),
    'no rename form for a viewer')
    .toHaveCount(0);
  await expect(paneBody.locator('[data-testid="tile-remove-confirm"]'),
    'no remove confirmation for a viewer')
    .toHaveCount(0);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
