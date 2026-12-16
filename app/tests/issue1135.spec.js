'use strict';

// Proof for issue #1135 — the sources form accepts only a web address as
// the endpoint (app/js/sources.js).  Once the name and the endpoint hold
// a value, the trimmed endpoint is accepted only when it parses as an
// absolute URL whose scheme is http or https, in any case, and which has
// a host.  Any other endpoint sends nothing and puts the sentence
// `Enter the endpoint URL as a web address that starts with https:// or http://.`
// in the form's one alert line directly after the form: the endpoint
// carries aria-invalid="true" and the described-by pointing at that
// line, the name carries neither, and the focus moves to the endpoint; a
// repeated submit reuses the one line, and typing into the endpoint
// lifts its mark and the line.  The blank fields keep their own
// sentences, which come first.  An accepted endpoint reaches the
// connection as typed, without its outer spaces, and clears the line and
// the marks.
//
// The API is mocked through one page.route('**/api/**'): the auth config
// and /api/auth/me answering for the admin, GET/POST /api/sources with
// the created sources, POST /api/source-connections (whose endpoint the
// form sent), POST /api/odata-service-configs and
// POST /api/sources/<id>/discover answered 201/200, [] for any other
// read.  The posts are recorded on arrival.  The test signs in as the
// admin the production way — a JWT in the URL hash as
// #access_token=...&state=ca-boot against the state stored first by
// page.addInitScript — at /studio.html?panel=sources (1440x900).

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped token: the hash adopts one only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1135-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

const NAME = 'Ledger';
const ERROR_ADDRESS =
  'Enter the endpoint URL as a web address that starts with https:// or http://.';
const ERROR_NAME = 'Enter a source name.';
const ERROR_ENDPOINT = 'Enter an endpoint URL.';

// Endpoints that are not web addresses: a bare host, another scheme,
// a scheme with nothing after it, and two more non-http schemes.
const NOT_ADDRESSES = [
  'svc.example.com/odata',
  'ftp://files.example.com/odata',
  'https://',
  'javascript:alert(1)',
  'mailto:ops@example.com',
];

// An accepted endpoint, carried to the connection exactly as typed, and
// a padded one, carried without its outer spaces.
const HTTPS_ADDRESS = 'HTTPS://Ledger.Example.com/odata';
const PADDED_ADDRESS = ' http://plain.example.com:8080/odata ';
const TRIMMED_ADDRESS = 'http://plain.example.com:8080/odata';

test('issue1135 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so a JWT in the hash is adopted only against
  // it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  const sourcePosts = [];        // POST /api/sources bodies, on arrival
  const connectionPosts = [];    // POST /api/source-connections bodies, on arrival
  const configPosts = [];        // POST /api/odata-service-configs bodies, on arrival
  const discoverCalls = [];      // POST /api/sources/<id>/discover paths, on arrival
  const createdSources = [];

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const auth = request.headers()['authorization'] || null;
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      if (auth === 'Bearer ' + ADMIN_JWT) return json(200, ADMIN_ME);
      return json(401, { detail: 'Not authenticated' });
    }
    if (method === 'POST' && url.pathname === '/api/sources') {
      const body = JSON.parse(request.postData() || '{}');
      sourcePosts.push(body);
      const src = { id: 'src-1135-' + createdSources.length, name: (body && body.name) || '' };
      createdSources.push(src);
      return json(201, src);
    }
    if (method === 'GET' && url.pathname === '/api/sources') return json(200, createdSources);
    if (method === 'POST' && url.pathname === '/api/source-connections') {
      connectionPosts.push(JSON.parse(request.postData() || '{}'));
      return json(201, { id: 'conn-1135-' + connectionPosts.length });
    }
    if (method === 'POST' && url.pathname === '/api/odata-service-configs') {
      configPosts.push(JSON.parse(request.postData() || '{}'));
      return json(201, { id: 'cfg-1135-' + configPosts.length });
    }
    if (method === 'POST' && /^\/api\/sources\/[^/]+\/discover$/.test(url.pathname)) {
      discoverCalls.push(url.pathname);
      return json(200, {
        datasets_discovered: 2, fields_discovered: 5,
        suggestions_created: 1, pii_flags_created: 0,
      });
    }
    return json(200, []); // any other read
  });

  const nameInput = page.locator('#src-name');
  const endpointInput = page.locator('#src-endpoint');
  const submitBtn = page.locator('#src-submit');
  const errorLine = page.locator('[data-testid="source-form-error"]');

  // A field's invalid mark, its described-by, and whether the focus is
  // in it.
  const fieldState = (locator) => locator.evaluate((input) => ({
    invalid: input.getAttribute('aria-invalid'),
    describedBy: input.getAttribute('aria-describedby'),
    focused: document.activeElement === input,
  }));
  // The alert line is the element directly after the form.
  const alertDirectlyAfterForm = () => page.evaluate(() => {
    const form = document.getElementById('source-form');
    return !!(form && form.nextElementSibling
      && form.nextElementSibling.getAttribute('data-testid') === 'source-form-error');
  });
  const nothingSent = () => {
    expect(sourcePosts, 'no source was posted').toEqual([]);
    expect(connectionPosts, 'no connection was posted').toEqual([]);
  };

  // Boot the production way: the JWT in the URL hash against the stored
  // state, /api/auth/config and /api/auth/me answered for the admin.
  await page.goto('/studio.html?panel=sources#access_token='
    + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect(page.locator('#auth-status'), 'signed in as the admin')
    .toContainText('Signed in · admin');
  await expect(submitBtn, 'the Add source button is on').toBeEnabled();

  // ------------------------------------------------------------------
  // An endpoint that is not a web address: nothing is sent, the form's
  // one line says it is not a web address, the endpoint alone is marked
  // invalid and described by the line, and the focus is in the endpoint.
  // A repeated submit reuses the one line.
  // ------------------------------------------------------------------
  for (const endpoint of NOT_ADDRESSES) {
    await nameInput.fill(NAME);
    await endpointInput.fill(endpoint);
    await submitBtn.click();
    await expect(errorLine, `one line after the endpoint ${endpoint}`)
      .toHaveCount(1);
    await expect(errorLine, `the line says ${endpoint} is not a web address`)
      .toHaveText(ERROR_ADDRESS);
    nothingSent();
    await expect(errorLine, 'the line carries the alert role')
      .toHaveAttribute('role', 'alert');
    await expect(errorLine, 'the line carries its id')
      .toHaveAttribute('id', 'source-form-error');
    expect(await alertDirectlyAfterForm(), 'the line sits directly after the form')
      .toBe(true);
    const endpointState = await fieldState(endpointInput);
    expect(endpointState.invalid, `the endpoint ${endpoint} is marked invalid`)
      .toBe('true');
    expect(endpointState.describedBy, `the endpoint ${endpoint} is described by the line`)
      .toBe('source-form-error');
    expect(endpointState.focused, 'the focus is in the endpoint').toBe(true);
    const nameState = await fieldState(nameInput);
    expect(nameState.invalid, 'the name carries no invalid mark').toBeNull();
    expect(nameState.describedBy, 'the name is not described by the line').toBeNull();
  }
  nothingSent();

  // Typing into the endpoint lifts its mark and the line with it.
  await endpointInput.fill('x');
  const typedState = await fieldState(endpointInput);
  expect(typedState.invalid, 'the typing lifts the endpoint mark').toBeNull();
  expect(typedState.describedBy, 'the typing lifts the described-by').toBeNull();
  await expect(errorLine, 'the line goes with the last mark').toHaveCount(0);

  // ------------------------------------------------------------------
  // The blank fields keep their own sentences, which come first: a
  // blank name says so even when the endpoint is not a web address, and
  // a blank endpoint says so rather than naming a web address.
  // ------------------------------------------------------------------
  await nameInput.fill('');
  await endpointInput.fill('svc.example.com/odata');
  await submitBtn.click();
  await expect(errorLine, 'the blank name keeps its own sentence')
    .toHaveText(ERROR_NAME);
  nothingSent();
  expect((await fieldState(nameInput)).focused, 'the focus is in the name field').toBe(true);
  const blankNameState = await fieldState(nameInput);
  expect(blankNameState.invalid, 'the blank name is marked invalid').toBe('true');

  await nameInput.fill(NAME);
  await endpointInput.fill('   ');
  await submitBtn.click();
  await expect(errorLine, 'the blank endpoint keeps its own sentence')
    .toHaveText(ERROR_ENDPOINT);
  nothingSent();
  expect((await fieldState(endpointInput)).focused, 'the focus is in the endpoint')
    .toBe(true);

  // ------------------------------------------------------------------
  // HTTPS://Ledger.Example.com/odata is a web address: it goes as typed
  // — the source is created once, the connection carries that exact text
  // — and the line and the endpoint's marks are gone.
  // ------------------------------------------------------------------
  await nameInput.fill(NAME);
  await endpointInput.fill(HTTPS_ADDRESS);
  await submitBtn.click();
  await expect.poll(() => sourcePosts.length, 'the press sent the source').toBe(1);
  expect(sourcePosts, 'the source carries the typed name')
    .toEqual([{ name: NAME, type: 'odata' }]);
  await expect.poll(() => connectionPosts.length, 'the connection was saved').toBe(1);
  expect(connectionPosts[0].endpoint, 'the connection carried the endpoint exactly as typed')
    .toBe(HTTPS_ADDRESS);
  await expect(errorLine, 'the line is gone with the accepted endpoint').toHaveCount(0);
  const httpsState = await fieldState(endpointInput);
  expect(httpsState.invalid, 'the accepted endpoint carries no invalid mark').toBeNull();
  expect(httpsState.describedBy, 'the accepted endpoint carries no described-by').toBeNull();

  // ------------------------------------------------------------------
  // A padded http address goes too, without its outer spaces.
  // ------------------------------------------------------------------
  await nameInput.fill(NAME);
  await endpointInput.fill(PADDED_ADDRESS);
  await submitBtn.click();
  await expect.poll(() => sourcePosts.length, 'the second source was posted').toBe(2);
  await expect.poll(() => connectionPosts.length, 'the second connection was saved').toBe(2);
  expect(connectionPosts[1].endpoint, 'the padded endpoint reached the connection trimmed')
    .toBe(TRIMMED_ADDRESS);
  await expect(errorLine, 'no line for an accepted endpoint').toHaveCount(0);
  await expect.poll(() => configPosts.length, 'both chains ran their OData config').toBe(2);
  await expect.poll(() => discoverCalls.length, 'both chains ran the discovery').toBe(2);
  await expect(page.locator('.src-row'), 'both sources are listed').toHaveCount(2);
  await expect(submitBtn, 'the button is on again').toBeEnabled();

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
