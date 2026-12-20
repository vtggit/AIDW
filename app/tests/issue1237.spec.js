'use strict';

// Proof for issue #1237 — the Ingestion panel follows the runs it
// starts (app/js/ingestion.js):
//   AC-1  a run started by "Run now" (pending or running in the answer)
//         is asked for, GET /api/runs/<id>, until it is over: the row's
//         note (role="status") says "Run queued" while it waits,
//         "Running…" while it runs and "Run finished: <status>" at the
//         end — for an unchosen pipeline too; the note stands again
//         when the table is drawn anew; a further press empties it and
//         tells of the new run only; a failed read is tried again and
//         the note stays; a 404 is let go and its note is emptied
//   AC-2  the runs list goes by started_at, and for a run without one
//         by created_at, newest first (a just queued run on top, a run
//         with neither last, as today); while a run of the list on
//         screen waits or runs, whoever started it, the page asks for
//         the oldest of those; a state change of the chosen pipeline's
//         run reads its list once more; the end of another pipeline's
//         run reads no list
//   AC-3  the asks go every two seconds, every five seconds after
//         fifteen rounds without a change of state, a change or a new
//         run bringing the two seconds back; one round at a time;
//         nothing is asked while no run is open, while another tool of
//         Studio is in front (the section is hidden) or while the tab
//         is hidden (document.hidden); looking at the tool again reads
//         the pipelines and the chosen pipeline's runs once; choosing
//         another pipeline stops the asks for the former one's runs
//         that were not started here
//   AC-4  while its request is open, "Run now" has aria-disabled
//         (faded) in place of disabled, keeps the keyboard, and a
//         press does nothing; the second click of a double click
//         (detail above 1) starts no second run; a table re-render
//         restores the keyboard to the row or the button in it without
//         scrolling; the admin's Status and Actions cells hold their
//         content in one .wh-ingestion-cell element, word, button and
//         note standing var(--space-3) apart; the Actions column is
//         18 rem wide from the start, so no button moves when a note
//         comes or changes; the state cell's text stays exactly
//         "Enabled" or "Disabled"; the hint is a <p class="wh-empty">
//         in #ingestion-runs at least 12 px below the region's top
//   AC-6  the run rows are ordered newest-first by started_at when
//         present and created_at otherwise
//   Identity  a non-admin (role "user") booted the production way
//         (the token in the URL hash against the pending-login state
//         stored first) sees no admin-only control while the page
//         still renders, and the list follows a run to its end
//
// The page's time stands still: page.clock.install() before the first
// page, page.clock.pauseAt(…) after each load — the page passes only
// in page.clock.runFor(…), so the test counts exactly how often a run
// is asked for.  Every /api/* call is answered by the test, which
// keeps the runs and changes them between the steps; every run gets a
// later time than the one before.

const { test, expect } = require('@playwright/test');

test.setTimeout(120 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts them only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1237-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1237-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = {
  authEnabled: true,
  authMode: 'production',
  issuer: 'https://idp.example',
  clientId: 'aidw',
};
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 7, username: 'user', roles: ['user'] } };

const DATASETS = [
  {
    id: 'ds-orders',
    name: 'Orders',
    object_type: 'table',
    created_at: '2026-09-01T00:00:00',
    updated_at: '2026-09-01T00:00:00',
  },
];

// The single-run mock answers within this much real time; settle()
// waits past it, so every runFor starts with the previous round's
// answers all in (one round at a time).
const SINGLE_RUN_DELAY_MS = 100;

test('issue1237 freeform', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err && err.message ? err.message : String(err)));

  // ---- the mock's state: the test keeps the runs, changes them ------
  const state = {
    pipelines: [
      {
        id: 'pipe-1',
        // Long on purpose: the layout check runs with long names.
        name: 'Orders CDC — the very long pipeline name that the layout check wraps',
        dataset_id: 'ds-orders',
        cdc_pattern: 'orders.*',
        schedule: '0 * * * *',
        is_enabled: true,
        created_at: '2026-09-01T00:00:00',
        updated_at: '2026-09-01T00:00:00',
      },
      {
        id: 'pipe-2',
        name: 'Orders delta',
        dataset_id: 'ds-orders',
        cdc_pattern: 'orders_delta',
        schedule: '0 4 * * *',
        is_enabled: true,
        created_at: '2026-09-02T00:00:00',
        updated_at: '2026-09-02T00:00:00',
      },
      {
        id: 'pipe-3',
        name: 'Orders archive',
        dataset_id: 'ds-orders',
        cdc_pattern: 'orders_archive',
        schedule: '0 6 * * *',
        is_enabled: true,
        created_at: '2026-09-03T00:00:00',
        updated_at: '2026-09-03T00:00:00',
      },
    ],
    runs: [],
  };

  // 30 old runs of pipe-1: 29 dated (hourly, each later than the one
  // before) plus one with neither started_at nor created_at (it stands
  // last, as today).
  const base = Date.parse('2026-11-01T00:00:00Z');
  for (let i = 0; i < 29; i++) {
    const started = new Date(base + i * 3600e3).toISOString();
    state.runs.push({
      id: 'run-old-' + (i + 1),
      pipeline_id: 'pipe-1',
      status: i % 2 === 0 ? 'succeeded' : 'failed',
      trigger: 'schedule',
      started_at: started,
      finished_at: new Date(base + i * 3600e3 + 300e3).toISOString(),
      created_at: started,
      rows_read: 100 + i,
      rows_written: 90 + i,
      rows_suppressed: 10,
      error_detail: i % 2 === 0 ? null : 'simulated failure ' + (i + 1),
    });
  }
  state.runs.push({
    id: 'run-undated',
    pipeline_id: 'pipe-1',
    status: 'succeeded',
    trigger: 'schedule',
    started_at: null,
    finished_at: null,
    created_at: null,
    rows_read: null,
    rows_written: null,
    rows_suppressed: null,
    error_detail: null,
  });
  // pipe-3's two open runs nobody started here: the older one runs,
  // the younger one waits (each later than the one before).
  state.runs.push({
    id: 'run-6',
    pipeline_id: 'pipe-3',
    status: 'running',
    trigger: 'schedule',
    started_at: '2026-12-01T00:00:00Z',
    finished_at: null,
    created_at: '2026-12-01T00:00:00Z',
    rows_read: null,
    rows_written: null,
    rows_suppressed: null,
    error_detail: null,
  });
  state.runs.push({
    id: 'run-7',
    pipeline_id: 'pipe-3',
    status: 'pending',
    trigger: 'schedule',
    started_at: null,
    finished_at: null,
    created_at: '2026-12-02T00:00:00Z',
    rows_read: null,
    rows_written: null,
    rows_suppressed: null,
    error_detail: null,
  });

  // Every new run gets a later time than the one before, and every one
  // stands after the seeded runs': the anchor sits past the last seeded
  // stamp, so a created run never sorts before them no matter when the
  // test runs.
  let nowMs = Date.parse('2026-12-03T00:00:00Z');
  const nextTime = () => new Date((nowMs += 1000)).toISOString();
  const makeRun = (id, pipelineId, status, extra) =>
    Object.assign(
      {
        id,
        pipeline_id: pipelineId,
        status,
        trigger: 'manual',
        started_at: null,
        finished_at: null,
        created_at: nextTime(),
        rows_read: null,
        rows_written: null,
        rows_suppressed: null,
        error_detail: null,
      },
      extra || {}
    );

  const reads = { pipelines: 0, runs: 0 };
  const runAsks = [];
  const runNowPosts = [];
  const meAuthorizations = [];
  const oneShot503 = new Set();
  const putDelayMs = new Map();
  let meBody = ADMIN_ME;
  let runNowPlan = { status: 202, delayMs: 0, body: null, push: false };

  // ---- one route answers every /api/* --------------------------------
  await page.clock.install();
  // The init script runs in the page, where this test's constants do
  // not exist: the state stands in as its own literal. Storage is
  // unavailable on an opaque-origin document (about:blank); the next
  // document stores it.
  await page.addInitScript(() => {
    try {
      sessionStorage.setItem('aicrm_oidc_state', 'ca-boot');
    } catch (_) {
      // opaque origin: nothing to store yet
    }
  });
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const path = url.pathname;
    const json = (status, body, delayMs) => {
      const respond = () =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      return delayMs
        ? new Promise((resolve) => setTimeout(resolve, delayMs)).then(respond)
        : Promise.resolve(respond());
    };

    if (path === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (path === '/api/auth/me') {
      meAuthorizations.push(request.headers()['authorization'] || null);
      return json(200, meBody);
    }
    if (method === 'GET' && path === '/api/pipelines') {
      reads.pipelines += 1;
      return json(200, state.pipelines);
    }
    if (method === 'GET' && path === '/api/datasets') return json(200, DATASETS);
    const singleRun = path.match(/^\/api\/runs\/([^/]+)$/);
    if (method === 'GET' && singleRun) {
      const id = decodeURIComponent(singleRun[1]);
      runAsks.push(id);
      const run = state.runs.find((r) => String(r.id) === id);
      if (!run) return json(404, { detail: 'run not found' }, SINGLE_RUN_DELAY_MS);
      if (oneShot503.has(id)) {
        oneShot503.delete(id);
        return json(503, { detail: 'simulated blip' }, SINGLE_RUN_DELAY_MS);
      }
      return json(200, run, SINGLE_RUN_DELAY_MS);
    }
    if (method === 'GET' && path === '/api/runs') {
      reads.runs += 1;
      const pipelineId = url.searchParams.get('pipeline_id');
      return json(
        200,
        state.runs.filter((r) => pipelineId === null || String(r.pipeline_id) === pipelineId)
      );
    }
    if (method === 'PUT' && /^\/api\/pipelines\/[^/?#]+$/.test(path)) {
      const id = decodeURIComponent(path.split('/')[3]);
      const pipeline = state.pipelines.find((p) => String(p.id) === id);
      const body = JSON.parse(request.postData() || '{}');
      if (pipeline && typeof body.is_enabled === 'boolean') pipeline.is_enabled = body.is_enabled;
      return json(200, pipeline || {}, putDelayMs.get(id) || 0);
    }
    const runNow = path.match(/^\/api\/pipelines\/([^/]+)\/runs$/);
    if (method === 'POST' && runNow) {
      runNowPosts.push(decodeURIComponent(runNow[1]));
      const body = runNowPlan.body ? Object.assign({}, runNowPlan.body) : null;
      if (
        runNowPlan.push &&
        body &&
        body.id !== null &&
        body.id !== undefined &&
        !state.runs.some((r) => String(r.id) === String(body.id))
      ) {
        state.runs.push(Object.assign({}, body));
      }
      return json(runNowPlan.status, body, runNowPlan.delayMs);
    }
    return json(200, []);
  });

  const settle = (extraMs) => page.waitForTimeout(SINGLE_RUN_DELAY_MS + 300 + (extraMs || 0));

  // pauseAt() stops the page's clock at the moment it is read.  Until
  // the stop, the clock tracks real time, so by the time the command
  // is processed the moment read through Date.now() can already lie in
  // the past; by then pauseAt() has stopped the clock (it pauses
  // before refusing a past target), so there is nothing more to do.
  const pauseNow = async () => {
    const now = await page.evaluate(() => Date.now());
    try {
      await page.clock.pauseAt(new Date(now));
    } catch (err) {
      if (!String(err).includes('Cannot fast-forward to the past')) throw err;
    }
  };

  const row = (id) => page.locator(`[data-testid="ingestion-pipeline-row"][data-id="${id}"]`);
  const rowName = (id) => row(id).locator('[data-testid="ingestion-pipeline-name"]');
  const runNowOf = (id) => row(id).locator('[data-testid="ingestion-run-now"]');
  const noteOf = (id) => row(id).locator('[data-testid="ingestion-run-now-status"]');
  const toggleOf = (id) => row(id).locator('[data-testid="ingestion-enabled-toggle"]');
  const enabledCell = (id) => row(id).locator('td[data-testid="ingestion-pipeline-enabled"]');
  const runsArea = page.locator('[data-testid="ingestion-runs"]');
  const runRows = runsArea.locator('[data-testid="ingestion-run-row"]');
  const statusOf = (n) => runsArea.locator('[data-testid="ingestion-run-status"]').nth(n);
  const buttonsBox = (id) =>
    page.evaluate((pid) => {
      const rowEl = document.querySelector(
        `[data-testid="ingestion-pipeline-row"][data-id="${pid}"]`
      );
      if (!rowEl) return null;
      const pick = (sel) => {
        const el = rowEl.querySelector(sel);
        const b = el.getBoundingClientRect();
        return { x: b.x, y: b.y, w: b.width, h: b.height };
      };
      return {
        toggle: pick('[data-testid="ingestion-enabled-toggle"]'),
        runNow: pick('[data-testid="ingestion-run-now"]'),
      };
    }, id);

  // The production boot: the pending-login state is stored before the
  // document load, so a JWT in the hash is adopted only against it.
  await page.goto('/studio.html?panel=ingestion#access_token=' + ADMIN_JWT + '&state=' + BOOT_STATE);
  await pauseNow();
  await expect(page.locator('[data-testid="ingestion-pipeline-table"]')).toBeAttached();
  await expect(row('pipe-1')).toBeVisible();
  expect(meAuthorizations).toContain('Bearer ' + ADMIN_JWT);

  // ==================================================================
  // The chosen pipeline, with 30 old runs
  // ==================================================================
  await rowName('pipe-1').click();
  await expect(runRows).toHaveCount(30);
  // Newest started_at first (run-old-29 started last) ...
  await expect(runRows.nth(0)).toHaveAttribute('data-id', 'run-old-29');
  await expect(runRows.nth(1)).toHaveAttribute('data-id', 'run-old-28');
  // ... and the run with neither key stands last, as today.
  await expect(runRows.nth(29)).toHaveAttribute('data-id', 'run-undated');

  // The admin's cells hold their content in one .wh-ingestion-cell
  // element; the state cell's text stays exactly the state word; the
  // note has role="status"; the Actions column is 18 rem wide.
  await expect(enabledCell('pipe-1')).toHaveText('Enabled');
  await expect(enabledCell('pipe-1').locator('.wh-ingestion-cell')).toHaveCount(1);
  await expect(row('pipe-1').locator('[data-testid="ingestion-pipeline-actions"] .wh-ingestion-cell')).toHaveCount(1);
  await expect(noteOf('pipe-1')).toHaveAttribute('role', 'status');
  const actionsColWidth = (await row('pipe-1').locator('td[data-testid="ingestion-pipeline-actions"]').boundingBox()).width;
  expect(actionsColWidth).toBeCloseTo(18 * 16, 0);

  const buttonsAtStart = await buttonsBox('pipe-1');

  // No open run: no read in a minute.
  const readsPipelinesQuiet = reads.pipelines;
  const readsRunsQuiet = reads.runs;
  const asksQuiet = runAsks.length;
  await page.clock.runFor(60000);
  await settle();
  expect(reads.pipelines).toBe(readsPipelinesQuiet);
  expect(reads.runs).toBe(readsRunsQuiet);
  expect(runAsks.length).toBe(asksQuiet);

  // Enter on "Run now" ...
  const runNow1 = runNowOf('pipe-1');
  await runNow1.focus();
  const postsBefore1 = runNowPosts.length;
  runNowPlan = { status: 202, delayMs: 1500, push: true, body: makeRun('run-1', 'pipe-1', 'pending') };
  await page.keyboard.press('Enter');
  // ... while the answer is held: aria-disabled in place of disabled,
  // the button faded, the keyboard kept, and a further press a nothing.
  await expect(runNow1).toHaveAttribute('aria-disabled', 'true');
  await expect(runNow1).toBeFocused();
  expect(await runNow1.evaluate((el) => getComputedStyle(el).opacity)).toBe('0.5');
  await page.keyboard.press('Enter');
  // The answer comes: "Run queued", the run on top of the list, the
  // button ready again — one request.
  await expect(noteOf('pipe-1')).toHaveText('Run queued');
  expect(runNowPosts.length).toBe(postsBefore1 + 1);
  expect(runNowPosts[runNowPosts.length - 1]).toBe('pipe-1');
  await expect(runNow1).not.toHaveAttribute('aria-disabled');
  await expect(runRows).toHaveCount(31);
  await expect(runRows.nth(0)).toHaveAttribute('data-id', 'run-1');
  await expect(statusOf(0)).toHaveText('pending');
  // The created run's time stands after every seeded run's: its place
  // on top never depends on the machine's clock.
  const run1 = state.runs.find((r) => r.id === 'run-1');
  expect(new Date(run1.created_at).getTime()).toBeGreaterThan(Date.parse('2026-12-02T00:00:00Z'));
  const readsAfterQueued = reads.runs;

  // Nothing is asked before two seconds are over.
  const asksAfterQueued = runAsks.length;
  await page.clock.runFor(1999);
  await settle();
  expect(runAsks.length).toBe(asksAfterQueued);
  // Then "Running…": the changed state is read into the note, and the
  // chosen pipeline's list is read once more.
  run1.status = 'running';
  run1.started_at = nextTime();
  await page.clock.runFor(1);
  await settle();
  expect(runAsks.length).toBe(asksAfterQueued + 1);
  expect(runAsks[runAsks.length - 1]).toBe('run-1');
  await expect(noteOf('pipe-1')).toHaveText('Running\u2026');
  expect(reads.runs).toBe(readsAfterQueued + 1);
  // Then "Run finished: succeeded", with its row in the list.
  run1.status = 'succeeded';
  run1.finished_at = nextTime();
  await page.clock.runFor(2000);
  await settle();
  await expect(noteOf('pipe-1')).toHaveText('Run finished: succeeded');
  expect(runAsks.length).toBe(asksAfterQueued + 2);
  await expect(runRows).toHaveCount(31);
  await expect(statusOf(0)).toHaveText('succeeded');
  // No read in the minute after it: nothing open, nothing asked.
  const readsAfterDone = reads.runs;
  const asksAfterDone = runAsks.length;
  await page.clock.runFor(60000);
  await settle();
  expect(reads.runs).toBe(readsAfterDone);
  expect(runAsks.length).toBe(asksAfterDone);
  // The two buttons of the row stand where they stood.
  expect(await buttonsBox('pipe-1'), 'the buttons of the row').toEqual(buttonsAtStart);

  // ==================================================================
  // Another pipeline: its state is switched off and on while its run
  // waits
  // ==================================================================
  const postsBefore2 = runNowPosts.length;
  const readsBefore2 = reads.runs;
  runNowPlan = { status: 202, delayMs: 0, push: true, body: makeRun('run-3', 'pipe-2', 'pending') };
  await runNowOf('pipe-2').click();
  await expect(noteOf('pipe-2')).toHaveText('Run queued');
  expect(runNowPosts.length).toBe(postsBefore2 + 1);
  expect(reads.runs).toBe(readsBefore2); // unchosen pipeline: no list reload
  await expect(runNowOf('pipe-2')).toBeFocused();

  // Switched off: the same button keeps the keyboard, the note stands
  // (the table is drawn anew behind the toggle's reload).
  const readsPipelinesBeforeToggle = reads.pipelines;
  const readsRunsBeforeToggle = reads.runs;
  await toggleOf('pipe-2').click();
  await expect(toggleOf('pipe-2')).toBeFocused();
  await expect(noteOf('pipe-2')).toHaveText('Run queued');
  await expect(enabledCell('pipe-2')).toHaveText('Disabled');
  // The reload read the pipelines once, and nothing else: once the row
  // stands reloaded, no extra read is let through.
  await settle();
  expect(reads.pipelines).toBe(readsPipelinesBeforeToggle + 1);
  expect(reads.runs).toBe(readsRunsBeforeToggle);

  // ... and on, with the PUT held: the row keeps the keyboard instead,
  // and the note stands.
  putDelayMs.set('pipe-2', 400);
  await toggleOf('pipe-2').click();
  await row('pipe-2').focus();
  await expect(row('pipe-2')).toBeFocused();
  await expect(noteOf('pipe-2')).toHaveText('Run queued');
  await expect(enabledCell('pipe-2')).toHaveText('Enabled');
  // One more pipelines read for the reload, and nothing else.
  await settle();
  expect(reads.pipelines).toBe(readsPipelinesBeforeToggle + 2);
  expect(reads.runs).toBe(readsRunsBeforeToggle);
  putDelayMs.delete('pipe-2');

  // The run fails: the row says so, and no list is read (pipe-2 is not
  // the chosen pipeline) — and nothing is asked for it after.
  const run3 = state.runs.find((r) => r.id === 'run-3');
  const readsBeforeFail = reads.runs;
  run3.status = 'failed';
  run3.started_at = nextTime();
  run3.finished_at = nextTime();
  await page.clock.runFor(2000);
  await settle();
  await expect(noteOf('pipe-2')).toHaveText('Run finished: failed');
  expect(reads.runs).toBe(readsBeforeFail);
  const asksAfterFail = runAsks.length;
  await page.clock.runFor(20000);
  await settle();
  expect(runAsks.length).toBe(asksAfterFail);

  // Pressed again: the note is empty until the answer comes.
  const postsBefore3 = runNowPosts.length;
  runNowPlan = { status: 202, delayMs: 300, push: true, body: makeRun('run-4', 'pipe-2', 'pending') };
  await runNowOf('pipe-2').click();
  await expect(noteOf('pipe-2')).toHaveText('');
  await expect(noteOf('pipe-2')).toHaveText('Run queued');
  expect(runNowPosts.length).toBe(postsBefore3 + 1);
  // Clean it up: the run ends, and the note says so.
  const run4 = state.runs.find((r) => r.id === 'run-4');
  run4.status = 'succeeded';
  run4.started_at = nextTime();
  run4.finished_at = nextTime();
  await page.clock.runFor(2000);
  await settle();
  await expect(noteOf('pipe-2')).toHaveText('Run finished: succeeded');

  // ==================================================================
  // Runs that nobody started here: one runs and one waits
  // ==================================================================
  await rowName('pipe-3').click();
  await expect(runRows).toHaveCount(2);
  // The younger (created) stands above the older (started).
  await expect(runRows.nth(0)).toHaveAttribute('data-id', 'run-7');
  await expect(runRows.nth(1)).toHaveAttribute('data-id', 'run-6');
  // Nobody started a run here: the note stays empty throughout.
  await expect(noteOf('pipe-3')).toHaveText('');

  // The older is asked for (the worker takes it first); the younger
  // waits its turn.
  const asksBefore3 = runAsks.length;
  await page.clock.runFor(2000);
  await settle();
  expect(runAsks.slice(asksBefore3)).toEqual(['run-6']);
  // ... and after its end, the younger: the chosen pipeline's list is
  // read once more, and the note stays empty.
  const run6 = state.runs.find((r) => r.id === 'run-6');
  run6.status = 'succeeded';
  run6.finished_at = nextTime();
  const readsBefore3 = reads.runs;
  await page.clock.runFor(2000);
  await settle();
  expect(runAsks.slice(asksBefore3 + 1)).toEqual(['run-6']);
  expect(reads.runs).toBe(readsBefore3 + 1);
  await expect(noteOf('pipe-3')).toHaveText('');
  const asksBefore3b = runAsks.length;
  await page.clock.runFor(2000);
  await settle();
  expect(runAsks.slice(asksBefore3b)).toEqual(['run-7']);
  await expect(noteOf('pipe-3')).toHaveText('');
  // Nothing is asked for them after another pipeline was chosen.
  await rowName('pipe-1').click();
  await expect(runRows).toHaveCount(31);
  const asksBefore3c = runAsks.length;
  await page.clock.runFor(60000);
  await settle();
  expect(runAsks.length).toBe(asksBefore3c);

  // ==================================================================
  // Nobody looks: the tab is hidden, and another tool of Studio is in
  // front
  // ==================================================================
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true, writable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.click('[data-testid="nav-retention"]');
  await expect(page.locator('[data-panel="ingestion"]')).toHaveAttribute('hidden');

  // The runs that come meanwhile for the chosen pipeline.
  state.runs.push(makeRun('run-8', 'pipe-1', 'running', { trigger: 'schedule' }));
  state.runs.push(makeRun('run-9', 'pipe-1', 'pending', { trigger: 'schedule' }));

  const readsPipelinesHidden = reads.pipelines;
  const readsRunsHidden = reads.runs;
  const asksHidden = runAsks.length;
  await page.clock.runFor(60000);
  await settle();
  expect(reads.pipelines).toBe(readsPipelinesHidden);
  expect(reads.runs).toBe(readsRunsHidden);
  expect(runAsks.length).toBe(asksHidden);

  // Looking at the tool again: the pipelines and the chosen pipeline's
  // runs are read once, and the list has the runs that came meanwhile.
  await page.click('[data-testid="nav-ingestion"]');
  await expect(page.locator('[data-panel="ingestion"]')).not.toHaveAttribute('hidden');
  await expect(runRows).toHaveCount(33);
  await expect(runRows.nth(0)).toHaveAttribute('data-id', 'run-9');
  await expect(runRows.nth(1)).toHaveAttribute('data-id', 'run-8');
  // Each source read once, and nothing else.
  await settle();
  expect(reads.pipelines).toBe(readsPipelinesHidden + 1);
  expect(reads.runs).toBe(readsRunsHidden + 1);

  // The tab is still hidden: the asks do not start.
  const asksStillHidden = runAsks.length;
  await page.clock.runFor(60000);
  await settle();
  expect(runAsks.length).toBe(asksStillHidden);

  // The tab is looked at again: the asks resume, for the oldest open
  // run ...
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true, writable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.runFor(2000);
  await settle();
  expect(runAsks.slice(asksStillHidden)).toEqual(['run-8']);
  // ... and they follow the runs that came meanwhile to their end.
  const run8 = state.runs.find((r) => r.id === 'run-8');
  run8.status = 'succeeded';
  run8.finished_at = nextTime();
  const readsBefore4b = reads.runs;
  await page.clock.runFor(2000);
  await settle();
  expect(runAsks.slice(asksStillHidden + 1)).toEqual(['run-8']);
  expect(reads.runs).toBe(readsBefore4b + 1); // its end read the list once more
  const asksBefore4c = runAsks.length;
  await page.clock.runFor(2000);
  await settle();
  expect(runAsks.slice(asksBefore4c)).toEqual(['run-9']);
  const run9 = state.runs.find((r) => r.id === 'run-9');
  run9.status = 'succeeded';
  run9.finished_at = nextTime();
  await page.clock.runFor(2000);
  await settle();
  const asksBefore4d = runAsks.length;
  await page.clock.runFor(60000);
  await settle();
  expect(runAsks.length).toBe(asksBefore4d); // nothing open anymore

  // ==================================================================
  // Failures and the rhythm
  // ==================================================================
  // A 503, then the run goes on: the failed read is tried again in the
  // next round, and the note stays.
  const postsBefore5 = runNowPosts.length;
  runNowPlan = { status: 202, delayMs: 0, push: true, body: makeRun('run-10', 'pipe-1', 'pending') };
  await runNowOf('pipe-1').click();
  await expect(noteOf('pipe-1')).toHaveText('Run queued');
  expect(runNowPosts.length).toBe(postsBefore5 + 1);

  oneShot503.add('run-10');
  const asksBefore503 = runAsks.length;
  await page.clock.runFor(2000);
  await settle();
  expect(runAsks.slice(asksBefore503)).toEqual(['run-10']);
  await expect(noteOf('pipe-1')).toHaveText('Run queued'); // the note stays
  await page.clock.runFor(2000);
  await settle();
  expect(runAsks.slice(asksBefore503 + 1)).toEqual(['run-10']); // tried again
  await expect(noteOf('pipe-1')).toHaveText('Run queued'); // the run goes on

  // Fifteen quiet rounds, then five seconds.
  const asksBeforeQuiet = runAsks.length;
  for (let i = 0; i < 15; i++) {
    await page.clock.runFor(2000);
    await settle();
  }
  expect(runAsks.length).toBe(asksBeforeQuiet + 15);
  await page.clock.runFor(4999);
  await settle();
  expect(runAsks.length).toBe(asksBeforeQuiet + 15); // the five-second wait
  await page.clock.runFor(1);
  await settle();
  expect(runAsks.length).toBe(asksBeforeQuiet + 16);

  // A second run brings two seconds back, for both.
  const postsBefore5b = runNowPosts.length;
  runNowPlan = { status: 202, delayMs: 0, push: true, body: makeRun('run-11', 'pipe-1', 'pending') };
  await runNowOf('pipe-1').click();
  await expect(noteOf('pipe-1')).toHaveText('Run queued');
  expect(runNowPosts.length).toBe(postsBefore5b + 1);
  const asksBeforeBoth = runAsks.length;
  await page.clock.runFor(2000);
  await settle();
  expect(runAsks.slice(asksBeforeBoth)).toEqual(['run-10', 'run-11']);
  await page.clock.runFor(2000);
  await settle();
  expect(runAsks.slice(asksBeforeBoth + 2)).toEqual(['run-10', 'run-11']);

  // ... and when both end, one list read — and the note tells of the
  // new run only.
  const run10 = state.runs.find((r) => r.id === 'run-10');
  const run11 = state.runs.find((r) => r.id === 'run-11');
  run10.status = 'succeeded';
  run10.started_at = nextTime();
  run10.finished_at = nextTime();
  run11.status = 'failed';
  run11.started_at = nextTime();
  run11.finished_at = nextTime();
  const readsBeforeEnd = reads.runs;
  const asksBeforeEnd = runAsks.length;
  await page.clock.runFor(2000);
  await settle();
  expect(runAsks.slice(asksBeforeEnd)).toEqual(['run-10', 'run-11']);
  expect(reads.runs).toBe(readsBeforeEnd + 1); // one round, one read
  await expect(noteOf('pipe-1')).toHaveText('Run finished: failed');

  // A double click (two clicks with the mouse, the second with
  // clickCount 2) starts one run.
  const postsBeforeDC = runNowPosts.length;
  runNowPlan = { status: 202, delayMs: 0, push: true, body: makeRun('run-12', 'pipe-1', 'pending') };
  const dcBox = await runNowOf('pipe-1').boundingBox();
  const dcX = dcBox.x + dcBox.width / 2;
  const dcY = dcBox.y + dcBox.height / 2;
  await page.mouse.click(dcX, dcY);
  await page.mouse.click(dcX, dcY, { clickCount: 2 });
  await expect(noteOf('pipe-1')).toHaveText('Run queued');
  expect(runNowPosts.length).toBe(postsBeforeDC + 1);
  // End run-12, so the held Enter's run is the only one open.
  const run12 = state.runs.find((r) => r.id === 'run-12');
  run12.status = 'succeeded';
  run12.started_at = nextTime();
  run12.finished_at = nextTime();
  await page.clock.runFor(2000);
  await settle();
  await expect(noteOf('pipe-1')).toHaveText('Run finished: succeeded');

  // So does Enter held down on "Run now" (four keydowns, 100 ms apart,
  // then one up): the request is open for all of them.
  const postsBeforeHeld = runNowPosts.length;
  runNowPlan = { status: 202, delayMs: 600, push: true, body: makeRun('run-13', 'pipe-1', 'pending') };
  await runNowOf('pipe-1').focus();
  await page.keyboard.down('Enter');
  await page.waitForTimeout(100);
  await page.keyboard.down('Enter');
  await page.waitForTimeout(100);
  await page.keyboard.down('Enter');
  await page.waitForTimeout(100);
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(noteOf('pipe-1')).toHaveText('Run queued');
  expect(runNowPosts.length).toBe(postsBeforeHeld + 1);

  // A 404 empties the note: the server no longer knows the run — and
  // it is let go, so nothing is asked for it after.
  const asksBefore404 = runAsks.length;
  state.runs = state.runs.filter((r) => r.id !== 'run-13');
  await page.clock.runFor(2000);
  await settle();
  expect(runAsks.slice(asksBefore404)).toEqual(['run-13']);
  await expect(noteOf('pipe-1')).toHaveText(''); // emptied
  const asksAfter404 = runAsks.length;
  await page.clock.runFor(20000);
  await settle();
  expect(runAsks.length).toBe(asksAfter404);

  // ==================================================================
  // Layout at 1000, 390, 1440 and 1920 px, with long names
  // ==================================================================
  // A fresh boot: the module's notes are gone, the mock's state stays.
  // Leave the page first: a hash-only change to the current URL would
  // not reload it, and the module's state would stand.
  await page.goto('about:blank');
  await page.goto('/studio.html?panel=ingestion#access_token=' + ADMIN_JWT + '&state=' + BOOT_STATE);
  await pauseNow();
  await expect(page.locator('[data-testid="ingestion-pipeline-table"]')).toBeAttached();

  // The hint is a <p class="wh-empty"> in #ingestion-runs ...
  const hint = runsArea.locator('p.wh-empty');
  await expect(hint).toHaveText('Select a pipeline to see its runs.');
  // ... and it stands at least 12 px below the top of its box.
  for (const width of [1000, 390, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    const regionBox = await runsArea.boundingBox();
    const hintBox = await hint.boundingBox();
    expect(hintBox, 'the hint at ' + width + ' px').not.toBeNull();
    expect(hintBox.y - regionBox.y, 'the hint offset at ' + width + ' px').toBeGreaterThanOrEqual(12);
  }

  await page.setViewportSize({ width: 1000, height: 900 });
  await rowName('pipe-1').click();
  await expect(runRows).toHaveCount(36);
  runNowPlan = { status: 202, delayMs: 0, push: true, body: makeRun('run-14', 'pipe-1', 'pending') };
  await runNowOf('pipe-1').click();
  await expect(noteOf('pipe-1')).toHaveText('Run queued');

  // The helper looks only at what stands in the section of this page;
  // when it finds nothing it returns null, and an error thrown inside
  // it would end the repeating.
  const layoutBoxes = () =>
    page.evaluate(() => {
      try {
        const section = document.querySelector('[data-panel="ingestion"]');
        if (!section) return null;
        const rowEl = section.querySelector(
          '[data-testid="ingestion-pipeline-row"][data-id="pipe-1"]'
        );
        if (!rowEl) return null;
        const enabledCellEl = rowEl.querySelector('td[data-testid="ingestion-pipeline-enabled"]');
        const toggle = rowEl.querySelector('[data-testid="ingestion-enabled-toggle"]');
        const runNow = rowEl.querySelector('[data-testid="ingestion-run-now"]');
        const note = rowEl.querySelector('[data-testid="ingestion-run-now-status"]');
        const table = section.querySelector('[data-testid="ingestion-pipeline-table"]');
        if (!enabledCellEl || !toggle || !runNow || !note || !table) return null;
        let wordNode = null;
        const walker = document.createTreeWalker(enabledCellEl, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if ((node.textContent || '').trim() !== '') {
            wordNode = node;
            break;
          }
        }
        if (!wordNode) return null;
        const range = document.createRange();
        range.selectNodeContents(wordNode);
        const wordRect = range.getBoundingClientRect();
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height };
        };
        const noteText = (note.textContent || '').trim();
        return {
          word: { x: wordRect.x, y: wordRect.y, w: wordRect.width, h: wordRect.height },
          toggle: rect(toggle),
          runNow: rect(runNow),
          note: noteText === '' ? null : {
            x: note.getBoundingClientRect().x,
            y: note.getBoundingClientRect().y,
            w: note.getBoundingClientRect().width,
            h: note.getBoundingClientRect().height,
          },
          noteText,
          table: {
            x: table.getBoundingClientRect().x,
            y: table.getBoundingClientRect().y,
            w: table.getBoundingClientRect().width,
            h: table.getBoundingClientRect().height,
          },
        };
      } catch (e) {
        return null;
      }
    });

  // Two boxes stand side by side with a gap (var(--space-3) = 12 px,
  // sub-pixel room), or the second stands below the first from the same
  // edge.
  const relationOk = (first, second) => {
    const gap = second.x - (first.x + first.w);
    const sideBySide =
      gap >= 10 &&
      gap <= 14 &&
      second.y < first.y + first.h - 1 &&
      first.y < second.y + second.h - 1;
    const belowFromSameEdge =
      second.y >= first.y + first.h - 1 && Math.abs(second.x - first.x) <= 1;
    return sideBySide || belowFromSameEdge;
  };

  const assertLayout = async (width) => {
    let boxes = null;
    await expect.poll(async () => {
      boxes = await layoutBoxes();
      return boxes !== null && boxes.noteText !== '' && boxes.note !== null;
    }, { message: 'the row layout at ' + width + ' px' }).toBe(true);
    expect(relationOk(boxes.word, boxes.toggle), 'the state word and its button at ' + width + ' px').toBe(true);
    expect(relationOk(boxes.runNow, boxes.note), 'the button and its note at ' + width + ' px').toBe(true);
    if (width >= 1000) {
      expect(
        boxes.note.x >= boxes.table.x &&
          boxes.note.y >= boxes.table.y &&
          boxes.note.x + boxes.note.w <= boxes.table.x + boxes.table.w &&
          boxes.note.y + boxes.note.h <= boxes.table.y + boxes.table.h,
        'the note inside the table at ' + width + ' px'
      ).toBe(true);
    }
    return boxes;
  };

  const boxesQueued = {};
  for (const width of [1000, 390, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    boxesQueued[width] = await assertLayout(width);
  }

  // The run ends: the note takes its finished sentence.
  const run14 = state.runs.find((r) => r.id === 'run-14');
  run14.status = 'succeeded';
  run14.started_at = nextTime();
  run14.finished_at = nextTime();
  await page.clock.runFor(2000);
  await settle();
  await expect(noteOf('pipe-1')).toHaveText('Run finished: succeeded');

  for (const width of [1000, 390, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await assertLayout(width);
  }

  // At 1000 px no button moves, either: the note came and changed, the
  // buttons stand where they stood.
  await page.setViewportSize({ width: 1000, height: 900 });
  const boxesFinished = await assertLayout(1000);
  expect(boxesFinished.toggle, 'the toggle button at 1000 px').toEqual(boxesQueued[1000].toggle);
  expect(boxesFinished.runNow, 'the run-now button at 1000 px').toEqual(boxesQueued[1000].runNow);

  // ==================================================================
  // A user who is no admin: no button, the list follows a run to its
  // end
  // ==================================================================
  state.runs.push(makeRun('run-v1', 'pipe-1', 'pending'));
  meBody = USER_ME;
  // A fresh sign-in is a full document load: a hash-only change to the
  // current URL would not reload it, so the token would never reach
  // /api/auth/me.
  await page.goto('about:blank');
  await page.goto('/studio.html?panel=ingestion#access_token=' + USER_JWT + '&state=' + BOOT_STATE);
  await pauseNow();

  // The page still renders ...
  await expect(page.locator('[data-testid="ingestion-pipeline-table"]')).toBeAttached();
  await expect(row('pipe-1')).toBeVisible();
  expect(meAuthorizations).toContain('Bearer ' + USER_JWT);
  // ... but the admin-only control is absent, and the state cell holds
  // only the plain text.
  await expect(page.locator('[data-panel="ingestion"] [data-requires-role="admin"]')).toHaveCount(0);
  await expect(runNowOf('pipe-1')).toHaveCount(0);
  await expect(toggleOf('pipe-1')).toHaveCount(0);
  await expect(row('pipe-1').locator('[data-testid="ingestion-pipeline-actions"]')).toHaveCount(0);
  await expect(enabledCell('pipe-1')).toHaveText('Enabled');

  // The list follows a run to its end: the open run of the list is
  // asked for ...
  await rowName('pipe-1').click();
  await expect(runRows).toHaveCount(38);
  await expect(runRows.nth(0)).toHaveAttribute('data-id', 'run-v1');
  const asksBeforeV = runAsks.length;
  await page.clock.runFor(2000);
  await settle();
  expect(runAsks.slice(asksBeforeV)).toEqual(['run-v1']);
  // ... and when it ends, the list is read once more and shows it.
  const runV1 = state.runs.find((r) => r.id === 'run-v1');
  runV1.status = 'succeeded';
  runV1.started_at = nextTime();
  runV1.finished_at = nextTime();
  const readsBeforeV = reads.runs;
  await page.clock.runFor(2000);
  await settle();
  expect(runAsks.slice(asksBeforeV + 1)).toEqual(['run-v1']);
  expect(reads.runs).toBe(readsBeforeV + 1);
  await expect(statusOf(0)).toHaveText('succeeded');
  // ... and nothing is asked for it after.
  const asksAfterV = runAsks.length;
  await page.clock.runFor(60000);
  await settle();
  expect(runAsks.length).toBe(asksAfterV);

  expect(pageErrors, 'no page errors').toEqual([]);
});
