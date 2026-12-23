'use strict';

// Proof for issue #1240 — preview figures and confirmation questions
// for retention policies (app/js/retention.js, app/css/retention.css).
// Every /api/* request is answered by the test, which keeps fourteen
// policies of several classes and their runs, can hold an answer back
// and can refuse a request.

const { test, expect } = require('@playwright/test');

const BOOT_STATE = 'ca-boot';
const ADMIN_JWT = 'ca1240-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1240-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 9, username: 'user', roles: ['user'] } };

const DATASETS = [
  { id: 'ds-drift', name: 'Drift', object_type: 'table' },
  { id: 'ds-changes', name: 'Changes', object_type: 'table' },
  { id: 'ds-items', name: 'Items', object_type: 'table' },
];

const INITIAL_POLICIES = [
  { id: 'pol-1', name: 'Purge stale audit rows for the long named policy that keeps going and going', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: false },
  { id: 'pol-2', name: 'Purge <b>Bold</b> & Bracketed rows with a long tail that wraps around', dataset_id: 'ds-drift', table_class: 'ingested_records', action: 'purge', retention_period_days: 30, scope: 'dataset', is_enabled: false },
  { id: 'pol-3', name: 'Load log entries for Drift with kept rows that stay', dataset_id: 'ds-drift', table_class: 'ingested_payloads', action: 'purge', retention_period_days: 30, scope: 'dataset', is_enabled: false },
  { id: 'pol-4', name: 'Renew field profiles for the long lived profile set', dataset_id: null, table_class: 'field_profiles', action: 'anonymize', retention_period_days: 45, scope: 'class', is_enabled: false },
  { id: 'pol-5', name: 'Empty connection tests policy', dataset_id: null, table_class: 'connection_tests', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: false },
  { id: 'pol-6', name: 'Broken policy that no sweep can carry out', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: false },
  { id: 'pol-7', name: 'Discovery runs policy whose preview fails', dataset_id: null, table_class: 'discovery_runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: false },
  { id: 'pol-8', name: 'Sweep me now', dataset_id: null, table_class: 'ingested_records', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: true },
  { id: 'pol-9', name: 'Pipeline runs for the middle of the table', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: true },
  { id: 'pol-10', name: 'Loaded rows for the lower part of the table', dataset_id: null, table_class: 'ingested_payloads', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: true },
  { id: 'pol-11', name: 'Field profiles that are enabled and ready', dataset_id: null, table_class: 'field_profiles', action: 'purge', retention_period_days: 60, scope: 'class', is_enabled: true },
  { id: 'pol-12', name: 'Connection tests that are enabled', dataset_id: null, table_class: 'connection_tests', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: true },
  { id: 'pol-13', name: 'Discovery runs near the end of the list', dataset_id: null, table_class: 'discovery_runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: false },
  { id: 'pol-14', name: 'The last policy in the list', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: true },
];

const INITIAL_RUNS = [
  { id: 'run-1', policy_id: 'pol-9', name: 'Scheduled sweep', trigger: 'schedule', status: 'completed', records_purged: 4, records_anonymized: 0, created_at: '2026-12-10T03:00:00', error_detail: null },
  { id: 'run-2', policy_id: 'pol-8', name: 'Manual sweep', trigger: 'manual', status: 'completed', records_purged: 2, records_anonymized: 0, created_at: '2026-12-09T03:00:00', error_detail: null },
];

const DEFAULT_PREVIEW = { cutoff: '2026-11-19T10:20:00Z', records_total: 50, records_to_purge: 3, records_kept: 0, kept_datasets: [], error_detail: null };
const PREVIEW_BY_ID = {
  'pol-1': { status: 200, body: { cutoff: '2026-11-19T10:20:00Z', records_total: 87644, records_to_purge: 26, records_kept: 60166, kept_datasets: ['Changes', 'Drift', 'Items', 'Alpha', 'Beta', 'Gamma'], error_detail: null } },
  'pol-2': { status: 200, body: { cutoff: '2026-11-19T10:20:00Z', records_total: 58, records_to_purge: 0, records_kept: 0, kept_datasets: [], error_detail: null } },
  'pol-3': { status: 200, body: { cutoff: '2026-11-19T10:20:00Z', records_total: 100, records_to_purge: 5, records_kept: 95, kept_datasets: ['Drift', 'Changes'], error_detail: null } },
  'pol-4': { status: 200, body: { cutoff: '2026-11-01T08:05:00Z', records_total: 340, records_to_purge: 12, records_kept: 0, kept_datasets: [], error_detail: null } },
  'pol-5': { status: 200, body: { cutoff: '2026-11-19T10:20:00Z', records_total: 0, records_to_purge: 0, records_kept: 0, kept_datasets: [], error_detail: null } },
  'pol-6': { status: 200, body: { cutoff: null, records_total: null, records_to_purge: null, records_kept: null, kept_datasets: [], error_detail: 'Unsupported table class: mystery' } },
  'pol-7': { status: 500, body: { detail: 'preview down' } },
  'pol-8': { status: 200, body: { cutoff: '2026-11-19T10:20:00Z', records_total: 200, records_to_purge: 7, records_kept: 10, kept_datasets: ['Changes'], error_detail: null } },
  'pol-9': { status: 200, body: { cutoff: '2026-11-19T10:20:00Z', records_total: 50, records_to_purge: 3, records_kept: 0, kept_datasets: [], error_detail: null } },
  'pol-10': { status: 200, body: { cutoff: '2026-11-19T10:20:00Z', records_total: 60, records_to_purge: 4, records_kept: 0, kept_datasets: [], error_detail: null } },
};

test('issue1240 freeform', async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err && err.message ? err.message : String(err)));
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  const clone = (v) => JSON.parse(JSON.stringify(v));
  let meBody = ADMIN_ME;
  let policies = clone(INITIAL_POLICIES);
  let runs = clone(INITIAL_RUNS);
  let putFail = false;
  let deleteFail = false;
  let sweepFailStatus = null;
  let holdNextPut = false;
  let holdNextSweep = false;
  let holdNextDelete = false;
  const holdPreviewIds = new Set();
  const heldPreviews = [];
  const heldPuts = [];
  const heldSweeps = [];
  const heldDeletes = [];
  const putRequests = [];
  const postRequests = [];
  const deleteRequests = [];
  const meAuthorizations = [];
  let sweepCounter = 0;

  const fulfill = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const applyPut = (route, request) => {
    const url = request.url();
    const id = decodeURIComponent(url.split('/api/retention-policies/')[1].split(/[?#]/)[0]);
    if (putFail) return fulfill(route, 500, { detail: 'update blew up' });
    const index = policies.findIndex((p) => String(p.id) === id);
    if (index === -1) return fulfill(route, 404, { detail: 'not found' });
    policies[index] = { ...policies[index], ...JSON.parse(request.postData()) };
    return fulfill(route, 200, policies[index]);
  };
  const makeSweepRun = (route, request) => {
    const url = request.url();
    const id = decodeURIComponent(url.split('/api/retention-policies/')[1].split('/')[0]);
    sweepCounter += 1;
    const run = { id: 'run-new-' + sweepCounter, policy_id: id, name: 'Manual sweep', trigger: 'manual', status: 'succeeded', records_purged: 42, records_anonymized: 3, created_at: '2026-12-15T00:00:00', error_detail: null };
    runs.unshift(run);
    return fulfill(route, 200, run);
  };
  const releasePreview = (id) => {
    holdPreviewIds.delete(id);
    const idx = heldPreviews.findIndex((h) => h.id === id);
    expect(idx, 'a preview is held for ' + id).toBeGreaterThanOrEqual(0);
    const held = heldPreviews.splice(idx, 1)[0];
    const plan = PREVIEW_BY_ID[id] || { status: 200, body: DEFAULT_PREVIEW };
    return fulfill(held.route, plan.status, plan.body);
  };
  const releasePut = () => {
    const held = heldPuts.shift();
    expect(held, 'a PUT is held').toBeTruthy();
    return applyPut(held.route, held.request);
  };
  const releaseSweep = () => {
    const held = heldSweeps.shift();
    expect(held, 'a sweep POST is held').toBeTruthy();
    return makeSweepRun(held.route, held.request);
  };
  const releaseDelete = () => {
    const held = heldDeletes.shift();
    expect(held, 'a DELETE is held').toBeTruthy();
    const index = policies.findIndex((p) => String(p.id) === held.id);
    const removed = policies.splice(index, 1)[0];
    return fulfill(held.route, 200, removed);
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
    if (method === 'GET' && previewMatch) {
      const id = decodeURIComponent(previewMatch[1]);
      if (holdPreviewIds.has(id)) { heldPreviews.push({ id, route }); return; }
      const plan = PREVIEW_BY_ID[id] || { status: 200, body: DEFAULT_PREVIEW };
      return fulfill(route, plan.status, plan.body);
    }
    if (method === 'POST' && url.includes('/sweep')) {
      postRequests.push({ url, body: request.postData() || null });
      if (holdNextSweep) { holdNextSweep = false; heldSweeps.push({ route, request }); return; }
      if (sweepFailStatus) return fulfill(route, sweepFailStatus, { detail: 'sweep refused' });
      return makeSweepRun(route, request);
    }
    if (url.endsWith('/api/retention-policies') && method === 'GET') return fulfill(route, 200, policies);
    if (url.includes('/api/retention-policies') && method === 'PUT') {
      putRequests.push({ url, body: request.postData() ? JSON.parse(request.postData()) : null });
      if (holdNextPut) { holdNextPut = false; heldPuts.push({ route, request }); return; }
      return applyPut(route, request);
    }
    if (url.includes('/api/retention-policies') && method === 'DELETE') {
      const id = decodeURIComponent(url.split('/api/retention-policies/')[1].split(/[?#]/)[0]);
      deleteRequests.push({ url, id });
      if (holdNextDelete) { holdNextDelete = false; heldDeletes.push({ route, id }); return; }
      if (deleteFail) return fulfill(route, 500, { detail: 'delete blew up' });
      const index = policies.findIndex((p) => String(p.id) === id);
      if (index === -1) return fulfill(route, 404, { detail: 'not found' });
      const removed = policies.splice(index, 1)[0];
      return fulfill(route, 200, removed);
    }
    if (url.includes('/api/retention-runs')) return fulfill(route, 200, runs);
    return fulfill(route, 200, []);
  });

  const row = (id) => page.locator('[data-testid="retention-policy-row"][data-id="' + id + '"]');
  const rows = () => page.locator('[data-testid="retention-policy-row"]');
  const figures = (id) => row(id).locator('[data-testid="retention-figures"]');
  let navCounter = 0;
  async function gotoAdmin() {
    navCounter += 1;
    await page.goto('/studio.html?panel=retention&nav=' + navCounter + '#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
    await expect.poll(() => meAuthorizations, 'admin sign-in reaches /api/auth/me').toContain('Bearer ' + ADMIN_JWT);
    await expect(page.locator('[data-testid="retention-policy-table"]')).toBeVisible();
  }
  async function confirmVisibility(id, confirmTestid, textTestid) {
    return page.evaluate(({ id, confirmTestid, textTestid }) => {
      const r = document.querySelector('[data-testid="retention-policy-row"][data-id="' + id + '"]');
      const confirm = r && r.querySelector('[data-testid="' + confirmTestid + '"]');
      const text = r && r.querySelector('[data-testid="' + textTestid + '"]');
      const wrap = document.querySelector('[data-testid="retention-policy-table-wrap"]');
      if (!confirm || !text || !wrap) return null;
      const cr = confirm.getBoundingClientRect();
      const tr = text.getBoundingClientRect();
      const wr = wrap.getBoundingClientRect();
      const visLeft = Math.max(wr.left, 0);
      const visRight = Math.min(wr.right, window.innerWidth);
      // The pinned toolbar and header row occupy the top of the
      // scroll region, so a question is only fully visible below
      // both of them, not merely inside the region's rectangle.
      const toolbar = wrap.querySelector('.wh-retention-toolbar');
      const header = wrap.querySelector('.wh-retention-table thead')
        || wrap.querySelector('.wh-retention-table thead th');
      let stickyHeight = 0;
      if (toolbar) stickyHeight += toolbar.getBoundingClientRect().height;
      if (header) stickyHeight += header.getBoundingClientRect().height;
      const visTop = Math.max(wr.top, 0, wr.top + stickyHeight);
      const visBottom = Math.min(wr.bottom, window.innerHeight);
      return {
        ok: cr.top >= visTop - 2 && cr.bottom <= visBottom + 2 && cr.left >= visLeft - 2 && cr.right <= visRight + 2
          && tr.top >= visTop - 2 && tr.bottom <= visBottom + 2 && tr.left >= visLeft - 2 && tr.right <= visRight + 2
          && tr.width >= 0.6 * (visRight - visLeft),
        confirm: { top: cr.top, bottom: cr.bottom, left: cr.left, right: cr.right },
        textWidth: tr.width, visibleWidth: visRight - visLeft, visTop, visBottom, visLeft, visRight, stickyHeight,
      };
    }, { id, confirmTestid, textTestid });
  }
  async function checkConfirmVisible(id, confirmTestid, textTestid) {
    const first = await confirmVisibility(id, confirmTestid, textTestid);
    if (first) {
      // The pinned toolbar and header row are present in these
      // admin layout checks, so the visible top must sit below them.
      expect(first.stickyHeight, 'sticky toolbar/header offset measured').toBeGreaterThan(0);
    }
    await expect.poll(async () => {
      const result = await confirmVisibility(id, confirmTestid, textTestid);
      return result ? result.ok : null;
    }, { timeout: 5000, intervals: [50] }).toBe(true);
  }
  const headerLefts = async () => page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="retention-policy-table"] thead th')).map((th) => Math.round(th.getBoundingClientRect().left)));

  await gotoAdmin();
  await expect(rows()).toHaveCount(14);
  expect(await row('pol-2').locator('b').count()).toBe(0);
  await expect(row('pol-2').locator('[data-testid="retention-policy-name"]')).toContainText('<b>Bold</b> & Bracketed');

  // Enable: preview held, question text, counting, focus on Cancel,
  // Enter on the locked Confirm enable sends nothing; Cancel returns focus.
  holdPreviewIds.add('pol-1');
  await row('pol-1').locator('[data-testid="retention-policy-toggle"]').click();
  await expect(row('pol-1').locator('[data-testid="retention-enable-confirm"]')).toBeVisible();
  await expect(row('pol-1').locator('[data-testid="retention-enable-text"]')).toHaveText(
    'Enable Purge stale audit rows for the long named policy that keeps going and going? The worker then sweeps it on its next pass, and again on schedule. This permanently deletes pipeline runs older than 30 days.'
  );
  await expect(figures('pol-1')).toHaveText('Counting the rows that a sweep would delete\u2026');
  await expect(row('pol-1').locator('[data-testid="retention-enable-yes"]')).toHaveAttribute('aria-disabled', 'true');
  await expect(row('pol-1').locator('[data-testid="retention-enable-cancel"]')).toBeFocused();
  const describedBy = await row('pol-1').locator('[data-testid="retention-enable-cancel"]').getAttribute('aria-describedby');
  expect(describedBy).toBeTruthy();
  await row('pol-1').locator('[data-testid="retention-enable-yes"]').focus();
  await page.keyboard.press('Enter');
  await new Promise((r) => setTimeout(r, 200));
  expect(putRequests).toHaveLength(0);
  await row('pol-1').locator('[data-testid="retention-enable-cancel"]').click();
  await expect(row('pol-1').locator('[data-testid="retention-enable-confirm"]')).toHaveCount(0);
  await expect(row('pol-1').locator('[data-testid="retention-policy-toggle"]')).toBeFocused();
  releasePreview('pol-1');

  // Asked again with the figures: one PUT although Enter is pressed
  // twice while its answer is held.
  holdPreviewIds.add('pol-1');
  await row('pol-1').locator('[data-testid="retention-policy-toggle"]').click();
  releasePreview('pol-1');
  await expect(figures('pol-1')).toHaveText('Rows that a sweep would delete now: 26 of 87,644, those from before 2026-11-19 10:20 UTC. Old rows that would stay: 60,166 (Changes, Drift, Items and 3 more). A load asks for changed rows only, so an old row may still be current.');
  await expect(figures('pol-1')).toHaveAttribute('role', 'status');
  await expect(row('pol-1').locator('[data-testid="retention-enable-yes"]')).not.toHaveAttribute('aria-disabled', 'true');
  holdNextPut = true;
  await row('pol-1').locator('[data-testid="retention-enable-yes"]').focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect.poll(() => putRequests.length).toBe(1);
  expect(putRequests[0].body).toEqual({ is_enabled: true });
  // "Cancel" takes no press while the request is open: by key or by click,
  // the question stays and "Cancel" keeps the keyboard.
  {
    const cancel = row('pol-1').locator('[data-testid="retention-enable-cancel"]');
    const question = row('pol-1').locator('[data-testid="retention-enable-confirm"]');
    await expect(cancel).toHaveAttribute('aria-disabled', 'true');
    await cancel.focus();
    await page.keyboard.press('Enter');
    await expect(question, 'Enter on Cancel while the request is open').toBeVisible();
    await cancel.click({ force: true });
    await expect(question, 'a click on Cancel while the request is open').toBeVisible();
    await expect(cancel).toBeFocused();
    expect(putRequests).toHaveLength(1);
  }
  releasePut();
  await expect(row('pol-1').locator('[data-testid="retention-policy-enabled-label"]')).toHaveText('Enabled');
  await expect(row('pol-1').locator('[data-testid="retention-policy-toggle"]')).toBeFocused();

  // Enter held down on Disable sends one PUT and opens no question.
  holdNextPut = true;
  await row('pol-1').locator('[data-testid="retention-policy-toggle"]').focus();
  await page.keyboard.down('Enter');
  await new Promise((r) => setTimeout(r, 100));
  await page.keyboard.down('Enter');
  await new Promise((r) => setTimeout(r, 100));
  await page.keyboard.down('Enter');
  await new Promise((r) => setTimeout(r, 100));
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect.poll(() => putRequests.length).toBe(2);
  expect(putRequests[1].body).toEqual({ is_enabled: false });
  await expect(row('pol-1').locator('[data-testid="retention-enable-confirm"]')).toHaveCount(0);
  releasePut();
  await expect(row('pol-1').locator('[data-testid="retention-policy-enabled-label"]')).toHaveText('Disabled');
  await expect(row('pol-1').locator('[data-testid="retention-policy-toggle"]')).toBeFocused();

  // The texts: one dataset with kept rows, a renewed class, 0 of 0,
  // an error_detail (Confirm stays locked) and a preview that fails.
  await row('pol-2').locator('[data-testid="retention-policy-toggle"]').click();
  await expect(row('pol-2').locator('[data-testid="retention-enable-text"]')).toContainText('This permanently deletes load log entries older than 30 days.');
  await expect(figures('pol-2')).toHaveText('Rows of Drift that a sweep would delete now: 0 of 58.');
  await row('pol-2').locator('[data-testid="retention-enable-cancel"]').click();

  await row('pol-3').locator('[data-testid="retention-policy-toggle"]').click();
  await expect(figures('pol-3')).toHaveText('Rows of Drift that a sweep would delete now: 5 of 100, those not loaded again since 2026-11-19 10:20 UTC. Old rows that would stay: 95 (Drift, Changes). A load asks for changed rows only, so an old row may still be current.');
  await row('pol-3').locator('[data-testid="retention-enable-cancel"]').click();

  await row('pol-4').locator('[data-testid="retention-policy-toggle"]').click();
  await expect(row('pol-4').locator('[data-testid="retention-enable-text"]')).toContainText('This anonymizes field profiles older than 45 days.');
  await expect(figures('pol-4')).toHaveText('Rows that a sweep would delete now: 12 of 340, those not renewed since 2026-11-01 08:05 UTC.');
  await row('pol-4').locator('[data-testid="retention-enable-cancel"]').click();

  await row('pol-5').locator('[data-testid="retention-policy-toggle"]').click();
  await expect(figures('pol-5')).toHaveText('Rows that a sweep would delete now: 0 of 0.');
  await row('pol-5').locator('[data-testid="retention-enable-cancel"]').click();

  const putsBeforeErrorDetail = putRequests.length;
  await row('pol-6').locator('[data-testid="retention-policy-toggle"]').click();
  await expect(figures('pol-6')).toHaveText('No sweep can carry out this policy: Unsupported table class: mystery.');
  await expect(row('pol-6').locator('[data-testid="retention-enable-yes"]')).toHaveAttribute('aria-disabled', 'true');
  await row('pol-6').locator('[data-testid="retention-enable-yes"]').focus();
  await page.keyboard.press('Enter');
  await new Promise((r) => setTimeout(r, 200));
  expect(putRequests).toHaveLength(putsBeforeErrorDetail);
  await row('pol-6').locator('[data-testid="retention-enable-cancel"]').click();

  await row('pol-7').locator('[data-testid="retention-policy-toggle"]').click();
  await expect(figures('pol-7')).toHaveText('Could not count the rows that a sweep would delete.');
  await expect(row('pol-7').locator('[data-testid="retention-enable-yes"]')).not.toHaveAttribute('aria-disabled', 'true');
  await row('pol-7').locator('[data-testid="retention-enable-cancel"]').click();

  // A refused PUT twice: from the question and from Disable. The
  // note stands once and the toggle has the keyboard.
  putFail = true;
  await row('pol-1').locator('[data-testid="retention-policy-toggle"]').click();
  await expect(row('pol-1').locator('[data-testid="retention-enable-confirm"]')).toBeVisible();
  await expect(figures('pol-1')).toHaveText('Rows that a sweep would delete now: 26 of 87,644, those from before 2026-11-19 10:20 UTC. Old rows that would stay: 60,166 (Changes, Drift, Items and 3 more). A load asks for changed rows only, so an old row may still be current.');
  await row('pol-1').locator('[data-testid="retention-enable-yes"]').click();
  await expect(row('pol-1').locator('[data-testid="retention-policy-update-error"]')).toHaveText('Could not update the policy.');
  await expect(row('pol-1').locator('[data-testid="retention-enable-confirm"]')).toHaveCount(0);
  await expect(row('pol-1').locator('[data-testid="retention-policy-toggle"]')).toBeFocused();
  putFail = true;
  await row('pol-9').locator('[data-testid="retention-policy-toggle"]').click();
  await expect(row('pol-9').locator('[data-testid="retention-policy-update-error"]')).toHaveText('Could not update the policy.');
  await expect(row('pol-9').locator('[data-testid="retention-policy-toggle"]')).toBeFocused();
  putFail = true;
  await row('pol-9').locator('[data-testid="retention-policy-toggle"]').click();
  await expect(row('pol-9').locator('[data-testid="retention-policy-update-error"]')).toHaveCount(1);
  await expect(row('pol-9').locator('[data-testid="retention-policy-toggle"]')).toBeFocused();
  putFail = false;

  // The sweep, with another row chosen.
  await row('pol-9').click();
  await expect(row('pol-9')).toHaveAttribute('aria-selected', 'true');
  holdPreviewIds.add('pol-8');
  await row('pol-8').locator('[data-testid="retention-policy-sweep-now"]').click();
  await expect(row('pol-8').locator('[data-testid="retention-sweep-confirm"]')).toBeVisible();
  await expect(row('pol-8').locator('[data-testid="retention-sweep-name"]')).toBeFocused();
  const sweepDescribedBy = await row('pol-8').locator('[data-testid="retention-sweep-name"]').getAttribute('aria-describedby');
  expect(sweepDescribedBy).toBeTruthy();
  await expect(page.locator('#' + sweepDescribedBy)).toHaveAttribute('data-testid', 'retention-sweep-confirm-text');
  releasePreview('pol-8');
  await expect(figures('pol-8')).toHaveText('Rows that a sweep would delete now: 7 of 200, those not loaded again since 2026-11-19 10:20 UTC. Old rows that would stay: 10 (Changes). A load asks for changed rows only, so an old row may still be current.');
  await row('pol-8').locator('[data-testid="retention-sweep-confirm-text"]').click();
  await expect(row('pol-9')).toHaveAttribute('aria-selected', 'true');
  await expect(row('pol-8')).not.toHaveAttribute('aria-selected', 'true');
  await row('pol-8').locator('[data-testid="retention-sweep-name"]').fill('Wrong name');
  await page.keyboard.press('Enter');
  await new Promise((r) => setTimeout(r, 200));
  expect(postRequests).toHaveLength(0);
  await row('pol-8').locator('[data-testid="retention-sweep-name"]').fill('Sweep me now');
  sweepFailStatus = 409;
  await page.keyboard.press('Enter');
  await expect.poll(() => postRequests.length).toBe(1);
  await expect(row('pol-8').locator('[data-testid="retention-sweep-error"]')).toHaveText('A sweep for this policy is already running.');
  await expect(row('pol-8').locator('[data-testid="retention-sweep-confirm"]')).toBeVisible();
  sweepFailStatus = null;
  holdNextSweep = true;
  await page.keyboard.press('Enter');
  await expect.poll(() => postRequests.length).toBe(2);
  await expect(row('pol-8').locator('[data-testid="retention-sweep-run"]')).toHaveAttribute('aria-disabled', 'true');
  await expect(row('pol-8').locator('[data-testid="retention-sweep-cancel"]')).toHaveAttribute('aria-disabled', 'true');
  // "Cancel" takes no press while the sweep is open: by key or by click,
  // the question stays and "Cancel" keeps the keyboard.
  {
    const cancel = row('pol-8').locator('[data-testid="retention-sweep-cancel"]');
    const question = row('pol-8').locator('[data-testid="retention-sweep-confirm"]');
    await expect(cancel).toHaveAttribute('aria-disabled', 'true');
    await cancel.focus();
    await page.keyboard.press('Enter');
    await expect(question, 'Enter on Cancel while the sweep is open').toBeVisible();
    await cancel.click({ force: true });
    await expect(question, 'a click on Cancel while the sweep is open').toBeVisible();
    await expect(cancel).toBeFocused();
    expect(postRequests).toHaveLength(2);
  }
  releaseSweep();
  await expect(row('pol-8').locator('[data-testid="retention-sweep-result"]')).toHaveText('Sweep succeeded: 42 purged, 3 anonymized');
  await expect(row('pol-8').locator('[data-testid="retention-policy-edit"]')).toBeVisible();
  await expect(row('pol-8').locator('[data-testid="retention-policy-sweep-now"]')).toBeFocused();
  const resultAbove = await page.evaluate(() => {
    const r = document.querySelector('[data-testid="retention-policy-row"][data-id="pol-8"]');
    const result = r.querySelector('[data-testid="retention-sweep-result"]');
    const buttons = r.querySelector('[data-testid="retention-policy-edit"]');
    return result.getBoundingClientRect().bottom <= buttons.getBoundingClientRect().top + 1;
  });
  expect(resultAbove).toBe(true);
  await expect(row('pol-8')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-testid="retention-runs"] [data-testid="retention-run-name"]').first()).toHaveText('Manual sweep');
  await expect(page.locator('[data-testid="retention-runs"] [data-testid="retention-run-purged"]').first()).toHaveText('42');

  // The table drawn again: the chosen row, a row that had the
  // keyboard, and a link of the menu that had it.
  await row('pol-10').click();
  await expect(row('pol-10')).toHaveAttribute('aria-selected', 'true');
  const putsBeforeRedraw = putRequests.length;
  holdNextPut = true;
  await row('pol-9').locator('[data-testid="retention-policy-toggle"]').focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => putRequests.length).toBe(putsBeforeRedraw + 1);
  await page.evaluate(() => document.querySelector('[data-testid="retention-policy-row"][data-id="pol-10"] [data-testid="retention-policy-edit"]').focus());
  releasePut();
  await expect(row('pol-10').locator('[data-testid="retention-policy-edit"]')).toBeFocused();
  await expect(row('pol-10')).toHaveAttribute('aria-selected', 'true');
  const putsBeforeMenu = putRequests.length;
  holdNextPut = true;
  await row('pol-11').locator('[data-testid="retention-policy-toggle"]').focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => putRequests.length).toBe(putsBeforeMenu + 1);
  await page.evaluate(() => document.querySelector('.aidw-nav-item[data-nav-panel="sources"]').focus());
  releasePut();
  await expect(page.locator('.aidw-nav-item[data-nav-panel="sources"]')).toBeFocused();

  // Layout at each viewport.
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1366, height: 650 },
    { width: 1280, height: 720 },
    { width: 1024, height: 768 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await gotoAdmin();
    await expect(rows()).toHaveCount(14);
    if (viewport.width >= 1280) {
      const lines = await page.evaluate(() => {
        const enabled = document.querySelector('[data-testid="retention-policy-row"][data-id="pol-9"] .wh-retention-enabled-group');
        const actions = document.querySelector('[data-testid="retention-policy-row"][data-id="pol-9"] .wh-retention-actions-group');
        const tops = (el) => Array.from(el.children).map((c) => Math.round(c.getBoundingClientRect().top));
        const gaps = (el) => Array.from(el.children).slice(1).map((c, i) => Math.round(c.getBoundingClientRect().left - el.children[i].getBoundingClientRect().right));
        return { enabledTops: tops(enabled), actionTops: tops(actions), enabledGaps: gaps(enabled), actionGaps: gaps(actions) };
      });
      expect(new Set(lines.enabledTops).size, 'status word and button on one line').toBe(1);
      expect(new Set(lines.actionTops).size, 'row buttons on one line').toBe(1);
      expect(lines.enabledGaps[0]).toBe(8);
      expect(lines.actionGaps[0]).toBe(8);
    }
    const before = viewport.width >= 1000 ? await headerLefts() : null;
    holdPreviewIds.add('pol-1');
    await page.evaluate(() => { document.querySelector('[data-testid="retention-policy-table-wrap"]').scrollTop = 0; });
    await row('pol-1').locator('[data-testid="retention-policy-toggle"]').click();
    await checkConfirmVisible('pol-1', 'retention-enable-confirm', 'retention-enable-text');
    releasePreview('pol-1');
    await expect(figures('pol-1')).not.toHaveText('Counting the rows that a sweep would delete\u2026');
    await checkConfirmVisible('pol-1', 'retention-enable-confirm', 'retention-enable-text');
    if (viewport.width >= 1000) {
      const during = await headerLefts();
      expect(during.every((x, i) => Math.abs(x - before[i]) < 20), 'columns stay put').toBe(true);
    }
    if (viewport.height <= 800 && viewport.width > 900) {
      await expect(page.locator('[data-testid="retention-runs-head"]')).toBeHidden();
      await expect(page.locator('[data-testid="retention-runs"]')).toBeHidden();
    } else {
      await expect(page.locator('[data-testid="retention-runs-head"]')).toBeVisible();
    }
    await row('pol-1').locator('[data-testid="retention-enable-cancel"]').click();
    holdPreviewIds.add('pol-12');
    await page.evaluate(() => {
      const wrap = document.querySelector('[data-testid="retention-policy-table-wrap"]');
      const r = document.querySelector('[data-testid="retention-policy-row"][data-id="pol-12"]');
      const wr = wrap.getBoundingClientRect(); const rr = r.getBoundingClientRect();
      wrap.scrollTop += (rr.bottom - wr.bottom) - 2;
    });
    await row('pol-12').locator('[data-testid="retention-policy-sweep-now"]').click();
    await checkConfirmVisible('pol-12', 'retention-sweep-confirm', 'retention-sweep-confirm-text');
    releasePreview('pol-12');
    await expect(figures('pol-12')).not.toHaveText('Counting the rows that a sweep would delete\u2026');
    await checkConfirmVisible('pol-12', 'retention-sweep-confirm', 'retention-sweep-confirm-text');
    await row('pol-12').locator('[data-testid="retention-sweep-cancel"]').click();
    holdPreviewIds.add('pol-10');
    await page.evaluate(() => {
      const wrap = document.querySelector('[data-testid="retention-policy-table-wrap"]');
      const r = document.querySelector('[data-testid="retention-policy-row"][data-id="pol-10"]');
      const wr = wrap.getBoundingClientRect(); const rr = r.getBoundingClientRect();
      wrap.scrollTop += (rr.top - wr.top) - 10;
    });
    await row('pol-10').locator('[data-testid="retention-policy-sweep-now"]').click();
    await checkConfirmVisible('pol-10', 'retention-sweep-confirm', 'retention-sweep-confirm-text');
    releasePreview('pol-10');
    await expect(figures('pol-10')).not.toHaveText('Counting the rows that a sweep would delete\u2026');
    await checkConfirmVisible('pol-10', 'retention-sweep-confirm', 'retention-sweep-confirm-text');
    await row('pol-10').locator('[data-testid="retention-sweep-cancel"]').click();
    if (viewport.width === 390) {
      const sideBySide = await page.evaluate(() => {
        const r = document.querySelector('[data-testid="retention-policy-row"][data-id="pol-9"]');
        const edit = r.querySelector('[data-testid="retention-policy-edit"]').getBoundingClientRect();
        const del = r.querySelector('[data-testid="retention-policy-delete"]').getBoundingClientRect();
        return Math.abs(edit.top - del.top) < 2;
      });
      expect(sideBySide, 'Edit and Delete stand side by side').toBe(true);
    }
  }

  // A delete: cancelled, refused, done, then of the last row.
  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoAdmin();
  await expect(rows()).toHaveCount(14);
  await row('pol-13').locator('[data-testid="retention-policy-delete"]').click();
  await expect(row('pol-13').locator('[data-testid="retention-policy-delete-cancel"]')).toBeFocused();
  const deleteDescribedBy = await row('pol-13').locator('[data-testid="retention-policy-delete-cancel"]').getAttribute('aria-describedby');
  expect(deleteDescribedBy.split(' ')).toHaveLength(2);
  await expect(page.locator('#' + deleteDescribedBy.split(' ')[0])).toHaveAttribute('data-testid', 'retention-policy-delete-text');
  await expect(page.locator('#' + deleteDescribedBy.split(' ')[1])).toHaveAttribute('data-testid', 'retention-policy-delete-consequence');
  const deletesBefore = deleteRequests.length;
  await row('pol-13').locator('[data-testid="retention-policy-delete-cancel"]').click();
  expect(deleteRequests).toHaveLength(deletesBefore);
  await expect(row('pol-13').locator('[data-testid="retention-policy-delete"]')).toBeFocused();
  deleteFail = true;
  await row('pol-13').locator('[data-testid="retention-policy-delete"]').click();
  await row('pol-13').locator('[data-testid="retention-policy-delete-confirm"]').click();
  await expect(row('pol-13').locator('[data-testid="retention-policy-delete-error"]')).toHaveText('Could not delete the policy.');
  await expect(row('pol-13').locator('[data-testid="retention-policy-delete-error"]')).toHaveCount(1);
  await expect(row('pol-13').locator('[data-testid="retention-policy-delete"]')).toBeFocused();
  deleteFail = false;
  await row('pol-13').click();
  await expect(row('pol-13')).toHaveAttribute('aria-selected', 'true');
  await row('pol-13').locator('[data-testid="retention-policy-delete"]').click();
  await row('pol-13').locator('[data-testid="retention-policy-delete-confirm"]').click();
  await expect(row('pol-13')).toHaveCount(0);
  await expect(row('pol-14').locator('[data-testid="retention-policy-delete"]')).toBeFocused();
  await expect(page.locator('[data-testid="retention-runs"]')).toHaveText('Select a policy to see its runs.');
  holdNextDelete = true;
  await row('pol-14').locator('[data-testid="retention-policy-delete"]').click();
  await row('pol-14').locator('[data-testid="retention-policy-delete-confirm"]').click();
  await expect.poll(() => heldDeletes.length).toBe(1);
  // "Cancel" takes no press while the delete is open: by key or by click,
  // the question stays and "Cancel" keeps the keyboard.
  {
    const cancel = row('pol-14').locator('[data-testid="retention-policy-delete-cancel"]');
    const question = row('pol-14').locator('[data-testid="retention-policy-delete-confirm"]');
    await expect(cancel).toHaveAttribute('aria-disabled', 'true');
    await cancel.focus();
    await page.keyboard.press('Enter');
    await expect(question, 'Enter on Cancel while the delete is open').toBeVisible();
    await cancel.click({ force: true });
    await expect(question, 'a click on Cancel while the delete is open').toBeVisible();
    await expect(cancel).toBeFocused();
    expect(deleteRequests.filter((d) => d.id === 'pol-14')).toHaveLength(1);
  }
  releaseDelete();
  await expect(row('pol-14')).toHaveCount(0);
  await expect(row('pol-12').locator('[data-testid="retention-policy-delete"]')).toBeFocused();

  // Delete of the only policy.
  policies = [{ id: 'pol-only', name: 'Only policy', dataset_id: null, table_class: 'runs', action: 'purge', retention_period_days: 30, scope: 'class', is_enabled: false }];
  await gotoAdmin();
  await expect(rows()).toHaveCount(1);
  await row('pol-only').locator('[data-testid="retention-policy-delete"]').click();
  await row('pol-only').locator('[data-testid="retention-policy-delete-confirm"]').click();
  await expect(rows()).toHaveCount(0);
  await expect(page.locator('[data-testid="retention-add-policy"]')).toBeFocused();

  // Non-admin pass: the page renders, with no admin-only control.
  meBody = USER_ME;
  policies = clone(INITIAL_POLICIES.slice(0, 3));
  await page.goto('/studio.html?panel=retention#access_token=' + encodeURIComponent(USER_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations, 'user sign-in reaches /api/auth/me').toContain('Bearer ' + USER_JWT);
  await expect(page.locator('[data-testid="retention-policy-table"]')).toBeVisible();
  await expect(rows()).toHaveCount(3);
  await expect(page.locator('[data-panel="retention"] [data-requires-role="admin"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="retention-policy-toggle"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="retention-policy-edit"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="retention-add-policy"]')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});
