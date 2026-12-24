'use strict';

// Proof for the steps editor on load sequences: an admin edits a
// sequence's steps in a draft card, saves or cancels it, and the
// flow follows; a user without the admin role gets no editor.  One
// mocked route answers every API call, keeps the steps of two
// sequences and draws the flow from them.

const { test, expect } = require('@playwright/test');

test.setTimeout(90 * 1000);

const BOOT_STATE = 'ca-boot';
const ADMIN_JWT = 'ca-boot-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const VIEWER_JWT = 'ca-boot-user.eyJzdWIiOiJ1c2VyIn0.sig';
const MARKUP_NAME = 'Transform <img src=x onerror=window.__pwned=1> Bad';
const LOAD_MSG = 'Steps <img src=x onerror=window.__pwned=1> failed "hard"';
const REFUSED_MSG = 'Save <img src=x onerror=window.__pwned=1> rejected "no"';

const SEQUENCES = [
  {
    id: 'seq-one', name: 'First sequence', description: 'first',
    schedule_cadence: 'daily', schedule_enabled: true, last_fired_at: null,
    created_at: '2026-12-17T00:00:00Z', updated_at: '2026-12-17T00:00:00Z',
  },
  {
    id: 'seq-two', name: 'Second sequence', description: 'second',
    schedule_cadence: 'hourly', schedule_enabled: true, last_fired_at: null,
    created_at: '2026-12-17T00:00:00Z', updated_at: '2026-12-17T00:00:00Z',
  },
];

const PIPELINES = [
  { id: 'pipe-1', name: 'Extract' },
  { id: 'pipe-2', name: MARKUP_NAME },
  { id: 'pipe-3', name: 'Load' },
  { id: 'pipe-4', name: 'Audit' },
];

const INITIAL_STEPS = {
  'seq-one': [
    // As the API answers a step: its own label (null or empty when it has
    // none) and its name, its pipeline's name when it was added.
    { id: 'step-1', pipeline_id: 'pipe-1', label: 'Daily extract', name: 'Extract' },
    { id: 'step-2', pipeline_id: 'pipe-2', label: null, name: MARKUP_NAME },
    { id: 'step-3', pipeline_id: 'pipe-3', label: '', name: 'Load' },
  ],
  'seq-two': [],
};

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

test('issue1212 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err && err.message ? err.message : String(err)));
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  const stepsById = JSON.parse(JSON.stringify(INITIAL_STEPS));
  const writes = [];
  const counts = { steps: 0, pipelines: 0, bpmn: 0 };
  let stepsGate = null;
  let pipelinesGate = null;
  let saveGate = null;
  let refuseNextSave = false;
  let failNextSteps = false;
  let newStepCounter = 0;

  const displayName = (entry) =>
    (typeof entry.label === 'string' && entry.label.trim() !== '' ? entry.label : entry.name);

  function bpmnFor(id) {
    const tasks = (stepsById[id] || []).map((entry) =>
      '<bpmn:serviceTask name="' + xmlEscape(displayName(entry)) + '"/>').join('');
    return {
      process_key: 'proc_' + id,
      bpmn_xml: '<?xml version="1.0" encoding="UTF-8"?>'
        + '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="def_' + id + '">'
        + '<bpmn:process id="proc_' + id + '" isExecutable="false">' + tasks
        + '</bpmn:process></bpmn:definitions>',
    };
  }

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, body) => route.fulfill({
      status, contentType: 'application/json', body: JSON.stringify(body),
    });

    if (url.pathname === '/api/auth/config') {
      return json(200, { authEnabled: true, authMode: 'development', issuer: '', clientId: '' });
    }
    if (url.pathname === '/api/auth/me') {
      const auth = request.headers()['authorization'] || '';
      if (auth === 'Bearer ' + ADMIN_JWT) {
        return json(200, { authenticated: true, roles: ['admin'], user: { id: 1, username: 'admin', roles: ['admin'] } });
      }
      if (auth === 'Bearer ' + VIEWER_JWT) {
        return json(200, { authenticated: true, roles: ['user'], user: { id: 2, username: 'viewer', roles: ['user'] } });
      }
      return json(200, { authenticated: true, roles: [], user: { id: 3, username: 'guest', roles: [] } });
    }
    if (method === 'GET' && url.pathname === '/api/load-sequences') {
      return json(200, SEQUENCES);
    }
    const bpmnMatch = url.pathname.match(/^\/api\/load-sequences\/([^/]+)\/bpmn$/);
    if (method === 'GET' && bpmnMatch) {
      counts.bpmn += 1;
      return json(200, bpmnFor(decodeURIComponent(bpmnMatch[1])));
    }
    const stepsMatch = url.pathname.match(/^\/api\/load-sequences\/([^/]+)\/steps$/);
    if (method === 'GET' && stepsMatch) {
      counts.steps += 1;
      if (failNextSteps) {
        failNextSteps = false;
        return json(500, { detail: LOAD_MSG });
      }
      if (stepsGate) await stepsGate;
      return json(200, JSON.parse(JSON.stringify(stepsById[decodeURIComponent(stepsMatch[1])] || [])));
    }
    if (method === 'GET' && url.pathname === '/api/pipelines') {
      counts.pipelines += 1;
      if (pipelinesGate) await pipelinesGate;
      return json(200, JSON.parse(JSON.stringify(PIPELINES)));
    }
    if (method === 'PUT' && stepsMatch) {
      let body = {};
      try { body = JSON.parse(request.postData() || '{}'); } catch (_err) { body = {}; }
      writes.push({ method, path: url.pathname, body: JSON.parse(JSON.stringify(body)) });
      if (refuseNextSave) {
        refuseNextSave = false;
        return json(422, { detail: REFUSED_MSG });
      }
      if (saveGate) await saveGate;
      const previous = stepsById[decodeURIComponent(stepsMatch[1])] || [];
      const next = [];
      for (const step of (Array.isArray(body.steps) ? body.steps : [])) {
        if (step && typeof step === 'object' && step.id !== null && step.id !== undefined && step.id !== '') {
          const kept = previous.find((entry) => String(entry.id) === String(step.id));
          if (kept) next.push(JSON.parse(JSON.stringify(kept)));
        } else if (step && typeof step === 'object' && step.pipeline_id !== null && step.pipeline_id !== undefined && step.pipeline_id !== '') {
          const pipeline = PIPELINES.find((entry) => String(entry.id) === String(step.pipeline_id));
          if (pipeline) {
            newStepCounter += 1;
            next.push({
              id: 'step-new-' + newStepCounter, pipeline_id: pipeline.id,
              label: null, name: pipeline.name,
            });
          }
        }
      }
      stepsById[decodeURIComponent(stepsMatch[1])] = next;
      return json(200, JSON.parse(JSON.stringify(next)));
    }
    return json(200, []);
  });

  const container = () => page.locator('[data-testid="sequence-steps"]');
  const editBtn = () => page.locator('[data-testid="sequence-steps-edit"]');
  const card = () => page.locator('[data-testid="sequence-steps-card"]');
  const row = (id) => page.locator(`[data-testid="sequence-row"][data-id="${id}"]`);
  const stepRows = () => page.locator('[data-testid="sequence-steps-row"]');
  const picker = () => page.locator('[data-testid="sequence-steps-picker"]');
  const btnInRow = (index, kind) =>
    stepRows().nth(index).locator(`[data-testid="sequence-steps-${kind}"]`);

  async function stepNames() {
    return page.locator('[data-testid="sequence-steps-name"]').allTextContents();
  }
  async function flowNames() {
    return page.locator('[data-testid="flow-step"]').allTextContents();
  }
  async function activeInfo() {
    return page.evaluate(() => {
      const el = document.activeElement;
      return el ? {
        tag: el.tagName, testid: el.getAttribute('data-testid'),
        ariaLabel: el.getAttribute('aria-label'), text: (el.textContent || '').trim(),
      } : null;
    });
  }
  async function expectNoHorizontalScroll() {
    const metrics = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      body: document.body.scrollWidth - document.body.clientWidth,
    }));
    expect(metrics.doc, 'document must not scroll sideways').toBeLessThanOrEqual(0);
    expect(metrics.body, 'body must not scroll sideways').toBeLessThanOrEqual(0);
  }

  // Admin boot, production way. No editor before a choice.
  await page.goto('/studio.html?panel=sequences#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => page.evaluate(() => typeof Auth !== 'undefined' && Auth.isAdmin())).toBe(true);
  await expect(row('seq-one')).toBeVisible();
  await expect(row('seq-two')).toBeVisible();
  await expect(container()).toBeEmpty();
  await expect(editBtn()).toHaveCount(0);
  expect(counts.steps).toBe(0);
  const layout = await page.evaluate(() => {
    const scripts = Array.from(document.querySelectorAll('script[src]')).map((el) => el.getAttribute('src'));
    const schedule = document.querySelector('[data-testid="sequence-schedule"]');
    const steps = document.querySelector('[data-testid="sequence-steps"]');
    const detail = document.querySelector('[data-testid="sequence-detail"]');
    return {
      stepsBeforeSequences: scripts.indexOf('js/sequence_steps.js') !== -1
        && scripts.indexOf('js/sequence_steps.js') < scripts.indexOf('js/sequences.js'),
      stepsClass: steps ? steps.className : null,
      stepsAfterSchedule: !!(schedule && steps && (schedule.compareDocumentPosition(steps) & Node.DOCUMENT_POSITION_FOLLOWING)),
      stepsBeforeDetail: !!(steps && detail && (steps.compareDocumentPosition(detail) & Node.DOCUMENT_POSITION_FOLLOWING)),
    };
  });
  expect(layout).toEqual({
    stepsBeforeSequences: true, stepsClass: 'seq-steps',
    stepsAfterSchedule: true, stepsBeforeDetail: true,
  });

  // Choosing the first sequence draws its flow and the Edit steps button.
  await row('seq-one').click();
  await expect(editBtn()).toHaveCount(1);
  await expect(editBtn()).toHaveText('Edit steps');
  await expect(editBtn()).toHaveAttribute('data-requires-role', 'admin');
  expect(Math.round(await editBtn().evaluate((el) => el.getBoundingClientRect().height))).toBe(44);
  await expect(flowNames()).resolves.toEqual(['Daily extract', MARKUP_NAME, 'Load']);

  // With both reads held, the card is busy, focused and shows the skeleton.
  let releaseSteps = () => {};
  let releasePipelines = () => {};
  stepsGate = new Promise((resolve) => { releaseSteps = resolve; });
  pipelinesGate = new Promise((resolve) => { releasePipelines = resolve; });
  const stepsBeforeHold = counts.steps;
  const pipelinesBeforeHold = counts.pipelines;
  await editBtn().click();
  await expect.poll(() => counts.steps).toBeGreaterThanOrEqual(stepsBeforeHold + 1);
  await expect.poll(() => counts.pipelines).toBeGreaterThanOrEqual(pipelinesBeforeHold + 1);
  await expect(card()).toHaveCount(1);
  await expect(card()).toHaveAttribute('role', 'group');
  await expect(card()).toHaveAttribute('aria-busy', 'true');
  await expect(card().getByRole('heading', { name: 'Steps', exact: true })).toHaveCount(1);
  const labelledBy = await card().getAttribute('aria-labelledby');
  expect(labelledBy).toBeTruthy();
  expect(await page.locator('#' + labelledBy).textContent()).toBe('Steps');
  await expect(page.locator('[data-testid="sequence-steps-loading"]')).toBeVisible();
  expect((await activeInfo()).testid).toBe('sequence-steps-card');
  // The loading rows take the card's inside: its width less its padding and border.
  const skeletonWidth = await page.evaluate(() => {
    const skel = document.querySelector('[data-testid="sequence-steps-loading"]');
    const cardEl = document.querySelector('[data-testid="sequence-steps-card"]');
    const style = getComputedStyle(cardEl);
    const inside = cardEl.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return { skel: skel.getBoundingClientRect().width, card: inside };
  });
  expect(Math.abs(skeletonWidth.skel - skeletonWidth.card)).toBeLessThanOrEqual(1);
  expect(await stepRows().count()).toBe(0);

  stepsGate = null;
  pipelinesGate = null;
  releaseSteps();
  releasePipelines();

  // The three steps, in order, with their disabled ends and full names.
  await expect(stepRows()).toHaveCount(3);
  await expect(card()).not.toHaveAttribute('aria-busy', 'true');
  await expect(stepNames()).resolves.toEqual(['Daily extract', MARKUP_NAME, 'Load']);
  await expect(page.locator('[data-testid="sequence-steps-card"] img')).toHaveCount(0);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
  // Each row draws its number from a CSS counter, on the row itself or on one of its parts.
  expect(await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="sequence-steps-row"]'))
    .map((row) => [row, ...row.querySelectorAll('*')].some((el) => ['::before', '::after']
      .some((pseudo) => /counter\(/.test(getComputedStyle(el, pseudo).content))))))
    .toEqual([true, true, true]);
  expect(await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="sequence-steps-row"]'))
    .map((el) => /^\d/.test(el.querySelector('[data-testid="sequence-steps-name"]').textContent))))
    .toEqual([false, false, false]);
  await expect(btnInRow(0, 'up')).toBeDisabled();
  await expect(btnInRow(0, 'down')).toBeEnabled();
  await expect(btnInRow(1, 'up')).toBeEnabled();
  await expect(btnInRow(1, 'down')).toBeEnabled();
  await expect(btnInRow(2, 'up')).toBeEnabled();
  await expect(btnInRow(2, 'down')).toBeDisabled();
  await expect(btnInRow(0, 'up')).toHaveText('Up');
  await expect(btnInRow(0, 'up')).toHaveAttribute('aria-label', 'Move Daily extract up');
  await expect(btnInRow(0, 'down')).toHaveAttribute('aria-label', 'Move Daily extract down');
  await expect(btnInRow(0, 'remove')).toHaveAttribute('aria-label', 'Remove Daily extract');
  await expect(btnInRow(1, 'up')).toHaveAttribute('aria-label', 'Move ' + MARKUP_NAME + ' up');
  await expect(btnInRow(1, 'remove')).toHaveAttribute('aria-label', 'Remove ' + MARKUP_NAME);
  await expect(picker()).toBeVisible();
  await expect(page.locator('[data-testid="sequence-steps-card"] label', { hasText: 'Add a pipeline' })).toHaveCount(1);
  await expect(picker().locator('option')).toHaveCount(5);
  expect(await picker().locator('option').evaluateAll((options) =>
    options.map((option) => ({ value: option.value, text: option.textContent })))).toEqual([
    { value: '', text: 'Choose a pipeline' },
    { value: 'pipe-4', text: 'Audit' },
    { value: 'pipe-1', text: 'Extract' },
    { value: 'pipe-3', text: 'Load' },
    { value: 'pipe-2', text: MARKUP_NAME },
  ]);
  // Focus lands on the first pressable button of the list.
  expect(await activeInfo()).toMatchObject({ testid: 'sequence-steps-down', ariaLabel: 'Move Daily extract down' });

  // Every control of the card is 44 px tall.
  const cardControlHeights = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid="sequence-steps-card"] button, [data-testid="sequence-steps-card"] select'))
      .map((el) => el.getBoundingClientRect().height));
  expect(cardControlHeights.length).toBeGreaterThan(0);
  for (const height of cardControlHeights) expect(Math.round(height)).toBe(44);

  // By keyboard, the first step moves down twice.
  await page.keyboard.press('Enter');
  await expect(stepNames()).resolves.toEqual([MARKUP_NAME, 'Daily extract', 'Load']);
  await expect(page.locator('[data-testid="sequence-steps-told"]')).toHaveText('Daily extract is now step 2 of 3.');
  await expect(page.locator('[data-testid="sequence-steps-told"]')).toHaveAttribute('role', 'status');
  expect(await activeInfo()).toMatchObject({ testid: 'sequence-steps-down', ariaLabel: 'Move Daily extract down' });

  // Showing the sequence whose card is open is a no-op: no read,
  // the draft, the order and the focus all stay as they are.
  const stepsBeforeReshow = counts.steps;
  const pipelinesBeforeReshow = counts.pipelines;
  await page.evaluate(() => SequenceSteps.show('seq-one', () => {}));
  expect(counts.steps).toBe(stepsBeforeReshow);
  expect(counts.pipelines).toBe(pipelinesBeforeReshow);
  await expect(stepNames()).resolves.toEqual([MARKUP_NAME, 'Daily extract', 'Load']);
  expect(await activeInfo()).toMatchObject({ testid: 'sequence-steps-down', ariaLabel: 'Move Daily extract down' });

  await page.keyboard.press('Enter');
  await expect(stepNames()).resolves.toEqual([MARKUP_NAME, 'Load', 'Daily extract']);
  await expect(page.locator('[data-testid="sequence-steps-told"]')).toHaveText('Daily extract is now step 3 of 3.');
  // The Down button is now disabled, so focus is on the step's first enabled button.
  expect(await activeInfo()).toMatchObject({ testid: 'sequence-steps-up', ariaLabel: 'Move Daily extract up' });
  await expect(btnInRow(2, 'down')).toBeDisabled();

  // Add without a choice changes nothing and only moves focus to the picker.
  await picker().click();
  await page.locator('[data-testid="sequence-steps-add"]').click();
  await expect(stepNames()).resolves.toEqual([MARKUP_NAME, 'Load', 'Daily extract']);
  expect((await activeInfo()).testid).toBe('sequence-steps-picker');

  // The same pipeline is added twice.
  await picker().selectOption('pipe-4');
  await page.locator('[data-testid="sequence-steps-add"]').click();
  await expect(stepNames()).resolves.toEqual([MARKUP_NAME, 'Load', 'Daily extract', 'Audit']);
  await expect(page.locator('[data-testid="sequence-steps-told"]')).toHaveText('Audit is now step 4 of 4.');
  expect((await activeInfo()).testid).toBe('sequence-steps-picker');
  await picker().selectOption('pipe-4');
  await page.locator('[data-testid="sequence-steps-add"]').click();
  await expect(stepNames()).resolves.toEqual([MARKUP_NAME, 'Load', 'Daily extract', 'Audit', 'Audit']);
  await expect(page.locator('[data-testid="sequence-steps-told"]')).toHaveText('Audit is now step 5 of 5.');
  expect((await activeInfo()).testid).toBe('sequence-steps-picker');

  // A step is removed; focus lands on the Remove of the row that took its place.
  await btnInRow(0, 'remove').click();
  await expect(stepNames()).resolves.toEqual(['Load', 'Daily extract', 'Audit', 'Audit']);
  await expect(page.locator('[data-testid="sequence-steps-told"]')).toHaveText(MARKUP_NAME + ' is removed.');
  expect(await activeInfo()).toMatchObject({ testid: 'sequence-steps-remove', ariaLabel: 'Remove Load' });

  // Nothing was sent so far, and the flow is as it was.
  expect(writes).toEqual([]);
  await expect(flowNames()).resolves.toEqual(['Daily extract', MARKUP_NAME, 'Load']);

  // A refused save keeps the draft, shows the message as text, and restores the buttons.
  refuseNextSave = true;
  await page.locator('[data-testid="sequence-steps-save"]').click();
  await expect(page.locator('[data-testid="sequence-steps-refused"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="sequence-steps-refused"]')).toHaveText('Could not save the steps. ' + REFUSED_MSG);
  await expect(page.locator('[data-testid="sequence-steps-refused"]')).toHaveAttribute('role', 'alert');
  await expect(page.locator('[data-testid="sequence-steps-card"] img')).toHaveCount(0);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
  await expect(stepNames()).resolves.toEqual(['Load', 'Daily extract', 'Audit', 'Audit']);
  expect((await activeInfo()).testid).toBe('sequence-steps-save');
  await expect(btnInRow(0, 'up')).toBeDisabled();
  await expect(btnInRow(3, 'down')).toBeDisabled();
  await expect(page.locator('[data-testid="sequence-steps-save"]')).toBeEnabled();
  expect(writes).toHaveLength(1);

  // A held save pressed twice sends one request with the whole list.
  let releaseSave = () => {};
  saveGate = new Promise((resolve) => { releaseSave = resolve; });
  await page.locator('[data-testid="sequence-steps-save"]').click();
  await expect.poll(() => writes.length).toBe(2);
  const saveDisabled = await page.evaluate(() => Array.from(
    document.querySelectorAll('[data-testid="sequence-steps-card"] button')).map((el) => el.disabled));
  expect(saveDisabled.length).toBeGreaterThan(0);
  expect(saveDisabled.every(Boolean)).toBe(true);
  await page.evaluate(() => {
    const save = document.querySelector('[data-testid="sequence-steps-save"]');
    if (save) save.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await page.waitForTimeout(100);
  expect(writes).toHaveLength(2);
  saveGate = null;
  releaseSave();
  await expect(card()).toHaveCount(0);
  await expect(editBtn()).toHaveCount(1);
  expect((await activeInfo()).testid).toBe('sequence-steps-edit');
  expect(writes[1].method).toBe('PUT');
  expect(writes[1].path).toBe('/api/load-sequences/seq-one/steps');
  expect(writes[1].body).toEqual({
    steps: [
      { id: 'step-3' }, { id: 'step-1' },
      { pipeline_id: 'pipe-4' }, { pipeline_id: 'pipe-4' },
    ],
  });
  // The flow is read again, from the saved steps.
  await expect(flowNames()).resolves.toEqual(['Load', 'Daily extract', 'Audit', 'Audit']);

  // Cancel drops the draft.
  await editBtn().click();
  await expect(stepRows()).toHaveCount(4);
  await expect(stepNames()).resolves.toEqual(['Load', 'Daily extract', 'Audit', 'Audit']);
  await btnInRow(0, 'down').click();
  await expect(stepNames()).resolves.toEqual(['Daily extract', 'Load', 'Audit', 'Audit']);
  await page.locator('[data-testid="sequence-steps-cancel"]').click();
  await expect(card()).toHaveCount(0);
  expect((await activeInfo()).testid).toBe('sequence-steps-edit');
  expect(writes).toHaveLength(2);
  await editBtn().click();
  await expect(stepRows()).toHaveCount(4);
  await expect(stepNames()).resolves.toEqual(['Load', 'Daily extract', 'Audit', 'Audit']);
  await page.locator('[data-testid="sequence-steps-cancel"]').click();

  // Choosing the other sequence closes the card; it has no steps.
  await row('seq-two').click();
  await expect(card()).toHaveCount(0);
  await expect(editBtn()).toHaveCount(1);
  await editBtn().click();
  await expect(page.locator('[data-testid="sequence-steps-empty"]')).toHaveText('No steps yet. Add the first pipeline.');
  expect((await activeInfo()).testid).toBe('sequence-steps-picker');

  // That one takes its first step and loses it again by Cancel.
  await picker().selectOption('pipe-1');
  await page.locator('[data-testid="sequence-steps-add"]').click();
  await expect(stepNames()).resolves.toEqual(['Extract']);
  await page.locator('[data-testid="sequence-steps-cancel"]').click();
  await editBtn().click();
  await expect(page.locator('[data-testid="sequence-steps-empty"]')).toBeVisible();

  // And choosing another sequence drops a fresh draft too.
  await picker().selectOption('pipe-1');
  await page.locator('[data-testid="sequence-steps-add"]').click();
  await expect(stepRows()).toHaveCount(1);
  await row('seq-one').click();
  await expect(card()).toHaveCount(0);
  await row('seq-two').click();
  await editBtn().click();
  await expect(page.locator('[data-testid="sequence-steps-empty"]')).toBeVisible();
  await page.locator('[data-testid="sequence-steps-cancel"]').click();

  // A failed read shows its message as text, and Retry reads again.
  failNextSteps = true;
  await editBtn().click();
  await expect(page.locator('[data-testid="sequence-steps-error"]')).toHaveText('Could not load the steps.');
  await expect(page.locator('[data-testid="sequence-steps-error-message"]')).toHaveText(LOAD_MSG);
  await expect(page.locator('[data-testid="sequence-steps-retry"]')).toHaveCount(1);
  await expect(card()).not.toHaveAttribute('aria-busy', 'true');
  expect(Math.round(await page.locator('[data-testid="sequence-steps-retry"]').evaluate((el) => el.getBoundingClientRect().height))).toBe(44);
  await expect(page.locator('[data-testid="sequence-steps-card"] img')).toHaveCount(0);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
  await page.locator('[data-testid="sequence-steps-retry"]').click();
  await expect(page.locator('[data-testid="sequence-steps-empty"]')).toBeVisible();
  await expect(page.locator('[data-testid="sequence-steps-error"]')).toHaveCount(0);

  // At 375 px the page does not scroll sideways, card open.
  await page.setViewportSize({ width: 375, height: 667 });
  await row('seq-one').click();
  await editBtn().click();
  await expect(stepRows()).toHaveCount(4);
  await expectNoHorizontalScroll();
  await page.locator('[data-testid="sequence-steps-cancel"]').click();
  await page.setViewportSize({ width: 1280, height: 720 });

  // A hash-only URL change would not reload the document: leave it
  // first, then boot it the production way for the non-admin.
  await page.goto('/studio.html');
  await page.goto('/studio.html?panel=sequences#access_token=' + encodeURIComponent(VIEWER_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => page.evaluate(() => typeof Auth !== 'undefined' && Auth.isAdmin())).toBe(false);
  await expect(row('seq-one')).toBeVisible();
  await expect(row('seq-two')).toBeVisible();
  const stepsBeforeViewer = counts.steps;
  const pipelinesBeforeViewer = counts.pipelines;
  await row('seq-one').click();
  await expect(flowNames()).resolves.toEqual(['Load', 'Daily extract', 'Audit', 'Audit']);
  await expect(container()).toBeEmpty();
  await expect(editBtn()).toHaveCount(0);
  expect(counts.steps).toBe(stepsBeforeViewer);
  expect(counts.pipelines).toBe(pipelinesBeforeViewer);

  expect(pageErrors).toEqual([]);
});
