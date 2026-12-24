'use strict';

// Proof for issue #1295 — focus after a save or a delete in the
// retention policies table (app/js/retention.js).  Every /api/*
// request is answered by the test, which keeps ten policies of the
// class `runs`, the first five enabled and the next five disabled,
// answers each preview at once, and can hold back a save (PUT), a
// delete and the table's re-read (GET /api/retention-policies).

const { test, expect } = require('@playwright/test');

const BOOT_STATE = 'ca-boot';
const ADMIN_JWT = 'ca1295-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1295-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 9, username: 'user', roles: ['user'] } };

const DATASETS = [
  { id: 'ds-drift', name: 'Drift', object_type: 'table' },
  { id: 'ds-changes', name: 'Changes', object_type: 'table' },
];

const INITIAL_POLICIES = [
  { id: 'pol-1', name: 'Policy one', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: true },
  { id: 'pol-2', name: 'Policy two', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: true },
  { id: 'pol-3', name: 'Policy three', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: true },
  { id: 'pol-4', name: 'Policy four', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: true },
  { id: 'pol-5', name: 'Policy five', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: true },
  { id: 'pol-6', name: 'Policy six', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: false },
  { id: 'pol-7', name: 'Policy seven', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: false },
  { id: 'pol-8', name: 'Policy eight', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: false },
  { id: 'pol-9', name: 'Policy nine', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: false },
  { id: 'pol-10', name: 'Policy ten', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: false },
];

const PREVIEW = { cutoff: '2026-11-19T10:20:00Z', records_total: 50, records_to_purge: 3, records_kept: 0, kept_datasets: [], error_detail: null };

test('issue1295 freeform', async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err && err.message ? err.message : String(err)));
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  const clone = (v) => JSON.parse(JSON.stringify(v));
  let meBody = ADMIN_ME;
  let policies = clone(INITIAL_POLICIES);
  let holdNextPut = false;
  let holdNextDelete = false;
  let holdNextGet = false;
  const heldPuts = [];
  const heldDeletes = [];
  const heldGets = [];
  const putRequests = [];
  const deleteRequests = [];
  const meAuthorizations = [];

  const fulfill = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const applyPut = (route, request) => {
    const url = request.url();
    const id = decodeURIComponent(url.split('/api/retention-policies/')[1].split(/[?#]/)[0]);
    const index = policies.findIndex((p) => String(p.id) === id);
    if (index === -1) return fulfill(route, 404, { detail: 'not found' });
    policies[index] = { ...policies[index], ...JSON.parse(request.postData()) };
    return fulfill(route, 200, policies[index]);
  };
  const releasePut = () => {
    const held = heldPuts.shift();
    expect(held, 'a PUT is held').toBeTruthy();
    return applyPut(held.route, held.request);
  };
  const releaseDelete = () => {
    const held = heldDeletes.shift();
    expect(held, 'a DELETE is held').toBeTruthy();
    const index = policies.findIndex((p) => String(p.id) === held.id);
    const removed = index === -1 ? null : policies.splice(index, 1)[0];
    return fulfill(held.route, 200, removed || {});
  };
  const releaseGet = () => {
    const held = heldGets.shift();
    expect(held, 'a GET of the policies is held').toBeTruthy();
    return fulfill(held.route, 200, policies);
  };

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = request.url();
    const method = request.method();
    if (url.includes('/api/auth/config')) return fulfill(route, 200, AUTH_CONFIG);
    if (url.includes('/api/auth/me')) {
      meAuthorizations.push(request.headers()['authorization'] || null);
      return fulfill(route, 200, meBody);
    }
    if (url.includes('/api/datasets')) return fulfill(route, 200, DATASETS);
    const previewMatch = url.match(/\/api\/retention-policies\/([^/]+)\/preview/);
    if (method === 'GET' && previewMatch) return fulfill(route, 200, PREVIEW);
    if (url.endsWith('/api/retention-policies') && method === 'GET') {
      if (holdNextGet) { holdNextGet = false; heldGets.push({ route }); return; }
      return fulfill(route, 200, policies);
    }
    if (url.includes('/api/retention-policies') && method === 'PUT') {
      const id = decodeURIComponent(url.split('/api/retention-policies/')[1].split(/[?#]/)[0]);
      putRequests.push({ url, id, body: request.postData() ? JSON.parse(request.postData()) : null });
      if (holdNextPut) { holdNextPut = false; heldPuts.push({ route, request }); return; }
      return applyPut(route, request);
    }
    if (url.includes('/api/retention-policies') && method === 'DELETE') {
      const id = decodeURIComponent(url.split('/api/retention-policies/')[1].split(/[?#]/)[0]);
      deleteRequests.push({ url, id });
      if (holdNextDelete) { holdNextDelete = false; heldDeletes.push({ route, id }); return; }
      const index = policies.findIndex((p) => String(p.id) === id);
      if (index === -1) return fulfill(route, 404, { detail: 'not found' });
      const removed = policies.splice(index, 1)[0];
      return fulfill(route, 200, removed);
    }
    if (url.includes('/api/retention-runs')) return fulfill(route, 200, []);
    return fulfill(route, 200, []);
  });

  const row = (id) => page.locator('[data-testid="retention-policy-row"][data-id="' + id + '"]');
  const rows = () => page.locator('[data-testid="retention-policy-row"]');
  const toggle = (id) => row(id).locator('[data-testid="retention-policy-toggle"]');
  const enabledLabel = (id) => row(id).locator('[data-testid="retention-policy-enabled-label"]');
  const editButton = (id) => row(id).locator('[data-testid="retention-policy-edit"]');
  const navSources = () => page.locator('.aidw-nav-item[data-nav-panel="sources"]');
  const putsFor = (id) => putRequests.filter((r) => r.id === id).length;
  let navCounter = 0;
  async function gotoAdmin() {
    navCounter += 1;
    await page.goto('/studio.html?panel=retention&nav=' + navCounter + '#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
    await expect.poll(() => meAuthorizations, 'admin sign-in reaches /api/auth/me').toContain('Bearer ' + ADMIN_JWT);
    await expect(page.locator('[data-testid="retention-policy-table"]')).toBeVisible();
  }
  async function focusNavSources() {
    await page.evaluate(() => document.querySelector('.aidw-nav-item[data-nav-panel="sources"]').focus());
  }
  async function focusBody() {
    await page.evaluate(() => {
      if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur();
      document.body.focus();
    });
    await expect.poll(() => page.evaluate(() => document.activeElement === document.body)).toBe(true);
  }
  async function enablePolicy(id) {
    await toggle(id).focus();
    await page.keyboard.press('Enter');
    await expect(row(id).locator('[data-testid="retention-enable-confirm"]')).toBeVisible();
    await expect(row(id).locator('[data-testid="retention-enable-yes"]')).not.toHaveAttribute('aria-disabled', 'true');
  }

  await gotoAdmin();
  await expect(rows()).toHaveCount(10);
  await expect(enabledLabel('pol-1')).toHaveText('Enabled');
  await expect(enabledLabel('pol-6')).toHaveText('Disabled');

  // Disable, then another row.
  {
    const before = putsFor('pol-1');
    holdNextPut = true;
    await toggle('pol-1').focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => putsFor('pol-1')).toBe(before + 1);
    await editButton('pol-2').focus();
    holdNextGet = true;
    releasePut();
    await expect.poll(() => heldGets.length).toBe(1);
    await toggle('pol-3').focus();
    releaseGet();
    await expect(enabledLabel('pol-1')).toHaveText('Disabled');
    await expect(toggle('pol-3')).toBeFocused();
    const beforeThird = putsFor('pol-3');
    await page.keyboard.press('Enter');
    await expect.poll(() => putsFor('pol-3')).toBe(beforeThird + 1);
    await expect(enabledLabel('pol-3')).toHaveText('Disabled');
    await expect(toggle('pol-3')).toBeFocused();
  }

  // Disable, then out of the table.
  {
    const before = putsFor('pol-4');
    holdNextPut = true;
    await toggle('pol-4').focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => putsFor('pol-4')).toBe(before + 1);
    await focusNavSources();
    releasePut();
    await expect(enabledLabel('pol-4')).toHaveText('Disabled');
    await expect(navSources()).toBeFocused();
  }

  // Disable, staying.
  {
    const before = putsFor('pol-5');
    holdNextPut = true;
    await toggle('pol-5').focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => putsFor('pol-5')).toBe(before + 1);
    releasePut();
    await expect(enabledLabel('pol-5')).toHaveText('Disabled');
    await expect(toggle('pol-5')).toBeFocused();
    await expect(toggle('pol-5')).toHaveText('Enable');
  }

  // Enable, staying.
  {
    await enablePolicy('pol-6');
    const before = putsFor('pol-6');
    holdNextPut = true;
    await row('pol-6').locator('[data-testid="retention-enable-yes"]').focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => putsFor('pol-6')).toBe(before + 1);
    releasePut();
    await expect(enabledLabel('pol-6')).toHaveText('Enabled');
    await expect(toggle('pol-6')).toBeFocused();
  }

  // Enable, then another row.
  {
    await enablePolicy('pol-7');
    const before = putsFor('pol-7');
    holdNextPut = true;
    await row('pol-7').locator('[data-testid="retention-enable-yes"]').focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => putsFor('pol-7')).toBe(before + 1);
    await editButton('pol-2').focus();
    releasePut();
    await expect(enabledLabel('pol-7')).toHaveText('Enabled');
    await expect(editButton('pol-2')).toBeFocused();
  }

  // Delete, staying.
  {
    await row('pol-8').locator('[data-testid="retention-policy-delete"]').click();
    await expect(row('pol-8').locator('[data-testid="retention-policy-delete-confirm"]')).toBeVisible();
    holdNextDelete = true;
    await row('pol-8').locator('[data-testid="retention-policy-delete-confirm"]').focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => heldDeletes.length).toBe(1);
    releaseDelete();
    await expect(row('pol-8')).toHaveCount(0);
    await expect(row('pol-9').locator('[data-testid="retention-policy-delete"]')).toBeFocused();
  }

  // Delete, then out of the table.
  {
    await row('pol-9').locator('[data-testid="retention-policy-delete"]').click();
    await expect(row('pol-9').locator('[data-testid="retention-policy-delete-confirm"]')).toBeVisible();
    holdNextDelete = true;
    await row('pol-9').locator('[data-testid="retention-policy-delete-confirm"]').focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => heldDeletes.length).toBe(1);
    await focusNavSources();
    releaseDelete();
    await expect(row('pol-9')).toHaveCount(0);
    await expect(navSources()).toBeFocused();
  }

  // Own-row other control: the tenth policy's Edit while the save is held.
  // Edit is a persistent control of the row, so unlike the enable
  // confirmation's Cancel it is still in the row while a Disable save
  // is held; the redraw after that save must move the keyboard from
  // Edit to the row's toggle, not leave it on Edit.
  {
    await enablePolicy('pol-10');
    await row('pol-10').locator('[data-testid="retention-enable-yes"]').focus();
    await page.keyboard.press('Enter');
    await expect(enabledLabel('pol-10')).toHaveText('Enabled');
    await expect(toggle('pol-10')).toBeFocused();

    const before = putsFor('pol-10');
    holdNextPut = true;
    await toggle('pol-10').focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => putsFor('pol-10')).toBe(before + 1);
    await editButton('pol-10').focus();
    await expect(editButton('pol-10')).toBeFocused();
    releasePut();
    await expect(enabledLabel('pol-10')).toHaveText('Disabled');
    await expect(toggle('pol-10')).toBeFocused();
    await expect(toggle('pol-10')).toHaveText('Enable');
  }

  // Toolbar: "Add policy" while the save is held.
  {
    await enablePolicy('pol-5');
    const before = putsFor('pol-5');
    holdNextPut = true;
    await row('pol-5').locator('[data-testid="retention-enable-yes"]').focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => putsFor('pol-5')).toBe(before + 1);
    await page.locator('[data-testid="retention-add-policy"]').focus();
    releasePut();
    await expect(enabledLabel('pol-5')).toHaveText('Enabled');
    await expect(page.locator('[data-testid="retention-add-policy"]')).toBeFocused();
  }

  // Nothing at all: document.body while the save is held.
  {
    const before = putsFor('pol-2');
    holdNextPut = true;
    await toggle('pol-2').focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => putsFor('pol-2')).toBe(before + 1);
    await focusBody();
    releasePut();
    await expect(enabledLabel('pol-2')).toHaveText('Disabled');
    await expect(toggle('pol-2')).toBeFocused();
  }

  // Non-admin pass: the page renders, with no admin-only control.
  meBody = USER_ME;
  policies = clone(INITIAL_POLICIES);
  await page.goto('/studio.html?panel=retention#access_token=' + encodeURIComponent(USER_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations, 'user sign-in reaches /api/auth/me').toContain('Bearer ' + USER_JWT);
  await expect(page.locator('[data-testid="retention-policy-table"]')).toBeVisible();
  await expect(rows()).toHaveCount(10);
  await expect(page.locator('[data-panel="retention"] [data-requires-role="admin"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="retention-policy-toggle"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="retention-policy-edit"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="retention-add-policy"]')).toHaveCount(0);
  await expect(enabledLabel('pol-1')).toHaveText('Enabled');
  expect(pageErrors).toEqual([]);
});
