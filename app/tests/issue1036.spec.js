'use strict';

// Proof for issue #1036 — the ingestion tool's empty lists hold the
// shared empty state: an empty pipelines answer, and an empty runs
// answer for the chosen pipeline, each put one element of class
// "wh-empty-state" (data-testid "ingestion-pipelines-empty" or
// "ingestion-runs-empty", as before) in place of the line, with a
// heading ("No pipelines yet" or "No runs for this pipeline yet") and
// one sentence, the sentence role-aware — an admin is told the
// pipelines appear once created through the API and the runs as Run
// now or a load sequence starts them, anyone else that an admin does —
// and nothing to press.  The tool's stylesheet no longer names the
// empty lists, so the shared style alone styles them; the line shown
// before a pipeline is chosen ("Select a pipeline to see its runs."),
// the error notes with their Retry and the skeleton rows are
// unchanged.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, /api/auth/me answering for an admin, then for a user without
// the admin role, the pipelines, datasets and runs reads answered with
// the lists the test plans, Run now's POST /api/pipelines/<id>/runs
// answered with a finished run, which the runs read lists from then
// on, and [] for any other read.  The test signs in through
// #access_token= in the URL, at /studio.html?panel=ingestion
// (1440x900), and in order: an admin, with no pipelines — the empty
// state has its heading and the admin's sentence, each centred in the
// region within 2 px, and nothing to press, and the runs region still
// reads "Select a pipeline to see its runs."  An admin, with one
// pipeline and no runs, after a fresh sign-in: once the pipeline is
// chosen, the runs region has its empty state, with the admin's
// sentence and nothing to press; Run now then lists the run, and the
// empty state is gone.  A user without the admin role, with no
// pipelines, after a fresh sign-in: that user's sentence, and nothing
// to press.  The same user, with the pipeline, after a fresh sign-in:
// once it is chosen, the runs' empty state with that user's sentence,
// and nothing to press, the admin-only controls absent while the page
// still renders.  No page error is raised.
//
// "Centred in the region within 2 px" means horizontal centring only:
// the heading and the copy are checked on the horizontal centre of
// their text (a range over the element's text, not the element's
// block box, which can span the region's width and so read "centred"
// even when the text is not) against the region's, and the proof
// requires no vertical centring or host flex.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts them only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca-boot-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca-boot-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

// The one pipeline and dataset the test plans; the finished run Run
// now starts for the pipeline.
const PIPELINE = {
  id: 'p-1036',
  name: 'Orders CDC',
  dataset_id: 'ds-1036',
  cdc_pattern: 'orders.*',
  schedule: '0 * * * *',
  is_enabled: true,
  created_at: '2026-09-01T00:00:00',
  updated_at: '2026-09-01T00:00:00',
};
const DATASETS = [
  {
    id: 'ds-1036',
    name: 'Orders',
    object_type: 'table',
    created_at: '2026-09-01T00:00:00',
    updated_at: '2026-09-01T00:00:00',
  },
];
const FINISHED_RUN = {
  id: 'run-1036-1',
  pipeline_id: 'p-1036',
  name: 'Run now load',
  status: 'completed',
  trigger: 'manual',
  started_at: '2026-11-01T02:00:00',
  finished_at: '2026-11-01T02:01:00',
  rows_read: 120,
  rows_written: 120,
  rows_suppressed: 0,
  error_detail: null,
};

test('issue1036 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so the token in the hash is judged against it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  // One route for every API call.  The mock's state is planned by the
  // test as it walks the panel: the reads answer the planned lists,
  // Run now answers with the finished run and the runs read lists it
  // from then on, and /api/auth/me answers for the current sign-in.
  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];
  const rows = { pipelines: [], datasets: DATASETS, runs: [] };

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
    if (url.pathname === '/api/pipelines') return json(200, rows.pipelines);
    if (url.pathname === '/api/datasets') return json(200, rows.datasets);
    if (url.pathname === '/api/runs') return json(200, rows.runs);
    // Run now: the finished run it starts, which the runs read lists
    // from then on.
    const runNow = url.pathname.match(/^\/api\/pipelines\/([^/]+)\/runs$/);
    if (runNow && request.method() === 'POST') {
      const pipelineId = decodeURIComponent(runNow[1]);
      rows.runs = rows.runs.filter((run) => String(run.pipeline_id) !== String(pipelineId));
      const run = Object.assign({}, FINISHED_RUN, { pipeline_id: pipelineId });
      rows.runs.push(run);
      return json(201, run);
    }
    return json(200, []);
  });

  // A fresh sign-in is a full document load: a hash-only change to the
  // current URL would not reload it, so leave the page, then arrive
  // with the token in the hash.
  const signIn = async (token) => {
    await page.goto('/');
    await page.goto('/studio.html?panel=ingestion#access_token=' + encodeURIComponent(token) + '&state=' + BOOT_STATE);
    await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in')
      .toContain('Bearer ' + token);
  };

  // ------------------------------------------------------------------
  // An admin, with no pipelines: the pipelines region holds the shared
  // empty state — the heading and the admin's sentence, each centred
  // in the region within 2 px, and nothing to press — and the runs
  // region still shows the line for before a pipeline is chosen.
  // ------------------------------------------------------------------
  rows.pipelines.length = 0;
  rows.runs.length = 0;
  expectedToken = ADMIN_JWT;
  meBody = ADMIN_ME;
  await signIn(ADMIN_JWT);

  const pipelinesEmpty = page.locator('[data-testid="ingestion-pipelines-empty"]');
  await expect(pipelinesEmpty, 'the pipelines empty state').toBeVisible();
  await expect(pipelinesEmpty).toHaveClass(/wh-empty-state/);
  await expect(pipelinesEmpty.locator('h3.wh-empty-state-title')).toHaveText('No pipelines yet');
  await expect(pipelinesEmpty.locator('p.wh-empty-state-copy'))
    .toHaveText('Pipelines appear here once you create them through the API (POST /api/pipelines).');
  await expect(pipelinesEmpty.locator('a, button'), 'nothing to press').toHaveCount(0);
  await expect(page.locator('[data-testid="ingestion-runs"]'),
    'the line shown before a pipeline is chosen')
    .toHaveText('Select a pipeline to see its runs.');

  // The heading and the sentence are each centred in the region within
  // 2 px — horizontal centring only, on the text's own box: the
  // element's block box can span the region's width, so its centre
  // would read "centred" even when the text is not.
  const centre = await page.evaluate(() => {
    const region = document.querySelector('#ingestion-pipeline-table-wrap').getBoundingClientRect();
    const textCx = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = range.getBoundingClientRect();
      return box.left + box.width / 2;
    };
    return {
      regionCx: region.left + region.width / 2,
      titleCx: textCx(document.querySelector('#ingestion-pipeline-table-wrap h3.wh-empty-state-title')),
      copyCx: textCx(document.querySelector('#ingestion-pipeline-table-wrap p.wh-empty-state-copy')),
    };
  });
  expect(Math.abs(centre.titleCx - centre.regionCx), 'the heading is centred in the region')
    .toBeLessThanOrEqual(2);
  expect(Math.abs(centre.copyCx - centre.regionCx), 'the sentence is centred in the region')
    .toBeLessThanOrEqual(2);

  // ------------------------------------------------------------------
  // An admin, with one pipeline and no runs, after a fresh sign-in:
  // once the pipeline is chosen, the runs region has its empty state,
  // with the admin's sentence and nothing to press; Run now then lists
  // the run, and the empty state is gone.
  // ------------------------------------------------------------------
  rows.pipelines.push(PIPELINE);
  rows.runs.length = 0;
  await signIn(ADMIN_JWT);

  const pipelineRow = page.locator('[data-testid="ingestion-pipeline-row"][data-id="p-1036"]');
  await expect(pipelineRow, 'the pipeline row').toBeVisible();
  await pipelineRow.click();

  const runsEmpty = page.locator('[data-testid="ingestion-runs-empty"]');
  await expect(runsEmpty, 'the runs empty state').toBeVisible();
  await expect(runsEmpty).toHaveClass(/wh-empty-state/);
  await expect(runsEmpty.locator('h3.wh-empty-state-title')).toHaveText('No runs for this pipeline yet');
  await expect(runsEmpty.locator('p.wh-empty-state-copy'))
    .toHaveText("Each run appears here, started by Run now in the pipeline's row or by a load sequence.");
  await expect(runsEmpty.locator('a, button'), 'nothing to press').toHaveCount(0);

  // Run now: the row shows the finished run's outcome, the runs region
  // lists the run, and the empty state is gone.
  await page.locator('[data-testid="ingestion-run-now"]').click();
  await expect(page.locator('[data-testid="ingestion-run-now-status"]'),
    'the row shows the finished run')
    .toHaveText('Run finished: completed');
  await expect(page.locator('[data-testid="ingestion-runs"] [data-testid="ingestion-run-row"]'),
    'the run is listed')
    .toHaveCount(1);
  await expect(page.locator('[data-testid="ingestion-run-status"]')).toHaveText('completed');
  await expect(runsEmpty, 'the empty state is gone').toHaveCount(0);

  // ------------------------------------------------------------------
  // A user without the admin role, with no pipelines, after a fresh
  // sign-in: the pipelines empty state with that user's sentence, and
  // nothing to press.
  // ------------------------------------------------------------------
  rows.pipelines.length = 0;
  rows.runs.length = 0;
  expectedToken = USER_JWT;
  meBody = USER_ME;
  await signIn(USER_JWT);

  const userPipelinesEmpty = page.locator('[data-testid="ingestion-pipelines-empty"]');
  await expect(userPipelinesEmpty, 'the pipelines empty state for the user').toBeVisible();
  await expect(userPipelinesEmpty).toHaveClass(/wh-empty-state/);
  await expect(userPipelinesEmpty.locator('h3.wh-empty-state-title')).toHaveText('No pipelines yet');
  await expect(userPipelinesEmpty.locator('p.wh-empty-state-copy'))
    .toHaveText('Pipelines appear here once an admin creates one.');
  await expect(userPipelinesEmpty.locator('a, button'), 'nothing to press for the user')
    .toHaveCount(0);

  // ------------------------------------------------------------------
  // The same user, with the pipeline, after a fresh sign-in: once it
  // is chosen, the runs' empty state with that user's sentence, and
  // nothing to press; the admin-only controls are absent while the
  // page still renders.
  // ------------------------------------------------------------------
  rows.pipelines.push(PIPELINE);
  rows.runs.length = 0;
  await signIn(USER_JWT);

  const userRow = page.locator('[data-testid="ingestion-pipeline-row"][data-id="p-1036"]');
  await expect(userRow, 'the page still renders the pipeline for the user').toBeVisible();
  await expect(userRow.locator('[data-testid="ingestion-pipeline-name"]')).toHaveText('Orders CDC');
  await expect(userRow.locator('[data-testid="ingestion-pipeline-dataset"]')).toHaveText('Orders');
  await expect(page.locator('[data-requires-role="admin"]'),
    'the admin-only controls are absent')
    .toHaveCount(0);
  await expect(page.locator('[data-testid="ingestion-run-now"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="ingestion-enabled-toggle"]')).toHaveCount(0);

  await userRow.click();
  const userRunsEmpty = page.locator('[data-testid="ingestion-runs-empty"]');
  await expect(userRunsEmpty, 'the runs empty state for the user').toBeVisible();
  await expect(userRunsEmpty).toHaveClass(/wh-empty-state/);
  await expect(userRunsEmpty.locator('h3.wh-empty-state-title')).toHaveText('No runs for this pipeline yet');
  await expect(userRunsEmpty.locator('p.wh-empty-state-copy'))
    .toHaveText('Each run appears here, started by an admin or by a load sequence.');
  await expect(userRunsEmpty.locator('a, button'), 'nothing to press for the user').toHaveCount(0);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
