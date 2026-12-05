// Proof for issue #941 — the warehouse and Studio views share one HTML
// escaper (js/escape.js), and every view's _esc is a one-line delegation
// to it.
//
// Boots /index.html and then /studio.html with the API mocked through
// page.route (as app/tests/issue872.spec.js does), signed in as an admin.
// In each page it checks every view that page loads — Charts, Warehouse,
// Drilldown and Shell on index.html; Warehouse, Sources, Wizard,
// Sequences, SequenceRuns, Retention, Ingestion and Shell on studio.html:
//   • HtmlEscape.text maps a"b'c<d>& to a&quot;b&#39;c&lt;d&gt;&amp;;
//   • each view's _esc maps the same value to the same escaped string,
//     calling HtmlEscape.text exactly once (the calls are counted by
//     wrapping HtmlEscape.text in the page, restored afterwards);
//   • _esc(null) is '' for Drilldown and Wizard, 'null' for the rest;
//   • _esc(42) is '42' for every view;
//   • and no page error is raised.
//
// Identity: the criteria concern roles and login, so the proof also
// re-boots the page the production way for a role 'user' non-admin after
// a full reload: the token in the URL hash (#access_token=...&state=
// ca-boot, the state stored first by an init script), /api/auth/config
// and /api/auth/me mocked for that user — the page still renders while
// no element carrying data-requires-role="admin" survives.

const { test, expect } = require('@playwright/test');

const ADMIN_TOKEN = 'issue941-admin-token';
const VIEWER_TOKEN = 'issue941-viewer-token';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const VIEWER_ME = { authenticated: true, user: { id: 9, username: 'user', roles: ['user'] } };

const HOSTILE = 'a"b\'c<d>&';
const HOSTILE_ESCAPED = 'a&quot;b&#39;c&lt;d&gt;&amp;';

// The views each page loads, with what its _esc(null) must give:
// Drilldown and Wizard map null to '', the rest to 'null'.
const INDEX_VIEWS = [
  ['Charts', 'null'],
  ['Warehouse', 'null'],
  ['Drilldown', ''],
  ['Shell', 'null'],
];

const STUDIO_VIEWS = [
  ['Warehouse', 'null'],
  ['Sources', 'null'],
  ['Wizard', ''],
  ['Sequences', 'null'],
  ['SequenceRuns', 'null'],
  ['Retention', 'null'],
  ['Ingestion', 'null'],
  ['Shell', 'null'],
];

// Node side of the in-page proof: the escaper maps the hostile value, the
// page checked exactly the views it loads, and each view's _esc delegates
// to it once, handles null per its own rule and stringifies numbers.
function checkPageProof(pageName, proof, expected) {
  expect(proof.escaper, `${pageName}: HtmlEscape.text of the hostile value`).toBe(HOSTILE_ESCAPED);
  expect(
    proof.views.map((view) => view.name),
    `${pageName}: the views checked`
  ).toEqual(expected.map(([name]) => name));
  for (const view of proof.views) {
    const nullExpected = expected.find(([name]) => name === view.name)[1];
    expect(view.hostile, `${pageName}: ${view.name}._esc of the hostile value`).toBe(HOSTILE_ESCAPED);
    expect(view.calls, `${pageName}: ${view.name}._esc calls to HtmlEscape.text`).toBe(1);
    expect(view.nullValue, `${pageName}: ${view.name}._esc(null)`).toBe(nullExpected);
    expect(view.number, `${pageName}: ${view.name}._esc(42)`).toBe('42');
  }
}

test('issue941 freeform', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The mock enforces the exact Bearer token for the current pass, so a
  // request from a page that failed to sign in cannot pass as
  // authenticated.
  let expectedToken = ADMIN_TOKEN;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = request.url();
    const auth = request.headers()['authorization'] || null;
    let status;
    let body;
    if (url.includes('/api/auth/config')) {
      status = 200;
      body = AUTH_CONFIG;
    } else if (url.includes('/api/auth/me')) {
      meAuthorizations.push(auth);
      status = auth === `Bearer ${expectedToken}` ? 200 : 401;
      body = status === 200 ? meBody : { detail: 'Not authenticated' };
    } else if (auth !== `Bearer ${expectedToken}`) {
      status = 401;
      body = { detail: 'Not authenticated' };
    } else {
      status = 200;
      body = [];
    }
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  });

  // ------------------------------------------------------------------
  // Pass 1 — admin: the escaper and each view's _esc, page by page
  // ------------------------------------------------------------------

  // /index.html loads Charts, Warehouse, Drilldown and Shell.
  await page.goto(`/index.html#access_token=${ADMIN_TOKEN}`);
  await expect(page.locator('#auth-status')).toContainText('Signed in · admin');
  await expect(page.locator('#dashboards [data-testid="notice"]')).toBeVisible();

  const indexProof = await page.evaluate(
    ([hostile]) => {
      const originalText = HtmlEscape.text;
      const prove = (view, name, nullExpected) => {
        let calls = 0;
        HtmlEscape.text = (value) => {
          calls += 1;
          return originalText(value);
        };
        let hostileResult;
        try {
          hostileResult = view._esc(hostile);
        } finally {
          HtmlEscape.text = originalText;
        }
        return {
          name,
          nullExpected,
          hostile: hostileResult,
          calls,
          nullValue: view._esc(null),
          number: view._esc(42),
        };
      };
      return {
        escaper: HtmlEscape.text(hostile),
        views: [
          prove(Charts, 'Charts', 'null'),
          prove(Warehouse, 'Warehouse', 'null'),
          prove(Drilldown, 'Drilldown', ''),
          prove(Shell, 'Shell', 'null'),
        ],
      };
    },
    [HOSTILE]
  );
  checkPageProof('index.html', indexProof, INDEX_VIEWS);
  expect(pageErrors, 'index.html page errors').toEqual([]);

  // /studio.html loads the Studio views plus Warehouse and Shell.
  await page.goto(`/studio.html#access_token=${ADMIN_TOKEN}`);
  await expect(page.locator('#auth-status')).toContainText('Signed in · admin');
  await expect(page.locator('#sources')).toContainText('No sources yet');

  const studioProof = await page.evaluate(
    ([hostile]) => {
      const originalText = HtmlEscape.text;
      const prove = (view, name, nullExpected) => {
        let calls = 0;
        HtmlEscape.text = (value) => {
          calls += 1;
          return originalText(value);
        };
        let hostileResult;
        try {
          hostileResult = view._esc(hostile);
        } finally {
          HtmlEscape.text = originalText;
        }
        return {
          name,
          nullExpected,
          hostile: hostileResult,
          calls,
          nullValue: view._esc(null),
          number: view._esc(42),
        };
      };
      return {
        escaper: HtmlEscape.text(hostile),
        views: [
          prove(Warehouse, 'Warehouse', 'null'),
          prove(Sources, 'Sources', 'null'),
          prove(Wizard, 'Wizard', ''),
          prove(Sequences, 'Sequences', 'null'),
          prove(SequenceRuns, 'SequenceRuns', 'null'),
          prove(Retention, 'Retention', 'null'),
          prove(Ingestion, 'Ingestion', 'null'),
          prove(Shell, 'Shell', 'null'),
        ],
      };
    },
    [HOSTILE]
  );
  checkPageProof('studio.html', studioProof, STUDIO_VIEWS);
  expect(pageErrors, 'studio.html page errors').toEqual([]);

  // ------------------------------------------------------------------
  // Pass 2 — a role 'user' non-admin, booted the production way after a
  // full reload: the token rides the URL hash with the state the tab
  // stored first, /api/auth/config and /api/auth/me answer for that
  // user — the page still renders while no admin-only control survives.
  // ------------------------------------------------------------------
  expectedToken = VIEWER_TOKEN;
  meBody = VIEWER_ME;
  meAuthorizations.length = 0;

  // A hash-only hop would skip the boot, so leave the document first.
  await page.goto('about:blank');
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));
  await page.goto(`/studio.html#access_token=${VIEWER_TOKEN}&state=ca-boot`);
  await expect(page.locator('#auth-status')).toContainText('Signed in · user');
  await expect(page.locator('#sources')).toContainText('No sources yet');

  // The hash token was adopted, the single-use state was consumed, and
  // /api/auth/me carried the viewer's token.
  expect(await page.evaluate(() => sessionStorage.getItem('aicrm_token'))).toBe(VIEWER_TOKEN);
  expect(await page.evaluate(() => sessionStorage.getItem('aicrm_oidc_state'))).toBeNull();
  await expect.poll(() => meAuthorizations).toContain(`Bearer ${VIEWER_TOKEN}`);

  // No element carrying data-requires-role="admin" survives for a
  // non-admin: the source form, the wizard's create buttons and the
  // Feed keys tool all left the DOM with the role gate.
  await expect(page.locator('[data-requires-role="admin"]')).toHaveCount(0);
  expect(pageErrors, 'viewer page errors').toEqual([]);
});
