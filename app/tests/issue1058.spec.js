'use strict';

// Proof for issue #1058 — the line chart.  A line item's tile shows
// Charts.renderLine above its caption, and when no point has a value the
// tile shows the note "No values to show." above its caption instead,
// with no drawing.
//
// The drawing is an inline svg (data-testid "chart-svg") without a
// viewBox: its marks stand in percentages of the plot, so the chart
// fills the width it is given and nothing is scaled.  The value axis
// (data-testid "chart-y") stands on the left: one span per tick, the
// highest first, each centred on its own grid line; at most five ticks,
// evenly spaced, at a step of 1, 2, 2.5 or 5 times a power of ten,
// taking in zero and every value; whole values get whole ticks.  The
// points stand where their place in the series puts them — the first at
// the left edge of the plot, the last at the right edge — at their
// value's height, also below zero; neighbours are joined by a
// line.ch-line-mark in the accent colour, 2 px wide; a point whose
// value is null, missing or no number is a gap, with no dot and no line
// to it; a series of up to 12 points has a circle.wh-svg-dot on each
// point with a value, a longer one only where no line reaches the
// point.  The date labels (data-testid "chart-x") stand under the plot:
// the first starts at its point, the last ends at its point, and a
// series of five points or more, labels of at most 10 characters, also
// has its middle label centred under its point — unless the plot is too
// narrow for three.  Pointing anywhere in a point's column shows its
// label and its figure (an svg title); the drawing is role "img" and
// its accessible name says what it shows.  Figures have thousands
// separators, are whole from 1,000 up, and have at most two decimals
// below.  A label is put in as text, never as HTML.  The chart's text
// is 12 px at any width; the SVG is sized by its wrapper's definite
// height (height: 100%), so it renders non-zero in the tile.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, /api/auth/me answering for an admin and then for a user
// without the admin role, one dashboard with a line item per case —
// five days of 12, 40, no value, 0 and 25; the same five days in a tile
// the test makes 180 px wide; thirty days of 9,000 to 16,250, the
// fifteenth day at 12,500.75; counts of 2, 1 and 1; one point of -5; a
// label that holds <img src=x onerror=...>; no value at all — and each
// item's data.
//
// The test signs in through #access_token= in the URL, on the dashboard
// page, booted the production way — the pending-login state ca-boot
// stored first by an init script, /api/auth/config and /api/auth/me
// mocked for the signed-in user — at 1440x900 and at 390x844, and in
// order: the five days — the ticks 40, 30, 20, 10 and 0, each beside
// its grid line; four dots at their places and heights; two lines
// joining them; the labels 2026-11-01, 2026-11-03 and 2026-11-05 under
// their points, not touching; the five titles and the accessible name
// as the criteria name them.  The same five days in the 180 px tile —
// its text 12 px high, as in the full tile, and its middle label
// hidden.  The thirty days — the ticks from 20,000 to 0 in steps of
// 5,000, no dot, 29 lines, and the figures at 1,000 up standing whole
// in the titles and the accessible name, the 12,500.75 of the fifteenth
// day among them.  Every drawn axis takes in zero.  The counts — the
// ticks 2, 1 and 0.  The one
// point of -5 — the ticks 0, -2, -4 and -6, and one dot, centred in the
// chart area with its date label.  The hostile label shows as text and
// its handler never runs.  No value at all — the note, no drawing.
// The chart stands above its caption, nothing in a tile reaches out of
// it, and no page error is raised.  Then a user without the admin role,
// after a fresh sign-in (a full reload): the admin-only controls are
// absent while the page still renders.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts them only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1058-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca1058-user.eyJzdWIiOiJ1c2VyIn0.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const USER_ME = { authenticated: true, user: { id: 2, username: 'user', roles: ['user'] } };

const DASH_ID = 'dash-1058';
const XSS_LABEL = '<img src=x onerror=window.__x=1>';

const day = (i) => '2026-11-' + String(i).padStart(2, '0');

const FIVE = [
  { label: day(1), value: 12 },
  { label: day(2), value: 40 },
  { label: day(3), value: null },
  { label: day(4), value: 0 },
  { label: day(5), value: 25 },
];
// 9,000 to 16,250 in steps of 250: 30 points, every one a value; the
// fifteenth stands at 12,500.75, a figure at 1,000 up with a fraction.
const THIRTY = Array.from({ length: 30 }, (_, i) => ({
  label: day(i + 1),
  value: 9000 + i * 250 + (i === 14 ? 0.75 : 0),
}));
const COUNTS = [
  { label: 'Mon', value: 2 },
  { label: 'Tue', value: 1 },
  { label: 'Wed', value: 1 },
];
const NEGATIVE = [{ label: day(1), value: -5 }];
const XSS = [
  { label: XSS_LABEL, value: 3 },
  { label: 'ok', value: 5 },
];
const NONE = [
  { label: day(1), value: null },
  { label: day(2), value: null },
];

const ITEMS = [
  { id: 'item-1058-five', dashboard_id: DASH_ID, item_type: 'line', title: 'Five days', position: 1 },
  { id: 'item-1058-narrow', dashboard_id: DASH_ID, item_type: 'line', title: 'Five days narrow', position: 2 },
  { id: 'item-1058-thirty', dashboard_id: DASH_ID, item_type: 'line', title: 'Thirty days', position: 3 },
  { id: 'item-1058-counts', dashboard_id: DASH_ID, item_type: 'line', title: 'Counts', position: 4 },
  { id: 'item-1058-negative', dashboard_id: DASH_ID, item_type: 'line', title: 'Below zero', position: 5 },
  { id: 'item-1058-xss', dashboard_id: DASH_ID, item_type: 'line', title: 'Hostile label', position: 6 },
  { id: 'item-1058-none', dashboard_id: DASH_ID, item_type: 'line', title: 'No values', position: 7 },
];

const payload = (points) => ({
  item_type: 'line',
  dimension: 'day',
  measure: 'orders',
  aggregation: 'sum',
  sample_size: 60,
  series: points,
});

const DATA = {
  'item-1058-five': payload(FIVE),
  'item-1058-narrow': payload(FIVE),
  'item-1058-thirty': payload(THIRTY),
  'item-1058-counts': payload(COUNTS),
  'item-1058-negative': payload(NEGATIVE),
  'item-1058-xss': payload(XSS),
  'item-1058-none': payload(NONE),
};

const ARIA_FIVE =
  `From ${day(1)} to ${day(5)}: the highest is 40 (${day(2)}), the latest 25 (${day(5)}).`;
const ARIA_THIRTY =
  `From ${day(1)} to ${day(30)}: the highest is 16,250 (${day(30)}), the latest 16,250 (${day(30)}).`;
const TITLES_FIVE = [
  `${day(1)}: 12`,
  `${day(2)}: 40`,
  `${day(3)}: no value`,
  `${day(4)}: 0`,
  `${day(5)}: 25`,
];

test('issue1058 freeform', async ({ page }) => {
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

  let expectedToken = ADMIN_JWT;
  let meBody = ADMIN_ME;
  const meCalls = [];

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
      meCalls.push(auth);
      return auth === 'Bearer ' + expectedToken
        ? json(200, meBody)
        : json(401, { detail: 'Not authenticated' });
    }
    if (auth !== 'Bearer ' + expectedToken) return json(401, { detail: 'Not authenticated' });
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

  // A fresh sign-in is a full document load: a hash-only change would not
  // reload the page, so the second sign-in arrives at /index.html.
  let booted = false;
  const signIn = async (token, path) => {
    expectedToken = token;
    meBody = token === ADMIN_JWT ? ADMIN_ME : USER_ME;
    if (booted) await page.goto('/');
    booted = true;
    await page.goto(path + '#access_token=' + encodeURIComponent(token) + '&state=' + BOOT_STATE);
    await expect
      .poll(() => meCalls.includes('Bearer ' + token), '/api/auth/me is answered for the sign-in')
      .toBe(true);
  };

  const tile = (id) => page.locator(`[data-testid="dashboard-item"][data-id="${id}"]`);
  const near = (a, b) => Math.abs(a - b) <= 1;

  // ------------------------------------------------------------------
  // The five days: 12, 40, no value, 0 and 25.
  // ------------------------------------------------------------------
  const checkFive = async () => {
    const five = tile('item-1058-five');
    const svg = five.locator('[data-testid="chart-svg"]');
    await expect(svg, 'the five-days tile draws its chart').toHaveCount(1);
    expect(await svg.getAttribute('viewBox'), 'no viewBox: the marks stand in percentages').toBeNull();
    await expect(svg).toHaveAttribute('role', 'img');
    await expect(svg, 'the accessible name says what the chart shows').toHaveAttribute('aria-label', ARIA_FIVE);

    const g = await five.evaluate((el) => {
      const s = el.querySelector('[data-testid="chart-svg"]');
      const box = (r) => ({ l: r.left, t: r.top, r: r.right, b: r.bottom, width: r.width, height: r.height });
      const c = (el2) => box(el2.getBoundingClientRect());
      return {
        plot: c(s),
        ticks: [...el.querySelectorAll('[data-testid="chart-y"] .ch-y-tick')].map((t) => ({
          text: t.textContent, box: c(t),
        })),
        grids: [...s.querySelectorAll('line.ch-grid-line')].map((l) => c(l)),
        dots: [...s.querySelectorAll('circle.wh-svg-dot')].map((d) => c(d)),
        marks: [...s.querySelectorAll('line.ch-line-mark')].map((m) => c(m)),
        labs: [...el.querySelectorAll('[data-testid="chart-x"] .ch-x-lab')].map((t) => ({
          text: t.textContent, box: c(t),
        })),
        titles: [...s.querySelectorAll('title')].map((t) => t.textContent),
        svgBottom: s.getBoundingClientRect().bottom,
        metaTop: el.querySelector('[data-testid="chart-meta"]').getBoundingClientRect().top,
      };
    });

    // The value axis: the ticks, highest first, each centred on its own
    // grid line, standing on the left of the plot.
    expect(g.ticks.map((t) => t.text), 'the ticks, highest first').toEqual(['40', '30', '20', '10', '0']);
    expect(g.grids.length, 'a grid line per tick').toBe(5);
    for (let i = 0; i < g.ticks.length; i += 1) {
      const t = g.ticks[i];
      expect(
        near((t.box.t + t.box.b) / 2, g.grids[i].t),
        `the tick ${t.text} is centred on its grid line`
      ).toBe(true);
      expect(t.box.r < g.plot.l, `the tick ${t.text} stands on the left of the plot`).toBe(true);
    }

    // Four dots stand at their places and heights; the gap has none.
    expect(g.dots.length, 'a dot on each point with a value, the gap has none').toBe(4);
    const expDots = [
      [0, 0.7, `${day(1)} (12)`],
      [0.25, 0, `${day(2)} (40)`],
      [0.75, 1, `${day(4)} (0)`],
      [1, 0.375, `${day(5)} (25)`],
    ];
    for (let i = 0; i < g.dots.length; i += 1) {
      const d = g.dots[i];
      expect(
        near((d.l + d.r) / 2, g.plot.l + expDots[i][0] * g.plot.width) &&
          near((d.t + d.b) / 2, g.plot.t + expDots[i][1] * g.plot.height),
        `the dot of ${expDots[i][2]} stands at its place and height`
      ).toBe(true);
    }

    // Two lines join the valued neighbours, in the accent colour and 2 px wide.
    expect(g.marks.length, 'two lines join the valued neighbours').toBe(2);
    const stroke = await five.evaluate((el) => {
      const m = el.querySelector('line.ch-line-mark');
      const cs = getComputedStyle(m);
      return { stroke: cs.stroke, width: cs.strokeWidth };
    });
    expect(stroke.width, 'the line is 2 px wide').toBe('2px');
    expect(
      near(g.marks[0].l, g.plot.l) && near(g.marks[0].t, g.plot.t) &&
        near(g.marks[0].r, g.plot.l + 0.25 * g.plot.width) &&
        near(g.marks[0].b, g.plot.t + 0.7 * g.plot.height),
      'the first line joins 12 and 40'
    ).toBe(true);
    expect(
      near(g.marks[1].l, g.plot.l + 0.75 * g.plot.width) &&
        near(g.marks[1].t, g.plot.t + 0.375 * g.plot.height) &&
        near(g.marks[1].r, g.plot.l + g.plot.width) &&
        near(g.marks[1].b, g.plot.t + g.plot.height),
      'the second line joins 0 and 25'
    ).toBe(true);
    expect(stroke.stroke, 'the line is the accent colour').toBe('rgb(29, 78, 216)');

    // The labels under the plot: the first starts at its point, the last
    // ends at its point, the middle is centred under its point, and they
    // do not touch.
    expect(g.labs.map((l) => l.text), 'the labels under their points')
      .toEqual([day(1), day(3), day(5)]);
    expect(near(g.labs[0].box.l, g.plot.l), 'the first starts at its point').toBe(true);
    expect(
      near((g.labs[1].box.l + g.labs[1].box.r) / 2, g.plot.l + 0.5 * g.plot.width),
      'the middle is centred under its point'
    ).toBe(true);
    expect(near(g.labs[2].box.r, g.plot.l + g.plot.width), 'the last ends at its point').toBe(true);
    expect(g.labs[0].box.r <= g.labs[1].box.l + 1, 'the labels do not touch').toBe(true);
    expect(g.labs[1].box.r <= g.labs[2].box.l + 1, 'the labels do not touch').toBe(true);

    // Every figure can be read: the five titles of the point columns.
    expect(g.titles, 'the five titles of the point columns').toEqual(TITLES_FIVE);

    // The chart stands above its caption.
    expect(g.svgBottom <= g.metaTop, 'the chart stands above its caption').toBe(true);
  };

  // ------------------------------------------------------------------
  // The same five days in the tile the test makes 180 px wide: the text
  // is 12 px high, as in the full tile, and the middle label is hidden.
  // ------------------------------------------------------------------
  const checkNarrow = async () => {
    const n = await tile('item-1058-narrow').evaluate((el) => ({
      width: el.getBoundingClientRect().width,
      labs: [...el.querySelectorAll('[data-testid="chart-x"] .ch-x-lab')].map((s) => ({
        text: s.textContent,
        shown: s.getClientRects().length > 0,
      })),
    }));
    expect(n.width, 'the tile the test made 180 px wide').toBeLessThanOrEqual(180 + 1);
    const mid = n.labs.find((l) => l.text === day(3));
    expect(mid, 'the middle label is in the markup').toBeTruthy();
    expect(mid.shown, 'the middle label is hidden in the narrow tile').toBe(false);
    expect(
      n.labs.filter((l) => l.shown).map((l) => l.text),
      'the first and the last still stand'
    ).toEqual([day(1), day(5)]);
  };

  // ------------------------------------------------------------------
  // Thirty days of 9,000 to 16,250: the ticks from 20,000 to 0 in steps
  // of 5,000; no dot; 29 lines; the figures at 1,000 up stand whole,
  // with thousands separators, in the titles and the accessible name.
  // ------------------------------------------------------------------
  const checkThirty = async () => {
    const th = tile('item-1058-thirty');
    const ticks = th.locator('[data-testid="chart-y"] .ch-y-tick');
    expect(await ticks.allTextContents(), 'the ticks, 20,000 to 0 in steps of 5,000')
      .toEqual(['20,000', '15,000', '10,000', '5,000', '0']);
    await expect(th.locator('circle.wh-svg-dot'), 'no dot where a line reaches every point')
      .toHaveCount(0);
    await expect(th.locator('line.ch-line-mark'), '29 lines join the 30 points').toHaveCount(29);
    await expect(
      th.locator('[data-testid="chart-svg"]'),
      'the accessible name says what the chart shows'
    ).toHaveAttribute('aria-label', ARIA_THIRTY);
    expect(
      await th.evaluate((el) => {
        const t = el.querySelectorAll('[data-testid="chart-svg"] title');
        return [t[0].textContent, t[14].textContent, t[29].textContent];
      }),
      'the figures at 1,000 up stand whole, with thousands separators'
    ).toEqual([`${day(1)}: 9,000`, `${day(15)}: 12,501`, `${day(30)}: 16,250`]);
  };

  // ------------------------------------------------------------------
  // Counts of 2, 1 and 1: the ticks 2, 1 and 0.
  // ------------------------------------------------------------------
  const checkCounts = async () => {
    expect(
      await tile('item-1058-counts').locator('[data-testid="chart-y"] .ch-y-tick').allTextContents(),
      'the ticks of the counts'
    ).toEqual(['2', '1', '0']);
  };

  // ------------------------------------------------------------------
  // One point of -5: the ticks 0, -2, -4 and -6, one dot — centred in
  // the chart area with its date label.
  // ------------------------------------------------------------------
  const checkNegative = async () => {
    const neg = tile('item-1058-negative');
    expect(
      await neg.locator('[data-testid="chart-y"] .ch-y-tick').allTextContents(),
      'the ticks below zero'
    ).toEqual(['0', '-2', '-4', '-6']);
    const g = await neg.evaluate((el) => {
      const s = el.querySelector('[data-testid="chart-svg"]');
      const plot = s.getBoundingClientRect();
      const dot = el.querySelector('circle.wh-svg-dot').getBoundingClientRect();
      const lab = el.querySelector('[data-testid="chart-x"] .ch-x-lab');
      const l = lab.getBoundingClientRect();
      return {
        text: lab.textContent,
        shown: lab.getClientRects().length > 0,
        plotCx: plot.left + plot.width / 2,
        dotCx: (dot.left + dot.right) / 2,
        dotCy: (dot.top + dot.bottom) / 2,
        expectedCy: plot.top + (5 / 6) * plot.height,
        labCx: (l.left + l.right) / 2,
      };
    });
    expect(g.text, 'the lone point keeps its date label').toBe(day(1));
    expect(g.shown, 'the lone date label stands').toBe(true);
    expect(near(g.dotCx, g.plotCx), 'the lone point is centred in the chart area').toBe(true);
    expect(near(g.labCx, g.plotCx), 'its date label is centred under it').toBe(true);
    expect(near(g.dotCy, g.expectedCy), 'the point stands at -5 on the axis').toBe(true);
  };

  // ------------------------------------------------------------------
  // The label that holds <img src=x onerror=...> shows as text, and its
  // handler never runs.
  // ------------------------------------------------------------------
  const checkXss = async () => {
    const xss = tile('item-1058-xss');
    await expect(
      xss.locator('[data-testid="chart-x"] .ch-x-lab').first(),
      'the hostile label shows as text'
    ).toHaveText(XSS_LABEL);
    await expect(xss.locator('img'), 'no element is injected').toHaveCount(0);
    expect(await page.evaluate(() => window.__x), 'the handler never runs').toBeUndefined();
  };

  // ------------------------------------------------------------------
  // No value at all: the note, and no drawing.
  // ------------------------------------------------------------------
  const checkNone = async () => {
    const none = tile('item-1058-none');
    const note = none.locator('[data-testid="chart-note"]');
    await expect(note, 'the note for a series without values').toHaveCount(1);
    await expect(note).toHaveText('No values to show.');
    await expect(none.locator('svg'), 'no drawing at all').toHaveCount(0);
    const pos = await none.evaluate((el) => ({
      noteBottom: el.querySelector('[data-testid="chart-note"]').getBoundingClientRect().bottom,
      metaTop: el.querySelector('[data-testid="chart-meta"]').getBoundingClientRect().top,
    }));
    expect(pos.noteBottom <= pos.metaTop, 'the note stands above the caption').toBe(true);
  };

  // ------------------------------------------------------------------
  // The chart's text is 12 px at any width.
  // ------------------------------------------------------------------
  const checkFontSize = async () => {
    const sizes = await page.evaluate(() =>
      [...document.querySelectorAll(
        '[data-testid="chart-y"] .ch-y-tick, [data-testid="chart-x"] .ch-x-lab'
      )].map((el) => getComputedStyle(el).fontSize));
    expect(sizes.length, 'the axis and the date labels are on the page').toBeGreaterThan(0);
    expect(new Set(sizes), '12 px text at every width').toEqual(new Set(['12px']));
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

  // The tick range takes in zero and every value: every drawn axis
  // carries the 0 tick.
  const checkZeroTick = async () => {
    const lists = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="chart-y"]')]
        .map((y) => [...y.querySelectorAll('.ch-y-tick')].map((t) => t.textContent)));
    expect(lists.length, 'every drawn chart carries its value axis').toBeGreaterThan(0);
    lists.forEach((ticks, i) => {
      expect(ticks, `the tick range of chart ${i + 1} takes in zero`).toContain('0');
    });
  };

  const checkScenario = async () => {
    await checkFive();
    await checkNarrow();
    await checkThirty();
    await checkCounts();
    await checkNegative();
    await checkXss();
    await checkNone();
    await checkZeroTick();
    await checkFontSize();
    await checkOverflow();
  };

  // ------------------------------------------------------------------
  // An admin, at 1440x900.
  // ------------------------------------------------------------------
  await signIn(ADMIN_JWT, '/');
  await expect(page.locator('#auth-status'), 'signed in as the admin').toHaveText('Signed in · admin');
  await expect(page.locator('[data-testid="dashboard"]'), 'the dashboard renders').toHaveCount(1);
  await expect(page.locator('[data-testid="dashboard-item"]'), 'a tile per case').toHaveCount(7);
  await expect(page.locator('[data-testid="chart-svg"]'), 'a drawing for every item with a value')
    .toHaveCount(6);
  await expect(page.locator('[data-testid="chart-note"]'), 'the note for the valueless item')
    .toHaveCount(1);
  // The admin's per-tile control, whose absence the user's pass checks.
  await expect(
    page.locator('[data-testid="dashboard-item"] [data-action="edit-layout"]'),
    'the admin sees the per-tile layout control'
  ).toHaveCount(7);

  // The test makes the second five-days tile 180 px wide.
  await tile('item-1058-narrow').evaluate((el) => {
    el.style.maxWidth = '180px';
  });

  await checkScenario();

  // ------------------------------------------------------------------
  // The same dashboard at 390x844.
  // ------------------------------------------------------------------
  await page.setViewportSize({ width: 390, height: 844 });
  await checkScenario();

  // ------------------------------------------------------------------
  // A user without the admin role, after a fresh sign-in — a full
  // reload, booted the production way: the JWT in the URL hash answers
  // the tab's pending-login state, /api/auth/config and /api/auth/me
  // mocked for that user: the admin-only controls are absent while the
  // page still renders.
  // ------------------------------------------------------------------
  await signIn(USER_JWT, '/index.html');
  await expect(page.locator('#auth-status'), 'signed in as the user').toHaveText('Signed in · user');
  await expect(page.locator('[data-requires-role="admin"]'), 'the admin-only controls are absent')
    .toHaveCount(0);
  await expect(page.locator('[data-testid="dashboard"]'), 'the page still renders').toHaveCount(1);
  await expect(page.locator('[data-testid="dashboard-item"]'), 'every tile still renders').toHaveCount(7);
  await expect(page.locator('[data-testid="chart-svg"]'), 'every drawing still stands').toHaveCount(6);
  await expect(
    tile('item-1058-five').locator('[data-testid="chart-svg"]'),
    'the five-days chart still stands'
  ).toBeVisible();

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
