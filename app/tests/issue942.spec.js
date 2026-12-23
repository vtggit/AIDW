// Proof for issue #942 — the sidebar's Studio links are built from the
// Shell's one list of Studio tools (Shell.tools) instead of ten
// hand-written links:
//
// Boots /studio.html with the API mocked through page.route (as
// app/tests/issue872.spec.js does), signed in as an admin, and checks in
// the page:
//   • Shell.tools is an array whose [name, label, requiresRole] triples
//     are the eleven tools in sidebar order: sources "Data sources",
//     datasets "Datasets",
//     suggestions "Suggestions", outcomes "Suggestion outcomes", pii
//     "PII flags", wizard "Process
//     wizard", sequences "Load sequences", retention "Data retention",
//     ingestion "Ingestion", feedkeys "Feed keys" (admin) and audit
//     "Audit history";
//   • Shell._sidebarHtml() contains the Dashboards link, then the eleven
//     links exactly as the shell writes them, then </nav>;
//   • pushing {name: 'probe', label: 'Probe <tool> & "co"', panels:
//     ['probe'], requiresRole: 'admin'} onto Shell.tools adds its link
//     after the eleven, the label escaped (Probe &lt;tool&gt; &amp;
//     &quot;co&quot;) with data-requires-role="admin"; popping it leaves
//     the markup as before;
//   • the sidebar on the page has one .aidw-nav-item[data-nav-panel]
//     link per tool, in order, with its label as its text and
//     studio.html?panel=NAME as its href; and no page error is raised.
//
// Identity: the criteria concern roles, so the proof also re-boots the
// page the production way for a role 'user' non-admin after a full
// reload: the token in the URL hash (#access_token=...&state=ca-boot,
// the state stored first by an init script), /api/auth/config and
// /api/auth/me mocked for that user — the page still renders while the
// admin-only Feed keys link is absent.

const { test, expect } = require('@playwright/test');

const ADMIN_TOKEN = 'issue942-admin-token';
const VIEWER_TOKEN = 'issue942-viewer-token';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const VIEWER_ME = { authenticated: true, user: { id: 9, username: 'user', roles: ['user'] } };

// The eleven Studio tools in sidebar order: [name, label, requiresRole].
const TOOLS = [
  ['sources', 'Data sources', null],
  ['datasets', 'Datasets', null],
  ['suggestions', 'Suggestions', null],
  ['outcomes', 'Suggestion outcomes', null],
  ['pii', 'PII flags', null],
  ['wizard', 'Process wizard', null],
  ['sequences', 'Load sequences', null],
  ['retention', 'Data retention', null],
  ['ingestion', 'Ingestion', null],
  ['feedkeys', 'Feed keys', 'admin'],
  ['audit', 'Audit history', null],
];

// The links the shell writes, one per tool, in sidebar order.
const STUDIO_LINKS = TOOLS.map(([name, label, role]) =>
  '<a class="aidw-nav-item" href="studio.html?panel=' + name +
  '" data-nav-panel="' + name +
  '" data-testid="nav-' + name + '"' +
  (role ? ' data-requires-role="' + role + '"' : '') +
  '>' + label + '</a>'
).join('');

const DASHBOARDS_LINK =
  '<a class="aidw-nav-item" href="index.html" data-nav="dashboards" data-testid="nav-dashboards">Dashboards</a>';

// The hostile probe pushed onto the list: its label must come out
// escaped and its role gate kept.
const PROBE = { name: 'probe', label: 'Probe <tool> & "co"', panels: ['probe'], requiresRole: 'admin' };
const PROBE_LINK =
  '<a class="aidw-nav-item" href="studio.html?panel=probe" data-nav-panel="probe" data-testid="nav-probe" data-requires-role="admin">Probe &lt;tool&gt; &amp; &quot;co&quot;</a>';

test('issue942 freeform', async ({ page }) => {
  const pageErrors = [];
  const meAuthorizations = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The mock enforces the exact Bearer token for the current pass, so a
  // request from a page that failed to sign in cannot pass as
  // authenticated.
  let expectedToken = ADMIN_TOKEN;
  let meBody = ADMIN_ME;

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
  // Pass 1 — admin
  // ------------------------------------------------------------------
  await page.goto(`/studio.html#access_token=${ADMIN_TOKEN}`);
  await expect(page.locator('#auth-status')).toContainText('Signed in · admin');
  // The role gate puts the admin-only Feed keys link back once auth
  // settles — wait for it so the rendered sidebar is the full ten.
  await expect(page.locator('.aidw-nav-item[data-nav-panel="feedkeys"]')).toHaveCount(1);

  // The whole in-page proof runs in one callback; the hostile probe
  // label reaches it only as plain data, in the single argument
  // Playwright allows.
  const proof = await page.evaluate(([probe]) => {
    const base = Shell._sidebarHtml();
    Shell.tools.push(probe);
    const withProbe = Shell._sidebarHtml();
    Shell.tools.pop();
    const restored = Shell._sidebarHtml();
    return {
      toolsIsArray: Array.isArray(Shell.tools),
      triples: Shell.tools.map((tool) => [tool.name, tool.label, tool.requiresRole || null]),
      base,
      withProbe,
      restored,
      navLinks: Array.from(
        document.querySelectorAll('[data-testid="sidebar-nav"] a.aidw-nav-item[data-nav-panel]')
      ).map((link) => ({
        panel: link.getAttribute('data-nav-panel'),
        label: link.textContent.trim(),
        href: link.getAttribute('href'),
      })),
    };
  }, [PROBE]);

  expect(proof.toolsIsArray, 'Shell.tools is an array').toBe(true);
  expect(proof.triples, 'the [name, label, requiresRole] triples in sidebar order').toEqual(TOOLS);
  expect(proof.base, 'the Dashboards link, then the eleven links, then </nav>')
    .toContain(DASHBOARDS_LINK + STUDIO_LINKS + '</nav>');

  // The pushed probe gains its link after the eleven, the label escaped
  // and its role gate kept...
  expect(proof.withProbe, 'the probe link after the eleven').toContain(STUDIO_LINKS + PROBE_LINK);
  expect(proof.withProbe, 'the probe label escaped').toContain('Probe &lt;tool&gt; &amp; &quot;co&quot;');
  // ...and popping it leaves the markup as before.
  expect(proof.restored, 'the markup after the pop').toBe(proof.base);

  // The sidebar the page renders: one link per tool, in order, its
  // label as text, studio.html?panel=NAME as the href.
  expect(proof.navLinks, 'one link per tool, in order').toEqual(
    TOOLS.map(([name, label]) => ({ panel: name, label, href: 'studio.html?panel=' + name }))
  );
  expect(pageErrors, 'page errors').toEqual([]);

  // ------------------------------------------------------------------
  // Pass 2 — a role 'user' non-admin, booted the production way after a
  // full reload: the token rides the URL hash with the state the tab
  // stored first, /api/auth/config and /api/auth/me answer for that
  // user — the page still renders while the admin-only control is
  // absent.
  // ------------------------------------------------------------------
  expectedToken = VIEWER_TOKEN;
  meBody = VIEWER_ME;
  meAuthorizations.length = 0;

  // A hash-only hop would skip the boot, so leave the document first.
  await page.goto('about:blank');
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));
  await page.goto(`/studio.html#access_token=${VIEWER_TOKEN}&state=ca-boot`);
  await expect(page.locator('#auth-status')).toContainText('Signed in · user');

  // The hash token was adopted, the single-use state was consumed, and
  // /api/auth/me carried the viewer's token.
  expect(await page.evaluate(() => sessionStorage.getItem('aicrm_token'))).toBe(VIEWER_TOKEN);
  expect(await page.evaluate(() => sessionStorage.getItem('aicrm_oidc_state'))).toBeNull();
  await expect.poll(() => meAuthorizations).toContain(`Bearer ${VIEWER_TOKEN}`);

  // The page still renders: the shell is up, the default tool shows,
  // the signed-in user sits at the sidebar bottom...
  await expect(page.locator('[data-testid="sidebar"]')).toBeVisible();
  await expect(page.locator('.aidw-page-title')).toHaveText('Studio · Data sources');
  await expect(page.locator('[data-panel="sources"]')).toBeVisible();
  await expect(page.locator('[data-testid="sidebar"] [data-testid="auth-status"]')).toHaveText('Signed in · user');

  // ...while the admin-only control is absent: the role-gated Feed keys
  // link left the DOM and no admin-only element survives for a
  // non-admin.
  await expect(page.locator('.aidw-nav-item[data-nav-panel="feedkeys"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="sidebar-nav"] [data-requires-role="admin"]')).toHaveCount(0);
  await expect(page.locator('[data-requires-role="admin"]')).toHaveCount(0);
  expect(pageErrors, 'viewer page errors').toEqual([]);
});
