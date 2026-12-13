'use strict';

// Proof for issue #1037 — the retention tool's empty lists hold the
// shared empty state: an empty policies answer, and an empty runs
// answer for the chosen policy, each put one element of class
// "wh-empty-state" (data-testid "retention-policies-empty" or
// "retention-runs-empty", as before) in place of the line, with a
// heading ("No retention policies yet" or "No runs for this policy
// yet") and one sentence, the policies' sentence role-aware — an
// admin is told the policies appear as they add them, anyone else
// that an admin adds one — and nothing to press but, in the
// policies' state for an admin only, the "Add a policy" button
// (data-testid "retention-policies-start"), which opens the form as
// Add policy does, the Add policy toolbar staying above it.  When the
// form opens — from the empty state's button, Add policy or a
// policy's Edit — the focus moves to its first field, the policy's
// name.  The tool's stylesheet no longer names the empty lists, so
// the shared style alone styles them; the line shown before a policy
// is chosen ("Select a policy to see its runs."), the error notes
// with their Retry and the skeleton rows are unchanged.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, /api/auth/me answering for an admin, then for a user
// without the admin role; the policies read, answered with the list
// the test plans; a policy's create answered with it, and the read
// lists it from then on; [] for any other read.  The test signs in
// through #access_token= in the URL, at /studio.html?panel=retention
// (1440x900), and in order: an admin, with no policies — the empty
// state has its heading and the admin's sentence, each centred in
// the region within 2 px, and the "Add a policy" button, Add policy
// is still on screen, and the runs region still reads "Select a
// policy to see its runs."  "Add a policy" is pressed: the form opens
// with the focus in its name field; once a policy is saved, its row
// replaces the empty state.  The policy is chosen, with no runs: the
// runs region has its empty state, with its sentence and nothing to
// press.  Edit, and then Add policy after a fresh sign-in: each
// opens the form with the focus in its name field.  A user without
// the admin role, with no policies, after a fresh sign-in: that
// user's sentence, and nothing to press, the admin-only controls
// absent while the page still renders.  The same user, with the
// policy, after a fresh sign-in: once it is chosen, the runs' empty
// state with its sentence.  No page error is raised.
//
// "Centred in the region within 2 px" means horizontal centring
// only: the heading and the copy are checked on the horizontal centre
// of their text (a range over the element's text, not the element's
// block box, which can span the region's width and so read "centred"
// even when the text is not) against the region's, and the proof
// requires no vertical centring or host flex.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts them only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1037-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1037-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

// The one policy the test plans; its create is answered with it and
// the policies read lists it from then on.
const POLICY = {
  id: 'pol-1037-1',
  name: 'Purge old runs',
  dataset_id: null,
  table_class: 'runs',
  action: 'purge',
  retention_period_days: 30,
  scope: 'class',
  is_enabled: true,
  created_at: '2026-09-01T00:00:00',
  updated_at: '2026-09-01T00:00:00',
};

test('issue1037 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so the token in the hash is judged against it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  // One route for every API call.  The mock's state is planned by the
  // test as it walks the panel: the policies read answers the planned
  // list, a create answers with the planned policy and the read lists
  // it from then on, the runs read answers [], and /api/auth/me
  // answers for the current sign-in.
  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];
  const rows = { policies: [], runs: [] };

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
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
    if (auth !== 'Bearer ' + expectedToken) return json(401, { detail: 'Not authenticated' });
    if (url.pathname === '/api/retention-policies') {
      if (request.method() === 'POST') {
        rows.policies.push(POLICY);
        return json(201, POLICY);
      }
      return json(200, rows.policies);
    }
    if (url.pathname === '/api/retention-runs') return json(200, rows.runs);
    return json(200, []);
  });

  // A fresh sign-in is a full document load: a hash-only change to the
  // current URL would not reload it, so leave the page, then arrive
  // with the token in the hash.  The me log is emptied first, so the
  // poll waits for this sign-in's own /api/auth/me.
  const signIn = async (token) => {
    meAuthorizations.length = 0;
    await page.goto('/');
    await page.goto('/studio.html?panel=retention#access_token=' + encodeURIComponent(token) + '&state=' + BOOT_STATE);
    await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in')
      .toContain('Bearer ' + token);
  };

  // ------------------------------------------------------------------
  // An admin, with no policies: the policies region holds the shared
  // empty state — the heading and the admin's sentence, each centred
  // in the region within 2 px, and the "Add a policy" button — Add
  // policy is still on screen above it, and the runs region still
  // shows the line for before a policy is chosen.
  // ------------------------------------------------------------------
  rows.policies.length = 0;
  rows.runs.length = 0;
  expectedToken = ADMIN_JWT;
  meBody = ADMIN_ME;
  await signIn(ADMIN_JWT);

  const policiesEmpty = page.locator('[data-testid="retention-policies-empty"]');
  await expect(policiesEmpty, 'the policies empty state').toBeVisible();
  await expect(policiesEmpty).toHaveClass(/wh-empty-state/);
  await expect(policiesEmpty.locator('h3.wh-empty-state-title'))
    .toHaveText('No retention policies yet');
  await expect(policiesEmpty.locator('p.wh-empty-state-copy'))
    .toHaveText('Policies appear here as you add them; each says how long one class of records is kept.');

  // The admin's "Add a policy" button: a btn btn-secondary that opens
  // the form as Add policy does, the only control to press in the
  // state, and the Add policy toolbar above it.
  const startBtn = policiesEmpty.locator('[data-testid="retention-policies-start"]');
  await expect(startBtn, 'the "Add a policy" button in the empty state').toBeVisible();
  await expect(startBtn).toHaveClass(/btn/);
  await expect(startBtn).toHaveClass(/btn-secondary/);
  await expect(startBtn).toHaveText('Add a policy');
  await expect(policiesEmpty.locator('a, button'), 'nothing else to press').toHaveCount(1);
  await expect(page.locator('[data-testid="retention-add-policy"]'),
    'Add policy is still on screen above the empty state')
    .toBeVisible();
  await expect(page.locator('[data-testid="retention-runs"]'),
    'the line shown before a policy is chosen')
    .toHaveText('Select a policy to see its runs.');

  // The heading and the sentence are each centred in the region within
  // 2 px — horizontal centring only, on the text's own box: the
  // element's block box can span the region's width, so its centre
  // would read "centred" even when the text is not.
  const centre = await page.evaluate(() => {
    const region = document.querySelector('#retention-policy-table-wrap').getBoundingClientRect();
    const textCx = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = range.getBoundingClientRect();
      return box.left + box.width / 2;
    };
    return {
      regionCx: region.left + region.width / 2,
      titleCx: textCx(document.querySelector('#retention-policy-table-wrap h3.wh-empty-state-title')),
      copyCx: textCx(document.querySelector('#retention-policy-table-wrap p.wh-empty-state-copy')),
    };
  });
  expect(Math.abs(centre.titleCx - centre.regionCx), 'the heading is centred in the region')
    .toBeLessThanOrEqual(2);
  expect(Math.abs(centre.copyCx - centre.regionCx), 'the sentence is centred in the region')
    .toBeLessThanOrEqual(2);

  // ------------------------------------------------------------------
  // "Add a policy" is pressed: the form opens with the focus in its
  // name field.  Once a policy is saved, its row replaces the empty
  // state.
  // ------------------------------------------------------------------
  await startBtn.click();
  const form = page.locator('[data-testid="retention-policy-form"]');
  await expect(form, "the form opened by the empty state's button").toBeVisible();
  await expect(form.locator('[data-testid="retention-form-name"]'),
    'the focus is in the form\'s name field')
    .toBeFocused();

  await form.locator('[data-testid="retention-form-name"]').fill(POLICY.name);
  await form.locator('[data-testid="retention-form-period"]').fill('30');
  await form.locator('[data-testid="retention-form-save"]').click();

  const policyRow = page.locator('[data-testid="retention-policy-row"][data-id="pol-1037-1"]');
  await expect(policyRow, 'the saved policy\'s row replaces the empty state').toBeVisible();
  await expect(policiesEmpty, 'the empty state is gone').toHaveCount(0);

  // ------------------------------------------------------------------
  // The policy is chosen, with no runs: the runs region has its empty
  // state, with its sentence and nothing to press.
  // ------------------------------------------------------------------
  await policyRow.click();
  const runsEmpty = page.locator('[data-testid="retention-runs-empty"]');
  await expect(runsEmpty, 'the runs empty state').toBeVisible();
  await expect(runsEmpty).toHaveClass(/wh-empty-state/);
  await expect(runsEmpty.locator('h3.wh-empty-state-title'))
    .toHaveText('No runs for this policy yet');
  await expect(runsEmpty.locator('p.wh-empty-state-copy'))
    .toHaveText('Each sweep of this policy appears here; an enabled policy is swept on schedule, or when an admin presses Run sweep now.');
  await expect(runsEmpty.locator('a, button'), 'nothing to press').toHaveCount(0);

  // ------------------------------------------------------------------
  // Edit, and then Add policy after a fresh sign-in: each opens the
  // form with the focus in its name field.
  // ------------------------------------------------------------------
  expectedToken = ADMIN_JWT;
  meBody = ADMIN_ME;
  await signIn(ADMIN_JWT);
  await expect(policyRow, 'the policy row after the fresh sign-in').toBeVisible();
  await page.locator('[data-testid="retention-policy-edit"]').click();
  await expect(form, 'the form opened by Edit').toBeVisible();
  await expect(form.locator('[data-testid="retention-form-name"]'),
    'the focus is in the form\'s name field')
    .toBeFocused();

  await signIn(ADMIN_JWT);
  await expect(policyRow, 'the policy row after the fresh sign-in').toBeVisible();
  await page.locator('[data-testid="retention-add-policy"]').click();
  await expect(form, 'the form opened by Add policy').toBeVisible();
  await expect(form.locator('[data-testid="retention-form-name"]'),
    'the focus is in the form\'s name field')
    .toBeFocused();

  // ------------------------------------------------------------------
  // A user without the admin role, with no policies, after a fresh
  // sign-in: that user's sentence, and nothing to press, the
  // admin-only controls absent while the page still renders.
  // ------------------------------------------------------------------
  rows.policies.length = 0;
  rows.runs.length = 0;
  expectedToken = USER_JWT;
  meBody = USER_ME;
  await signIn(USER_JWT);

  const userPoliciesEmpty = page.locator('[data-testid="retention-policies-empty"]');
  await expect(userPoliciesEmpty, 'the policies empty state for the user').toBeVisible();
  await expect(userPoliciesEmpty).toHaveClass(/wh-empty-state/);
  await expect(userPoliciesEmpty.locator('h3.wh-empty-state-title'))
    .toHaveText('No retention policies yet');
  await expect(userPoliciesEmpty.locator('p.wh-empty-state-copy'))
    .toHaveText('Policies appear here once an admin adds one; each says how long one class of records is kept.');
  await expect(userPoliciesEmpty.locator('a, button'), 'nothing to press for the user')
    .toHaveCount(0);
  await expect(page.locator('[data-testid="retention-policies-start"]'),
    'no "Add a policy" button for the user').toHaveCount(0);
  await expect(page.locator('[data-testid="retention-add-policy"]'),
    'no Add policy toolbar for the user').toHaveCount(0);
  await expect(page.locator('[data-requires-role="admin"]'),
    'the admin-only controls are absent').toHaveCount(0);

  // ------------------------------------------------------------------
  // The same user, with the policy, after a fresh sign-in: the page
  // still renders it; once it is chosen, the runs' empty state with
  // its sentence, the admin-only controls absent.
  // ------------------------------------------------------------------
  rows.policies.push(POLICY);
  await signIn(USER_JWT);

  const userRow = page.locator('[data-testid="retention-policy-row"][data-id="pol-1037-1"]');
  await expect(userRow, 'the page still renders the policy for the user').toBeVisible();
  await expect(userRow.locator('[data-testid="retention-policy-name"]'))
    .toHaveText('Purge old runs');
  await expect(page.locator('[data-requires-role="admin"]'),
    'the admin-only controls are absent').toHaveCount(0);

  await userRow.click();
  const userRunsEmpty = page.locator('[data-testid="retention-runs-empty"]');
  await expect(userRunsEmpty, 'the runs empty state for the user').toBeVisible();
  await expect(userRunsEmpty).toHaveClass(/wh-empty-state/);
  await expect(userRunsEmpty.locator('h3.wh-empty-state-title'))
    .toHaveText('No runs for this policy yet');
  await expect(userRunsEmpty.locator('p.wh-empty-state-copy'))
    .toHaveText('Each sweep of this policy appears here; an enabled policy is swept on schedule, or when an admin presses Run sweep now.');
  await expect(userRunsEmpty.locator('a, button'), 'nothing to press for the user').toHaveCount(0);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
