'use strict';

// Proof for issue #1047 — the three warehouse empty lists hold the shared
// empty state, role-aware.
//
// With no dashboards, #dashboards holds, in place of the line, one element
// of class "wh-empty-state" (data-testid "notice", as before): the
// h3.wh-empty-state-title "No dashboards yet", the p.wh-empty-state-copy's
// one sentence — for an admin, "A dashboard appears here once you accept a
// suggested item.", for anyone else, "Dashboards appear here once an admin
// accepts a suggested item." — and, for an admin only, the "Review
// suggestions" link to studio.html?panel=suggestions.  The empty state
// spans the grid's columns, so the heading and the sentence are each
// horizontally centred in the region's content box within 2 px.
//
// The Suggestions and PII flags empty states keep their headings, their
// classes and their data-testid attributes.  Suggestions, for an admin: no
// change (the "Open Data sources" link to studio.html?panel=sources
// included); for anyone else the sentence is "Suggested dashboard items
// appear here once an admin discovers a data source." and there is no
// link.  PII flags: the sentence stays, and an admin also gets the "Open
// Data sources" link to studio.html?panel=sources.
//
// The API is mocked through one page.route('**/api/**'): the auth config,
// /api/auth/me answering for an admin, then for a user without the admin
// role, and [] for any other read.
//
// The test signs in through #access_token= in the URL (1440x900), booted
// the production way — a JWT-shaped token in the hash answering the tab's
// pending-login state (ca-boot, stored first by an init script before
// every navigation) — and in order: an admin at /index.html; the link
// pressed, so the page is /studio.html?panel=suggestions; an admin at
// /studio.html?panel=pii after a fresh sign-in; and a user without the
// admin role, after a fresh sign-in, at each of the three — the same
// heading, that user's sentence, and nothing to press, the admin-only
// controls absent while the page still renders.  No page error is raised.
//
// "Centred in the region's content box within 2 px" means horizontal (X)
// centring only, matching the sibling specs: the heading's and the
// sentence's own text (a range over the element's text, not the element's
// block box, which can span the region's width and so read "centred" even
// when the text is not) is checked against the region's content box — its
// border box minus the horizontal padding; vertical centring is not
// asserted.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts them only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1047-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1047-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

const DASH_ADMIN_COPY = 'A dashboard appears here once you accept a suggested item.';
const DASH_USER_COPY = 'Dashboards appear here once an admin accepts a suggested item.';
const SUGG_ADMIN_COPY = 'Discover a data source to get suggested dashboard items.';
const SUGG_USER_COPY = 'Suggested dashboard items appear here once an admin discovers a data source.';
const PII_COPY = 'Flags appear here when discovery finds personal data in a source.';

test('issue1047 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the tab's pending-login state is stored before
  // every document load, so the token in the hash is judged against it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  // One route for every API call: the auth config, the current identity
  // for /api/auth/me (the admin, then the user), and [] for any other read.
  let meBody = ADMIN_ME;
  const meAuthorizations = [];
  await page.route('**/api/**', (route) => {
    const request = route.request();
    let url;
    try {
      url = new URL(request.url());
    } catch (_) {
      return route.fulfill({ status: 400, contentType: 'application/json', body: '[]' });
    }
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      meAuthorizations.push(request.headers()['authorization'] || null);
      return json(200, meBody);
    }
    return json(200, []);
  });

  // A fresh sign-in is a full document load: a hash-only change to the
  // current URL would not reload it, so after the first sign-in the page
  // leaves for / (a full load of the other page) before arriving with the
  // token in the hash.  The browser starts on a blank page, so the first
  // sign-in navigates straight to its target.  The me log is emptied
  // first, so the poll waits for this sign-in's own /api/auth/me.
  let booted = false;
  const signIn = async (token, path) => {
    meAuthorizations.length = 0;
    if (booted) await page.goto('/');
    booted = true;
    await page.goto(path + '#access_token=' + encodeURIComponent(token) + '&state=' + BOOT_STATE);
    await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in')
      .toContain('Bearer ' + token);
  };

  // The region's content-box centre (its border box minus the horizontal
  // padding) and the centre of an element's own text.
  const dashboardsCentre = () =>
    page.evaluate(() => {
      const region = document.querySelector('#dashboards');
      const r = region.getBoundingClientRect();
      const s = getComputedStyle(region);
      const regionCx =
        r.left + (r.width - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight)) / 2;
      const textCx = (el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const b = range.getBoundingClientRect();
        return b.left + b.width / 2;
      };
      const state = region.querySelector('[data-testid="notice"]');
      return {
        regionCx,
        titleCx: textCx(state.querySelector('h3.wh-empty-state-title')),
        copyCx: textCx(state.querySelector('p.wh-empty-state-copy')),
      };
    });

  // ------------------------------------------------------------------
  // An admin at /index.html: the Dashboards empty state has its heading,
  // the admin's sentence and its link, and the heading and the sentence
  // are each horizontally centred in the region's content box within 2 px.
  // ------------------------------------------------------------------
  meBody = ADMIN_ME;
  await signIn(ADMIN_JWT, '/index.html');
  await expect(page.locator('[data-testid="auth-status"]')).toContainText('Signed in · admin');

  const dashEmpty = page.locator('#dashboards [data-testid="notice"]');
  await expect(dashEmpty, 'the empty state, in place of the line').toBeVisible();
  await expect(dashEmpty).toHaveClass(/wh-empty-state/);
  await expect(page.locator('#dashboards .wh-empty-state'), 'one empty state in the region')
    .toHaveCount(1);
  await expect(dashEmpty.locator('h3.wh-empty-state-title')).toHaveText('No dashboards yet');
  await expect(dashEmpty.locator('p.wh-empty-state-copy')).toHaveText(DASH_ADMIN_COPY);
  const dashLink = dashEmpty.locator('a[href="studio.html?panel=suggestions"]');
  await expect(dashLink, 'the "Review suggestions" link').toHaveText('Review suggestions');
  await expect(dashLink).toBeVisible();

  const centre = await dashboardsCentre();
  expect(Math.abs(centre.titleCx - centre.regionCx), 'the heading is centred in the region')
    .toBeLessThanOrEqual(2);
  expect(Math.abs(centre.copyCx - centre.regionCx), 'the sentence is centred in the region')
    .toBeLessThanOrEqual(2);

  // ------------------------------------------------------------------
  // The link is pressed: the page is /studio.html?panel=suggestions, and
  // the Suggestions empty state has its heading, the admin's sentence and
  // its link to Data sources.
  // ------------------------------------------------------------------
  await dashLink.click();
  await page.waitForURL(
    (u) => u.pathname === '/studio.html' && u.searchParams.get('panel') === 'suggestions'
  );
  const suggEmpty = page.locator('#inbox [data-testid="inbox-empty"]');
  await expect(suggEmpty, 'the Suggestions empty state').toBeVisible();
  await expect(suggEmpty.locator('h3.wh-sug-empty-title')).toHaveText('No suggestions to review');
  await expect(suggEmpty.locator('p.wh-sug-empty-copy')).toHaveText(SUGG_ADMIN_COPY);
  const suggLink = suggEmpty.locator('a[href="studio.html?panel=sources"]');
  await expect(suggLink, 'the "Open Data sources" link').toHaveText('Open Data sources');
  await expect(suggLink).toBeVisible();

  // ------------------------------------------------------------------
  // An admin at /studio.html?panel=pii, after a fresh sign-in: the PII
  // flags empty state has its heading, its sentence and its link to Data
  // sources.
  // ------------------------------------------------------------------
  meBody = ADMIN_ME;
  await signIn(ADMIN_JWT, '/studio.html?panel=pii');
  const piiEmpty = page.locator('#pii-inbox [data-testid="pii-empty"]');
  await expect(piiEmpty, 'the PII flags empty state').toBeVisible();
  await expect(piiEmpty.locator('h3.wh-pii-empty-title')).toHaveText('No PII flags to review');
  await expect(piiEmpty.locator('p.wh-pii-empty-copy')).toHaveText(PII_COPY);
  const piiLink = piiEmpty.locator('a[href="studio.html?panel=sources"]');
  await expect(piiLink, 'the "Open Data sources" link').toHaveText('Open Data sources');
  await expect(piiLink).toBeVisible();

  // ------------------------------------------------------------------
  // A user without the admin role, after a fresh sign-in, at each of the
  // three: the same heading, that user's sentence, and nothing to press,
  // the admin-only controls absent while the page still renders.
  // ------------------------------------------------------------------
  meBody = USER_ME;
  await signIn(USER_JWT, '/index.html');
  await expect(page.locator('[data-testid="auth-status"]')).toContainText('Signed in · user');

  const userDashEmpty = page.locator('#dashboards [data-testid="notice"]');
  await expect(userDashEmpty, 'the empty state for the user').toBeVisible();
  await expect(userDashEmpty).toHaveClass(/wh-empty-state/);
  await expect(userDashEmpty.locator('h3.wh-empty-state-title')).toHaveText('No dashboards yet');
  await expect(userDashEmpty.locator('p.wh-empty-state-copy')).toHaveText(DASH_USER_COPY);
  await expect(userDashEmpty.locator('a, button, input, select, textarea'), 'nothing to press')
    .toHaveCount(0);
  await expect(
    page.locator('#dashboards a[data-testid="dashboards-start"]'),
    'no start link for the user'
  ).toHaveCount(0);
  await expect(page.locator('#dashboards'), 'the region still renders for the user').toBeVisible();

  await signIn(USER_JWT, '/studio.html?panel=suggestions');
  const userSuggEmpty = page.locator('#inbox [data-testid="inbox-empty"]');
  await expect(userSuggEmpty, 'the Suggestions empty state for the user').toBeVisible();
  await expect(userSuggEmpty.locator('h3.wh-sug-empty-title')).toHaveText('No suggestions to review');
  await expect(userSuggEmpty.locator('p.wh-sug-empty-copy')).toHaveText(SUGG_USER_COPY);
  await expect(userSuggEmpty.locator('a, button, input, select, textarea'), 'nothing to press')
    .toHaveCount(0);
  await expect(page.locator('#inbox a[data-testid="open-sources"]'), 'no start link for the user')
    .toHaveCount(0);
  await expect(page.locator('#inbox'), 'the region still renders for the user').toBeVisible();

  await signIn(USER_JWT, '/studio.html?panel=pii');
  const userPiiEmpty = page.locator('#pii-inbox [data-testid="pii-empty"]');
  await expect(userPiiEmpty, 'the PII flags empty state for the user').toBeVisible();
  await expect(userPiiEmpty.locator('h3.wh-pii-empty-title')).toHaveText('No PII flags to review');
  await expect(userPiiEmpty.locator('p.wh-pii-empty-copy')).toHaveText(PII_COPY);
  await expect(userPiiEmpty.locator('a, button, input, select, textarea'), 'nothing to press')
    .toHaveCount(0);
  await expect(
    page.locator('#pii-inbox a[data-testid="pii-open-sources"]'),
    'no start link for the user'
  ).toHaveCount(0);
  await expect(page.locator('#pii-inbox'), 'the region still renders for the user').toBeVisible();

  // The production boot adopted the JWT from the hash and consumed the
  // one-use pending-login state.
  expect(await page.evaluate(() => sessionStorage.getItem('aicrm_token')),
    'the JWT in the hash was adopted').toBe(USER_JWT);
  expect(await page.evaluate(() => sessionStorage.getItem('aicrm_oidc_state')),
    'the pending-login state was consumed').toBeNull();

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
