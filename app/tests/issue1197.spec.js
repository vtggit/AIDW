'use strict';

// Proof for issue #1197 — the Ingestion tool's "Load a dataset" form
// for admins: the head button opens a card that reads the datasets,
// pipelines and sources, offers the datasets no pipeline loads yet
// grouped by source, and creates a pipeline whose row is then chosen
// and run.  The API is mocked through one page.route('**/api/**')
// that records every write.  The test signs in as an admin at
// 1280 x 720, in order: the button opens the card by keyboard while
// the reads are held (busy, skeleton, focus on the card, button
// hidden, head lines in place); once released, the picker has the
// focus and offers the five unloaded datasets in their groups and
// order, with the desktop layout holding also after an empty save
// that sends nothing; the name follows a choice, a typed name stays,
// and an emptied one follows again; a refused save keeps the form as
// it was; a held save disables both buttons and sends nothing more
// on Enter or a second press, and once released there is exactly one
// create and one first run for the new row, which is chosen, focused
// and finished; the dataset is offered no longer; a failed read
// shows its note and Retry brings the form; Cancel gives the focus
// back; both nothing-to-load lines show; at 375 x 812 the card is
// one column with no sideways scroll; and a user without the admin
// role, after a full reload, has neither the button nor the card
// while the head's two lines stay in place.  No page error is raised.

const { test, expect } = require('@playwright/test');

test.setTimeout(90 * 1000);

const BOOT_STATE = 'ca-boot';
const ADMIN_JWT = 'ca-boot-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca-boot-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

const SOURCES = [
  { id: 'src-beta', name: 'Beta Source', endpoint: 'https://beta.example/odata', created_at: '2026-09-01T00:00:00', updated_at: '2026-09-01T00:00:00' },
  { id: 'src-alpha', name: 'Alpha Source', endpoint: 'https://alpha.example/odata', created_at: '2026-09-01T00:00:00', updated_at: '2026-09-01T00:00:00' },
];

const MARKUP_NAME = 'A <b>Markup</b>';

const DATASETS = [
  { id: 'ds-beta-orders', name: 'Orders', source_id: 'src-beta', object_type: 'table', created_at: '2026-09-01T00:00:00', updated_at: '2026-09-01T00:00:00' },
  { id: 'ds-alpha-orders', name: 'Orders', source_id: 'src-alpha', object_type: 'table', created_at: '2026-09-01T00:00:00', updated_at: '2026-09-01T00:00:00' },
  { id: 'ds-markup', name: MARKUP_NAME, source_id: 'src-alpha', object_type: 'table', created_at: '2026-09-01T00:00:00', updated_at: '2026-09-01T00:00:00' },
  { id: 'ds-beta-customers', name: 'Customers', source_id: 'src-beta', object_type: 'table', created_at: '2026-09-01T00:00:00', updated_at: '2026-09-01T00:00:00' },
  { id: 'ds-other', name: 'Zulu Other', source_id: 'src-missing', object_type: 'table', created_at: '2026-09-01T00:00:00', updated_at: '2026-09-01T00:00:00' },
  { id: 'ds-used', name: 'Used Dataset', source_id: 'src-alpha', object_type: 'table', created_at: '2026-09-01T00:00:00', updated_at: '2026-09-01T00:00:00' },
];

const NEW_PIPELINE_ID = 'p-new-1197';
const NEW_RUN_ID = 'run-new-1197';
const REFUSAL_MESSAGE = '<b>Refused</b> name is taken.';

function makePipelines() {
  const pipelines = [];
  for (let i = 1; i <= 25; i++) {
    pipelines.push({
      id: 'p-1197-' + i,
      name: 'Pipeline ' + i,
      dataset_id: i === 1 ? 'ds-used' : 'ds-none-' + i,
      cdc_pattern: 'orders.*',
      schedule: '0 * * * *',
      is_enabled: true,
      created_at: '2026-09-01T00:00:00',
      updated_at: '2026-09-01T00:00:00',
    });
  }
  return pipelines;
}

test('issue1197 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];
  const writes = [];

  let sourcesState = JSON.parse(JSON.stringify(SOURCES));
  let datasetsState = JSON.parse(JSON.stringify(DATASETS));
  let pipelinesState = makePipelines();
  let runsState = [];

  let holdingLoadReads = false;
  let loadGate = null;
  let releaseLoadGate = null;
  const startHoldingLoadReads = () => {
    holdingLoadReads = true;
    loadGate = new Promise((resolve) => { releaseLoadGate = resolve; });
  };
  const releaseLoadReads = () => {
    holdingLoadReads = false;
    if (releaseLoadGate) releaseLoadGate();
  };

  let failNextDatasets = false;
  let refusingCreate = false;
  let holdingCreate = false;
  let createGate = null;
  let releaseCreateGate = null;
  const startHoldingCreate = () => {
    holdingCreate = true;
    createGate = new Promise((resolve) => { releaseCreateGate = resolve; });
  };
  const releaseCreate = () => {
    holdingCreate = false;
    if (releaseCreateGate) releaseCreateGate();
  };

  const signIn = async (token) => {
    await page.goto('/');
    await page.goto('/studio.html?panel=ingestion#access_token=' + encodeURIComponent(token) + '&state=' + BOOT_STATE);
    await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in')
      .toContain('Bearer ' + token);
  };

  await page.route('**/api/**', async (route, request) => {
    const url = new URL(request.url());
    const auth = request.headers()['authorization'];
    const method = request.method();
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      meAuthorizations.push(auth);
      return auth === 'Bearer ' + expectedToken
        ? json(200, meBody)
        : json(401, { detail: 'Not authenticated' });
    }
    if (auth !== 'Bearer ' + expectedToken) return json(401, { detail: 'Not authenticated' });

    if (method !== 'GET') {
      let body = null;
      try {
        body = request.postDataJSON();
      } catch (e) {
        try { body = JSON.parse(request.postData() || 'null'); } catch (_) { body = null; }
      }
      writes.push({ method, pathname: url.pathname, body });
    }

    const holdLoad = async () => {
      if (holdingLoadReads && loadGate) await loadGate;
    };

    if (url.pathname === '/api/sources' && method === 'GET') {
      await holdLoad();
      return json(200, sourcesState);
    }
    if (url.pathname === '/api/datasets' && method === 'GET') {
      await holdLoad();
      if (failNextDatasets) {
        failNextDatasets = false;
        return json(500, { detail: 'Datasets are unavailable.' });
      }
      return json(200, datasetsState);
    }
    if (url.pathname === '/api/pipelines' && method === 'GET') {
      await holdLoad();
      return json(200, pipelinesState);
    }
    if (url.pathname === '/api/pipelines' && method === 'POST') {
      if (refusingCreate) return json(422, { detail: REFUSAL_MESSAGE });
      if (holdingCreate && createGate) await createGate;
      const created = {
        id: NEW_PIPELINE_ID,
        name: (writes[writes.length - 1] && writes[writes.length - 1].body && writes[writes.length - 1].body.name) || '',
        dataset_id: (writes[writes.length - 1] && writes[writes.length - 1].body && writes[writes.length - 1].body.dataset_id) || null,
        cdc_pattern: 'customers.*',
        schedule: '0 * * * *',
        is_enabled: true,
        created_at: '2026-09-01T00:00:00',
        updated_at: '2026-09-01T00:00:00',
      };
      pipelinesState = pipelinesState.filter((p) => String(p.id) !== String(created.id));
      pipelinesState.push(created);
      return json(201, created);
    }
    const runNow = url.pathname.match(/^\/api\/pipelines\/([^/]+)\/runs$/);
    if (runNow && method === 'POST') {
      const pipelineId = decodeURIComponent(runNow[1]);
      const run = {
        id: NEW_RUN_ID,
        pipeline_id: pipelineId,
        name: 'Load dataset run',
        status: 'succeeded',
        trigger: 'manual',
        started_at: '2026-11-01T02:00:00',
        finished_at: '2026-11-01T02:01:00',
        rows_read: 10,
        rows_written: 10,
        rows_suppressed: 0,
        error_detail: null,
      };
      runsState = runsState.filter((r) => String(r.pipeline_id) !== String(pipelineId));
      runsState.push(run);
      return json(201, run);
    }
    if (url.pathname === '/api/runs' && method === 'GET') return json(200, runsState);
    return json(200, []);
  });

  const openButton = page.locator('[data-testid="ingestion-load-open"]');
  const card = page.locator('[data-testid="ingestion-load"]');
  const picker = page.locator('[data-testid="ingestion-load-dataset"]');
  const nameInput = page.locator('[data-testid="ingestion-load-name"]');
  const saveButton = page.locator('[data-testid="ingestion-load-save"]');
  const cancelButton = page.locator('[data-testid="ingestion-load-cancel"]');

  const headLines = async () => page.evaluate(() => {
    const head = document.querySelector('[data-panel="ingestion"] .wh-panel-head');
    const h = head.querySelector('h2').getBoundingClientRect();
    const p = head.querySelector('p.wh-sub').getBoundingClientRect();
    return { hLeft: h.left, hBottom: h.bottom, pLeft: p.left, pTop: p.top, headRight: head.getBoundingClientRect().right };
  });
  const expectHeadLinesInPlace = async (label) => {
    const lines = await headLines();
    expect(Math.abs(lines.hLeft - lines.pLeft), label + ': heading and line share the left edge').toBeLessThanOrEqual(1);
    expect(lines.hBottom, label + ': heading is above the line').toBeLessThanOrEqual(lines.pTop + 1);
  };
  const rowBoxes = async () => page.evaluate(() => {
    const box = (testid) => {
      const el = document.querySelector('[data-testid="' + testid + '"]');
      const r = el.getBoundingClientRect();
      return { top: r.top, left: r.left, width: r.width, height: r.height };
    };
    return {
      picker: box('ingestion-load-dataset'),
      name: box('ingestion-load-name'),
      save: box('ingestion-load-save'),
      cancel: box('ingestion-load-cancel'),
    };
  });
  const expectRowLayout = async (label) => {
    const boxes = await rowBoxes();
    expect(boxes.picker.height, label + ': picker is 44 px tall').toBeCloseTo(44, 0);
    expect(boxes.name.height, label + ': name is 44 px tall').toBeCloseTo(44, 0);
    expect(boxes.save.height, label + ': Load is 44 px tall').toBeCloseTo(44, 0);
    expect(boxes.cancel.height, label + ': Cancel is 44 px tall').toBeCloseTo(44, 0);
    expect(boxes.picker.top, label + ': picker and name share a top').toBeCloseTo(boxes.name.top, 0);
    expect(boxes.save.top, label + ': Load stands beside the fields').toBeCloseTo(boxes.picker.top, 0);
    expect(boxes.cancel.top, label + ': Cancel stands beside the fields').toBeCloseTo(boxes.picker.top, 0);
    return boxes;
  };

  // ------------------------------------------------------------------
  // An admin at 1280 x 720: the button opens the card by keyboard
  // while the reads are held.
  // ------------------------------------------------------------------
  await signIn(ADMIN_JWT);
  await expect(openButton, 'the Load a dataset button').toBeVisible();
  await expect(page.locator('[data-testid="ingestion-pipeline-row"]'), 'the initial table').toHaveCount(25);

  const buttonBox = await openButton.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { right: r.right, height: r.height };
  });
  expect(buttonBox.height, 'the button is 44 px tall').toBeCloseTo(44, 0);
  const linesBefore = await headLines();
  const headPaddingRight = await page.evaluate(() => parseFloat(getComputedStyle(
    document.querySelector('[data-panel="ingestion"] .wh-panel-head')
  ).paddingRight) || 0);
  expect(Math.abs(buttonBox.right - (linesBefore.headRight - headPaddingRight)), 'the button stands at the right end of the head').toBeLessThanOrEqual(2);

  startHoldingLoadReads();
  await openButton.focus();
  await page.keyboard.press('Enter');

  await expect(card, 'the card opens').toBeVisible();
  await expect(card, 'the card is busy while the reads are held').toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('[data-testid="ingestion-load-loading"]'), 'the skeleton shows').toBeVisible();
  const skelWidths = await page.evaluate(() => {
    const list = document.querySelector('[data-testid="ingestion-load-loading"]');
    const listRect = list.getBoundingClientRect();
    return Array.from(list.querySelectorAll('.wh-skel')).map((bar) => bar.getBoundingClientRect().width - listRect.width);
  });
  for (const diff of skelWidths) expect(Math.abs(diff), 'each skeleton bar takes the card width').toBeLessThanOrEqual(1);
  await expect(card, 'the card takes the focus').toBeFocused();
  await expect(openButton, 'the button hides while the card is there').toBeHidden();
  await expect(card.locator('h3'), 'the card heading').toHaveText('Load a dataset');
  await expectHeadLinesInPlace('while the card is open');
  const cancelInLoading = await page.locator('[data-testid="ingestion-load-cancel"]').isVisible();
  expect(cancelInLoading, 'a Cancel button shows while loading').toBe(true);

  releaseLoadReads();
  await expect(picker, 'the picker has the focus once the form appears').toBeFocused();
  await expect(card, 'the busy mark is gone').not.toHaveAttribute('aria-busy', 'true');

  const pickerStructure = await page.evaluate(() => {
    const select = document.querySelector('[data-testid="ingestion-load-dataset"]');
    return Array.from(select.children).map((child) => {
      if (child.tagName === 'OPTGROUP') {
        return {
          label: child.label,
          options: Array.from(child.children).map((o) => ({ value: o.value, text: o.textContent })),
        };
      }
      return { value: child.value, text: child.textContent };
    });
  });
  expect(pickerStructure, 'exactly the five unloaded datasets, in groups and order').toEqual([
    { value: '', text: 'Choose a dataset' },
    {
      label: 'Alpha Source',
      options: [
        { value: 'ds-markup', text: MARKUP_NAME },
        { value: 'ds-alpha-orders', text: 'Orders' },
      ],
    },
    {
      label: 'Beta Source',
      options: [
        { value: 'ds-beta-customers', text: 'Customers' },
        { value: 'ds-beta-orders', text: 'Orders' },
      ],
    },
    { label: 'Other', options: [{ value: 'ds-other', text: 'Zulu Other' }] },
  ]);
  await expect(page.locator('[data-testid="ingestion-load-dataset-error"]'), 'no dataset error yet').toBeHidden();
  await expect(nameInput, 'the name input').toHaveAttribute('maxlength', '255');

  const labelLineHeights = await page.evaluate(() => Array.from(
    document.querySelectorAll('.ingestion-load-field > label')
  ).map((el) => getComputedStyle(el).lineHeight));
  expect(labelLineHeights, 'the labels take line-height 1.5').toEqual(['21px', '21px']);

  const layoutBeforeErrors = await expectRowLayout('before any error line');
  const formWidth = await page.evaluate(() => {
    const form = document.querySelector('[data-testid="ingestion-load-form"]');
    const cardEl = document.querySelector('[data-testid="ingestion-load"]');
    const f = form.getBoundingClientRect();
    const c = cardEl.getBoundingClientRect();
    return { formLeft: f.left, cardLeft: c.left, formWidth: f.width, cardWidth: c.width };
  });
  expect(Math.abs(formWidth.formLeft - formWidth.cardLeft - 16), 'the form stands at the card left edge').toBeLessThanOrEqual(2);
  expect(Math.abs(formWidth.formWidth - (formWidth.cardWidth - 32)), 'the form takes the card width').toBeLessThanOrEqual(2);

  const noScroll = await page.evaluate(() => ({
    docHeight: document.documentElement.scrollHeight,
    innerHeight: window.innerHeight,
    scrollHeight: document.querySelector('.aidw-scroll').scrollHeight,
    clientHeight: document.querySelector('.aidw-scroll').clientHeight,
    tableHeight: document.querySelector('#ingestion-pipeline-table-wrap').getBoundingClientRect().height,
  }));
  expect(noScroll.docHeight, 'the page does not scroll').toBeLessThanOrEqual(noScroll.innerHeight + 1);
  expect(noScroll.scrollHeight, 'the main region does not scroll').toBeLessThanOrEqual(noScroll.clientHeight + 1);
  expect(noScroll.tableHeight, 'the pipeline table keeps room for rows').toBeGreaterThan(100);

  // An empty save sends nothing, marks both fields, focuses the first,
  // and moves none of the row.
  const writesBeforeEmpty = writes.length;
  await saveButton.click();
  expect(writes.length, 'an empty save sends nothing').toBe(writesBeforeEmpty);
  await expect(page.locator('[data-testid="ingestion-load-dataset-error"]')).toHaveText('Choose a dataset.');
  await expect(page.locator('[data-testid="ingestion-load-name-error"]')).toHaveText('Name is required.');
  await expect(picker).toHaveAttribute('aria-invalid', 'true');
  await expect(picker).toHaveAttribute('aria-describedby', 'ingestion-load-dataset-error');
  await expect(nameInput).toHaveAttribute('aria-invalid', 'true');
  await expect(nameInput).toHaveAttribute('aria-describedby', 'ingestion-load-name-error');
  await expect(picker, 'the first invalid field takes the focus').toBeFocused();
  const errorLineHeight = await page.evaluate(() => getComputedStyle(
    document.querySelector('[data-testid="ingestion-load-dataset-error"]')
  ).lineHeight);
  expect(errorLineHeight, 'the error line takes line-height 1.5').toBe('21px');
  const layoutWithErrors = await expectRowLayout('with both error lines shown');
  expect(layoutWithErrors.picker.top, 'the error lines move no field').toBeCloseTo(layoutBeforeErrors.picker.top, 0);
  expect(layoutWithErrors.save.top, 'the error lines move no button').toBeCloseTo(layoutBeforeErrors.save.top, 0);

  // The name follows a choice, a typed name stays, an emptied one
  // follows again.
  await picker.selectOption('ds-markup');
  await expect(nameInput).toHaveValue(MARKUP_NAME);
  await expect(picker).not.toHaveAttribute('aria-invalid');
  await picker.selectOption('ds-alpha-orders');
  await expect(nameInput).toHaveValue('Orders');
  await nameInput.fill('My typed name');
  await picker.selectOption('ds-beta-orders');
  await expect(nameInput).toHaveValue('My typed name');
  await nameInput.fill('');
  await picker.selectOption('ds-beta-customers');
  await expect(nameInput).toHaveValue('Customers');

  // A refused save keeps the form as it was.
  await nameInput.fill('Refused Customers');
  refusingCreate = true;
  const writesBeforeRefusal = writes.length;
  await saveButton.click();
  await expect(page.locator('[data-testid="ingestion-load-error"]'), 'the refusal shows').toBeVisible();
  await expect(page.locator('[data-testid="ingestion-load-error"]')).toHaveAttribute('role', 'alert');
  await expect(page.locator('[data-testid="ingestion-load-error"]')).toHaveText(REFUSAL_MESSAGE);
  expect(await page.locator('[data-testid="ingestion-load-error"] b').count(), 'the refusal message is text, not markup').toBe(0);
  expect(writes.length, 'the refused save sent one write').toBe(writesBeforeRefusal + 1);
  await expect(card, 'the card stays after a refusal').toBeVisible();
  await expect(picker).toHaveValue('ds-beta-customers');
  await expect(nameInput).toHaveValue('Refused Customers');
  await expect(saveButton, 'the focus is given back to Load').toBeFocused();
  refusingCreate = false;

  // A held save: both buttons off, Enter and a second press send
  // nothing more; once released, one create and one first run.
  await nameInput.fill('  Customers Load  ');
  startHoldingCreate();
  const writesBeforeHeld = writes.length;
  await saveButton.click();
  await expect(saveButton, 'Load is disabled while the save is out').toBeDisabled();
  await expect(cancelButton, 'Cancel is disabled while the save is out').toBeDisabled();
  await nameInput.focus();
  await page.keyboard.press('Enter');
  await page.evaluate(() => document.querySelector('[data-testid="ingestion-load-form"]').requestSubmit());
  await page.waitForTimeout(250);
  expect(writes.length, 'no second save is sent while one is out').toBe(writesBeforeHeld + 1);
  releaseCreate();
  await expect(card, 'the card goes once the save answers').toHaveCount(0);
  await expect(openButton, 'the button is back').toBeVisible();
  await expect.poll(() => writes.length, 'the first run follows the create')
    .toBe(writesBeforeHeld + 2);

  const heldWrites = writes.slice(writesBeforeHeld);
  expect(heldWrites, 'exactly one create and one first run, in order').toEqual([
    {
      method: 'POST',
      pathname: '/api/pipelines',
      body: { name: 'Customers Load', dataset_id: 'ds-beta-customers', is_enabled: true },
    },
    { method: 'POST', pathname: '/api/pipelines/' + NEW_PIPELINE_ID + '/runs', body: null },
  ]);

  const newRow = page.locator('[data-testid="ingestion-pipeline-row"][data-id="' + NEW_PIPELINE_ID + '"]');
  await expect(newRow, 'the new row appears').toBeVisible();
  await expect(newRow).toHaveAttribute('data-selected', 'true');
  await expect(newRow).toHaveAttribute('aria-selected', 'true');
  await expect(newRow).toHaveAttribute('aria-current', 'true');
  await expect(newRow, 'the new row has the focus').toBeFocused();
  await expect(newRow.locator('[data-testid="ingestion-run-now-status"]')).toHaveText('Run finished: succeeded');
  const runRows = page.locator('[data-testid="ingestion-runs"] [data-testid="ingestion-run-row"]');
  await expect(runRows, 'the run is listed').toHaveCount(1);
  await expect(page.locator('[data-testid="ingestion-runs"] [data-testid="ingestion-run-status"]')).toHaveText('succeeded');

  // The dataset is offered no longer.
  await openButton.click();
  await expect(picker, 'the picker has the focus again').toBeFocused();
  const offeredValues = await page.evaluate(() => Array.from(
    document.querySelectorAll('[data-testid="ingestion-load-dataset"] option')
  ).map((o) => o.value));
  expect(offeredValues, 'the loaded dataset is offered no longer').toEqual([
    '', 'ds-markup', 'ds-alpha-orders', 'ds-beta-orders', 'ds-other',
  ]);

  // A failed read shows its note; Retry brings the form.
  await cancelButton.click();
  await expect(card).toHaveCount(0);
  failNextDatasets = true;
  await openButton.click();
  await expect(page.locator('[data-testid="ingestion-load-lists-load-error"]'), 'the failed read shows its note').toBeVisible();
  await expect(page.locator('[data-testid="ingestion-load-lists-error"]')).toHaveText('Could not load the datasets.');
  await expect(page.locator('[data-testid="ingestion-load-lists-error-message"]')).toHaveText('Datasets are unavailable.');
  await expect(card, 'the busy mark is gone after the failed read').not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('[data-testid="ingestion-load-lists-retry"]'), 'the note has a Retry').toBeVisible();
  await page.locator('[data-testid="ingestion-load-lists-retry"]').click();
  await expect(picker, 'Retry brings the form').toBeFocused();

  // Cancel gives the focus back.
  await cancelButton.click();
  await expect(card).toHaveCount(0);
  await expect(openButton, 'Cancel gives the focus back').toBeFocused();

  // The two nothing-to-load lines.
  datasetsState = [];
  await openButton.click();
  await expect(page.locator('[data-testid="ingestion-load-nothing"]')).toHaveText(
    'There are no datasets yet. Add a source on Data sources; its datasets can be loaded here.'
  );
  await expect(picker, 'no form without datasets').toHaveCount(0);
  await expect(page.locator('[data-testid="ingestion-load-close"]'), 'a Close button shows').toBeVisible();
  await page.locator('[data-testid="ingestion-load-close"]').click();
  await expect(card).toHaveCount(0);
  await expect(openButton, 'Close gives the focus back').toBeFocused();

  datasetsState = JSON.parse(JSON.stringify(DATASETS));
  for (const dataset of DATASETS) {
    pipelinesState.push({
      id: 'p-covered-' + dataset.id,
      name: 'Covered ' + dataset.id,
      dataset_id: dataset.id,
      cdc_pattern: 'orders.*',
      schedule: '0 * * * *',
      is_enabled: true,
      created_at: '2026-09-01T00:00:00',
      updated_at: '2026-09-01T00:00:00',
    });
  }
  await openButton.click();
  await expect(page.locator('[data-testid="ingestion-load-nothing"]')).toHaveText(
    'Every dataset has a pipeline already. Run now in its row loads it again.'
  );
  await expect(picker, 'no form when every dataset has a pipeline').toHaveCount(0);
  await page.locator('[data-testid="ingestion-load-close"]').click();
  await expect(card).toHaveCount(0);

  // At 375 x 812 the card is one column and the page does not scroll
  // sideways.
  await page.setViewportSize({ width: 375, height: 812 });
  pipelinesState = makePipelines();
  await openButton.click();
  await expect(picker, 'the picker has the focus on a narrow screen').toBeFocused();
  const narrowBoxes = await rowBoxes();
  expect(narrowBoxes.name.top, 'the name stands below the picker').toBeGreaterThan(narrowBoxes.picker.top);
  expect(narrowBoxes.save.top, 'Load stands below the name').toBeGreaterThan(narrowBoxes.name.top);
  expect(narrowBoxes.cancel.top, 'Cancel stands below Load').toBeGreaterThan(narrowBoxes.save.top);
  expect(Math.abs(narrowBoxes.picker.left - narrowBoxes.name.left), 'the column shares a left edge').toBeLessThanOrEqual(1);
  expect(Math.abs(narrowBoxes.picker.left - narrowBoxes.save.left), 'the buttons share the column').toBeLessThanOrEqual(1);
  const sideways = await page.evaluate(() => ({
    docWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(sideways.docWidth, 'the page does not scroll sideways').toBeLessThanOrEqual(sideways.innerWidth + 1);
  expect(sideways.bodyWidth, 'the body does not scroll sideways').toBeLessThanOrEqual(sideways.innerWidth + 1);
  await cancelButton.click();
  await page.setViewportSize({ width: 1280, height: 720 });

  // A user without the admin role, after a full reload: neither the
  // button nor the card, and the head's two lines in their place.
  expectedToken = USER_JWT;
  meBody = USER_ME;
  await signIn(USER_JWT);
  await expect(page.locator('[data-testid="ingestion-pipeline-row"]').first(), 'the page still renders for the user').toBeVisible();
  await expect(openButton, 'no Load a dataset button for the user').toHaveCount(0);
  await expect(card, 'no card for the user').toHaveCount(0);
  await expect(page.locator('[data-requires-role="admin"]'), 'no admin-only controls for the user').toHaveCount(0);
  await expectHeadLinesInPlace('for a user without the admin role');

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
