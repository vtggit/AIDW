'use strict';

// Proof for issue #1038 — the feed keys tool's empty list holds the
// shared empty state: an empty answer puts, in place of the line, one
// element of class "wh-empty-state" (data-testid "feedkeys-empty", as
// before) on the page, holding the h3.wh-empty-state-title "No feed
// keys yet", the p.wh-empty-state-copy "Keys appear here as you create
// them; each lets one tool read the feed." — the tool is for admins
// only, so there is one sentence — and the start, the text "Create a
// feed key" (data-testid "feedkeys-start", class "btn btn-secondary",
// the panel's own _roleButton as "New feed key" is), which a click,
// Enter or Space opens the create form as "New feed key" does, with
// the focus in its Name field.  The section still holds no form,
// button, input, select, textarea or link before the form is opened,
// which issue740.spec.js and issue754.spec.js check; the error note
// with its Retry, the skeleton rows and the table are unchanged.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, and an admin for /api/auth/me; the keys read
// (/api/feed-credentials), answered with the list the test plans; a
// key's create answered with it, the read lists it from then on, and
// the key's issue (POST /api/feed-credentials/<id>/rotate) answered
// with an example key; [] for any other read.  The test signs in
// through #access_token= in the URL, at /studio.html?panel=feedkeys
// (1440x900), and in order: with no keys — the empty state has its
// heading and its sentence, each centred in the region within 2 px,
// and its start, with role="button" and tabindex="0", and the section
// holds no form, button, input, select, textarea or link; the start
// is clicked — the create form opens with the focus in its Name field,
// Cancel closes it, and Enter on the start opens it again; a key is
// saved — it is shown once, and after Done its row replaces the empty
// state.  Then, after a full reload, a user without the admin role —
// booted the production way, the token in the URL hash answering the
// tab's pending-login state, with /api/auth/config and /api/auth/me
// mocked for that user — sees the admin-only control absent while the
// page still renders.  No page error is raised.
//
// "Centred in the region within 2 px" means horizontal centring
// only: the heading and the copy are checked on the horizontal centre
// of their text (a range over the element's text, not the element's
// block box, which can span the region's width and so read "centred"
// even when the text is not) against the region's, and the proof
// requires no vertical centring or host flex.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts them only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1038-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1038-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

// The one key the test plans; its create is answered with it and the
// keys read lists it from then on.
const CREDENTIAL = {
  id: 'fc-1038-1',
  name: 'BI export',
  principal: null,
  key_prefix: 'abcd1234',
  revoked: false,
  pii_reader: false,
  created_at: '2026-09-01T00:00:00',
  updated_at: '2026-09-01T00:00:00',
  last_used_at: null,
};
// The key the create's issue answers with, shown once in the reveal
// box.
const EXAMPLE_KEY = 'feedkey.example.1038';

test('issue1038 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so the token in the hash is judged against it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  // One route for every API call.  The mock's state is planned by the
  // test as it walks the panel: the keys read answers the planned
  // list, a create answers with the planned key and the read lists it
  // from then on, the issue answers with the example key, and []
  // answers any other read.
  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];
  const rows = [];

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
    if (url.pathname === '/api/feed-credentials') {
      if (request.method() === 'POST') {
        rows.push(CREDENTIAL);
        return json(201, CREDENTIAL);
      }
      return json(200, rows);
    }
    if (
      request.method() === 'POST' &&
      url.pathname.startsWith('/api/feed-credentials/') &&
      url.pathname.endsWith('/rotate')
    ) {
      return json(200, { key: EXAMPLE_KEY });
    }
    return json(200, []);
  });

  // A fresh sign-in is a full document load: a hash-only change to the
  // current URL would not reload it, so leave the page, then arrive
  // with the token in the hash.  The me log is emptied first, so the
  // poll waits for this sign-in's own /api/auth/me.
  const signIn = async (token) => {
    meAuthorizations.length = 0;
    await page.goto('/');
    await page.goto('/studio.html?panel=feedkeys#access_token=' + encodeURIComponent(token) + '&state=' + BOOT_STATE);
    await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in')
      .toContain('Bearer ' + token);
  };

  // ------------------------------------------------------------------
  // With no keys: the empty state has its heading and its sentence,
  // each centred in the region within 2 px, and its start, with
  // role="button" and tabindex="0"; the section holds no form,
  // button, input, select, textarea or link.
  // ------------------------------------------------------------------
  rows.length = 0;
  expectedToken = ADMIN_JWT;
  meBody = ADMIN_ME;
  await signIn(ADMIN_JWT);

  const section = page.locator('[data-panel="feedkeys"]');
  await expect(section, 'the panel renders for the admin').toBeVisible();

  const empty = page.locator('[data-testid="feedkeys-empty"]');
  await expect(empty, 'the empty state').toBeVisible();
  await expect(empty).toHaveClass(/wh-empty-state/);
  await expect(empty.locator('h3.wh-empty-state-title'))
    .toHaveText('No feed keys yet');
  await expect(empty.locator('p.wh-empty-state-copy'))
    .toHaveText('Keys appear here as you create them; each lets one tool read the feed.');

  const start = empty.locator('[data-testid="feedkeys-start"]');
  await expect(start, 'the start').toBeVisible();
  await expect(start).toHaveText('Create a feed key');
  await expect(start).toHaveAttribute('role', 'button');
  await expect(start).toHaveAttribute('tabindex', '0');
  await expect(start).toHaveClass(/btn/);
  await expect(start).toHaveClass(/btn-secondary/);

  // The heading and the sentence are each centred in the region within
  // 2 px — horizontal centring only, on the text's own box: the
  // element's block box can span the region's width, so its centre
  // would read "centred" even when the text is not.
  const centre = await page.evaluate(() => {
    const region = document.querySelector('#feedkeys-table-wrap').getBoundingClientRect();
    const textCx = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = range.getBoundingClientRect();
      return box.left + box.width / 2;
    };
    return {
      regionCx: region.left + region.width / 2,
      titleCx: textCx(document.querySelector('#feedkeys-table-wrap h3.wh-empty-state-title')),
      copyCx: textCx(document.querySelector('#feedkeys-table-wrap p.wh-empty-state-copy')),
    };
  });
  expect(Math.abs(centre.titleCx - centre.regionCx), 'the heading is centred in the region')
    .toBeLessThanOrEqual(2);
  expect(Math.abs(centre.copyCx - centre.regionCx), 'the sentence is centred in the region')
    .toBeLessThanOrEqual(2);

  await expect(
    section.locator('form, button, input, select, textarea, a'),
    'the section holds no control before the form is opened'
  ).toHaveCount(0);

  // ------------------------------------------------------------------
  // The start is clicked: the create form opens with the focus in its
  // Name field.  Cancel closes it, and Enter on the start opens it
  // again.
  // ------------------------------------------------------------------
  await start.click();
  const form = page.locator('[data-testid="feedkeys-new-form"]');
  await expect(form, 'the create form opens').toBeVisible();
  await expect(form.locator('[data-testid="feedkeys-name-input"]'),
    'the focus is in the form\'s Name field').toBeFocused();

  await form.locator('[data-testid="feedkeys-cancel"]').click();
  await expect(form, 'Cancel closes the form').toBeHidden();

  await start.press('Enter');
  await expect(form, 'Enter on the start opens the form again').toBeVisible();
  await expect(form.locator('[data-testid="feedkeys-name-input"]'),
    'the focus is in the form\'s Name field').toBeFocused();

  // ------------------------------------------------------------------
  // A key is saved: it is shown once, and after Done its row replaces
  // the empty state.
  // ------------------------------------------------------------------
  await form.locator('[data-testid="feedkeys-name-input"]').fill('BI export');
  await form.locator('[data-testid="feedkeys-save"]').click();

  const reveal = page.locator('[data-testid="feedkey-reveal"]');
  await expect(reveal, 'the one-time key is revealed').toBeVisible();
  const revealedKey = reveal.locator('[data-testid="feedkey-reveal-key"]');
  await expect(revealedKey, 'the key is shown once').toHaveCount(1);
  await expect(revealedKey).toHaveText(EXAMPLE_KEY);

  await reveal.locator('[data-testid="feedkey-reveal-done"]').click();
  await expect(reveal, 'Done removes the box and the key from the page')
    .toHaveCount(0);

  await expect(empty, 'the empty state is gone').toHaveCount(0);
  const row = page.locator('[data-testid="feedkeys-row"]');
  await expect(row, 'the key\'s row replaces the empty state').toHaveCount(1);
  await expect(row.locator('[data-testid="feedkeys-name"]')).toHaveText('BI export');

  // ------------------------------------------------------------------
  // The user pass, after a full reload: booted the production way —
  // the token in the URL hash answering the tab's pending-login state,
  // /api/auth/config and /api/auth/me mocked for the user — the
  // admin-only control is absent while the page still renders.
  // ------------------------------------------------------------------
  expectedToken = USER_JWT;
  meBody = USER_ME;
  await signIn(USER_JWT);

  await expect(page.locator('[data-panel="feedkeys"]'),
    'the admin-only section is absent').toHaveCount(0);
  await expect(page.locator('[data-testid="feedkeys-start"]'),
    'the admin-only control is absent').toHaveCount(0);
  await expect(page.locator('[data-panel="sources"]'),
    'the page still renders').toBeVisible();

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
