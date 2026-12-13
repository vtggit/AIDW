'use strict';

// Proof for issue #1040 — the audit history panel's empty lists hold
// the shared empty state.  An empty first answer puts, in place of the
// line, one element of class "wh-empty-state" (data-testid
// "audit-empty", as before) on the page, holding the
// h3.wh-empty-state-title "No audit events yet" and the
// p.wh-empty-state-copy "Changes to sources, pipelines, PII flags,
// retention policies and other settings appear here as people make
// them."; when the chosen entity type's answer is empty, the table's
// place holds, in place of a table with no rows, one element of class
// "wh-empty-state" (data-testid "audit-empty-choice"): the
// h3.wh-empty-state-title "No events of this type" and the
// p.wh-empty-state-copy "Choose another entity type above, or All
// entity types, to see other events." — the entity type filter stays,
// with its choice, and the count reads "0 events"; when "All entity
// types" is chosen again and that answer is empty, the table's place
// holds the first empty state instead.  Neither empty state holds
// anything to press.  The error note with its Retry, the skeleton
// rows, the table and the line for a user without the admin role do
// not change.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, /api/auth/me answering for an admin, then for a user without
// the admin role; the audit read (/api/audit), counted, and answered
// with the list the test plans, one for all entity types and one for
// a chosen type; [] for any other read.  The test signs in through
// #access_token= in the URL, at /studio.html?panel=audit (1440x900),
// and in order: No events — the empty state has its heading and its
// sentence, each centred in the region within 2 px, with nothing to
// press, no filter and no table.  Two events, after a fresh sign-in —
// the table lists both; a type with no events is chosen — its empty
// state takes the table's place, the filter keeps its choice, and the
// count reads "0 events"; All entity types is chosen again — the
// table lists both events.  Once a type with none is chosen and then
// all types, with no events left, the table's place has the first
// empty state, and the filter stays.  A user without the admin role,
// after a fresh sign-in, booted the production way — the token in the
// URL hash answering the tab's pending-login state, with /api/auth/
// config and /api/auth/me mocked for that user — sees the line "Audit
// history is available to administrators.", the admin-only content
// absent and no read of /api/audit, while the page still renders.
// No page error is raised.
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
const ADMIN_JWT = 'ca1040-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1040-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

// The list the test plans for the "all entity types" read: two
// events, the newest first; the chosen type (pipeline) answers the
// empty list the test plans for it.
const ALL_EVENTS = [
  {
    id: 1,
    entity_type: 'source',
    entity_id: 'src-orders',
    action: 'update',
    actor_username: 'admin',
    timestamp: '2026-12-01T10:00:00Z',
    details: { field: 'rate_limit' },
  },
  {
    id: 2,
    entity_type: 'pipeline',
    entity_id: 'pln-etl',
    action: 'create',
    actor_sub: 'sub-svc-42',
    timestamp: '2026-12-01T11:30:00Z',
    details: { reason: 'new source' },
  },
];
// The type whose answer the test plans empty.
const CHOSEN_TYPE = 'pipeline';

test('issue1040 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before
  // every document load, so the token in the hash is judged against it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  // One route for every API call.  The mock's state is planned by the
  // test as it walks the panel: /api/audit is counted and answered
  // with the planned list, one for all entity types and one for the
  // chosen type; [] answers any other read.
  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meAuthorizations = [];
  const auditRequests = [];
  let allEvents = []; // the planned answer for "all entity types"
  let chosenEvents = []; // the planned answer for the chosen type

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
    if (url.pathname === '/api/audit') {
      auditRequests.push(url.href);
      const entityType = url.searchParams.get('entity_type');
      if (entityType === null) return json(200, allEvents);
      if (entityType === CHOSEN_TYPE) return json(200, chosenEvents);
      return json(200, []);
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
    await page.goto(
      '/studio.html?panel=audit#access_token=' +
        encodeURIComponent(token) +
        '&state=' +
        BOOT_STATE
    );
    await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in').toContain(
      'Bearer ' + token
    );
  };

  // ------------------------------------------------------------------
  // No events: the empty state has its heading and its sentence, each
  // centred in the region within 2 px, with nothing to press; the
  // section holds no filter and no table.
  // ------------------------------------------------------------------
  allEvents = [];
  chosenEvents = [];
  expectedToken = ADMIN_JWT;
  meBody = ADMIN_ME;
  await signIn(ADMIN_JWT);

  const section = page.locator('[data-panel="audit"]');
  await expect(section, 'the panel renders for the admin').toBeVisible();

  const empty = page.locator('[data-testid="audit-empty"]');
  await expect(empty, 'the empty state, in place of the line').toBeVisible();
  await expect(empty).toHaveClass(/wh-empty-state/);
  await expect(empty.locator('h3.wh-empty-state-title')).toHaveText('No audit events yet');
  await expect(empty.locator('p.wh-empty-state-copy')).toHaveText(
    'Changes to sources, pipelines, PII flags, retention policies and other settings appear here as people make them.'
  );
  expect(
    await empty.evaluate((el) => el.parentElement.getAttribute('data-testid')),
    'the empty state is in the section body, in place of the line'
  ).toBe('audit-body');
  await expect(section.locator('.wh-empty-state'), 'one empty state in the section').toHaveCount(1);

  // The heading and the sentence are each centred in the region within
  // 2 px — horizontal centring only, on the text's own box: the
  // element's block box can span the region's width, so its centre
  // would read "centred" even when the text is not.
  const centre = await page.evaluate(() => {
    const region = document.querySelector('[data-testid="audit-body"]').getBoundingClientRect();
    const textCx = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = range.getBoundingClientRect();
      return box.left + box.width / 2;
    };
    const emptyEl = document.querySelector('[data-testid="audit-empty"]');
    return {
      regionCx: region.left + region.width / 2,
      titleCx: textCx(emptyEl.querySelector('h3.wh-empty-state-title')),
      copyCx: textCx(emptyEl.querySelector('p.wh-empty-state-copy')),
    };
  });
  expect(Math.abs(centre.titleCx - centre.regionCx), 'the heading is centred in the region')
    .toBeLessThanOrEqual(2);
  expect(Math.abs(centre.copyCx - centre.regionCx), 'the sentence is centred in the region')
    .toBeLessThanOrEqual(2);

  await expect(
    empty.locator('a, button, input, select, textarea'),
    'the empty state holds nothing to press'
  ).toHaveCount(0);
  await expect(page.locator('[data-testid="audit-filter-row"]'), 'no filter').toHaveCount(0);
  await expect(page.locator('[data-testid="audit-table"]'), 'no table').toHaveCount(0);
  expect(auditRequests, 'the boot read is the only audit read').toHaveLength(1);
  expect(auditRequests[0], 'the boot read asks for all entity types').toContain(
    '/api/audit?limit=100'
  );

  // ------------------------------------------------------------------
  // Two events, after a fresh sign-in: the table lists both.
  // ------------------------------------------------------------------
  allEvents = ALL_EVENTS;
  await signIn(ADMIN_JWT);

  const rows = page.locator('[data-testid="audit-row"]');
  await expect(rows, 'the table lists both events').toHaveCount(2);
  await expect(rows.nth(0).locator('[data-testid="audit-entity-id"]')).toHaveText('pln-etl');
  await expect(rows.nth(1).locator('[data-testid="audit-entity-id"]')).toHaveText('src-orders');
  await expect(page.locator('[data-testid="audit-count"]')).toHaveText('2 events');

  // A type with no events is chosen: its empty state takes the
  // table's place, the filter keeps its choice, and the count reads
  // "0 events".
  const select = page.locator('[data-testid="audit-entity-type-filter"]');
  await select.selectOption(CHOSEN_TYPE);

  const emptyChoice = page.locator('[data-testid="audit-empty-choice"]');
  await expect(emptyChoice, "the type's empty state, in the table's place").toBeVisible();
  await expect(emptyChoice).toHaveClass(/wh-empty-state/);
  await expect(emptyChoice.locator('h3.wh-empty-state-title')).toHaveText(
    'No events of this type'
  );
  await expect(emptyChoice.locator('p.wh-empty-state-copy')).toHaveText(
    'Choose another entity type above, or All entity types, to see other events.'
  );
  expect(
    await emptyChoice.evaluate((el) => el.parentElement.getAttribute('data-testid')),
    "the choice's empty state is in the table's region"
  ).toBe('audit-table-wrap');
  await expect(
    emptyChoice.locator('a, button, input, select, textarea'),
    'the choice empty state holds nothing to press'
  ).toHaveCount(0);
  await expect(page.locator('[data-testid="audit-table"]'), 'no table with no rows').toHaveCount(0);
  await expect(select, 'the filter keeps its choice').toHaveValue(CHOSEN_TYPE);
  await expect(page.locator('[data-testid="audit-count"]'), 'the count').toHaveText('0 events');
  expect(auditRequests, 'the two boots and the chosen type\'s read').toHaveLength(3);
  expect(auditRequests[2], 'the chosen type\'s read asks for the type').toContain(
    'entity_type=' + encodeURIComponent(CHOSEN_TYPE)
  );

  // ------------------------------------------------------------------
  // All entity types is chosen again: the table lists both events.
  // ------------------------------------------------------------------
  await select.selectOption('');
  await expect(rows, 'the table lists both events again').toHaveCount(2);
  await expect(rows.nth(0).locator('[data-testid="audit-entity-id"]')).toHaveText('pln-etl');
  await expect(rows.nth(1).locator('[data-testid="audit-entity-id"]')).toHaveText('src-orders');
  await expect(page.locator('[data-testid="audit-count"]')).toHaveText('2 events');
  expect(auditRequests, 'the all-types read is counted').toHaveLength(4);

  // ------------------------------------------------------------------
  // Once a type with none is chosen and then all types, with no events
  // left, the table's place has the first empty state, and the filter
  // stays.
  // ------------------------------------------------------------------
  allEvents = [];
  await select.selectOption(CHOSEN_TYPE);
  await expect(emptyChoice, "the type's empty state again").toBeVisible();
  await select.selectOption('');
  await expect(empty, "the first empty state, in the table's place").toBeVisible();
  await expect(empty.locator('h3.wh-empty-state-title')).toHaveText('No audit events yet');
  await expect(empty.locator('p.wh-empty-state-copy')).toHaveText(
    'Changes to sources, pipelines, PII flags, retention policies and other settings appear here as people make them.'
  );
  expect(
    await empty.evaluate((el) => el.parentElement.getAttribute('data-testid')),
    "the first empty state is in the table's region"
  ).toBe('audit-table-wrap');
  await expect(
    empty.locator('a, button, input, select, textarea'),
    'the first empty state holds nothing to press'
  ).toHaveCount(0);
  await expect(page.locator('[data-testid="audit-filter-row"]'), 'the filter stays').toBeVisible();
  await expect(select).toHaveValue('');
  await expect(page.locator('[data-testid="audit-table"]')).toHaveCount(0);
  expect(auditRequests, 'the choice and the all-types reads are counted').toHaveLength(6);

  // ------------------------------------------------------------------
  // A user without the admin role, after a fresh sign-in, booted the
  // production way — the token in the URL hash answering the tab's
  // pending-login state, /api/auth/config and /api/auth/me mocked for
  // that user: the administrators-only line, the admin-only content
  // absent and no read of /api/audit — while the page still renders.
  // ------------------------------------------------------------------
  expectedToken = USER_JWT;
  meBody = USER_ME;
  await signIn(USER_JWT);

  await expect(
    section.locator('[data-testid="audit-admin-only-note"]'),
    'the administrators-only line'
  ).toHaveText('Audit history is available to administrators.');
  await expect(
    section.locator('[data-requires-role="admin"]'),
    'the admin-only content is absent'
  ).toHaveCount(0);
  await expect(section.locator('[data-testid="audit-table"]'), 'no table').toHaveCount(0);
  await expect(page.locator('[data-testid="sidebar"]'), 'the page still renders').toBeVisible();
  await expect(section, 'the panel still renders').toBeVisible();
  expect(auditRequests, 'no audit read for the user without the admin role').toHaveLength(6);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
