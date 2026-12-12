'use strict';

// Proof for issue #993 — while a read of the wizard's definitions,
// steps or flows is out, the read's region is marked busy, and with no
// rows on screen it holds a skeleton in the list's shape: three
// skeleton rows inside one element, the testid "wizard-<list>-loading"
// and aria-hidden, no text — a definition's card is three bars, a
// step's or a flow's row is one.  Rows on screen (a re-read after a
// create or a delete) stay until the answer, and when the read answers
// the rows, the empty note or the error note replace what was there;
// the busy mark goes whatever the answer.  Choosing a definition puts
// both the steps and the flows regions in their skeletons at once,
// before the steps are read: the last definition's rows are not the
// chosen one's.  The shared bar (".wh-skel") is a block with its
// height, margin, fill and radius from the design tokens, a slow
// pulse, and no animation under prefers-reduced-motion; the modifiers
// ".wh-skel-wide" and ".wh-skel-short" change its width.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config and an admin for /api/auth/me, the three list reads — each
// counted, each held until the test lets it answer — a definition
// create answered 201, and [] for any other read.  The test signs in
// through #access_token= in the URL, at /studio.html?panel=wizard
// (1440x900), and in order: the boot read is held — the definitions
// region shows its skeleton and is busy (at least three visible bars,
// no text, no rows and no note), the steps and the flows regions are
// neither, a bar has a size and a fill and it pulses, except under
// reduced motion — and once the read answers with two definitions the
// cards show, no bar or busy mark left.  Billing is chosen, its reads
// held — both regions show their skeletons, its steps answer and show,
// and the flows region keeps its skeleton until its own read answers,
// then shows the flow.  Onboarding is chosen, its reads held — both
// regions show their skeletons, none of Billing's rows, and the
// answers end both regions in their empty notes.  A create reads the
// definitions again, held: the two cards stay, the region is busy, no
// skeleton; a 500 ends the read in the error note with the server's
// message, the region not busy.  Its Retry, with no rows on screen,
// shows the skeleton, and then three definitions.  No page error is
// raised.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca993';
// JWT-shaped token: the hash adopts it only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca993-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

// The 500 the create's re-read answers with; its detail is the
// server's message the error note must show.
const DEFS_ERROR_DETAIL = 'The process definitions store is unavailable';

const BILLING = { id: 'def-993-billing', name: 'Billing', process_key: 'billing', version: '1', status: 'draft' };
const ONBOARDING = { id: 'def-993-onboarding', name: 'Onboarding', process_key: 'onboarding', version: '1', status: 'draft' };
const BILLING_STEPS = [
  { id: 'step-993-start', process_definition_id: BILLING.id, ordinal: 1, name: 'Start billing', step_key: 'start', step_type: 'start' },
  { id: 'step-993-review', process_definition_id: BILLING.id, ordinal: 2, name: 'Review invoice', step_key: 'review', step_type: 'user' },
];
const BILLING_FLOW = { id: 'flow-993-review', process_definition_id: BILLING.id, name: 'To review', flow_key: 'to_review', source_step: 'start', target_step: 'review', is_default: true };

test('issue993 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so a token in the hash is judged against it.
  await page.addInitScript((state) => sessionStorage.setItem('aicrm_oidc_state', state), BOOT_STATE);

  const rows = { defs: [BILLING, ONBOARDING], steps: BILLING_STEPS, flows: [BILLING_FLOW] };
  const reads = { defs: 0, steps: 0, flows: 0 };
  // Each list's reads are held on a promise until the test releases
  // them: the route awaits it, and an already-released hold passes
  // through.
  const holds = { defs: null, steps: null, flows: null };
  const holdReads = (list) => {
    let release;
    holds[list] = new Promise((resolve) => { release = resolve; });
    return release;
  };
  const meAuthorizations = [];

  await page.route('**/api/**', async (route) => {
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
        if (holds.defs) await holds.defs;
        // The create's re-read fails; every other read answers the
        // store as it stands (two definitions, then three).
        if (reads.defs === 2) return json(500, { detail: DEFS_ERROR_DETAIL });
        return json(200, rows.defs);
      }
      const body = request.postDataJSON();
      const created = {
        id: 'def-993-created',
        name: body.name,
        process_key: body.process_key,
        version: '1',
        status: 'draft',
      };
      rows.defs.push(created);
      return json(201, created);
    }
    if (url.pathname === '/api/process-steps') {
      if (method === 'GET') {
        reads.steps += 1;
        if (holds.steps) await holds.steps;
        return json(200, rows.steps);
      }
      return json(201, { id: 'step-993-created' });
    }
    if (url.pathname === '/api/sequence-flows') {
      if (method === 'GET') {
        reads.flows += 1;
        if (holds.flows) await holds.flows;
        return json(200, rows.flows);
      }
      return json(201, { id: 'flow-993-created' });
    }

    return json(200, []);
  });

  // The boot read is held before the page boots: the definitions
  // region must show its skeleton before the read answers.
  const releaseDefs = holdReads('defs');

  await page.goto('/studio.html?panel=wizard#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the admin')
    .toContain('Bearer ' + ADMIN_JWT);

  const defsRegion = page.locator('#wizard-definitions');
  const stepsRegion = page.locator('#wizard-steps');
  const flowsRegion = page.locator('#wizard-flows');
  const defsLoading = page.locator('#wizard-definitions [data-testid="wizard-definitions-loading"]');
  const defsBars = page.locator('#wizard-definitions .wh-skel');
  const cards = page.locator('#wizard-definitions .wizard-card');

  const expectAtLeastBars = async (locator, n) => {
    await expect.poll(async () => {
      const count = await locator.count();
      let visible = 0;
      for (let i = 0; i < Math.min(count, n); i += 1) {
        if (await locator.nth(i).isVisible()) visible += 1;
      }
      return visible;
    }).toBe(n);
  };

  // ------------------------------------------------------------------
  // The boot read is held: the definitions region shows its skeleton
  // and is busy; the steps and the flows regions are neither.
  // ------------------------------------------------------------------
  await expect.poll(() => reads.defs, 'the boot read ran once').toBe(1);
  await expect(defsRegion).toHaveAttribute('aria-busy', 'true');
  await expect(defsLoading).toHaveAttribute('aria-hidden', 'true');
  await expect(defsLoading).toHaveText('', 'the skeleton holds no text');
  await expectAtLeastBars(defsBars, 3);
  await expect(page.locator('#wizard-definitions .wizard-card'), 'no rows').toHaveCount(0);
  await expect(page.locator('#wizard-definitions .wh-empty'), 'no note').toHaveCount(0);

  await expect(stepsRegion).not.toHaveAttribute('aria-busy', 'true');
  await expect(flowsRegion).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#wizard-steps .wh-skel')).toHaveCount(0);
  await expect(page.locator('#wizard-flows .wh-skel')).toHaveCount(0);

  // A bar has a size and a fill, from the tokens, and it pulses.
  const bar = await page.evaluate(() => {
    const el = document.querySelector('#wizard-definitions .wh-skel');
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const probe = document.createElement('div');
    probe.style.position = 'absolute';
    probe.style.visibility = 'hidden';
    probe.style.background = 'var(--color-border-subtle)';
    document.body.appendChild(probe);
    const token = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return {
      width: rect.width,
      height: rect.height,
      background: cs.backgroundColor,
      token,
      radius: cs.borderRadius,
      tokenRadius: getComputedStyle(document.documentElement).getPropertyValue('--radius-control').trim(),
      animationName: cs.animationName,
      animationDuration: cs.animationDuration,
    };
  });
  expect(bar.width, 'the bar has a size').toBeGreaterThan(0);
  expect(bar.height, 'the bar has a size').toBeGreaterThan(0);
  expect(bar.background, 'the bar is filled with the subtle border token').toBe(bar.token);
  expect(bar.radius, 'the bar is rounded with the control token').toBe(bar.tokenRadius);
  expect(bar.animationName, 'the bar pulses').not.toBe('none');
  expect(bar.animationDuration, 'the bar pulses').not.toBe('0s');

  // ... except under reduced motion.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reducedName = await page.evaluate(() =>
    getComputedStyle(document.querySelector('#wizard-definitions .wh-skel')).animationName);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  expect(reducedName, 'no pulse under prefers-reduced-motion').toBe('none');

  // Once the read answers with two definitions, the cards show, and
  // no bar or busy mark is left.
  releaseDefs();
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0)).toHaveText(/Billing/);
  await expect(cards.nth(1)).toHaveText(/Onboarding/);
  await expect(page.locator('[data-panel="wizard"] .wh-skel'), 'no bar is left').toHaveCount(0);
  await expect(defsRegion).not.toHaveAttribute('aria-busy');

  // ------------------------------------------------------------------
  // Billing is chosen, its reads held: both regions show their
  // skeletons.
  // ------------------------------------------------------------------
  const releaseSteps = holdReads('steps');
  const releaseFlows = holdReads('flows');
  await cards.nth(0).click();

  await expect.poll(() => reads.steps, 'the steps read ran once').toBe(1);
  await expect(stepsRegion).toHaveAttribute('aria-busy', 'true');
  await expect(flowsRegion).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#wizard-steps [data-testid="wizard-steps-loading"]'))
    .toHaveAttribute('aria-hidden', 'true');
  await expect(page.locator('#wizard-flows [data-testid="wizard-flows-loading"]'))
    .toHaveAttribute('aria-hidden', 'true');
  await expect(page.locator('#wizard-steps [data-testid="wizard-steps-loading"]')).toHaveText('');
  await expect(page.locator('#wizard-flows [data-testid="wizard-flows-loading"]')).toHaveText('');
  await expectAtLeastBars(page.locator('#wizard-steps .wh-skel'), 3);
  await expectAtLeastBars(page.locator('#wizard-flows .wh-skel'), 3);

  // Its steps answer and show; the flows read then goes out and is
  // held: the flows region keeps its skeleton until its own read
  // answers, and then shows the flow.
  releaseSteps();
  await expect(page.locator('#wizard-steps .wizard-row')).toHaveCount(2);
  await expect(page.locator('#wizard-steps .wh-skel')).toHaveCount(0);
  await expect(stepsRegion).not.toHaveAttribute('aria-busy');
  await expect.poll(() => reads.flows, 'the flows read ran once').toBe(1);
  await expect(flowsRegion).toHaveAttribute('aria-busy', 'true');
  await expectAtLeastBars(page.locator('#wizard-flows .wh-skel'), 3);

  releaseFlows();
  await expect(page.locator('#wizard-flows .wizard-row')).toHaveCount(1);
  await expect(page.locator('#wizard-flows .wh-skel')).toHaveCount(0);
  await expect(flowsRegion).not.toHaveAttribute('aria-busy');

  // ------------------------------------------------------------------
  // Onboarding is chosen, its reads held: both regions show their
  // skeletons, and none of Billing's rows.
  // ------------------------------------------------------------------
  const releaseSteps2 = holdReads('steps');
  const releaseFlows2 = holdReads('flows');
  await cards.nth(1).click();

  await expect.poll(() => reads.steps, 'the steps read ran again').toBe(2);
  await expect(stepsRegion).toHaveAttribute('aria-busy', 'true');
  await expect(flowsRegion).toHaveAttribute('aria-busy', 'true');
  await expectAtLeastBars(page.locator('#wizard-steps .wh-skel'), 3);
  await expectAtLeastBars(page.locator('#wizard-flows .wh-skel'), 3);
  await expect(page.locator('#wizard-steps'), "none of Billing's rows").toHaveText('');
  await expect(page.locator('#wizard-flows'), "none of Billing's rows").toHaveText('');

  // The answers end both regions in their empty notes.
  releaseSteps2();
  await expect(page.locator('#wizard-steps [data-testid="wizard-steps-empty"] h3.wh-empty-state-title')).toHaveText('No steps yet');
  await expect.poll(() => reads.flows, 'the flows read ran again').toBe(2);
  await expectAtLeastBars(page.locator('#wizard-flows .wh-skel'), 3);
  releaseFlows2();
  await expect(page.locator('#wizard-flows [data-testid="wizard-flows-empty"] h3.wh-empty-state-title')).toHaveText('No flows yet');
  await expect(page.locator('#wizard-steps .wh-skel')).toHaveCount(0);
  await expect(page.locator('#wizard-flows .wh-skel')).toHaveCount(0);
  await expect(stepsRegion).not.toHaveAttribute('aria-busy');
  await expect(flowsRegion).not.toHaveAttribute('aria-busy');

  // ------------------------------------------------------------------
  // A create reads the definitions again, held: the two cards stay,
  // the region is busy, and no skeleton shows.
  // ------------------------------------------------------------------
  const releaseDefs2 = holdReads('defs');
  await page.fill('#wizard-def-name', 'Invoicing');
  await page.fill('#wizard-def-key', 'invoicing');
  await page.click('#wizard-create-def-btn');

  await expect.poll(() => reads.defs, 'the create read the definitions again').toBe(2);
  await expect(cards, 'the two cards stay').toHaveCount(2);
  await expect(defsRegion).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#wizard-definitions .wh-skel'), 'no skeleton shows').toHaveCount(0);

  // A 500 ends the read in the error note with the server's message,
  // and the region is not busy.
  releaseDefs2();
  const defsError = page.locator('#wizard-definitions [data-testid="wizard-definitions-error"]');
  await expect(defsError).toBeVisible();
  await expect(defsError).toContainText(DEFS_ERROR_DETAIL);
  await expect(cards).toHaveCount(0);
  await expect(page.locator('#wizard-definitions .wh-skel')).toHaveCount(0);
  await expect(defsRegion).not.toHaveAttribute('aria-busy');

  // ------------------------------------------------------------------
  // Its Retry, with no rows on screen, shows the skeleton, and then
  // three definitions.
  // ------------------------------------------------------------------
  const releaseDefs3 = holdReads('defs');
  await defsError.locator('[data-testid="wizard-definitions-retry"]').click();

  await expect.poll(() => reads.defs, 'the retry read the definitions again').toBe(3);
  await expect(defsRegion).toHaveAttribute('aria-busy', 'true');
  await expect(defsLoading).toHaveAttribute('aria-hidden', 'true');
  await expectAtLeastBars(defsBars, 3);

  releaseDefs3();
  await expect(cards, 'three definitions').toHaveCount(3);
  await expect(page.locator('#wizard-definitions .wh-skel')).toHaveCount(0);
  await expect(defsRegion).not.toHaveAttribute('aria-busy');

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
