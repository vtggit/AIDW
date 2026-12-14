'use strict';

// Proof for issue #1059 — the bar chart.  The tile of a bar or pie item
// shows Charts.renderBars above its caption — its series, 8 rows and the
// answer's buckets_total — and does not repeat the tile's title.
//
// A row for each of the first 8 points, largest first: the name on the
// left, the bar, the figure on the right.  The names are the dt and the
// figures the dd of one dl; the bars are one inline svg
// (data-testid "chart-svg") beside the rows, without a viewBox, one rect
// (data-testid "chart-bar") per row, in the accent colour and centred on
// its row.  A bar's length is its figure's share of the range from the
// lowest value, or zero, to the highest, and every bar starts at the same
// zero: a value below zero runs to the left of it.  Pointing at a bar
// shows its name and its figure (an svg title).  The svg is hidden from
// assistive technology: the list beside it says the same.  When there are
// more categories than rows, a line under the chart
// (data-testid "chart-left") says how many: "and 49 more".  Figures stand
// with the line chart's thousands separators, right-aligned in the design
// system's font for figures; a name is put in as text, never as HTML.
// The name's column is as wide as the longest name needs, up to 45 % of
// the chart; a longer name is cut with an ellipsis and its title holds it
// in full.  A value that is null stands as 0: its row is kept, its figure
// reads 0, and its bar has no length at the shared zero.  The chart's
// text is 13 px at any width.
//
// The API is mocked through one page.route('**/api/**'): the auth config,
// an admin for /api/auth/me, one dashboard with a bar item per case — ten
// customers of 57, from 12,000 down to 3,000 in steps of 1,000, the first
// name over 100 characters; the same ten in a tile the test makes 180 px
// wide; 300, 75.5 and -100; a name that holds <img src=x onerror=...> and
// a value that is null — and each item's data.
//
// On the dashboard page, at 1440x900 and at 390x844: eight names and
// eight figures in that order, and "and 49 more"; the figures' last
// digits line up; each bar starts at the same place, is as long as its
// figure says, and stands beside its name and its figure, which it does
// not touch; the longest bar is more than a quarter of the tile's width.
// The first customer's name is cut, a short one is not, and its title and
// its bar's title hold it in full — the same in the 180 px tile.  The
// 300, 75.5 and -100 — the first two bars start where the third one ends,
// the third is a third as long as the first, and no line says that
// something is left out.  The hostile name shows as text and its handler
// never runs; the null value keeps its row, its figure 0 and its bar of
// no length.  The chart's text is 13 px high, as in the full tile.
// Nothing in a tile reaches out of it, and no page error is raised.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// A JWT-shaped token: the hash adopts it only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1059-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

const DASH_ID = 'dash-1059';
const XSS_LABEL = '<img src=x onerror=window.__x=1>';
const LONG_NAME = 'Gesamthandels- und Vertriebsgesellschaft für Bürotechnik mbH & Co. KG, Zweigniederlassung Süddeutschland, Geschäftsstelle Mannheim';

// Ten customers of 57, from 12,000 down to 3,000 in steps of 1,000; the
// first name has over 100 characters.
const TOP = [
  { label: LONG_NAME, value: 12000 },
  { label: 'Vaughan', value: 11000 },
  { label: 'Bertrand', value: 10000 },
  { label: 'Romeral', value: 9000 },
  { label: 'Henning', value: 8000 },
  { label: 'Kari', value: 7000 },
  { label: 'Yoshi', value: 6000 },
  { label: 'Marek', value: 5000 },
  { label: 'Anya', value: 4000 },
  { label: 'Sven', value: 3000 },
];
// 300, 75.5 and -100, in the order the read answers them — the chart
// orders them largest first.
const MIX = [
  { label: 'mid', value: 75.5 },
  { label: 'below', value: -100 },
  { label: 'top', value: 300 },
];
// A name that holds a handler, and a value that is null.
const XSS = [
  { label: XSS_LABEL, value: null },
  { label: 'ok', value: 5 },
];

const FIGS_TOP = ['12,000', '11,000', '10,000', '9,000', '8,000', '7,000', '6,000', '5,000'];

const ITEMS = [
  { id: 'item-1059-top', dashboard_id: DASH_ID, item_type: 'bar', title: 'Top customers', position: 1 },
  { id: 'item-1059-narrow', dashboard_id: DASH_ID, item_type: 'bar', title: 'Top customers, narrow', position: 2 },
  { id: 'item-1059-mix', dashboard_id: DASH_ID, item_type: 'bar', title: 'Mixed values', position: 3 },
  { id: 'item-1059-xss', dashboard_id: DASH_ID, item_type: 'bar', title: 'Hostile names', position: 4 },
];

const payload = (series, bucketsTotal) => ({
  item_type: 'bar',
  dimension: 'customer',
  measure: 'orders',
  aggregation: 'sum',
  sample_size: 60,
  truncated: bucketsTotal > series.length,
  buckets_total: bucketsTotal,
  series,
});

const DATA = {
  'item-1059-top': payload(TOP, 57),
  'item-1059-narrow': payload(TOP, 57),
  'item-1059-mix': payload(MIX, 3),
  'item-1059-xss': payload(XSS, 2),
};

test('issue1059 freeform', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push((err && err.message) || String(err)));

  await page.setViewportSize({ width: 1440, height: 900 });

  // The web fonts are aborted: the proof needs no external network.
  await page.route('**/fonts.googleapis.com/**', (route) => route.abort());
  await page.route('**/fonts.gstatic.com/**', (route) => route.abort());

  // The production boot: the tab's pending-login state is stored before
  // every document load, so the token in the hash is judged against it.
  await page.addInitScript((state) => {
    sessionStorage.setItem('aicrm_oidc_state', state);
  }, BOOT_STATE);

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const auth = request.headers()['authorization'] || null;
    // The glob also matches URLs that carry /api/ only in their query or
    // fragment; those are not API calls, so they keep going to the server.
    if (!url.pathname.startsWith('/api/')) {
      route.continue();
      return;
    }
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      return auth === 'Bearer ' + ADMIN_JWT
        ? json(200, ADMIN_ME)
        : json(401, { detail: 'Not authenticated' });
    }
    if (auth !== 'Bearer ' + ADMIN_JWT) return json(401, { detail: 'Not authenticated' });
    const dataMatch = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)\/data$/);
    if (dataMatch) {
      const id = decodeURIComponent(dataMatch[1]);
      return DATA[id] ? json(200, DATA[id]) : json(404, { detail: 'Not found' });
    }
    if (url.pathname === '/api/dashboards') {
      return json(200, [{ id: DASH_ID, name: 'Operations', grid_columns: 1 }]);
    }
    if (url.pathname === '/api/dashboard-items') return json(200, ITEMS);
    return json(200, []); // layouts, suggestions, pii flags, and any other read
  });

  await page.goto('/#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect(page.locator('#auth-status'), 'signed in as the admin').toHaveText('Signed in · admin');
  await expect(page.locator('[data-testid="dashboard"]'), 'the dashboard renders').toHaveCount(1);
  await expect(page.locator('[data-testid="dashboard-item"]'), 'a tile per case').toHaveCount(4);
  await expect(page.locator('[data-testid="chart-svg"]'), 'a drawing for every item').toHaveCount(4);

  const tile = (id) => page.locator(`[data-testid="dashboard-item"][data-id="${id}"]`);
  const chart = (id) => tile(id).locator('[data-testid="chart"]');
  const near = (a, b) => Math.abs(a - b) <= 1;

  // What one tile's chart holds: its rows, its bars and its caption, with
  // their boxes.
  const shapeOf = (id) => tile(id).evaluate((el) => {
    const box = (r) => ({ l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height });
    const c = (e2) => box(e2.getBoundingClientRect());
    const holder = el.querySelector('[data-testid="chart"]');
    return {
      tile: c(el),
      svg: c(holder.querySelector('[data-testid="chart-svg"]')),
      names: [...holder.querySelectorAll('dt')].map((d) => ({
        text: d.textContent,
        title: d.getAttribute('title'),
        box: c(d),
        clipped: d.scrollWidth - d.clientWidth,
      })),
      figs: [...holder.querySelectorAll('dd')].map((d) => ({
        text: d.textContent,
        box: c(d),
        align: getComputedStyle(d).textAlign,
        family: getComputedStyle(d).fontFamily,
      })),
      bars: [...holder.querySelectorAll('[data-testid="chart-bar"]')].map((b) => ({
        box: c(b),
        title: b.querySelector('title') ? b.querySelector('title').textContent : null,
      })),
      svgBottom: holder.querySelector('[data-testid="chart-svg"]').getBoundingClientRect().bottom,
      metaTop: holder.querySelector('[data-testid="chart-meta"]').getBoundingClientRect().top,
    };
  });

  // ------------------------------------------------------------------
  // Ten customers of 57: eight names and eight figures in that order, and
  // "and 49 more"; the bars start at the same zero, are as long as their
  // figures say, and stand beside their name and figure, which they do
  // not touch.
  // ------------------------------------------------------------------
  const checkTop = async () => {
    const c = chart('item-1059-top');
    const svg = c.locator('[data-testid="chart-svg"]');
    await expect(svg, 'the top customers draw their chart').toHaveCount(1);
    expect(await svg.getAttribute('viewBox'), 'no viewBox: the bars stand in percentages').toBeNull();
    await expect(svg, 'the drawing is hidden from assistive technology')
      .toHaveAttribute('aria-hidden', 'true');

    expect(await c.locator('dt').allTextContents(), 'eight names, largest first')
      .toEqual(TOP.slice(0, 8).map((p) => p.label));
    expect(await c.locator('dd').allTextContents(), 'eight figures, largest first')
      .toEqual(FIGS_TOP);
    await expect(c.locator('[data-testid="chart-left"]'), 'the line under the chart')
      .toHaveText('and 49 more');

    const g = await shapeOf('item-1059-top');
    // The figures' last digits line up: right-aligned, in the design
    // system's font for figures.
    const right = g.figs[0].box.r;
    g.figs.forEach((f, i) => {
      expect(near(f.box.r, right), `figure ${i + 1} lines up with the rest`).toBe(true);
      expect(f.align, `figure ${i + 1} is right-aligned`).toBe('right');
      expect(f.family, `figure ${i + 1} stands in the font for figures`)
        .toContain('IBM Plex Mono');
    });

    const vals = TOP.slice(0, 8).map((p) => p.value);
    const start = g.bars[0].box.l;
    g.bars.forEach((b, i) => {
      expect(near(b.box.l, start), `bar ${i + 1} starts at the same zero`).toBe(true);
      expect(near(b.box.w, (vals[i] / 12000) * g.svg.w), `bar ${i + 1} is as long as its figure says`).toBe(true);
      expect(
        near((b.box.t + b.box.b) / 2, (g.names[i].box.t + g.names[i].box.b) / 2),
        `bar ${i + 1} is centred on its row`
      ).toBe(true);
      expect(g.names[i].box.r < b.box.l, `bar ${i + 1} does not touch its name`).toBe(true);
      expect(g.figs[i].box.l > b.box.r, `bar ${i + 1} does not touch its figure`).toBe(true);
    });
    expect(g.bars[0].box.w > 0.25 * g.tile.w, 'the longest bar is more than a quarter of the tile')
      .toBe(true);

    // The first customer's name has over 100 characters: it is cut, a
    // short one is not, and its title and its bar's title hold it in full.
    expect(g.names[0].text.length, "the first customer's name has over 100 characters")
      .toBeGreaterThan(100);
    expect(g.names[0].clipped > 1, 'the long name is cut').toBe(true);
    expect(g.names[0].title, 'its title holds it in full').toBe(LONG_NAME);
    expect(g.bars[0].title, "its bar's title holds it in full").toBe(`${LONG_NAME}: 12,000`);
    g.names.slice(1).forEach((nm) => {
      expect(nm.clipped <= 1, `the short name ${nm.text} is not cut`).toBe(true);
    });

    expect(g.svgBottom <= g.metaTop, 'the chart stands above its caption').toBe(true);
  };

  // ------------------------------------------------------------------
  // The same ten in the tile the test makes 180 px wide: the long name is
  // cut, a short one is not, and the titles hold the long name in full.
  // ------------------------------------------------------------------
  const checkNarrow = async () => {
    const g = await shapeOf('item-1059-narrow');
    expect(g.tile.w, 'the tile the test made 180 px wide').toBeLessThanOrEqual(181);
    expect(g.names.map((nm) => nm.text), 'the same eight names, largest first')
      .toEqual(TOP.slice(0, 8).map((p) => p.label));
    expect(g.figs.map((f) => f.text), 'the same eight figures').toEqual(FIGS_TOP);
    expect(g.names[0].clipped > 1, 'the long name is cut').toBe(true);
    expect(g.names[0].title, 'its title holds it in full').toBe(LONG_NAME);
    expect(g.bars[0].title, "its bar's title holds it in full").toBe(`${LONG_NAME}: 12,000`);
    g.names.slice(1).forEach((nm) => {
      expect(nm.clipped <= 1, `the short name ${nm.text} is not cut`).toBe(true);
    });
  };

  // ------------------------------------------------------------------
  // 300, 75.5 and -100: the first two bars start where the third ends,
  // the third is a third as long as the first, and no line says that
  // something is left out.
  // ------------------------------------------------------------------
  const checkMix = async () => {
    const c = chart('item-1059-mix');
    expect(await c.locator('dt').allTextContents(), 'largest first').toEqual(['top', 'mid', 'below']);
    expect(await c.locator('dd').allTextContents()).toEqual(['300', '75.5', '-100']);
    await expect(c.locator('[data-testid="chart-left"]'),
      'no line says that something is left out').toHaveCount(0);
    const g = await shapeOf('item-1059-mix');
    expect(
      near(g.bars[2].box.r, g.bars[0].box.l) && near(g.bars[2].box.r, g.bars[1].box.l),
      'the first two bars start where the third one ends'
    ).toBe(true);
    expect(near(g.bars[2].box.w, g.bars[0].box.w / 3), 'the third is a third as long as the first')
      .toBe(true);
    expect(g.svgBottom <= g.metaTop, 'the chart stands above its caption').toBe(true);
  };

  // ------------------------------------------------------------------
  // The name that holds <img src=x onerror=...> shows as text, and its
  // handler never runs; the null value keeps its row, its figure 0 and
  // its bar of no length at the shared zero.
  // ------------------------------------------------------------------
  const checkXss = async () => {
    const t = tile('item-1059-xss');
    const c = chart('item-1059-xss');
    expect(await c.locator('dt').allTextContents(), 'the hostile name shows as text')
      .toEqual(['ok', XSS_LABEL]);
    expect(await c.locator('dd').allTextContents()).toEqual(['5', '0']);
    await expect(t.locator('img'), 'no element is injected').toHaveCount(0);
    expect(await page.evaluate(() => window.__x), 'the handler never runs').toBeUndefined();
    const g = await shapeOf('item-1059-xss');
    expect(g.bars[1].title, "the bar's title holds the name in full").toBe(`${XSS_LABEL}: 0`);
    expect(g.bars[1].box.w === 0, "the null value's bar has no length").toBe(true);
    expect(near(g.bars[1].box.l, g.svg.l), 'it stands at the shared zero').toBe(true);
    expect(g.svgBottom <= g.metaTop, 'the chart stands above its caption').toBe(true);
  };

  // ------------------------------------------------------------------
  // The chart's text is 13 px at any width — the names, the figures and
  // the line under the chart.
  // ------------------------------------------------------------------
  const checkFontSize = async () => {
    const sizes = await page.evaluate(() =>
      [...document.querySelectorAll(
        '[data-testid="chart"] dt, [data-testid="chart"] dd, [data-testid="chart-left"]'
      )].map((el) => getComputedStyle(el).fontSize));
    expect(sizes.length, 'the names, the figures and the line are on the page').toBeGreaterThan(0);
    expect(new Set(sizes), '13 px text at every width').toEqual(new Set(['13px']));
  };

  // ------------------------------------------------------------------
  // The chart does not repeat the tile's title.
  // ------------------------------------------------------------------
  const checkTitle = async () => {
    for (const it of ITEMS) {
      const text = (await chart(it.id).textContent()) || '';
      expect(text, `the chart of ${it.title} does not repeat the tile's title`)
        .not.toContain(it.title);
    }
  };

  // ------------------------------------------------------------------
  // Nothing in a tile reaches out of it.
  // ------------------------------------------------------------------
  const checkOverflow = async () => {
    const bad = await page.evaluate(() => {
      const out = [];
      for (const t of document.querySelectorAll('[data-testid="dashboard-item"]')) {
        const box = t.getBoundingClientRect();
        for (const el of t.querySelectorAll('*')) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.left < box.left - 1 || r.right > box.right + 1 ||
              r.top < box.top - 1 || r.bottom > box.bottom + 1) {
            const cls = typeof el.className === 'string' ? el.className : el.className.baseVal || '';
            out.push(el.tagName.toLowerCase() + (cls ? '.' + String(cls).trim().split(/\s+/)[0] : ''));
          }
        }
      }
      return out;
    });
    expect(bad, 'nothing in a tile reaches out of it').toEqual([]);
  };

  const checkScenario = async () => {
    await checkTop();
    await checkNarrow();
    await checkMix();
    await checkXss();
    await checkFontSize();
    await checkTitle();
    await checkOverflow();
  };

  // The test makes the second tile 180 px wide.
  await tile('item-1059-narrow').evaluate((el) => {
    el.style.maxWidth = '180px';
  });

  await checkScenario();

  // ------------------------------------------------------------------
  // The same dashboard at 390x844.
  // ------------------------------------------------------------------
  await page.setViewportSize({ width: 390, height: 844 });
  await checkScenario();

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
