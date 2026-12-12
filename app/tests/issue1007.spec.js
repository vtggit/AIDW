'use strict';

// Proof for issue #1007 — the wizard's empty lists hold the shared
// empty state: one element of class "wh-empty-state" (the test id
// "wizard-<list>-empty" as before) with a centred heading and one
// sentence, the sentence role-aware — an admin is told the rows appear
// as they use the form above and gets a link to where to start (a
// .btn.btn-secondary to the form's first field) that moves the focus
// there, anyone else is told the rows appear once an admin adds them
// and gets nothing to press.  Before a definition is chosen, from the
// start of the boot, the steps and flows regions hold their own "No
// definition chosen" empty state (the test id "wizard-steps-unchosen"
// or "wizard-flows-unchosen"), with nothing to press, and choosing a
// definition replaces them as its lists are read.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, /api/auth/me answering for an admin, then for a user without
// the admin role, the definitions, steps and flows reads each counted
// and answered with the list the test plans, a definition's create
// answered with it (the definitions read lists it from then on), and
// [] for any other read.  The test signs in through #access_token= in
// the URL, at /studio.html?panel=wizard (1440x900), and in order: an
// admin, with no definitions — the steps and flows regions each show
// "No definition chosen", with its sentence and nothing to press, and
// once the definitions read has answered the definitions region shows
// its empty state: the heading, the admin's sentence and the "Create a
// definition" link to #wizard-def-name, which moves the focus to the
// Definition name field when pressed, the heading's text and the
// sentence's text each centred in the region within 2 px.  A definition
// (Billing) is created: its card replaces the empty state, and the
// steps and flows regions still show "No definition chosen".  Billing
// is chosen, with no steps and no flows: the steps region shows its
// empty state with the admin's sentence, and its "Add a step" link
// moves the focus to the Step name field; the flows region shows its
// own, and its "Add a flow" link moves the focus to the Flow name
// field; neither shows "No definition chosen".  A user without the
// admin role, with no definitions, after a fresh sign-in: "No
// definition chosen" in the steps and flows regions, and in the
// definitions region the empty state with that user's sentence and
// nothing to press, the admin's controls absent while the page still
// renders.  The same user, with Billing, after a fresh sign-in: once
// Billing is chosen, the steps and flows regions show their empty
// states with that user's sentences, and nothing to press.  A
// definition the server gave no id (an empty string) shows a card
// that selects nothing when pressed: the detail regions do not go to
// their skeletons, they keep "No definition chosen".  No page error
// is raised.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts them only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca-boot-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca-boot-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

// The definition the test creates for the admin and plans into the
// store for the user's second sign-in.
const BILLING = { id: 'def-1007-billing', name: 'Billing', process_key: 'billing', version: '1', status: 'draft' };

test('issue1007 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so the token in the hash is judged against it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  // One route for every API call. The mock's state is planned by the
  // test as it walks the wizard: the reads answer the planned lists,
  // the create answers with its definition and adds it to the
  // definitions list, and /api/auth/me answers for the current
  // sign-in.
  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];
  const rows = { defs: [], steps: [], flows: [] };
  const reads = { defs: 0, steps: 0, flows: 0 };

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
    if (url.pathname === '/api/process-definitions') {
      if (request.method() === 'GET') {
        reads.defs += 1;
        return json(200, rows.defs);
      }
      // The create answers with the definition it authored, so the
      // definitions read lists it from then on.
      const body = JSON.parse(request.postData() || '{}');
      const created = {
        id: 'def-1007-' + body.process_key,
        name: body.name,
        process_key: body.process_key,
        version: '1',
        status: 'draft',
      };
      rows.defs.push(created);
      return json(201, created);
    }
    if (url.pathname === '/api/process-steps') {
      reads.steps += 1;
      return json(200, rows.steps);
    }
    if (url.pathname === '/api/sequence-flows') {
      reads.flows += 1;
      return json(200, rows.flows);
    }
    return json(200, []);
  });

  // ------------------------------------------------------------------
  // An admin, with no definitions: from the start of the boot, the
  // steps and flows regions each show "No definition chosen", with its
  // sentence and nothing to press.
  // ------------------------------------------------------------------
  await page.goto('/studio.html?panel=wizard#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the admin')
    .toContain('Bearer ' + ADMIN_JWT);

  const stepsUnchosen = page.locator('#wizard-steps [data-testid="wizard-steps-unchosen"]');
  const flowsUnchosen = page.locator('#wizard-flows [data-testid="wizard-flows-unchosen"]');
  await expect(stepsUnchosen).toBeVisible();
  await expect(stepsUnchosen).toHaveClass(/wh-empty-state/);
  await expect(stepsUnchosen.locator('h3.wh-empty-state-title')).toHaveText('No definition chosen');
  await expect(stepsUnchosen.locator('p.wh-empty-state-copy'))
    .toHaveText("A definition's steps appear here once you choose it above.");
  await expect(stepsUnchosen.locator('a, button'), 'nothing to press').toHaveCount(0);
  await expect(flowsUnchosen).toBeVisible();
  await expect(flowsUnchosen).toHaveClass(/wh-empty-state/);
  await expect(flowsUnchosen.locator('h3.wh-empty-state-title')).toHaveText('No definition chosen');
  await expect(flowsUnchosen.locator('p.wh-empty-state-copy'))
    .toHaveText("A definition's flows appear here once you choose it above.");
  await expect(flowsUnchosen.locator('a, button'), 'nothing to press').toHaveCount(0);

  // ------------------------------------------------------------------
  // Once the definitions read has answered: the definitions region
  // shows its empty state — the heading, the admin's sentence and the
  // "Create a definition" link to #wizard-def-name, which moves the
  // focus to the Definition name field when pressed.
  // ------------------------------------------------------------------
  await expect.poll(() => reads.defs, 'the boot read has answered').toBe(1);
  const defsEmpty = page.locator('#wizard-definitions [data-testid="wizard-definitions-empty"]');
  await expect(defsEmpty).toBeVisible();
  await expect(defsEmpty).toHaveClass(/wh-empty-state/);
  await expect(defsEmpty.locator('h3.wh-empty-state-title')).toHaveText('No process definitions yet');
  await expect(defsEmpty.locator('p.wh-empty-state-copy'))
    .toHaveText('Definitions appear here as you create them with the form above.');
  const defsStart = defsEmpty.locator('[data-testid="wizard-definitions-start"]');
  await expect(defsStart).toHaveClass('btn btn-secondary');
  await expect(defsStart).toHaveAttribute('href', '#wizard-def-name');
  await expect(defsStart).toHaveText('Create a definition');
  await defsStart.click();
  await expect(page.locator('#wizard-def-name'), 'the focus moved to the Definition name field')
    .toBeFocused();

  // The heading's text and the sentence's text are each centred in the
  // region, within 2 px.
  const centre = await page.evaluate(() => {
    const region = document.querySelector('#wizard-definitions').getBoundingClientRect();
    const cx = (el) => {
      const r = el.getBoundingClientRect();
      return r.left + r.width / 2;
    };
    return {
      regionCx: region.left + region.width / 2,
      titleCx: cx(document.querySelector('#wizard-definitions h3.wh-empty-state-title')),
      copyCx: cx(document.querySelector('#wizard-definitions p.wh-empty-state-copy')),
    };
  });
  expect(Math.abs(centre.titleCx - centre.regionCx), 'the heading is centred in the region')
    .toBeLessThanOrEqual(2);
  expect(Math.abs(centre.copyCx - centre.regionCx), 'the sentence is centred in the region')
    .toBeLessThanOrEqual(2);

  // ------------------------------------------------------------------
  // A definition is created (Billing): its card replaces the empty
  // state, and the steps and flows regions still show "No definition
  // chosen".
  // ------------------------------------------------------------------
  await page.fill('#wizard-def-name', 'Billing');
  await page.fill('#wizard-def-key', 'billing');
  await page.click('#wizard-create-def-btn');
  const card = page.locator('#wizard-definitions .wizard-card');
  await expect(card, 'the card replaces the empty state').toHaveCount(1);
  await expect(defsEmpty).toHaveCount(0);
  await expect(stepsUnchosen, 'still unchosen').toBeVisible();
  await expect(flowsUnchosen, 'still unchosen').toBeVisible();

  // ------------------------------------------------------------------
  // Billing is chosen, with no steps and no flows: the steps and
  // flows regions show their empty states with the admin's sentences,
  // and their links move the focus to the form's first field; neither
  // shows "No definition chosen".
  // ------------------------------------------------------------------
  await card.click();
  const stepsEmpty = page.locator('#wizard-steps [data-testid="wizard-steps-empty"]');
  const flowsEmpty = page.locator('#wizard-flows [data-testid="wizard-flows-empty"]');
  await expect(stepsEmpty).toBeVisible();
  await expect(stepsEmpty).toHaveClass(/wh-empty-state/);
  await expect(stepsEmpty.locator('h3.wh-empty-state-title')).toHaveText('No steps yet');
  await expect(stepsEmpty.locator('p.wh-empty-state-copy'))
    .toHaveText("This definition's steps appear here as you add them with the form above.");
  const stepsStart = stepsEmpty.locator('[data-testid="wizard-steps-start"]');
  await expect(stepsStart).toHaveClass('btn btn-secondary');
  await expect(stepsStart).toHaveAttribute('href', '#wizard-step-name');
  await expect(stepsStart).toHaveText('Add a step');
  await stepsStart.click();
  await expect(page.locator('#wizard-step-name'), 'the focus moved to the Step name field')
    .toBeFocused();

  await expect(flowsEmpty).toBeVisible();
  await expect(flowsEmpty).toHaveClass(/wh-empty-state/);
  await expect(flowsEmpty.locator('h3.wh-empty-state-title')).toHaveText('No flows yet');
  await expect(flowsEmpty.locator('p.wh-empty-state-copy'))
    .toHaveText("Flows appear here as you connect this definition's steps with the form above.");
  const flowsStart = flowsEmpty.locator('[data-testid="wizard-flows-start"]');
  await expect(flowsStart).toHaveClass('btn btn-secondary');
  await expect(flowsStart).toHaveAttribute('href', '#wizard-flow-name');
  await expect(flowsStart).toHaveText('Add a flow');
  await flowsStart.click();
  await expect(page.locator('#wizard-flow-name'), 'the focus moved to the Flow name field')
    .toBeFocused();

  await expect(stepsUnchosen, 'no unchosen note once a definition is chosen').toHaveCount(0);
  await expect(flowsUnchosen, 'no unchosen note once a definition is chosen').toHaveCount(0);

  // ------------------------------------------------------------------
  // A user without the admin role, with no definitions, after a fresh
  // sign-in: "No definition chosen" in the steps and flows regions,
  // and in the definitions region the empty state with that user's
  // sentence and nothing to press, the admin's controls absent while
  // the page still renders.
  // ------------------------------------------------------------------
  rows.defs.length = 0;
  expectedToken = USER_JWT;
  meBody = USER_ME;

  // A fresh sign-in is a full document load: the wizard's URL differs
  // from the current one by its hash only, so a hash-only navigation
  // would not reload.  Leave the page, then arrive with the user's
  // token in the hash.
  await page.goto('/');
  await page.goto('/studio.html?panel=wizard#access_token=' + encodeURIComponent(USER_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the user')
    .toContain('Bearer ' + USER_JWT);

  await expect(stepsUnchosen, 'still unchosen for the user').toBeVisible();
  await expect(flowsUnchosen, 'still unchosen for the user').toBeVisible();
  const userDefsEmpty = page.locator('#wizard-definitions [data-testid="wizard-definitions-empty"]');
  await expect(userDefsEmpty).toBeVisible();
  await expect(userDefsEmpty).toHaveClass(/wh-empty-state/);
  await expect(userDefsEmpty.locator('h3.wh-empty-state-title')).toHaveText('No process definitions yet');
  await expect(userDefsEmpty.locator('p.wh-empty-state-copy'))
    .toHaveText('Process definitions appear here once an admin creates one.');
  await expect(userDefsEmpty.locator('a, button'), 'nothing to press for the user').toHaveCount(0);
  await expect(page.locator('#wizard-create-def-btn'), "the admin's create controls are absent")
    .toHaveCount(0);

  // ------------------------------------------------------------------
  // The same user, with Billing, after a fresh sign-in: once Billing
  // is chosen, the steps and flows regions show their empty states
  // with that user's sentences, and nothing to press.
  // ------------------------------------------------------------------
  rows.defs.push(BILLING);
  await page.goto('/');
  await page.goto('/studio.html?panel=wizard#access_token=' + encodeURIComponent(USER_JWT) + '&state=' + BOOT_STATE);
  const userCard = page.locator('#wizard-definitions .wizard-card');
  await expect(userCard, 'Billing shows for the user').toHaveCount(1);
  await userCard.click();
  await expect(stepsEmpty, 'the steps empty state for the user').toBeVisible();
  await expect(stepsEmpty.locator('h3.wh-empty-state-title')).toHaveText('No steps yet');
  await expect(stepsEmpty.locator('p.wh-empty-state-copy'))
    .toHaveText("This definition's steps appear here once an admin adds them.");
  await expect(stepsEmpty.locator('a, button'), 'nothing to press for the user').toHaveCount(0);
  await expect(flowsEmpty, 'the flows empty state for the user').toBeVisible();
  await expect(flowsEmpty.locator('h3.wh-empty-state-title')).toHaveText('No flows yet');
  await expect(flowsEmpty.locator('p.wh-empty-state-copy'))
    .toHaveText("This definition's flows appear here once an admin connects its steps.");
  await expect(flowsEmpty.locator('a, button'), 'nothing to press for the user').toHaveCount(0);
  await expect(stepsUnchosen, 'no unchosen note once a definition is chosen').toHaveCount(0);
  await expect(flowsUnchosen, 'no unchosen note once a definition is chosen').toHaveCount(0);

  // ------------------------------------------------------------------
  // A definition the server gave no id (an empty string): pressing
  // its card selects nothing, and the detail regions do not go to
  // their skeletons, they keep "No definition chosen".
  // ------------------------------------------------------------------
  rows.defs.length = 0;
  rows.defs.push({ id: '', name: 'No id', process_key: 'no-id', version: '1', status: 'draft' });
  await page.goto('/');
  await page.goto('/studio.html?panel=wizard#access_token=' + encodeURIComponent(USER_JWT) + '&state=' + BOOT_STATE);
  const noIdCard = page.locator('#wizard-definitions .wizard-card');
  await expect(noIdCard, 'the id-less definition shows its card').toHaveCount(1);
  await noIdCard.click();
  await expect(page.locator('#wizard-steps [data-testid="wizard-steps-loading"]'),
    'the steps region is not stuck in its skeleton').toHaveCount(0);
  await expect(page.locator('#wizard-flows [data-testid="wizard-flows-loading"]'),
    'the flows region is not stuck in its skeleton').toHaveCount(0);
  await expect(page.locator('#wizard-steps'), 'the steps region is not busy').not.toHaveAttribute('aria-busy');
  await expect(page.locator('#wizard-flows'), 'the flows region is not busy').not.toHaveAttribute('aria-busy');
  await expect(stepsUnchosen, 'the steps region keeps its unchosen state').toBeVisible();
  await expect(flowsUnchosen, 'the flows region keeps its unchosen state').toBeVisible();

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
