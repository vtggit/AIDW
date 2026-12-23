'use strict';

// Proof for the last-run line on load sequences: the line drawn
// under each row's name and schedule from its last run, the line
// following the runs read for a chosen sequence and a run just
// started, and the row layout at wide and narrow widths.  One mocked
// route answers every API call; the page signs in as an admin.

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

test.setTimeout(90 * 1000);

const BOOT_STATE = 'ca-boot';
const ADMIN_JWT = 'ca-boot-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const FAILED_REASON = 'Disk "full" <img src=x onerror=window.__pwned=1> \'quoted\'';
const NEW_FAILED_REASON = 'New failure "again" <img src=x onerror=window.__pwned=1>';
const FRESH_REASON = 'Fresh failure "quoted" <b>bold</b>';
const MARKUP_STATUS = '"><img src=x onerror=window.__pwned=1>evil';
const MARKUP_REASON = 'Markup "reason" <b>bold</b> \'single\'';
const FINAL_REASON = 'Final failure "boom" <img src=x onerror=window.__pwned=1> \'quoted\'';
const LONG_NAME = 'Failed run sequence with a very long name that should be cut in the list pane';

function sequence(id, name, cadence, lastRun, hasLastRun = true) {
  const entry = {
    id,
    name,
    description: 'sequence ' + id,
    schedule_cadence: cadence,
    schedule_enabled: true,
    last_fired_at: null,
    created_at: '2026-12-17T00:00:00Z',
    updated_at: '2026-12-17T00:00:00Z',
  };
  if (hasLastRun) entry.last_run = lastRun;
  return entry;
}

const SEQUENCES = [
  sequence('seq-failed', LONG_NAME, 'daily', {
    id: 'run-failed-old', status: 'failed',
    started_at: '2026-12-17T02:10:00Z', finished_at: '2026-12-17T02:14:00Z',
    error_detail: FAILED_REASON,
  }),
  sequence('seq-worked', 'Worked', 'hourly', {
    id: 'run-worked-old', status: 'completed',
    started_at: '2026-12-17T06:00:00Z', finished_at: '2026-12-17T06:03:00Z',
    error_detail: null,
  }),
  sequence('seq-running', 'Running', 'weekly', {
    id: 'run-running-1', status: 'running',
    started_at: '2026-12-17T07:30:00Z', finished_at: null,
    error_detail: null,
  }),
  sequence('seq-waiting', 'Waiting', 'daily', {
    id: 'run-waiting-1', status: null,
    started_at: null, finished_at: null,
    error_detail: null,
  }),
  sequence('seq-never-one', 'Never one', 'hourly', null),
  sequence('seq-never-two', 'Never two', 'weekly', null),
  sequence('seq-markup', 'Markup', 'daily', {
    id: 'run-markup-1', status: MARKUP_STATUS,
    started_at: '2026-12-17T04:40:00Z', finished_at: '2026-12-17T04:45:00Z',
    error_detail: MARKUP_REASON,
  }),
  sequence('seq-no-last', 'No last run', 'hourly', undefined, false),
];

const RUNS_BY_ID = {
  'seq-failed': [
    {
      id: 'run-failed-new', name: 'Failed new', sequence_id: 'seq-failed', status: 'failed',
      started_at: '2026-12-17T03:00:00Z', finished_at: '2026-12-17T03:05:00Z',
      error_detail: NEW_FAILED_REASON, created_at: '2026-12-17T03:00:00Z', updated_at: '2026-12-17T03:05:00Z',
    },
    {
      id: 'run-failed-old', name: 'Failed old', sequence_id: 'seq-failed', status: 'failed',
      started_at: '2026-12-17T02:10:00Z', finished_at: '2026-12-17T02:14:00Z',
      error_detail: FAILED_REASON, created_at: '2026-12-17T02:10:00Z', updated_at: '2026-12-17T02:14:00Z',
    },
  ],
  'seq-worked': [
    {
      id: 'run-worked-new', name: 'Worked new', sequence_id: 'seq-worked', status: 'failed',
      started_at: '2026-12-17T06:20:00Z', finished_at: '2026-12-17T06:40:00Z',
      error_detail: FRESH_REASON, created_at: '2026-12-17T06:20:00Z', updated_at: '2026-12-17T06:40:00Z',
    },
    {
      id: 'run-worked-old', name: 'Worked old', sequence_id: 'seq-worked', status: 'completed',
      started_at: '2026-12-17T06:00:00Z', finished_at: '2026-12-17T06:03:00Z',
      error_detail: null, created_at: '2026-12-17T06:00:00Z', updated_at: '2026-12-17T06:03:00Z',
    },
  ],
  'seq-no-last': [
    {
      id: 'run-nolast-1', name: 'Solo run', sequence_id: 'seq-no-last', status: 'completed',
      started_at: '2026-12-17T04:55:00Z', finished_at: '2026-12-17T05:00:00Z',
      error_detail: null, created_at: '2026-12-17T04:55:00Z', updated_at: '2026-12-17T05:00:00Z',
    },
  ],
};

function bpmnFor(id) {
  return {
    process_key: 'proc_' + id,
    bpmn_xml: '<?xml version="1.0" encoding="UTF-8"?>'
      + '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="def_' + id + '">'
      + '<bpmn:process id="proc_' + id + '" isExecutable="false">'
      + '<bpmn:serviceTask name="Step one"/><bpmn:serviceTask name="Step two"/>'
      + '</bpmn:process></bpmn:definitions>',
  };
}

test('issue1210 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err && err.message ? err.message : String(err)));
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  let createdRun = null;
  let executeHeld = null;
  const meAuthorizations = [];

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') {
      return json(200, { authEnabled: true, authMode: 'development', issuer: '', clientId: '' });
    }
    if (url.pathname === '/api/auth/me') {
      const auth = request.headers()['authorization'] || '';
      if (auth) meAuthorizations.push(auth);
      if (auth === 'Bearer ' + ADMIN_JWT) {
        return json(200, { authenticated: true, roles: ['admin'], user: { id: 1, username: 'admin', roles: ['admin'] } });
      }
      return json(200, { authenticated: true, roles: [], user: { id: 2, username: 'guest', roles: [] } });
    }
    if (method === 'GET' && url.pathname === '/api/load-sequences') {
      return json(200, SEQUENCES);
    }
    const bpmnMatch = url.pathname.match(/^\/api\/load-sequences\/([^/]+)\/bpmn$/);
    if (method === 'GET' && bpmnMatch) {
      return json(200, bpmnFor(decodeURIComponent(bpmnMatch[1])));
    }
    if (method === 'GET' && url.pathname === '/api/sequence-runs') {
      const wanted = url.searchParams.get('sequence_id');
      return json(200, RUNS_BY_ID[wanted] || []);
    }
    const executeMatch = url.pathname.match(/^\/api\/sequence-runs\/([^/]+)\/execute$/);
    if (method === 'POST' && executeMatch) {
      const runId = decodeURIComponent(executeMatch[1]);
      if (executeHeld) await executeHeld;
      return json(202, {
        ...(createdRun || { id: runId, name: 'run', sequence_id: null }),
        status: 'running',
        started_at: '2026-12-17T08:15:00Z',
        finished_at: null,
        error_detail: null,
        steps: [{ label: 'Extract', status: 'running' }],
      });
    }
    const pollMatch = url.pathname.match(/^\/api\/sequence-runs\/([^/]+)$/);
    if (method === 'GET' && pollMatch) {
      const runId = decodeURIComponent(pollMatch[1]);
      return json(200, {
        ...(createdRun && createdRun.id === runId ? createdRun : { id: runId, name: 'run', sequence_id: 'seq-never-one' }),
        status: 'failed',
        started_at: '2026-12-17T08:15:00Z',
        finished_at: '2026-12-17T08:17:00Z',
        error_detail: FINAL_REASON,
        steps: [{ label: 'Extract', status: 'failed', error_detail: FINAL_REASON }],
      });
    }
    if (method === 'POST' && url.pathname === '/api/sequence-runs') {
      let body = {};
      try { body = JSON.parse(request.postData() || '{}'); } catch (_err) { body = {}; }
      createdRun = {
        id: 'run-started-1',
        name: body.name || 'run',
        sequence_id: body.sequence_id,
        status: 'pending',
        started_at: null,
        finished_at: null,
        error_detail: null,
        created_at: '2026-12-17T08:15:00Z',
        updated_at: '2026-12-17T08:15:00Z',
      };
      return json(201, createdRun);
    }
    return json(200, []);
  });

  const row = (id) => page.locator(`[data-testid="sequence-row"][data-id="${id}"]`);
  const last = (id) => row(id).locator('[data-testid="sequence-last-run"]');
  const block = page.locator('[data-testid="sequence-runs"]');

  async function expectLine(id, text, status, title) {
    await expect(last(id), `the line for ${id}`).toHaveCount(1);
    await expect(last(id)).toHaveText(text);
    await expect(last(id)).toHaveAttribute('data-status', status);
    const actualTitle = await last(id).evaluate((el) => el.getAttribute('title'));
    expect(actualTitle, `the title for ${id}`).toBe(title === undefined ? null : title);
    const shape = await last(id).evaluate((el) => ({ tag: el.tagName, cls: el.className }));
    expect(shape).toEqual({ tag: 'SPAN', cls: 'wh-seq-last' });
  }

  async function snapshotLines() {
    return page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="sequence-row"]')).map((entry) => {
      const lineEl = entry.querySelector('[data-testid="sequence-last-run"]');
      return {
        id: entry.dataset.id,
        hasLine: lineEl !== null,
        text: lineEl ? lineEl.textContent : null,
        status: lineEl ? lineEl.getAttribute('data-status') : null,
        title: lineEl ? lineEl.getAttribute('title') : null,
      };
    }));
  }

  async function expectNoHorizontalScroll() {
    const metrics = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      body: document.body.scrollWidth - document.body.clientWidth,
    }));
    expect(metrics.doc).toBeLessThanOrEqual(0);
    expect(metrics.body).toBeLessThanOrEqual(0);
  }

  async function rowGeometry() {
    return page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="sequence-row"]')).map((entry) => {
      const rectOf = (el) => el ? { top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom, left: el.getBoundingClientRect().left, right: el.getBoundingClientRect().right, height: el.getBoundingClientRect().height } : null;
      const name = entry.querySelector('.wh-seq-name');
      const when = entry.querySelector('[data-testid="sequence-when"]');
      const lineEl = entry.querySelector('[data-testid="sequence-last-run"]');
      return {
        id: entry.dataset.id,
        row: rectOf(entry),
        name: rectOf(name),
        when: rectOf(when),
        last: rectOf(lineEl),
        nameScroll: name.scrollWidth,
        nameClient: name.clientWidth,
        nameOverflow: getComputedStyle(name).textOverflow,
        whenScroll: when ? when.scrollWidth : null,
        whenClient: when ? when.clientWidth : null,
        lastScroll: lineEl ? lineEl.scrollWidth : null,
        lastClient: lineEl ? lineEl.clientWidth : null,
        lastWhiteSpace: lineEl ? getComputedStyle(lineEl).whiteSpace : null,
      };
    }));
  }

  function expectGeometry(rows, longId) {
    expect(rows).toHaveLength(8);
    for (const entry of rows) {
      expect(entry.row.height, `${entry.id} row keeps its least height`).toBeGreaterThanOrEqual(52);
      expect(entry.name, `${entry.id} has a name`).not.toBeNull();
      if (entry.id === longId) {
        expect(entry.nameScroll, 'the long name overflows its span').toBeGreaterThan(entry.nameClient);
        expect(entry.nameOverflow).toBe('ellipsis');
      } else {
        expect(entry.nameScroll, `${entry.id} name is not cut`).toBeLessThanOrEqual(entry.nameClient);
      }
      expect(entry.when, `${entry.id} has a schedule`).not.toBeNull();
      expect(entry.whenScroll, `${entry.id} schedule stays whole`).toBeLessThanOrEqual(entry.whenClient);
      expect(entry.when.left, `${entry.id} schedule stands behind the name`).toBeGreaterThanOrEqual(entry.name.right - 1);
      expect(Math.abs(entry.when.top - entry.name.top), `${entry.id} schedule shares the name's line`).toBeLessThanOrEqual(2);
      if (entry.last) {
        expect(entry.last.top, `${entry.id} line sits below the schedule`).toBeGreaterThanOrEqual(entry.when.bottom - 1);
        expect(entry.last.top).toBeGreaterThanOrEqual(entry.row.top);
        expect(entry.last.bottom).toBeLessThanOrEqual(entry.row.bottom + 1);
        expect(entry.lastScroll, `${entry.id} line stays whole`).toBeLessThanOrEqual(entry.lastClient);
        expect(entry.lastWhiteSpace, `${entry.id} line may wrap`).not.toBe('nowrap');
      }
    }
  }

  // Admin boot, production way.
  await page.goto('/studio.html?panel=sequences#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations).toContain('Bearer ' + ADMIN_JWT);
  await expect.poll(() => page.evaluate(() => typeof Auth !== 'undefined' && Auth.isAdmin())).toBe(true);
  await expect(page.locator('[data-testid="sequence-row"]')).toHaveCount(8);
  await expect(page.locator('[data-testid="sequence-when"]')).toHaveCount(8);
  await expect(row('seq-failed').locator('.wh-seq-name')).toHaveText(LONG_NAME);
  await expect(row('seq-worked').locator('.wh-seq-name')).toHaveText('Worked');

  // Each sequence's line, from the list answer alone.
  await expectLine('seq-failed', 'Last run failed 2026-12-17 02:14 UTC', 'failed', FAILED_REASON);
  await expectLine('seq-worked', 'Last run 2026-12-17 06:03 UTC', 'completed', undefined);
  await expectLine('seq-running', 'Running since 2026-12-17 07:30 UTC', 'running', undefined);
  await expectLine('seq-waiting', 'Waiting to start', 'pending', undefined);
  await expectLine('seq-never-one', 'Not run yet', 'none', undefined);
  await expectLine('seq-never-two', 'Not run yet', 'none', undefined);
  await expectLine('seq-markup', `Last run ${MARKUP_STATUS} 2026-12-17 04:45 UTC`, MARKUP_STATUS, MARKUP_REASON);
  await expect(last('seq-no-last')).toHaveCount(0);

  // Server texts are inert: no element or attribute is built from them.
  expect(await page.locator('[data-testid="sequence-row"] img').count()).toBe(0);
  expect(await page.locator('[data-testid="sequence-row"] b').count()).toBe(0);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
  const escaped = await page.evaluate(() => ({
    failed: document.querySelector('[data-testid="sequence-row"][data-id="seq-failed"] [data-testid="sequence-last-run"]').outerHTML,
    markup: document.querySelector('[data-testid="sequence-row"][data-id="seq-markup"] [data-testid="sequence-last-run"]').outerHTML,
  }));
  expect(escaped.failed).toContain('&quot;');
  expect(escaped.failed).toContain('&lt;img');
  expect(escaped.failed).not.toContain('<img');
  expect(escaped.markup).toContain('&lt;img');
  expect(escaped.markup).not.toContain('<img');

  // Only the failed line carries the risk colour, and it is bold.
  const colours = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="sequence-last-run"]')).map((el) => ({
    id: el.closest('[data-testid="sequence-row"]').dataset.id,
    color: getComputedStyle(el).color,
    weight: getComputedStyle(el).fontWeight,
    size: getComputedStyle(el).fontSize,
  })));
  expect(colours).toHaveLength(7);
  for (const entry of colours) {
    expect(entry.size, `${entry.id} line is 0.75rem`).toBe('12px');
    if (entry.id === 'seq-failed') {
      expect(entry.color).toBe('rgb(138, 59, 5)');
      expect(entry.weight).toBe('700');
    } else {
      expect(entry.color, `${entry.id} is not the risk colour`).not.toBe('rgb(138, 59, 5)');
      expect(entry.color).toBe('rgb(74, 88, 101)');
      expect(entry.weight).not.toBe('700');
    }
  }

  // The row layout at 1280 px, then at 375 px.
  expectGeometry(await rowGeometry(), 'seq-failed');
  await expectNoHorizontalScroll();
  // A row keeps the least height of a row, which holds both lines, and a row
  // without a line has its name in the middle.
  const rowBoxes = await page.locator('[data-testid="sequence-row"]').evaluateAll((rows) => rows.map((r) => {
    const outer = r.getBoundingClientRect();
    const name = r.querySelector('.wh-seq-name').getBoundingClientRect();
    return { id: r.dataset.id, height: outer.height, above: name.top - outer.top, below: outer.bottom - name.bottom };
  }));
  for (const id of ['seq-failed', 'seq-worked', 'seq-running', 'seq-waiting', 'seq-never-one', 'seq-never-two']) {
    expect(rowBoxes.find((b) => b.id === id).height, `${id} holds both lines in the least height of a row`).toBeLessThanOrEqual(52.5);
  }
  const lone = rowBoxes.find((b) => b.id === 'seq-no-last');
  expect(Math.abs(lone.above - lone.below), 'a row without a line has its name in the middle').toBeLessThanOrEqual(2);
  await page.setViewportSize({ width: 375, height: 667 });
  expectGeometry(await rowGeometry(), 'seq-failed');
  await expectNoHorizontalScroll();
  await page.setViewportSize({ width: 1280, height: 720 });

  // The first two sequences are chosen; their runs have moved on.
  const beforeChoosing = await snapshotLines();
  const byId = (snapshot, id) => snapshot.find((entry) => entry.id === id);

  await row('seq-failed').click();
  await expect(block.locator('[data-testid="run-row"]')).toHaveCount(2);
  await expect(block.locator('[data-testid="run-row"]').first()).toHaveAttribute('data-id', 'run-failed-new');
  await expectLine('seq-failed', 'Last run failed 2026-12-17 03:05 UTC', 'failed', NEW_FAILED_REASON);
  let afterFirst = await snapshotLines();
  for (const id of ['seq-worked', 'seq-running', 'seq-waiting', 'seq-never-one', 'seq-never-two', 'seq-markup', 'seq-no-last']) {
    expect(byId(afterFirst, id), `${id} line does not move`).toEqual(byId(beforeChoosing, id));
  }

  await row('seq-worked').click();
  await expect(block.locator('[data-testid="run-row"]')).toHaveCount(2);
  await expect(block.locator('[data-testid="run-row"]').first()).toHaveAttribute('data-id', 'run-worked-new');
  await expectLine('seq-worked', 'Last run failed 2026-12-17 06:40 UTC', 'failed', FRESH_REASON);
  expect(byId(await snapshotLines(), 'seq-failed')).toEqual({
    id: 'seq-failed', hasLine: true,
    text: 'Last run failed 2026-12-17 03:05 UTC', status: 'failed', title: NEW_FAILED_REASON,
  });
  for (const id of ['seq-running', 'seq-waiting', 'seq-never-one', 'seq-never-two', 'seq-markup', 'seq-no-last']) {
    expect(byId(await snapshotLines(), id), `${id} line does not move`).toEqual(byId(beforeChoosing, id));
  }

  // On the chosen row the failed line is white, not the risk colour.
  await expect(row('seq-worked')).toHaveAttribute('aria-current', 'true');
  const chosenColour = await last('seq-worked').evaluate((el) => getComputedStyle(el).color);
  expect(chosenColour).toBe('rgb(255, 255, 255)');

  // The sequence without a line gets none, though its runs are read.
  await row('seq-no-last').click();
  await expect(block.locator('[data-testid="run-row"]')).toHaveCount(1);
  await expect(last('seq-no-last')).toHaveCount(0);

  // A run is started for a sequence that never ran.
  await row('seq-never-one').click();
  await expect(block.locator('[data-testid="runs-empty"]')).toBeVisible();
  await expectLine('seq-never-one', 'Not run yet', 'none', undefined);
  await block.locator('[data-testid="sequence-execute"]').click();
  await expectLine('seq-never-one', 'Running since 2026-12-17 08:15 UTC', 'running', undefined);
  await expect(last('seq-never-one')).toHaveText('Last run failed 2026-12-17 08:17 UTC', { timeout: 15000 });
  await expect(last('seq-never-one')).toHaveAttribute('data-status', 'failed');
  const finalTitle = await last('seq-never-one').evaluate((el) => el.getAttribute('title'));
  expect(finalTitle).toBe(FINAL_REASON);
  await expect(block.locator('[data-testid="run-row"][data-id="run-started-1"] [data-testid="run-status"]')).toHaveText('failed');

  // A run that ended without an end time is told in words alone, never with its start.
  const withoutEnd = await page.evaluate(() => ['completed', 'failed', 'cancelled'].map((status) => SequenceLastRun.line({
    status, started_at: '2026-12-17T01:00:00Z', finished_at: null, error_detail: null,
  }).textContent));
  expect(withoutEnd, 'no start time stands in for a missing end').toEqual(['Last run', 'Last run failed', 'Last run cancelled']);

  // A run started for a sequence that is no longer chosen when its start answers
  // still moves that sequence's line, and no other.
  await row('seq-never-two').click();
  await expect(row('seq-never-two')).toHaveAttribute('aria-current', 'true');
  await expect(block.locator('[data-testid="runs-empty"]')).toBeVisible();
  let releaseExecute = () => {};
  executeHeld = new Promise((resolve) => { releaseExecute = resolve; });
  const executeAsked = page.waitForRequest((req) => req.method() === 'POST' && /\/execute$/.test(new URL(req.url()).pathname));
  await block.locator('[data-testid="sequence-execute"]').click();
  await executeAsked;
  const beforeAway = await snapshotLines();
  await row('seq-no-last').click();
  await expect(row('seq-no-last')).toHaveAttribute('aria-current', 'true');
  await expect(block.locator('[data-testid="run-row"]')).toHaveCount(1);
  executeHeld = null;
  releaseExecute();
  await expectLine('seq-never-two', 'Running since 2026-12-17 08:15 UTC', 'running', undefined);
  const afterAway = await snapshotLines();
  for (const id of ['seq-failed', 'seq-worked', 'seq-running', 'seq-waiting', 'seq-never-one', 'seq-markup', 'seq-no-last']) {
    expect(byId(afterAway, id), `${id} line does not move`).toEqual(byId(beforeAway, id));
  }
  expect(await page.locator('[data-testid="sequence-row"] img').count()).toBe(0);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();

  expect(pageErrors).toEqual([]);
});
