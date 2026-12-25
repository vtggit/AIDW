'use strict';

// Proof for issue #1242 — sequences, their flow, Execute and the
// following of runs.  Every /api/* call is answered by the test,
// which keeps the sequences and the runs, can hold an answer back
// and can refuse a request.  The page clock stands still and the
// test moves it with page.clock, so the 2 s polling is counted
// exactly.  A second pass after a full reload runs as a role
// 'user' non-admin, booted the production way.

const { test, expect } = require('@playwright/test');

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus || page.isClosed()) return;
  const stuck = await page.evaluate((markers) => Array.from(document.querySelectorAll('body *')).filter((el) => {
    if (el.children.length || el.closest('[data-loading-ok]')) return false;
    const t = (el.textContent || '').trim();
    if (!t || !markers.some((m) => t === m || t.startsWith(m))) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }).map((el) => {
    const p = el.closest('[data-panel]');
    const cls = (el.getAttribute('class') || '').trim().split(/\s+/)[0];
    return (p && p.getAttribute('data-panel')) || (el.tagName.toLowerCase() + (cls ? '.' + cls : ''));
  }), ["Loading data\u2026", "Loading data...", "Loading\u2026", "Loading..."]).catch(() => []);
  test.expect(stuck, `element(s) still showing a loading placeholder after the proof: ${stuck.join(', ')} -- every render path must reach a terminal state (data, an empty note or an error), or declare data-loading-ok`).toEqual([]);
});

test.setTimeout(180 * 1000);

const BOOT_STATE = 'ca-boot';
const ADMIN_JWT = 'ca1242-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const VIEWER_JWT = 'ca1242-viewer.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const VIEWER_ME = { authenticated: true, user: { id: 9, username: 'user', roles: ['user'] } };
// Timestamps are taken from the real clock at definition time; the
// page is then paused at that same moment, so ages read in seconds
// and go on as page.clock.runFor advances the fake time.
const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();
const LONG_STEP = 'S'.repeat(74);
const LONG_RUN_STEP = 'R'.repeat(74);

function makeRun(id, sequenceId, name, status, extra) {
  const run = {
    id,
    name,
    sequence_id: sequenceId,
    status,
    created_at: iso(-60000),
    started_at: status === 'pending' ? null : iso(-60000),
    finished_at: status === 'completed' || status === 'failed' ? iso(-30000) : null,
  };
  return Object.assign(run, extra || {});
}

test('issue1242 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err && err.message ? err.message : String(err)));

  await page.clock.install();
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  let currentToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];
  let sequences = [
    { id: 'seq-alpha', name: 'Alpha' },
    { id: 'seq-beta', name: 'Beta' },
    { id: 'seq-follow', name: 'Followed' },
    { id: 'seq-layout', name: 'Layout seven' },
    { id: 'seq/reserved?x#y', name: 'Reserved' },
  ];
  const flows = {
    'seq-alpha': ['Extract', 'Transform', 'Load'],
    'seq-beta': ['Extract', 'Load'],
    'seq-follow': ['Extract', 'Load'],
    'seq-layout': [LONG_STEP, 'Step 2', 'Step 3', 'Step 4', 'Step 5', 'Step 6', 'Step 7'],
    'seq/reserved?x#y': ['Reserved step'],
  };
  const followSchedule = makeRun('run-follow-sched', 'seq-follow', 'Schedule run', 'running', {
    triggered_by: 'schedule', steps: [{ label: 'Extract', status: 'running' }],
  });
  const followHand = makeRun('run-follow-hand', 'seq-follow', 'run-4242', 'pending', { steps: [] });
  const followDone = makeRun('run-follow-done', 'seq-follow', 'Finished run', 'completed', {
    steps: [{ label: 'Extract', status: 'success' }],
  });
  const followLost = makeRun('run-follow-lost', 'seq-follow', 'run-9999', 'running', {
    steps: [{ label: 'Lost step', status: 'running' }],
  });
  let runsBySeq = {
    'seq-alpha': [],
    'seq-beta': [makeRun('run-beta-earlier', 'seq-beta', 'Beta earlier run', 'completed')],
    'seq-follow': [followSchedule, followHand, followDone, followLost],
    'seq-layout': Array.from({ length: 40 }, (_, i) => {
      const run = makeRun('run-layout-' + (i + 1), 'seq-layout', 'Layout run ' + (i + 1), 'completed');
      if (i === 0) { run.name = 'run-1111'; run.triggered_by = 'schedule'; }
      if (i === 1) { run.name = 'run-2222'; }
      if (i === 2) { run.name = 'run-3333b'; }
      return run;
    }),
  };
  const runDetails = new Map();
  Object.values(runsBySeq).flat().forEach((run) => runDetails.set(run.id, run));

  const sequenceCreates = [];
  const runCreates = [];
  const executeStarts = [];
  const pollRequests = [];
  let sequenceListReads = 0;
  const held = [];
  let holdNextSequenceCreate = false;
  let holdNextSequenceList = false;
  let holdNextRunDetailFor = null;
  let holdNextExecute = false;
  let sequenceCreateRefusal = null;
  let runCreateRefusal = null;
  let executeRefusal = null;
  let listRunOnCreate = false;
  const pollRefusals = new Map();
  let createdSeqNumber = 0;
  let createdRunNumber = 0;

  const json = (status, body) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const bpmnFor = (id) => {
    const steps = flows[id] || ['Created step'];
    return {
      process_key: 'proc_' + id,
      bpmn_xml: '<?xml version="1.0" encoding="UTF-8"?>'
        + '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="def_' + id + '">'
        + '<bpmn:process id="proc_' + id + '">' + steps.map((s) => '<bpmn:serviceTask name="' + s + '"/>').join('') + '</bpmn:process></bpmn:definitions>',
    };
  };
  const executeRun = (runId) => {
    const run = runDetails.get(runId);
    if (!run) return null;
    run.status = 'running';
    run.started_at = iso(0);
    run.finished_at = null;
    run.steps = [{ label: 'Extract', status: 'running' }];
    const list = runsBySeq[run.sequence_id];
    if (list && !list.some((r) => r.id === runId)) list.unshift(run);
    return run;
  };

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const auth = request.headers()['authorization'] || null;
    const fulfill = (spec) => route.fulfill(spec);
    if (url.pathname === '/api/auth/config') return fulfill(json(200, AUTH_CONFIG));
    if (url.pathname === '/api/auth/me') {
      meAuthorizations.push(auth);
      return auth === 'Bearer ' + currentToken ? fulfill(json(200, meBody)) : fulfill(json(401, { detail: 'Not authenticated' }));
    }
    if (auth !== 'Bearer ' + currentToken) return fulfill(json(401, { detail: 'Not authenticated' }));
    if (method === 'GET' && url.pathname === '/api/load-sequences') {
      sequenceListReads += 1;
      if (holdNextSequenceList) {
        holdNextSequenceList = false;
        held.push({ route, respond: () => fulfill(json(200, sequences)) });
        return;
      }
      return fulfill(json(200, sequences));
    }
    const bpmnMatch = url.pathname.match(/^\/api\/load-sequences\/([^/]+)\/bpmn$/);
    if (method === 'GET' && bpmnMatch) return fulfill(json(200, bpmnFor(decodeURIComponent(bpmnMatch[1]))));
    if (method === 'GET' && url.pathname === '/api/sequence-runs') {
      const wanted = url.searchParams.get('sequence_id');
      // As the API answers it, the list carries no steps: they come only
      // with a run read by its id.
      const listed = (runsBySeq[wanted] || []).map((run) => {
        const copy = Object.assign({}, run);
        delete copy.steps;
        return copy;
      });
      return fulfill(json(200, listed));
    }
    if (method === 'POST' && url.pathname === '/api/load-sequences') {
      const body = JSON.parse(request.postData() || '{}');
      sequenceCreates.push(body);
      if (sequenceCreateRefusal) {
        const refusal = sequenceCreateRefusal;
        sequenceCreateRefusal = null;
        if (holdNextSequenceCreate) {
          holdNextSequenceCreate = false;
          held.push({ route, respond: () => fulfill(json(refusal.status, refusal.body)) });
          return;
        }
        return fulfill(json(refusal.status, refusal.body));
      }
      if (holdNextSequenceCreate) {
        holdNextSequenceCreate = false;
        held.push({ route, respond: () => {
          const created = { id: 'seq-created-' + (++createdSeqNumber), name: body.name };
          sequences.push(created);
          fulfill(json(201, created));
        } });
        return;
      }
      const created = { id: 'seq-created-' + (++createdSeqNumber), name: body.name };
      sequences.push(created);
      return fulfill(json(201, created));
    }
    if (method === 'POST' && url.pathname === '/api/sequence-runs') {
      const body = JSON.parse(request.postData() || '{}');
      runCreates.push(body);
      if (runCreateRefusal) {
        const refusal = runCreateRefusal;
        runCreateRefusal = null;
        return fulfill(json(refusal.status, refusal.body));
      }
      const run = {
        id: 'run-1242-' + (++createdRunNumber),
        name: body.name || 'run',
        sequence_id: body.sequence_id,
        status: 'pending',
        created_at: iso(0),
        started_at: null,
        finished_at: null,
      };
      runDetails.set(run.id, run);
      if (listRunOnCreate && runsBySeq[body.sequence_id]) runsBySeq[body.sequence_id].unshift(run);
      return fulfill(json(201, run));
    }
    const executeMatch = url.pathname.match(/^\/api\/sequence-runs\/([^/]+)\/execute$/);
    if (method === 'POST' && executeMatch) {
      const runId = decodeURIComponent(executeMatch[1]);
      executeStarts.push(runId);
      if (executeRefusal) {
        const refusal = executeRefusal;
        executeRefusal = null;
        return fulfill(json(refusal.status, refusal.body));
      }
      if (holdNextExecute) {
        holdNextExecute = false;
        held.push({ route, respond: () => fulfill(json(202, executeRun(runId))) });
        return;
      }
      return fulfill(json(202, executeRun(runId)));
    }
    const scheduleMatch = url.pathname.match(/^\/api\/load-sequences\/([^/]+)$/);
    if (method === 'PUT' && scheduleMatch) {
      const target = sequences.find((seq) => seq.id === decodeURIComponent(scheduleMatch[1]));
      const body = JSON.parse(request.postData() || '{}');
      if (target) {
        if ('schedule_cadence' in body) target.schedule_cadence = body.schedule_cadence;
        if ('schedule_enabled' in body) target.schedule_enabled = body.schedule_enabled;
        return fulfill(json(200, target));
      }
      return fulfill(json(200, {}));
    }
    const detailMatch = url.pathname.match(/^\/api\/sequence-runs\/([^/]+)$/);
    if (method === 'GET' && detailMatch) {
      const runId = decodeURIComponent(detailMatch[1]);
      pollRequests.push(runId);
      const refusals = pollRefusals.get(runId);
      if (refusals && refusals.length > 0) {
        const refusal = refusals.shift();
        return fulfill(json(refusal.status, refusal.body));
      }
      if (holdNextRunDetailFor === runId) {
        holdNextRunDetailFor = null;
        held.push({ route, respond: () => fulfill(json(200, runDetails.get(runId) || {})) });
        return;
      }
      return fulfill(json(200, runDetails.get(runId) || {}));
    }
    return fulfill(json(200, []));
  });

  const pauseNow = async () => {
    const now = await page.evaluate(() => Date.now());
    try { await page.clock.pauseAt(new Date(now)); } catch (err) {
      if (!String(err).includes('Cannot fast-forward to the past')) throw err;
    }
  };
  const settle = async (ms) => page.waitForTimeout(ms === undefined ? 200 : ms);
  const tick = async (ms) => { await page.clock.runFor(ms || 2000); await settle(250); };
  const releaseHeld = async () => {
    await expect.poll(() => held.length, 'a request is held').toBeGreaterThan(0);
    const parked = held.splice(0, held.length);
    parked.forEach((entry) => entry.respond());
    await settle(250);
  };
  const row = (id) => page.locator('[data-testid="sequence-row"][data-id="' + id + '"]');
  const runRows = page.locator('[data-testid="sequence-runs"] [data-testid="run-row"]');
  const rowIds = () => runRows.evaluateAll((rows) => rows.map((r) => r.dataset.id));
  const pollCount = (id) => pollRequests.filter((x) => x === id).length;
  const nameInput = page.locator('[data-testid="sequence-name-input"]');
  const createBtn = page.locator('[data-testid="sequence-create"]');
  const executeBtn = page.locator('[data-testid="sequence-execute"]');
  const runsBlock = page.locator('[data-testid="sequence-runs"]');
  // Right below the heading's line: below the heading and "Execute", and
  // above the steps and the history.  null while a part is missing.
  const standsBelowHeadingLine = (testId) => page.evaluate((id) => {
    const block = document.querySelector('[data-testid="sequence-runs"]');
    const heading = block && block.querySelector('[data-testid="runs-heading"]');
    const line = block && block.querySelector('[data-testid="' + id + '"]');
    if (!heading || !line) return null;
    const execute = block.querySelector('[data-testid="sequence-execute"]');
    const lineBottom = Math.max(heading.getBoundingClientRect().bottom,
      execute ? execute.getBoundingClientRect().bottom : 0);
    const tops = Array.from(block.querySelectorAll(
      '[data-testid="run-step-row"], [data-testid="runs-region"], [data-testid="runs-empty"]'))
      .map((el) => el.getBoundingClientRect().top);
    const box = line.getBoundingClientRect();
    return box.top >= lineBottom - 1 && (tops.length === 0 || box.bottom <= Math.min(...tops) + 1);
  }, testId);
  const stepsSaid = () => page.evaluate(() => {
    const block = document.querySelector('[data-testid="sequence-runs"]');
    if (!block) return null;
    const copy = block.cloneNode(true);
    copy.querySelectorAll('[data-testid="runs-heading"], [data-testid="sequence-execute"], '
      + '[data-testid="runs-region"], [data-testid="runs-empty"]').forEach((el) => el.remove());
    return copy.textContent.replace(/\s+/g, ' ').trim();
  });

  await page.goto('/studio.html?panel=sequences#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect(page.locator('#auth-status'), 'signed in as the admin').toContainText('Signed in · admin');
  await pauseNow();
  await expect(page.locator('[data-testid="sequence-row"]'), 'the initial sequences render').toHaveCount(5);

  // ---- A new sequence: Enter twice while the POST is held ------------
  holdNextSequenceCreate = true;
  await nameInput.fill('Created one');
  await page.keyboard.press('Enter');
  await expect.poll(() => sequenceCreates.length, 'the Enter sent one create').toBe(1);
  await expect(createBtn, 'the button is aria-disabled while the create is out')
    .toHaveAttribute('aria-disabled', 'true');
  await expect(nameInput, 'the keyboard stays in the field while the create is out').toBeFocused();
  expect(await createBtn.evaluate((el) => getComputedStyle(el).opacity), 'half opacity while out').toBe('0.5');
  await page.keyboard.press('Enter');
  await settle(100);
  expect(sequenceCreates.length, 'a second Enter while held sends nothing').toBe(1);
  await releaseHeld();
  const createdOne = page.locator('[data-testid="sequence-row"][data-id="seq-created-1"]');
  await expect(createdOne, 'the new row appears').toBeVisible();
  await expect(nameInput, 'the field is emptied after the create').toHaveValue('');
  await expect(createdOne, 'the new row has the keyboard').toBeFocused();
  await expect(createdOne, 'the new sequence is not chosen').not.toHaveAttribute('aria-current');
  await expect(page.locator('[data-testid="sequence-detail"]'), 'no flow is chosen for it').toBeEmpty();

  // A list re-read that is not a create keeps the keyboard on the
  // Create button: changing the schedule re-reads the list, so hold
  // that re-read, move the keyboard to the button, and let it land.
  await row('seq-alpha').click();
  const schedulePicker = page.locator('[data-testid="sequence-schedule-picker"]');
  await expect(schedulePicker, 'the schedule picker shows').toBeVisible();
  holdNextSequenceList = true;
  await schedulePicker.selectOption('hourly');
  await expect.poll(() => held.length, 'the schedule change re-reads the list').toBeGreaterThan(0);
  await createBtn.focus();
  await releaseHeld();
  await expect(createBtn, 'the Create button keeps the keyboard on a non-create re-read').toBeFocused();

  // A press of the button itself keeps the keyboard on the button.
  holdNextSequenceCreate = true;
  await nameInput.fill('Created button');
  await createBtn.click();
  await expect.poll(() => sequenceCreates.length, 'the button press sends one create').toBe(2);
  await expect(createBtn, 'the button keeps the keyboard while its create is out').toBeFocused();
  await expect(createBtn, 'the button is aria-disabled while out').toHaveAttribute('aria-disabled', 'true');
  await createBtn.click({ force: true });
  await settle(100);
  expect(sequenceCreates.length, 'a second press while held sends nothing').toBe(2);
  await releaseHeld();
  await expect(page.locator('[data-testid="sequence-row"][data-id="seq-created-2"]'), 'the button-created row appears').toBeVisible();

  // ---- A name typed while the list is held stays whole ----------------
  holdNextSequenceList = true;
  await nameInput.fill('Created two');
  await createBtn.click();
  await expect.poll(() => sequenceCreates.length, 'the create is sent').toBe(3);
  await expect(nameInput, 'the field is emptied once the create has landed').toHaveValue('');
  // Typed key by key, as a person types it: a name still standing in
  // the field would stay in front of it.
  await nameInput.pressSequentially('Next name');
  await releaseHeld();
  await expect(page.locator('[data-testid="sequence-row"][data-id="seq-created-3"]'), 'the second row appears').toBeVisible();
  await expect(nameInput, 'the next name typed while the list was held stays whole').toHaveValue('Next name');
  await expect(nameInput, 'the keyboard stays in the field').toBeFocused();

  // ---- A name typed while the POST is held stays whole ----------------
  holdNextSequenceCreate = true;
  await nameInput.fill('Created three');
  await createBtn.click();
  await expect.poll(() => sequenceCreates.length, 'the third create is sent').toBe(4);
  await nameInput.fill('Typed while held');
  await releaseHeld();
  await expect(page.locator('[data-testid="sequence-row"][data-id="seq-created-4"]'), 'the third row appears').toBeVisible();
  await expect(nameInput, 'the name typed while the POST was out stays whole').toHaveValue('Typed while held');
  await expect(nameInput, 'the keyboard stays in the field').toBeFocused();

  // ---- The keyboard on another row stays there ------------------------
  holdNextSequenceList = true;
  await nameInput.fill('Created four');
  await createBtn.click();
  await expect.poll(() => sequenceCreates.length, 'the fourth create is sent').toBe(5);
  await row('seq-beta').focus();
  await releaseHeld();
  await expect(page.locator('[data-testid="sequence-row"][data-id="seq-created-5"]'), 'the fourth row appears').toBeVisible();
  await expect(row('seq-beta'), 'the keyboard stays on the other row').toBeFocused();
  await expect(nameInput, 'the sent name is cleared').toHaveValue('');

  // ---- A refusal keeps the name and the keyboard, then the press again
  sequenceCreateRefusal = { status: 409, body: { detail: 'Name taken.' } };
  const createsBeforeRefusal = sequenceCreates.length;
  await nameInput.fill('Refused name');
  await page.keyboard.press('Enter');
  await expect.poll(() => sequenceCreates.length, 'the refused create is sent').toBe(createsBeforeRefusal + 1);
  await expect(nameInput, 'the refused name stays').toHaveValue('Refused name');
  await expect(nameInput, 'the keyboard stays in the field').toBeFocused();
  await expect(createBtn, 'the button works again').not.toHaveAttribute('aria-disabled');
  await page.keyboard.press('Enter');
  await expect.poll(() => sequenceCreates.length, 'the same press sends again').toBe(createsBeforeRefusal + 2);
  await expect(page.locator('[data-testid="sequence-row"][data-id="seq-created-6"]'), 'the retried row appears').toBeVisible();
  await expect(nameInput, 'the field is emptied').toHaveValue('');

  // A composing Enter ends a character, not the name: it sends nothing.
  const createsBeforeComposing = sequenceCreates.length;
  await nameInput.fill('Composing name');
  await page.evaluate(() => {
    const input = document.querySelector('[data-testid="sequence-name-input"]');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }));
  });
  await settle(100);
  expect(sequenceCreates.length, 'a composing Enter sends nothing').toBe(createsBeforeComposing);
  await nameInput.fill('');

  // ---- Execute: element, place and keyboard before and after ----------
  await row('seq-alpha').click();
  await expect(runsBlock.locator('[data-testid="runs-empty"]'), 'alpha starts with no runs').toBeVisible();
  await expect(executeBtn, 'Execute shows').toBeVisible();
  const execBefore = await executeBtn.evaluate((el) => {
    el.__marker = 'execute-1';
    const r = el.getBoundingClientRect();
    return { top: r.top, left: r.left };
  });
  await executeBtn.focus();
  await executeBtn.click();
  await expect(runRows, 'the started run is listed').toHaveCount(1);
  const firstRunId = await rowIds().then((ids) => ids[0]);
  await expect(runsBlock.locator('[data-testid="run-step-row"]'), 'its step shows').toHaveText('Extract');
  await expect(runsBlock.locator('[data-testid="run-step-state"]'), 'the state word stands beside it').toHaveText('Running');
  expect(await executeBtn.evaluate((el) => el.__marker), 'the same Execute element').toBe('execute-1');
  const execAfter = await executeBtn.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, left: r.left };
  });
  expect(execAfter, 'the button is in its place').toEqual(execBefore);
  await expect(executeBtn, 'the keyboard stays on Execute').toBeFocused();
  await expect(executeBtn, 'the button works again').not.toHaveAttribute('aria-disabled');

  await tick(2000);
  expect(pollCount(firstRunId), 'the started run is asked for after 2 s').toBe(1);
  runDetails.get(firstRunId).status = 'completed';
  runDetails.get(firstRunId).steps = [{ label: 'Extract', status: 'success' }];
  runDetails.get(firstRunId).finished_at = iso(0);
  await tick(2000);
  await expect(runsBlock.locator('[data-testid="run-row"][data-id="' + firstRunId + '"] [data-testid="run-status"]'), 'the run finishes').toHaveText('completed');
  await expect(runsBlock.locator('[data-testid="run-step-state"]'), 'the finished step reads Done').toHaveText('Done');
  const pollsAtFinish = pollCount(firstRunId);
  await tick(2000);
  expect(pollCount(firstRunId), 'no poll follows a finished run').toBe(pollsAtFinish);

  // Second and third runs, with the ones before them still listed.
  await executeBtn.click();
  await expect(runRows, 'two runs are listed').toHaveCount(2);
  const secondRunId = (await rowIds())[0];
  expect(secondRunId, 'the second run comes first').not.toBe(firstRunId);
  await executeBtn.click();
  await expect(runRows, 'three runs are listed').toHaveCount(3);
  expect(await rowIds(), 'all runs are listed, newest first').toEqual(
    [ (await rowIds())[0], secondRunId, firstRunId ]);

  // A double click whose second half comes after the start starts one.
  const runCreatesBeforeDouble = runCreates.length;
  await executeBtn.click();
  await expect.poll(() => runCreates.length, 'the first half starts a run').toBe(runCreatesBeforeDouble + 1);
  await expect(runRows, 'the new run is drawn').toHaveCount(4);
  await page.evaluate(() => {
    const btn = document.querySelector('[data-testid="sequence-execute"]');
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
  });
  await settle(200);
  expect(runCreates.length, 'the second half of the double click starts no second run').toBe(runCreatesBeforeDouble + 1);

  // A held Enter counts once.
  await executeBtn.focus();
  const runCreatesBeforeHeld = runCreates.length;
  await page.keyboard.down('Enter');
  await settle(300);
  await page.keyboard.up('Enter');
  await expect.poll(() => runCreates.length, 'the held Enter starts one run').toBe(runCreatesBeforeHeld + 1);
  await settle(200);
  expect(runCreates.length, 'the held Enter starts no second run').toBe(runCreatesBeforeHeld + 1);

  // The sequence chosen again while the start is held: the run is
  // started, but drawn nowhere and not polled.
  holdNextExecute = true;
  const startsBeforeHeld = executeStarts.length;
  await executeBtn.click();
  await expect.poll(() => executeStarts.length, 'the start is out').toBe(startsBeforeHeld + 1);
  const heldRunId = executeStarts[executeStarts.length - 1];
  await expect(executeBtn, 'Execute is aria-disabled while its start is out').toHaveAttribute('aria-disabled', 'true');
  expect(await executeBtn.evaluate((el) => getComputedStyle(el).opacity), 'Execute is drawn at half opacity while its start is out').toBe('0.5');
  const runCreatesWhileOut = runCreates.length;
  await executeBtn.click({ force: true });
  await settle(100);
  expect(runCreates.length, 'a press while the start is out starts nothing').toBe(runCreatesWhileOut);
  await row('seq-beta').click();
  await expect(runRows, 'beta shows only its own run').toHaveCount(1);
  await releaseHeld();
  await expect(runRows, 'nothing of the held run is drawn into beta').toHaveCount(1);
  await tick(2000);
  expect(pollCount(heldRunId), 'the held run is not polled after the choice').toBe(0);

  // A refusal while an earlier run goes on: detail wording, then the
  // HTTP fallback, and the earlier run keeps being followed.
  await row('seq-alpha').click();
  await expect(executeBtn, 'Execute shows again').toBeVisible();
  await executeBtn.click();
  await expect(runRows.first(), 'a run goes on').toBeVisible();
  // Its start is done before the refusal is armed, so that the refusal
  // meets the next press and not this one.
  await expect(executeBtn, 'its start is done').not.toHaveAttribute('aria-disabled');
  const goingRunId = (await rowIds())[0];
  executeRefusal = { status: 409, body: { detail: 'Already executing.' } };
  await executeBtn.click();
  await expect(runsBlock.locator('[data-testid="runs-error"]'), 'the refusal shows the detail')
    .toHaveText('Could not start a run. Already executing.');
  await expect(runsBlock.locator('[data-testid="runs-error"]'), 'the refusal is an alert')
    .toHaveAttribute('role', 'alert');
  expect(await standsBelowHeadingLine('runs-error'), 'the refusal stands right below the heading line, above the steps and the history').toBe(true);
  await expect(executeBtn, 'the button works again after the refusal').not.toHaveAttribute('aria-disabled');
  executeRefusal = { status: 500, body: { message: 'Boom' } };
  await executeBtn.click();
  await expect(runsBlock.locator('[data-testid="runs-error"]'), 'a 5xx without detail uses the HTTP wording')
    .toHaveText('Could not start a run. Request failed (HTTP 500).');
  const pollsBeforeRefusalTick = pollCount(goingRunId);
  // The earlier run's answer brings a new step, so the block is drawn again.
  runDetails.get(goingRunId).steps = [{ label: 'Extract', status: 'success' }, { label: 'Load', status: 'running' }];
  await tick(2000);
  expect(pollCount(goingRunId), 'the earlier run is still followed after the refusals')
    .toBeGreaterThan(pollsBeforeRefusalTick);
  await expect(runsBlock.locator('[data-testid="run-step-row"]'), 'the new step of the earlier run is drawn')
    .toHaveText(['Extract', 'Load']);
  await expect(runsBlock.locator('[data-testid="runs-error"]'), 'the refusal line stays while the block is drawn again')
    .toHaveText('Could not start a run. Request failed (HTTP 500).');
  expect(await standsBelowHeadingLine('runs-error'), 'the refusal line still stands right below the heading line').toBe(true);
  await executeBtn.click();
  await expect(runsBlock.locator('[data-testid="runs-error"]'), 'a later start clears the refusal line').toHaveCount(0);

  // A re-read that already lists the run while its start is out: the run
  // that was started is listed once, and first.
  await expect(executeBtn, 'the last start is done').not.toHaveAttribute('aria-disabled');
  listRunOnCreate = true;
  holdNextExecute = true;
  const startsBeforeReread = executeStarts.length;
  await executeBtn.click();
  await expect.poll(() => executeStarts.length, 'the start is out').toBe(startsBeforeReread + 1);
  listRunOnCreate = false;
  const rereadRunId = executeStarts[executeStarts.length - 1];
  const rereadRows = runsBlock.locator('[data-testid="run-row"][data-id="' + rereadRunId + '"]');
  await row('seq-alpha').click();
  await expect(rereadRows, 'the re-read lists the run').toHaveCount(1);
  await releaseHeld();
  await expect(runsBlock.locator('[data-testid="run-step-row"]'), 'the started run shows its step').toHaveText('Extract');
  await expect(runRows.first(), 'the started run comes first').toHaveAttribute('data-id', rereadRunId);
  await expect(rereadRows, 'the started run is listed once').toHaveCount(1);

  // ---- Following: two at once, schedule and never-started ------------
  pollRequests.length = 0;
  // The steps of the newest followed run are asked for at once. The answer
  // is held: until it comes, nothing is said of them.
  holdNextRunDetailFor = 'run-follow-sched';
  await row('seq-follow').click();
  await expect(runRows, 'four runs are listed').toHaveCount(4);
  await expect(runsBlock.locator('[data-testid="run-row"][data-id="run-follow-sched"] [data-testid="run-name"]'), 'a schedule run reads By schedule').toHaveText('By schedule');
  await expect(runsBlock.locator('[data-testid="run-row"][data-id="run-follow-hand"] [data-testid="run-name"]'), 'a run-<digits> name reads By hand').toHaveText('By hand');
  await expect(runsBlock.locator('[data-testid="run-row"][data-id="run-follow-done"] [data-testid="run-name"]'), 'every other name stands as it is').toHaveText('Finished run');
  await expect.poll(() => pollCount('run-follow-sched'), 'the first followed run is asked for at once').toBe(1);
  expect(pollCount('run-follow-hand'), 'only the steps run is asked for at once').toBe(0);
  expect(pollCount('run-follow-lost'), 'the run below the first finished one is not asked for').toBe(0);
  await settle(250);
  expect(await stepsSaid(), 'until the answer comes nothing is said of the steps').toBe('');
  await releaseHeld();
  await expect(runsBlock.locator('[data-testid="run-step-row"]'), 'the steps run shows its steps').toHaveText('Extract');
  const ageBefore = await runsBlock.locator('[data-testid="run-age"]').first().textContent();
  await tick(2000);
  expect(pollCount('run-follow-sched'), 'the schedule run is asked for on the tick').toBe(2);
  expect(pollCount('run-follow-hand'), 'the second followed run is asked for on the tick').toBe(1);
  expect(pollCount('run-follow-lost'), 'the never-started run below the finished one stays alone').toBe(0);
  expect(pollCount('run-follow-done'), 'the finished run is not asked for').toBe(0);
  const ageAfter = await runsBlock.locator('[data-testid="run-age"]').first().textContent();
  expect(ageAfter, 'the age goes on with each answer').not.toBe(ageBefore);

  // A held answer: no second question for that run until it arrives.
  holdNextRunDetailFor = 'run-follow-sched';
  followSchedule.steps = [{ label: 'Extract', status: 'success' }, { label: 'Load', status: 'running' }];
  await tick(2000);
  expect(pollCount('run-follow-sched'), 'the held answer is asked for once').toBe(3);
  await tick(2000);
  expect(pollCount('run-follow-sched'), 'no question goes out while the answer is missing').toBe(3);
  await releaseHeld();
  await expect(runsBlock.locator('[data-testid="run-step-row"]'), 'the held answer draws its steps').toHaveText(['Extract', 'Load']);
  await expect(runsBlock.locator('[data-testid="run-step-state"]'), 'each state stands beside its step').toHaveText(['Done', 'Running']);

  // Another tool: the section's hidden attribute stops the ticks.
  const pollsBeforeToolHidden = pollRequests.length;
  await page.evaluate(() => {
    // The shell re-asserts the active tool's visibility, so hold its
    // observer still for the moment the section is hidden directly.
    if (window.Shell && window.Shell._sectionObserver) window.Shell._sectionObserver.disconnect();
    document.querySelector('section.wh-panel.seq-tool').hidden = true;
  });
  await expect(page.locator('section.wh-panel.seq-tool'), 'the section is hidden').toHaveAttribute('hidden', '');
  await tick(2000);
  expect(pollRequests.length, 'no question goes out while another tool is in front').toBe(pollsBeforeToolHidden);
  await page.evaluate(() => {
    document.querySelector('section.wh-panel.seq-tool').hidden = false;
    if (window.Shell && typeof window.Shell._watchSectionVisibility === 'function') {
      window.Shell._watchSectionVisibility();
    }
  });
  await tick(2000);
  expect(pollRequests.length, 'the ticks resume when the tool returns').toBeGreaterThan(pollsBeforeToolHidden);

  // A hidden tab: document.hidden stops the ticks.
  const pollsBeforeTabHidden = pollRequests.length;
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true, writable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await tick(2000);
  expect(pollRequests.length, 'no question goes out while the tab is hidden').toBe(pollsBeforeTabHidden);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true, writable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await tick(2000);
  expect(pollRequests.length, 'the ticks resume when the tab returns').toBeGreaterThan(pollsBeforeTabHidden);

  // A refused poll ends asking for that run alone; the healthy run
  // keeps being polled, and Retry asks at once, then every 2 s again.
  pollRefusals.set('run-follow-sched', [{ status: 500, body: { detail: 'Poll boom' } }]);
  await tick(2000);
  await expect(runsBlock.locator('[data-testid="runs-load-error"]'), 'the refused poll shows its note').toBeVisible();
  expect(await standsBelowHeadingLine('runs-load-error'), 'the note stands right below the heading line, above the steps and the history').toBe(true);
  const handPollsAtFailure = pollCount('run-follow-hand');
  const schedPollsAtFailure = pollCount('run-follow-sched');
  // The healthy run's answer changes, so the block is drawn again.
  followHand.status = 'running';
  await tick(2000);
  expect(pollCount('run-follow-hand'), 'the healthy followed run keeps being polled').toBeGreaterThan(handPollsAtFailure);
  expect(pollCount('run-follow-sched'), 'the failed run waits for its Retry').toBe(schedPollsAtFailure);
  await expect(runsBlock.locator('[data-testid="run-row"][data-id="run-follow-hand"] [data-testid="run-status"]'), 'the healthy run\'s answer is drawn')
    .toHaveText('running');
  await expect(runsBlock.locator('[data-testid="runs-load-error"]'), 'the note stays while the block is drawn again').toBeVisible();
  await runsBlock.locator('[data-testid="runs-retry"]').click();
  await expect.poll(() => pollCount('run-follow-sched'), 'Retry asks at once').toBe(schedPollsAtFailure + 1);
  await expect(runsBlock.locator('[data-testid="runs-load-error"]'), 'the note is gone after Retry').toHaveCount(0);
  // A question still out holds the next one back: the retried
  // question's answer is in before the clock moves on.
  await settle(250);
  await tick(2000);
  expect(pollCount('run-follow-sched'), 'the retried run is asked for every 2 s again').toBe(schedPollsAtFailure + 2);

  // Every state word, and no word where a reason stands below the name.
  followSchedule.steps = [
    { label: 'Run step', status: 'running' },
    { label: 'Done step', status: 'success' },
    { label: 'Failed step', status: 'failed' },
    { label: 'Skipped step', status: 'skipped' },
    { label: 'Reason step', status: 'failed', error_detail: 'it broke' },
    { label: 'Pending step', status: 'pending' },
  ];
  await tick(2000);
  await expect(runsBlock.locator('[data-testid="run-step-state"]'), 'every state word, in step order')
    .toHaveText(['Running', 'Done', 'Failed', 'Skipped']);
  await expect(runsBlock.locator('[data-testid="run-step-row"][data-status="failed"] [data-testid="run-step-why"]'), 'the reason stands below its step')
    .toHaveText(['Failed: it broke']);
  expect(await runsBlock.locator('[data-testid="run-step-row"][data-status="failed"]').evaluateAll((rows) => rows.map((r) => !!r.parentElement.querySelector('[data-testid="run-step-state"]'))),
    'the reasoned step carries no state word').toEqual([true, false]);

  // The runs-region keeps its scroll and keyboard while steps change.
  followSchedule.steps = [{ label: 'Changed step', status: 'running' }];
  const regionBefore = await page.locator('[data-testid="runs-region"]').evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    el.__marker = 'region-1';
    return el.scrollTop;
  });
  await page.locator('[data-testid="runs-region"]').focus();
  await tick(2000);
  await expect(runsBlock.locator('[data-testid="run-step-row"]'), 'the steps change').toHaveText('Changed step');
  expect(await page.locator('[data-testid="runs-region"]').evaluate((el) => el.__marker), 'the same runs-region element').toBe('region-1');
  expect(await page.locator('[data-testid="runs-region"]').evaluate((el) => el.scrollTop), 'the region keeps its scroll').toBe(regionBefore);
  await expect(page.locator('[data-testid="runs-region"]'), 'the keyboard stays on the region').toBeFocused();

  // An answer that changes nothing else still moves the age on.
  const schedAge = runsBlock.locator('[data-testid="run-row"][data-id="run-follow-sched"] [data-testid="run-age"]');
  const ageBeforeQuiet = await schedAge.textContent();
  await tick(2000);
  expect(await schedAge.textContent(), 'the age goes on with an answer that changes nothing else').not.toBe(ageBeforeQuiet);

  // Another sequence stops the following.
  const followPollsBeforeSwitch = pollRequests.filter((id) => id.startsWith('run-follow-')).length;
  await row('seq-beta').click();
  await tick(2000);
  expect(pollRequests.filter((id) => id.startsWith('run-follow-')).length, 'no following after another sequence is chosen').toBe(followPollsBeforeSwitch);

  // ---- A sequence without steps: a line below its flow says so -------
  flows['seq-created-1'] = [];
  await row('seq-created-1').click();
  await expect(page.locator('[data-testid="sequence-detail"] [data-testid="flow-empty"]'), 'a sequence without steps says so')
    .toHaveText('This sequence has no steps yet.');
  expect(await page.evaluate(() => {
    const detail = document.querySelector('[data-testid="sequence-detail"]');
    const empty = detail && detail.querySelector('[data-testid="flow-empty"]');
    const end = detail && detail.querySelector('[data-testid="flow-end"]');
    if (!empty || !end) return null;
    return empty.getBoundingClientRect().top >= end.getBoundingClientRect().bottom - 1;
  }), 'the line stands below the flow').toBe(true);

  // ---- Layout: flow, heading line, step words, no sideways scroll ----
  const layoutInfo = () => page.evaluate(() => {
    const section = document.querySelector('section.wh-panel.seq-tool');
    if (!section) return null;
    const pane = section.querySelector('[data-testid="seq-detail-pane"]');
    const detail = section.querySelector('[data-testid="sequence-detail"]');
    if (!pane || !detail) return null;
    const paneRect = pane.getBoundingClientRect();
    const nodes = Array.from(detail.querySelectorAll('.wh-flow-node'));
    if (nodes.length === 0) return null;
    const start = detail.querySelector('[data-testid="flow-start"]');
    const end = detail.querySelector('[data-testid="flow-end"]');
    const longNode = nodes.find((el) => el.textContent.length === 74);
    const heading = section.querySelector('[data-testid="runs-heading"]');
    const execute = section.querySelector('[data-testid="sequence-execute"]');
    if (!start || !end || !longNode || !heading || !execute) return null;
    const startStyle = getComputedStyle(start);
    const endStyle = getComputedStyle(end);
    return {
      allInside: nodes.every((el) => {
        const r = el.getBoundingClientRect();
        return r.left >= paneRect.left - 1 && r.right <= paneRect.right + 1 && r.top >= paneRect.top - 1 && r.bottom <= paneRect.bottom + 1;
      }),
      longInside: (() => { const r = longNode.getBoundingClientRect(); return r.left >= paneRect.left - 1 && r.right <= paneRect.right + 1 && longNode.scrollWidth <= longNode.clientWidth + 1 && longNode.textContent.length === 74; })(),
      startText: start.textContent,
      endText: end.textContent,
      startAndEndAlike: startStyle.backgroundColor === endStyle.backgroundColor && startStyle.borderColor === endStyle.borderColor && startStyle.color === endStyle.color,
      headingTop: heading.getBoundingClientRect().top,
      headingBottom: heading.getBoundingClientRect().bottom,
      executeTop: execute.getBoundingClientRect().top,
      executeBottom: execute.getBoundingClientRect().bottom,
      executeRight: execute.getBoundingClientRect().right,
      paneRight: paneRect.right,
      paneBottom: paneRect.top + pane.clientTop + pane.clientHeight,
      paneScrollTop: pane.scrollTop,
      viewportHeight: window.innerHeight,
    };
  });
  const stateBesideInfo = () => page.evaluate(() => {
    const section = document.querySelector('section.wh-panel.seq-tool');
    if (!section) return null;
    const states = Array.from(section.querySelectorAll('[data-testid="run-step-state"]'));
    if (states.length === 0) return null;
    return states.every((state) => {
      const rowEl = state.parentElement && state.parentElement.querySelector('[data-testid="run-step-row"]');
      if (!rowEl) return false;
      const a = rowEl.getBoundingClientRect();
      const b = state.getBoundingClientRect();
      return b.top >= a.top - 1 && b.bottom <= a.bottom + 1 && b.left >= a.right - 1;
    });
  });
  const longRunStepInside = () => page.evaluate(() => {
    const section = document.querySelector('section.wh-panel.seq-tool');
    if (!section) return null;
    const pane = section.querySelector('[data-testid="seq-detail-pane"]');
    const rowEl = Array.from(section.querySelectorAll('[data-testid="run-step-row"]'))
      .find((el) => el.textContent.trim().length === 74);
    if (!pane || !rowEl) return null;
    const r = rowEl.getBoundingClientRect();
    const paneRect = pane.getBoundingClientRect();
    return r.left >= paneRect.left - 1 && r.right <= paneRect.right + 1
      && rowEl.scrollWidth <= rowEl.clientWidth + 1;
  });
  const pageSideways = () => page.evaluate(() => {
    const section = document.querySelector('section.wh-panel.seq-tool');
    if (!section) return null;
    const pane = section.querySelector('[data-testid="seq-detail-pane"]');
    const listPane = section.querySelector('[data-testid="seq-list-pane"]');
    const region = section.querySelector('[data-testid="runs-region"]');
    if (!pane || !listPane) return null;
    return {
      doc: document.documentElement.scrollWidth <= window.innerWidth + 1,
      body: document.body.scrollWidth <= window.innerWidth + 1,
      detail: pane.scrollWidth <= pane.clientWidth + 1,
      list: listPane.scrollWidth <= listPane.clientWidth + 1,
      regionScrollsOnly: !region || region.scrollWidth >= region.clientWidth,
    };
  });
  // The words of who started a run, each with the number of lines it takes.
  const runNameLines = () => page.evaluate(() => {
    const out = [];
    for (const id of ['run-layout-1', 'run-layout-2']) {
      const cell = document.querySelector('[data-testid="sequence-runs"] [data-testid="run-row"][data-id="' + id + '"] [data-testid="run-name"]');
      if (!cell) return null;
      const tops = [];
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        if (!walker.currentNode.data.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(walker.currentNode);
        for (const rect of range.getClientRects()) if (rect.width > 0) tops.push(rect.top);
      }
      tops.sort((a, b) => a - b);
      out.push([cell.textContent.trim(), tops.filter((top, k) => k === 0 || top - tops[k - 1] > 4).length]);
    }
    return out;
  });
  for (const size of [
    { width: 1440, height: 900 }, { width: 1366, height: 650 }, { width: 1280, height: 720 },
    { width: 1024, height: 768 }, { width: 390, height: 844 }, { width: 320, height: 640 },
  ]) {
    await page.setViewportSize(size);
    followSchedule.status = 'running';
    followSchedule.steps = [
      { label: LONG_RUN_STEP, status: 'running' },
      { label: 'Load', status: 'success' },
    ];
    await row('seq-follow').click();
    await expect.poll(() => stateBesideInfo(), 'step words stand beside their steps at ' + size.width + 'px').toBe(true);
    await expect.poll(() => longRunStepInside(), 'the long run-step name breaks inside its row at ' + size.width + 'px').toBe(true);
    await row('seq-layout').click();
    await expect(page.locator('[data-testid="sequence-detail"] [data-testid="flow-step"]'), 'seven steps at ' + size.width + 'px').toHaveCount(7);
    await expect(runRows, 'forty runs at ' + size.width + 'px').toHaveCount(40);
    await expect(runsBlock.locator('[data-testid="run-row"][data-id="run-layout-3"] [data-testid="run-name"]'), 'a name of run- and more than digits stands as it is')
      .toHaveText('run-3333b');
    let nameLines = null;
    await expect.poll(async () => { nameLines = await runNameLines(); return nameLines !== null; }, 'who started a run is readable at ' + size.width + 'px').toBe(true);
    expect(nameLines, '"By schedule" and "By hand" each stand in one line at ' + size.width + 'px').toEqual([['By schedule', 1], ['By hand', 1]]);
    await expect(page.locator('[data-testid="flow-empty"]'), 'no empty-flow line with steps').toHaveCount(0);
    await page.evaluate(() => {
      const pane = document.querySelector('[data-testid="seq-detail-pane"]');
      if (pane) pane.scrollTop = 0;
    });
    let info = null;
    await expect.poll(async () => { info = await layoutInfo(); return info !== null; }, 'the layout is readable at ' + size.width + 'px').toBe(true);
    expect(info.allInside, 'no part of the flow leaves the pane at ' + size.width + 'px').toBe(true);
    expect(info.longInside, 'the 74-character step breaks inside its box at ' + size.width + 'px').toBe(true);
    expect(info.startText, 'Start says Start').toBe('Start');
    expect(info.endText, 'End says End').toBe('End');
    expect(info.startAndEndAlike, 'Start and End look alike').toBe(true);
    // On the heading's line: the middle of the heading lies within the height of "Execute".
    const headingMiddle = (info.headingTop + info.headingBottom) / 2;
    expect(headingMiddle, 'Execute ends the heading line at ' + size.width + 'px').toBeGreaterThanOrEqual(info.executeTop);
    expect(headingMiddle, 'Execute ends the heading line at ' + size.width + 'px').toBeLessThanOrEqual(info.executeBottom);
    expect(info.executeRight, 'Execute ends the line at ' + size.width + 'px').toBeGreaterThan(info.paneRight - 80);
    if (size.width >= 1024) {
      // Whole, in the part of the pane that is seen.
      expect(info.executeBottom, 'Execute is seen without scrolling at ' + size.width + 'x' + size.height).toBeLessThanOrEqual(info.paneBottom + 1);
      expect(info.paneScrollTop, 'the detail pane is not scrolled at ' + size.width + 'px').toBe(0);
    }
    const sideways = await pageSideways();
    expect(sideways, 'nothing scrolls sideways but the runs table at ' + size.width + 'px').toEqual({
      doc: true, body: true, detail: true, list: true, regionScrollsOnly: true,
    });
  }

  // ---- A run started on a long history: the history goes to its top --
  // The layout leaves the forty runs of seq-layout chosen.
  await page.setViewportSize({ width: 1366, height: 650 });
  await expect(runRows, 'the long history is listed').toHaveCount(40);
  const longHistory = page.locator('[data-testid="runs-region"]');
  const scrolledTo = await longHistory.evaluate((el) => {
    el.scrollTop = 300;
    return el.scrollTop;
  });
  expect(scrolledTo, 'the long history can be scrolled').toBeGreaterThan(0);
  await executeBtn.click();
  await expect(runRows, 'the started run is listed with the forty').toHaveCount(41);
  await expect.poll(() => longHistory.evaluate((el) => el.scrollTop), 'the history goes to its top').toBe(0);

  // ---- A user without the role: same steps, no Execute ----------------
  currentToken = VIEWER_JWT;
  meBody = VIEWER_ME;
  meAuthorizations.length = 0;
  const createsBeforeViewer = sequenceCreates.length;
  await page.goto('/');
  await page.goto('/studio.html?panel=sequences#access_token=' + encodeURIComponent(VIEWER_JWT) + '&state=' + BOOT_STATE);
  await expect(page.locator('#auth-status'), 'signed in as the non-admin').toContainText('Signed in · user');
  await pauseNow();
  await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the non-admin').toContain('Bearer ' + VIEWER_JWT);
  await expect(page.locator('[data-testid="sequence-row"]'), 'the sequences still render').toHaveCount(sequences.length);
  await row('seq-alpha').click();
  await expect(runsBlock.locator('[data-testid="runs-heading"]'), 'the run history still renders').toHaveText('Run history');
  await expect(executeBtn, 'no Execute for a non-admin').toHaveCount(0);
  await expect(page.locator('[data-requires-role="admin"]'), 'no admin-only control for a non-admin').toHaveCount(0);
  await expect(page.locator('[data-testid="sequence-detail"] [data-testid="flow-step"]'), 'the flow still renders').toHaveCount(3);
  await nameInput.fill('Viewer name');
  await page.keyboard.press('Enter');
  await settle(200);
  expect(sequenceCreates.length, 'Enter in the name field sends nothing for a non-admin').toBe(createsBeforeViewer);
  expect(pageErrors, 'no page error was raised').toEqual([]);
});
