'use strict';

// Proof for issue #1134 — the accept target's selector keeps its choice
// over a failed dashboards read (app/js/warehouse.js):
//   • GET /api/dashboards behind the top bar's "Add accepted items to"
//     select fills it only when it answers a list: a 500 with a text
//     body, a request that is aborted, and a 200 answering
//     {"detail": "maintenance"} each leave its options and the admin's
//     choice standing, and the next Accept posts the chosen dashboard and
//     toasts its name
//   • a read that answers a list fills it again, keeping a choice the new
//     list still holds — a renamed dashboard is still the chosen one, and
//     a new dashboard joins the list

// The API is mocked through one page.route('**/api/**'): the boot reads
// /api/auth/config and /api/auth/me for an admin, GET /api/suggestions
// answers the server's SuggestionResponse records — 503 for the first
// read, so the inbox's own Retry is what re-reads it — and GET
// /api/dashboards answers the server's DashboardResponse records, or
// fails in the armed way. The POST /api/suggestions/{id}/accept requests
// are recorded on arrival. No page error is raised.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

// GET /api/suggestions answers, in the server's SuggestionResponse shape.
const SUGGESTIONS = [
  {
    id: 's-1', name: 'Orders by ShipCountry', dataset_id: 'orders',
    title: 'Orders by ShipCountry', item_type: 'bar', aggregation: 'count',
    score: 0.82, rationale: 'Frequently charted.', strategy: 'frequency',
    status: 'suggested', fingerprint: 'fp-1',
    created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:00:00Z',
  },
  {
    id: 's-2', name: 'Freight total', dataset_id: 'orders',
    title: 'Freight total', item_type: 'kpi', aggregation: 'sum',
    score: 0.55, rationale: 'A measure over a date.', strategy: 'trend',
    status: 'suggested', fingerprint: 'fp-2',
    created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:00:00Z',
  },
];

// A GET /api/dashboards record, in the server's DashboardResponse shape.
const dashboard = (id, name) => ({
  id, name, description: null, grid_columns: 12,
  created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:00:00Z',
});

// The list the selector reads: Sales and Ops.
let dashboards = [dashboard('d-sales', 'Sales'), dashboard('d-ops', 'Ops')];

// The first inbox read answers 503, and the dashboards read fails in the
// mode armed here ('http', 'abort', 'object'); with no mode armed it
// answers the list.
let suggestionsDown = true;
let dashboardsFailure = null;

// The accepts and the dashboards reads, recorded on arrival.
const acceptRequests = [];
const dashboardsReads = [];

// Long enough that a dashboards read answered — and a fill it made would
// have landed — before the select is read again.
const READ_SETTLE_MS = 300;

test('issue1134 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') return json(200, ADMIN_ME);

    if (method === 'GET' && url.pathname === '/api/dashboards') {
      dashboardsReads.push(url.search);
      if (dashboardsFailure === 'http') {
        return route.fulfill({
          status: 500,
          contentType: 'text/plain',
          body: 'The dashboard list is unavailable.',
        });
      }
      if (dashboardsFailure === 'abort') return route.abort();
      if (dashboardsFailure === 'object') return json(200, { detail: 'maintenance' });
      return json(200, dashboards);
    }

    const acceptMatch = /^\/api\/suggestions\/([^/]+)\/accept$/.exec(url.pathname);
    if (method === 'POST' && acceptMatch) {
      acceptRequests.push({ path: url.pathname, search: url.search });
      return json(200, { id: decodeURIComponent(acceptMatch[1]), status: 'accepted' });
    }

    if (method === 'GET' && url.pathname === '/api/suggestions') {
      if (suggestionsDown) return json(503, { detail: 'The suggestion queue is unavailable.' });
      return json(200, SUGGESTIONS);
    }

    return json(200, []); // any other read
  });

  await page.goto('/studio.html?panel=suggestions');
  await expect(page.locator('#auth-status'), 'signed in as the admin')
    .toContainText('Signed in · admin');

  const select = page.locator('[data-testid="accept-dashboard-select"]');
  const options = select.locator('option');
  const acceptOf = (id) =>
    page.locator(`[data-testid="suggestion"][data-id="${id}"] [data-action="accept"]`);

  // ------------------------------------------------------------------
  // Setup: the inbox's first read answers 503, and the selector the top
  // bar holds stands on the list its read answered — Default dashboard,
  // Sales and Ops. The admin chooses Ops.
  // ------------------------------------------------------------------
  await expect(page.locator('[data-testid="suggestions-error"]'),
    'the failed first read notes in the inbox')
    .toBeVisible();
  await expect(options, 'the selector reads its dashboards list').toHaveText(
    ['Default dashboard', 'Sales', 'Ops'],
  );
  await select.selectOption('d-ops');
  await expect(select, 'the admin chooses Ops').toHaveValue('d-ops');

  // ------------------------------------------------------------------
  // Three ways the dashboards read fails: each Retry re-reads the inbox
  // over it, the selector keeps its options and the choice, and the next
  // Accept goes to Ops.
  // ------------------------------------------------------------------
  const FAILURES = [
    ['a 500 with a text body', 'http'],
    ['an aborted request', 'abort'],
    ['a 200 answering an object', 'object'],
  ];
  for (const [label, mode] of FAILURES) {
    // The Retry stands in the inbox's error note, so a failed inbox read
    // puts it there first.
    suggestionsDown = true;
    await page.evaluate(() => Warehouse.loadInbox());
    const retry = page.locator('[data-testid="suggestions-retry"]');
    await expect(retry, `${label}: the failed read offers a Retry`).toBeVisible();

    // The Retry re-reads the inbox; the selector's dashboards read fails
    // in this way.
    const readsBefore = dashboardsReads.length;
    dashboardsFailure = mode;
    suggestionsDown = false;
    await retry.click();
    await expect(acceptOf('s-1'), `${label}: the Retry re-reads the inbox`).toBeVisible();
    await expect.poll(() => dashboardsReads.length,
      `${label}: the selector's dashboards read ran`)
      .toBeGreaterThan(readsBefore);
    await page.waitForTimeout(READ_SETTLE_MS);

    await expect(options, `${label}: the select keeps its options`).toHaveText(
      ['Default dashboard', 'Sales', 'Ops'],
    );
    await expect(select, `${label}: the select keeps the admin's choice`)
      .toHaveValue('d-ops');

    const acceptsBefore = acceptRequests.length;
    await acceptOf('s-1').click();
    await expect.poll(() => acceptRequests.length, `${label}: the accept is posted`)
      .toBe(acceptsBefore + 1);
    expect(acceptRequests[acceptsBefore], `${label}: the accept posts the chosen dashboard`)
      .toEqual({ path: '/api/suggestions/s-1/accept', search: '?dashboard_id=d-ops' });
    await expect(page.locator('#toast'), `${label}: the accept toasts the chosen dashboard`)
      .toHaveText('Accepted — added to Ops.');
    await expect(page.locator('[data-testid="suggestion"][data-id="s-1"]'),
      `${label}: the accepted row leaves the list`)
      .toHaveCount(0);

    // The toast fades and the rows return, so the next round's own toast
    // and Retry are what the next round reads.
    await expect(page.locator('#toast')).toBeHidden();
    dashboardsFailure = null;
    await page.evaluate(() => Warehouse.loadInbox());
    await expect(acceptOf('s-1'), 'the rows stand again').toBeVisible();
  }

  // ------------------------------------------------------------------
  // A read that answers a list fills the select again: Ops is
  // Operations under the same id and still the choice, and Finance joins
  // the list.
  // ------------------------------------------------------------------
  dashboards = [
    dashboard('d-sales', 'Sales'),
    dashboard('d-ops', 'Operations'),
    dashboard('d-fin', 'Finance'),
  ];
  await page.evaluate(() => Warehouse.loadInbox());
  await expect(options, 'the working read refills the select').toHaveText(
    ['Default dashboard', 'Sales', 'Operations', 'Finance'],
  );
  await expect(select, 'the working read keeps the choice').toHaveValue('d-ops');
  await expect(select.locator('option:checked'), 'the chosen option is Operations')
    .toHaveText('Operations');

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
