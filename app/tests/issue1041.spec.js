'use strict';

// Proof for issue #1041 — the sequences tool's empty list holds the
// shared empty state.  A list with no sequence — an empty answer, or
// one that holds only null entries — puts, in place of the line, one
// element of class "wh-empty-state" (data-testid "sequences-empty", as
// before) on the page: the h3.wh-empty-state-title "No load sequences
// yet"; the p.wh-empty-state-copy's one sentence — for an admin,
// "Sequences appear here as you create them above; each runs its
// pipelines in step order.", for anyone else, "Sequences appear here
// once an admin creates one; each runs its pipelines in step order." —
// and, for an admin only, a "Create a sequence" button (data-testid
// "sequences-start"), whose press moves the focus to the Sequence name
// field above the list; there is nothing else in the state to press.
// Both empty-list conditions render the same shared markup.  The
// tool's stylesheet no longer names the empty list, so the shared
// style alone styles it, and the start control remains wired and
// usable after any re-render of the list, including repeated renders
// of the empty state.  The Sequence name field, Create sequence, the
// error note with its Retry and the skeleton rows do not change.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, /api/auth/me answering for an admin, then for a user without
// the admin role; the sequences read (/api/load-sequences), answered
// with the list the test plans; a sequence's create answered with it,
// and the read lists it from then on; a sequence's flow read answered
// with a BPMN document that holds two processes; [] for any other
// read.  The test
// signs in through #access_token= in the URL, at
// /studio.html?panel=sequences (1440x900), and in order: an admin,
// with no sequences — the empty state has its heading and the admin's
// sentence, each centred in the region within 2 px, and the "Create a
// sequence" button, which moves the focus to the Sequence name field
// when pressed.  Once a sequence is created, its row replaces the
// empty state.  Choosing the row shows its flow: the document's
// second process's task stays off the diagram — only the first
// process's steps render.  A second create, whose read the test
// plans to fail,
// leaves the list's error note, and its Retry's read, planned empty,
// renders the empty state again in this document — the start control
// is still wired, so the press still moves the focus.  An answer that
// holds only a null entry, after a fresh sign-in: the same empty
// state, once.  A user without the admin role, with no sequences,
// after a fresh sign-in, booted the production way — the token in the
// URL hash answering the tab's pending-login state, with /api/auth/
// config and /api/auth/me mocked for that user — sees that user's
// sentence and nothing to press, the admin-only controls absent while
// the page still renders.  No page error is raised.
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
const ADMIN_JWT = 'ca1041-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1041-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

const ADMIN_COPY =
  'Sequences appear here as you create them above; each runs its pipelines in step order.';
const USER_COPY =
  'Sequences appear here once an admin creates one; each runs its pipelines in step order.';

// The one sequence the test plans; its create is answered with it and
// the read lists it from then on.
const SEQ = {
  id: 'seq-1041-1',
  name: 'Nightly warehouse load',
  description: null,
  created_at: '2026-12-01T00:00:00',
  updated_at: '2026-12-01T00:00:00',
  schedule_cadence: null,
  schedule_enabled: null,
  last_fired_at: null,
};

// The created sequence's flow: the flow read's answer is a BPMN
// document that holds two processes; the flow shows only the first
// process's steps.
const BPMN_XML =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="def_1041">' +
  '<bpmn:process id="proc_1041_main">' +
  '<bpmn:serviceTask name="Extract nightly"/>' +
  '<bpmn:serviceTask name="Load nightly"/>' +
  '</bpmn:process>' +
  '<bpmn:process id="proc_1041_audit">' +
  '<bpmn:serviceTask name="Audit housekeeping"/>' +
  '</bpmn:process>' +
  '</bpmn:definitions>';

test('issue1041 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so the token in the hash is judged against it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  // One route for every API call.  The mock's state is planned by the
  // test as it walks the panel: the sequences read answers the planned
  // list (or the planned refusal), a create answers with the planned
  // sequence, and [] answers any other read.
  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];
  const reads = [];
  const creates = [];
  let plannedList = [];
  let failNextRead = false;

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
    if (/^\/api\/load-sequences\/[^/]+\/bpmn$/.test(url.pathname)) {
      return json(200, { process_key: 'proc_1041_main', bpmn_xml: BPMN_XML });
    }
    if (url.pathname === '/api/load-sequences') {
      if (request.method() === 'POST') {
        creates.push(url.href);
        return json(201, SEQ);
      }
      reads.push(url.href);
      if (failNextRead) return json(500, { detail: 'The read is planned to fail.' });
      return json(200, plannedList);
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

  const rowsRegion = page.locator('[data-testid="sequences"]');
  const empty = page.locator('[data-testid="sequences-empty"]');
  const nameInput = page.locator('[data-testid="sequence-name-input"]');
  const createBtn = page.locator('[data-testid="sequence-create"]');

  // ------------------------------------------------------------------
  // An admin, with no sequences: the empty state has its heading and
  // the admin's sentence, each centred in the region within 2 px, and
  // the "Create a sequence" button, which moves the focus to the
  // Sequence name field when pressed.  The Sequence name field and
  // Create sequence do not change.
  // ------------------------------------------------------------------
  plannedList = [];
  expectedToken = ADMIN_JWT;
  meBody = ADMIN_ME;
  await signIn(ADMIN_JWT);

  await expect(rowsRegion, 'the list region renders for the admin').toBeVisible();

  await expect(empty, 'the empty state, in place of the line').toBeVisible();
  await expect(empty).toHaveClass(/wh-empty-state/);
  await expect(empty.locator('h3.wh-empty-state-title')).toHaveText('No load sequences yet');
  await expect(empty.locator('p.wh-empty-state-copy')).toHaveText(ADMIN_COPY);
  expect(
    await empty.evaluate((el) => el.parentElement.getAttribute('data-testid')),
    'the empty state is in the list region'
  ).toBe('sequences');
  await expect(rowsRegion.locator('.wh-empty-state'), 'one empty state in the region').toHaveCount(1);

  // The heading and the sentence are each centred in the region within
  // 2 px — horizontal centring only, on the text's own box: the
  // element's block box can span the region's width, so its centre
  // would read "centred" even when the text is not.
  const centre = await page.evaluate(() => {
    const region = document.querySelector('[data-testid="sequences"]').getBoundingClientRect();
    const textCx = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = range.getBoundingClientRect();
      return box.left + box.width / 2;
    };
    const state = document.querySelector('[data-testid="sequences-empty"]');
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

  // The admin's start control: the only thing in the state to press.
  const startBtn = empty.locator('[data-testid="sequences-start"]');
  await expect(startBtn, 'the "Create a sequence" button').toBeVisible();
  await expect(startBtn).toHaveAttribute('type', 'button');
  await expect(startBtn).toHaveClass(/btn/);
  await expect(startBtn).toHaveClass(/btn-secondary/);
  await expect(startBtn).toHaveText('Create a sequence');
  await expect(
    empty.locator('a, button, input, select, textarea'),
    'nothing else to press'
  ).toHaveCount(1);

  await expect(nameInput, 'the Sequence name field').toBeVisible();
  await expect(createBtn, 'the Create sequence button').toBeVisible();

  const adminEmptyMarkup = await empty.evaluate((el) => el.innerHTML);

  // Pressing the start control moves the focus to the name field.
  await startBtn.click();
  await expect(nameInput, 'the focus is in the Sequence name field').toBeFocused();

  // A sequence is created: its row replaces the empty state.
  plannedList = [SEQ];
  await nameInput.fill(SEQ.name);
  await createBtn.click();
  const seqRow = page.locator('[data-testid="sequence-row"][data-id="' + SEQ.id + '"]');
  await expect(seqRow, 'the created sequence\'s row').toBeVisible();
  await expect(seqRow).toHaveText(SEQ.name);
  await expect(empty, 'the empty state is gone').toHaveCount(0);
  expect(reads, 'the boot read and the read after the create').toHaveLength(2);
  expect(creates, 'the create is sent once').toHaveLength(1);

  // ------------------------------------------------------------------
  // Choosing the created row shows its flow: the flow read's answer
  // is a BPMN document that holds two processes, and the flow shows
  // only the first process's steps — the other process's task stays
  // off the diagram.
  // ------------------------------------------------------------------
  await seqRow.click();
  const flowSteps = page.locator('[data-testid="sequence-detail"] [data-testid="flow-step"]');
  await expect(flowSteps, 'the flow shows the first process\'s steps').toHaveCount(2);
  await expect(flowSteps).toHaveText(['Extract nightly', 'Load nightly']);
  await expect(
    page.locator('[data-testid="sequence-detail"] [data-testid="flow-start"]'),
    'the flow keeps its start'
  ).toHaveCount(1);
  await expect(
    page.locator('[data-testid="sequence-detail"] [data-testid="flow-end"]'),
    'the flow keeps its end'
  ).toHaveCount(1);
  await expect(
    page.locator('[data-testid="sequence-detail"]'),
    'the second process\'s task stays off the diagram'
  ).not.toContainText('Audit housekeeping');

  // ------------------------------------------------------------------
  // A second create, whose read the test plans to fail: the list's
  // error note with its Retry, the name field and Create staying in
  // place.  The Retry's read, planned empty, renders the empty state
  // again in this document — the start control is still wired, so the
  // press still moves the focus to the name field.
  // ------------------------------------------------------------------
  plannedList = [];
  failNextRead = true;
  await nameInput.fill('Second sequence');
  await createBtn.click();
  const loadError = page.locator('[data-testid="sequences-load-error"]');
  await expect(loadError, 'the failed read\'s note').toBeVisible();
  await expect(loadError.locator('[data-testid="sequences-error"]')).toHaveText(
    'Could not load sequences.'
  );
  const retryBtn = page.locator('[data-testid="sequences-retry"]');
  await expect(retryBtn, 'the note\'s Retry').toBeVisible();
  await expect(nameInput, 'the Sequence name field stays in place').toBeVisible();
  await expect(createBtn, 'Create sequence stays in place').toBeVisible();

  failNextRead = false;
  await retryBtn.click();
  await expect(empty, 'the empty state, rendered again in this document').toBeVisible();
  await expect(empty).toHaveClass(/wh-empty-state/);
  await expect(empty.locator('h3.wh-empty-state-title')).toHaveText('No load sequences yet');
  await expect(empty.locator('p.wh-empty-state-copy')).toHaveText(ADMIN_COPY);
  const startBtnAgain = empty.locator('[data-testid="sequences-start"]');
  await expect(
    startBtnAgain,
    'the start control, still present after the re-render'
  ).toBeVisible();
  await startBtnAgain.click();
  await expect(nameInput, 'the press still moves the focus to the name field').toBeFocused();
  expect(reads, 'the failed read and the Retry\'s read are counted').toHaveLength(4);
  expect(creates, 'the second create is sent').toHaveLength(2);

  // ------------------------------------------------------------------
  // An answer that holds only a null entry, after a fresh sign-in:
  // the same empty state, once — no row for the null hole.
  // ------------------------------------------------------------------
  plannedList = [null];
  await signIn(ADMIN_JWT);
  await expect(empty, 'the empty state for the all-null answer').toBeVisible();
  await expect(empty).toHaveClass(/wh-empty-state/);
  await expect(empty, 'the empty state, once').toHaveCount(1);
  await expect(rowsRegion.locator('.wh-empty-state'), 'one empty state in the region').toHaveCount(1);
  await expect(empty.locator('h3.wh-empty-state-title')).toHaveText('No load sequences yet');
  await expect(empty.locator('p.wh-empty-state-copy')).toHaveText(ADMIN_COPY);
  await expect(
    empty.locator('[data-testid="sequences-start"]'),
    'the start control for the admin'
  ).toHaveCount(1);
  expect(await empty.evaluate((el) => el.innerHTML), 'the same shared markup as the no-items state')
    .toBe(adminEmptyMarkup);
  await expect(page.locator('[data-testid="sequence-row"]'), 'no row for the null hole').toHaveCount(0);
  expect(reads, 'the fresh sign-in\'s read').toHaveLength(5);

  // ------------------------------------------------------------------
  // A user without the admin role, with no sequences, after a fresh
  // sign-in, booted the production way — the token in the URL hash
  // answering the tab's pending-login state, /api/auth/config and
  // /api/auth/me mocked for that user: that user's sentence, and
  // nothing to press, the admin-only controls absent while the page
  // still renders.
  // ------------------------------------------------------------------
  plannedList = [];
  expectedToken = USER_JWT;
  meBody = USER_ME;
  await signIn(USER_JWT);

  const userEmpty = page.locator('[data-testid="sequences-empty"]');
  await expect(userEmpty, 'the empty state for the user').toBeVisible();
  await expect(userEmpty).toHaveClass(/wh-empty-state/);
  await expect(userEmpty.locator('h3.wh-empty-state-title')).toHaveText('No load sequences yet');
  await expect(userEmpty.locator('p.wh-empty-state-copy')).toHaveText(USER_COPY);
  await expect(
    userEmpty.locator('a, button, input, select, textarea'),
    'nothing to press'
  ).toHaveCount(0);
  await expect(page.locator('[data-testid="sequences-start"]'), 'no start control for the user')
    .toHaveCount(0);
  await expect(createBtn, 'no Create sequence for the user').toHaveCount(0);

  // Anchor on the other tools' terminal states before the no-admin-
  // control check, so a delayed render still in flight cannot read as
  // absent: the sources' empty note and the inbox's empty note.
  await expect(page.locator('#sources')).toContainText(/No sources yet/);
  await expect(page.locator('#inbox')).toContainText('No pending suggestions');
  await expect(page.locator('[data-requires-role="admin"]'), 'the admin-only controls are absent')
    .toHaveCount(0);

  await expect(page.locator('[data-testid="sidebar"]'), 'the page still renders').toBeVisible();
  await expect(nameInput, 'the name field still renders for the user').toBeVisible();
  expect(reads, 'the user\'s boot read').toHaveLength(6);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
