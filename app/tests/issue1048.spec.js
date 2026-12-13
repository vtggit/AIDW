'use strict';

// Proof for issue #1048 — the sources tool's empty list holds the
// shared empty state.  With no source, #sources holds, in place of the
// line, one element of class "wh-empty-state" (data-testid
// "sources-empty"): the h3.wh-empty-state-title "No sources yet"; the
// p.wh-empty-state-copy's one sentence — for an admin, "Sources appear
// here as you add them above; adding one also finds its datasets.", for
// anyone else, "Sources appear here once an admin adds one." — and, for
// an admin only, an "Add a source" button (type button, btn
// btn-secondary, data-testid "sources-start"), which moves the focus to
// the form's name field (#src-name) when pressed; there is nothing else
// in the state to press.  Once a source is added through the form, its
// row replaces the empty state.  The form, the count, the error note
// with its Retry and the skeleton rows do not change.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, and /api/auth/me answering for an admin, then for a user
// without the admin role; the sources read (/api/sources), answered
// with the list the test plans; a source's create answers with it, and
// the read lists it from then on; any other POST, answered 201 with an
// id, and [] for any other read.
//
// The test signs in through #access_token= in the URL, at
// /studio.html?panel=sources (1440x900), booted the production way — a
// JWT-shaped token in the hash answering the tab's pending-login state
// (ca-boot, stored first by an init script before every navigation),
// /api/auth/config and /api/auth/me mocked for the signed-in user —
// and in order: an admin, with no sources: the empty state has its
// heading and the admin's sentence, each centred in the region within
// 2 px, and the "Add a source" button, which moves the focus to the
// name field when pressed.  Once a source is added through the form,
// its row replaces the empty state.  A user without the admin role,
// with no sources, after a fresh sign-in (a full reload): that user's
// sentence, and nothing to press, the admin-only controls absent while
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
const ADMIN_JWT = 'ca1048-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1048-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

const ADMIN_COPY =
  'Sources appear here as you add them above; adding one also finds its datasets.';
const USER_COPY = 'Sources appear here once an admin adds one.';

// The one source the test plans; its create is answered with it and
// the read lists it from then on.
const SOURCE = { id: 'src-1048-1', name: 'Alpha OData', type: 'odata' };

test('issue1048 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the tab's pending-login state is stored before
  // every document load, so the token in the hash is judged against it.
  // The script runs in the page, so the state rides in it as a literal.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];
  const reads = [];
  const creates = [];
  let plannedList = [];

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
    if (url.pathname === '/api/sources') {
      if (request.method() === 'POST') {
        creates.push(url.href);
        plannedList = [SOURCE];
        return json(201, SOURCE);
      }
      reads.push(url.href);
      return json(200, plannedList);
    }
    if (request.method() === 'POST') return json(201, { id: 'created' });
    return json(200, []);
  });

  // A fresh sign-in is a full document load: a hash-only change to the
  // current URL would not reload it, so after the first sign-in the page
  // leaves for / (a full load of the other page) before arriving with
  // the token in the hash.  The browser starts on a blank page, so the
  // first sign-in navigates straight to Studio.  The me log is emptied
  // first, so the poll waits for this sign-in's own /api/auth/me.
  let booted = false;
  const signIn = async (token) => {
    meAuthorizations.length = 0;
    if (booted) await page.goto('/');
    booted = true;
    await page.goto(
      '/studio.html?panel=sources#access_token=' +
        encodeURIComponent(token) +
        '&state=' +
        BOOT_STATE
    );
    await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in').toContain(
      'Bearer ' + token
    );
  };

  const region = page.locator('#sources');
  const empty = page.locator('[data-testid="sources-empty"]');
  const nameInput = page.locator('#src-name');
  const endpointInput = page.locator('#src-endpoint');
  const submitBtn = page.locator('#src-submit');

  // ------------------------------------------------------------------
  // An admin, with no sources: the empty state has its heading and the
  // admin's sentence, each centred in the region within 2 px, and the
  // "Add a source" button, which moves the focus to the name field when
  // pressed.  The form does not change.
  // ------------------------------------------------------------------
  plannedList = [];
  expectedToken = ADMIN_JWT;
  meBody = ADMIN_ME;
  await signIn(ADMIN_JWT);

  await expect(region, 'the list region renders for the admin').toBeVisible();

  await expect(empty, 'the empty state, in place of the line').toBeVisible();
  await expect(empty).toHaveClass(/wh-empty-state/);
  await expect(empty.locator('h3.wh-empty-state-title')).toHaveText('No sources yet');
  await expect(empty.locator('p.wh-empty-state-copy')).toHaveText(ADMIN_COPY);
  expect(
    await empty.evaluate((el) => el.parentElement.getAttribute('data-testid')),
    'the empty state is in the list region'
  ).toBe('sources');
  await expect(region.locator('.wh-empty-state'), 'one empty state in the region').toHaveCount(1);

  // The heading and the sentence are each centred in the region within
  // 2 px — horizontal centring only, on the text's own box: the
  // element's block box can span the region's width, so its centre
  // would read "centred" even when the text is not.
  const centre = await page.evaluate(() => {
    const regionBox = document.querySelector('#sources').getBoundingClientRect();
    const textCx = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = range.getBoundingClientRect();
      return box.left + box.width / 2;
    };
    const state = document.querySelector('[data-testid="sources-empty"]');
    return {
      regionCx: regionBox.left + regionBox.width / 2,
      titleCx: textCx(state.querySelector('h3.wh-empty-state-title')),
      copyCx: textCx(state.querySelector('p.wh-empty-state-copy')),
    };
  });
  expect(Math.abs(centre.titleCx - centre.regionCx), 'the heading is centred in the region')
    .toBeLessThanOrEqual(2);
  expect(Math.abs(centre.copyCx - centre.regionCx), 'the sentence is centred in the region')
    .toBeLessThanOrEqual(2);

  // The admin's start control: the only thing in the state to press.
  const startBtn = empty.locator('[data-testid="sources-start"]');
  await expect(startBtn, 'the "Add a source" button').toBeVisible();
  await expect(startBtn).toHaveAttribute('type', 'button');
  await expect(startBtn).toHaveClass(/btn/);
  await expect(startBtn).toHaveClass(/btn-secondary/);
  await expect(startBtn).toHaveText('Add a source');
  await expect(
    empty.locator('a, button, input, select, textarea'),
    'nothing else to press in the state'
  ).toHaveCount(1);

  await expect(page.locator('#source-form'), 'the form does not change').toBeVisible();
  await expect(nameInput, 'the form\'s name field').toBeVisible();

  // Pressing the start control moves the focus to the name field.
  await startBtn.click();
  await expect(nameInput, 'the focus is in the form\'s name field').toBeFocused();

  // A source is added through the form: its row replaces the empty
  // state.
  await nameInput.fill(SOURCE.name);
  await endpointInput.fill('https://odata.example.com/alpha');
  await submitBtn.click();
  const srcRow = page.locator('#sources .src-row[data-id="' + SOURCE.id + '"]');
  await expect(srcRow, 'the created source\'s row').toBeVisible();
  await expect(empty, 'the empty state is gone').toHaveCount(0);
  await expect(page.locator('#sources-count'), 'the count keeps a number for the list').toHaveText('1');
  expect(reads, 'the boot read and the read after the create').toHaveLength(2);
  expect(creates, 'the create is sent once').toHaveLength(1);

  // ------------------------------------------------------------------
  // A user without the admin role, with no sources, after a fresh
  // sign-in — a full reload, booted the production way: the JWT in the
  // URL hash answers the tab's pending-login state, /api/auth/config
  // and /api/auth/me mocked for that user: that user's sentence, and
  // nothing to press, the admin-only controls absent while the page
  // still renders.
  // ------------------------------------------------------------------
  plannedList = [];
  expectedToken = USER_JWT;
  meBody = USER_ME;
  await signIn(USER_JWT);

  const userEmpty = page.locator('[data-testid="sources-empty"]');
  await expect(userEmpty, 'the empty state for the user').toBeVisible();
  await expect(userEmpty).toHaveClass(/wh-empty-state/);
  await expect(userEmpty.locator('h3.wh-empty-state-title')).toHaveText('No sources yet');
  await expect(userEmpty.locator('p.wh-empty-state-copy')).toHaveText(USER_COPY);
  await expect(
    userEmpty.locator('a, button, input, select, textarea'),
    'nothing to press'
  ).toHaveCount(0);
  await expect(page.locator('[data-testid="sources-start"]'), 'no start control for the user')
    .toHaveCount(0);
  await expect(page.locator('#source-form'), 'no form for the user').toHaveCount(0);

  // The production boot adopted the JWT from the hash and consumed the
  // one-use pending-login state.
  expect(
    await page.evaluate(() => sessionStorage.getItem('aicrm_token')),
    'the JWT in the hash was adopted'
  ).toBe(USER_JWT);
  expect(
    await page.evaluate(() => sessionStorage.getItem('aicrm_oidc_state')),
    'the pending-login state was consumed'
  ).toBeNull();

  // Anchor on the other tools' terminal states before the no-admin-
  // control check, so a delayed render still in flight cannot read as
  // absent.  The other tools' panels are hidden while Data sources is
  // shown, so the anchors are on the rendered text, not visibility.
  await expect(page.locator('[data-testid="sequences-empty"]'), 'the sequences empty state')
    .toContainText('No load sequences yet');
  await expect(page.locator('#inbox'), 'the inbox empty note').toContainText('No pending suggestions');
  await expect(page.locator('[data-requires-role="admin"]'), 'the admin-only controls are absent')
    .toHaveCount(0);

  await expect(page.locator('[data-testid="sidebar"]'), 'the page still renders').toBeVisible();
  await expect(region, 'the list region still renders for the user').toBeVisible();
  await expect(page.locator('[data-testid="auth-status"]')).toContainText('Signed in · user');
  expect(reads, 'the user\'s boot read').toHaveLength(3);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
