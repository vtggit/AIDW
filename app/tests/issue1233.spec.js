'use strict';

// Proof for issue #1233 — the one-press guard the shell puts on the
// document (js/shell.js): a second press that follows a first must not
// act, and a held Enter must fire its control once.
//
// Signed in as an admin, with the browser made to answer like a phone
// before the page loads: for a touch, event.detail reads 1;
// event.timeStamp reads the time the test sets, once it has set one;
// and event.pointerType can be made to read undefined for a touch.
// Every /api/* is answered by the test, which takes what was decided
// off its lists.
//
// Dashboards at 1440x900: Enter is held on "Delete" until "Confirm
// delete" has the focus, and four repeats longer — nothing is deleted
// and the question stands; a press of its own then deletes.  The same
// for "Remove" in a tile's details.
//
// Suggestions ("Accept" and "Dismiss") and PII flags ("Confirm"): the
// second click of a double waits until the first row has left and
// lands on the next row's button — only the first row is decided, and
// a click of its own then decides the next one.
//
// Feed keys: the first press of a double on "Revoke", the second on
// "Confirm revoke" — nothing is sent and the question stands; a click
// of its own revokes.
//
// Suggestions at 390x844: a tap on "Accept" and, 300 ms later, one at
// the same place decide one row; a tap one second later decides the
// next.
//
// The rules on a page part of its own, which notes what each press was
// heard as.  With the mouse: a button that stays gets both clicks,
// also when they hit two places inside it; one that was drawn anew
// gets only the first of three; a link and a button that have come to
// stand at the place get none; a plain part gets both; a button whose
// handler lets a script click a link gets both; clicks at the same
// moment on two buttons 11 px apart both count, because the browser
// counts 1 for each.  With the keyboard: three presses of Enter count
// three times and a held one once, on a button, in a field of a form
// and on a part with its own keydown listener; a textarea takes three
// new lines, and a held letter is written three times.  With a
// finger: three taps, each 400 ms after the one before and up to
// 12 px apart, count once; one 600 ms later counts again; quick taps
// 300 px across and 200 px down count; and two quick taps at one
// place count once when pointerType reads undefined — the click
// meanwhile saying mouse, so the modality must come from the pointer
// event the guard observes, not the click.
//
// A second pass, after a full reload, signs in as a user (role
// 'user'): the admin-only controls are absent and the page still
// renders.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);
test.use({ hasTouch: true });

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts one only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1233-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1233-user.eyJzdWIiOiJ2aWV3ZXIifQ.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'viewer', roles: ['user'] } };

test('issue1233 freeform', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push((err && err.message) || String(err)));

  // The web fonts are aborted: the proof needs no external network.
  await page.route('**/fonts.googleapis.com/**', (route) => route.abort());
  await page.route('**/fonts.gstatic.com/**', (route) => route.abort());

  // The production boot: the tab's pending-login state is stored before
  // every document load, so the token in the hash is judged against it.
  await page.addInitScript((state) => {
    sessionStorage.setItem('aicrm_oidc_state', state);
  }, BOOT_STATE);

  // Before the page loads, the browser answers like a phone: for a
  // touch, event.detail reads 1; event.timeStamp reads the time the
  // test sets, once it has set one; and event.pointerType can be made
  // to read undefined for a touch — on the pointer events — while the
  // click says what the test tells it to.
  await page.addInitScript(() => {
    window.__phone = { detail: null, stamp: null, pointerType: null, clickPointerType: null };
    const detailDesc = Object.getOwnPropertyDescriptor(UIEvent.prototype, 'detail');
    Object.defineProperty(UIEvent.prototype, 'detail', {
      configurable: true,
      get() {
        return window.__phone.detail === null ? detailDesc.get.call(this) : window.__phone.detail;
      },
    });
    const stampDesc = Object.getOwnPropertyDescriptor(Event.prototype, 'timeStamp');
    Object.defineProperty(Event.prototype, 'timeStamp', {
      configurable: true,
      get() {
        return window.__phone.stamp === null ? stampDesc.get.call(this) : window.__phone.stamp;
      },
    });
    const pointerTypeDesc = Object.getOwnPropertyDescriptor(PointerEvent.prototype, 'pointerType');
    Object.defineProperty(PointerEvent.prototype, 'pointerType', {
      configurable: true,
      get() {
        if (this.type === 'click' && window.__phone.clickPointerType !== null) {
          return window.__phone.clickPointerType;
        }
        if (window.__phone.pointerType === 'undefined') return undefined;
        return window.__phone.pointerType === null
          ? pointerTypeDesc.get.call(this)
          : window.__phone.pointerType;
      },
    });
  });

  // Every /api/* answered here: the lists hold what stands, and a
  // write takes what it decides off them.
  const store = {
    dashboards: [
      { id: 'dash-a', name: 'Operations', grid_columns: 12 },
      { id: 'dash-b', name: 'People', grid_columns: 12 },
    ],
    items: [
      { id: 'item-a', dashboard_id: 'dash-a', item_type: 'bar', title: 'Revenue by customer', position: 1 },
      { id: 'item-b', dashboard_id: 'dash-b', item_type: 'bar', title: 'Hires by team', position: 1 },
    ],
    suggestions: [
      { id: 's-1', item_type: 'bar', title: 'Revenue by customer', aggregation: 'sum', score: 0.9, status: 'suggested' },
      { id: 's-2', item_type: 'line', title: 'Orders over time', aggregation: 'sum', score: 0.9, status: 'suggested' },
      { id: 's-3', item_type: 'pie', title: 'Spend by category', aggregation: 'sum', score: 0.9, status: 'suggested' },
      { id: 's-4', item_type: 'kpi', title: 'Total revenue', aggregation: 'sum', score: 0.9, status: 'suggested' },
      { id: 's-5', item_type: 'bar', title: 'Hires by team', aggregation: 'sum', score: 0.9, status: 'suggested' },
      { id: 's-6', item_type: 'bar', title: 'Hires by month', aggregation: 'sum', score: 0.9, status: 'suggested' },
    ],
    pii: [
      { id: 'f-1', dataset_id: 'ds-1', discovered_field_id: 'df-1', status: 'flagged', confidence: 0.9, category: 'email', detection_tier: 'regex', rationale: '' },
      { id: 'f-2', dataset_id: 'ds-1', discovered_field_id: 'df-2', status: 'flagged', confidence: 0.8, category: 'address', detection_tier: 'dictionary', rationale: '' },
    ],
    feed: [
      { id: 'fk-1', name: 'Excel BI', principal: 'bi-team', key_prefix: 'fk_live_9', revoked: false, pii_reader: false, created_at: '2026-01-05T09:00:00Z', last_used_at: '2026-12-18T09:00:00Z' },
      { id: 'fk-2', name: 'Warehouse ETL', principal: 'etl', key_prefix: 'fk_live_7', revoked: false, pii_reader: true, created_at: '2026-02-11T09:00:00Z', last_used_at: '2026-12-19T09:00:00Z' },
    ],
  };
  const decided = { accept: [], dismiss: [], pii: [] };
  const sent = { deleteDashboards: [], deleteItems: [], revokeKeys: [] };
  const itemData = (id) => ({
    title: id === 'item-a' ? 'Revenue by customer' : 'Hires by team',
    item_type: 'bar',
    dimension: 'customer',
    measure: 'orders',
    aggregation: 'sum',
    sample_size: 2,
    truncated: false,
    buckets_total: 2,
    series: [
      { label: 'North', value: 41 },
      { label: 'South', value: 33 },
    ],
  });
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    // The glob also matches URLs that carry /api/ only in their query
    // or fragment; those are not API calls, so they keep going.
    if (!url.pathname.startsWith('/api/')) {
      route.continue();
      return;
    }
    const auth = request.headers()['authorization'] || null;
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      if (auth === 'Bearer ' + ADMIN_JWT) return json(200, ADMIN_ME);
      if (auth === 'Bearer ' + USER_JWT) return json(200, USER_ME);
      return json(401, { detail: 'Not authenticated' });
    }
    if (auth !== 'Bearer ' + ADMIN_JWT && auth !== 'Bearer ' + USER_JWT) {
      return json(401, { detail: 'Not authenticated' });
    }
    const method = request.method();
    if (url.pathname === '/api/dashboards') return json(200, store.dashboards);
    if (url.pathname === '/api/dashboard-items') return json(200, store.items);
    if (url.pathname === '/api/dashboard-item-layouts') return json(200, []);
    const dataMatch = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)\/data$/);
    if (dataMatch) {
      const id = decodeURIComponent(dataMatch[1]);
      const item = store.items.find((i) => i.id === id);
      return item ? json(200, itemData(id)) : json(404, { detail: 'Not found' });
    }
    const dashDel = url.pathname.match(/^\/api\/dashboards\/([^/]+)$/);
    if (dashDel && method === 'DELETE') {
      const id = decodeURIComponent(dashDel[1]);
      sent.deleteDashboards.push(id);
      store.dashboards = store.dashboards.filter((d) => d.id !== id);
      store.items = store.items.filter((i) => i.dashboard_id !== id);
      return json(200, { id });
    }
    const itemDel = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)$/);
    if (itemDel && method === 'DELETE') {
      const id = decodeURIComponent(itemDel[1]);
      sent.deleteItems.push(id);
      store.items = store.items.filter((i) => i.id !== id);
      return json(200, { id });
    }
    if (url.pathname === '/api/suggestions') return json(200, store.suggestions);
    const sugMatch = url.pathname.match(/^\/api\/suggestions\/([^/]+)\/(accept|dismiss)$/);
    if (sugMatch && method === 'POST') {
      const id = decodeURIComponent(sugMatch[1]);
      const action = sugMatch[2];
      decided[action].push(id);
      store.suggestions = store.suggestions.filter((s) => s.id !== id);
      return json(200, { id, status: action === 'accept' ? 'accepted' : 'dismissed' });
    }
    if (url.pathname === '/api/pii-flags') {
      return json(200, store.pii.filter((f) => f && f.status === 'flagged'));
    }
    const piiMatch = url.pathname.match(/^\/api\/pii-flags\/([^/]+)\/(confirm|dismiss)$/);
    if (piiMatch && method === 'POST') {
      const id = decodeURIComponent(piiMatch[1]);
      const flag = store.pii.find((f) => f.id === id);
      if (flag) flag.status = piiMatch[2] === 'confirm' ? 'confirmed' : 'dismissed';
      decided.pii.push(id);
      return json(200, { id, status: flag ? flag.status : null });
    }
    if (url.pathname === '/api/datasets') {
      return json(200, [{ id: 'ds-1', name: 'Sales' }]);
    }
    if (url.pathname === '/api/discovered-fields') {
      return json(200, [
        { id: 'df-1', name: 'email_address' },
        { id: 'df-2', name: 'postal_code' },
      ]);
    }
    if (url.pathname === '/api/feed-credentials') return json(200, store.feed);
    const feedPut = url.pathname.match(/^\/api\/feed-credentials\/([^/]+)$/);
    if (feedPut && method === 'PUT') {
      const id = decodeURIComponent(feedPut[1]);
      const key = store.feed.find((k) => k.id === id);
      if (key) key.revoked = true;
      sent.revokeKeys.push(id);
      return json(200, key ? key : { id });
    }
    return json(200, []); // the studio's other lists: nothing to show
  });

  const bootUrl = (jwt) =>
    '/#access_token=' + encodeURIComponent(jwt) + '&state=' + BOOT_STATE;

  const centerOf = async (locator) => {
    const box = await locator.boundingBox();
    expect(box, 'a box where the press stands').toBeTruthy();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
  };

  // One press with page.mouse: move there, down and up, the browser's
  // own click count riding on the events.
  const pressAt = async (x, y, count) => {
    await page.mouse.move(x, y);
    await page.mouse.down({ clickCount: count });
    await page.mouse.up({ clickCount: count });
  };

  // A double click: two presses, each on what stands there by then —
  // down and up with clickCount 1, then both with clickCount 2.  The
  // second press waits until the first row has left, and lands on the
  // next row's button.
  const doubleClick = async (first, next, firstRow) => {
    const a = await centerOf(first);
    await pressAt(a.x, a.y, 1);
    await expect(firstRow, 'the first row has left').toHaveCount(0);
    const b = await centerOf(next);
    await pressAt(b.x, b.y, 2);
  };

  const singleClick = async (target) => {
    const p = await centerOf(target);
    await pressAt(p.x, p.y, 1);
  };

  // --------------------------------------------------------------------
  // Dashboards at 1440x900, signed in as the admin.
  // --------------------------------------------------------------------
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(bootUrl(ADMIN_JWT));
  await expect(page.locator('#auth-status'), 'signed in as the admin').toHaveText('Signed in · admin');
  await expect(page.locator('[data-testid="dashboard"]'), 'the dashboards render').toHaveCount(2);
  await expect(page.locator('[data-testid="dashboard-item"]'), 'a tile per dashboard').toHaveCount(2);

  // Enter is held on "Delete" until "Confirm delete" has the focus,
  // and four repeats longer: nothing is deleted and the question
  // stands.  A press of its own then deletes.
  await page.locator('[data-testid="delete-dashboard"]').first().focus();
  await page.keyboard.down('Enter');
  await expect(page.locator('[data-testid="dashboard-delete-confirm"]'), 'the question opens').toBeVisible();
  await expect(page.locator('[data-testid="dash-delete-confirm-btn"]'), '"Confirm delete" has the focus').toBeFocused();
  for (let i = 0; i < 4; i++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  // A repeat that slipped past the guard would have its DELETE out and
  // answered within a few ms; wait it out so the checks below see the
  // final state, not a send still in flight.
  await page.waitForTimeout(300);
  await expect(page.locator('[data-testid="dashboard-delete-confirm"]'), 'the question stands').toBeVisible();
  await expect(page.locator('[data-testid="dashboard"][data-id="dash-a"]'), 'nothing is deleted').toBeVisible();
  expect(sent.deleteDashboards, 'no DELETE went out').toEqual([]);
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-testid="dashboard"][data-id="dash-a"]'), 'the dashboard leaves').toHaveCount(0);
  await expect(page.locator('[data-testid="dashboard"][data-id="dash-b"]'), 'the other stands').toBeVisible();
  expect(sent.deleteDashboards).toEqual(['dash-a']);

  // The same for "Remove" in a tile's details.
  await page.locator('[data-testid="dashboard-item"][data-id="item-b"]').click();
  await expect(page.locator('[data-testid="drilldown-remove-tile"]'), 'the detail opens').toBeVisible();
  await page.locator('[data-testid="drilldown-remove-tile"]').focus();
  await page.keyboard.down('Enter');
  await expect(page.locator('[data-testid="tile-remove-confirm"]'), 'the question opens').toBeVisible();
  await expect(page.locator('[data-testid="tile-remove-confirm-btn"]'), 'the confirm has the focus').toBeFocused();
  for (let i = 0; i < 4; i++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  // A repeat that slipped past the guard would have its DELETE out and
  // answered within a few ms; wait it out so the checks below see the
  // final state, not a send still in flight.
  await page.waitForTimeout(300);
  await expect(page.locator('[data-testid="tile-remove-confirm"]'), 'the question stands').toBeVisible();
  await expect(page.locator('[data-testid="dashboard-item"][data-id="item-b"]'), 'nothing is deleted').toBeVisible();
  expect(sent.deleteItems, 'no DELETE went out').toEqual([]);
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-testid="drilldown"]'), 'the pane closes').toBeHidden();
  await expect(page.locator('[data-testid="dashboard-item"][data-id="item-b"]'), 'the tile leaves').toHaveCount(0);
  expect(sent.deleteItems).toEqual(['item-b']);

  // --------------------------------------------------------------------
  // Studio at 1440x900: suggestions, PII flags, feed keys.
  // --------------------------------------------------------------------
  const row = (id) => page.locator('[data-testid="suggestion"][data-id="' + id + '"]');
  const acceptOf = (id) =>
    page.locator('[data-testid="suggestion"][data-id="' + id + '"] button[data-action="accept"]');
  const dismissOf = (id) =>
    page.locator('[data-testid="suggestion"][data-id="' + id + '"] button[data-action="dismiss"]');

  await page.goto('/studio.html?panel=suggestions');
  await expect(page.locator('#auth-status'), 'signed in as the admin').toHaveText('Signed in · admin');
  await expect(page.locator('[data-testid="suggestion"]'), 'the inbox renders').toHaveCount(6);

  // "Accept": the second click lands on the next row's button; only
  // the first row is decided.  A click of its own then decides the
  // next one.
  await doubleClick(acceptOf('s-1'), acceptOf('s-2'), row('s-1'));
  expect(decided.accept, 'only the first row is decided').toEqual(['s-1']);
  await expect(row('s-2'), 'the next row stands').toHaveCount(1);
  await singleClick(acceptOf('s-2'));
  await expect(row('s-2'), 'the next row is decided').toHaveCount(0);
  expect(decided.accept).toEqual(['s-1', 's-2']);

  // "Dismiss": the same rule on its own button.
  await doubleClick(dismissOf('s-3'), dismissOf('s-4'), row('s-3'));
  expect(decided.dismiss, 'only the first row is decided').toEqual(['s-3']);
  await expect(row('s-4'), 'the next row stands').toHaveCount(1);
  await singleClick(dismissOf('s-4'));
  await expect(row('s-4'), 'the next row is decided').toHaveCount(0);
  expect(decided.dismiss).toEqual(['s-3', 's-4']);

  // PII flags ("Confirm"): the second click waits until the first row
  // has left and lands on the next row's button; only the first flag
  // is decided.  A click of its own then decides the next one.
  const piiRow = (id) => page.locator('[data-testid="pii-flag"][data-id="' + id + '"]');
  const confirmOf = (id) =>
    page.locator('[data-testid="pii-flag"][data-id="' + id + '"] button[data-action="pii-confirm"]');
  await page.goto('/studio.html?panel=pii');
  await expect(page.locator('[data-testid="pii-flag"]'), 'the flags render').toHaveCount(2);
  await doubleClick(confirmOf('f-1'), confirmOf('f-2'), piiRow('f-1'));
  expect(decided.pii, 'only the first row is decided').toEqual(['f-1']);
  await expect(piiRow('f-2'), 'the next row stands').toHaveCount(1);
  await singleClick(confirmOf('f-2'));
  await expect(piiRow('f-2'), 'the next row is decided').toHaveCount(0);
  expect(decided.pii).toEqual(['f-1', 'f-2']);

  // Feed keys: the first press on "Revoke", the second on "Confirm
  // revoke".  Nothing is sent and the question stands.  A click of its
  // own revokes.
  await page.goto('/studio.html?panel=feedkeys');
  await expect(page.locator('[data-testid="feedkeys-row"]'), 'the keys render').toHaveCount(2);
  const firstRow = page.locator('[data-testid="feedkeys-row"]').first();
  await singleClick(firstRow.locator('[data-testid="feedkeys-revoke-btn"]'));
  const confirmRevoke = page.locator('[data-testid="feedkeys-revoke-confirm-ok"]');
  await expect(confirmRevoke, 'the question opens').toBeVisible();
  await (async () => {
    const p = await centerOf(confirmRevoke);
    await pressAt(p.x, p.y, 2);
  })();
  await expect(confirmRevoke, 'the question stands').toBeVisible();
  await expect(firstRow.locator('[data-testid="feedkeys-status"]'), 'the key is not revoked').toHaveText('Active');
  expect(sent.revokeKeys, 'nothing is sent').toEqual([]);
  await singleClick(confirmRevoke);
  await expect(firstRow.locator('[data-testid="feedkeys-status"]'), 'the key is revoked').toHaveText('Revoked');
  expect(sent.revokeKeys).toEqual(['fk-1']);

  // --------------------------------------------------------------------
  // Suggestions at 390x844: a tap on "Accept" and, 300 ms later, one
  // at the same place decide one row.  A tap one second later decides
  // the next.
  // --------------------------------------------------------------------
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/studio.html?panel=suggestions');
  await expect(page.locator('#auth-status'), 'signed in as the admin').toHaveText('Signed in · admin');
  await expect(page.locator('[data-testid="suggestion"]'), 'the inbox renders').toHaveCount(2);

  // The phone's answers: for a touch, event.detail reads 1;
  // event.timeStamp reads the time the test sets; the pointer events
  // name the pointer the test sets.
  const fingerTap = async (x, y, stamp, opts) => {
    opts = opts || {};
    await page.evaluate((args) => {
      const s = args.s;
      const p = args.p;
      const c = args.c;
      window.__phone.detail = 1;
      window.__phone.stamp = s;
      window.__phone.pointerType = p;
      window.__phone.clickPointerType = c;
    }, {
      s: stamp,
      p: opts.pointerType === undefined ? null : opts.pointerType,
      c: opts.clickPointerType === undefined ? null : opts.clickPointerType,
    });
    await page.touchscreen.tap(x, y);
  };
  const tapStamp0 = (await page.evaluate(() => performance.now())) + 1000;
  const tap5 = await centerOf(acceptOf('s-5'));
  await fingerTap(tap5.x, tap5.y, tapStamp0);
  await expect(row('s-5'), 'the tap decides one row').toHaveCount(0);
  // 300 ms later, one at the same place: the next row's button now
  // stands there.
  const tap6 = await centerOf(acceptOf('s-6'));
  expect(
    Math.abs(tap6.x - tap5.x) <= 1 && Math.abs(tap6.y - tap5.y) <= 1,
    'the next row has taken the place'
  ).toBe(true);
  await fingerTap(tap5.x, tap5.y, tapStamp0 + 300);
  await expect(row('s-6'), 'the second tap decides nothing').toHaveCount(1);
  // One second later: the next row is decided.
  await fingerTap(tap5.x, tap5.y, tapStamp0 + 1300);
  await expect(row('s-6'), 'the next row is decided').toHaveCount(0);
  expect(decided.accept.slice(-2), 'the taps decided one row at a time').toEqual(['s-5', 's-6']);

  // --------------------------------------------------------------------
  // The rules on a page part of its own, which notes what each press
  // was heard as.
  // --------------------------------------------------------------------
  const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.setContent(
    '<!DOCTYPE html><html><head><meta charset="utf-8"><title>the guard\'s own page</title></head><body>' +
    '<style>' +
    'body { margin: 0; font-family: sans-serif; background: #fff; }' +
    '.aidw-shell { position: absolute; top: 0; left: -10000px; }' +
    '.bp { box-sizing: border-box; border: 0; padding: 6px 10px; font-size: 14px; }' +
    '.sw { box-sizing: border-box; font-size: 14px; }' +
    '.rw-btn { display: block; box-sizing: border-box; border: 0; padding: 0; font-size: 14px; width: 100%; height: 100%; }' +
    '</style>' +
    '<button id="m-stable" class="bp" data-press-id="m-stable" style="position:absolute;left:100px;top:100px;width:120px;height:40px">Stay</button>' +
    '<div id="m-redraw-wrap" style="position:absolute;left:260px;top:100px;width:120px;height:40px"></div>' +
    '<div id="m-swallow-a" class="sw" style="position:absolute;left:100px;top:165px;width:100px;height:28px">only text</div>' +
    '<div id="m-swallow-b" class="sw" style="position:absolute;left:260px;top:165px;width:100px;height:28px">only text</div>' +
    '<div id="m-plain" class="sw" data-press-id="m-plain" style="position:absolute;left:420px;top:165px;width:100px;height:28px">plain part</div>' +
    '<button id="m-script" class="bp" data-press-id="m-script" style="position:absolute;left:100px;top:225px;width:120px;height:40px">Script</button>' +
    '<a id="m-script-link" href="#" data-press-id="m-script-link" style="position:absolute;left:260px;top:233px">the link</a>' +
    '<button id="m-twin-1" class="bp" data-press-id="m-twin-1" style="position:absolute;left:100px;top:290px;width:60px;height:40px">One</button>' +
    '<button id="m-twin-2" class="bp" data-press-id="m-twin-2" style="position:absolute;left:171px;top:290px;width:60px;height:40px">Two</button>' +
    '<button id="k-btn" class="bp" data-press-id="k-btn" style="position:absolute;left:100px;top:370px;width:120px;height:40px">Key</button>' +
    '<form id="k-form" style="position:absolute;left:260px;top:370px">' +
    '<input id="k-field" type="text" style="width:160px;height:36px;font-size:14px" /></form>' +
    '<div id="k-part" tabindex="0" style="position:absolute;left:100px;top:430px;width:120px;height:40px;border:1px solid #999;font-size:14px">part</div>' +
    '<textarea id="k-area" style="position:absolute;left:100px;top:490px;width:300px;height:80px;font-size:14px"></textarea>' +
    '<div id="f-redraw-wrap" style="position:absolute;left:80px;top:600px;width:120px;height:40px"></div>' +
    '<button id="f-across" class="bp" data-press-id="f-across" style="position:absolute;left:392px;top:612px;width:120px;height:40px">Across</button>' +
    '<button id="f-down" class="bp" data-press-id="f-down" style="position:absolute;left:392px;top:812px;width:120px;height:40px">Down</button>' +
    '<div id="f-undef-wrap" style="position:absolute;left:80px;top:680px;width:120px;height:40px"></div>' +
    '<script src="' + BASE + '/js/shell.js"></script>' +
    '<script>' +
    'window.__heard = [];' +
    'var heard = function (what) { window.__heard.push(what); };' +
    'document.addEventListener("click", function (e) {' +
    '  var el = e.target && e.target.closest ? e.target.closest("[data-press-id]") : null;' +
    '  if (el && el.tagName === "A") e.preventDefault();' +
    '  heard(el ? el.getAttribute("data-press-id") : "plain");' +
    '});' +
    'var redraw = function (wrapId, pressId) {' +
    '  var wrap = document.getElementById(wrapId);' +
    '  var make = function () {' +
    '    var b = document.createElement("button");' +
    '    b.type = "button";' +
    '    b.className = "rw-btn";' +
    '    b.setAttribute("data-press-id", pressId);' +
    '    b.textContent = "Redraw";' +
    '    b.addEventListener("click", function () { wrap.replaceChild(make(), b); });' +
    '    return b;' +
    '  };' +
    '  wrap.appendChild(make());' +
    '};' +
    'redraw("m-redraw-wrap", "m-redraw");' +
    'redraw("f-redraw-wrap", "f-redraw");' +
    'redraw("f-undef-wrap", "f-undef");' +
    'document.getElementById("m-script").addEventListener("click", function () {' +
    '  document.getElementById("m-script-link").click();' +
    '});' +
    'document.getElementById("k-form").addEventListener("submit", function (e) {' +
    '  e.preventDefault();' +
    '  heard("k-form");' +
    '});' +
    'document.getElementById("k-part").addEventListener("keydown", function (e) {' +
    '  if (e.key === "Enter") heard("k-part-key");' +
    '});' +
    '</script>' +
    '</body></html>'
  );
  // The init scripts do not re-run on this document: the phone's
  // answers go back to what the browser says until a tap sets them.
  await page.evaluate(() => {
    window.__phone.detail = null;
    window.__phone.stamp = null;
    window.__phone.pointerType = null;
    window.__phone.clickPointerType = null;
  });
  await page.waitForFunction(() => typeof window.Shell !== 'undefined');

  const count = async (what) => {
    const list = await page.evaluate(() => window.__heard.slice());
    return list.filter((w) => w === what).length;
  };

  // -- with the mouse -----------------------------------------------------
  const stableBox = await page.locator('#m-stable').boundingBox();
  await pressAt(stableBox.x + 25, stableBox.y + 20, 1);
  await pressAt(stableBox.x + 95, stableBox.y + 20, 2); // a second place inside it
  expect(await count('m-stable'), 'a button that stays gets both clicks').toBe(2);

  const redrawBox = await page.locator('#m-redraw-wrap button').boundingBox();
  await pressAt(redrawBox.x + 30, redrawBox.y + 20, 1);
  await pressAt(redrawBox.x + 45, redrawBox.y + 20, 2);
  await pressAt(redrawBox.x + 60, redrawBox.y + 20, 3);
  expect(await count('m-redraw'), 'one drawn anew gets only the first of three').toBe(1);

  const swallowA = await page.locator('#m-swallow-a').boundingBox();
  await pressAt(swallowA.x + 30, swallowA.y + 14, 1);
  await page.evaluate(() => {
    document.getElementById('m-swallow-a').innerHTML =
      '<a href="#" id="m-link" data-press-id="m-link">link</a>';
  });
  const linkBox = await page.locator('#m-link').boundingBox();
  await pressAt(linkBox.x + linkBox.width / 2, linkBox.y + linkBox.height / 2, 2);
  expect(await count('m-link'), 'the link that came to stand there gets none').toBe(0);

  const swallowB = await page.locator('#m-swallow-b').boundingBox();
  await pressAt(swallowB.x + 30, swallowB.y + 14, 1);
  await page.evaluate(() => {
    document.getElementById('m-swallow-b').innerHTML =
      '<button type="button" id="m-swallow-btn" data-press-id="m-swallow-btn">button</button>';
  });
  const swallowBtnBox = await page.locator('#m-swallow-btn').boundingBox();
  await pressAt(swallowBtnBox.x + swallowBtnBox.width / 2, swallowBtnBox.y + swallowBtnBox.height / 2, 2);
  expect(await count('m-swallow-btn'), 'the button that came to stand there gets none').toBe(0);

  const plainBox = await page.locator('#m-plain').boundingBox();
  await pressAt(plainBox.x + 30, plainBox.y + 14, 1);
  await pressAt(plainBox.x + 30, plainBox.y + 14, 2);
  expect(await count('m-plain'), 'a plain part gets both').toBe(2);

  const scriptBox = await page.locator('#m-script').boundingBox();
  await pressAt(scriptBox.x + 30, scriptBox.y + 20, 1);
  await pressAt(scriptBox.x + 45, scriptBox.y + 20, 2);
  expect(await count('m-script'), 'the button gets both').toBe(2);
  expect(await count('m-script-link'), 'the link takes the script clicks it lets through').toBe(2);

  const twin1 = await page.locator('#m-twin-1').boundingBox();
  const twin2 = await page.locator('#m-twin-2').boundingBox();
  expect(Math.round(twin2.x - (twin1.x + twin1.width)), 'the buttons stand 11 px apart').toBe(11);
  await pressAt(twin1.x + twin1.width - 2, twin1.y + twin1.height / 2, 1);
  await pressAt(twin2.x + 2, twin2.y + twin2.height / 2, 1); // the same moment
  expect(
    (await count('m-twin-1')) + (await count('m-twin-2')),
    'both count: the browser counts 1 for each'
  ).toBe(2);

  // -- with the keyboard ----------------------------------------------------
  const kbtn = page.locator('#k-btn');
  await kbtn.focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press('Enter');
  expect(await count('k-btn'), 'three presses of Enter count three times').toBe(3);
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  expect(await count('k-btn'), 'a held one counts once').toBe(4);

  const kfield = page.locator('#k-field');
  await kfield.focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press('Enter');
  expect(await count('k-form'), 'in a field of a form, three presses count three times').toBe(3);
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  expect(await count('k-form'), 'a held one counts once').toBe(4);

  const kpart = page.locator('#k-part');
  await kpart.focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press('Enter');
  expect(await count('k-part-key'), 'on a part with its own keydown listener, three presses are heard three times').toBe(3);
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  expect(await count('k-part-key'), 'a held one is heard once').toBe(4);

  const karea = page.locator('#k-area');
  await karea.focus();
  await page.keyboard.type('line');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  expect(await karea.inputValue(), 'a textarea takes three new lines').toBe('line\n\n\n');
  await page.keyboard.down('a');
  await page.keyboard.down('a');
  await page.keyboard.down('a');
  await page.keyboard.up('a');
  expect(await karea.inputValue(), 'a held letter is written three times').toBe('line\n\n\naaa');

  // -- with a finger ---------------------------------------------------------
  const stamp0 = (await page.evaluate(() => performance.now())) + 2000;
  const tap1 = await centerOf(page.locator('#f-redraw-wrap button'));
  await fingerTap(tap1.x, tap1.y, stamp0);
  await fingerTap(tap1.x + 12, tap1.y, stamp0 + 400); // 400 ms on, 12 px across
  await fingerTap(tap1.x + 12, tap1.y + 12, stamp0 + 800); // 400 ms on, 12 px down
  expect(await count('f-redraw'), 'three taps, 400 ms on and up to 12 px apart, count once').toBe(1);
  await fingerTap(tap1.x + 12, tap1.y + 12, stamp0 + 1400); // 600 ms later
  expect(await count('f-redraw'), 'one 600 ms later counts again').toBe(2);

  const acrossBox = await centerOf(page.locator('#f-across'));
  expect(
    Math.abs(acrossBox.x - (tap1.x + 12 + 300)) <= 1 && Math.abs(acrossBox.y - (tap1.y + 12)) <= 1,
    'the button stands 300 px across'
  ).toBe(true);
  await fingerTap(acrossBox.x, acrossBox.y, stamp0 + 1700);
  expect(await count('f-across'), 'a quick tap 300 px across counts').toBe(1);

  const downBox = await centerOf(page.locator('#f-down'));
  expect(
    Math.abs(downBox.x - acrossBox.x) <= 1 && Math.abs(downBox.y - (acrossBox.y + 200)) <= 1,
    'the button stands 200 px down'
  ).toBe(true);
  await fingerTap(downBox.x, downBox.y, stamp0 + 2000);
  expect(await count('f-down'), 'a quick tap 200 px down counts').toBe(1);

  // Two quick taps at one place count once when pointerType reads
  // undefined — and the click says mouse: the modality comes from the
  // pointer event the guard observes, not from the click.
  const undefBox = await centerOf(page.locator('#f-undef-wrap button'));
  await fingerTap(undefBox.x, undefBox.y, stamp0 + 2600, { pointerType: 'undefined' });
  await fingerTap(undefBox.x, undefBox.y, stamp0 + 2800, { pointerType: 'undefined', clickPointerType: 'mouse' });
  expect(await count('f-undef'), 'two quick taps at one place count once when pointerType reads undefined').toBe(1);

  // --------------------------------------------------------------------
  // The same page, signed in as a user (role 'user') after a full
  // reload: the admin-only controls are absent and the page still
  // renders.
  // --------------------------------------------------------------------
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(bootUrl(USER_JWT));
  await expect(page.locator('#auth-status'), 'signed in as the user').toHaveText('Signed in · viewer');
  await expect(page.locator('[data-testid="dashboard"][data-id="dash-b"]'), 'the page still renders').toBeVisible();
  await expect(page.locator('[data-testid="delete-dashboard"]'), 'the admin-only Delete is absent').toHaveCount(0);
  await expect(page.locator('[data-testid="rename-dashboard"]'), 'the admin-only Rename is absent').toHaveCount(0);
  await expect(page.locator('[data-testid="new-dashboard-btn"]'), 'the admin-only New dashboard is absent').toHaveCount(0);
  await expect(page.locator('[data-testid="nav-feedkeys"]'), 'the admin-only Feed keys item is absent').toHaveCount(0);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
