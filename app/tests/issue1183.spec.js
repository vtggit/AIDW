'use strict';

// Proof for issue #1183 — the feed keys address, note, principal hint
// and one-time key lines.
//
// One route mocks every API call, keeps the keys in memory and records
// every write.  As an admin, at 1280 px, the proof checks the resolved
// feed address and the note's two paragraphs, the principal hint as the
// field's description and the form fields' positions; it creates a key
// without a principal and one whose principal is markup, checks the
// two create bodies and the reveal lines, and issues new keys for rows
// with and without a principal.  At 375 px a long key stays inside its
// box and the page does not scroll sideways, and with the API base on
// another host the address names that host and stays inside its card.
// A final pass boots a user the production way and finds the admin-only
// section absent while the page still renders.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
const ADMIN_JWT = 'ca1183-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1183-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };
const OTHER_HOST = 'https://api.example.test/api';
const ANY_USER = 'In Excel or Power BI, this key is the password. Any user name works.';

test('issue1183 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));
  await page.addInitScript(() => {
    try {
      if (sessionStorage.getItem('issue1183-other-host') === '1') {
        window.AICRM_CONFIG = { API_BASE_URL: 'https://api.example.test/api' };
      }
    } catch (e) {}
  });

  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];
  const writes = [];
  const issuedKeys = [];
  const credentials = [
    {
      id: 'fc-seed-principal',
      name: 'Seed with principal',
      principal: 'svc-seed',
      key_prefix: 'seedprin',
      revoked: false,
      pii_reader: false,
      created_at: '2026-12-01T00:00:00',
      updated_at: '2026-12-01T00:00:00',
      last_used_at: null,
    },
    {
      id: 'fc-seed-no-principal',
      name: 'Seed without principal',
      principal: null,
      key_prefix: 'seednone1',
      revoked: false,
      pii_reader: false,
      created_at: '2026-12-01T00:00:00',
      updated_at: '2026-12-01T00:00:00',
      last_used_at: null,
    },
  ];
  let createCounter = 0;
  let rotateCounter = 0;

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (method !== 'GET' && method !== 'HEAD') {
      let body = null;
      try {
        const raw = request.postData();
        if (raw) body = JSON.parse(raw);
      } catch (e) {
        body = request.postData() || null;
      }
      writes.push({ method, url: request.url(), body });
    }

    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      meAuthorizations.push(request.headers()['authorization'] || null);
      return request.headers()['authorization'] === 'Bearer ' + expectedToken
        ? json(200, meBody)
        : json(401, { detail: 'Not authenticated' });
    }
    if (request.headers()['authorization'] !== 'Bearer ' + expectedToken) {
      return json(401, { detail: 'Not authenticated' });
    }
    if (url.pathname === '/api/feed-credentials' && method === 'GET') {
      return json(200, credentials);
    }
    if (url.pathname === '/api/feed-credentials' && method === 'POST') {
      let body = {};
      try {
        const raw = request.postData();
        if (raw) body = JSON.parse(raw);
      } catch (e) {}
      createCounter += 1;
      const row = {
        id: 'fc-1183-' + createCounter,
        name: body.name,
        principal: body.principal === undefined ? null : body.principal,
        key_prefix: 'created',
        revoked: false,
        pii_reader: body.pii_reader === true,
        created_at: '2026-12-01T00:00:00',
        updated_at: '2026-12-01T00:00:00',
        last_used_at: null,
      };
      credentials.push(row);
      return json(201, row);
    }
    if (
      method === 'POST' &&
      url.pathname.startsWith('/api/feed-credentials/') &&
      url.pathname.endsWith('/rotate')
    ) {
      rotateCounter += 1;
      const key = 'issue1183-key-' + rotateCounter + '-' + 'k'.repeat(110);
      issuedKeys.push(key);
      const id = decodeURIComponent(url.pathname.split('/')[3]);
      const row = credentials.find((entry) => entry.id === id);
      if (row) row.key_prefix = key.slice(0, 8);
      return json(200, { key });
    }
    return json(200, []);
  });

  const signIn = async (token) => {
    meAuthorizations.length = 0;
    await page.goto('/');
    await page.goto('/studio.html?panel=feedkeys#access_token=' + encodeURIComponent(token) + '&state=' + BOOT_STATE);
    await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in')
      .toContain('Bearer ' + token);
  };

  const rects = (selectors) =>
    page.evaluate((list) => {
      const out = {};
      for (const [key, selector] of Object.entries(list)) {
        const el = document.querySelector(selector);
        if (!el) {
          out[key] = null;
          continue;
        }
        const r = el.getBoundingClientRect();
        out[key] = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      }
      return out;
    }, selectors);

  const dismissReveal = async (expectedRowCount) => {
    const reveal = page.locator('[data-testid="feedkey-reveal"]');
    const key = issuedKeys[issuedKeys.length - 1];
    await expect(reveal.locator('[data-testid="feedkey-reveal-key"]')).toHaveText(key);
    await reveal.locator('[data-testid="feedkey-reveal-done"]').click();
    await expect(reveal).toHaveCount(0);
    expect(
      await page.evaluate((text) => document.documentElement.outerHTML.includes(text), key),
      'the key is nowhere on the page after Done'
    ).toBe(false);
    if (expectedRowCount !== undefined) {
      await expect(page.locator('[data-testid="feedkeys-row"]')).toHaveCount(expectedRowCount);
    }
  };

  // ------------------------------------------------------------------
  // At 1280 px, as an admin: the address, the note, and the form.
  // ------------------------------------------------------------------
  await signIn(ADMIN_JWT);

  await expect(page.locator('[data-testid="feedkeys-address"]')).toHaveText(
    await page.evaluate(() => window.location.origin + '/api/feed/v4')
  );
  const note = page.locator('[data-testid="feedkeys-note"]');
  await expect(note.locator('p')).toHaveCount(2);
  await expect(note.locator('p').first()).toHaveText(
    "In Excel or Power BI, choose Get Data, then OData feed, and enter this address. Sign in with Basic: the password is the key, and the user name is the key's principal. A key without a principal takes any user name."
  );
  await expect(note.locator('p').last()).toHaveText(
    'Other tools can send the key as the X-Api-Key header.'
  );
  await expect(page.locator('[data-testid="feedkeys-card"] [data-testid="feedkeys-note"]')).toHaveCount(1);

  await page.locator('[data-testid="feedkeys-new-btn"]').click();
  const form = page.locator('[data-testid="feedkeys-new-form"]');
  await expect(form).toBeVisible();

  const principalInput = form.locator('[data-testid="feedkeys-principal-input"]');
  await expect(principalInput).toHaveAttribute('aria-describedby', 'feedkeys-principal-hint');
  await expect(form.locator('[data-testid="feedkeys-principal-hint"]')).toHaveText(
    'Optional: the only user name that the key accepts in Excel and Power BI. Without it, any user name works.'
  );
  await expect(form.locator('[data-testid="feedkeys-principal-hint"]')).toHaveAttribute(
    'id', 'feedkeys-principal-hint'
  );

  const layout = await rects({
    nameLabel: 'label[for="feedkeys-name-input"]',
    nameInput: '[data-testid="feedkeys-name-input"]',
    principalLabel: 'label[for="feedkeys-principal-input"]',
    principalInput: '[data-testid="feedkeys-principal-input"]',
    hint: '[data-testid="feedkeys-principal-hint"]',
    piiInput: '[data-testid="feedkeys-pii-input"]',
    piiLabel: 'label[for="feedkeys-pii-input"]',
    save: '[data-testid="feedkeys-save"]',
    cancel: '[data-testid="feedkeys-cancel"]',
  });
  for (const [name, box] of Object.entries(layout)) {
    expect(box, name + ' is on the page').not.toBeNull();
  }
  expect(layout.nameLabel.top).toBeLessThan(layout.nameInput.top);
  expect(layout.nameInput.bottom).toBeLessThanOrEqual(layout.principalLabel.top + 1);
  expect(layout.principalLabel.top).toBeLessThan(layout.principalInput.top);
  expect(layout.principalInput.bottom).toBeLessThanOrEqual(layout.hint.top + 1);
  expect(layout.hint.bottom).toBeLessThanOrEqual(layout.piiInput.top + 1);
  expect(layout.piiInput.right).toBeLessThanOrEqual(layout.piiLabel.left + 1);
  expect(layout.piiInput.top).toBeLessThan(layout.piiLabel.bottom);
  expect(layout.piiLabel.top).toBeLessThan(layout.piiInput.bottom);
  expect(Math.abs(layout.save.top - layout.cancel.top)).toBeLessThanOrEqual(2);
  expect(layout.save.right).toBeLessThanOrEqual(layout.cancel.left + 1);
  expect(layout.nameInput.height).toBeGreaterThanOrEqual(44);
  expect(layout.principalInput.height).toBeGreaterThanOrEqual(44);

  // ------------------------------------------------------------------
  // A new key without a principal: any user name works.
  // ------------------------------------------------------------------
  await form.locator('[data-testid="feedkeys-name-input"]').fill('No principal key');
  await form.locator('[data-testid="feedkeys-save"]').click();
  await expect(page.locator('[data-testid="feedkey-reveal"]')).toBeVisible();
  await expect(page.locator('[data-testid="feedkey-reveal-user"]')).toHaveText(ANY_USER);
  await dismissReveal(3);

  // ------------------------------------------------------------------
  // A new key whose principal is markup: the markup shows as text.
  // ------------------------------------------------------------------
  await page.locator('[data-testid="feedkeys-new-btn"]').click();
  await expect(form).toBeVisible();
  await form.locator('[data-testid="feedkeys-name-input"]').fill('Markup principal key');
  await form.locator('[data-testid="feedkeys-principal-input"]').fill('<b>markup-principal</b>');
  await form.locator('[data-testid="feedkeys-save"]').click();
  await expect(page.locator('[data-testid="feedkey-reveal"]')).toBeVisible();
  await expect(page.locator('[data-testid="feedkey-reveal-user"]')).toHaveText(
    'In Excel or Power BI, this key is the password. The user name is <b>markup-principal</b>.'
  );
  expect(
    await page.locator('[data-testid="feedkey-reveal-user"]').evaluate((el) => el.childElementCount),
    'the principal is written as text, not markup'
  ).toBe(0);
  await dismissReveal(4);

  const creates = writes.filter(
    (entry) => entry.method === 'POST' && new URL(entry.url).pathname === '/api/feed-credentials'
  );
  expect(creates.map((entry) => entry.body)).toEqual([
    { name: 'No principal key', principal: null },
    { name: 'Markup principal key', principal: '<b>markup-principal</b>' },
  ]);

  // ------------------------------------------------------------------
  // "Issue new key" names the row's principal, or any user name.
  // ------------------------------------------------------------------
  const issueNewKey = async (rowName, expectedUserText) => {
    const row = page.locator('[data-testid="feedkeys-row"]').filter({ hasText: rowName });
    await expect(row).toHaveCount(1);
    await row.locator('[data-testid="feedkeys-rotate-btn"]').click();
    await page.locator('[data-testid="feedkeys-rotate-confirm-ok"]').click();
    await expect(page.locator('[data-testid="feedkey-reveal"]')).toBeVisible();
    await expect(page.locator('[data-testid="feedkey-reveal-user"]')).toHaveText(expectedUserText);
    await dismissReveal(4);
  };
  await issueNewKey('Seed with principal', 'In Excel or Power BI, this key is the password. The user name is svc-seed.');
  await issueNewKey('Seed without principal', ANY_USER);

  // ------------------------------------------------------------------
  // At 375 px a long key stays inside its box and the page does not
  // scroll sideways.
  // ------------------------------------------------------------------
  await page.setViewportSize({ width: 375, height: 700 });
  await signIn(ADMIN_JWT);
  await page.locator('[data-testid="feedkeys-new-btn"]').click();
  await expect(form).toBeVisible();
  await form.locator('[data-testid="feedkeys-name-input"]').fill('Mobile key');
  await form.locator('[data-testid="feedkeys-save"]').click();
  await expect(page.locator('[data-testid="feedkey-reveal"]')).toBeVisible();
  const bounds = await page.evaluate(() => {
    const pick = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    };
    const box = document.querySelector('[data-testid="feedkey-reveal"]');
    const key = document.querySelector('[data-testid="feedkey-reveal-key"]');
    return {
      box: pick(box),
      key: pick(key),
      fontFamily: getComputedStyle(key).fontFamily,
      viewportWidth: window.innerWidth,
      scrollWidth: document.scrollingElement.scrollWidth,
      clientWidth: document.scrollingElement.clientWidth,
      scrollX: window.scrollX,
    };
  });
  expect(bounds.fontFamily).toContain('IBM Plex Mono');
  expect(bounds.key.left).toBeGreaterThanOrEqual(bounds.box.left - 1);
  expect(bounds.key.right).toBeLessThanOrEqual(bounds.box.right + 1);
  expect(bounds.box.left).toBeGreaterThanOrEqual(0);
  expect(bounds.box.right).toBeLessThanOrEqual(bounds.viewportWidth + 1);
  expect(bounds.scrollWidth).toBeLessThanOrEqual(bounds.clientWidth + 1);
  expect(bounds.scrollX).toBe(0);
  await dismissReveal(5);

  // ------------------------------------------------------------------
  // With the API base on another host, the address names that host
  // and ends inside its card.
  // ------------------------------------------------------------------
  await page.evaluate(() => sessionStorage.setItem('issue1183-other-host', '1'));
  await signIn(ADMIN_JWT);
  await expect(page.locator('[data-testid="feedkeys-address"]')).toHaveText(OTHER_HOST + '/feed/v4');
  const addressBounds = await page.evaluate(() => {
    const card = document.querySelector('[data-testid="feedkeys-card"]');
    const address = document.querySelector('[data-testid="feedkeys-address"]');
    const pick = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right };
    };
    return { card: pick(card), address: pick(address) };
  });
  expect(addressBounds.address.left).toBeGreaterThanOrEqual(addressBounds.card.left - 1);
  expect(addressBounds.address.right).toBeLessThanOrEqual(addressBounds.card.right + 1);
  await page.evaluate(() => sessionStorage.removeItem('issue1183-other-host'));

  // ------------------------------------------------------------------
  // A non-admin, booted the production way, sees no admin-only
  // control while the page still renders.
  // ------------------------------------------------------------------
  expectedToken = USER_JWT;
  meBody = USER_ME;
  await signIn(USER_JWT);
  await expect(page.locator('[data-panel="feedkeys"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="feedkeys-new-btn"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="feedkeys-address"]')).toHaveCount(0);
  await expect(page.locator('[data-panel="sources"]')).toBeVisible();

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
