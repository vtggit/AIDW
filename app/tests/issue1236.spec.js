'use strict';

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

test.setTimeout(300 * 1000);

const BOOT_STATE = 'ca-boot';
const ADMIN_JWT = 'ca1236-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const VIEWER_JWT = 'ca1236-viewer.eyJzdWIiOiJ2aWV3ZXIifQ.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const VIEWER_ME = { authenticated: true, user: { id: 2, username: 'viewer', roles: ['user'] } };
const XSS_NAME = 'Orders <img src=x onerror=window.__pwned1236=1>';

function makeFlag(id, datasetId, fieldId, category, rationale, confidence) {
  return { id, name: rationale, dataset_id: datasetId, discovered_field_id: fieldId, category, detection_tier: 'schema', status: 'flagged', confidence: confidence || 0.8, rationale, fingerprint: 'fp-' + id, created_at: '2026-10-11T00:00:00+00:00', updated_at: '2026-10-11T00:00:00+00:00' };
}
function mainData() {
  return {
    datasets: [
      { id: 'ds-1', name: 'Customers', source_id: 'src-1' },
      { id: 'ds-2', name: 'Customers', source_id: 'src-2' },
      { id: 'ds-3', name: XSS_NAME, source_id: 'src-3' },
      { id: 'ds-4', name: 'Orphan Set', source_id: null },
    ],
    sources: [
      { id: 'src-1', name: 'Main ERP', type: 'odata' },
      { id: 'src-2', name: 'Legacy ERP', type: 'odata' },
      { id: 'src-3', name: 'Web Shop', type: 'odata' },
    ],
    fields: [
      { id: 'fld-1', name: 'email_address', dataset_id: 'ds-1' },
      { id: 'fld-2', name: 'phone_number', dataset_id: 'ds-1' },
      { id: 'fld-3', name: 'ssn', dataset_id: 'ds-2' },
      { id: 'fld-4', name: 'order_id', dataset_id: 'ds-3' },
      { id: 'fld-5', name: 'nickname', dataset_id: 'ds-4' },
      { id: 'fld-6', name: 'birth_date', dataset_id: 'ds-2' },
    ],
    flags: [
      makeFlag('f-1', 'ds-1', 'fld-1', 'contact', 'Looks like email address'),
      makeFlag('f-2', 'ds-1', 'fld-2', 'contact', 'Phone pattern in customer file'),
      makeFlag('f-3', 'ds-2', 'fld-3', 'government_id', 'SSN format detected'),
      makeFlag('f-4', 'ds-3', 'fld-4', 'direct_identifier', 'Customer key in orders'),
      makeFlag('f-5', 'ds-4', 'fld-5', 'location', 'Postal code lookup'),
      makeFlag('f-6', 'ds-2', 'fld-6', 'health', 'Date of birth recorded'),
    ],
  };
}
function batchData() {
  return {
    datasets: [
      { id: 'ds-a', name: 'Alpha', source_id: 'src-a' },
      { id: 'ds-b', name: 'Beta', source_id: 'src-b' },
    ],
    sources: [
      { id: 'src-a', name: 'Alpha Source', type: 'odata' },
      { id: 'src-b', name: 'Beta Source', type: 'odata' },
    ],
    fields: [
      { id: 'fld-a1', name: 'alpha_email', dataset_id: 'ds-a' },
      { id: 'fld-a2', name: 'alpha_phone', dataset_id: 'ds-a' },
      { id: 'fld-b1', name: 'beta_income', dataset_id: 'ds-b' },
      { id: 'fld-b2', name: 'beta_zip', dataset_id: 'ds-b' },
    ],
    flags: [
      makeFlag('b-1', 'ds-a', 'fld-a1', 'contact', 'alpha token email'),
      makeFlag('b-2', 'ds-a', 'fld-a2', 'financial', 'alpha token phone'),
      makeFlag('b-3', 'ds-b', 'fld-b1', 'contact', 'alpha token income'),
      makeFlag('b-4', 'ds-b', 'fld-b2', 'location', 'alpha token zip'),
    ],
  };
}

test('issue1236 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err && err.message ? err.message : String(err)));
  await page.addInitScript((state) => sessionStorage.setItem('aicrm_oidc_state', state), BOOT_STATE);

  let flags = []; let datasets = []; let sources = []; let fields = [];
  let apiRequests = []; let decisionRequests = []; let meAuthorizations = [];
  let held = {}; let heldRoutes = {}; let failures = {}; let decisionFailures = {};
  let meOverride = null; let freshNonce = 0; let injectOnConfirmId = null; let injectFlag = null;
  const clone = (v) => JSON.parse(JSON.stringify(v));
  function resetState(data) {
    const d = data || mainData();
    flags = clone(d.flags); datasets = clone(d.datasets); sources = clone(d.sources); fields = clone(d.fields);
    held = {}; heldRoutes = {}; failures = {}; decisionFailures = {}; meOverride = null;
    injectOnConfirmId = null; injectFlag = null; decisionRequests = [];
  }
  function setHeld(key) { held[key] = true; if (!heldRoutes[key]) heldRoutes[key] = []; }
  function unhold(key) { delete held[key]; }
  function snapshotFor(key) {
    const pathname = key.split(' ')[1];
    if (pathname === '/api/pii-flags') return clone(flags);
    if (pathname === '/api/datasets') return clone(datasets);
    if (pathname === '/api/sources') return clone(sources);
    if (pathname === '/api/discovered-fields') return clone(fields);
    return [];
  }
  function releaseHeld(key) {
    const stored = heldRoutes[key] || []; heldRoutes[key] = []; delete held[key];
    for (const item of stored) {
      const pathname = key.split(' ')[1];
      const m = /^\/api\/pii-flags\/([^/]+)\/(confirm|dismiss)$/.exec(pathname);
      if (m) {
        const id = decodeURIComponent(m[1]); const action = m[2];
        flags = flags.filter((f) => String(f.id) !== id);
        item.route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id, status: action === 'confirm' ? 'confirmed' : 'dismissed' }) });
      } else {
        item.route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(item.snapshot) });
      }
    }
  }
  await page.route('**/api/**', (route) => {
    const request = route.request(); const url = new URL(request.url()); const method = request.method();
    const auth = request.headers()['authorization'] || null; const key = method + ' ' + url.pathname;
    apiRequests.push({ method, pathname: url.pathname });
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (method === 'POST' && /^\/api\/pii-flags\/[^/]+\/(confirm|dismiss)$/.test(url.pathname)) decisionRequests.push({ method, pathname: url.pathname });
    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      meAuthorizations.push(auth);
      if (meOverride) return json(meOverride.status, meOverride.body);
      if (auth === 'Bearer ' + ADMIN_JWT) return json(200, ADMIN_ME);
      if (auth === 'Bearer ' + VIEWER_JWT) return json(200, VIEWER_ME);
      return json(401, { detail: 'Not authenticated' });
    }
    if (held[key]) { (heldRoutes[key] = heldRoutes[key] || []).push({ route, snapshot: snapshotFor(key) }); return; }
    if (failures[key]) return json(failures[key].status, { detail: failures[key].detail });
    if (method === 'GET' && url.pathname === '/api/pii-flags') return json(200, clone(flags));
    if (method === 'GET' && url.pathname === '/api/datasets') return json(200, clone(datasets));
    if (method === 'GET' && url.pathname === '/api/sources') return json(200, clone(sources));
    if (method === 'GET' && url.pathname === '/api/discovered-fields') return json(200, clone(fields));
    if (method === 'GET' && url.pathname === '/api/suggestions') return json(200, []);
    if (method === 'GET' && url.pathname === '/api/dashboards') return json(200, []);
    if (method === 'GET' && url.pathname === '/api/dashboard-items') return json(200, []);
    if (method === 'GET' && url.pathname === '/api/dashboard-item-layouts') return json(200, []);
    if (method === 'GET' && /^\/api\/dashboard-items\/[^/]+\/data$/.test(url.pathname)) return json(200, { series: [] });
    if (method === 'POST' && /^\/api\/pii-flags\/([^/]+)\/(confirm|dismiss)$/.test(url.pathname)) {
      const m = /^\/api\/pii-flags\/([^/]+)\/(confirm|dismiss)$/.exec(url.pathname);
      const id = decodeURIComponent(m[1]); const action = m[2];
      if (decisionFailures[id]) { const f = decisionFailures[id]; delete decisionFailures[id]; return json(f.status, { detail: f.detail }); }
      flags = flags.filter((f) => String(f.id) !== id);
      if (injectOnConfirmId === id && action === 'confirm' && injectFlag && !flags.some((f) => f.id === injectFlag.id)) flags.push(clone(injectFlag));
      return json(200, { id, status: action === 'confirm' ? 'confirmed' : 'dismissed' });
    }
    return json(200, []);
  });

  const section = () => page.locator('section.wh-panel[data-panel="pii"]');
  const row = (id) => section().locator(`[data-testid="pii-flag"][data-id="${id}"]`);
  const group = (ds) => section().locator(`[data-testid="pii-group"][data-id="${ds}"]`);
  const groupSource = (ds) => group(ds).locator('[data-testid="pii-group-source"]');
  const groupName = (ds) => group(ds).locator('.wh-pii-group-name');
  const chip = (k) => section().locator(`[data-testid="pii-filter-${k}"]`);
  const chipCount = (k) => section().locator(`[data-testid="pii-filter-${k}-count"]`);
  const searchInput = () => page.locator('#pii-search');
  const batch = () => page.locator('#pii-batch');
  const askConfirm = () => batch().locator('[data-action="pii-ask-confirm"]');
  const askDismiss = () => batch().locator('[data-action="pii-ask-dismiss"]');
  const toast = () => page.locator('#toast');
  async function gotoPiiAs(jwt, username) {
    freshNonce += 1;
    await page.goto('/studio.html?panel=pii&nonce=' + freshNonce + '#access_token=' + encodeURIComponent(jwt) + '&state=' + BOOT_STATE);
    await expect.poll(() => meAuthorizations, 'sign-in reaches /api/auth/me').toContain('Bearer ' + jwt);
    await expect(page.locator('#auth-status'), 'signed in').toContainText('Signed in · ' + username);
  }
  async function gotoAdminPii() { await gotoPiiAs(ADMIN_JWT, 'admin'); }
  async function clearSearch() {
    await searchInput().click(); await page.keyboard.press('Control+A'); await page.keyboard.press('Backspace');
    await expect(searchInput()).toHaveValue('');
  }
  async function activeInfo() {
    return await page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return null;
      return {
        tag: el.tagName, id: el.id || '', testid: el.getAttribute('data-testid') || '',
        action: el.getAttribute('data-action') || '', filter: el.getAttribute('data-pii-filter') || '',
        rowId: el.closest ? (el.closest('[data-testid="pii-flag"]') ? el.closest('[data-testid="pii-flag"]').getAttribute('data-id') : '') : '',
        batchQuestion: !!(el.closest && el.closest('[data-testid="pii-batch-question"]')),
        batch: !!(el.closest && el.closest('#pii-batch')),
      };
    });
  }
  async function dispatchClick(locator) {
    await locator.evaluate((el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  }
  async function layoutSnapshot() {
    return await page.evaluate(() => {
      try {
        const sectionEl = document.querySelector('section.wh-panel[data-panel="pii"]');
        const search = document.getElementById('pii-search');
        const chipBtn = sectionEl ? sectionEl.querySelector('.wh-pii-chip') : null;
        const batchEl = document.getElementById('pii-batch');
        if (!sectionEl || !search || !chipBtn || !batchEl) return null;
        const question = sectionEl.querySelector('[data-testid="pii-batch-question"]');
        const partsEls = question ? [question, question.querySelector('[data-action="pii-batch-go"]'), question.querySelector('[data-action="pii-batch-cancel"]')].filter(Boolean) : [batchEl];
        const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
        const searchRect = rect(search); const sectionRect = rect(sectionEl);
        const parts = partsEls.map(rect);
        const overlap = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        const groups = Array.from(sectionEl.querySelectorAll('[data-testid="pii-group-head"]')).map((head) => {
          const n = head.querySelector('.wh-pii-group-name'); const s = head.querySelector('[data-testid="pii-group-source"]');
          if (!n || !s) return null;
          return { name: rect(n), source: rect(s), sourceText: s.textContent || '' };
        });
        if (!groups.length || groups.some((g) => !g)) return null;
        const categories = Array.from(sectionEl.querySelectorAll('[data-testid="pii-category"]')).map((el) => rect(el).width);
        if (!categories.length) return null;
        const details = Array.from(sectionEl.querySelectorAll('[data-testid="pii-detail"]')).map((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
        if (!details.length) return null;
        return {
          search: searchRect, chipBtn: rect(chipBtn), section: sectionRect, parts,
          overlapSearch: parts.some((p) => overlap(p, searchRect)),
          inside: parts.every((p) => p.left >= sectionRect.left - 1 && p.right <= sectionRect.right + 1 && p.top >= sectionRect.top - 1 && p.bottom <= sectionRect.bottom + 1),
          groups, maxCategory: Math.max(...categories), details,
        };
      } catch { return null; }
    });
  }

  // ---- Sources: rows stand while /sources is held, heads fill on release.
  resetState();
  setHeld('GET /api/sources');
  await gotoAdminPii();
  await expect(searchInput(), 'search line is always there').toHaveAttribute('type', 'search');
  await expect(searchInput()).toHaveAttribute('placeholder', 'Find a field, dataset or reason');
  await expect(searchInput()).toHaveAttribute('aria-label', 'Find a field, dataset or reason');
  await expect(page.locator('#pii-count')).toHaveAttribute('role', 'status');
  await expect(batch()).toHaveAttribute('role', 'group');
  await expect(batch()).toHaveAttribute('aria-label', 'Decide all flags in the list');
  await expect(row('f-1'), 'rows stand while /sources is held').toBeVisible();
  await expect.poll(() => (heldRoutes['GET /api/sources'] || []).length, 'sources read is held').toBeGreaterThan(0);
  await row('f-1').locator('[data-action="pii-confirm"]').focus();
  releaseHeld('GET /api/sources');
  await expect(groupSource('ds-1')).toHaveText('Main ERP');
  await expect(groupSource('ds-2')).toHaveText('Legacy ERP');
  await expect(groupName('ds-2')).toHaveText('Customers');
  await expect(groupSource('ds-3')).toHaveText('Web Shop');
  await expect(groupName('ds-3')).toHaveText(XSS_NAME);
  await expect(section().locator('img'), 'markup name is text, not an element').toHaveCount(0);
  await expect(groupSource('ds-4')).toHaveText('');
  await expect.poll(() => activeInfo(), 'button still has the keyboard after sources arrive').toMatchObject({ action: 'pii-confirm', rowId: 'f-1' });
  await expect(batch().locator('button'), 'bar is empty on All with no search').toHaveCount(0);
  const sourcesBeforeRefresh = apiRequests.filter((r) => r.pathname === '/api/sources').length;
  await page.evaluate(() => Warehouse.refresh());
  await expect.poll(() => apiRequests.filter((r) => r.pathname === '/api/sources').length, 'refresh reads /sources again').toBeGreaterThan(sourcesBeforeRefresh);
  await expect(groupSource('ds-1'), 'heads still right after refresh').toHaveText('Main ERP');

  // ---- Sources also stand when Audit history goes to PII flags through the menu.
  resetState();
  setHeld('GET /api/sources');
  freshNonce += 1;
  await page.goto('/studio.html?panel=audit&nonce=' + freshNonce + '#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect(page.locator('section.wh-panel[data-panel="audit"]'), 'audit panel opens').toBeVisible();
  await page.locator('.aidw-nav-item[data-nav-panel="pii"]').click();
  await expect(row('f-1'), 'rows stand while /sources is held after navigation').toBeVisible();
  await expect.poll(() => (heldRoutes['GET /api/sources'] || []).length, 'sources read is held after navigation').toBeGreaterThan(0);
  releaseHeld('GET /api/sources');
  await expect(groupSource('ds-1')).toHaveText('Main ERP');
  await expect(groupSource('ds-2')).toHaveText('Legacy ERP');

  // ---- Search, typed with the keyboard, sending no request.
  resetState();
  await gotoAdminPii();
  await expect(groupSource('ds-1')).toHaveText('Main ERP');
  const requestsBeforeSearch = apiRequests.length;
  await searchInput().click();
  await page.keyboard.type('ERP CUSTOMER');
  await expect(section().locator('[data-testid="pii-flag"]'), 'two words, other order and case').toHaveCount(4);
  await expect(row('f-1')).toBeVisible(); await expect(row('f-3')).toBeVisible();
  await expect(page.locator('#pii-count')).toHaveText('4 of 6');
  await expect(chipCount('all')).toHaveText('4');
  await expect(chipCount('contact')).toHaveText('2');
  await expect(chipCount('government_id')).toHaveText('1');
  await expect(chipCount('health')).toHaveText('1');
  await expect(chipCount('direct_identifier')).toHaveText('0');
  await expect(chipCount('location')).toHaveText('0');
  await chip('direct_identifier').click();
  await expect(section().locator('[data-testid="pii-flag"]'), 'chip leaves nothing found').toHaveCount(0);
  await expect(section().locator('[data-testid="pii-empty-category"]'), 'chip-only empty keeps its sentence').toBeVisible();
  await expect(section().locator('[data-testid="pii-empty-category"]')).toContainText('No flags in this category.');
  await expect(section().locator('[data-testid="pii-empty-search"]')).toHaveCount(0);
  await expect.poll(() => activeInfo(), 'keyboard is on the chip').toMatchObject({ testid: 'pii-filter-direct_identifier' });
  await clearSearch();
  await chip('all').click();
  await expect(section().locator('[data-testid="pii-flag"]'), 'clearing restores the list').toHaveCount(6);
  await searchInput().click();
  await page.keyboard.type('SSN');
  await expect(row('f-3'), 'reason search').toBeVisible();
  await expect(section().locator('[data-testid="pii-flag"]')).toHaveCount(1);
  await clearSearch();
  await searchInput().click();
  await page.keyboard.type('zzznothing');
  await expect(section().locator('[data-testid="pii-flag"]'), 'words nobody has').toHaveCount(0);
  await expect(section().locator('[data-testid="pii-empty-search"]')).toBeVisible();
  await expect(section().locator('[data-testid="pii-empty-search"]')).toContainText('No flag has these words in its field, dataset, source or reason.');
  await expect(page.locator('#pii-count')).toHaveText('0 of 6');
  await section().locator('[data-testid="pii-empty-search"] [data-action="pii-show-all"]').click();
  await expect(searchInput(), 'Show all empties the search').toHaveValue('');
  await expect(chip('all'), 'Show all presses All').toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => activeInfo(), 'Show all puts the keyboard in the search').toMatchObject({ id: 'pii-search' });
  await expect(section().locator('[data-testid="pii-flag"]'), 'Show all restores the list').toHaveCount(6);
  await expect(page.locator('#pii-count')).toHaveText('6');
  expect(apiRequests.length, 'no request is sent while searching').toBe(requestsBeforeSearch);

  // ---- All at once: bar empty until chosen, Cancel, held Enter only asks, layout.
  resetState(batchData());
  await gotoAdminPii();
  await expect(section().locator('[data-testid="pii-flag"]')).toHaveCount(4);
  await expect(batch().locator('button'), 'bar empty on All').toHaveCount(0);
  await chip('contact').click();
  await expect(askConfirm()).toHaveText('Confirm these 2');
  await expect(askDismiss()).toHaveText('Dismiss these 2');
  await chip('all').click();
  await expect(batch().locator('button'), 'bar empty again on All').toHaveCount(0);
  await searchInput().click();
  await page.keyboard.type('alpha');
  await expect(askConfirm()).toHaveText('Confirm these 4');
  await expect(askDismiss()).toHaveText('Dismiss these 4');
  await expect(askConfirm()).toHaveClass(/btn-primary/);
  await expect(askDismiss()).toHaveClass(/btn-danger/);
  const batchStyles = await page.evaluate(() => {
    const c = document.querySelector('[data-action="pii-ask-confirm"]'); const d = document.querySelector('[data-action="pii-ask-dismiss"]');
    return { cBg: getComputedStyle(c).backgroundColor, dBg: getComputedStyle(d).backgroundColor, cLabel: c.getAttribute('aria-label'), dLabel: d.getAttribute('aria-label') };
  });
  expect(batchStyles.cBg, 'confirm and dismiss differ visually').not.toBe(batchStyles.dBg);
  expect(batchStyles.cLabel).toContain('hidden');
  expect(batchStyles.dLabel).toContain('visible');
  const decisionsBeforeAsk = decisionRequests.length;
  await askDismiss().focus();
  await page.keyboard.down('Enter');
  await page.waitForTimeout(250);
  await expect(page.locator('[data-testid="pii-batch-question"]'), 'held Enter only asks').toBeVisible();
  await expect(page.locator('[data-testid="pii-batch-question"]')).toContainText('Dismiss these 4 flags of 2 datasets? Dashboards, profiles and the feed then show the values.');
  await expect(page.locator('#pii-batch [data-action="pii-batch-go"]')).toHaveText('Dismiss 4 flags');
  expect(decisionRequests.length, 'no decision sent while asking').toBe(decisionsBeforeAsk);
  await page.keyboard.up('Enter');
  for (const width of [1440, 1000, 800, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(100);
    await expect.poll(() => layoutSnapshot(), 'layout helper finds the section at ' + width).not.toBeNull();
    const snap = await layoutSnapshot();
    expect(snap.search.height, 'search is as high as a chip at ' + width).toBe(snap.chipBtn.height);
    expect(snap.inside, 'parts of the bar lie inside the section at ' + width).toBe(true);
    expect(snap.overlapSearch, 'parts of the bar do not overlap the search at ' + width).toBe(false);
    expect(snap.maxCategory, 'category labels narrower than 160px at ' + width).toBeLessThan(160);
    for (const g of snap.groups) {
      expect(g.sourceText, 'a source stands beside its dataset at ' + width).not.toBe('');
      expect(Math.abs(g.source.top - g.name.top), 'source on the same line as the dataset at ' + width).toBeLessThanOrEqual(6);
      expect(g.source.left, 'source beside the dataset at ' + width).toBeGreaterThanOrEqual(g.name.right - 1);
    }
    if (width <= 900) {
      for (const d of snap.details) expect(d.scroll, 'no reason is cut at ' + width).toBeLessThanOrEqual(d.client + 1);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('#pii-batch [data-action="pii-batch-cancel"]').click();
  await expect(page.locator('[data-testid="pii-batch-question"]'), 'Cancel takes the question away').toHaveCount(0);
  await expect.poll(() => activeInfo(), 'Cancel returns the keyboard to the asking button').toMatchObject({ action: 'pii-ask-dismiss' });
  await page.evaluate(() => Warehouse.loadPiiFlags());
  await expect(section().locator('[data-testid="pii-flag"]'), 'list read again while bar button has the keyboard').toHaveCount(4);
  await expect.poll(() => activeInfo(), 'bar button keeps the keyboard after a re-read').toMatchObject({ action: 'pii-ask-dismiss' });
  await askDismiss().click();
  await expect(page.locator('[data-testid="pii-batch-question"]')).toBeVisible();
  await chip('contact').click();
  await expect(page.locator('[data-testid="pii-batch-question"]'), 'another chip takes the question away').toHaveCount(0);
  await expect(section().locator('[data-testid="pii-flag"]')).toHaveCount(2);
  await chip('all').click();
  await searchInput().click();
  await page.keyboard.type(' token');
  await expect(page.locator('[data-testid="pii-batch-question"]'), 'other words take the question away').toHaveCount(0);

  // ---- All at once: partial failure, then Enter twice decides the rest.
  resetState(batchData());
  await gotoAdminPii();
  await searchInput().click(); await page.keyboard.type('alpha');
  await expect(askDismiss()).toHaveText('Dismiss these 4');
  setHeld('POST /api/pii-flags/b-2/dismiss');
  decisionFailures['b-3'] = { status: 500, detail: 'Third flag is locked.' };
  await askDismiss().click();
  await expect(page.locator('[data-testid="pii-batch-question"]')).toBeVisible();
  await page.locator('#pii-batch [data-action="pii-batch-go"]').click();
  await expect.poll(async () => page.locator('[data-testid="pii-batch-progress"] progress').getAttribute('value'), 'progress says 1 while the second answer is held').toBe('1');
  await expect(page.locator('[data-testid="pii-batch-progress"]')).toContainText('Dismissing 4 flags');
  expect(decisionRequests.length, 'first and held second requests').toBe(2);
  await dispatchClick(row('b-3').locator('[data-action="pii-dismiss"]'));
  await page.waitForTimeout(150);
  expect(decisionRequests.length, 'a press on a batch flag sends nothing while running').toBe(2);
  await dispatchClick(chip('contact'));
  await page.waitForTimeout(150);
  await expect.poll(async () => page.locator('[data-testid="pii-batch-progress"] progress').getAttribute('value'), 'a chip does not end the batch').toBe('1');
  await dispatchClick(chip('all'));
  releaseHeld('POST /api/pii-flags/b-2/dismiss');
  await expect(toast(), 'toast says how far it came and why it ended').toHaveText('2 of 4 flags dismissed. Third flag is locked.');
  await expect(section().locator('[data-testid="pii-flag"]'), 'two flags are left').toHaveCount(2);
  await expect(askDismiss()).toHaveText('Dismiss these 2');
  await expect.poll(() => activeInfo(), 'keyboard is on the button that asks for the left flags').toMatchObject({ action: 'pii-ask-dismiss' });
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-testid="pii-batch-question"]'), 'first Enter asks').toBeVisible();
  await page.keyboard.press('Enter');
  await expect(section().locator('[data-testid="pii-flag"]'), 'Enter twice decides the rest').toHaveCount(0);
  await expect(section().locator('[data-testid="pii-empty-search"]'), 'search empty state with no flags left').toBeVisible();

  // ---- Two flags confirmed at once.
  resetState({
    datasets: [{ id: 'ds-a', name: 'Alpha', source_id: 'src-a' }],
    sources: [{ id: 'src-a', name: 'Alpha Source', type: 'odata' }],
    fields: [{ id: 'fld-a1', name: 'alpha_email', dataset_id: 'ds-a' }, { id: 'fld-a2', name: 'alpha_phone', dataset_id: 'ds-a' }],
    flags: [makeFlag('c-1', 'ds-a', 'fld-a1', 'contact', 'alpha token'), makeFlag('c-2', 'ds-a', 'fld-a2', 'financial', 'alpha token')],
  });
  await gotoAdminPii();
  await searchInput().click(); await page.keyboard.type('alpha');
  await askConfirm().click();
  await expect(page.locator('[data-testid="pii-batch-question"]')).toContainText('Confirm these 2 flags of one dataset as personal data? Their values stay hidden.');
  await page.locator('#pii-batch [data-action="pii-batch-go"]').click();
  await expect(toast()).toHaveText('2 flags confirmed as personal data.');
  await expect(section().locator('[data-testid="pii-flag"]')).toHaveCount(0);

  // ---- A 403 batch refusal ends like any refusal.
  resetState({
    datasets: [{ id: 'ds-a', name: 'Alpha', source_id: 'src-a' }],
    sources: [{ id: 'src-a', name: 'Alpha Source', type: 'odata' }],
    fields: [{ id: 'fld-a1', name: 'alpha_email', dataset_id: 'ds-a' }, { id: 'fld-a2', name: 'alpha_phone', dataset_id: 'ds-a' }],
    flags: [makeFlag('d-1', 'ds-a', 'fld-a1', 'contact', 'alpha token'), makeFlag('d-2', 'ds-a', 'fld-a2', 'financial', 'alpha token')],
  });
  await gotoAdminPii();
  await searchInput().click(); await page.keyboard.type('alpha');
  decisionFailures['d-1'] = { status: 403, detail: 'Only admins may decide PII flags.' };
  await askDismiss().click();
  await page.locator('#pii-batch [data-action="pii-batch-go"]').click();
  await expect(toast()).toHaveText('0 of 2 flags dismissed. Only admins may decide PII flags.');
  await expect(section().locator('[data-testid="pii-flag"]'), 'flags stay after a 403').toHaveCount(2);
  await expect(askDismiss()).toHaveText('Dismiss these 2');

  // ---- One at a time.
  resetState({
    datasets: [{ id: 'ds-a', name: 'Alpha', source_id: 'src-a' }, { id: 'ds-b', name: 'Beta', source_id: 'src-b' }],
    sources: [{ id: 'src-a', name: 'Alpha Source', type: 'odata' }, { id: 'src-b', name: 'Beta Source', type: 'odata' }],
    fields: [{ id: 'fld-a1', name: 'alpha_email', dataset_id: 'ds-a' }, { id: 'fld-b1', name: 'beta_income', dataset_id: 'ds-b' }, { id: 'fld-b2', name: 'beta_zip', dataset_id: 'ds-b' }],
    flags: [makeFlag('e-1', 'ds-a', 'fld-a1', 'contact', 'alpha token'), makeFlag('e-2', 'ds-b', 'fld-b1', 'financial', 'alpha token'), makeFlag('e-3', 'ds-b', 'fld-b2', 'location', 'alpha token')],
  });
  await gotoAdminPii();
  setHeld('POST /api/pii-flags/e-1/dismiss');
  await row('e-1').locator('[data-action="pii-dismiss"]').focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => decisionRequests.length, 'one request goes out').toBe(1);
  await row('e-1').locator('[data-action="pii-confirm"]').click();
  await page.waitForTimeout(120);
  await row('e-1').locator('[data-action="pii-dismiss"]').click();
  await page.waitForTimeout(120);
  expect(decisionRequests.length, 'held answer blocks both row buttons').toBe(1);
  releaseHeld('POST /api/pii-flags/e-1/dismiss');
  await expect(row('e-1')).toHaveCount(0);
  await expect.poll(() => activeInfo(), 'next row Dismiss has the keyboard').toMatchObject({ action: 'pii-dismiss', rowId: 'e-2' });
  decisionFailures['e-2'] = { status: 500, detail: 'Dismiss <b>blocked</b>.' };
  await row('e-2').locator('[data-action="pii-dismiss"]').click();
  await expect(toast()).toHaveText('Dismiss failed. Dismiss <b>blocked</b>.');
  await expect(toast().locator('b'), 'refusal reason is text, not markup').toHaveCount(0);
  await expect(row('e-2'), 'row stays after a failed decision').toBeVisible();
  await row('e-2').locator('[data-action="pii-dismiss"]').click();
  await expect(row('e-2')).toHaveCount(0);
  decisionFailures['e-3'] = { status: 500, detail: 'Confirm <b>blocked</b>.' };
  await row('e-3').locator('[data-action="pii-confirm"]').click();
  await expect(toast()).toHaveText('Confirm failed. Confirm <b>blocked</b>.');
  await expect(row('e-3')).toBeVisible();
  await row('e-3').locator('[data-action="pii-confirm"]').click();
  await expect(section().locator('[data-testid="pii-flag"]'), 'last row decided').toHaveCount(0);
  await expect.poll(() => activeInfo(), 'no row left: pressed chip has the keyboard').toMatchObject({ testid: 'pii-filter-all' });
  // Two decisions, first list answered last.
  resetState({
    datasets: [{ id: 'ds-a', name: 'Alpha', source_id: 'src-a' }],
    sources: [{ id: 'src-a', name: 'Alpha Source', type: 'odata' }],
    fields: [{ id: 'fld-a1', name: 'alpha_email', dataset_id: 'ds-a' }, { id: 'fld-a2', name: 'alpha_phone', dataset_id: 'ds-a' }],
    flags: [makeFlag('s-1', 'ds-a', 'fld-a1', 'contact', 'alpha token'), makeFlag('s-2', 'ds-a', 'fld-a2', 'financial', 'alpha token')],
  });
  await gotoAdminPii();
  await expect(row('s-1'), 'the list is drawn before its next read is held').toBeVisible();
  setHeld('GET /api/pii-flags');
  await row('s-1').locator('[data-action="pii-dismiss"]').click();
  await expect.poll(() => (heldRoutes['GET /api/pii-flags'] || []).length, 'first list is held').toBeGreaterThan(0);
  unhold('GET /api/pii-flags');
  await row('s-2').locator('[data-action="pii-dismiss"]').click();
  await expect(section().locator('[data-testid="pii-flag"]'), 'second decision draws the empty list').toHaveCount(0);
  releaseHeld('GET /api/pii-flags');
  await page.waitForTimeout(200);
  await expect(section().locator('[data-testid="pii-flag"]'), 'older answer is dropped').toHaveCount(0);

  // ---- Failed reads.
  resetState();
  failures['GET /api/sources'] = { status: 500, detail: 'Sources unavailable.' };
  await gotoAdminPii();
  await expect(row('f-1')).toBeVisible();
  await expect(groupName('ds-1')).toHaveText('Customers');
  await expect(groupSource('ds-1')).toHaveText('');
  delete failures['GET /api/sources'];
  resetState();
  await gotoAdminPii();
  await expect(groupSource('ds-1')).toHaveText('Main ERP');
  await chip('contact').click();
  await searchInput().click(); await page.keyboard.type('customer');
  await expect(section().locator('[data-testid="pii-flag"]')).toHaveCount(2);
  failures['GET /api/pii-flags'] = { status: 500, detail: 'Flags unavailable.' };
  await page.evaluate(() => Warehouse.loadPiiFlags());
  await expect(page.locator('#pii-inbox [data-testid="pii-error"]')).toBeVisible();
  await expect(batch().locator('button'), 'bar is empty with a refused list').toHaveCount(0);
  await searchInput().click(); await page.keyboard.type(' phone');
  await expect(page.locator('#pii-inbox [data-testid="pii-error"]'), 'typed words leave the note standing').toBeVisible();
  await expect(section().locator('[data-testid="pii-flag"]')).toHaveCount(0);
  delete failures['GET /api/pii-flags'];
  await page.locator('#pii-inbox [data-testid="pii-retry"]').click();
  await expect(row('f-2'), 'Retry brings what fits words and chip').toBeVisible();
  await expect(section().locator('[data-testid="pii-flag"]')).toHaveCount(1);
  await expect(chip('contact')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#pii-count')).toHaveText('1 of 6');

  // ---- Other users.
  resetState();
  meOverride = { status: 401, body: { detail: 'Not authenticated' } };
  await gotoPiiAs(ADMIN_JWT, 'admin').catch(() => {});
  await expect(page.locator('#auth-status'), 'identity is unknown').toContainText('Not signed in');
  await expect(row('f-1'), 'rows stand with unknown identity').toBeVisible();
  await expect(row('f-1').locator('[data-action="pii-confirm"]'), 'buttons stand while identity is unknown').toBeVisible();
  await expect(row('f-1').locator('[data-action="pii-dismiss"]')).toBeVisible();
  meOverride = null;
  resetState();
  await gotoPiiAs(VIEWER_JWT, 'viewer');
  await expect(row('f-1'), 'viewer rows stand').toBeVisible();
  await expect(section().locator('[data-testid="pii-flag"] [data-action]'), 'viewer sees no row buttons').toHaveCount(0);
  await searchInput().click(); await page.keyboard.type('customer');
  await expect(section().locator('[data-testid="pii-flag"]'), 'search works for a viewer').toHaveCount(5);
  await expect(batch().locator('button'), 'viewer sees no batch buttons').toHaveCount(0);

  // ---- Identifiers: confirm only in the bar, row Dismiss still works.
  for (const category of ['direct_identifier', 'government_id', 'health', 'credential']) {
    resetState({
      datasets: [{ id: 'ds-a', name: 'Alpha', source_id: 'src-a' }],
      sources: [{ id: 'src-a', name: 'Alpha Source', type: 'odata' }],
      fields: [{ id: 'fld-a1', name: 'alpha_email', dataset_id: 'ds-a' }, { id: 'fld-a2', name: 'alpha_phone', dataset_id: 'ds-a' }],
      flags: [makeFlag('sens-' + category, 'ds-a', 'fld-a1', category, 'alpha sensitive'), makeFlag('oth-' + category, 'ds-a', 'fld-a2', 'contact', 'alpha ordinary')],
    });
    await gotoAdminPii();
    await searchInput().click(); await page.keyboard.type('alpha');
    await expect(askConfirm(), category + ' leaves Confirm in the bar').toHaveText('Confirm these 2');
    await expect(askDismiss(), category + ' leaves no batch Dismiss').toHaveCount(0);
    await row('sens-' + category).locator('[data-action="pii-dismiss"]').click();
    await expect(row('sens-' + category), 'row Dismiss works for ' + category).toHaveCount(0);
  }
  resetState({
    datasets: [{ id: 'ds-a', name: 'Alpha', source_id: 'src-a' }],
    sources: [{ id: 'src-a', name: 'Alpha Source', type: 'odata' }],
    fields: [{ id: 'fld-a1', name: 'alpha_email', dataset_id: 'ds-a' }, { id: 'fld-a2', name: 'alpha_phone', dataset_id: 'ds-a' }],
    flags: [
      makeFlag('x-1', 'ds-a', 'fld-a1', 'direct_identifier', 'alpha sensitive'),
      makeFlag('x-2', 'ds-a', 'fld-a1', 'government_id', 'alpha sensitive'),
      makeFlag('x-3', 'ds-a', 'fld-a1', 'health', 'alpha sensitive'),
      makeFlag('x-4', 'ds-a', 'fld-a1', 'credential', 'alpha sensitive'),
      makeFlag('x-5', 'ds-a', 'fld-a2', 'contact', 'alpha ordinary'),
      makeFlag('x-6', 'ds-a', 'fld-a2', 'financial', 'alpha ordinary'),
    ],
  });
  await gotoAdminPii();
  await searchInput().click(); await page.keyboard.type('alpha');
  await expect(askConfirm()).toHaveText('Confirm these 6');
  await expect(askDismiss()).toHaveCount(0);
  await clearSearch();
  await searchInput().click(); await page.keyboard.type('ordinary');
  await expect(askDismiss(), 'Dismiss returns once sensitive flags are left out').toHaveText('Dismiss these 2');

  // ---- A list that changes under the question.
  resetState({
    datasets: [{ id: 'ds-a', name: 'Alpha', source_id: 'src-a' }],
    sources: [{ id: 'src-a', name: 'Alpha Source', type: 'odata' }],
    fields: [{ id: 'fld-a1', name: 'alpha_email', dataset_id: 'ds-a' }, { id: 'fld-a2', name: 'alpha_phone', dataset_id: 'ds-a' }, { id: 'fld-new', name: 'health_note', dataset_id: 'ds-a' }],
    flags: [makeFlag('q-1', 'ds-a', 'fld-a1', 'contact', 'alpha token'), makeFlag('q-2', 'ds-a', 'fld-a2', 'financial', 'alpha token'), makeFlag('q-3', 'ds-a', 'fld-a1', 'contact', 'alpha token')],
  });
  injectOnConfirmId = 'q-1';
  injectFlag = makeFlag('q-new', 'ds-a', 'fld-new', 'health', 'alpha token');
  await gotoAdminPii();
  await searchInput().click(); await page.keyboard.type('alpha');
  await askDismiss().click();
  await expect(page.locator('[data-testid="pii-batch-question"]')).toBeVisible();
  await row('q-1').locator('[data-action="pii-confirm"]').click();
  await expect(page.locator('[data-testid="pii-batch-question"]'), 'question is gone after the re-render').toHaveCount(0);
  await expect(decisionRequests.filter((r) => r.pathname.endsWith('/dismiss'))).toHaveLength(0);
  await expect(askConfirm()).toHaveText('Confirm these 3');
  await expect(askDismiss()).toHaveCount(0);
  await expect.poll(() => activeInfo(), 'a row button keeps the row rule: the Confirm of the row now in its place').toMatchObject({ action: 'pii-confirm', rowId: 'q-2' });
  expect(await page.evaluate(() => window.__pwned1236), 'no injected markup ran').toBeUndefined();
  // ---- The keyboard in the question when a read takes it away, and with it the
  // button that asked: a flag of the category `health` comes in, so the pressed
  // chip gets the keyboard, and nothing is sent.
  resetState({
    datasets: [{ id: 'ds-a', name: 'Alpha', source_id: 'src-a' }],
    sources: [{ id: 'src-a', name: 'Alpha Source', type: 'odata' }],
    fields: [{ id: 'fld-a1', name: 'alpha_email', dataset_id: 'ds-a' }, { id: 'fld-a2', name: 'alpha_phone', dataset_id: 'ds-a' }, { id: 'fld-new', name: 'health_note', dataset_id: 'ds-a' }],
    flags: [makeFlag('k-1', 'ds-a', 'fld-a1', 'contact', 'alpha token'), makeFlag('k-2', 'ds-a', 'fld-a2', 'financial', 'alpha token'), makeFlag('k-3', 'ds-a', 'fld-a1', 'contact', 'alpha token')],
  });
  await gotoAdminPii();
  await searchInput().click(); await page.keyboard.type('alpha');
  await askDismiss().click();
  await expect.poll(() => activeInfo(), 'the answer of the question has the keyboard').toMatchObject({ action: 'pii-batch-go', batchQuestion: true });
  flags.push(makeFlag('k-new', 'ds-a', 'fld-new', 'health', 'alpha token'));
  await page.evaluate(() => { Warehouse.loadPiiFlags(); });
  await expect(page.locator('[data-testid="pii-batch-question"]'), 'the read takes the question away').toHaveCount(0);
  await expect(askConfirm()).toHaveText('Confirm these 4');
  await expect(askDismiss()).toHaveCount(0);
  await expect.poll(() => activeInfo(), 'the pressed chip gets the keyboard when the button that asked is gone').toMatchObject({ testid: 'pii-filter-all' });
  expect(decisionRequests, 'nothing is sent').toHaveLength(0);
  // ---- Go is inert while a list reload is in flight.
  resetState(batchData());
  await gotoAdminPii();
  await searchInput().click(); await page.keyboard.type('alpha');
  await askDismiss().click();
  await expect(page.locator('[data-testid="pii-batch-question"]')).toBeVisible();
  setHeld('GET /api/pii-flags');
  await page.evaluate(() => { Warehouse.loadPiiFlags(); });
  await expect.poll(() => (heldRoutes['GET /api/pii-flags'] || []).length, 'reload is in flight').toBeGreaterThan(0);
  await page.locator('#pii-batch [data-action="pii-batch-go"]').click();
  await page.waitForTimeout(150);
  expect(decisionRequests.length, 'go sends nothing while a reload is in flight').toBe(0);
  await expect(page.locator('[data-testid="pii-batch-question"]'), 'question remains until the reload is drawn').toBeVisible();
  releaseHeld('GET /api/pii-flags');
  await expect(page.locator('[data-testid="pii-batch-question"]'), 'drawn reload takes the question away').toHaveCount(0);
  await expect.poll(() => activeInfo(), 'focus returns to the asking button').toMatchObject({ action: 'pii-ask-dismiss' });
  // ---- Layout helper: empty group, category and detail sets return null.
  resetState({
    datasets: [{ id: 'ds-a', name: 'Alpha', source_id: 'src-a' }],
    sources: [{ id: 'src-a', name: 'Alpha Source', type: 'odata' }],
    fields: [{ id: 'fld-a1', name: 'alpha_email', dataset_id: 'ds-a' }],
    flags: [],
  });
  await gotoAdminPii();
  await expect(section().locator('[data-testid="pii-empty"]')).toBeVisible();
  expect(await layoutSnapshot(), 'layout helper returns null with no groups, categories or details').toBeNull();
  const noDetailFlag = makeFlag('nd-1', 'ds-a', 'fld-a1', 'contact', 'ignored');
  noDetailFlag.detection_tier = '';
  noDetailFlag.rationale = '';
  resetState({
    datasets: [{ id: 'ds-a', name: 'Alpha', source_id: 'src-a' }],
    sources: [{ id: 'src-a', name: 'Alpha Source', type: 'odata' }],
    fields: [{ id: 'fld-a1', name: 'alpha_email', dataset_id: 'ds-a' }],
    flags: [noDetailFlag],
  });
  await gotoAdminPii();
  await expect(row('nd-1')).toBeVisible();
  await expect(row('nd-1').locator('[data-testid="pii-detail"]')).toHaveCount(0);
  expect(await layoutSnapshot(), 'layout helper returns null with no details').toBeNull();

  // ---- Mobile: unbroken long field and reason tokens break, not overflow.
  await page.setViewportSize({ width: 390, height: 900 });
  resetState({
    datasets: [{ id: 'ds-a', name: 'Alpha', source_id: 'src-a' }],
    sources: [{ id: 'src-a', name: 'Alpha Source', type: 'odata' }],
    fields: [{ id: 'fld-long', name: 'longfield'.repeat(15), dataset_id: 'ds-a' }],
    flags: [makeFlag('long-1', 'ds-a', 'fld-long', 'contact', 'longrationale'.repeat(12))],
  });
  await gotoAdminPii();
  await expect(row('long-1')).toBeVisible();
  const longMetrics = await page.evaluate(() => {
    const measure = (el) => {
      const r = el.getBoundingClientRect();
      return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, height: r.height, right: r.right };
    };
    const sectionRect = document.querySelector('section.wh-panel[data-panel="pii"]').getBoundingClientRect();
    return {
      field: measure(document.querySelector('[data-testid="pii-field"]')),
      detail: measure(document.querySelector('[data-testid="pii-detail"]')),
      sectionRight: sectionRect.right,
    };
  });
  expect(longMetrics.field.scrollWidth, 'long field token does not overflow').toBeLessThanOrEqual(longMetrics.field.clientWidth + 1);
  expect(longMetrics.field.height, 'long field token wraps onto several lines').toBeGreaterThan(24);
  expect(longMetrics.field.right, 'long field stays inside the section').toBeLessThanOrEqual(longMetrics.sectionRight + 1);
  expect(longMetrics.detail.scrollWidth, 'long reason token does not overflow').toBeLessThanOrEqual(longMetrics.detail.clientWidth + 1);
  expect(longMetrics.detail.height, 'long reason token wraps onto several lines').toBeGreaterThan(24);
  expect(longMetrics.detail.right, 'long reason stays inside the section').toBeLessThanOrEqual(longMetrics.sectionRight + 1);
  await page.setViewportSize({ width: 1440, height: 900 });

  // ---- loadDashboards: a rejected ApiClient read shows its error note.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations, 'dashboards sign-in reaches /api/auth/me').toContain('Bearer ' + ADMIN_JWT);
  await expect(page.locator('#auth-status')).toContainText('Signed in · admin');
  await expect(page.locator('#dashboards [data-testid="notice"]'), 'dashboards list renders first').toBeVisible();
  await page.evaluate(async () => {
    const orig = ApiClient.get;
    ApiClient.get = function (path) {
      if (path === '/dashboards') return Promise.reject(new Error('Dashboards read exploded.'));
      return orig.call(this, path);
    };
    try { await Warehouse.loadDashboards(); } finally { ApiClient.get = orig; }
  });
  await expect(page.locator('#dashboards [data-testid="dashboards-error"]')).toBeVisible();
  await expect(page.locator('#dashboards')).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#dashboards [data-testid="dashboards-error"]')).toContainText('Dashboards read exploded.');
  await page.evaluate(async () => {
    const orig = ApiClient.get;
    ApiClient.get = function (path) {
      if (path === '/dashboard-item-layouts') return Promise.reject(new Error('Layouts exploded.'));
      return orig.call(this, path);
    };
    try { await Warehouse.loadDashboards(); } finally { ApiClient.get = orig; }
  });
  await expect(page.locator('#dashboards [data-testid="dashboards-error"]')).toHaveCount(0);
  await expect(page.locator('#dashboards [data-testid="notice"]')).toBeVisible();
  // ---- A source's name is text, never markup.
  resetState({
    datasets: [{ id: 'ds-x', name: 'Xray', source_id: 'src-x' }],
    sources: [{ id: 'src-x', name: 'Shop <img src=x onerror=window.__pwnedSource1236=1>', type: 'odata' }],
    fields: [{ id: 'fld-x', name: 'x_email', dataset_id: 'ds-x' }],
    flags: [makeFlag('x-1', 'ds-x', 'fld-x', 'contact', 'x token')],
  });
  await gotoAdminPii();
  await expect(groupSource('ds-x')).toHaveText('Shop <img src=x onerror=window.__pwnedSource1236=1>');
  await expect(section().locator('img'), 'a source named with markup is text, not an element').toHaveCount(0);
  expect(await page.evaluate(() => window.__pwnedSource1236), 'no markup from a source name ran').toBeUndefined();
  expect(pageErrors, 'no page error was raised').toEqual([]);
});
