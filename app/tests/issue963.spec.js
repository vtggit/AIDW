'use strict';

// Proof for issue #963 — the wizard's three list regions (definitions,
// steps, flows) each end in one of three states: the rows as today, an
// empty state, or an error note that carries the server's message as
// inert text and a Retry that re-reads the list; and the wizard's six
// mutation toasts show the server's failure reason, with the generic
// text as the fallback.
//
// Boots /studio.html?panel=wizard at 1440x900 against one mocked
// page.route('**/api/**') — the auth config and an admin for
// /api/auth/me, [] for any other read; no backend — signed in the
// production way: the JWT rides the URL hash as #access_token=...&state=...
// against the aicrm_oidc_state stored first by page.addInitScript. On
// that one page, in order: the definitions read answers 500 with a
// message that holds <b> — the region shows the error (its sentence,
// the message as text, no b element, a Retry button) and no cards;
// Retry, with the read now answering [], re-reads and shows the empty
// note; a create answered 409 puts the server's message in
// #wizard-toast; a second create, answered 201, reads the list again,
// which now holds two definitions; the first is chosen while the steps
// and flows reads answer 503 — both regions show their errors — and
// each Retry re-reads its own list and the rows show; a create step, a
// step delete, a create flow and a flow delete answered 409, and a
// generate answered 422 with detail as a list, each put the server's
// message in #wizard-toast; the second definition, which has no steps
// or flows, is chosen and both regions show their empty states, and
// the flow form's step selects hold only their placeholder. No page
// error is raised.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca963';
// JWT-shaped token: the hash adopts it only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca963-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

// The server's failure reasons, each the message the UI must show
// verbatim. The definitions one holds markup that must stay inert text.
const DEFS_ERROR_DETAIL = 'Definitions store unavailable <b>check the logs</b>';
const STEPS_ERROR_DETAIL = 'Step service unavailable';
const FLOWS_ERROR_DETAIL = 'Flow service unavailable';
const CREATE_DEF_DETAIL = 'Definition key "billing" already exists';
const CREATE_STEP_DETAIL = 'Step key "start" already exists';
const DELETE_STEP_DETAIL = 'Step is referenced by a sequence flow';
const CREATE_FLOW_DETAIL = 'Flow key "to_review" already exists';
const DELETE_FLOW_DETAIL = 'Flow is the default flow of its definition';
// FastAPI's 422 shape: detail is a list of problem objects, and the
// client joins their msgs into the failure reason.
const GENERATE_DETAIL = [
  { loc: ['body', 'step_type'], msg: 'value is not a valid step type' },
  { loc: ['body', 'ordinal'], msg: 'ordinal must be unique per definition' },
];
const GENERATE_TOAST = GENERATE_DETAIL.map((d) => d.msg).join('; ');

// The rows the mock's store holds. def-1 carries the steps and the
// flow; def-2 has neither, so choosing it ends both regions in their
// empty state.
const DEF1 = { id: 'def-1', name: 'Billing', process_key: 'billing', version: '1', status: 'draft' };
const DEF2 = { id: 'def-2', name: 'Onboarding', process_key: 'onboarding', version: '1', status: 'draft' };
const STEP1 = { id: 'step-1', process_definition_id: 'def-1', ordinal: 1, name: 'Start', step_key: 'start', step_type: 'start' };
const STEP2 = { id: 'step-2', process_definition_id: 'def-1', ordinal: 2, name: 'Review', step_key: 'review', step_type: 'user' };
const FLOW1 = { id: 'flow-1', process_definition_id: 'def-1', name: 'To review', flow_key: 'to_review', source_step: 'start', target_step: 'review', is_default: true };

test('issue963 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so a token in the hash is judged against it.
  await page.addInitScript((state) => sessionStorage.setItem('aicrm_oidc_state', state), BOOT_STATE);

  // One route for every API call: the auth config and an admin for
  // /api/auth/me, [] for any other read. The mock's state is scripted
  // by the test as it walks the wizard: the three reads start failing,
  // and the mutations answer 409 (generate answers 422) throughout.
  const rows = { defs: [], steps: [STEP1, STEP2], flows: [FLOW1] };
  const reads = { defs: 0, steps: 0, flows: 0 };
  let defsReadFails = true;
  let stepsReadFails = true;
  let flowsReadFails = true;
  let defCreateNumber = 0;
  const meAuthorizations = [];

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      meAuthorizations.push(request.headers()['authorization'] || null);
      return json(200, ADMIN_ME);
    }
    if (url.pathname === '/api/process-definitions') {
      if (method === 'GET') {
        reads.defs += 1;
        return defsReadFails ? json(500, { detail: DEFS_ERROR_DETAIL }) : json(200, rows.defs);
      }
      // The 409 means the colliding definition is already stored; the
      // 201 adds the created one.
      defCreateNumber += 1;
      if (defCreateNumber === 1) {
        rows.defs.push(DEF1);
        return json(409, { detail: CREATE_DEF_DETAIL });
      }
      rows.defs.push(DEF2);
      return json(201, DEF2);
    }
    if (url.pathname === '/api/process-steps') {
      if (method === 'GET') {
        reads.steps += 1;
        return stepsReadFails ? json(503, { detail: STEPS_ERROR_DETAIL }) : json(200, rows.steps);
      }
      return json(409, { detail: CREATE_STEP_DETAIL });
    }
    if (/^\/api\/process-steps\/[^/]+$/.test(url.pathname)) {
      return json(409, { detail: DELETE_STEP_DETAIL });
    }
    if (url.pathname === '/api/sequence-flows') {
      if (method === 'GET') {
        reads.flows += 1;
        return flowsReadFails ? json(503, { detail: FLOWS_ERROR_DETAIL }) : json(200, rows.flows);
      }
      return json(409, { detail: CREATE_FLOW_DETAIL });
    }
    if (/^\/api\/sequence-flows\/[^/]+$/.test(url.pathname)) {
      return json(409, { detail: DELETE_FLOW_DETAIL });
    }
    if (method === 'POST' && /^\/api\/process-definitions\/[^/]+\/generate$/.test(url.pathname)) {
      return json(422, { detail: GENERATE_DETAIL });
    }

    return json(200, []);
  });

  // Signed in through #access_token= in the URL, at the wizard panel.
  await page.goto('/studio.html?panel=wizard#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the admin')
    .toContain('Bearer ' + ADMIN_JWT);

  const toast = page.locator('#wizard-toast');

  // ------------------------------------------------------------------
  // The definitions read answers 500: the region shows the error — its
  // sentence, the server's message as text (no b element), and a Retry
  // button — and no cards.
  // ------------------------------------------------------------------
  const defsError = page.locator('#wizard-definitions [data-testid="wizard-definitions-error"]');
  await expect(defsError).toBeVisible();
  await expect(defsError).toHaveClass(/wh-empty/);
  await expect(defsError).toHaveClass(/wh-err/);
  await expect(defsError).toContainText('Could not load process definitions.');
  await expect(defsError).toContainText(DEFS_ERROR_DETAIL);
  await expect(page.locator('#wizard-definitions b'), 'the server message stays inert text')
    .toHaveCount(0);
  await expect(page.locator('#wizard-definitions .wizard-card'), 'no cards while the read fails')
    .toHaveCount(0);
  const defsRetry = defsError.locator('[data-testid="wizard-definitions-retry"]');
  await expect(defsRetry).toBeVisible();
  await expect(defsRetry).toHaveText('Retry');
  await expect(defsRetry).toHaveAttribute('type', 'button');
  await expect(defsRetry).toHaveClass('btn');
  await expect.poll(() => reads.defs, 'the boot read ran once').toBe(1);

  // ------------------------------------------------------------------
  // Retry, with the read now answering []: the read runs again and the
  // region shows the empty state.
  // ------------------------------------------------------------------
  defsReadFails = false;
  await defsRetry.click();
  await expect.poll(() => reads.defs, 'the read runs again').toBe(2);
  await expect(defsError).toHaveCount(0);
  const defsEmpty = page.locator('#wizard-definitions [data-testid="wizard-definitions-empty"]');
  await expect(defsEmpty).toBeVisible();
  await expect(defsEmpty.locator('h3.wh-empty-state-title')).toHaveText('No process definitions yet');

  // ------------------------------------------------------------------
  // A create answered 409 puts the server's message in the toast; a
  // second create, answered 201, reads the list again, which now holds
  // two definitions.
  // ------------------------------------------------------------------
  await page.fill('#wizard-def-name', 'Billing');
  await page.fill('#wizard-def-key', 'billing');
  await page.click('#wizard-create-def-btn');
  await expect(toast).toHaveText(CREATE_DEF_DETAIL);
  await expect(toast).toHaveClass('toast-error');

  await page.fill('#wizard-def-name', 'Onboarding');
  await page.fill('#wizard-def-key', 'onboarding');
  await page.click('#wizard-create-def-btn');
  await expect.poll(() => reads.defs, 'the successful create reads the list again').toBe(3);
  const cards = page.locator('#wizard-definitions .wizard-card');
  await expect(cards, 'the list now holds two definitions').toHaveCount(2);

  // ------------------------------------------------------------------
  // The first definition is chosen while the steps and flows reads
  // answer 503: both regions show their errors.
  // ------------------------------------------------------------------
  await cards.nth(0).click();
  const stepsError = page.locator('#wizard-steps [data-testid="wizard-steps-error"]');
  const flowsError = page.locator('#wizard-flows [data-testid="wizard-flows-error"]');
  await expect(stepsError).toBeVisible();
  await expect(stepsError).toHaveClass(/wh-err/);
  await expect(stepsError).toContainText('Could not load steps.');
  await expect(stepsError).toContainText(STEPS_ERROR_DETAIL);
  await expect(flowsError).toBeVisible();
  await expect(flowsError).toHaveClass(/wh-err/);
  await expect(flowsError).toContainText('Could not load flows.');
  await expect(flowsError).toContainText(FLOWS_ERROR_DETAIL);
  await expect.poll(() => reads.steps, 'the steps read ran once').toBe(1);
  await expect.poll(() => reads.flows, 'the flows read ran once').toBe(1);

  // Each Retry reads its own list again, and the rows show.
  stepsReadFails = false;
  await stepsError.locator('[data-testid="wizard-steps-retry"]').click();
  await expect.poll(() => reads.steps, 'the steps read runs again').toBe(2);
  await expect(stepsError).toHaveCount(0);
  await expect(page.locator('#wizard-steps .wizard-row')).toHaveCount(2);

  flowsReadFails = false;
  await page.locator('#wizard-flows [data-testid="wizard-flows-retry"]').click();
  await expect.poll(() => reads.flows, 'the flows read runs again').toBe(2);
  await expect(flowsError).toHaveCount(0);
  await expect(page.locator('#wizard-flows .wizard-row')).toHaveCount(1);

  // ------------------------------------------------------------------
  // A create step, a step delete, a create flow and a flow delete
  // answered 409, and a generate answered 422 with detail as a list,
  // each put the server's message in the toast.
  // ------------------------------------------------------------------
  await page.fill('#wizard-step-name', 'Start');
  await page.fill('#wizard-step-key', 'start');
  await page.fill('#wizard-step-ordinal', '1');
  await page.selectOption('#wizard-step-type', 'start');
  await page.click('#wizard-create-step-btn');
  await expect(toast).toHaveText(CREATE_STEP_DETAIL);

  await page.locator('#wizard-steps .delete-step-btn').first().click();
  await expect(toast).toHaveText(DELETE_STEP_DETAIL);

  await page.fill('#wizard-flow-name', 'To review');
  await page.fill('#wizard-flow-key', 'to_review');
  await page.selectOption('#wizard-flow-source', 'start');
  await page.selectOption('#wizard-flow-target', 'review');
  await page.click('#wizard-create-flow-btn');
  await expect(toast).toHaveText(CREATE_FLOW_DETAIL);

  await page.locator('#wizard-flows .delete-flow-btn').first().click();
  await expect(toast).toHaveText(DELETE_FLOW_DETAIL);

  await page.click('[data-testid="wizard-generate"]');
  await expect(toast).toHaveText(GENERATE_TOAST);

  // ------------------------------------------------------------------
  // The second definition, which has no steps or flows, is chosen:
  // both regions show their empty states, and the flow form's step
  // selects no longer offer the first definition's steps.
  // ------------------------------------------------------------------
  await cards.nth(1).click();
  const stepsEmpty = page.locator('#wizard-steps [data-testid="wizard-steps-empty"]');
  const flowsEmpty = page.locator('#wizard-flows [data-testid="wizard-flows-empty"]');
  await expect(stepsEmpty).toBeVisible();
  await expect(stepsEmpty.locator('h3.wh-empty-state-title')).toHaveText('No steps yet');
  await expect(flowsEmpty).toBeVisible();
  await expect(flowsEmpty.locator('h3.wh-empty-state-title')).toHaveText('No flows yet');
  await expect(page.locator('#wizard-flow-source option'),
    'the source select holds only its placeholder').toHaveCount(1);
  await expect(page.locator('#wizard-flow-target option'),
    'the target select holds only its placeholder').toHaveCount(1);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
