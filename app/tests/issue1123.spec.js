'use strict';

// Proof for issue #1123 — the design-system accent and the button
// font on the dashboards home page: the legacy purple accent is gone
// from :root (--accent / --accent-light no longer reference #4f46e5
// or #eef2ff, --accent-hover follows the accent too), so the primary
// button on an empty page stands on the design token's blue
// rgb(29, 78, 216), and the body and the button both set their type
// in IBM Plex Sans — the button inherits the body's sans stack
// (font-family: inherit on .btn) rather than a system-font list.
//
// Boots / at 1440x900 booted the production way — the token in the
// URL hash answering the tab's own pending-login state — against one
// mocked page.route('**/api/**'): admin auth (auth config +
// /api/auth/me) and [] for every list read, so the dashboards panel
// renders its empty state with the primary call to action.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped token: the hash adopts it only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1123-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

test('issue1123 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so the token in the hash is judged against it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  // One route for every API call (no backend): admin auth, and []
  // for every list read, so the home page stands on its empty state.
  const meAuthorizations = [];
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    const fulfill = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: body });
    const auth = request.headers()['authorization'] || null;
    if (pathname === '/api/auth/config') {
      return fulfill(200, JSON.stringify(AUTH_CONFIG));
    }
    if (pathname === '/api/auth/me') {
      meAuthorizations.push(auth);
      return fulfill(200, JSON.stringify(ADMIN_ME));
    }
    return fulfill(200, '[]');
  });

  await page.goto('/#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);

  // The admin sign-in reached /api/auth/me with the adopted token.
  await expect.poll(() => meAuthorizations, 'the sign-in reaches /api/auth/me')
    .toContain('Bearer ' + ADMIN_JWT);
  await expect(page.locator('#auth-status'), 'signed in as the admin')
    .toContainText('Signed in · admin');

  // The empty dashboards list renders its empty state, whose primary
  // call to action is the .btn.btn-primary the criterion names.
  const primary = page.locator('.btn.btn-primary').first();
  await expect(primary, 'the empty list stands a primary button').toBeVisible();

  // The accent: the primary button's background is the design token's
  // blue — rgb(29, 78, 216), the legacy purple #4f46e5 no longer.
  const background = await primary.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(background, 'the primary button stands on the design accent')
    .toBe('rgb(29, 78, 216)');

  // :root's accent variables no longer reference the legacy purple
  // (#4f46e5) or its pale tint (#eef2ff).
  const rootAccent = await page.evaluate(() => ({
    accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toLowerCase(),
    accentLight: getComputedStyle(document.documentElement).getPropertyValue('--accent-light').trim().toLowerCase(),
  }));
  expect(rootAccent.accent, ':root --accent leaves the legacy purple')
    .not.toContain('4f46e5');
  expect(rootAccent.accentLight, ':root --accent-light leaves the legacy pale purple')
    .not.toContain('eef2ff');
  expect(rootAccent.accentLight, ':root --accent-light leaves the legacy purple')
    .not.toContain('4f46e5');

  // The type: the body and the button both set their text in
  // IBM Plex Sans — the button inherits the body's sans stack.
  const fonts = await page.evaluate((btnSelector) => {
    const btn = document.querySelector(btnSelector);
    return {
      body: getComputedStyle(document.body).fontFamily,
      btn: getComputedStyle(btn).fontFamily,
    };
  }, '.btn.btn-primary');
  expect(fonts.body, 'the body sets its type in IBM Plex Sans')
    .toContain('IBM Plex Sans');
  expect(fonts.btn, 'the button inherits the sans stack')
    .toContain('IBM Plex Sans');

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
