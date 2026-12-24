'use strict';

// Proof for issue #1042 — the run history's empty list holds the
// shared empty state.  A chosen sequence with no runs puts, in place
// of the line, one element of class "wh-empty-state" (data-testid
// "runs-empty", as before) on the page: the h3.wh-empty-state-title
// "No runs yet"; the p.wh-empty-state-copy's one sentence, "Each run
// of this sequence appears here, whether an admin presses Execute or
// its schedule starts it."; and nothing to press.  An admin still has
// Execute right below it, which a press of replaces the empty state
// with the run's row.  The tool's stylesheet no longer names the
// empty list, so the shared style alone styles it.  The "Run history"
// heading, the prompt before a sequence is chosen, the error note
// with its Retry and the skeleton rows do not change.
//
// Three more passes hold the block to its contract under a hostile
// or interleaved answer: the sequence chosen again with its runs
// read held in the route, and Execute pressed before the held read
// answers — the read's list predates the pressed run, so it draws
// nothing of it; a start that answers the run's steps as a string —
// the block treats the payload as no steps, not one row per
// character of it; and a create that answers with no run — the
// press stops with the failed-press line, the button comes on again,
// and the block keeps the run it shows.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, /api/auth/me answering for an admin, then for a user without
// the admin role; the sequences read (/api/load-sequences) with one
// sequence, and its process definition
// (/api/load-sequences/seq-1/bpmn) with one step; the run's create,
// and its execute, which answers with one finished run and its step;
// [] for any other read, so the sequence has no runs.  The test signs
// in through #access_token= in the URL, at /studio.html?panel=sequences
// (1440x900), and in order: an admin chooses the sequence — the empty
// state has its heading and its sentence, each centred in the region
// within 2 px, and nothing to press, and Execute is visible below it.
// Execute is pressed — the run's row replaces the empty state.  A
// user without the admin role chooses it, after a fresh sign-in,
// booted the production way — the token in the URL hash answering the
// tab's pending-login state, with /api/auth/config and /api/auth/me
// mocked for that user — the same empty state and nothing to press,
// and no Execute, the admin-only controls absent while the page still
// renders.  No page error is raised.
//
// "Centred in the region within 2 px" means horizontal (X) centring
// only, matching the sibling specs: the heading and the sentence are
// checked on the horizontal centre of their text (a range over the
// element's text, not the element's block box, which can span the
// region's width and so read "centred" even when the text is not)
// against the region's; vertical centring is not asserted.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts them only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1042-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1042-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

const EMPTY_COPY =
  'Each run of this sequence appears here, whether an admin presses Execute or its schedule starts it.';

// The one load sequence: its run history has no runs — the runs read
// falls to [] for any other read.
const SEQUENCE_ID = 'seq-1';
const SEQUENCES = [{ id: SEQUENCE_ID, name: 'Nightly load', description: 'nightly load' }];

// The sequence's process definition: one step.
const FLOW = {
  process_key: 'proc_1042',
  bpmn_xml:
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="def_1042">' +
    '<bpmn:process id="proc_1042">' +
    '<bpmn:serviceTask name="Extract"/>' +
    '</bpmn:process>' +
    '</bpmn:definitions>',
};

// The run's create answers 201 with it: pending, nothing recorded.
const RUN_ID = 'run-1042-1';
const CREATED_RUN = {
  id: RUN_ID,
  name: 'run-1042-1',
  sequence_id: SEQUENCE_ID,
  status: 'pending',
  started_at: null,
  finished_at: null,
  created_at: '2026-12-11T09:00:00+00:00',
  updated_at: '2026-12-11T09:00:00+00:00',
};

// The run's execute answers with one finished run and its step.
const FINISHED_RUN = {
  id: RUN_ID,
  name: 'run-1042-1',
  sequence_id: SEQUENCE_ID,
  status: 'completed',
  started_at: '2026-12-11T09:00:01+00:00',
  finished_at: '2026-12-11T09:00:09+00:00',
  created_at: '2026-12-11T09:00:00+00:00',
  updated_at: '2026-12-11T09:00:09+00:00',
  steps: [
    {
      id: RUN_ID + '-step-1',
      run_id: RUN_ID,
      step_id: 'step-1',
      name: 'Extract',
      status: 'success',
      started_at: '2026-12-11T09:00:01+00:00',
      finished_at: '2026-12-11T09:00:02+00:00',
      created_at: '2026-12-11T09:00:00+00:00',
      updated_at: '2026-12-11T09:00:02+00:00',
    },
  ],
};

// The second press: its create answers with its own run, and its
// execute answers with a finished run whose steps the server sent as
// a string — not a list the block may iterate.
const RUN_ID_2 = 'run-1042-2';
const CREATED_RUN_2 = { ...CREATED_RUN, id: RUN_ID_2, name: RUN_ID_2 };
const FINISHED_RUN_HOSTILE = { ...FINISHED_RUN, id: RUN_ID_2, name: RUN_ID_2, steps: 'Extract' };

// The third press: its create answers 201 with no run at all.
const CREATE_PLAN = [CREATED_RUN, CREATED_RUN_2, null];

test('issue1042 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so the token in the hash is judged against it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  // One route for every API call.  The mock's state is planned by the
  // test as it walks the panel: /api/auth/me answers for the planned
  // sign-in, the sequences read answers with the one sequence and its
  // process definition, a create answers with the planned run, the
  // execute answers with the finished run and its step, and [] answers
  // any other read — the sequence has no runs.  The re-choice's runs
  // read is held in the route until the test lets it answer, and a
  // poll of a started run answers with the run as its start answered
  // it.
  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];
  const createBodies = [];
  const executeRunIds = [];
  let listReadCount = 0;             // the sequence's runs-list reads, as they arrive
  let staleListReadAnswered = false; // the held re-read has answered
  let createdIndex = 0;
  const executedBodies = {};         // runId → the body its start answered with

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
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
    if (method === 'GET' && url.pathname === '/api/load-sequences') return json(200, SEQUENCES);
    if (method === 'GET' && /^\/api\/load-sequences\/[^/]+\/bpmn$/.test(url.pathname)) {
      return json(200, FLOW);
    }
    if (method === 'GET' && url.pathname === '/api/sequence-runs') {
      listReadCount += 1;
      if (listReadCount === 2) {
        // The re-choice's read: held long enough to answer after the
        // press that follows it, so its stale list meets the run the
        // press drew.
        setTimeout(() => {
          json(200, []);
          staleListReadAnswered = true;
        }, 1500);
        return;
      }
      return json(200, []); // the sequence has no runs
    }
    if (method === 'POST' && url.pathname === '/api/sequence-runs') {
      createBodies.push(JSON.parse(request.postData() || '{}'));
      return json(201, CREATE_PLAN[createdIndex++] || null);
    }
    const executeMatch = url.pathname.match(/^\/api\/sequence-runs\/([^/]+)\/execute$/);
    if (method === 'POST' && executeMatch) {
      const runId = decodeURIComponent(executeMatch[1]);
      executeRunIds.push(runId);
      const body = runId === RUN_ID ? FINISHED_RUN : FINISHED_RUN_HOSTILE;
      executedBodies[runId] = body;
      return json(202, body);
    }
    const runReadMatch = url.pathname.match(/^\/api\/sequence-runs\/[^/]+$/);
    if (method === 'GET' && runReadMatch) {
      const runId = decodeURIComponent(runReadMatch[1]);
      return executedBodies[runId]
        ? json(200, executedBodies[runId])
        : json(404, { detail: 'Not found' });
    }
    return json(200, []);
  });

  // A fresh sign-in is a full document load: a hash-only change to the
  // current URL would not reload it, so leave the page, then arrive
  // with the token in the hash.  The me log is emptied first, so the
  // poll waits for this sign-in's own /api/auth/me.
  const signIn = async (token) => {
    meAuthorizations.length = 0;
    await page.goto('/');
    await page.goto(
      '/studio.html?panel=sequences#access_token=' +
        encodeURIComponent(token) +
        '&state=' +
        BOOT_STATE
    );
    await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in').toContain(
      'Bearer ' + token
    );
  };

  const runsBlock = page.locator('[data-testid="sequence-runs"]');
  const runsHeading = runsBlock.locator('[data-testid="runs-heading"]');
  const runsEmpty = page.locator('[data-testid="runs-empty"]');
  const executeBtn = page.locator('[data-testid="sequence-execute"]');
  const sequenceRow = page.locator('[data-testid="sequence-row"][data-id="' + SEQUENCE_ID + '"]');

  // ------------------------------------------------------------------
  // An admin chooses the sequence: its run history holds the empty
  // state — the heading and its sentence, each centred in the region
  // within 2 px, and nothing to press — and Execute is visible below
  // it.  The prompt before a sequence is chosen and the "Run history"
  // heading do not change.
  // ------------------------------------------------------------------
  expectedToken = ADMIN_JWT;
  meBody = ADMIN_ME;
  await signIn(ADMIN_JWT);

  await expect(sequenceRow, 'the sequence shows').toBeVisible();
  await expect(runsBlock, 'the prompt before a sequence is chosen')
    .toHaveText('Select a load sequence to see its runs.');

  await sequenceRow.click();

  await expect(runsHeading, 'the "Run history" heading').toBeVisible();
  await expect(runsHeading).toHaveText('Run history');
  await expect(runsEmpty, 'the empty state, in place of the line').toBeVisible();
  await expect(runsEmpty).toHaveClass(/wh-empty-state/);
  await expect(runsEmpty.locator('h3.wh-empty-state-title')).toHaveText('No runs yet');
  await expect(runsEmpty.locator('p.wh-empty-state-copy')).toHaveText(EMPTY_COPY);
  await expect(runsBlock.locator('.wh-empty-state'), 'one empty state in the block').toHaveCount(1);
  await expect(
    runsEmpty.locator('a, button, input, select, textarea'),
    'nothing to press'
  ).toHaveCount(0);

  // The heading and the sentence are each centred in the region within
  // 2 px — horizontal centring only, on the text's own box: the
  // element's block box can span the region's width, so its centre
  // would read "centred" even when the text is not.
  const centre = await page.evaluate(() => {
    const region = document.querySelector('[data-testid="sequence-runs"]').getBoundingClientRect();
    const textCx = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = range.getBoundingClientRect();
      return box.left + box.width / 2;
    };
    const state = document.querySelector('[data-testid="runs-empty"]');
    return {
      regionCx: region.left + region.width / 2,
      titleCx: textCx(state.querySelector('h3.wh-empty-state-title')),
      copyCx: textCx(state.querySelector('p.wh-empty-state-copy')),
    };
  });
  expect(Math.abs(centre.titleCx - centre.regionCx), 'the heading is centred in the region')
    .toBeLessThanOrEqual(2);
  expect(Math.abs(centre.copyCx - centre.regionCx), 'the sentence is centred in the region')
    .toBeLessThanOrEqual(2);

  // Execute is visible above the empty state, on the heading's line.
  await expect(executeBtn, 'Execute is visible').toBeVisible();
  const order = await page.evaluate(() => {
    const empty = document.querySelector('[data-testid="runs-empty"]').getBoundingClientRect();
    const execute = document.querySelector('[data-testid="sequence-execute"]').getBoundingClientRect();
    const heading = document.querySelector('[data-testid="runs-heading"]').getBoundingClientRect();
    return { emptyTop: empty.top, executeTop: execute.top, executeBottom: execute.bottom, headingTop: heading.top, headingBottom: heading.bottom };
  });
  expect(order.executeBottom, 'Execute sits above the empty state').toBeLessThanOrEqual(order.emptyTop + 1);
  expect(Math.abs(order.executeTop - order.headingTop), 'Execute ends the heading line').toBeLessThanOrEqual(2);

  const adminEmptyMarkup = await runsEmpty.evaluate((el) => el.innerHTML);

  // ------------------------------------------------------------------
  // Execute is pressed: the run's row replaces the empty state.
  // ------------------------------------------------------------------
  const runRow = page.locator('[data-testid="run-row"][data-id="' + RUN_ID + '"]');
  await executeBtn.click();

  await expect(runsEmpty, 'the empty state is gone').toHaveCount(0);
  await expect(runRow, 'the run\'s row').toBeVisible();
  await expect(
    runRow.locator('[data-testid="run-status"]'),
    'the run is listed as completed'
  ).toHaveText('completed');
  await expect(
    page.locator('[data-testid="run-step-row"]'),
    'the run\'s step'
  ).toHaveText('Extract');
  await expect(page.locator('[data-testid="run-step-row"]')).toHaveAttribute(
    'data-status',
    'success'
  );
  await expect(executeBtn, 'Execute stays on screen').toBeVisible();
  expect(createBodies.length, 'a run was created').toBe(1);
  expect(createBodies[0].sequence_id, 'for the chosen sequence').toBe(SEQUENCE_ID);
  expect(executeRunIds, 'and was started').toEqual([RUN_ID]);

  // ------------------------------------------------------------------
  // The sequence is chosen again while its runs read is held in the
  // route: the block keeps the executed run's row and its Execute
  // button, the button is pressed, and the held read answers — with a
  // list that predates the pressed run — after the press drew its run:
  // it draws nothing of its stale list.  The press's start answers its
  // run's steps as a string: the block treats the payload as no steps
  // of a finished run, not one row per character of it.
  // ------------------------------------------------------------------
  await sequenceRow.click();
  await expect.poll(() => listReadCount, 'the re-choice reads the runs again').toBe(2);
  await expect(runRow, 'the executed run stays on screen while the read is out')
    .toBeVisible();

  await executeBtn.click();
  await expect.poll(() => createBodies.length, 'a second run was created').toBe(2);
  const runRow2 = page.locator('[data-testid="run-row"][data-id="' + RUN_ID_2 + '"]');
  await expect(runRow2, 'the second press\'s run is drawn').toBeVisible();
  await expect(
    runRow2.locator('[data-testid="run-status"]'),
    'it is listed as completed'
  ).toHaveText('completed');
  await expect(
    page.locator('[data-testid="run-step-row"]'),
    'steps the server sent as a string draw no step row'
  ).toHaveCount(0);
  await expect(
    runsBlock.locator('[data-testid="run-steps-empty"]'),
    'the finished run reads "No steps recorded"'
  ).toHaveText('No steps recorded');

  await expect.poll(
    () => staleListReadAnswered,
    'the held read answers, after the press drew its run'
  ).toBe(true);
  await expect(runsEmpty, 'the stale list drew no empty state').toHaveCount(0);
  await expect(runRow2, 'the second press\'s run is not overwritten').toBeVisible();
  await expect(executeBtn, 'Execute is on screen').toBeVisible();

  // ------------------------------------------------------------------
  // A create that answers with no run: the press stops with the
  // failed-press line, the button comes on again, and the block keeps
  // the run it shows.
  // ------------------------------------------------------------------
  await executeBtn.click();
  await expect.poll(() => createBodies.length, 'a third run was created').toBe(3);
  const failedLine = runsBlock.locator(
    '[data-testid="runs-error"]:not([data-testid="runs-load-error"])'
  );
  await expect(failedLine, 'the failed-press line shows')
    .toHaveText(/Could not start a run\./);
  await expect(executeBtn, 'the button comes on again').toBeEnabled();
  await expect(runRow2, 'the block keeps the run it shows').toBeVisible();
  expect(executeRunIds, 'and no third run was started').toEqual([RUN_ID, RUN_ID_2]);

  // ------------------------------------------------------------------
  // A user without the admin role chooses it, after a fresh sign-in,
  // booted the production way — the token in the URL hash answering
  // the tab's pending-login state, with /api/auth/config and
  // /api/auth/me mocked for that user: the same empty state, and
  // nothing to press, and no Execute, the admin-only controls absent
  // while the page still renders.
  // ------------------------------------------------------------------
  expectedToken = USER_JWT;
  meBody = USER_ME;
  await signIn(USER_JWT);

  await expect(sequenceRow, 'the sequence shows for the user').toBeVisible();
  await sequenceRow.click();

  await expect(runsHeading, 'the "Run history" heading').toBeVisible();
  await expect(runsEmpty, 'the same empty state').toBeVisible();
  await expect(runsEmpty).toHaveClass(/wh-empty-state/);
  await expect(runsEmpty.locator('h3.wh-empty-state-title')).toHaveText('No runs yet');
  await expect(runsEmpty.locator('p.wh-empty-state-copy')).toHaveText(EMPTY_COPY);
  expect(await runsEmpty.evaluate((el) => el.innerHTML), 'the same markup as the admin\'s')
    .toBe(adminEmptyMarkup);
  await expect(runsBlock.locator('.wh-empty-state'), 'the empty state, once').toHaveCount(1);
  await expect(
    runsEmpty.locator('a, button, input, select, textarea'),
    'nothing to press for the user'
  ).toHaveCount(0);
  await expect(executeBtn, 'no Execute for the user').toHaveCount(0);

  // Anchor on the other tools' terminal states before the no-admin-
  // control check, so a delayed render still in flight cannot read as
  // absent: the sources' empty note and the inbox's empty note.
  await expect(page.locator('#sources')).toContainText(/No sources yet/);
  await expect(page.locator('#inbox')).toContainText('No pending suggestions');
  await expect(
    page.locator('[data-requires-role="admin"]'),
    'the admin-only controls are absent'
  ).toHaveCount(0);

  await expect(page.locator('[data-testid="sidebar"]'), 'the page still renders').toBeVisible();

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
