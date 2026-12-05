// Proof for issue #947 — Studio's two run lists are loaded per selected
// row through the server's filter instead of fetched whole and
// filtered in the page:
//
// Boots /studio.html with the API mocked through page.route (as
// app/tests/issue872.spec.js does), signed in as an admin, and proves:
//   • the two run lists answer as the server does since #946: with
//     the filter, only the matching rows; without it, every row — the
//     fixtures are two pipelines and two sequences, one of each with
//     an id that needs encoding (pipe a/1, seq x/1);
//   • in the Ingestion tool, selecting each pipeline in turn shows
//     exactly that pipeline's runs, newest started_at first (a run
//     without a started_at last), and every GET /api/runs request
//     carries pipeline_id — the one for the encoded id carrying
//     pipeline_id=pipe%20a%2F1;
//   • in the Load sequences tool, selecting each sequence in turn
//     shows exactly that sequence's runs in the server's order, and
//     every GET /api/sequence-runs request carries sequence_id — the
//     one for the encoded id carrying sequence_id=seq%20x%2F1;
//   • no page error is raised.

const { test, expect } = require('@playwright/test');

const ADMIN_TOKEN = 'issue947-admin-token';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

// Two pipelines; 'pipe a/1' needs URL-encoding in the request.
const PIPELINES = [
  { id: 'pipe a/1', name: 'Pipe a/1', dataset_id: null, cdc_pattern: 'tbl_a.*', schedule: '0 1 * * *', is_enabled: true },
  { id: 'pipe-plain', name: 'Pipe plain', dataset_id: null, cdc_pattern: 'tbl_p.*', schedule: '0 2 * * *', is_enabled: false },
];

// Two sequences; 'seq x/1' needs URL-encoding in the request.
const SEQUENCES = [
  { id: 'seq x/1', name: 'Seq x/1', description: '' },
  { id: 'seq-plain', name: 'Seq plain', description: '' },
];

// The server's run table, in the order the server answers it — not
// the order the Ingestion tool displays (the tool sorts newest
// started_at first, a run without a started_at last), so a tool that
// stopped filtering or sorting falsifies the proof.
const RUNS = [
  { id: 'pa-mid', pipeline_id: 'pipe a/1', status: 'completed', started_at: '2026-11-30T09:00:00+00:00', finished_at: '2026-11-30T09:10:00+00:00' },
  { id: 'pp-new', pipeline_id: 'pipe-plain', status: 'completed', started_at: '2026-12-02T08:00:00+00:00', finished_at: '2026-12-02T08:05:00+00:00' },
  { id: 'pa-none', pipeline_id: 'pipe a/1', status: 'pending', started_at: null, finished_at: null },
  { id: 'pa-new', pipeline_id: 'pipe a/1', status: 'failed', started_at: '2026-12-01T09:00:00+00:00', finished_at: '2026-12-01T09:01:00+00:00' },
  { id: 'pp-old', pipeline_id: 'pipe-plain', status: 'completed', started_at: '2026-12-01T08:00:00+00:00', finished_at: '2026-12-01T08:05:00+00:00' },
];

// What each pipeline selection displays: exactly that pipeline's runs,
// newest started_at first, the run without a started_at last.
const PIPELINE_RUN_ROWS = {
  'pipe a/1': ['pa-new', 'pa-mid', 'pa-none'],
  'pipe-plain': ['pp-new', 'pp-old'],
};

// The server's sequence-run table, in the server's order — not sorted
// newest first (neither sequence's rows are), so a tool that started
// sorting falsifies the proof.
const SEQUENCE_RUNS = [
  { id: 'sx-early', sequence_id: 'seq x/1', name: 'Early load', status: 'completed', started_at: '2026-11-20T10:00:00+00:00', finished_at: '2026-11-20T10:05:00+00:00' },
  { id: 'sp-none', sequence_id: 'seq-plain', name: 'Waiting load', status: 'pending', started_at: null, finished_at: null },
  { id: 'sx-late', sequence_id: 'seq x/1', name: 'Late load', status: 'failed', started_at: '2026-11-21T10:00:00+00:00', finished_at: '2026-11-21T10:02:00+00:00' },
  { id: 'sp-early', sequence_id: 'seq-plain', name: 'Early load', status: 'completed', started_at: '2026-11-19T10:00:00+00:00', finished_at: '2026-11-19T10:01:00+00:00' },
];

// What each sequence selection displays: exactly that sequence's runs,
// in the server's order.
const SEQUENCE_RUN_ROWS = {
  'seq x/1': ['sx-early', 'sx-late'],
  'seq-plain': ['sp-none', 'sp-early'],
};

const BPMN_XML =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="def-issue947">' +
  '<bpmn:process id="proc-issue947">' +
  '<bpmn:serviceTask name="Step one"/>' +
  '</bpmn:process>' +
  '</bpmn:definitions>';

test('issue947 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  const meAuthorizations = [];
  // The raw ?query= of every run-list request the page sends.
  const runsQueries = [];
  const sequenceRunsQueries = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // Every /api/** request is mocked; the mock enforces the admin's
  // Bearer token, so a page that failed to sign in cannot pass as
  // authenticated.  The two run lists answer as the server does since
  // #946: with the filter, only the matching rows; without it, every
  // row.
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const auth = request.headers()['authorization'] || null;
    const fulfill = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/auth/config') return fulfill(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      meAuthorizations.push(auth);
      if (auth !== `Bearer ${ADMIN_TOKEN}`) return fulfill(401, { detail: 'Not authenticated' });
      return fulfill(200, ADMIN_ME);
    }
    if (auth !== `Bearer ${ADMIN_TOKEN}`) return fulfill(401, { detail: 'Not authenticated' });
    if (request.method() === 'GET' && url.pathname === '/api/runs') {
      runsQueries.push(url.search);
      const pipelineId = url.searchParams.get('pipeline_id');
      return fulfill(200, pipelineId === null
        ? RUNS
        : RUNS.filter((run) => run.pipeline_id === pipelineId));
    }
    if (request.method() === 'GET' && url.pathname === '/api/sequence-runs') {
      sequenceRunsQueries.push(url.search);
      const sequenceId = url.searchParams.get('sequence_id');
      return fulfill(200, sequenceId === null
        ? SEQUENCE_RUNS
        : SEQUENCE_RUNS.filter((run) => run.sequence_id === sequenceId));
    }
    if (request.method() === 'GET' && url.pathname === '/api/pipelines') return fulfill(200, PIPELINES);
    if (request.method() === 'GET' && url.pathname === '/api/load-sequences') return fulfill(200, SEQUENCES);
    if (request.method() === 'GET' && url.pathname === '/api/datasets') return fulfill(200, []);
    // The chosen sequence's BPMN: its id rides the path, and the server
    // decodes path segments.
    const bpmn = url.pathname.match(/^\/api\/load-sequences\/(.+)\/bpmn$/);
    if (request.method() === 'GET' && bpmn) {
      const id = decodeURIComponent(bpmn[1]);
      const sequence = SEQUENCES.find((item) => item.id === id);
      if (!sequence) return fulfill(404, { detail: 'Not found' });
      return fulfill(200, { process_key: 'proc_' + id, bpmn_xml: BPMN_XML });
    }
    // The Studio boot fetches many lists on startup: empty ones.
    return fulfill(200, []);
  });

  // The data-id of every run row the selector names, in document
  // order (the order the tool displays).
  const runRowIds = (selector) =>
    page.evaluate((sel) =>
      Array.from(document.querySelectorAll(sel)).map((el) => el.getAttribute('data-id')),
      selector
    );

  // Boot /studio.html the production way as an admin: the dev token
  // rides the URL hash and answers /api/auth/me as the admin.
  await page.goto('/studio.html#access_token=' + ADMIN_TOKEN);
  await expect(page.locator('#auth-status')).toContainText('Signed in · admin');
  await expect.poll(() => meAuthorizations).toContain(`Bearer ${ADMIN_TOKEN}`);

  // ---- The Ingestion tool: each pipeline in turn --------------------
  await page.click('.aidw-nav-item[data-nav-panel="ingestion"]');
  const pipelineRows = page.locator('[data-testid="ingestion-pipeline-row"]');
  await expect(pipelineRows).toHaveCount(PIPELINES.length);

  const ingestionRunRows = '#ingestion-runs [data-testid="ingestion-run-row"]';
  for (const [pipelineId, expected] of Object.entries(PIPELINE_RUN_ROWS)) {
    await page.click('[data-testid="ingestion-pipeline-row"][data-id="' + pipelineId + '"]');
    await expect
      .poll(() => runRowIds(ingestionRunRows), { message: `the runs of ${pipelineId}, newest started_at first` })
      .toEqual(expected);
  }

  // Every selection loaded its runs through the server's filter, the
  // id URL-encoded.
  expect(runsQueries.length, 'a GET /api/runs per pipeline selection').toBeGreaterThanOrEqual(2);
  for (const query of runsQueries) {
    expect(new URLSearchParams(query).has('pipeline_id'),
      'every GET /api/runs carries pipeline_id: ' + query).toBe(true);
  }
  expect(runsQueries, 'the encoded pipeline id is sent URL-encoded')
    .toContain('?pipeline_id=pipe%20a%2F1');

  // ---- The Load sequences tool: each sequence in turn ---------------
  await page.click('.aidw-nav-item[data-nav-panel="sequences"]');
  const sequenceRows = page.locator('[data-testid="sequence-row"]');
  await expect(sequenceRows).toHaveCount(SEQUENCES.length);

  const sequenceRunRows = '[data-testid="sequence-runs"] [data-testid="run-row"]';
  for (const [sequenceId, expected] of Object.entries(SEQUENCE_RUN_ROWS)) {
    await page.click('[data-testid="sequence-row"][data-id="' + sequenceId + '"]');
    await expect
      .poll(() => runRowIds(sequenceRunRows), { message: `the runs of ${sequenceId}, in the server's order` })
      .toEqual(expected);
  }

  // Every selection loaded its runs through the server's filter, the
  // id URL-encoded.
  expect(sequenceRunsQueries.length, 'a GET /api/sequence-runs per sequence selection')
    .toBeGreaterThanOrEqual(2);
  for (const query of sequenceRunsQueries) {
    expect(new URLSearchParams(query).has('sequence_id'),
      'every GET /api/sequence-runs carries sequence_id: ' + query).toBe(true);
  }
  expect(sequenceRunsQueries, 'the encoded sequence id is sent URL-encoded')
    .toContain('?sequence_id=seq%20x%2F1');

  expect(pageErrors, 'page errors').toEqual([]);
});
