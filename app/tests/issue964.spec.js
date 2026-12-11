'use strict';

// Proof for issue #964 — the Feed keys panel's credentials table scrolls
// sideways inside its own box instead of being cut off by the main area.
//
// Boots /studio.html?panel=feedkeys signed in through #access_token= in
// the URL the production way (the JWT rides the hash against the
// pending-login state stored first by page.addInitScript) against one
// mocked page.route('**/api/**'): the auth config and an admin for
// /api/auth/me, three credentials (two live, one revoked) for
// GET /api/feed-credentials, and [] for any other read; no backend.
//
// At 1440x900 the three rows show, the table fits its box, and the page
// does not scroll. At 390x844 the table's nearest box that scrolls
// sideways (an overflow-x of auto or scroll) checks out on five points:
//   1. it is not the main area and lies inside the feed keys panel
//   2. it holds neither the panel's heading nor its other controls
//      (the toolbar, the error line, the reveal slot and the create
//      form)
//   3. it fits the window
//   4. scrolled to its end, it shows every action button of every row
//      inside the window and inside the box
//   5. the main area has not scrolled sideways, and neither has the
//      page
// No page error is raised.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'e9644';
// JWT-shaped token: the hash adopts it only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'e9644-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

// Three credentials: two live (one used recently, one never used) and
// one revoked.
const CREDENTIALS = [
  {
    id: 'fc-1',
    name: 'BI export',
    principal: 'svc-bi',
    key_prefix: 'abcd1234',
    revoked: false,
    pii_reader: true,
    created_at: '2026-11-02T09:00:00',
    last_used_at: '2026-12-05T14:30:00',
  },
  {
    id: 'fc-2',
    name: 'Warehouse sync',
    principal: null,
    key_prefix: '9f8e7d6c',
    revoked: false,
    created_at: '2026-11-20T11:45:00',
    last_used_at: null,
  },
  {
    id: 'fc-3',
    name: 'Legacy ETL',
    principal: 'svc-etl',
    key_prefix: null,
    revoked: true,
    created_at: '2026-07-01T08:00:00',
    last_used_at: '2026-08-20T12:00:00',
  },
];

test('issue964 freeform', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before every
  // document load, so a token in the hash is judged against it.
  await page.addInitScript((state) => sessionStorage.setItem('aicrm_oidc_state', state), BOOT_STATE);

  const meAuthorizations = [];
  const credentialReads = [];

  // One route for every API call: the auth config and an admin for
  // /api/auth/me, the three credentials for GET /api/feed-credentials,
  // and [] for any other read.
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      meAuthorizations.push(request.headers()['authorization'] || null);
      return json(200, ADMIN_ME);
    }
    if (url.pathname === '/api/feed-credentials') {
      if (method === 'GET' || method === 'HEAD') {
        credentialReads.push(url.pathname);
        return json(200, CREDENTIALS);
      }
      return json(403, { detail: 'no' });
    }
    return json(200, []);
  });

  // ------------------------------------------------------------------
  // 1440x900 — the three rows show, the table fits its box, and the
  // page does not scroll.
  // ------------------------------------------------------------------
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(
    '/studio.html?panel=feedkeys#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE
  );

  // the hash token was picked up the production way and reached
  // /auth/me as a Bearer header
  await expect.poll(() => meAuthorizations).toContain('Bearer ' + ADMIN_JWT);
  await expect.poll(() => credentialReads.length, 'the feed credentials read has gone out').toBeGreaterThan(0);

  const section = page.locator('[data-panel="feedkeys"]');
  await expect(section).toBeVisible();
  await expect(section.locator('h2')).toHaveText('Feed keys');

  const table = page.locator('[data-testid="feedkeys-table"]');
  await expect(table).toBeVisible();
  await expect(table.locator('[data-testid="feedkeys-row"]')).toHaveCount(3);

  const desktop = await page.evaluate(() => {
    const box = document.querySelector('[data-testid="feedkeys-table-slot"]');
    const tableEl = document.querySelector('[data-testid="feedkeys-table"]');
    const doc = document.scrollingElement;
    const br = tableEl.getBoundingClientRect();
    const xr = box.getBoundingClientRect();
    return {
      classes: String(box.className),
      tableFitsBox: br.left >= xr.left - 1 && br.right <= xr.right + 1 && br.top >= xr.top - 1 && br.bottom <= xr.bottom + 1,
      boxSideways: box.scrollWidth - box.clientWidth,
      docSideways: doc.scrollWidth - doc.clientWidth,
      docTall: doc.scrollHeight - doc.clientHeight,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
    };
  });
  expect(desktop.classes.split(/\s+/)).toContain('feedkeys-table-scroll');
  // the table fits its box: no sideways overflow at this width
  expect(desktop.tableFitsBox).toBe(true);
  expect(desktop.boxSideways).toBeLessThanOrEqual(0);
  // the page does not scroll
  expect(desktop.docSideways).toBeLessThanOrEqual(0);
  expect(desktop.docTall).toBeLessThanOrEqual(0);
  expect(desktop.scrollX).toBe(0);
  expect(desktop.scrollY).toBe(0);

  // ------------------------------------------------------------------
  // 390x844 — the table's nearest box that scrolls sideways checks out
  // on five points.
  // ------------------------------------------------------------------
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(table).toBeVisible();

  const box = await page.evaluate(() => {
    const tableEl = document.querySelector('[data-testid="feedkeys-table"]');
    const slot = document.querySelector('[data-testid="feedkeys-table-slot"]');
    const panel = document.querySelector('[data-panel="feedkeys"]');
    const mainArea = document.querySelector('.aidw-main');
    const scrollRegion = document.querySelector('[data-testid="main-content"]');

    // the table's nearest ancestor that scrolls sideways
    let box = tableEl ? tableEl.parentElement : null;
    while (box && box.tagName !== 'HTML') {
      const overflowX = getComputedStyle(box).overflowX;
      if (overflowX === 'auto' || overflowX === 'scroll') break;
      box = box.parentElement;
    }

    const heading = panel ? panel.querySelector('.wh-panel-head') : null;
    const toolbar = panel ? panel.querySelector('[data-testid="feedkeys-toolbar"]') : null;
    const errorLine = panel ? panel.querySelector('[data-testid="feedkeys-form-error"]') : null;
    const revealSlot = panel ? panel.querySelector('[data-testid="feedkeys-reveal-slot"]') : null;
    const form = panel ? panel.querySelector('[data-testid="feedkeys-new-form"]') : null;

    const doc = document.scrollingElement;
    const rect = (el) => (el ? el.getBoundingClientRect() : null);
    const br = rect(box);

    return {
      found: box !== null && box.tagName !== 'HTML',
      isSlot: box === slot,
      classes: box ? String(box.className) : '',
      overflowX: box ? getComputedStyle(box).overflowX : null,
      isMainArea: box === mainArea || box === scrollRegion,
      inPanel: !!(panel && box && panel.contains(box)),
      present: {
        heading: !!heading,
        toolbar: !!toolbar,
        errorLine: !!errorLine,
        revealSlot: !!revealSlot,
        form: !!form,
      },
      holds: {
        heading: !!(heading && box && box.contains(heading)),
        toolbar: !!(toolbar && box && box.contains(toolbar)),
        errorLine: !!(errorLine && box && box.contains(errorLine)),
        revealSlot: !!(revealSlot && box && box.contains(revealSlot)),
        form: !!(form && box && box.contains(form)),
      },
      rect: br,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      main: mainArea
        ? { scrollLeft: mainArea.scrollLeft, sideways: mainArea.scrollWidth - mainArea.clientWidth }
        : null,
      region: scrollRegion
        ? { scrollLeft: scrollRegion.scrollLeft, sideways: scrollRegion.scrollWidth - scrollRegion.clientWidth }
        : null,
      page: { scrollX: window.scrollX, sideways: doc.scrollWidth - doc.clientWidth },
      boxScroll: box ? { scrollWidth: box.scrollWidth, clientWidth: box.clientWidth } : null,
    };
  });

  // the nearest sideways-scrolling box is the table's slot itself
  expect(box.found).toBe(true);
  expect(box.isSlot).toBe(true);
  expect(box.classes.split(/\s+/)).toContain('feedkeys-table-scroll');
  expect(['auto', 'scroll']).toContain(box.overflowX);

  // point 1 — not the main area, and inside the feed keys panel
  expect(box.isMainArea).toBe(false);
  expect(box.inPanel).toBe(true);

  // point 3 — fits the window
  expect(box.rect.left).toBeGreaterThanOrEqual(0);
  expect(box.rect.right).toBeLessThanOrEqual(box.viewport.width + 1);

  // point 2 — the panel's heading and its other controls (toolbar,
  // error line, reveal slot) are outside the box
  expect(box.present.heading).toBe(true);
  expect(box.present.toolbar).toBe(true);
  expect(box.present.errorLine).toBe(true);
  expect(box.present.revealSlot).toBe(true);
  expect(box.holds.heading).toBe(false);
  expect(box.holds.toolbar).toBe(false);
  expect(box.holds.errorLine).toBe(false);
  expect(box.holds.revealSlot).toBe(false);
  expect(box.holds.form).toBe(false);

  // point 2, the create form: open it, check it sits outside the box
  // too, and close it again
  await page.locator('[data-testid="feedkeys-new-btn"]').click();
  const form = page.locator('[data-testid="feedkeys-new-form"]');
  await expect(form).toBeVisible();
  const formOutside = await page.evaluate(() => {
    const box = document.querySelector('[data-testid="feedkeys-table-slot"]');
    const el = document.querySelector('[data-testid="feedkeys-new-form"]');
    return { present: !!el, holds: !!(el && box && box.contains(el)) };
  });
  expect(formOutside.present).toBe(true);
  expect(formOutside.holds).toBe(false);
  await page.locator('[data-testid="feedkeys-cancel"]').click();
  await expect(form).toBeHidden();

  // point 5 — the main area has not scrolled sideways, and neither has
  // the page
  expect(box.main).not.toBeNull();
  expect(box.main.scrollLeft).toBe(0);
  expect(box.main.sideways).toBeLessThanOrEqual(0);
  expect(box.region).not.toBeNull();
  expect(box.region.scrollLeft).toBe(0);
  expect(box.region.sideways).toBeLessThanOrEqual(0);
  expect(box.page.scrollX).toBe(0);
  expect(box.page.sideways).toBeLessThanOrEqual(0);

  // point 4 — the box is a real sideways scroll container at this
  // width, and scrolled to its end it shows every action button of
  // every row inside the window and inside the box
  const scrolled = await page.evaluate(() => {
    const box = document.querySelector('[data-testid="feedkeys-table-slot"]');
    // The narrow page may scroll vertically (never sideways): bring the
    // table fully into the window before checking the box's sideways end.
    window.scrollTo(0, document.scrollingElement.scrollHeight);
    box.scrollLeft = box.scrollWidth - box.clientWidth;
    const boxRect = box.getBoundingClientRect();
    const rows = Array.from(document.querySelectorAll('[data-testid="feedkeys-row"]'));
    const perRow = rows.map((row) =>
      row.querySelectorAll('[data-testid="feedkeys-actions"] [role="button"]').length
    );
    const buttons = Array.from(
      document.querySelectorAll('[data-testid="feedkeys-row"] [data-testid="feedkeys-actions"] [role="button"]')
    );
    const clipped = [];
    buttons.forEach((btn, i) => {
      const r = btn.getBoundingClientRect();
      const inWindow = r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight;
      const inBox =
        r.left >= boxRect.left - 1 && r.right <= boxRect.right + 1 && r.top >= boxRect.top - 1 && r.bottom <= boxRect.bottom + 1;
      if (!inWindow || !inBox) {
        clipped.push({
          i,
          label: btn.textContent,
          button: { l: r.left, t: r.top, r: r.right, b: r.bottom },
          box: { l: boxRect.left, t: boxRect.top, r: boxRect.right, b: boxRect.bottom },
        });
      }
    });
    return {
      scrollWidth: box.scrollWidth,
      clientWidth: box.clientWidth,
      scrollLeft: box.scrollLeft,
      perRow,
      total: buttons.length,
      clipped,
    };
  });
  // the table is wider than the box here, so scrolling to the end is
  // a real scroll
  expect(scrolled.scrollWidth).toBeGreaterThan(scrolled.clientWidth);
  expect(scrolled.scrollLeft).toBeGreaterThan(0);
  // every row carries at least one action button
  expect(scrolled.perRow.length).toBe(3);
  for (const count of scrolled.perRow) {
    expect(count).toBeGreaterThan(0);
  }
  // ... and none of them is clipped by the window or the box
  expect(scrolled.total).toBeGreaterThan(0);
  expect(scrolled.clipped, 'action buttons outside the window or the box: ' + JSON.stringify(scrolled.clipped)).toEqual([]);

  // no page error was raised on either viewport
  expect(pageErrors, 'page errors: ' + pageErrors.join(' | ')).toEqual([]);
});
