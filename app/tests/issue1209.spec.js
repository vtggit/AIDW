'use strict';

// Proof for issue #1209 — the Datasets Studio tool: GET /datasets/overview
// shown as a list and a detail pane, with filter chips and a search
// narrowing the cached answer, and the pane of the chosen dataset.
//
// One test, signed in as a user without the admin role (the token in
// the URL hash, the boot state stored first, /api/auth/config and
// /api/auth/me mocked for that user).  The overview mock keeps each
// read open until the test answers it, so the skeleton, the rows
// staying on a re-read, an overtaken answer and a failed read are all
// observable.  The fixture uses the overview contract: a bare array
// with id, name, source_id, source_name, fields, rows, last_load
// ({status, finished_at, capped, error_detail}), pipelines ({id, name,
// is_enabled}) and tiles ({id, name, dashboard_name}), the names of
// DatasetOverview in backend/app/models/datasets.py.

const { test, expect } = require('@playwright/test');

const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const VIEWER_ME = { authenticated: true, user: { id: 9, username: 'user', roles: ['user'] } };
const VIEWER_TOKEN = 'issue1209-viewer-token';

const HOSTILE_NAME = '<img src=x onerror=window.__xss=1>';
const HOSTILE_REASON = 'Could not read https://erp.example.invalid/a-very-long-address-segment/that-keeps-going/0123456789/abcdefghijklmnopqrstuvwxyz/0123456789/abcdefghijklmnopqrstuvwxyz from ERP Core';
const HOSTILE_TILE = '<b>Failed</b> tile';

function genericDataset(i) {
  const mod = i % 3;
  const lastLoad = mod === 0
    ? null
    : mod === 1
      ? { status: 'succeeded', capped: false, finished_at: '2026-12-17T10:00:00Z', error_detail: null }
      : { status: 'failed', capped: false, finished_at: '2026-12-17T09:00:00Z', error_detail: 'Generic failure ' + i };
  return {
    id: 'ds-' + i,
    name: 'Dataset ' + i,
    source_id: i % 2 ? 'src-a' : 'src-b',
    source_name: i % 2 ? 'Source A' : 'Source B',
    fields: i * 2,
    rows: i * 1000,
    last_load: lastLoad,
    pipelines: [{ id: 'pipe-' + i, name: 'Pipeline ' + i, is_enabled: true }],
    tiles: [{ id: 'tile-' + i, name: 'Tile ' + i, dashboard_name: 'Dashboard ' + i }],
  };
}

const MAIN = [
  {
    id: 'ds-orders',
    name: 'Orders',
    source_id: 'src-erp',
    source_name: 'ERP',
    fields: 62,
    rows: 44587,
    last_load: { status: 'succeeded', capped: true, finished_at: '2026-12-18T03:00:00Z', error_detail: null },
    pipelines: [{ id: 'pipe-orders', name: 'Orders load', is_enabled: true }],
    tiles: [{ id: 'tile-orders', name: 'Orders overview', dashboard_name: 'Sales' }],
  },
  {
    id: 'ds-failed-1',
    name: HOSTILE_NAME,
    source_id: 'src-erp',
    source_name: 'ERP Core',
    fields: 12,
    rows: 1,
    last_load: { status: 'failed', capped: false, finished_at: '2026-12-18T02:00:00Z', error_detail: HOSTILE_REASON },
    pipelines: [
      { id: 'pipe-failed', name: 'ERP failed load', is_enabled: false },
      { id: 'pipe-failed-2', name: 'ERP backup load', is_enabled: true },
    ],
    tiles: [{ id: 'tile/a b', name: HOSTILE_TILE, dashboard_name: null }],
  },
  {
    id: 'ds-quiet',
    name: 'Quiet dataset',
    source_id: null,
    source_name: null,
    fields: 0,
    rows: 0,
    last_load: null,
    pipelines: [],
    tiles: [],
  },
  ...Array.from({ length: 32 }, (_, k) => genericDataset(k + 1)),
];

const UPDATED = JSON.parse(JSON.stringify(MAIN));
UPDATED[1].last_load.finished_at = '2026-12-19T04:30:00Z';

const FRESH = JSON.parse(JSON.stringify(UPDATED));
FRESH[0].rows = 44588;

const STALE = [{
  id: 'ds-stale',
  name: 'Stale dataset',
  source_id: null,
  source_name: null,
  fields: 1,
  rows: 1,
  last_load: null,
  pipelines: [],
  tiles: [],
}];

function expectedRows(data) {
  return data.map((d) => {
    const rows = d.rows === 1 ? '1 row' : d.rows.toLocaleString('en-US') + ' rows';
    const stamp = d.last_load ? d.last_load.finished_at.replace('T', ' ').slice(0, 16) + ' UTC' : '';
    const load = !d.last_load
      ? 'Not loaded yet'
      : d.last_load.status === 'failed'
        ? 'Last load failed ' + stamp
        : 'Loaded ' + stamp + (d.last_load.capped ? ', more rows to load' : '');
    return { id: d.id, name: d.name, rows, source: d.source_name ?? 'No source', load };
  });
}

test('issue1209 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err && err.message ? err.message : String(err)));

  const meAuthorizations = [];
  let overviewCalls = 0;
  const pendingOverview = [];

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = request.url();
    if (url.includes('/api/auth/config')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(AUTH_CONFIG) });
    }
    if (url.includes('/api/auth/me')) {
      meAuthorizations.push(request.headers()['authorization'] || null);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(VIEWER_ME) });
    }
    if (url.includes('/api/datasets/overview')) {
      overviewCalls += 1;
      const answer = await new Promise((resolve) => { pendingOverview.push(resolve); });
      return route.fulfill({
        status: answer.status || 200,
        contentType: 'application/json',
        body: JSON.stringify(answer.body),
      });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });

  async function waitForPending(count) {
    await expect.poll(() => pendingOverview.filter(Boolean).length).toBe(count);
  }
  function answerAt(index, body, status = 200) {
    const resolve = pendingOverview[index];
    if (!resolve) throw new Error('no pending overview read at index ' + index);
    pendingOverview[index] = null;
    resolve({ status, body });
  }
  function answerNext(body, status = 200) {
    answerAt(pendingOverview.findIndex(Boolean), body, status);
  }
  async function openTool(panel) {
    const before = overviewCalls;
    await page.click('[data-testid="nav-' + panel + '"]');
    if (panel === 'datasets') {
      await expect.poll(() => overviewCalls).toBe(before + 1);
    } else {
      await expect(page.locator('.aidw-page-title')).toHaveText('Studio \u00b7 ' + panelLabel(panel));
    }
  }
  function panelLabel(panel) {
    return { sources: 'Data sources', datasets: 'Datasets' }[panel] || panel;
  }
  async function readRows() {
    return page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="dataset-row"]')).map((row) => ({
      id: row.dataset.id,
      name: row.querySelector('[data-testid="dataset-row-name"]').textContent,
      rows: row.querySelector('[data-testid="dataset-row-rows"]').textContent,
      source: row.querySelector('[data-testid="dataset-row-source"]').textContent,
      load: row.querySelector('[data-testid="dataset-row-load"]').textContent,
    })));
  }
  async function expectNoHorizontalScroll() {
    const m = await page.evaluate(() => {
      const doc = document.documentElement;
      const list = document.querySelector('[data-testid="datasets"]');
      const detail = document.querySelector('[data-testid="dataset-detail"]');
      return {
        scrollX: window.scrollX,
        doc: doc.scrollWidth - doc.clientWidth,
        body: document.body.scrollWidth - document.body.clientWidth,
        list: list ? list.scrollWidth - list.clientWidth : 0,
        pane: detail ? detail.scrollWidth - detail.clientWidth : 0,
      };
    });
    expect(m.scrollX).toBe(0);
    expect(m.doc).toBeLessThanOrEqual(0);
    expect(m.body).toBeLessThanOrEqual(0);
    expect(m.list).toBeLessThanOrEqual(0);
    expect(m.pane).toBeLessThanOrEqual(0);
  }
  async function expectPageDoesNotScroll() {
    const m = await page.evaluate(() => {
      const region = document.querySelector('[data-testid="main-content"]');
      return {
        doc: document.scrollingElement.scrollHeight - document.scrollingElement.clientHeight,
        body: document.body.scrollHeight - document.body.clientHeight,
        win: window.scrollY,
        region: region ? region.scrollHeight - region.clientHeight : 0,
      };
    });
    expect(m.doc).toBeLessThanOrEqual(0);
    expect(m.body).toBeLessThanOrEqual(0);
    expect(m.win).toBe(0);
    expect(m.region).toBeLessThanOrEqual(0);
  }

  // ------------------------------------------------------------------
  // Boot, production way, as a user without the admin role.
  // ------------------------------------------------------------------
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));
  await page.goto('/studio.html#access_token=' + VIEWER_TOKEN + '&state=ca-boot');
  await expect(page.locator('#auth-status')).toContainText('Signed in \u00b7 user');
  await expect.poll(() => meAuthorizations).toContain('Bearer ' + VIEWER_TOKEN);
  await expect(page.locator('.aidw-nav-item[data-nav-panel="feedkeys"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="nav-datasets"]')).toHaveAttribute('href', 'studio.html?panel=datasets');

  const navLabels = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid="sidebar-nav"] > a')).map((a) => a.textContent.trim()));
  expect(navLabels.slice(0, 4)).toEqual(['Dashboards', 'Data sources', 'Datasets', 'Suggestions']);

  const placement = await page.evaluate(() => {
    const panels = Array.from(document.querySelectorAll('section.wh-panel[data-panel]'))
      .map((el) => el.getAttribute('data-panel'));
    return {
      suggestions: panels.indexOf('suggestions'),
      datasets: panels.indexOf('datasets'),
      ingestion: panels.indexOf('ingestion'),
      sheet: Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
        .some((l) => l.getAttribute('href') === 'css/datasets.css'),
      script: Array.from(document.querySelectorAll('script[src]'))
        .some((s) => s.getAttribute('src') === 'js/datasets.js'),
    };
  });
  expect(placement.suggestions).toBeGreaterThanOrEqual(0);
  expect(placement.datasets).toBeGreaterThan(placement.suggestions);
  expect(placement.ingestion).toBeGreaterThan(placement.datasets);
  expect(placement.sheet).toBe(true);
  expect(placement.script).toBe(true);

  // Data sources is shown first: no overview read yet, Datasets hidden.
  await expect(page.locator('.aidw-page-title')).toHaveText('Studio \u00b7 Data sources');
  await expect(page.locator('section.wh-panel[data-panel="datasets"]')).toHaveAttribute('hidden');
  expect(overviewCalls).toBe(0);

  // Top bar shape, before any answer.
  await expect(page.locator('[data-testid="datasets-count"]')).toHaveAttribute('role', 'status');
  await expect(page.locator('[data-testid="datasets-count"]')).toHaveClass(/badge wh-count/);
  await expect(page.locator('[data-testid="datasets-search"]')).toHaveAttribute('aria-label', 'Find a dataset');
  for (const chip of ['datasets-all', 'datasets-failed', 'datasets-not-loaded']) {
    await expect(page.locator('[data-testid="' + chip + '"]')).toHaveClass(/wh-filter-chip/);
    await expect(page.locator('[data-testid="' + chip + '"] .wh-filter-count')).toBeAttached();
  }

  // ------------------------------------------------------------------
  // One read when the tool comes into view: skeleton, then the rows.
  // ------------------------------------------------------------------
  await openTool('datasets');
  await expect(page.locator('.aidw-page-title')).toHaveText('Studio \u00b7 Datasets');
  await expect(page.locator('[data-testid="datasets"]')).toHaveAttribute('aria-busy', 'true');
  const skeleton = page.locator('[data-testid="datasets-loading"]');
  await expect(skeleton).toBeVisible();
  await expect(skeleton).toHaveClass(/wh-skel-list/);
  await expect(skeleton).toHaveAttribute('aria-hidden', 'true');
  await expect(skeleton.locator('.wh-skel')).toHaveCount(3);
  expect((await skeleton.textContent()) ?? '').toBe('');
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="dataset-prompt"]')).toBeVisible();

  answerNext(MAIN);
  await expect(page.locator('[data-testid="datasets"]')).not.toHaveAttribute('aria-busy');
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(35);
  expect(await readRows()).toEqual(expectedRows(MAIN));
  await expect(page.locator('[data-testid="datasets-count"]')).toHaveText('35');
  await expect(page.locator('[data-testid="datasets-all"] .wh-filter-count')).toHaveText('35');
  await expect(page.locator('[data-testid="datasets-failed"] .wh-filter-count')).toHaveText('12');
  await expect(page.locator('[data-testid="datasets-not-loaded"] .wh-filter-count')).toHaveText('11');
  await expect(page.locator('[data-testid="datasets-all"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-testid="datasets-failed"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-testid="datasets-not-loaded"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-testid="dataset-prompt"]')).toHaveText(
    'Select a dataset to see its last load, what loads it and what shows it.');
  expect(overviewCalls).toBe(1);

  // The failed row's load reads in the risk colour; no hostile markup ran.
  const failedLoad = page.locator('[data-testid="dataset-row"][data-id="ds-failed-1"] [data-testid="dataset-row-load"]');
  const failedColor = await failedLoad.evaluate((el) => getComputedStyle(el).color);
  const riskColor = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--color-risk').trim());
  const riskRgb = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--color-risk)';
    document.body.appendChild(probe);
    const rgb = getComputedStyle(probe).color;
    probe.remove();
    return rgb;
  });
  expect(failedColor).toBe(riskRgb);
  const loadedColor = await page
    .locator('[data-testid="dataset-row"][data-id="ds-orders"] [data-testid="dataset-row-load"]')
    .evaluate((el) => getComputedStyle(el).color);
  expect(loadedColor).not.toBe(riskRgb);
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  await expect(page.locator('[data-testid="dataset-row"][data-id="ds-failed-1"] img')).toHaveCount(0);
  expect(riskColor).toBeTruthy();

  // Desktop fit: no sideways scroll anywhere, no page scroll, the
  // list is 42% of the split, and the last row can be reached.
  await expectNoHorizontalScroll();
  await expectPageDoesNotScroll();
  const ratio = await page.evaluate(() => {
    const split = document.querySelector('[data-testid="datasets"]').parentElement.getBoundingClientRect();
    const list = document.querySelector('[data-testid="datasets"]').getBoundingClientRect();
    return list.width / split.width;
  });
  expect(Math.abs(ratio - 0.42)).toBeLessThan(0.06);
  await page.evaluate(() => {
    const list = document.querySelector('[data-testid="datasets"]');
    list.scrollTop = list.scrollHeight;
  });
  const lastInView = await page.evaluate(() => {
    const list = document.querySelector('[data-testid="datasets"]').getBoundingClientRect();
    const last = document.querySelectorAll('[data-testid="dataset-row"]');
    const r = last[last.length - 1].getBoundingClientRect();
    return r.top >= list.top - 1 && r.bottom <= list.bottom + 1;
  });
  expect(lastInView).toBe(true);

  // ------------------------------------------------------------------
  // Chips, the search with two words, both together, nothing fits.
  // ------------------------------------------------------------------
  await page.click('[data-testid="datasets-failed"]');
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(12);
  await expect(page.locator('[data-testid="datasets-count"]')).toHaveText('12 of 35');
  await expect(page.locator('[data-testid="datasets-failed"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-testid="datasets-all"] .wh-filter-count')).toHaveText('35');
  await expect(page.locator('[data-testid="datasets-failed"] .wh-filter-count')).toHaveText('12');

  await page.click('[data-testid="datasets-not-loaded"]');
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(11);
  await expect(page.locator('[data-testid="datasets-count"]')).toHaveText('11 of 35');

  await page.click('[data-testid="datasets-all"]');
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(35);
  await expect(page.locator('[data-testid="datasets-count"]')).toHaveText('35');

  await page.fill('[data-testid="datasets-search"]', 'ORDERS erp');
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveAttribute('data-id', 'ds-orders');
  await expect(page.locator('[data-testid="datasets-count"]')).toHaveText('1 of 35');

  await page.fill('[data-testid="datasets-search"]', '');
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(35);

  await page.click('[data-testid="datasets-failed"]');
  await page.fill('[data-testid="datasets-search"]', 'erp');
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveAttribute('data-id', 'ds-failed-1');
  await expect(page.locator('[data-testid="datasets-count"]')).toHaveText('1 of 35');

  await page.click('[data-testid="datasets-all"]');
  await page.fill('[data-testid="datasets-search"]', 'zzzz no-such-word');
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="datasets-count"]')).toHaveText('0 of 35');
  await expect(page.locator('[data-testid="datasets-none-fit"]')).toBeVisible();
  await expect(page.locator('[data-testid="datasets-none-fit"]')).toContainText('No dataset fits');
  await expect(page.locator('[data-testid="datasets-show-all"]')).toHaveText('Show all datasets');
  await page.click('[data-testid="datasets-show-all"]');
  await expect(page.locator('[data-testid="datasets-all"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-testid="datasets-search"]')).toHaveValue('');
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(35);
  expect(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-testid'))).toBe('datasets-search');

  // ------------------------------------------------------------------
  // The pane of a failed dataset, then by the keyboard one with nothing.
  // ------------------------------------------------------------------
  await page.click('[data-testid="dataset-row"][data-id="ds-failed-1"]');
  await expect(page.locator('[data-testid="dataset-row"][data-id="ds-failed-1"]')).toHaveAttribute('aria-current', 'true');
  await expect(page.locator('[data-testid="dataset-row"][aria-current="true"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="dataset-name"]')).toHaveText(HOSTILE_NAME);
  await expect(page.locator('[data-testid="dataset-holds"]')).toHaveText('ERP Core \u00b7 12 fields \u00b7 1 row');
  await expect(page.locator('[data-testid="dataset-load"]')).toHaveText('Last load failed 2026-12-18 02:00 UTC');
  expect(await page.locator('[data-testid="dataset-load"]').evaluate((el) => getComputedStyle(el).color)).toBe(riskRgb);
  await expect(page.locator('[data-testid="dataset-reason"]')).toHaveText(HOSTILE_REASON);
  await expect(page.locator('[data-testid="dataset-detail"] img')).toHaveCount(0);
  const pipelineItems = page.locator('[data-testid="dataset-pipelines"] li');
  await expect(pipelineItems).toHaveCount(2);
  await expect(pipelineItems.nth(0)).toContainText('ERP failed load');
  await expect(pipelineItems.nth(0)).toContainText('switched off');
  await expect(pipelineItems.nth(1)).toContainText('ERP backup load');
  await expect(pipelineItems.nth(1)).not.toContainText('switched off');
  const tileLink = page.locator('[data-testid="dataset-tiles"] a');
  await expect(tileLink).toHaveCount(1);
  await expect(tileLink).toHaveAttribute('href', 'index.html?item=tile%2Fa%20b');
  await expect(tileLink).toHaveText(HOSTILE_TILE);
  await expect(page.locator('[data-testid="dataset-tiles"] li')).toContainText('on no dashboard');
  await expect(page.locator('[data-testid="dataset-open-ingestion"]')).toHaveAttribute('href', 'studio.html?panel=ingestion');
  await expect(page.locator('[data-testid="dataset-open-ingestion"]')).toHaveText('Open Ingestion');

  // At every width from 390 to 1700 px both lists stay inside the pane:
  // side by side only where each has 17rem, and never in its padding.
  const sticking = [];
  for (let width = 390; width <= 1700; width += 4) {
    await page.setViewportSize({ width, height: 900 });
    const over = await page.evaluate(() => {
      const pane = document.querySelector('[data-testid="dataset-detail"]');
      const style = getComputedStyle(pane);
      const inner = pane.getBoundingClientRect().right
        - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
      const ends = ['dataset-pipelines', 'dataset-tiles'].map((testid) =>
        pane.querySelector('[data-testid="' + testid + '"]').getBoundingClientRect().right);
      return Math.max(...ends) - inner;
    });
    if (over > 0.5) sticking.push(width);
  }
  expect(sticking, 'widths at which a list sticks out of the pane').toEqual([]);
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.locator('[data-testid="dataset-row"][data-id="ds-quiet"]').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-testid="dataset-row"][data-id="ds-quiet"]')).toHaveAttribute('aria-current', 'true');
  await expect(page.locator('[data-testid="dataset-row"][aria-current="true"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="dataset-name"]')).toHaveText('Quiet dataset');
  await expect(page.locator('[data-testid="dataset-holds"]')).toHaveText('No source \u00b7 0 fields \u00b7 0 rows');
  await expect(page.locator('[data-testid="dataset-load"]')).toHaveText('Not loaded yet');
  await expect(page.locator('[data-testid="dataset-reason"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="dataset-pipelines"] li')).toHaveCount(0);
  await expect(page.locator('[data-testid="dataset-tiles"] li')).toHaveCount(0);
  await expect(page.locator('[data-testid="dataset-detail"]')).toContainText('No pipeline loads it.');
  await expect(page.locator('[data-testid="dataset-detail"]')).toContainText('No tile shows it.');

  // Filtering that hides the selected row leaves the pane alone.
  await page.fill('[data-testid="datasets-search"]', 'orders');
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="dataset-name"]')).toHaveText('Quiet dataset');
  await page.fill('[data-testid="datasets-search"]', '');
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(35);

  // ------------------------------------------------------------------
  // Narrow screen, with the failed dataset chosen.
  // ------------------------------------------------------------------
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await waitForPending(1);
  answerNext(MAIN);
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(35);
  await page.click('[data-testid="dataset-row"][data-id="ds-failed-1"]');
  await expect(page.locator('[data-testid="dataset-reason"]')).toHaveText(HOSTILE_REASON);
  await expectNoHorizontalScroll();
  const listHeight = await page.evaluate(() => document.querySelector('[data-testid="datasets"]').getBoundingClientRect().height);
  expect(listHeight).toBeLessThanOrEqual(0.36 * 844 + 2);
  const loadBox = await page.locator('[data-testid="dataset-load"]').boundingBox();
  expect(loadBox).not.toBeNull();
  expect(loadBox.y).toBeGreaterThanOrEqual(0);
  expect(loadBox.y + loadBox.height).toBeLessThanOrEqual(844);

  // ------------------------------------------------------------------
  // A second visit: rows stay while it reads, the choice stays, and
  // the pane is up to date.
  // ------------------------------------------------------------------
  await page.setViewportSize({ width: 1440, height: 900 });
  await openTool('sources');
  await openTool('datasets');
  await expect(page.locator('[data-testid="datasets"]')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('[data-testid="datasets-loading"]')).toHaveCount(0);
  expect(await readRows()).toEqual(expectedRows(MAIN));
  await expect(page.locator('[data-testid="dataset-row"][data-id="ds-failed-1"]')).toHaveAttribute('aria-current', 'true');
  await expect(page.locator('[data-testid="dataset-load"]')).toHaveText('Last load failed 2026-12-18 02:00 UTC');
  expect(await page.locator('[data-testid="dataset-load"]').evaluate((el) => getComputedStyle(el).color)).toBe(riskRgb);
  answerNext(UPDATED);
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(35);
  await expect.poll(readRows).toEqual(expectedRows(UPDATED));
  await expect(page.locator('[data-testid="dataset-row"][data-id="ds-failed-1"]')).toHaveAttribute('aria-current', 'true');
  await expect(page.locator('[data-testid="dataset-load"]')).toHaveText('Last load failed 2026-12-19 04:30 UTC');

  // ------------------------------------------------------------------
  // An overtaken answer changes nothing.
  // ------------------------------------------------------------------
  await openTool('sources');
  await openTool('datasets');
  await openTool('sources');
  await openTool('datasets');
  await waitForPending(2);
  const firstPending = pendingOverview.findIndex(Boolean);
  const secondPending = pendingOverview.findIndex((v, i) => Boolean(v) && i !== firstPending);
  answerAt(firstPending, STALE);
  await page.waitForTimeout(200);
  expect(await readRows()).toEqual(expectedRows(UPDATED));
  await expect(page.locator('[data-testid="datasets"]')).toHaveAttribute('aria-busy', 'true');
  answerAt(secondPending, FRESH);
  await expect(page.locator('[data-testid="datasets"]')).not.toHaveAttribute('aria-busy');
  await expect.poll(readRows).toEqual(expectedRows(FRESH));

  // ------------------------------------------------------------------
  // A chosen dataset that is gone leaves the pane.
  // ------------------------------------------------------------------
  await page.locator('[data-testid="dataset-row"][data-id="ds-failed-1"]').click();
  await expect(page.locator('[data-testid="dataset-load"]')).toHaveText('Last load failed 2026-12-19 04:30 UTC');
  await openTool('sources');
  await openTool('datasets');
  answerNext(MAIN.filter((d) => d.id !== 'ds-failed-1'));
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(34);
  await expect(page.locator('[data-testid="dataset-prompt"]')).toBeVisible();
  await expect(page.locator('[data-testid="dataset-row"][aria-current="true"]')).toHaveCount(0);

  // ------------------------------------------------------------------
  // A read that fails, Retry, and an empty warehouse.
  // ------------------------------------------------------------------
  await openTool('sources');
  await openTool('datasets');
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(34);
  answerNext({ detail: 'overview exploded' }, 500);
  await expect(page.locator('[data-testid="datasets-load-error"]')).toBeVisible();
  await expect(page.locator('[data-testid="datasets-error"]')).toHaveText('Could not load the datasets.');
  await expect(page.locator('[data-testid="datasets-error-message"]')).toHaveText('overview exploded');
  await expect(page.locator('[data-testid="datasets-retry"]')).toBeVisible();
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="datasets-count"]')).toHaveText('');
  await expect(page.locator('[data-testid="datasets-all"] .wh-filter-count')).toHaveText('');
  await expect(page.locator('[data-testid="datasets-failed"] .wh-filter-count')).toHaveText('');
  await expect(page.locator('[data-testid="datasets-not-loaded"] .wh-filter-count')).toHaveText('');
  expect((await page.locator('[data-testid="dataset-detail"]').textContent() ?? '').trim()).toBe('');

  await page.click('[data-testid="datasets-retry"]');
  await waitForPending(1);
  answerNext(MAIN);
  await expect(page.locator('[data-testid="dataset-row"]')).toHaveCount(35);
  await expect(page.locator('[data-testid="dataset-prompt"]')).toBeVisible();

  await openTool('sources');
  await openTool('datasets');
  answerNext([]);
  await expect(page.locator('[data-testid="datasets-empty"]')).toBeVisible();
  await expect(page.locator('[data-testid="datasets-empty"] .wh-empty-state-title')).toHaveText('No datasets yet');
  await expect(page.locator('[data-testid="datasets-open-sources"]')).toHaveAttribute('href', 'studio.html?panel=sources');
  await expect(page.locator('[data-testid="datasets-count"]')).toHaveText('0');
  await expect(page.locator('[data-testid="datasets-all"] .wh-filter-count')).toHaveText('0');
  await expect(page.locator('[data-testid="dataset-prompt"]')).toBeVisible();

  expect(pageErrors).toEqual([]);
});
