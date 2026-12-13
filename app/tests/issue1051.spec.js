// Proof for issue #1051 — the Process wizard's admin-only controls
// (each block's authoring form, the Generate block, a step's or a
// flow's Delete button) leave a non-admin's panel entirely: the
// wizard's role gate takes every element marked
// data-requires-role="admin" out of the panel, in place of the three
// create buttons it took out before, so a re-rendered row's Delete
// button is gone for a non-admin, unbound, after any select or
// re-render.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, /api/auth/me answering for an admin, then for a user without
// the admin role, one definition with one step and one flow, and []
// for any other read. The mock enforces the current pass's exact
// Bearer token, so a request from a page that failed to sign in
// cannot pass as authenticated.
//
// The test signs in through #access_token= in the URL, at
// /studio.html?panel=wizard (1440x900), and in order: an admin
// chooses the definition — every field and button of the four blocks
// is visible, and the step's and the flow's row each have a Delete
// button; a user without the admin role chooses it, after a fresh
// sign-in — the step and the flow are listed, the panel holds no
// label, field, button or link, and only the Definitions, Steps and
// Flows blocks. No page error is raised.
//
// Identity: the criteria concern roles, so the non-admin pass boots
// the page the production way — the token in the URL hash as
// #access_token=...&state=ca-boot, that state stored first by an init
// script — a second pass in the same test after a full reload.

const { test, expect } = require('@playwright/test');

const BOOT_STATE = 'ca-boot';
// JWT-shaped (three dot-separated segments) so the hash token is only
// adopted when it answers the tab's own login state.
const ADMIN_JWT = 'ca1051-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const VIEWER_JWT = 'ca1051-viewer.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const VIEWER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };
const NOW = '2026-12-13T00:00:00+00:00';

// The one definition the definitions read answers with, and the step
// and the flow that belong to it.
const DEFINITION = {
  id: 'def-1051',
  name: 'Order intake',
  process_key: 'order_intake',
  version: '1',
  status: 'published',
  created_at: NOW,
  updated_at: NOW,
};
const STEP = {
  id: 'step-1051',
  process_definition_id: 'def-1051',
  ordinal: 1,
  name: 'Review order',
  step_key: 'review_order',
  step_type: 'user',
  service_impl: null,
  candidate_groups: null,
  form_key: null,
  created_at: NOW,
};
const FLOW = {
  id: 'flow-1051',
  process_definition_id: 'def-1051',
  name: 'to done',
  flow_key: 'to_done',
  source_step: 'review_order',
  target_step: 'done',
  condition_expression: null,
  is_default: true,
  created_at: NOW,
  updated_at: NOW,
};

test('issue1051 freeform', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  await page.setViewportSize({ width: 1440, height: 900 });

  // The production boot: the pending-login state is stored before
  // every document load, so the hash token is judged against it.
  await page.addInitScript((state) => {
    sessionStorage.setItem('aicrm_oidc_state', state);
  }, BOOT_STATE);

  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const auth = request.headers()['authorization'] || null;
    // The glob also matches URLs that carry /api/ only in their query
    // or fragment; those are not API calls, so they keep going to the
    // server.
    if (!url.pathname.startsWith('/api/')) {
      await route.continue();
      return;
    }
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (auth !== `Bearer ${expectedToken}`) return json(401, { detail: 'Not authenticated' });
    if (url.pathname === '/api/auth/me') {
      meAuthorizations.push(auth);
      return json(200, meBody);
    }
    if (url.pathname === '/api/process-definitions') return json(200, [DEFINITION]);
    if (url.pathname === '/api/process-steps') return json(200, [STEP]);
    if (url.pathname === '/api/sequence-flows') return json(200, [FLOW]);
    return json(200, []); // any other read
  });

  const panel = () => page.locator('[data-panel="wizard"]');
  const blockLegends = () => page.evaluate(() => Array.from(
    document.querySelectorAll('[data-panel="wizard"] .wz-block legend'),
  ).map((legend) => legend.textContent.trim()));

  // ------------------------------------------------------------------
  // An admin chooses the definition: every field and button of the
  // four blocks is visible, and the step's and the flow's row each
  // have a Delete button.
  // ------------------------------------------------------------------
  await page.goto(`/studio.html?panel=wizard#access_token=${encodeURIComponent(ADMIN_JWT)}&state=${BOOT_STATE}`);
  await expect(page.locator('#auth-status'), 'signed in as the admin').toHaveText('Signed in · admin');
  await expect.poll(() => meAuthorizations, 'the sign-in reaches /api/auth/me')
    .toContain(`Bearer ${ADMIN_JWT}`);

  await page.locator('#wizard-definitions .wizard-card').click();
  await expect(page.locator('#wizard-steps .wizard-row'), 'the step is listed').toHaveCount(1);
  await expect(page.locator('#wizard-flows .wizard-row'), 'the flow is listed').toHaveCount(1);

  const legends = await blockLegends();
  expect(legends, 'the four blocks stand').toEqual(
    expect.arrayContaining(['Definitions', 'Steps', 'Flows', 'Generate']));

  // Every field and button the four blocks hold is visible: check the
  // whole set the panel holds, not a list the blocks may grow.
  const controls = panel().locator('input, select, textarea, button');
  const controlCount = await controls.count();
  expect(controlCount, 'the four blocks hold fields and buttons').toBeGreaterThan(0);
  for (let i = 0; i < controlCount; i += 1) {
    await expect(controls.nth(i), `the blocks' control ${i} is visible`).toBeVisible();
  }

  // The step's and the flow's row each have a Delete button, and the
  // admin's Delete buttons carry the admin-only mark.
  const stepDelete = page.locator('#wizard-steps .wizard-row .delete-step-btn');
  const flowDelete = page.locator('#wizard-flows .wizard-row .delete-flow-btn');
  await expect(stepDelete, "the step's row has its Delete button").toHaveCount(1);
  await expect(flowDelete, "the flow's row has its Delete button").toHaveCount(1);
  await expect(stepDelete).toHaveAttribute('data-requires-role', 'admin');
  await expect(flowDelete).toHaveAttribute('data-requires-role', 'admin');

  // ------------------------------------------------------------------
  // A user without the admin role chooses it, after a fresh sign-in:
  // the step and the flow are listed, the panel holds no label, field,
  // button or link, and only the Definitions, Steps and Flows blocks.
  // ------------------------------------------------------------------
  expectedToken = VIEWER_JWT;
  meBody = VIEWER_ME;

  // A fresh sign-in is a full document load: the wizard's URL differs
  // from the current one by its hash only, so a hash-only navigation
  // would not reload. Leave the page, then arrive with the user's
  // token in the hash.
  await page.goto('/');
  await page.goto(`/studio.html?panel=wizard#access_token=${encodeURIComponent(VIEWER_JWT)}&state=${BOOT_STATE}`);
  await expect(page.locator('#auth-status'), 'signed in as the user without the admin role')
    .toHaveText('Signed in · user');
  await expect.poll(() => meAuthorizations, 'the fresh sign-in reaches /api/auth/me')
    .toContain(`Bearer ${VIEWER_JWT}`);

  await page.locator('#wizard-definitions .wizard-card').click();
  await expect(page.locator('#wizard-steps .wizard-row'), 'the step is listed').toHaveCount(1);
  await expect(page.locator('#wizard-flows .wizard-row'), 'the flow is listed').toHaveCount(1);
  await expect(page.locator('#wizard-definitions .wizard-card'), 'the definition still renders')
    .toBeVisible();

  // The rows have no Delete button for the user, and the panel holds
  // no label, field, button or link: the authoring forms, the
  // Generate block and the rows' Delete buttons left the DOM with the
  // role gate.
  await expect(page.locator('#wizard-steps .delete-step-btn')).toHaveCount(0);
  await expect(page.locator('#wizard-flows .delete-flow-btn')).toHaveCount(0);
  const panelControlCount = await page.evaluate(() => document
    .querySelector('[data-panel="wizard"]')
    .querySelectorAll('label, input, select, textarea, button, a').length);
  expect(panelControlCount, 'no label, field, button or link in the panel').toBe(0);

  // ...and only the Definitions, Steps and Flows blocks remain.
  const remainingLegends = await blockLegends();
  expect(remainingLegends, 'only the Definitions, Steps and Flows blocks')
    .toEqual(['Definitions', 'Steps', 'Flows']);

  // A re-render (choosing the same definition re-reads the rows)
  // leaves the panel the same way: the rows are back, unmarked and
  // unbound.
  await page.locator('#wizard-definitions .wizard-card').click();
  await expect(page.locator('#wizard-steps .wizard-row'), 'the step is listed again').toHaveCount(1);
  await expect(page.locator('#wizard-flows .wizard-row'), 'the flow is listed again').toHaveCount(1);
  const reRenderedControlCount = await page.evaluate(() => document
    .querySelector('[data-panel="wizard"]')
    .querySelectorAll('label, input, select, textarea, button, a').length);
  expect(reRenderedControlCount, 'the re-render adds no admin-only control back').toBe(0);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
