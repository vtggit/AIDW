'use strict';

// Proof for issue #1199 — a run's reason and a step's reason are
// shown where they belong, without widening the table or the panes.
// The API is mocked through one page.route('**/api/**').  The test
// signs in as an admin at 1280 x 720, in order: a sequence with no
// reasons has three run rows; a sequence with a reason on its first
// run has a fourth row behind that run, with the exact text over the
// whole table width in the risk colour, markup as text, no taller
// rows and no sideways scroll; a 700-letter reason with no space
// still scrolls nowhere sideways and leaves the sequence list as
// wide as before; a run is started and followed — its steps show
// "Failed: " and "Skipped: " with their reasons, one over 500
// letters, and the list keeps its width; a poll that adds the failed
// step's reason while the run is still running draws it, and once
// the run has failed the history carries its reason behind it; at
// 375 x 812 the page does not scroll sideways, the whole reason
// stays in view before and after the region scrolls to its end, and
// the detail pane holds all it holds.  No page error is raised.

const { test, expect } = require('@playwright/test');

test.setTimeout(90 * 1000);

const BOOT_STATE = 'ca-1199';
const ADMIN_JWT = 'ca1199-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

const SEQ_NO_REASON = 'seq-1199-no-reason';
const SEQ_WITH_REASON = 'seq-1199-with-reason';
const SEQ_LONG = 'seq-1199-long';
const SEQ_EXEC = 'seq-1199-exec';

const SEQUENCES = [
  { id: SEQ_NO_REASON, name: 'No reason runs', description: 'runs without reasons' },
  { id: SEQ_WITH_REASON, name: 'Reason on first run', description: 'first run has a reason' },
  { id: SEQ_LONG, name: 'Long reason', description: 'a long reason with no spaces' },
  { id: SEQ_EXEC, name: 'Executed run', description: 'the run started here' },
];

const STARTED = '2026-12-11T09:00:01+00:00';
const FINISHED = '2026-12-11T09:00:09+00:00';
const CREATED = '2026-12-11T09:00:00+00:00';

function historyRun(sequenceId, id, name, status, errorDetail) {
  const run = {
    id,
    sequence_id: sequenceId,
    name,
    status,
    started_at: STARTED,
    finished_at: FINISHED,
    created_at: CREATED,
    updated_at: CREATED,
  };
  if (errorDetail !== undefined) run.error_detail = errorDetail;
  return run;
}

const NO_REASON_RUNS = [
  historyRun(SEQ_NO_REASON, 'run-1199-nr-1', 'No reason run 1', 'completed', null),
  historyRun(SEQ_NO_REASON, 'run-1199-nr-2', 'No reason run 2', 'completed'),
  historyRun(SEQ_NO_REASON, 'run-1199-nr-3', 'No reason run 3', 'failed', '   '),
];

const MARKUP_REASON = 'Load failed: <b>bad</b> & "quoted" table';
const WITH_REASON_RUNS = [
  historyRun(SEQ_WITH_REASON, 'run-1199-wr-1', 'Reason run 1', 'failed', MARKUP_REASON),
  historyRun(SEQ_WITH_REASON, 'run-1199-wr-2', 'Reason run 2', 'completed', null),
  historyRun(SEQ_WITH_REASON, 'run-1199-wr-3', 'Reason run 3', 'completed'),
];

const LONG_REASON = 'q'.repeat(700);
const LONG_RUNS = [
  historyRun(SEQ_LONG, 'run-1199-long-1', 'Long reason run 1', 'failed', LONG_REASON),
  historyRun(SEQ_LONG, 'run-1199-long-2', 'Long reason run 2', 'completed', null),
];

const EXEC_HISTORY = [
  historyRun(SEQ_EXEC, 'run-1199-exec-history', 'Earlier run', 'completed'),
];

function bpmnFor(id) {
  return {
    process_key: 'proc_' + id,
    bpmn_xml:
      '<?xml version="1.0" encoding="UTF-8"?>'
      + '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="def_' + id + '">'
      + '<bpmn:process id="proc_' + id + '">'
      + '<bpmn:serviceTask name="Extract"/>'
      + '</bpmn:process>'
      + '</bpmn:definitions>',
  };
}

const EXEC_RUN_ID = 'run-1199-exec';
const CREATED_RUN = {
  id: EXEC_RUN_ID,
  name: EXEC_RUN_ID,
  sequence_id: SEQ_EXEC,
  status: 'pending',
  started_at: null,
  finished_at: null,
  created_at: CREATED,
  updated_at: CREATED,
};

const STEPS_NO_REASONS = [
  { label: 'Extract', status: 'success' },
  { label: 'Transform', status: 'failed' },
  { label: 'Load', status: 'skipped' },
];

const SUCCESS_REASON = 'Extract finished with a warning.';
const FAILED_STEP_REASON = 'Transform failed at step: ' + 'f'.repeat(540);
const SKIPPED_REASON = 'Load skipped because Transform failed.';

const STEPS_WITH_REASONS = [
  { label: 'Extract', status: 'success', error_detail: SUCCESS_REASON },
  { label: 'Transform', status: 'failed', error_detail: FAILED_STEP_REASON },
  { label: 'Load', status: 'skipped', error_detail: SKIPPED_REASON },
];

const EXECUTED_RUN = {
  id: EXEC_RUN_ID,
  name: EXEC_RUN_ID,
  sequence_id: SEQ_EXEC,
  status: 'running',
  started_at: STARTED,
  finished_at: null,
  created_at: CREATED,
  updated_at: CREATED,
  steps: STEPS_NO_REASONS,
};

const POLL_WITH_REASONS = {
  id: EXEC_RUN_ID,
  name: EXEC_RUN_ID,
  sequence_id: SEQ_EXEC,
  status: 'running',
  started_at: STARTED,
  finished_at: null,
  created_at: CREATED,
  updated_at: CREATED,
  steps: STEPS_WITH_REASONS,
};

const EXEC_RUN_REASON = 'Transform failed: upstream table missing.';
const POLL_FAILED = {
  id: EXEC_RUN_ID,
  name: EXEC_RUN_ID,
  sequence_id: SEQ_EXEC,
  status: 'failed',
  started_at: STARTED,
  finished_at: FINISHED,
  created_at: CREATED,
  updated_at: CREATED,
  error_detail: EXEC_RUN_REASON,
  steps: STEPS_WITH_REASONS,
};

test('issue1199 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-1199'));

  const meAuthorizations = [];
  let pollCount = 0;

  const runsFor = (sequenceId) => {
    if (sequenceId === SEQ_NO_REASON) return JSON.parse(JSON.stringify(NO_REASON_RUNS));
    if (sequenceId === SEQ_WITH_REASON) return JSON.parse(JSON.stringify(WITH_REASON_RUNS));
    if (sequenceId === SEQ_LONG) return JSON.parse(JSON.stringify(LONG_RUNS));
    if (sequenceId === SEQ_EXEC) return JSON.parse(JSON.stringify(EXEC_HISTORY));
    return [];
  };

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const auth = request.headers()['authorization'] || null;
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      meAuthorizations.push(auth);
      return auth === 'Bearer ' + ADMIN_JWT ? json(200, ADMIN_ME) : json(401, { detail: 'Not authenticated' });
    }
    if (auth !== 'Bearer ' + ADMIN_JWT) return json(401, { detail: 'Not authenticated' });
    if (method === 'GET' && url.pathname === '/api/load-sequences') return json(200, SEQUENCES);
    const bpmnMatch = url.pathname.match(/^\/api\/load-sequences\/([^/]+)\/bpmn$/);
    if (method === 'GET' && bpmnMatch) return json(200, bpmnFor(decodeURIComponent(bpmnMatch[1])));
    if (method === 'GET' && url.pathname === '/api/sequence-runs') {
      return json(200, runsFor(url.searchParams.get('sequence_id')));
    }
    if (method === 'POST' && url.pathname === '/api/sequence-runs') {
      return json(201, CREATED_RUN);
    }
    const executeMatch = url.pathname.match(/^\/api\/sequence-runs\/([^/]+)\/execute$/);
    if (method === 'POST' && executeMatch) return json(202, EXECUTED_RUN);
    const pollMatch = url.pathname.match(/^\/api\/sequence-runs\/([^/]+)$/);
    if (method === 'GET' && pollMatch && decodeURIComponent(pollMatch[1]) === EXEC_RUN_ID) {
      pollCount += 1;
      if (pollCount === 1) return json(200, EXECUTED_RUN);
      if (pollCount === 2) return json(200, POLL_WITH_REASONS);
      return json(200, POLL_FAILED);
    }
    return json(200, []);
  });

  const signIn = async () => {
    meAuthorizations.length = 0;
    await page.goto('/');
    await page.goto(
      '/studio.html?panel=sequences#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE
    );
    await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in')
      .toContain('Bearer ' + ADMIN_JWT);
  };

  const runsBlock = page.locator('[data-testid="sequence-runs"]');
  const runRows = runsBlock.locator('[data-testid="run-row"]');
  const rowFor = (id) => page.locator('[data-testid="sequence-row"][data-id="' + id + '"]');
  const executeBtn = page.locator('[data-testid="sequence-execute"]');

  const listWidth = () => page.evaluate(() =>
    document.querySelector('[data-testid="seq-list-pane"]').getBoundingClientRect().width);
  const regionMetrics = () => page.evaluate(() => {
    const region = document.querySelector('[data-testid="runs-region"]');
    return { scrollWidth: region.scrollWidth, clientWidth: region.clientWidth, scrollLeft: region.scrollLeft };
  });
  const expectNoRegionSideways = async (label) => {
    const metrics = await regionMetrics();
    expect(metrics.scrollWidth, label + ': the region does not scroll sideways')
      .toBeLessThanOrEqual(metrics.clientWidth + 1);
  };
  const runRowHeights = () => page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid="run-row"]')).map((row) => row.getBoundingClientRect().height));

  // ------------------------------------------------------------------
  // A sequence whose runs have no reason has three rows.
  // ------------------------------------------------------------------
  await signIn();
  await expect(rowFor(SEQ_NO_REASON), 'the sequences show').toBeVisible();
  await rowFor(SEQ_NO_REASON).click();
  await expect(runRows, 'three run rows, no reason row').toHaveCount(3);
  await expect(runsBlock.locator('[data-testid="run-error"]'), 'no reason row without a reason').toHaveCount(0);
  await expect(runsBlock.locator('tr.wh-run-error-row'), 'no error row without a reason').toHaveCount(0);
  await expect(runRows.first(), 'no run is marked with an error').not.toHaveClass(/has-error/);
  const baselineHeights = await runRowHeights();
  const listWidthBaseline = await listWidth();
  await expectNoRegionSideways('without a reason');

  // ------------------------------------------------------------------
  // A reason on the first run: a fourth row right behind it.
  // ------------------------------------------------------------------
  await rowFor(SEQ_WITH_REASON).click();
  await expect(runRows, 'still three run rows').toHaveCount(3);
  await expect(runsBlock.locator('tr.wh-run-error-row'), 'one reason row').toHaveCount(1);
  await expect(runsBlock.locator('[data-testid="run-error"]'), 'one reason cell').toHaveCount(1);
  await expect(runRows.first(), 'the first run is marked with an error').toHaveClass(/has-error/);
  await expect(runRows.nth(1), 'the second run is not marked').not.toHaveClass(/has-error/);

  const tbodyOrder = await page.evaluate(() =>
    Array.from(document.querySelector('[data-testid="runs-region"] tbody').children)
      .map((el) => el.tagName + '|' + el.className + '|' + (el.dataset.testid || '')));
  expect(tbodyOrder, 'the reason row stands right behind the first run').toEqual([
    'TR|wh-run-row has-error|run-row',
    'TR|wh-run-error-row|',
    'TR|wh-run-row|run-row',
    'TR|wh-run-row|run-row',
  ]);

  const errorCell = await page.evaluate(() => {
    const region = document.querySelector('[data-testid="runs-region"]');
    const cell = region.querySelector('[data-testid="run-error"]');
    const div = cell.querySelector('div');
    const table = region.querySelector('[data-testid="runs-table"]');
    const style = getComputedStyle(div);
    const cellStyle = getComputedStyle(cell);
    const firstCellStyle = getComputedStyle(region.querySelector('[data-testid="run-row"] td'));
    return {
      tag: cell.tagName,
      className: cell.className,
      colspan: cell.getAttribute('colspan'),
      childCount: cell.childNodes.length,
      firstChildTag: cell.firstChild && cell.firstChild.tagName,
      divText: div.textContent,
      boldCount: cell.querySelectorAll('b').length,
      cellWidth: cell.getBoundingClientRect().width,
      tableWidth: table.getBoundingClientRect().width,
      color: style.color,
      fontSize: parseFloat(style.fontSize),
      rootFontSize: parseFloat(getComputedStyle(document.documentElement).fontSize),
      cellPaddingTop: cellStyle.paddingTop,
      cellBorderBottomWidth: cellStyle.borderBottomWidth,
      firstCellBorderBottomWidth: firstCellStyle.borderBottomWidth,
    };
  });
  expect(errorCell.tag, 'the reason is a cell').toBe('TD');
  expect(errorCell.className, 'the reason cell is classed').toBe('wh-run-error');
  expect(errorCell.colspan, 'the reason cell spans the table').toBe('5');
  expect(errorCell.childCount, 'the cell holds one child').toBe(1);
  expect(errorCell.firstChildTag, 'the cell\'s one child is a div').toBe('DIV');
  expect(errorCell.divText, 'the reason reads exactly as sent').toBe(MARKUP_REASON);
  expect(errorCell.boldCount, 'markup in the reason stays text').toBe(0);
  expect(Math.abs(errorCell.cellWidth - errorCell.tableWidth), 'the reason row spans the whole table')
    .toBeLessThanOrEqual(2);
  expect(errorCell.color, 'the reason is in the risk colour').toBe('rgb(138, 59, 5)');
  expect(errorCell.fontSize, 'the reason is 0.8125rem').toBeCloseTo(errorCell.rootFontSize * 0.8125, 5);
  expect(errorCell.firstCellBorderBottomWidth, 'no line parts the run from its reason').toBe('0px');
  expect(errorCell.cellBorderBottomWidth, 'the line below the reason stays').toBe('1px');
  expect(errorCell.cellPaddingTop, 'the reason sits flush under the run').toBe('0px');

  const heightsWithReason = await runRowHeights();
  expect(heightsWithReason, 'the run rows are no higher with a reason').toHaveLength(3);
  for (let i = 0; i < heightsWithReason.length; i++) {
    expect(heightsWithReason[i], 'run row ' + i + ' is no higher with a reason')
      .toBeLessThanOrEqual(baselineHeights[i] + 1);
  }
  await expectNoRegionSideways('with a reason');

  // ------------------------------------------------------------------
  // A reason of 700 letters without a space.
  // ------------------------------------------------------------------
  await rowFor(SEQ_LONG).click();
  await expect(runRows, 'the long-reason sequence has two run rows').toHaveCount(2);
  const longDiv = runsBlock.locator('[data-testid="run-error"] > div');
  await expect(longDiv, 'the long reason shows').toBeVisible();
  await expect(longDiv).toHaveText(LONG_REASON);
  expect(LONG_REASON.length, 'the long reason is 700 letters').toBe(700);
  expect(LONG_REASON.includes(' '), 'the long reason has no space').toBe(false);
  await expectNoRegionSideways('with a 700-letter reason');
  expect(Math.abs((await listWidth()) - listWidthBaseline), 'the sequence list keeps its width')
    .toBeLessThanOrEqual(1);

  // ------------------------------------------------------------------
  // A run is started and followed.
  // ------------------------------------------------------------------
  await rowFor(SEQ_EXEC).click();
  await expect(runRows, 'the executed sequence starts with one run').toHaveCount(1);
  await expect(executeBtn, 'Execute shows for an admin').toBeVisible();
  expect(Math.abs((await listWidth()) - listWidthBaseline), 'the sequence list keeps its width')
    .toBeLessThanOrEqual(1);

  await executeBtn.click();
  await expect(runsBlock.locator('[data-testid="run-step-row"]'), 'the started run shows its steps')
    .toHaveCount(3);
  await expect(runsBlock.locator('[data-testid="run-step-why"]'), 'the execute answer carries no reasons')
    .toHaveCount(0);

  await expect.poll(() => pollCount, 'the first poll answers').toBeGreaterThanOrEqual(1);
  await expect(runsBlock.locator('[data-testid="run-step-why"]'), 'the first poll still has no reasons')
    .toHaveCount(0);

  await expect.poll(() => pollCount, 'the second poll answers').toBeGreaterThanOrEqual(2);
  await expect(
    runsBlock.locator('[data-testid="run-step-row"][data-status="failed"] [data-testid="run-step-why"]'),
    'the failed step shows its reason, prefixed'
  ).toHaveText('Failed: ' + FAILED_STEP_REASON);
  await expect(
    runsBlock.locator('[data-testid="run-step-row"][data-status="skipped"] [data-testid="run-step-why"]'),
    'the skipped step shows its reason, prefixed'
  ).toHaveText('Skipped: ' + SKIPPED_REASON);
  await expect(
    runsBlock.locator('[data-testid="run-step-row"][data-status="success"] [data-testid="run-step-why"]'),
    'any other status shows the reason alone'
  ).toHaveText(SUCCESS_REASON);
  expect(FAILED_STEP_REASON.length, 'one step reason is over 500 letters').toBeGreaterThan(500);
  await expect(
    runsBlock.locator('[data-testid="run-row"][data-id="' + EXEC_RUN_ID + '"] [data-testid="run-status"]'),
    'the run is still running when the reasons arrive'
  ).toHaveText('running');
  expect(Math.abs((await listWidth()) - listWidthBaseline), 'the sequence list keeps its width with long step reasons')
    .toBeLessThanOrEqual(1);

  const stepWhyColours = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid="run-step-row"]')).map((row) => {
      const why = row.querySelector('[data-testid="run-step-why"]');
      return {
        status: row.dataset.status,
        rowColor: getComputedStyle(row).color,
        whyColor: why ? getComputedStyle(why).color : null,
      };
    }));
  for (const entry of stepWhyColours) {
    expect(entry.whyColor, 'a step reason has the colour of its step (' + entry.status + ')')
      .toBe(entry.rowColor);
  }
  expect(
    stepWhyColours.find((entry) => entry.status === 'failed').whyColor,
    'a failed step\'s reason is in the risk colour'
  ).toBe('rgb(138, 59, 5)');

  // ------------------------------------------------------------------
  // Once the run has failed, the history has its reason behind it.
  // ------------------------------------------------------------------
  await expect.poll(() => pollCount, 'the third poll answers').toBeGreaterThanOrEqual(3);
  await expect(runRows, 'the failed run joins the history').toHaveCount(2);
  const failedRow = runsBlock.locator('[data-testid="run-row"][data-id="' + EXEC_RUN_ID + '"]');
  await expect(failedRow, 'the failed run is marked with an error').toHaveClass(/has-error/);
  await expect(failedRow.locator('[data-testid="run-status"]')).toHaveText('failed');
  expect(await runRows.evaluateAll((rows) => rows.map((row) => row.dataset.id)),
    'the started run and its reason stand above the earlier run').toEqual([EXEC_RUN_ID, 'run-1199-exec-history']);
  const historyOrder = await page.evaluate((execRunId) => {
    const failed = document.querySelector('[data-testid="run-row"][data-id="' + execRunId + '"]');
    const next = failed.nextElementSibling;
    return {
      nextClass: next && next.className,
      cellColspan: next && next.querySelector('[data-testid="run-error"]')
        ? next.querySelector('[data-testid="run-error"]').getAttribute('colspan') : null,
      divText: next && next.querySelector('[data-testid="run-error"] > div')
        ? next.querySelector('[data-testid="run-error"] > div').textContent : null,
      divColor: next && next.querySelector('[data-testid="run-error"] > div')
        ? getComputedStyle(next.querySelector('[data-testid="run-error"] > div')).color : null,
    };
  }, EXEC_RUN_ID);
  expect(historyOrder.nextClass, 'the reason row stands behind the failed run').toBe('wh-run-error-row');
  expect(historyOrder.cellColspan, 'the history reason spans the table').toBe('5');
  expect(historyOrder.divText, 'the history reason reads exactly as sent').toBe(EXEC_RUN_REASON);
  expect(historyOrder.divColor, 'the history reason is in the risk colour').toBe('rgb(138, 59, 5)');

  // ------------------------------------------------------------------
  // At 375 x 812: no sideways page scroll, the reason stays in view
  // before and after the region scrolls to its end, and the detail
  // pane holds all it holds.
  // ------------------------------------------------------------------
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(failedRow, 'the failed run is still shown on a phone').toBeVisible();

  const reasonInView = () => page.evaluate(() => {
    const region = document.querySelector('[data-testid="runs-region"]');
    const div = region.querySelector('[data-testid="run-error"] > div');
    const regionRect = region.getBoundingClientRect();
    const divRect = div.getBoundingClientRect();
    const style = getComputedStyle(div);
    return {
      regionLeft: regionRect.left,
      regionRight: regionRect.right,
      divLeft: divRect.left,
      divRight: divRect.right,
      divTextLength: div.textContent.length,
      scrollLeft: region.scrollLeft,
      scrollWidth: region.scrollWidth,
      clientWidth: region.clientWidth,
      position: style.position,
      regionContainerType: getComputedStyle(region).containerType,
    };
  });
  const expectReasonInView = async (label) => {
    const view = await reasonInView();
    expect(view.divTextLength, label + ': the whole reason is present').toBe(EXEC_RUN_REASON.length);
    expect(view.divLeft, label + ': the reason starts inside the region').toBeGreaterThanOrEqual(view.regionLeft - 1);
    expect(view.divRight, label + ': the reason ends inside the region').toBeLessThanOrEqual(view.regionRight + 1);
    return view;
  };

  const beforeScroll = await expectReasonInView('before the region scrolls');
  expect(beforeScroll.position, 'the reason div is sticky').toBe('sticky');
  expect(beforeScroll.regionContainerType, 'the region is a container').toBe('inline-size');
  expect(beforeScroll.scrollWidth, 'the table scrolls sideways inside its region on a phone')
    .toBeGreaterThan(beforeScroll.clientWidth);
  await page.evaluate(() => {
    const region = document.querySelector('[data-testid="runs-region"]');
    region.scrollLeft = region.scrollWidth;
  });
  await page.waitForTimeout(100);
  const afterScroll = await reasonInView();
  expect(afterScroll.scrollLeft, 'the region scrolled to its end').toBeGreaterThan(0);
  expect(afterScroll.divLeft, 'after scrolling, the reason still starts inside the region')
    .toBeGreaterThanOrEqual(afterScroll.regionLeft - 1);
  expect(afterScroll.divRight, 'after scrolling, the reason still ends inside the region')
    .toBeLessThanOrEqual(afterScroll.regionRight + 1);
  expect(afterScroll.divTextLength, 'after scrolling, the whole reason is still present')
    .toBe(EXEC_RUN_REASON.length);

  const detailPane = await page.evaluate(() => {
    const pane = document.querySelector('[data-testid="seq-detail-pane"]');
    return { clientHeight: pane.clientHeight, scrollHeight: pane.scrollHeight };
  });
  expect(detailPane.clientHeight, 'the detail pane has a height on a phone').toBeGreaterThan(0);
  expect(detailPane.scrollHeight, 'the detail pane shows all it holds')
    .toBeLessThanOrEqual(detailPane.clientHeight + 1);

  const pageWidth = await page.evaluate(() => ({
    docWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(pageWidth.docWidth, 'the page does not scroll sideways').toBeLessThanOrEqual(pageWidth.innerWidth + 1);
  expect(pageWidth.bodyWidth, 'the body does not scroll sideways').toBeLessThanOrEqual(pageWidth.innerWidth + 1);

  // The long reason, on a phone: still in view before and after the
  // region scrolls to its end, and the detail pane still holds all.
  await rowFor(SEQ_LONG).click();
  await expect(runRows, 'the long-reason sequence shows on a phone').toHaveCount(2);
  await expect(longDiv, 'the long reason shows on a phone').toHaveText(LONG_REASON);
  const longBefore = await page.evaluate(() => {
    const region = document.querySelector('[data-testid="runs-region"]');
    const div = region.querySelector('[data-testid="run-error"] > div');
    const regionRect = region.getBoundingClientRect();
    const divRect = div.getBoundingClientRect();
    return {
      regionLeft: regionRect.left, regionRight: regionRect.right,
      divLeft: divRect.left, divRight: divRect.right,
      divTextLength: div.textContent.length,
    };
  });
  expect(longBefore.divLeft, 'the long reason starts inside the region').toBeGreaterThanOrEqual(longBefore.regionLeft - 1);
  expect(longBefore.divRight, 'the long reason ends inside the region').toBeLessThanOrEqual(longBefore.regionRight + 1);
  expect(longBefore.divTextLength, 'the whole long reason is present').toBe(700);
  await page.evaluate(() => {
    const region = document.querySelector('[data-testid="runs-region"]');
    region.scrollLeft = region.scrollWidth;
  });
  await page.waitForTimeout(100);
  const longAfter = await page.evaluate(() => {
    const region = document.querySelector('[data-testid="runs-region"]');
    const div = region.querySelector('[data-testid="run-error"] > div');
    const regionRect = region.getBoundingClientRect();
    const divRect = div.getBoundingClientRect();
    return {
      regionLeft: regionRect.left, regionRight: regionRect.right,
      divLeft: divRect.left, divRight: divRect.right,
      divTextLength: div.textContent.length, scrollLeft: region.scrollLeft,
    };
  });
  expect(longAfter.scrollLeft, 'the region scrolled to its end').toBeGreaterThan(0);
  expect(longAfter.divLeft, 'the long reason still starts inside the region').toBeGreaterThanOrEqual(longAfter.regionLeft - 1);
  expect(longAfter.divRight, 'the long reason still ends inside the region').toBeLessThanOrEqual(longAfter.regionRight + 1);
  expect(longAfter.divTextLength, 'the whole long reason is still present').toBe(700);

  const narrowPane = await page.evaluate(() => {
    const pane = document.querySelector('[data-testid="seq-detail-pane"]');
    return { clientHeight: pane.clientHeight, scrollHeight: pane.scrollHeight };
  });
  expect(narrowPane.clientHeight, 'the detail pane has a height with the long reason').toBeGreaterThan(0);
  expect(narrowPane.scrollHeight, 'the detail pane shows all it holds with the long reason')
    .toBeLessThanOrEqual(narrowPane.clientHeight + 1);

  const narrowWidth = await page.evaluate(() => ({
    docWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(narrowWidth.docWidth, 'the page does not scroll sideways with the long reason')
    .toBeLessThanOrEqual(narrowWidth.innerWidth + 1);
  expect(narrowWidth.bodyWidth, 'the body does not scroll sideways with the long reason')
    .toBeLessThanOrEqual(narrowWidth.innerWidth + 1);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
