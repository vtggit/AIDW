'use strict';

// Proof for issue #1004 — while the sources list's reads are out, #sources
// carries aria-busy="true", which every answer removes whatever it is, and a
// refused sources read shows its error note at once without waiting for the
// list's other three reads, the busy mark going with it.  With no source row
// on screen — nothing yet, the empty notice or the error note — the list
// holds skeleton rows: one aria-hidden element (data-testid
// "sources-loading", no text, no .src-row class) of at least three .wh-skel
// bars.  Rows already on screen (a re-read after a Discover) stay until the
// answer — the very elements that were there, so the list keeps its scroll
// position too — and the answer then shows the list, its empty notice or its
// error note, as now.
//
// #sources-count holds a number only for a list on screen: the page's markup
// holds it empty, it stays empty while a read with no rows on screen is out
// and after a failed read, and it shows again once the list shows, 0
// included.
//
// The API is mocked through one page.route('**/api/**'): the auth config, and
// an admin for /api/auth/me; the sources read: counted, may be held until the
// test lets it answer, and answers with what the test plans; one connection
// per source, so Discover is enabled, and a discovery answered 200; [] for
// any other read.  No backend.
//
// The test signs in through #access_token= in the URL, at
// /studio.html?panel=sources (1440x900), and in order: the first read is
// held — the list shows its skeleton (at least three visible bars,
// aria-hidden, no text, no source row) and is busy, and the count is hidden
// and empty.  It fails (503): the note shows the server's message, the list
// is not busy, and the count stays hidden.  A Retry, held, shows the skeleton
// in the note's place, and its answer shows two sources with the count
// reading 2.  A Discover re-reads the list, held: the two rows stay, the list
// is busy, the count keeps its 2 and no skeleton shows; its answer shows three
// sources, and the count reads 3.  A second Discover's re-read fails: the
// error note replaces the rows, and the count is hidden and empty.  A Retry,
// held, shows the skeleton, and its answer holds no source — the empty notice
// shows, and the count reads 0.  No page error is raised.
//
// Then the two reads that overlap (a Discover landing while an earlier
// Discover's re-read is still held): the newest read owns the list, so an
// answer that lands after it is neither rendered nor taken as the list's
// answer done — the busy mark stays up while the newest read is out, and the
// newest read's rows and number stay either way.  And a read that answers no
// list holds no source: the count keeps a number, the empty list's 0.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

// A development token (not JWT-shaped), which the hash adopts whenever the
// backend's auth mode is not production.
const TOKEN = 'ca1004-dev-admin';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

// The OData servers the sources read answers with, in the order they come on
// screen: two, then a third after a discovery.
const SERVER_ALPHA = { id: 'src-1004-alpha', name: 'Alpha OData', type: 'odata' };
const SERVER_BETA = { id: 'src-1004-beta', name: 'Beta OData', type: 'odata' };
const SERVER_GAMMA = { id: 'src-1004-gamma', name: 'Gamma OData', type: 'odata' };

// One connection per source, so every row's Discover button is enabled.
const CONNECTIONS = [SERVER_ALPHA, SERVER_BETA, SERVER_GAMMA].map((source, i) => ({
  id: `conn-1004-${i + 1}`,
  source_id: source.id,
  name: `${source.name} connection`,
  endpoint: `https://odata.example.com/service-${i + 1}`,
  protocol_version: 'v4',
}));

const DISCOVERY = {
  datasets_discovered: 3,
  fields_discovered: 12,
  suggestions_created: 2,
  pii_flags_created: 1,
};

// The refused sources read: 503 carrying the message its note shows.
const SOURCES_DOWN = { status: 503, body: { detail: 'The source registry is offline.' } };

// A read that answers while the newest read is still out: what it would
// render, so the test can name the stale list it must NOT render.
const STALE_LIST = [SERVER_ALPHA, SERVER_BETA, SERVER_GAMMA];

// A successful sources read that answers no list (contract drift): the count
// keeps a number and the list holds no source.
const NOT_A_LIST = { message: 'the registry answered an object, not a list' };

test('issue1004 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  let holdSources = false;
  const heldSources = [];
  // What the sources read answers when the test is not holding it.
  let planned = [];
  const reads = { sources: 0 };
  const discoveries = [];

  const fulfill = (route, status, body) =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

  // Let the held sources reads answer, with what the test plans for them
  // ({ status, body }).
  const release = (answer) => {
    const waiting = heldSources.splice(0);
    expect(waiting.length, 'a sources read is held to answer').toBeGreaterThan(0);
    for (const route of waiting) fulfill(route, answer.status, answer.body);
  };

  // Answer one held sources read — the newest or the oldest — so overlapping
  // reads answer in the order the test plans rather than the order they went
  // out.
  const releaseOne = (answer, at) => {
    const route = heldSources.splice(at, 1)[0];
    expect(route, 'a sources read is held to answer').toBeTruthy();
    fulfill(route, answer.status, answer.body);
  };
  const releaseNewest = (answer) => releaseOne(answer, -1);
  const releaseOldest = (answer) => releaseOne(answer, 0);

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === '/api/auth/config') return fulfill(route, 200, AUTH_CONFIG);
    if (path === '/api/auth/me') return fulfill(route, 200, ADMIN_ME);
    if (method === 'POST' && /^\/api\/sources\/[^/]+\/discover$/.test(path)) {
      discoveries.push(path);
      return fulfill(route, 200, DISCOVERY);
    }
    if (method === 'GET' && path === '/api/sources') {
      reads.sources += 1;
      if (holdSources) {
        heldSources.push(route); // held until the test lets it answer
        return;
      }
      return fulfill(route, 200, planned);
    }
    if (method === 'GET' && path === '/api/source-connections') {
      return fulfill(route, 200, CONNECTIONS);
    }
    return fulfill(route, 200, []); // any other read
  });

  const signIn = () => page.goto(`/studio.html?panel=sources#access_token=${TOKEN}`);

  // At least n of the region's skeleton bars are drawn.
  const expectBars = async (region, n) => {
    const bars = region.locator('.wh-skel');
    await expect.poll(async () => {
      const total = await bars.count();
      let visible = 0;
      for (let i = 0; i < total; i += 1) {
        if (await bars.nth(i).isVisible()) visible += 1;
      }
      return visible;
    }, `at least ${n} visible bars`).toBeGreaterThanOrEqual(n);
  };

  // The list holds its skeleton: it holds exactly one sources-loading
  // element, every .wh-skel bar of the list sits inside that element, at
  // least three of them are drawn, and the skeleton marks no source.
  const expectSkeleton = async (why) => {
    const shell = sources.locator('[data-testid="sources-loading"]');
    await expect(shell, `the list holds its skeleton: ${why}`).toHaveCount(1);
    await expect(shell, `the skeleton is hidden from readers: ${why}`)
      .toHaveAttribute('aria-hidden', 'true');
    await expect(shell, `the skeleton holds no text: ${why}`).toHaveText('');
    await expectBars(sources, 3);
    const shape = await sources.evaluate((el) => {
      const shells = Array.from(el.querySelectorAll('[data-testid="sources-loading"]'));
      const bars = Array.from(el.querySelectorAll('.wh-skel'));
      const drawn = (b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      return {
        shells: shells.length,
        bars: bars.length,
        barsInside: bars.filter((b) => shells.some((s) => s.contains(b))).length,
        drawn: bars.filter(drawn).length,
        skeletonRows: el.querySelectorAll('[data-testid="sources-loading"] .src-row').length,
      };
    });
    expect(shape.shells, `one skeleton element: ${why}`).toBe(1);
    expect(shape.barsInside, `every bar sits inside the skeleton element: ${why}`)
      .toBe(shape.bars);
    expect(shape.drawn, `at least three drawn bars: ${why}`).toBeGreaterThanOrEqual(3);
    expect(shape.skeletonRows, `no skeleton bar is a source row: ${why}`).toBe(0);
    return shell;
  };

  const sources = page.locator('#sources');
  const count = page.locator('#sources-count');
  const rows = sources.locator('.src-row');
  const note = sources.locator('[data-testid="sources-load-error"]');

  const expectCountHidden = async (why) => {
    await expect(count, `the count is hidden: ${why}`).toBeHidden();
    await expect(count, `the count holds no number: ${why}`).toHaveText('');
  };

  // Register a source through the add form: the chain ends in the list's own
  // re-read, which answers with what the test plans.
  const addSource = async (name) => {
    await page.locator('#src-name').fill(name);
    await page.locator('#src-endpoint').fill('https://odata.example.com/registered');
    await page.locator('#src-submit').click();
  };

  // Click a row's Discover (answered 200) and wait for the re-read it triggers.
  const discoverRow = async (why) => {
    const before = reads.sources;
    await rows.first().locator('.src-discover').click();
    await expect.poll(() => reads.sources, `the discovery re-read: ${why}`)
      .toBeGreaterThan(before);
  };

  // A dropped read changes nothing, which only time can show: the list keeps
  // the newest read's rows and number over several turns of the page.
  const staysOnScreen = async (n, why) => {
    for (let i = 0; i < 4; i += 1) {
      await expect(rows, `the newest read's rows stay: ${why}`).toHaveCount(n);
      await expect(count, `the count keeps the newest read's number: ${why}`)
        .toHaveText(String(n));
      await page.waitForTimeout(120);
    }
  };

  // ------------------------------------------------------------------
  // The first read, held: the list shows its skeleton and is busy, and
  // the count is hidden and empty.
  // ------------------------------------------------------------------
  holdSources = true;
  await signIn();
  await expect(page.locator('[data-testid="auth-status"]')).toHaveText('Signed in · admin');
  await expect.poll(() => reads.sources, 'the sources read went out').toBeGreaterThan(0);
  await expect(sources, 'the list is busy').toHaveAttribute('aria-busy', 'true');
  await expectSkeleton('first read held');
  await expect(rows, 'no source row shows').toHaveCount(0);
  await expectCountHidden('first read held');

  // It fails: the note shows the server's message at once, the list is not
  // busy, and the count stays hidden.
  release(SOURCES_DOWN);
  await expect(note, 'the error note shows').toBeVisible();
  await expect(note).toContainText(SOURCES_DOWN.body.detail);
  await expect(sources, 'the list is not busy').not.toHaveAttribute('aria-busy');
  await expect(sources.locator('[data-testid="sources-loading"]'), 'no skeleton is left')
    .toHaveCount(0);
  await expectCountHidden('the read failed');

  // ------------------------------------------------------------------
  // Retry, held: the skeleton replaces the note.  Its answer shows two
  // sources, and the count reads 2.
  // ------------------------------------------------------------------
  const readsBeforeRetry = reads.sources;
  await sources.locator('[data-testid="sources-retry"]').click();
  await expect.poll(() => reads.sources, 'the retry re-read').toBeGreaterThan(readsBeforeRetry);
  await expect(sources, 'the list is busy').toHaveAttribute('aria-busy', 'true');
  await expect(note, 'the skeleton replaces the note').toHaveCount(0);
  await expectSkeleton('the retry is held');
  await expectCountHidden('the retry is held');

  release({ status: 200, body: [SERVER_ALPHA, SERVER_BETA] });
  await expect(rows).toHaveCount(2);
  await expect(sources.locator('[data-testid="sources-loading"]'), 'no skeleton is left')
    .toHaveCount(0);
  await expect(sources, 'the list is not busy').not.toHaveAttribute('aria-busy');
  await expect(count).toBeVisible();
  await expect(count).toHaveText('2');

  // ------------------------------------------------------------------
  // A Discover re-reads the list, held: the two rows stay — the very rows
  // that were on screen, so the list keeps its scroll position too — the
  // list is busy, the count keeps its 2, and no skeleton shows.
  // ------------------------------------------------------------------
  await rows.first().evaluate((el) => { el.dataset.keptRows = '1'; });
  const readsBeforeDiscover = reads.sources;
  await rows.first().locator('.src-discover').click();
  await expect.poll(() => discoveries.length, 'the discovery went out').toBe(1);
  await expect.poll(() => reads.sources, 'the discovery re-read').toBeGreaterThan(readsBeforeDiscover);
  await expect(sources, 'the list is busy').toHaveAttribute('aria-busy', 'true');
  await expect(rows, 'the two rows stay on screen').toHaveCount(2);
  await expect(sources.locator('.src-row[data-kept-rows="1"]'),
    'the rows on screen are the ones that were there').toHaveCount(1);
  await expect(sources.locator('[data-testid="sources-loading"]'), 'no skeleton with rows on screen')
    .toHaveCount(0);
  await expect(count, 'the count keeps its number').toHaveText('2');

  // The answer shows three sources, and the count reads 3.
  release({ status: 200, body: [SERVER_ALPHA, SERVER_BETA, SERVER_GAMMA] });
  await expect(rows).toHaveCount(3);
  await expect(sources, 'the list is not busy').not.toHaveAttribute('aria-busy');
  await expect(count).toHaveText('3');

  // ------------------------------------------------------------------
  // A second Discover's re-read fails: the error note replaces the rows,
  // and the count is hidden and empty.
  // ------------------------------------------------------------------
  const readsBeforeSecond = reads.sources;
  await rows.first().locator('.src-discover').click();
  await expect.poll(() => discoveries.length, 'the second discovery went out').toBe(2);
  await expect.poll(() => reads.sources, 'the second discovery re-read')
    .toBeGreaterThan(readsBeforeSecond);
  release(SOURCES_DOWN);
  await expect(note, 'the error note replaces the rows').toBeVisible();
  await expect(rows, 'no source row is left').toHaveCount(0);
  await expect(sources, 'the list is not busy').not.toHaveAttribute('aria-busy');
  await expectCountHidden('the discovery re-read failed');

  // ------------------------------------------------------------------
  // Retry, held: the skeleton shows.  Its answer holds no source: the
  // empty notice shows, and the count reads 0.
  // ------------------------------------------------------------------
  const readsBeforeSecondRetry = reads.sources;
  await sources.locator('[data-testid="sources-retry"]').click();
  await expect.poll(() => reads.sources, 'the retry re-read').toBeGreaterThan(readsBeforeSecondRetry);
  await expect(sources, 'the list is busy').toHaveAttribute('aria-busy', 'true');
  await expectSkeleton('the last read is held');

  release({ status: 200, body: [] });
  await expect(sources.getByText('No sources yet'), 'the empty notice shows').toBeVisible();
  await expect(sources.locator('[data-testid="sources-loading"]'), 'no skeleton is left')
    .toHaveCount(0);
  await expect(sources, 'the list is not busy').not.toHaveAttribute('aria-busy');
  await expect(count).toBeVisible();
  await expect(count).toHaveText('0');

  // ------------------------------------------------------------------
  // A sources read that answers no list: the list holds no source, and the
  // count keeps a number — the empty list's 0 — never `undefined`.
  // ------------------------------------------------------------------
  holdSources = false;
  planned = [SERVER_ALPHA, SERVER_BETA];
  await addSource('Registered OData');
  await expect(rows, 'the new source reads its rows onto the list').toHaveCount(2);
  await expect(count).toHaveText('2');

  planned = NOT_A_LIST;
  await discoverRow('the read answers no list');
  await expect(count, 'a read that answers no list keeps a number').toHaveText('0');
  await expect(sources.getByText('No sources yet'), 'no source shows').toBeVisible();
  await expect(sources, 'the list is not busy').not.toHaveAttribute('aria-busy');

  // ------------------------------------------------------------------
  // Overlapping refreshes: the newest read owns the list.  Two reads are out
  // at once (a Discover landing while an earlier Discover's re-read is still
  // held).  The newest answers first, and the older answer that lands after
  // it is dropped — never rendered over the newest list.
  // ------------------------------------------------------------------
  planned = [SERVER_ALPHA, SERVER_BETA];
  await addSource('Another OData');
  await expect(rows, 'the rows come back').toHaveCount(2);
  await expect(count).toHaveText('2');

  holdSources = true;
  await discoverRow('the first discovery of the pair');
  await discoverRow('the second discovery of the pair');
  expect(heldSources.length, 'two sources reads are out at once').toBe(2);
  await expect(sources, 'the list is busy').toHaveAttribute('aria-busy', 'true');

  releaseNewest({ status: 200, body: [SERVER_ALPHA] });
  await expect(rows, 'the newest read shows its list').toHaveCount(1);
  await expect(sources, 'the list is not busy').not.toHaveAttribute('aria-busy');
  await expect(count).toHaveText('1');
  await rows.first().evaluate((el) => { el.dataset.newestRead = '1'; });

  releaseOldest({ status: 200, body: STALE_LIST });
  await staysOnScreen(1, 'a read the newest one superseded answered last');
  await expect(sources.locator('.src-row[data-newest-read="1"]'),
    'the newest read\'s rows are still the ones on screen').toHaveCount(1);
  await expect(sources, 'a superseded read leaves the list not busy')
    .not.toHaveAttribute('aria-busy');

  // And the other way round: an older answer that lands while the newest read
  // is still out neither renders nor takes the busy mark down.
  await discoverRow('the third discovery');
  await discoverRow('the fourth discovery');
  expect(heldSources.length, 'two sources reads are out at once again').toBe(2);
  releaseOldest({ status: 200, body: STALE_LIST });
  await expect.poll(async () => {
    await page.waitForTimeout(120);
    return sources.getAttribute('aria-busy');
  }, 'a superseded answer leaves the list busy').toBe('true');
  await staysOnScreen(1, 'a read the newest one superseded answered while it was out');

  // The newest read answers: its list shows and the busy mark goes.
  releaseNewest({ status: 200, body: [] });
  await expect(sources.getByText('No sources yet'), 'the newest read shows the empty notice')
    .toBeVisible();
  await expect(sources, 'the list is not busy').not.toHaveAttribute('aria-busy');
  await expect(count).toHaveText('0');

  expect(pageErrors, `page errors: ${pageErrors.join(' | ')}`).toEqual([]);
});
