'use strict';

// Proof for issue #1232 — the dashboard's headline row, the tiles of the
// arrange mode, the answers without a point to draw, and the keyboard
// after a change:
//   • the name of a dashboard stands in line with its buttons, and the
//     tiles, the arrange mode's bar and the forms keep at least 8 px of
//     distance from the row — at 1440x900, 1000x800 and 390x844, and the
//     distance holds while the arrange mode is on, the bar standing under
//     the row
//   • in the arrange mode the four parts of every tile — its badge, its
//     title, its steps, its chart — stand under each other inside the
//     tile, none cut, the chart as wide as the tile and the badge not;
//     at 1440 the same holds for a tile steered as narrow as the mode
//     lets it go
//   • over a window, a tile of landed rows with none in the period, one
//     whose rows hold no number, one whose answer has no period and one
//     of a sample each say their own sentence; the first two say it over
//     their caption, the sample stands alone; a sum of nothing is "0", a
//     mean of nothing stands as its dash; with the compare on the sum
//     wears its badge and the mean wears none; the details of two of
//     them say the same, and the details of a series without a figure —
//     every entry a hole, every entry null — say it over their table of
//     blanks
//   • while one tile's read is held back: a dashboard created, renamed
//     and deleted by the keyboard hands the focus to New dashboard, to
//     the renamed card's Rename and to New dashboard again, the first
//     read still out; a tile removed in the middle, the last tile and the
//     only tile hand the focus to the next tile's title, to the title of
//     the one before and to the dashboard's link into the suggestions
//     tool
//   • while the list of dashboards is held back after a rename and after
//     a removal, the user goes to Last 90 days, and the focus is still
//     there when the grid has been drawn again
//   • a non-admin (role 'user'), booted the production way on a full
//     reload, carries no admin control while the page still renders

const { test, expect } = require('@playwright/test');

test.setTimeout(120 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts one only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1232-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1232-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

const REFRESHED = '2026-12-20T08:00:00Z';
const DASHBOARDS = [
  { id: 'd-a', name: 'Alpha', grid_columns: 12 },
  { id: 'd-b', name: 'Beta', grid_columns: 12 },
  { id: 'd-c', name: 'Gamma', grid_columns: 12 },
];
const ITEMS = [
  { id: 'a-1', dashboard_id: 'd-a', name: 'Alpha line', title: 'Alpha line', item_type: 'line', aggregation: 'sum', position: 1 },
  { id: 'a-2', dashboard_id: 'd-a', name: 'Alpha bars', title: 'Alpha bars', item_type: 'bar', aggregation: 'sum', position: 2 },
  { id: 'a-3', dashboard_id: 'd-a', name: 'Alpha total', title: 'Alpha total', item_type: 'kpi', aggregation: 'sum', position: 3 },
  { id: 'b-1', dashboard_id: 'd-b', name: 'Beta line', title: 'Beta line', item_type: 'line', aggregation: 'sum', position: 1 },
  { id: 'c-1', dashboard_id: 'd-c', name: 'Gamma rows', title: 'Gamma rows', item_type: 'bar', aggregation: 'count', position: 1 },
  { id: 'c-2', dashboard_id: 'd-c', name: 'Gamma avg', title: 'Gamma avg', item_type: 'kpi', aggregation: 'avg', position: 2 },
];
const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1000, height: 800 },
  { width: 390, height: 844 },
];
const SAMPLE_POINTS = Array.from({ length: 12 }, (_, i) => ({ label: 'W' + (i + 1), value: (i + 1) * 10 }));

// One /data answer.  Unwindowed: a live sample with twelve figures, or a
// single figure for a kpi.  Windowed: the four empty answers — landed
// rows with none in the period, landed rows that hold no number, landed
// rows on no window, and an empty sample — plus the kpi answers, a sum
// of nothing and a mean of nothing, the compare's badge on the sum only.
const dataFor = (id, url, items) => {
  const item = items.find((i) => i.id === id) || { item_type: 'line', aggregation: 'sum' };
  const type = item.item_type;
  const agg = item.aggregation;
  const base = {
    item_id: id,
    item_type: type,
    aggregation: agg,
    measure: agg === 'count' ? null : 'Freight',
    dimension: type === 'kpi' ? null : 'OrderDate',
    grain: null,
    comparison: null,
  };
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const compare = url.searchParams.get('compare') === 'previous';
  if (!from || !to) {
    const series = type === 'kpi'
      ? [{ label: 'Total', value: id === 'a-3' ? 1200 : 42 }]
      : SAMPLE_POINTS;
    return Object.assign(base, {
      source: 'sample', sample_size: 60, total_rows: null, undated_rows: 0,
      period: null, series, buckets_total: series.length, truncated: false, refreshed_at: null,
    });
  }
  const period = { field: 'OrderDate', from, to };
  const windowed = (extra) => Object.assign(base, {
    sample_size: null, undated_rows: 0, buckets_total: 0, truncated: false,
    refreshed_at: REFRESHED,
  }, extra);
  if (id === 'a-1') {
    return windowed({ source: 'landed', total_rows: 0, period, series: [] });
  }
  if (id === 'a-2') {
    return windowed({ source: 'landed', total_rows: 12, period, series: [] });
  }
  if (id === 'b-1') {
    return windowed({ source: 'landed', total_rows: 0, period: null, series: [] });
  }
  if (id === 'c-1') {
    // The sample's rows, every one without a figure: the pane's
    // series of nulls.
    return windowed({ source: 'sample', total_rows: null, sample_size: 0, period, series: [null, null], refreshed_at: null });
  }
  if (id === 'a-3') {
    return windowed({
      source: 'landed', total_rows: 12, period,
      series: [{ label: 'Total', value: 0 }], buckets_total: 1,
      comparison: compare
        ? { previous_value: 1000, delta: -1000, delta_pct: -100, previous_period: { field: 'OrderDate', from: '2026-09-01', to: '2026-09-30' } }
        : null,
    });
  }
  // c-2: the mean of no number — a null value, no badge even with the
  // compare's answer in hand.
  return windowed({
    source: 'landed', total_rows: 12, period,
    series: [{ label: 'Total', value: null }], buckets_total: 1,
    comparison: compare
      ? { previous_value: 40, delta: 0, delta_pct: 0, previous_period: { field: 'OrderDate', from: '2026-09-01', to: '2026-09-30' } }
      : null,
  });
};

// The head of each dashboard card: the name, the buttons and the top of
// whatever stands under the row — null while no card stands yet.
const measureHeads = () => {
  const cards = Array.from(document.querySelectorAll('[data-testid="dashboard"]'));
  if (!cards.length) return null;
  const rect = (el) => {
    const b = el.getBoundingClientRect();
    return { top: b.top, bottom: b.bottom, left: b.left, right: b.right };
  };
  return cards.map((card) => {
    const head = card.querySelector('.dash-head');
    const name = head ? head.querySelector('h3') : null;
    const actions = head ? head.querySelector('.dash-head-actions') : null;
    const below = head ? head.nextElementSibling : null;
    if (!head || !name || !actions || !below) return null;
    const n = rect(name);
    return {
      id: card.getAttribute('data-id'),
      name: n,
      actions: rect(actions),
      belowTop: below.getBoundingClientRect().top,
      headTop: head.getBoundingClientRect().top,
    };
  });
};

// The parts of every arranging tile — badge, title, steps, chart — with
// their standing, their cut and their width, and the tile's padding box
// to hold them to.  Null while no tile is arranging.
const measureArranging = () => {
  const tiles = Array.from(document.querySelectorAll('.wh-item.wh-arranging'));
  if (!tiles.length) return null;
  const part = (tile, sel) => {
    const el = tile.querySelector(':scope > ' + sel);
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return {
      top: b.top, bottom: b.bottom, left: b.left, right: b.right, width: b.width,
      scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
      scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
    };
  };
  return tiles.map((tile) => {
    const cs = getComputedStyle(tile);
    const t = tile.getBoundingClientRect();
    return {
      id: tile.getAttribute('data-id'),
      tile: {
        top: t.top, bottom: t.bottom, left: t.left, right: t.right,
        clientWidth: tile.clientWidth, clientHeight: tile.clientHeight,
        padL: parseFloat(cs.paddingLeft), padR: parseFloat(cs.paddingRight),
        padT: parseFloat(cs.paddingTop), padB: parseFloat(cs.paddingBottom),
      },
      parts: [part(tile, '.wh-chart'), part(tile, '.wh-title'), part(tile, '.wh-arrange'), part(tile, '.wh-item-chart')],
    };
  });
};

const assertHeads = (heads) => {
  for (const m of heads) {
    // The tiles, the mode's bar and the forms keep their distance from
    // the row: at least 8 px under the buttons.
    const gap = m.belowTop - m.actions.bottom;
    expect(gap, `at least 8 px stand under the buttons of ${m.id}`).toBeGreaterThanOrEqual(8);
    const nameCenter = (m.name.top + m.name.bottom) / 2;
    const actionsCenter = (m.actions.top + m.actions.bottom) / 2;
    const sameLine = m.name.bottom > m.actions.top + 0.5 && m.actions.bottom > m.name.top + 0.5;
    if (sameLine) {
      // In line: the name's middle stands on the buttons' middle.
      expect(Math.abs(nameCenter - actionsCenter), `the name of ${m.id} is in line with the buttons`)
        .toBeLessThanOrEqual(2);
    } else {
      // Wrapped: the name takes the row's first line, the buttons stand
      // one row-gap under it.
      expect(Math.abs(m.name.top - m.headTop), `the name of ${m.id} takes the first line`)
        .toBeLessThanOrEqual(2);
      expect(m.actions.top - m.name.bottom, `the buttons of ${m.id} stand one row under the name`)
        .toBeLessThanOrEqual(9);
    }
  }
};

const assertArranging = (arranging) => {
  const NAMES = ['badge', 'title', 'steps', 'chart'];
  for (const m of arranging) {
    expect(m.parts, `the four parts of ${m.id} stand`).toHaveLength(4);
    for (let i = 0; i < 4; i += 1) {
      expect(m.parts[i], `${m.id}: the ${NAMES[i]}`).not.toBeNull();
    }
    // The parts stand under each other.
    for (let i = 1; i < 4; i += 1) {
      expect(m.parts[i].top - m.parts[i - 1].bottom, `${m.id}: the ${NAMES[i]} stands under the ${NAMES[i - 1]}`)
        .toBeGreaterThanOrEqual(-1);
    }
    // Each part stands inside the tile.
    for (const p of m.parts) {
      expect(p.top - (m.tile.top + m.tile.padT), `${m.id}: inside the tile, top`).toBeGreaterThanOrEqual(-1);
      expect((m.tile.bottom - m.tile.padB) - p.bottom, `${m.id}: inside the tile, bottom`).toBeGreaterThanOrEqual(-1);
      expect(p.left - (m.tile.left + m.tile.padL), `${m.id}: inside the tile, left`).toBeGreaterThanOrEqual(-1);
      expect((m.tile.right - m.tile.padR) - p.right, `${m.id}: inside the tile, right`).toBeGreaterThanOrEqual(-1);
    }
    // None is cut.
    for (const p of m.parts) {
      expect(p.scrollWidth - p.clientWidth, `${m.id}: no part cut horizontally`).toBeLessThanOrEqual(1);
      expect(p.scrollHeight - p.clientHeight, `${m.id}: no part cut vertically`).toBeLessThanOrEqual(1);
    }
    // The chart is as wide as the tile, and the badge is not.
    const content = m.tile.clientWidth - m.tile.padL - m.tile.padR;
    expect(Math.abs(m.parts[3].width - content), `${m.id}: the chart is as wide as the tile`).toBeLessThanOrEqual(1);
    expect(m.parts[0].width, `${m.id}: the badge keeps its own width`).toBeLessThan(content - 1);
  }
};

test('issue1232 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before every
  // document load, so a JWT in the hash is adopted only against it.
  await page.addInitScript((state) => sessionStorage.setItem('aicrm_oidc_state', state), BOOT_STATE);

  // The stateful lists, mutated by the writes the keyboard sends.
  const dashboards = DASHBOARDS.map((d) => Object.assign({}, d));
  const items = ITEMS.map((i) => Object.assign({}, i));
  const meAuthorizations = [];
  // The hold: one path whose GETs the route parks until the test lets
  // them go, and the write that arms a hold on the dashboards list.
  let held = null;
  let holdListAfter = null;
  const pending = [];
  const flush = () => {
    held = null;
    const ps = pending.splice(0, pending.length);
    ps.forEach((f) => f());
  };

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      const auth = request.headers()['authorization'] || '';
      meAuthorizations.push(auth);
      if (auth === 'Bearer ' + ADMIN_JWT) return json(200, ADMIN_ME);
      if (auth === 'Bearer ' + USER_JWT) return json(200, USER_ME);
      return json(401, { detail: 'Not authenticated' });
    }

    if (method === 'GET' && url.pathname === '/api/dashboards') {
      const answer = () => json(200, dashboards);
      if (held === url.pathname) { pending.push(answer); return; }
      return answer();
    }
    if (method === 'GET' && url.pathname === '/api/dashboard-items') return json(200, items);
    if (method === 'GET' && url.pathname === '/api/dashboard-item-layouts') return json(200, []);

    const dataMatch = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)\/data$/);
    if (method === 'GET' && dataMatch) {
      const id = decodeURIComponent(dataMatch[1]);
      const answer = () => json(200, dataFor(id, url, items));
      if (held === url.pathname) { pending.push(answer); return; }
      return answer();
    }

    if (method === 'POST' && url.pathname === '/api/dashboards') {
      const body = JSON.parse(request.postData() || '{}');
      const name = (body && typeof body.name === 'string' && body.name.trim() !== '') ? body.name.trim() : 'Untitled';
      dashboards.push({ id: 'd-new', name, grid_columns: 12 });
      return json(200, { id: 'd-new', name });
    }
    const putDash = url.pathname.match(/^\/api\/dashboards\/([^/]+)$/);
    if (method === 'PUT' && putDash) {
      const id = decodeURIComponent(putDash[1]);
      const body = JSON.parse(request.postData() || '{}');
      const dash = dashboards.find((d) => d.id === id);
      if (dash && body && typeof body.name === 'string' && body.name.trim() !== '') {
        dash.name = body.name.trim();
      }
      // The rename's own reload of the list is the read the test holds.
      if (holdListAfter === 'rename') { held = '/api/dashboards'; holdListAfter = null; }
      return json(200, dash || { id });
    }
    const delDash = url.pathname.match(/^\/api\/dashboards\/([^/]+)$/);
    if (method === 'DELETE' && delDash) {
      const id = decodeURIComponent(delDash[1]);
      const at = dashboards.findIndex((d) => d.id === id);
      if (at !== -1) dashboards.splice(at, 1);
      return json(200, { id });
    }
    const delItem = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)$/);
    if (method === 'DELETE' && delItem) {
      const id = decodeURIComponent(delItem[1]);
      const at = items.findIndex((i) => i.id === id);
      if (at !== -1) items.splice(at, 1);
      // The removal's own reload of the list is the read the test holds.
      if (holdListAfter === 'remove') { held = '/api/dashboards'; holdListAfter = null; }
      return json(200, { id });
    }

    if (method === 'GET') return json(200, []);
    return json(200, {});
  });

  const settled = () => page.evaluate(() => document.querySelectorAll('[data-testid="chart-loading"]').length);
  const card = (id) => page.locator(`[data-testid="dashboard"][data-id="${id}"]`);
  const tile = (id) => page.locator(`[data-testid="dashboard-item"][data-id="${id}"]`);
  const paneBody = page.locator('#drilldown-body');
  const newBtn = page.locator('[data-testid="new-dashboard-btn"]');
  const preset = (p) => page.locator(`[data-testid="period-bar"] button[data-period="${p}"]`);
  const toast = page.locator('#toast');

  const pollMeasured = async (measure, message) => {
    let value = null;
    await expect.poll(async () => { value = await page.evaluate(measure); return value; }, message)
      .not.toBeNull();
    return value;
  };

  // ------------------------------------------------------------------
  // The admin pass, booted the production way.
  // ------------------------------------------------------------------
  await page.goto('/#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations, '/api/auth/me is answered for the sign-in')
    .toContain('Bearer ' + ADMIN_JWT);
  await expect(page.locator('#auth-status'), 'signed in as the admin')
    .toContainText('Signed in · admin');

  await expect(card('d-a'), 'the Alpha card renders').toBeVisible();
  await expect(card('d-b'), 'the Beta card renders').toBeVisible();
  await expect(card('d-c'), 'the Gamma card renders').toBeVisible();
  await expect(page.locator('[data-testid="dashboard-item"]'), 'the six tiles render').toHaveCount(6);
  await expect.poll(settled, 'every tile chart stands').toBe(0);

  // ------------------------------------------------------------------
  // The headline row and the arrange mode, at every width.
  // ------------------------------------------------------------------
  for (const vp of VIEWPORTS) {
    await page.setViewportSize(vp);
    await expect.poll(settled, `the tiles stand at ${vp.width}`).toBe(0);

    let heads = null;
    await expect.poll(async () => { heads = await page.evaluate(measureHeads); return heads; },
      `the heads stand at ${vp.width}`).not.toBeNull();
    assertHeads(heads);

    for (const dashId of ['d-a', 'd-b', 'd-c']) {
      // The mode starts from the header's button.
      await card(dashId).locator('[data-testid="arrange-tiles"]').click();
      let arranging = await pollMeasured(measureArranging, `the mode of ${dashId} stands`);

      // The distance from the row and the name's line hold with the bar
      // standing under the row.
      heads = await pollMeasured(measureHeads, `the heads stand with ${dashId} arranging`);
      assertHeads(heads);

      // At 1440, Gamma's average is steered as narrow as the mode lets
      // a tile go — its narrower step refused — and the same holds for
      // it.
      if (vp.width === 1440 && dashId === 'd-c') {
        const narrower = tile('c-2').locator('[data-step="width"][data-dir="narrower"]');
        await narrower.click();
        await expect(narrower, 'the tile is as narrow as it gets')
          .toHaveAttribute('aria-disabled', 'true');
        arranging = await pollMeasured(measureArranging, `Gamma's tiles stand at their widths`);
      }

      assertArranging(arranging);

      // The cancel puts the tiles back and the header's button stands
      // again, with the focus on it.
      await card(dashId).locator('[data-testid="arrange-cancel"]').click();
      await expect(card(dashId).locator('[data-testid="arrange-tiles"]'),
        `the mode of ${dashId} ends`).toBeVisible();
    }
  }

  // ------------------------------------------------------------------
  // Last 30 days: the empty answers each say their own sentence.
  // ------------------------------------------------------------------
  await preset('30d').click();
  await expect.poll(settled, 'the tiles stand on the 30-day window').toBe(0);

  await expect(tile('a-1').locator('[data-testid="chart-note"]'),
    'landed rows with none in the period')
    .toHaveText('No rows in this period.');
  await expect(tile('a-1').locator('[data-testid="chart-meta"]'),
    'the sentence stands over the caption').toHaveCount(1);

  await expect(tile('a-2').locator('[data-testid="chart-note"]'),
    'rows that hold no number')
    .toHaveText('No values to show.');
  await expect(tile('a-2').locator('[data-testid="chart-meta"]'),
    'the sentence stands over the caption').toHaveCount(1);

  await expect(tile('b-1').locator('[data-testid="chart-note"]'),
    'the answer on no window')
    .toHaveText('No rows to show.');

  await expect(tile('c-1').locator('[data-testid="chart-note"]'),
    'the empty sample')
    .toHaveText('No data in the sample.');
  await expect(tile('c-1').locator('[data-testid="chart-meta"]'),
    'the sample stands alone, no caption').toHaveCount(0);

  await expect(tile('a-3').locator('[data-testid="chart-kpi"]'), 'a sum of nothing is 0')
    .toHaveText('0');
  await expect(tile('c-2').locator('[data-testid="chart-kpi"]'), 'a mean of nothing stands as its dash')
    .toHaveText('\u2014');

  // The compare: the sum wears its badge, the mean wears none.
  const compare = page.locator('[data-testid="period-compare"]');
  await compare.check();
  await expect.poll(settled, 'the tiles re-read with the compare').toBe(0);
  await expect(tile('a-3').locator('[data-testid="chart-comparison"]'),
    'the sum wears its badge')
    .toHaveText('-1,000 (-100%) vs prior period');
  await expect(tile('c-2').locator('[data-testid="chart-comparison"]'),
    'no badge on a mean of no number').toHaveCount(0);
  await compare.uncheck();
  await expect.poll(settled, 'the tiles re-read without the compare').toBe(0);

  // The details of two of them say the same.
  await tile('a-1').locator('.wh-title').click();
  await expect(paneBody.locator('[data-testid="drilldown-empty"]'),
    'the details of a-1 say its sentence')
    .toHaveText('No rows in this period.');
  await page.locator('#drilldown-close').click();
  await expect(page.locator('#drilldown'), 'the pane closes').toBeHidden();

  await tile('a-2').locator('.wh-title').click();
  await expect(paneBody.locator('[data-testid="drilldown-empty"]'),
    'the details of a-2 say its sentence')
    .toHaveText('No values to show.');
  await page.locator('#drilldown-close').click();
  await expect(page.locator('#drilldown'), 'the pane closes').toBeHidden();

  // The details of a series without a figure — every entry a hole,
  // every entry null — say the same over their table of blanks.
  await tile('c-2').locator('.wh-title').click();
  await expect(paneBody.locator('[data-testid="drilldown-empty"]'),
    'the details of a series whose entries are all holes say their sentence')
    .toHaveText('No values to show.');
  await expect(paneBody.locator('[data-testid="drilldown-table"]'),
    'the table of blanks stands under the note').toBeVisible();
  await page.locator('#drilldown-close').click();
  await expect(page.locator('#drilldown'), 'the pane closes').toBeHidden();

  await tile('c-1').locator('.wh-title').click();
  await expect(paneBody.locator('[data-testid="drilldown-empty"]'),
    'the details of a series of nulls say the standing sentence')
    .toHaveText('No values to show.');
  await expect(paneBody.locator('[data-testid="drilldown-table"]'),
    'the table of blanks stands under the note').toBeVisible();
  await page.locator('#drilldown-close').click();
  await expect(page.locator('#drilldown'), 'the pane closes').toBeHidden();

  // ------------------------------------------------------------------
  // The keyboard while one tile's read is held back: create, rename and
  // delete a dashboard, the focus coming back at once, the first read
  // still out.
  // ------------------------------------------------------------------
  held = '/api/dashboard-items/a-3/data';

  await newBtn.click();
  const createForm = page.locator('[data-testid="dashboard-create-form"]');
  await expect(createForm, 'the create form opens').toBeVisible();
  await createForm.locator('[data-testid="dash-create-name"]').fill('Delta');
  await createForm.locator('[data-testid="dash-create-submit"]').click();
  await expect(toast, 'the create toasts').toHaveText('Dashboard created.');
  await expect(newBtn, 'the focus is on New dashboard').toBeFocused();
  // The grid stands and the focus came back while the held read is
  // still out: its tile keeps its loading bars.
  expect(await page.evaluate(() => document.querySelectorAll('#dashboards [data-testid="chart-loading"]').length),
    'the held read is still out')
    .toBeGreaterThanOrEqual(1);
  await expect(card('d-new'), 'the new dashboard stands').toBeVisible();

  await card('d-new').locator('[data-testid="rename-dashboard"]').click();
  const renameForm = page.locator('[data-testid="dashboard-rename-form"]');
  await expect(renameForm, 'the rename form opens').toBeVisible();
  await renameForm.locator('[data-testid="dash-rename-input"]').fill('Delta renamed');
  await renameForm.locator('[data-testid="dash-rename-save"]').click();
  await expect(toast, 'the rename toasts').toHaveText('Dashboard renamed.');
  await expect(card('d-new').locator('[data-testid="rename-dashboard"]'),
    'the focus is on the card\'s Rename').toBeFocused();
  await expect(card('d-new').locator('h3'), 'the card wears the new name')
    .toHaveText('Delta renamed');

  await card('d-new').locator('[data-testid="delete-dashboard"]').click();
  const deleteConfirm = page.locator('[data-testid="dashboard-delete-confirm"]');
  await expect(deleteConfirm, 'the delete confirmation opens').toBeVisible();
  await deleteConfirm.locator('[data-testid="dash-delete-confirm-btn"]').click();
  await expect(toast, 'the delete toasts').toHaveText('Dashboard deleted.');
  await expect(newBtn, 'the focus is on New dashboard again').toBeFocused();
  await expect(card('d-new'), 'the dashboard leaves the grid').toHaveCount(0);

  // ------------------------------------------------------------------
  // The same hold: a tile in the middle, the last tile and the only
  // tile, removed — the focus to the next title, the one before and the
  // link into the suggestions tool.
  // ------------------------------------------------------------------
  const removeTile = async (id, focusLocator, focusMessage) => {
    await tile(id).locator('.wh-title').click();
    await expect(paneBody.locator('[data-testid="drilldown-remove-tile"]'),
      `the pane of ${id} stands`).toBeVisible();
    await paneBody.locator('[data-testid="drilldown-remove-tile"]').click();
    const confirm = paneBody.locator('[data-testid="tile-remove-confirm"]');
    await expect(confirm, 'the removal confirmation opens').toBeVisible();
    await confirm.locator('[data-testid="tile-remove-confirm-btn"]').click();
    await expect(toast, 'the removal toasts').toHaveText('Tile removed.');
    await expect(page.locator('#drilldown'), 'the pane closes').toBeHidden();
    await expect(focusLocator, focusMessage).toBeFocused();
  };

  await removeTile('a-2', tile('a-3').locator('.wh-title'),
    'the focus is on the next tile\'s title');
  await removeTile('c-2', tile('c-1').locator('.wh-title'),
    'the focus is on the title of the one before');
  await removeTile('b-1', card('d-b').locator('[data-testid="dashboard-items-start"]'),
    'the focus is on the link into the suggestions tool');

  // Let the held read go and stand the tiles.
  flush();
  await expect.poll(settled, 'the held read has answered').toBe(0);

  // ------------------------------------------------------------------
  // The list held back after a rename: the user goes to Last 90 days,
  // and the focus is still there when the grid has been drawn again.
  // ------------------------------------------------------------------
  holdListAfter = 'rename';
  await card('d-a').locator('[data-testid="rename-dashboard"]').click();
  const renameDashA = page.locator('[data-testid="dashboard-rename-form"]');
  await expect(renameDashA, 'the rename form opens').toBeVisible();
  await renameDashA.locator('[data-testid="dash-rename-input"]').fill('Alpha renamed');
  await renameDashA.locator('[data-testid="dash-rename-save"]').click();
  await expect(toast, 'the rename toasts').toHaveText('Dashboard renamed.');
  // The reload's list read is held: the grid keeps the standing name.
  await expect(card('d-a').locator('h3'), 'the list read is still out')
    .toHaveText('Alpha');

  const p90 = preset('90d');
  await p90.click();
  await expect(p90, 'the focus is on Last 90 days').toBeFocused();

  flush();
  await expect(card('d-a').locator('h3'), 'the grid stands with the new name')
    .toHaveText('Alpha renamed');
  await expect(p90, 'the focus is still on Last 90 days').toBeFocused();

  // The same after a removal.
  await preset('30d').click();
  await expect.poll(settled, 'the tiles stand on the 30-day window again').toBe(0);
  holdListAfter = 'remove';
  await tile('a-1').locator('.wh-title').click();
  await expect(paneBody.locator('[data-testid="drilldown-empty"]'),
    'the pane of a-1 stands').toBeVisible();
  await paneBody.locator('[data-testid="drilldown-remove-tile"]').click();
  const confirmA1 = paneBody.locator('[data-testid="tile-remove-confirm"]');
  await expect(confirmA1, 'the removal confirmation opens').toBeVisible();
  await confirmA1.locator('[data-testid="tile-remove-confirm-btn"]').click();
  await expect(toast, 'the removal toasts').toHaveText('Tile removed.');
  // The reload's list read is held: the grid keeps the standing tile.
  await expect(tile('a-1'), 'the list read is still out').toHaveCount(1);

  await p90.click();
  await expect(p90, 'the focus is on Last 90 days').toBeFocused();

  flush();
  await expect(tile('a-1'), 'the tile leaves the redrawn grid').toHaveCount(0);
  await expect(p90, 'the focus is still on Last 90 days').toBeFocused();

  // ------------------------------------------------------------------
  // The non-admin (role 'user'), booted the production way on a full
  // reload: no admin control stands, and the page still renders.
  // ------------------------------------------------------------------
  // A fragment-only URL change is a same-document navigation and
  // Auth.init() would not re-run, so the hash is set first and the
  // document then reloads with it — a full load, the production way.
  await page.goto('/#access_token=' + encodeURIComponent(USER_JWT) + '&state=' + BOOT_STATE);
  await page.reload();
  await expect.poll(() => meAuthorizations, 'the non-admin sign-in reaches /api/auth/me')
    .toContain('Bearer ' + USER_JWT);
  await expect(page.locator('#auth-status'), 'signed in as the user')
    .toContainText('Signed in · user');

  await expect(newBtn, 'no New dashboard for the user').toHaveCount(0);
  await expect(page.locator('[data-testid="rename-dashboard"]'), 'no Rename for the user').toHaveCount(0);
  await expect(page.locator('[data-testid="delete-dashboard"]'), 'no Delete for the user').toHaveCount(0);
  await expect(page.locator('[data-testid="arrange-tiles"]'), 'no Arrange tiles for the user').toHaveCount(0);
  await expect(page.locator('[data-testid="dashboard"]'), 'the dashboards still render').toHaveCount(3);
  await expect(page.locator('[data-testid="dashboard-item"]'), 'the remaining tiles still render').toHaveCount(2);
  await expect.poll(settled, 'the tiles stand for the user').toBe(0);

  expect(pageErrors, 'no script error ran').toEqual([]);
});
