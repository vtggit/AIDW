'use strict';

// Proof for issue #1235 — suggestion origins, search, default-dashboard
// handling and decision focus/pending behaviour (app/js/warehouse.js,
// app/css/suggestions.css, app/studio.html).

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
  test.expect(stuck, `element(s) still showing a loading placeholder after the proof: ${stuck.join(', ')}`).toEqual([]);
});

test.setTimeout(180 * 1000);

const BOOT_STATE = 'ca-boot';
const ADMIN_JWT = 'ca1235-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const VIEWER_JWT = 'ca1235-viewer.eyJzdWIiOiJ2aWV3ZXIifQ.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const VIEWER_ME = { authenticated: true, user: { id: 2, username: 'viewer', roles: ['user'] } };

const INITIAL_SUGGESTIONS = [
  { id: 's-1', title: 'Orders by ShipCountry', item_type: 'bar', aggregation: 'count', status: 'suggested', score: 0.82, dataset_id: 'ds-orders' },
  { id: 's-2', title: 'Freight total', item_type: 'kpi', aggregation: 'sum', status: 'suggested', score: 0.55, dataset_id: 'ds-freight' },
  { id: 's-3', title: 'Revenue by Region', item_type: 'line', aggregation: 'sum', status: 'suggested', score: 0.31, dataset_id: 'ds-markup' },
  { id: 's-4', title: 'Customer counts', item_type: 'table', aggregation: 'count', status: 'suggested', score: 0.68, dataset_id: 'ds-orphan' },
  { id: 's-5', title: 'Sales by Month', item_type: 'bar', aggregation: 'avg', status: 'suggested', score: 0.91, dataset_id: 'ds-sales' },
];
const INITIAL_DATASETS = [
  { id: 'ds-orders', name: 'SOLine', source_id: 'src-erp' },
  { id: 'ds-freight', name: 'SOLine', source_id: 'src-legacy' },
  { id: 'ds-markup', name: 'Orders <img src=x onerror=window.__s1235xss=1>', source_id: 'src-web' },
  { id: 'ds-orphan', name: 'Orphan Set', source_id: null },
  { id: 'ds-sales', name: 'Sales Ledger', source_id: 'src-erp' },
];
const INITIAL_SOURCES = [
  { id: 'src-erp', name: 'Main ERP', type: 'odata' },
  { id: 'src-legacy', name: 'Legacy ERP', type: 'odata' },
  { id: 'src-web', name: 'Web Shop', type: 'odata' },
];
const BASE_DASHBOARDS = [
  { id: 'd-exec', name: 'Executive', grid_columns: 12 },
  { id: 'd-ops', name: 'Quiet corner', grid_columns: 6 },
];
const DASHBOARD_ITEMS = [
  { id: 'item-exec-1', dashboard_id: 'd-exec', name: 'Orders', title: 'Orders', item_type: 'bar', aggregation: 'count', position: 1, grid_col_span: 4 },
];
const ITEM_DATA = {
  item_type: 'bar', aggregation: 'count', measure: 'orders', dimension: 'region',
  sample_size: 256,
  series: [{ label: 'West', value: 42 }, { label: 'East', value: 17 }, { label: 'North', value: 9 }],
};
const CONNECTIONS = [{ id: 'conn-erp', source_id: 'src-erp', endpoint: 'https://erp.example.com/svc' }];

test('issue1235 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err && err.message ? err.message : String(err)));
  await page.addInitScript((state) => sessionStorage.setItem('aicrm_oidc_state', state), BOOT_STATE);

  let suggestions = [];
  let datasets = [];
  let sources = [];
  let dashboards = [];
  let apiRequests = [];
  let decisionRequests = [];
  let meAuthorizations = [];
  let held = {};
  let heldRoutes = {};
  let failures = {};
  let failAccept = null;
  let meOverride = null;
  let freshNonce = 0;

  const clone = (v) => JSON.parse(JSON.stringify(v));
  function resetState() {
    suggestions = clone(INITIAL_SUGGESTIONS);
    datasets = clone(INITIAL_DATASETS);
    sources = clone(INITIAL_SOURCES);
    dashboards = clone(BASE_DASHBOARDS);
    held = {}; heldRoutes = {}; failures = {}; failAccept = null; meOverride = null;
    decisionRequests = [];
  }
  function setHeld(key) { held[key] = true; if (!heldRoutes[key]) heldRoutes[key] = []; }
  function releaseHeld(key) {
    const routes = heldRoutes[key] || [];
    heldRoutes[key] = [];
    delete held[key];
    const pathname = key.split(' ')[1];
    for (const route of routes) {
      if (pathname === '/api/sources') route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(sources) });
      else if (pathname === '/api/datasets') route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(datasets) });
      else if (pathname === '/api/suggestions') route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(suggestions) });
      else if (/^\/api\/suggestions\/[^/]+\/accept$/.test(pathname)) {
        const id = decodeURIComponent(pathname.split('/')[3]);
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id, status: 'accepted' }) });
      } else if (/^\/api\/suggestions\/[^/]+\/dismiss$/.test(pathname)) {
        const id = decodeURIComponent(pathname.split('/')[3]);
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id, status: 'dismissed' }) });
      } else route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    }
  }

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const auth = request.headers()['authorization'] || null;
    apiRequests.push({ method, pathname: url.pathname });
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const key = method + ' ' + url.pathname;
    if (method === 'POST' && /^\/api\/suggestions\/[^/]+\/(accept|dismiss)$/.test(url.pathname)) {
      decisionRequests.push({ method, pathname: url.pathname, search: url.search });
    }
    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      meAuthorizations.push(auth);
      if (meOverride) return json(meOverride.status, meOverride.body);
      if (auth === 'Bearer ' + ADMIN_JWT) return json(200, ADMIN_ME);
      if (auth === 'Bearer ' + VIEWER_JWT) return json(200, VIEWER_ME);
      return json(401, { detail: 'Not authenticated' });
    }
    if (held[key]) { (heldRoutes[key] = heldRoutes[key] || []).push(route); return; }
    if (failures[key]) return json(failures[key].status, { detail: failures[key].detail });
    if (method === 'GET' && url.pathname === '/api/datasets') return json(200, datasets);
    if (method === 'GET' && url.pathname === '/api/sources') return json(200, sources);
    if (method === 'GET' && url.pathname === '/api/source-connections') return json(200, CONNECTIONS);
    if (method === 'GET' && url.pathname === '/api/suggestions') return json(200, suggestions);
    if (method === 'GET' && url.pathname === '/api/dashboards') return json(200, dashboards);
    if (method === 'GET' && url.pathname === '/api/dashboard-items') return json(200, DASHBOARD_ITEMS);
    if (method === 'GET' && url.pathname === '/api/dashboard-item-layouts') return json(200, []);
    if (method === 'GET' && /^\/api\/dashboard-items\/[^/]+\/data$/.test(url.pathname)) return json(200, ITEM_DATA);
    const discoverMatch = /^\/api\/sources\/([^/]+)\/discover$/.exec(url.pathname);
    if (method === 'POST' && discoverMatch) {
      if (!datasets.some((d) => d.id === 'ds-new')) datasets.push({ id: 'ds-new', name: 'New Arrivals', source_id: 'src-erp' });
      if (!suggestions.some((s) => s.id === 's-new')) {
        suggestions.push({ id: 's-new', title: 'New arrivals count', item_type: 'kpi', aggregation: 'count', status: 'suggested', score: 0.85, dataset_id: 'ds-new' });
      }
      return json(200, { datasets_discovered: 1, fields_discovered: 4, suggestions_created: 1, pii_flags_created: 0 });
    }
    const acceptMatch = /^\/api\/suggestions\/([^/]+)\/accept$/.exec(url.pathname);
    if (method === 'POST' && acceptMatch) {
      const id = decodeURIComponent(acceptMatch[1]);
      if (failAccept && failAccept.id === id) {
        const f = failAccept; failAccept = null;
        return json(f.status, { detail: f.detail });
      }
      suggestions = suggestions.filter((s) => String(s.id) !== id);
      if (!url.searchParams.has('dashboard_id') && !dashboards.some((d) => d.name === 'Default Dashboard')) {
        dashboards.push({ id: 'd-default', name: 'Default Dashboard' });
      }
      return json(200, { id, status: 'accepted' });
    }
    const dismissMatch = /^\/api\/suggestions\/([^/]+)\/dismiss$/.exec(url.pathname);
    if (method === 'POST' && dismissMatch) {
      const id = decodeURIComponent(dismissMatch[1]);
      suggestions = suggestions.filter((s) => String(s.id) !== id);
      return json(200, { id, status: 'dismissed' });
    }
    return json(200, []);
  });

  const section = () => page.locator('section.wh-panel[data-panel="suggestions"]');
  const searchInput = () => page.locator('#suggestions-search');
  const chip = (k) => section().locator(`[data-testid="filter-${k}"]`);
  const chipCount = (k) => page.locator('#filter-' + k + '-count');
  const row = (id) => section().locator(`[data-testid="suggestion"][data-id="${id}"]`);
  const originOf = (id) => row(id).locator('[data-testid="suggestion-origin"]');
  const acceptOf = (id) => row(id).locator('[data-action="accept"]');
  const dismissOf = (id) => row(id).locator('[data-action="dismiss"]');
  async function gotoAdminSuggestions() {
    freshNonce += 1;
    await page.goto('/studio.html?panel=suggestions&nonce=' + freshNonce + '#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
    await expect.poll(() => meAuthorizations, 'admin sign-in reaches /api/auth/me').toContain('Bearer ' + ADMIN_JWT);
    await expect(page.locator('#auth-status'), 'signed in as admin').toContainText('Signed in · admin');
  }
  async function clearSearch() {
    await searchInput().click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Backspace');
    await expect(searchInput()).toHaveValue('');
  }
  async function activeInfo() {
    return await page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return null;
      const rowEl = el.closest ? el.closest('[data-testid="suggestion"]') : null;
      return { tag: el.tagName, id: el.id || '', testid: el.getAttribute('data-testid'), action: el.getAttribute('data-action'), row: rowEl ? rowEl.getAttribute('data-id') : '' };
    });
  }
  async function assertGeometry() {
    await expect.poll(async () => await page.evaluate(() => {
      const sec = document.querySelector('section.wh-panel[data-panel="suggestions"]');
      if (!sec) return ['no suggestions section'];
      const rows = Array.from(sec.querySelectorAll('[data-testid="suggestion"]'));
      if (!rows.length) return ['no rows'];
      const fails = [];
      rows.forEach((r, i) => {
        const title = r.querySelector('.wh-sug-title');
        const origin = r.querySelector('.wh-sug-origin');
        if (!title || !origin) { fails.push('row ' + i + ' missing title/origin'); return; }
        const t = title.getBoundingClientRect(), o = origin.getBoundingClientRect(), rect = r.getBoundingClientRect();
        if (o.top < t.bottom - 1) fails.push('row ' + i + ' origin not under title');
        if (Math.abs(o.left - t.left) > 2) fails.push('row ' + i + ' origin not aligned with title');
        if (o.left < rect.left - 1 || o.right > rect.right + 1 || o.top < rect.top - 1 || o.bottom > rect.bottom + 1) fails.push('row ' + i + ' origin outside row');
        const type = r.querySelector('.wh-sug-type');
        const conf = r.querySelector('[data-testid="confidence"]');
        if (type && type.getBoundingClientRect().width >= 100) fails.push('row ' + i + ' type label too wide');
        if (conf && conf.getBoundingClientRect().width >= 100) fails.push('row ' + i + ' confidence label too wide');
      });
      const search = sec.querySelector('#suggestions-search');
      const chipEl = sec.querySelector('.wh-filter-chip');
      if (!search || !chipEl) fails.push('search or chip missing in section');
      else if (Math.abs(search.getBoundingClientRect().height - chipEl.getBoundingClientRect().height) > 1) fails.push('search height differs from chip');
      if (window.innerWidth <= 900) {
        const topbar = sec.querySelector('[data-testid="suggestions-topbar"]');
        const cs = getComputedStyle(topbar);
        const contentW = topbar.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        if (Math.abs(search.getBoundingClientRect().width - contentW) > 2) fails.push('search not as wide as bar');
      }
      return fails;
    }), { timeout: 8000 }).toEqual([]);
  }

  // ---- Names: rows stand while /sources is held; origins fill on release.
  resetState();
  setHeld('GET /api/sources');
  await gotoAdminSuggestions();
  await expect(row('s-1'), 'rows stand while /sources is held').toBeVisible();
  await expect(originOf('s-1'), 'dataset alone while sources held').toHaveText('SOLine');
  await dismissOf('s-1').focus();
  await expect.poll(() => activeInfo(), 'a row button has the keyboard').toMatchObject({ action: 'dismiss', row: 's-1' });
  releaseHeld('GET /api/sources');
  await expect(originOf('s-1')).toHaveText('SOLine · Main ERP');
  await expect(originOf('s-2'), 'two datasets share a name, sources differ').toHaveText('SOLine · Legacy ERP');
  await expect(originOf('s-3'), 'markup name is text').toHaveText('Orders <img src=x onerror=window.__s1235xss=1> · Web Shop');
  await expect(originOf('s-4'), 'dataset without a source names the dataset alone').toHaveText('Orphan Set');
  await expect(originOf('s-5')).toHaveText('Sales Ledger · Main ERP');
  await expect(row('s-1').locator('.wh-sug-item > .wh-sug-title'), 'title stands in wh-sug-item').toHaveCount(1);
  await expect(row('s-1').locator('.wh-sug-item > .wh-sug-origin'), 'origin stands in wh-sug-item').toHaveCount(1);
  await expect(originOf('s-1')).toHaveClass(/wh-sug-origin/);
  await expect(section().locator('img'), 'no markup element from a name').toHaveCount(0);
  expect(await page.evaluate(() => window.__s1235xss), 'no script ran from a name').toBeUndefined();
  await expect.poll(() => activeInfo(), 'the button keeps the keyboard when names arrive').toMatchObject({ action: 'dismiss', row: 's-1' });
  await expect(searchInput()).toHaveAttribute('placeholder', 'Find an item, dataset or source');
  await expect(searchInput()).toHaveAttribute('aria-label', 'Find an item, dataset or source');
  await expect(page.locator('#inbox-count')).toHaveAttribute('role', 'status');
  for (const w of [1440, 1000, 800, 390]) {
    await page.setViewportSize({ width: w, height: 900 });
    await assertGeometry();
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // ---- Names: opening on Audit history reads nothing for the list until shown.
  resetState();
  await page.goto('/studio.html?panel=audit#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations).toContain('Bearer ' + ADMIN_JWT);
  await expect(page.locator('[data-testid="audit-body"]'), 'audit tool opens').toBeVisible();
  await expect.poll(async () => await page.evaluate(() => {
    const sec = document.querySelector('section.wh-panel[data-panel="suggestions"]');
    const rows = sec ? Array.from(sec.querySelectorAll('[data-testid="suggestion"]')) : [];
    return rows.length >= 5 && rows.every((r) => { const o = r.querySelector('[data-testid="suggestion-origin"]'); return o && o.textContent === ''; });
  }), 'lines stay empty while another tool is open').toBe(true);
  await page.locator('[data-testid="nav-suggestions"]').click();
  await expect(originOf('s-1'), 'lines fill once Suggestions is chosen').toHaveText('SOLine · Main ERP');
  await expect(originOf('s-5')).toHaveText('Sales Ledger · Main ERP');

  // ---- Names: discovery brings a dataset, its line is right on return.
  await page.locator('[data-testid="nav-sources"]').click();
  await expect(page.locator('.src-row[data-id="src-erp"]'), 'source row stands').toBeVisible();
  await page.locator('.src-row[data-id="src-erp"] .src-discover').click();
  await expect(page.locator('#toast'), 'discovery reports').toContainText('Discovered 1 datasets');
  await page.locator('[data-testid="nav-suggestions"]').click();
  await expect(row('s-new'), 'discovered suggestion stands').toBeVisible();
  await expect(originOf('s-new'), 'discovered dataset line is right').toHaveText('New Arrivals · Main ERP');

  // ---- Search, typed with the keyboard, sending no request.
  resetState();
  await gotoAdminSuggestions();
  await expect(originOf('s-1')).toHaveText('SOLine · Main ERP');
  const requestsBeforeSearch = apiRequests.length;
  await searchInput().click();
  await page.keyboard.type('ERP SoLiNe');
  await expect(section().locator('[data-testid="suggestion"]'), 'two words, other order and case').toHaveCount(2);
  await expect(row('s-1')).toBeVisible();
  await expect(row('s-2')).toBeVisible();
  await expect(row('s-5')).toHaveCount(0);
  await expect(page.locator('#inbox-count')).toHaveText('2 of 5');
  await expect(chipCount('all')).toHaveText('2');
  await expect(chipCount('high')).toHaveText('1');
  await expect(chipCount('medium')).toHaveText('1');
  await expect(chipCount('low')).toHaveText('0');
  await clearSearch();
  await page.keyboard.type('ledger');
  await expect(section().locator('[data-testid="suggestion"]'), 'one word').toHaveCount(1);
  await expect(row('s-5')).toBeVisible();
  await expect(page.locator('#inbox-count')).toHaveText('1 of 5');
  await expect(chipCount('all')).toHaveText('1');
  await expect(chipCount('high')).toHaveText('1');
  await expect(chipCount('medium')).toHaveText('0');
  await expect(chipCount('low')).toHaveText('0');
  await chip('low').click();
  await expect(section().locator('[data-testid="suggestion"]'), 'chip leaves nothing').toHaveCount(0);
  await expect(section().locator('[data-testid="inbox-empty-filter"]'), 'chip-only empty keeps its sentence').toBeVisible();
  await expect(section().locator('[data-testid="inbox-empty-filter"]')).toContainText('No suggestions at this confidence.');
  await expect(section().locator('[data-testid="inbox-empty-search"]')).toHaveCount(0);
  await clearSearch();
  await chip('all').click();
  await searchInput().click();
  await page.keyboard.type('zzznothing');
  await expect(section().locator('[data-testid="suggestion"]'), 'words nobody has').toHaveCount(0);
  await expect(section().locator('[data-testid="inbox-empty-search"]'), 'search empty state stands').toBeVisible();
  await expect(section().locator('[data-testid="inbox-empty-search"]')).toContainText('No suggestion has these words in its item, dataset or source.');
  await expect(page.locator('#inbox-count')).toHaveText('0 of 5');
  await section().locator('[data-testid="inbox-empty-search"] [data-action="show-all"]').click();
  await expect(searchInput(), 'Show all empties the search').toHaveValue('');
  await expect(chip('all'), 'Show all presses All').toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => activeInfo(), 'Show all puts the keyboard in the search').toMatchObject({ id: 'suggestions-search' });
  await expect(section().locator('[data-testid="suggestion"]'), 'Show all restores the list').toHaveCount(5);
  await expect(page.locator('#inbox-count')).toHaveText('5');
  expect(apiRequests.length, 'no request is sent while searching').toBe(requestsBeforeSearch);

  // ---- Dashboards: accept without a dashboard creates Default Dashboard.
  resetState();
  await gotoAdminSuggestions();
  const select = page.locator('#accept-dashboard-select');
  const options = select.locator('option');
  await expect(options, 'default placeholder plus both dashboards').toHaveCount(3);
  await expect(select).toHaveValue('');
  await section().locator('[data-testid="suggestion"]').first().locator('[data-action="accept"]').click();
  await expect(options, 'the list is read again and holds Default Dashboard once').toHaveCount(3);
  await expect(page.locator('#accept-dashboard-select option:text-is("Default Dashboard")'), 'one Default Dashboard option').toHaveCount(1);
  await expect(select, 'the list stands on Default Dashboard').toHaveValue('d-default');
  await page.evaluate(() => Warehouse.loadInbox());
  await expect(options, 'still once after a load where it comes last').toHaveCount(3);
  await expect(select, 'still stands on it').toHaveValue('d-default');
  await page.goto('/#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations).toContain('Bearer ' + ADMIN_JWT);
  const emptyCard = page.locator('[data-testid="dashboard"][data-id="d-ops"]');
  const startLink = emptyCard.locator('[data-testid="dashboard-items-start"]');
  await expect(startLink, 'empty dashboard link carries its id').toHaveAttribute('href', 'studio.html?panel=suggestions&dashboard=d-ops');
  await startLink.click();
  await expect(page.locator('#accept-dashboard-select'), 'the page opens on that dashboard').toHaveValue('d-ops');
  await select.selectOption('d-exec');
  await page.evaluate(() => Warehouse.refresh());
  await expect(page.locator('#accept-dashboard-select'), 'a later choice stays on re-read').toHaveValue('d-exec');

  // ---- Decisions: Enter on Dismiss, held answer, one request, focus moves.
  resetState();
  await gotoAdminSuggestions();
  await expect(row('s-5')).toBeVisible();
  setHeld('POST /api/suggestions/s-5/dismiss');
  await dismissOf('s-5').focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => (heldRoutes['POST /api/suggestions/s-5/dismiss'] || []).length, 'the dismiss answer is held').toBeGreaterThanOrEqual(1);
  await acceptOf('s-5').click();
  await dismissOf('s-5').click();
  expect(decisionRequests.filter((r) => r.pathname === '/api/suggestions/s-5/dismiss').length, 'further presses send nothing').toBe(1);
  releaseHeld('POST /api/suggestions/s-5/dismiss');
  await expect(row('s-5'), 'the held row leaves on release').toHaveCount(0);
  await expect.poll(() => activeInfo(), 'next row Dismiss gets the keyboard').toMatchObject({ action: 'dismiss', row: 's-1' });
  setHeld('POST /api/suggestions/s-1/dismiss');
  await page.keyboard.press('Enter');
  await expect.poll(() => (heldRoutes['POST /api/suggestions/s-1/dismiss'] || []).length, 'the second answer is held').toBeGreaterThanOrEqual(1);
  releaseHeld('POST /api/suggestions/s-1/dismiss');
  await expect(row('s-1')).toHaveCount(0);
  expect(decisionRequests.filter((r) => r.pathname === '/api/suggestions/s-1/dismiss').length, 'Enter held there decides one row').toBe(1);
  await expect.poll(() => activeInfo(), 'focus moves again').toMatchObject({ action: 'dismiss', row: 's-4' });

  // ---- Decisions: a refused Accept shows the reason and can be retried.
  resetState();
  await gotoAdminSuggestions();
  failAccept = { id: 's-4', status: 422, detail: 'Dashboard is locked.' };
  await acceptOf('s-4').click();
  await expect(page.locator('#toast'), 'refused Accept shows the reason').toHaveText('Accept failed. Dashboard is locked.');
  await expect(row('s-4'), 'the refused row stays').toHaveCount(1);
  await acceptOf('s-4').click();
  await expect(row('s-4'), 'the same button works again').toHaveCount(0);

  // ---- Decisions: a user who went into the search keeps the keyboard there.
  resetState();
  await gotoAdminSuggestions();
  setHeld('POST /api/suggestions/s-5/dismiss');
  await dismissOf('s-5').focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => (heldRoutes['POST /api/suggestions/s-5/dismiss'] || []).length).toBeGreaterThanOrEqual(1);
  await searchInput().click();
  releaseHeld('POST /api/suggestions/s-5/dismiss');
  await expect(row('s-5')).toHaveCount(0);
  await expect.poll(() => activeInfo(), 'focus stays in the search').toMatchObject({ id: 'suggestions-search' });

  // ---- Decisions: last row of a chip, then the last row overall.
  resetState();
  await gotoAdminSuggestions();
  await chip('low').click();
  await expect(section().locator('[data-testid="suggestion"]'), 'only the low row').toHaveCount(1);
  setHeld('POST /api/suggestions/s-3/dismiss');
  await dismissOf('s-3').focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => (heldRoutes['POST /api/suggestions/s-3/dismiss'] || []).length).toBeGreaterThanOrEqual(1);
  releaseHeld('POST /api/suggestions/s-3/dismiss');
  await expect(section().locator('[data-testid="inbox-empty-filter"]'), 'chip empty state stands').toBeVisible();
  await expect.poll(() => activeInfo(), 'pressed chip gets the keyboard').toMatchObject({ testid: 'filter-low' });
  resetState();
  await gotoAdminSuggestions();
  for (const id of ['s-5', 's-1', 's-4', 's-2']) {
    await dismissOf(id).click();
    await expect(row(id), 'earlier rows leave one by one').toHaveCount(0);
  }
  await expect(section().locator('[data-testid="suggestion"]'), 'only the last row remains').toHaveCount(1);
  setHeld('POST /api/suggestions/s-3/dismiss');
  await dismissOf('s-3').focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => (heldRoutes['POST /api/suggestions/s-3/dismiss'] || []).length).toBeGreaterThanOrEqual(1);
  releaseHeld('POST /api/suggestions/s-3/dismiss');
  await expect(section().locator('[data-testid="inbox-empty"]'), 'empty list stands').toBeVisible();
  await expect.poll(() => activeInfo(), 'All chip gets the keyboard').toMatchObject({ testid: 'filter-all' });

  // ---- Failed reads: without the sources, lines name the dataset alone.
  resetState();
  failures['GET /api/sources'] = { status: 500, detail: 'Sources unavailable.' };
  await gotoAdminSuggestions();
  await expect(row('s-1')).toBeVisible();
  await expect(originOf('s-1')).toHaveText('SOLine');
  await expect(originOf('s-5')).toHaveText('Sales Ledger');

  // ---- Failed reads: a refused list keeps its note over chip, words, names.
  resetState();
  failures['GET /api/suggestions'] = { status: 500, detail: 'The suggestion queue is unavailable.' };
  setHeld('GET /api/datasets');
  setHeld('GET /api/sources');
  await gotoAdminSuggestions();
  await expect(page.locator('[data-testid="suggestions-error"]'), 'the refused list notes').toBeVisible();
  await expect(page.locator('[data-testid="suggestions-error"]')).toContainText('Could not load suggestions.');
  await chip('high').click();
  await expect(chip('high')).toHaveAttribute('aria-pressed', 'true');
  await searchInput().click();
  await page.keyboard.type('sales');
  await expect(page.locator('[data-testid="suggestions-error"]'), 'chip and words leave the note standing').toHaveCount(1);
  releaseHeld('GET /api/datasets');
  releaseHeld('GET /api/sources');
  await page.waitForTimeout(300);
  await expect(page.locator('[data-testid="suggestions-error"]'), 'names arriving leave the note standing').toHaveCount(1);
  delete failures['GET /api/suggestions'];
  await page.locator('[data-testid="suggestions-retry"]').click();
  await expect(row('s-5'), 'Retry brings what fits chip and words').toBeVisible();
  await expect(section().locator('[data-testid="suggestion"]')).toHaveCount(1);
  await expect(page.locator('#inbox-count')).toHaveText('1 of 5');
  await expect(originOf('s-5')).toHaveText('Sales Ledger · Main ERP');

  // ---- Failed reads: a rejected suggestions read shows the note, not the skeleton.
  resetState();
  await gotoAdminSuggestions();
  await expect(row('s-1'), 'rows stand before the rejected read').toBeVisible();
  await page.evaluate(async () => {
    window.__issue1235OrigApiGet = ApiClient.get;
    ApiClient.get = function (path) {
      if (path === '/suggestions') return Promise.reject(new Error('Connection dropped'));
      return window.__issue1235OrigApiGet.call(ApiClient, path);
    };
    await Warehouse.loadInbox();
  });
  await expect(page.locator('[data-testid="suggestions-error"]'), 'a rejected read notes in the inbox').toBeVisible();
  await expect(page.locator('[data-testid="suggestions-error"]')).toContainText('Could not load suggestions.');
  await expect(page.locator('[data-testid="suggestions-error"]')).toContainText('Connection dropped');
  await expect(page.locator('#inbox'), 'a rejected read clears aria-busy').not.toHaveAttribute('aria-busy');
  await expect(page.locator('[data-testid="suggestions-loading"]'), 'no skeleton is left').toHaveCount(0);
  await expect(section().locator('[data-testid="suggestion"]'), 'no stale row is left').toHaveCount(0);
  await expect(page.locator('#inbox-count'), 'counts are cleared').toHaveText('');
  await expect(page.locator('#filter-all-count'), 'chip counts are cleared').toHaveText('');
  await chip('high').click();
  await searchInput().click();
  await page.keyboard.type('sales');
  await expect(page.locator('[data-testid="suggestions-error"]'), 'chip and words leave the rejected-read note standing').toHaveCount(1);
  await expect(section().locator('[data-testid="suggestion"]'), 'stale rows are not brought back').toHaveCount(0);
  await page.evaluate(() => { ApiClient.get = window.__issue1235OrigApiGet; });
  await clearSearch();
  await chip('all').click();
  await page.locator('[data-testid="suggestions-retry"]').click();
  await expect(section().locator('[data-testid="suggestion"]'), 'Retry after a rejected read brings the list back').toHaveCount(5);
  await expect(page.locator('#inbox-count')).toHaveText('5');

  // ---- Other users: a known non-admin sees no buttons and four columns.
  resetState();
  freshNonce += 1;
  await page.goto('/studio.html?panel=suggestions&nonce=' + freshNonce + '#access_token=' + encodeURIComponent(VIEWER_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations).toContain('Bearer ' + VIEWER_JWT);
  await expect(page.locator('#auth-status')).toContainText('Signed in · viewer');
  await expect(row('s-1'), 'viewer rows stand').toBeVisible();
  await expect(section().locator('[data-testid="suggestion"] [data-action]'), 'viewer sees no decision buttons').toHaveCount(0);
  await expect(section().locator('[data-testid="inbox-header"] > *'), 'four columns for a viewer').toHaveCount(4);
  await expect(section().locator('[data-testid="inbox-header"]')).not.toContainText('Actions');
  await expect(page.locator('[data-testid="suggestions-target"]')).toHaveCount(0);
  await searchInput().click();
  await page.keyboard.type('sales');
  await expect(section().locator('[data-testid="suggestion"]'), 'search works for a viewer').toHaveCount(1);
  await expect(row('s-5')).toBeVisible();

  // ---- Other users: unknown identity keeps the buttons.
  resetState();
  meOverride = { status: 401, body: { detail: 'Not authenticated' } };
  freshNonce += 1;
  await page.goto('/studio.html?panel=suggestions&nonce=' + freshNonce + '#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect(page.locator('#auth-status'), 'identity is unknown').toContainText('Not signed in');
  await expect(row('s-1'), 'rows stand with unknown identity').toBeVisible();
  await expect(acceptOf('s-1'), 'buttons stand while identity is unknown').toBeVisible();
  await expect(dismissOf('s-1')).toBeVisible();

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
