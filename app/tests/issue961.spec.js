// Proof for issue #961 — every field the Process wizard authors carries
// exactly one label that reads the field's name, either wrapping the
// field (as "Default flow" wraps its checkbox) or pointing at it with
// `for`, and the label is visible on screen.
//
// Boots /studio.html?panel=wizard at 1440x900 with the API mocked through
// one page.route('**/api/**') — the auth config and an admin for
// /api/auth/me, [] for everything else — signed in through
// #access_token= in the URL. The mock answers only /api/ paths (a URL
// that carries /api/ only in its query or fragment keeps going to the
// server) and recognises the auth endpoints by their exact path, which
// the proof re-checks on a query-carrying boot and on an API request
// whose query mentions /api/auth/me. It reads each field's labels (the
// HTML form-control association, wrapping or for) and checks, for every
// field, that exactly one label is associated, that the label's own text
// nodes (not the text of the field it wraps) read the field's name, and
// that the label has a size on screen. The eleven text and number fields
// keep their placeholders, "Default flow" still reads "Default flow", and
// no page error is raised.
//
// Identity: the criteria concern login, so the proof also re-boots the
// page the production way for a role 'user' non-admin after a full
// reload: the token in the URL hash (#access_token=...&state=ca-boot, the
// state stored first by an init script), /api/auth/config and
// /api/auth/me mocked for that user — the page still renders, with the
// wizard's labeled forms and its admin-only create buttons absent.

const { test, expect } = require('@playwright/test');

const ADMIN_TOKEN = 'issue961-admin-token';
const VIEWER_TOKEN = 'issue961-viewer-token';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const VIEWER_ME = { authenticated: true, user: { id: 9, username: 'user', roles: ['user'] } };

// The wizard's authoring fields and the name each one's label reads.
const FIELDS = [
  ['#wizard-def-name', 'Definition name'],
  ['#wizard-def-key', 'Definition key'],
  ['#wizard-step-name', 'Step name'],
  ['#wizard-step-key', 'Step key'],
  ['#wizard-step-ordinal', 'Ordinal'],
  ['#wizard-step-type', 'Step type'],
  ['#wizard-step-service-impl', 'Service implementation'],
  ['#wizard-step-groups', 'Groups'],
  ['#wizard-step-form-key', 'Form key'],
  ['#wizard-flow-name', 'Flow name'],
  ['#wizard-flow-key', 'Flow key'],
  ['#wizard-flow-source', 'Source step'],
  ['#wizard-flow-target', 'Target step'],
  ['#wizard-flow-condition', 'Condition'],
];

// The eleven text and number fields, each keeping its placeholder.
const PLACEHOLDERS = [
  ['#wizard-def-name', 'Definition name'],
  ['#wizard-def-key', 'Definition key'],
  ['#wizard-step-name', 'Step name'],
  ['#wizard-step-key', 'Step key'],
  ['#wizard-step-ordinal', 'Ordinal'],
  ['#wizard-step-service-impl', 'Service implementation'],
  ['#wizard-step-groups', 'Groups'],
  ['#wizard-step-form-key', 'Form key'],
  ['#wizard-flow-name', 'Flow name'],
  ['#wizard-flow-key', 'Flow key'],
  ['#wizard-flow-condition', 'Condition'],
];

// The wizard's create buttons: admin-only, removed from the DOM for a
// non-admin by the wizard's role gate.
const ADMIN_ONLY_IDS = ['wizard-create-def-btn', 'wizard-create-step-btn', 'wizard-create-flow-btn'];

test('issue961 freeform', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The mock enforces the exact Bearer token of the current pass, so a
  // request from a page that failed to sign in cannot pass as
  // authenticated.
  let expectedToken = ADMIN_TOKEN;
  let meBody = ADMIN_ME;

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const auth = request.headers()['authorization'] || null;
    // The glob also matches URLs that carry /api/ only in their query or
    // fragment; those are not API calls, so they keep going to the server.
    if (!url.pathname.startsWith('/api/')) {
      await route.continue();
      return;
    }
    // The auth endpoints are recognised by their exact path, so a query
    // that mentions one cannot reroute another request.
    let status;
    let body;
    if (url.pathname === '/api/auth/config') {
      status = 200;
      body = AUTH_CONFIG;
    } else if (url.pathname === '/api/auth/me') {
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

  page.setViewportSize({ width: 1440, height: 900 });

  // ------------------------------------------------------------------
  // Pass 1 — admin: one visible label per field reading the field's
  // name, the placeholders and "Default flow" kept
  // ------------------------------------------------------------------
  await page.goto(`/studio.html?panel=wizard#access_token=${ADMIN_TOKEN}`);
  await expect(page.locator('#auth-status')).toContainText('Signed in · admin');

  const proof = await page.evaluate(([fields, placeholders]) => {
    // The label's own text: its text nodes only, never the text of the
    // field it wraps (a wrapping label's surrounding whitespace does not
    // count as text the label reads).
    const ownText = (label) =>
      Array.from(label.childNodes)
        .filter((node) => node.nodeType === 3)
        .map((node) => node.textContent)
        .join('')
        .trim();

    const rows = fields.map(([selector, name]) => {
      const field = document.querySelector(selector);
      const labels = field ? Array.from(field.labels) : [];
      const label = labels[0];
      const box = label ? label.getBoundingClientRect() : null;
      return {
        name,
        labelCount: labels.length,
        ownText: label ? ownText(label) : null,
        width: box ? box.width : 0,
        height: box ? box.height : 0,
      };
    });

    const placeholderRows = placeholders.map(([selector, placeholder]) => ({
      selector,
      expected: placeholder,
      placeholder: document.querySelector(selector)?.getAttribute('placeholder') ?? null,
    }));

    const defaultField = document.getElementById('wizard-flow-default');
    const defaultLabel = defaultField ? Array.from(defaultField.labels)[0] : null;

    return {
      rows,
      placeholderRows,
      defaultFlowText: defaultLabel ? ownText(defaultLabel) : null,
    };
  }, [FIELDS, PLACEHOLDERS]);

  for (const row of proof.rows) {
    expect(row.labelCount, `label count of "${row.name}"`).toBe(1);
    expect(row.ownText, `label text of "${row.name}"`).toBe(row.name);
    expect(row.width, `label width of "${row.name}"`).toBeGreaterThan(0);
    expect(row.height, `label height of "${row.name}"`).toBeGreaterThan(0);
  }

  for (const row of proof.placeholderRows) {
    expect(row.placeholder, `placeholder of ${row.selector}`).toBe(row.expected);
  }
  expect(proof.defaultFlowText, 'Default flow label text').toBe('Default flow');
  expect(pageErrors, 'admin page errors').toEqual([]);

  // ------------------------------------------------------------------
  // The mock's path discipline: a boot whose query merely carries an
  // /api/ string still renders from the server, an API request whose
  // query mentions /api/auth/me still answers as that API path, and a
  // boot whose query carries the auth string is not an API call either.
  // ------------------------------------------------------------------
  await page.goto(`/studio.html?panel=wizard&next=/api/flows#access_token=${ADMIN_TOKEN}`);
  await expect(page.locator('#auth-status')).toContainText('Signed in · admin');
  await expect(page.locator('label[for="wizard-def-name"]')).toBeVisible();

  const apiWithAuthQuery = await page.evaluate(async (token) => {
    const response = await fetch('/api/flows?next=/api/auth/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    return { status: response.status, body: await response.json() };
  }, ADMIN_TOKEN);
  expect(apiWithAuthQuery.status, 'API request whose query mentions /api/auth/me').toBe(200);
  expect(JSON.stringify(apiWithAuthQuery.body), 'that request answers as /api/flows').toBe('[]');

  await page.goto(`/studio.html?panel=wizard&next=/api/auth/me#access_token=${ADMIN_TOKEN}`);
  await expect(page.locator('#auth-status')).toContainText('Signed in · admin');

  // ------------------------------------------------------------------
  // Pass 2 — a role 'user' non-admin, booted the production way after a
  // full reload: the token rides the URL hash with the state the tab
  // stored first, /api/auth/config and /api/auth/me answer for that
  // user — the labeled panel still renders while the wizard's
  // admin-only create buttons are absent.
  // ------------------------------------------------------------------
  expectedToken = VIEWER_TOKEN;
  meBody = VIEWER_ME;

  // A hash-only hop would skip the boot, so leave the document first.
  await page.goto('about:blank');
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));
  await page.goto(`/studio.html?panel=wizard#access_token=${VIEWER_TOKEN}&state=ca-boot`);
  await expect(page.locator('#auth-status')).toContainText('Signed in · user');

  // The hash token was adopted and the single-use state was consumed.
  expect(await page.evaluate(() => sessionStorage.getItem('aicrm_token'))).toBe(VIEWER_TOKEN);
  expect(await page.evaluate(() => sessionStorage.getItem('aicrm_oidc_state'))).toBeNull();

  // The page still renders: the wizard's admin-only controls — the
  // labeled forms and the create buttons — left the DOM with the
  // role gate.
  await expect(page.locator('label[for="wizard-def-name"]')).toHaveCount(0);
  await expect(page.locator('label:has(#wizard-flow-default)')).toHaveCount(0);
  for (const id of ADMIN_ONLY_IDS) {
    await expect(page.locator(`#${id}`)).toHaveCount(0);
  }
  expect(pageErrors, 'viewer page errors').toEqual([]);
});
