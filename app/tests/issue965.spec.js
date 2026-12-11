'use strict';

// Proof for issue #965 — a long unbreakable value (a table name, a
// service account) must not spill its box or push the box past the
// viewport:
//
//   • the dashboards (/): nothing in #dashboards spills or passes the
//     edge — the first of the two dashboards is named after the long
//     table name and has no items;
//   • the audit tool (studio ?panel=audit): no cell spills into the
//     next, and the first row's Entity id and Actor cells — the long
//     table name and the long service account — hold the whole value,
//     are wider than their column, end it with an ellipsis
//     (overflow-x: hidden, text-overflow: ellipsis) and carry it whole
//     in title;
//   • the process wizard (studio ?panel=wizard), its one definition
//     chosen so its two steps and its flow (named after the table)
//     show: nothing spills or passes the edge, and no field (input,
//     select, textarea, button) passes the inner edge of its block.
//
// Boots each place at 1440x900 and again at 390x844, opening each in
// turn, against one mocked page.route('**/api/**') — the auth config,
// an admin for /api/auth/me, the two item-less dashboards, the two
// audit events, the definition with its two steps and its flow, [] for
// any other read — signed in through #access_token= in the URL: a
// JWT-shaped token adopted only against the aicrm_oidc_state stored
// first by page.addInitScript.  At both sizes the page does not scroll
// sideways and no page error is raised.
//
// A second pass in the same test, after a full reload, runs as a role
// 'user' non-admin the production way (the JWT in the URL hash as
// #access_token=...&state=ca-boot, /api/auth/config and /api/auth/me
// mocked for that user): the admin-only controls are absent while the
// page still renders.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts them only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca965-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const VIEWER_JWT = 'ca965-viewer.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const VIEWER_ME = { authenticated: true, user: { id: 9, username: 'user', roles: ['user'] } };

// The long unbreakable values — no spaces, no hyphens, wide enough to
// outgrow every box they are put in.
const LONG_TABLE = 'warehouse_account_transactions_by_region_and_payment_method_daily_rollup';
const LONG_SERVICE = 'svc_warehouse_etl_reader_prod_eu_central_1_replica_2';

// Two dashboards, no items; the first is named after the long table
// name.
const DASHBOARDS = [
  { id: 'dash-965-1', name: LONG_TABLE, grid_columns: 12 },
  { id: 'dash-965-2', name: 'Operations', grid_columns: 12 },
];

// Two audit events; the first is the newest, so it is the first row,
// and it carries the long table name as its entity id and the long
// service account as its actor.
const AUDIT_EVENTS = [
  {
    id: 1,
    timestamp: '2026-12-11T09:15:00Z',
    action: 'created',
    entity_type: 'table',
    entity_id: LONG_TABLE,
    actor_username: LONG_SERVICE,
    details: { source: 'cdc' },
  },
  {
    id: 2,
    timestamp: '2026-12-11T08:00:00Z',
    action: 'read',
    entity_type: 'dashboard',
    entity_id: 'dash-ops',
    actor_username: 'admin',
    details: { ip: '10.0.0.4' },
  },
];

// The wizard's one definition (named after the table), its two steps
// and its flow (named after the table).
const DEFINITION = {
  id: 'def-965', name: LONG_TABLE, process_key: LONG_TABLE, version: '1', status: 'draft',
};
const STEPS = [
  { id: 'step-965-1', process_definition_id: 'def-965', ordinal: 1, name: 'Start', step_key: 'start', step_type: 'start' },
  { id: 'step-965-2', process_definition_id: 'def-965', ordinal: 2, name: 'End', step_key: 'end', step_type: 'end' },
];
const FLOWS = [
  {
    id: 'flow-965-1', process_definition_id: 'def-965', name: LONG_TABLE,
    flow_key: 'to_review', source_step: 'start', target_step: 'end', is_default: true,
  },
];

// One geometry pass over a scope: the elements whose own text is wider
// than the element while its overflow-x is visible (the text spills),
// and the elements whose right edge is past the main area's right edge
// outside any box that scrolls sideways (the box passes the edge).
// The main area is the shell's main-content region — the .aidw-scroll
// that holds the page's content — with the .aidw-main column that
// holds it as the fallback; mainFound and mainRight report whether the
// pass was actually bound to one, because a pass with no main area
// would report 'passes' as vacuously empty.
const geometry = (page, scopeSelector) =>
  page.evaluate((sel) => {
    const scope = sel ? document.querySelector(sel) : document;
    const main = document.querySelector('[data-testid="main-content"]')
      || document.querySelector('.aidw-main');
    const mainFound = !!main;
    const mainRight = main ? main.getBoundingClientRect().right : Infinity;
    const eps = 1;
    const label = (el) => {
      const cls = typeof el.className === 'string' && el.className.trim()
        ? '.' + el.className.trim().split(/\s+/).join('.') : '';
      const tid = el.getAttribute('data-testid')
        ? '[data-testid=' + el.getAttribute('data-testid') + ']' : '';
      return el.tagName.toLowerCase() + cls + tid;
    };
    const scrollsSideways = (el) => {
      const cs = getComputedStyle(el);
      return (cs.overflowX === 'auto' || cs.overflowX === 'scroll')
        && el.scrollWidth > el.clientWidth + eps;
    };
    const range = document.createRange();
    const spills = [];
    const passes = [];
    for (const el of scope.querySelectorAll('*')) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      // An inline box grows with its text, so its own text can never
      // be wider than the box: for inline boxes (clientWidth is 0)
      // compare the text against the box's rendered width, which
      // equals it.
      const boxWidth = el.clientWidth || rect.width;
      let ownTextWider = false;
      for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE && node.textContent.trim() !== '') {
          range.selectNodeContents(node);
          if (range.getBoundingClientRect().width > boxWidth + eps) {
            ownTextWider = true;
            break;
          }
        }
      }
      if (ownTextWider && getComputedStyle(el).overflowX === 'visible') spills.push(label(el));
      if (rect.right > mainRight + eps) {
        let shielded = false;
        for (let p = el.parentElement; p; p = p.parentElement) {
          if (scrollsSideways(p)) { shielded = true; break; }
        }
        if (!shielded) passes.push(label(el));
      }
    }
    return { spills, passes, mainFound,
      mainRight: mainFound ? mainRight : null, viewport: window.innerWidth };
  }, scopeSelector);

// A geometry pass that also proves its edge check was bound to a real
// main area inside the viewport: with none, 'passes' is vacuously
// empty and the check would prove nothing.
const geo = async (page, scopeSelector, label) => {
  const result = await geometry(page, scopeSelector);
  expect(result.mainFound, label + ': the main area was found').toBe(true);
  expect(result.mainRight, label + ': the main area edge is inside the viewport')
    .toBeLessThanOrEqual(result.viewport + 1);
  return result;
};

// How much wider than the viewport the document is: the page scrolls
// sideways only when this is positive.
const sidewaysScrollPx = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

// The wizard block's fields (input, select, textarea, button) whose
// right edge passes the block's inner (padding box) right edge.
const fieldOverruns = (page) =>
  page.evaluate(() => {
    const bad = [];
    const eps = 1;
    for (const block of document.querySelectorAll('section[data-panel="wizard"] .wz-block')) {
      const innerRight = block.getBoundingClientRect().right
        - (parseFloat(getComputedStyle(block).borderRightWidth) || 0);
      for (const field of block.querySelectorAll('input, select, textarea, button')) {
        const r = field.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (r.right > innerRight + eps) {
          bad.push(field.tagName.toLowerCase() + (field.id ? '#' + field.id : ''));
        }
      }
    }
    return bad;
  });

test('issue965 freeform', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so a JWT in the hash is adopted only against
  // it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  // One route for every API call: the auth config, /api/auth/me for
  // the current pass, the two item-less dashboards, the two audit
  // events, the wizard's definition/steps/flow, [] for any other
  // read. The mock enforces the current pass's Bearer token, so a
  // request from a page that failed to sign in cannot pass as
  // authenticated.
  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];
  const auditUrls = [];

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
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

    if (method === 'GET' && url.pathname === '/api/dashboards') return json(200, DASHBOARDS);
    if (method === 'GET' && url.pathname === '/api/audit') {
      auditUrls.push(url.pathname + url.search);
      return json(200, AUDIT_EVENTS);
    }
    if (method === 'GET' && url.pathname === '/api/process-definitions') return json(200, [DEFINITION]);
    if (method === 'GET' && url.pathname === '/api/process-steps') return json(200, STEPS);
    if (method === 'GET' && url.pathname === '/api/sequence-flows') return json(200, FLOWS);
    return json(200, []);
  });

  // ------------------------------------------------------------------
  // Pass 1 — an admin, at 1440x900 and then at 390x844, opening the
  // dashboards, the audit tool and the process wizard in turn.
  // ------------------------------------------------------------------
  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    const hash = '#access_token=' + encodeURIComponent(expectedToken) + '&state=' + BOOT_STATE;

    // The dashboards: nothing in #dashboards spills or passes the
    // edge.
    await page.goto('/' + hash);
    await expect(page.locator('#dashboards [data-testid="dashboard"]'),
      'both dashboards render, item-less').toHaveCount(2);
    const dashGeo = await geo(page, '#dashboards', 'dashboards ' + size.width + 'x' + size.height);
    expect(dashGeo.spills, 'nothing in #dashboards spills').toEqual([]);
    expect(dashGeo.passes, 'nothing in #dashboards passes the edge').toEqual([]);
    expect(await sidewaysScrollPx(page), 'the page does not scroll sideways')
      .toBeLessThanOrEqual(1);

    // The audit tool: no cell spills into the next; the first row's
    // Entity id and Actor cells hold the whole value, are wider than
    // their column, end it with an ellipsis and carry it whole in
    // title.
    await page.goto('/studio.html?panel=audit' + hash);
    const rows = page.locator('[data-testid="audit-row"]');
    await expect(rows, 'both audit events render as rows').toHaveCount(2);
    const auditGeo = await geo(page, '[data-testid="audit-table"]', 'audit ' + size.width + 'x' + size.height);
    expect(auditGeo.spills, 'no audit cell spills into the next').toEqual([]);

    const entityId = rows.first().locator('td[data-testid="audit-entity-id"]');
    const actor = rows.first().locator('td[data-testid="audit-actor"]');
    for (const [cell, value] of [[entityId, LONG_TABLE], [actor, LONG_SERVICE]]) {
      await expect(cell, 'the cell holds the whole value').toHaveText(value);
      await expect(cell, 'the cell carries the value whole in title').toHaveAttribute('title', value);
      await expect(cell, 'the column ends the value with an ellipsis')
        .toHaveCSS('overflow-x', 'hidden');
      await expect(cell, 'the column ends the value with an ellipsis')
        .toHaveCSS('text-overflow', 'ellipsis');
      expect(await cell.evaluate((td) => td.scrollWidth > td.clientWidth),
        'the value is wider than its column').toBe(true);
    }
    expect(await sidewaysScrollPx(page), 'the page does not scroll sideways')
      .toBeLessThanOrEqual(1);

    // The process wizard: the definition is chosen so its two steps
    // and its flow show; nothing spills or passes the edge and no
    // field passes the inner edge of its block.
    await page.goto('/studio.html?panel=wizard' + hash);
    const card = page.locator('#wizard-definitions .wizard-card').first();
    await expect(card, 'the definition renders as a card').toBeVisible();
    await card.click();
    await expect(page.locator('#wizard-steps .wizard-row'), 'the two steps show').toHaveCount(2);
    await expect(page.locator('#wizard-flows .wizard-row'), 'the flow shows').toHaveCount(1);
    const wizardGeo = await geo(page, 'section[data-panel="wizard"]', 'wizard ' + size.width + 'x' + size.height);
    expect(wizardGeo.spills, 'nothing in the wizard spills').toEqual([]);
    expect(wizardGeo.passes, 'nothing in the wizard passes the edge').toEqual([]);
    expect(await fieldOverruns(page), 'no field passes the inner edge of its block').toEqual([]);
    expect(await sidewaysScrollPx(page), 'the page does not scroll sideways')
      .toBeLessThanOrEqual(1);
  }

  expect(pageErrors, 'no page error was raised').toEqual([]);

  // ------------------------------------------------------------------
  // Pass 2 — a role 'user' non-admin, a full reload booted the
  // production way: the JWT in the URL hash against the stored state,
  // /api/auth/config and /api/auth/me answered for that user — the
  // admin-only controls are absent while the page still renders.
  // ------------------------------------------------------------------
  expectedToken = VIEWER_JWT;
  meBody = VIEWER_ME;
  meAuthorizations.length = 0;
  auditUrls.length = 0;
  pageErrors.length = 0;

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/studio.html?panel=audit#access_token='
    + encodeURIComponent(VIEWER_JWT) + '&state=' + BOOT_STATE);
  await expect(page.locator('#auth-status'), 'the page renders, signed in as the non-admin')
    .toContainText('Signed in · user');
  await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the non-admin')
    .toContain('Bearer ' + VIEWER_JWT);

  await expect(page.locator('[data-testid="audit-admin-only-note"]'),
    'the admin-only note is shown instead of the admin content').toBeVisible();
  await expect(page.locator('[data-testid="audit-admin"]'),
    'no admin audit content for a non-admin').toHaveCount(0);
  expect(auditUrls, 'no request to /api/audit is made for a non-admin').toEqual([]);

  await page.goto('/studio.html?panel=wizard');
  await expect(page.locator('#wizard-definitions .wizard-card'),
    'the wizard still renders for a non-admin').toHaveCount(1);
  await expect(page.locator('#wizard-create-def-btn'), 'no Create definition for a non-admin')
    .toHaveCount(0);
  await expect(page.locator('#wizard-create-step-btn'), 'no Create step for a non-admin')
    .toHaveCount(0);
  await expect(page.locator('#wizard-create-flow-btn'), 'no Create flow for a non-admin')
    .toHaveCount(0);

  await page.goto('/');
  await expect(page.locator('#dashboards [data-testid="dashboard"]'),
    'the dashboards still render for a non-admin').toHaveCount(2);

  expect(pageErrors, 'no page error was raised for the non-admin').toEqual([]);
});
