'use strict';

// Proof for issue #1339 — grouping a tile by a linked dataset's fields
// (app/js/drilldown.js, app/js/charts.js):
//   • the Change chart form offers each linked dataset's fields under
//     an optgroup named for that dataset, named with the dataset in
//     the option itself; a linked dataset with no data yet shows as
//     its own optgroup with a single disabled placeholder and no
//     selectable field; a withheld field is never offered, in the
//     tile's dataset or a linked one, and the form's note says so
//   • the standing linked grouping is marked again when the form is
//     opened, including when its field id is also the id of a field
//     of the tile's own dataset
//   • saving a linked grouping sends its field id with the link for
//     its dataset; saving an own grouping sends no link
//   • a chart grouped by a linked field captions with that dataset
//     and with the unmatched-row count the data read returns, even
//     when the count is 0, and an own grouping captions as before

const { test, expect } = require('@playwright/test');

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus || page.isClosed()) return;
  const stuck = await page.evaluate((markers) => Array.from(document.querySelectorAll('body *')).filter((el) => {
    if (el.children.length || el.closest('[data-loading-ok]')) return false;
    const t = (el.textContent || '').trim();
    if (!t || !markers.some((m) => t === m || t.startsWith(m))) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }).map((el) => {
    const p = el.closest('[data-panel]');
    const cls = (el.getAttribute('class') || '').trim().split(/\s+/)[0];
    return (p && p.getAttribute('data-panel')) || (el.tagName.toLowerCase() + (cls ? '.' + cls : ''));
  }), ["Loading data\u2026", "Loading data...", "Loading\u2026", "Loading..."]).catch(() => []);
  test.expect(stuck, `element(s) still showing a loading placeholder after the proof: ${stuck.join(', ')}`).toEqual([]);
});

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
const ADMIN_JWT = 'ca1339-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

const DASH_ID = 'dash-1339';
const ITEM_ID = 'item-1339';
const ITEM_TITLE = 'Orders by customer region';

const SHARED_ID = 'shared-id';
const OWN_FIELDS = [
  { id: 'f-orderid', name: 'OrderID', data_type: 'int', kind: 'number', is_key: true, withheld: false },
  { id: 'f-orderdate', name: 'OrderDate', data_type: 'date', kind: 'date', is_key: false, withheld: false },
  { id: 'f-freight', name: 'Freight', data_type: 'float', kind: 'number', is_key: false, withheld: false },
  { id: 'f-shipcountry', name: 'ShipCountry', data_type: 'text', kind: 'text', is_key: false, withheld: false },
  { id: SHARED_ID, name: 'RegionCode', data_type: 'text', kind: 'text', is_key: false, withheld: false },
  { id: 'f-email', name: 'Email', data_type: 'text', kind: 'text', is_key: false, withheld: true },
];
const CUSTOMER_FIELDS = [
  { id: 'c-customerid', name: 'CustomerID', data_type: 'int', kind: 'number', is_key: true, withheld: false },
  { id: SHARED_ID, name: 'Region', data_type: 'text', kind: 'text', is_key: false, withheld: false },
  { id: 'c-joined', name: 'Joined', data_type: 'date', kind: 'date', is_key: false, withheld: false },
  { id: 'c-secret', name: 'Secret', data_type: 'text', kind: 'text', is_key: false, withheld: true },
  { id: 'c-notes', name: 'Customer <img src=x onerror=window.__xss=1>', data_type: 'text', kind: 'text', is_key: false, withheld: false },
];
const REGION_FIELDS = [
  { id: 'r-regionid', name: 'RegionID', data_type: 'int', kind: 'number', is_key: true, withheld: false },
  { id: 'r-zone', name: 'Zone', data_type: 'text', kind: 'text', is_key: false, withheld: false },
];
const LINKS = [
  { id: 'link-customers', name: 'Customer', dataset: { id: 'ds-customers', name: 'Customers' }, through: ['CustomerID'], loaded: true, fields: CUSTOMER_FIELDS },
  { id: 'link-suppliers', name: 'Supplier', dataset: { id: 'ds-suppliers', name: 'Suppliers' }, through: ['SupplierID'], loaded: false, fields: [
    { id: 's-supplierid', name: 'SupplierID', data_type: 'int', kind: 'number', is_key: true, withheld: false },
    { id: 's-suppliername', name: 'SupplierName', data_type: 'text', kind: 'text', is_key: false, withheld: false },
    { id: 's-secret', name: 'SupplierSecret', data_type: 'text', kind: 'text', is_key: false, withheld: true },
  ] },
  // Identified by its dataset alone: no link id is offered for it.
  { name: 'Region', dataset: { id: 'ds-regions', name: 'Regions' }, through: ['RegionID'], loaded: true, fields: REGION_FIELDS },
];

test('issue1339 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const pageErrors = [];
  page.on('pageerror', (err) => { pageErrors.push(err && err.message ? err.message : String(err)); });
  await page.addInitScript((state) => sessionStorage.setItem('aicrm_oidc_state', state), BOOT_STATE);

  const item = {
    id: ITEM_ID, dashboard_id: DASH_ID, name: ITEM_TITLE, title: ITEM_TITLE,
    item_type: 'bar', aggregation: 'count', measure_field_id: null,
    group_by_field_id: SHARED_ID, group_by_link_id: 'link-customers',
    group_by_dataset_id: 'ds-customers', position: 1,
  };
  const chartPuts = [];
  let unlinkedRows = 2;

  const dataRead = () => {
    const linked = item.group_by_link_id === 'link-customers'
      || item.group_by_dataset_id === 'ds-regions';
    const field = item.group_by_link_id === 'link-customers'
      ? CUSTOMER_FIELDS.find((f) => f.id === item.group_by_field_id)
      : item.group_by_dataset_id === 'ds-regions'
        ? REGION_FIELDS.find((f) => f.id === item.group_by_field_id)
        : OWN_FIELDS.find((f) => f.id === item.group_by_field_id);
    const dimension = field ? field.name : null;
    let itemType = 'bar';
    let grain = null;
    let series;
    if (linked && dimension === 'Joined') {
      itemType = 'line';
      grain = 'month';
      series = [{ label: '2026-01', value: 4 }, { label: '2026-02', value: 6 }];
    } else if (linked && dimension === 'Region') {
      // Two rows carry the same label: the answer is taken as returned.
      series = [{ label: 'North', value: 2 }, { label: 'North', value: 1 }, { label: 'South', value: 3 }];
    } else if (dimension === 'ShipCountry') {
      series = [{ label: 'France', value: 3 }, { label: 'USA', value: 2 }, { label: 'UK', value: 5 }];
    } else if (dimension) {
      series = [{ label: 'One', value: 4 }, { label: 'Two', value: 6 }];
    } else {
      series = [{ label: 'Rows', value: 10 }];
    }
    const answer = {
      item_id: item.id, title: item.title, item_type: itemType, aggregation: item.aggregation,
      dimension, grain, measure: null, source: 'landed', total_rows: 10, sample_size: null,
      undated_rows: 0, refreshed_at: '2026-12-18T09:00:00Z', series,
      buckets_total: series.length, truncated: false,
    };
    if (linked) answer.linked = {
      name: item.group_by_dataset_id === 'ds-regions' ? 'Region' : 'Customer',
      dataset: item.group_by_dataset_id === 'ds-regions' ? 'Regions' : 'Customers',
      unlinked_rows: unlinkedRows,
    };
    return answer;
  };

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') return json(200, ADMIN_ME);
    if (method === 'GET' && url.pathname === '/api/dashboards') return json(200, [{ id: DASH_ID, name: 'Operations', grid_columns: 12 }]);
    if (method === 'GET' && url.pathname === '/api/dashboard-items') return json(200, [item]);
    if (method === 'GET' && url.pathname === '/api/dashboard-item-layouts') return json(200, []);
    const chartMatch = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)\/chart$/);
    if (method === 'GET' && chartMatch) {
      return json(200, {
        item_id: item.id, item_type: item.item_type, aggregation: item.aggregation,
        dataset: { id: 'ds-orders', name: 'Orders' },
        measure_field_id: item.measure_field_id, group_by_field_id: item.group_by_field_id,
        group_by_link_id: item.group_by_link_id, group_by_dataset_id: item.group_by_dataset_id,
        fields: OWN_FIELDS, links: LINKS,
      });
    }
    if (method === 'PUT' && chartMatch) {
      const body = JSON.parse(request.postData() || '{}');
      chartPuts.push({ id: decodeURIComponent(chartMatch[1]), body });
      item.aggregation = body.aggregation;
      item.measure_field_id = body.measure_field_id == null ? null : body.measure_field_id;
      item.group_by_field_id = body.group_by_field_id == null ? null : body.group_by_field_id;
      item.group_by_link_id = Object.prototype.hasOwnProperty.call(body, 'group_by_link_id')
        ? (body.group_by_link_id == null ? null : body.group_by_link_id) : null;
      item.group_by_dataset_id = Object.prototype.hasOwnProperty.call(body, 'group_by_dataset_id')
        ? (body.group_by_dataset_id == null ? null : body.group_by_dataset_id) : null;
      if (typeof body.title === 'string' && body.title.trim() !== '') { item.title = body.title; item.name = body.title; }
      return json(200, { id: item.id, name: item.name, title: item.title });
    }
    const dataMatch = url.pathname.match(/^\/api\/dashboard-items\/([^/]+)\/data$/);
    if (method === 'GET' && dataMatch) return json(200, dataRead());
    if (method === 'GET' && url.pathname === '/api/suggestions') return json(200, []);
    return json(200, []);
  });

  await page.goto('/#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect(page.locator('#auth-status')).toContainText('Signed in · admin');
  const tile = page.locator('[data-testid="dashboard-item"][data-id="' + ITEM_ID + '"]');
  await expect(tile).toBeVisible();
  // The grid tile's caption names the linked dataset and the count the
  // data read returned.
  await expect(tile.locator('[data-testid="chart-meta"]')).toContainText('Rows by Region (Customers)');
  await expect(tile.locator('[data-testid="chart-meta"]')).toContainText('2 rows had no match in Customers');

  const panel = page.locator('#drilldown');
  const paneBody = page.locator('#drilldown-body');
  await tile.locator('.wh-title').click();
  await expect(panel).toBeVisible();
  await expect(paneBody.locator('.dd-provenance')).toContainText('Rows by Region (Customers)');
  await expect(paneBody.locator('.dd-provenance')).toContainText('2 rows had no match in Customers');

  const chartBtn = paneBody.locator('[data-testid="drilldown-chart-tile"]');
  const chartForm = paneBody.locator('[data-testid="tile-chart-form"]');
  const groupSelect = chartForm.getByLabel('Group by', { exact: true });
  const chartNote = chartForm.locator('[data-testid="tile-chart-withheld"]');
  const chartSave = chartForm.locator('[data-testid="tile-chart-save"]');

  const groupStructure = () => groupSelect.evaluate((sel) => Array.from(sel.children).map((child) => (
    child.tagName === 'OPTGROUP'
      ? { group: child.label, options: Array.from(child.children).map((o) => ({ text: o.textContent, value: o.value, disabled: o.disabled })) }
      : { option: { text: child.textContent, value: child.value, disabled: child.disabled } }
  )));
  const optgroup = (structure, label) => structure.find((entry) => entry.group === label);

  await chartBtn.click();
  await expect(chartForm).toBeVisible();
  const structure = await groupStructure();
  await expect.poll(async () => (await groupStructure()).length).toBeGreaterThan(0);
  const own = optgroup(structure, 'Orders');
  const customers = optgroup(structure, 'Customers');
  const suppliers = optgroup(structure, 'Suppliers');
  expect(own, 'own fields stand under their dataset').toBeTruthy();
  expect(customers, 'linked fields stand under their dataset').toBeTruthy();
  expect(customers.options.map((o) => o.text)).toContain('Customers: Region');
  expect(customers.options.map((o) => o.text)).toContain('Customers: CustomerID');
  expect(customers.options.map((o) => o.text)).toContain('Customers: Joined (over time)');
  expect(customers.options.some((o) => o.text.includes('Secret')), 'a withheld linked field is not offered').toBe(false);
  expect(own.options.map((o) => o.text)).toContain('RegionCode');
  expect(own.options.some((o) => o.text.includes('Email')), 'a withheld own field is not offered').toBe(false);
  expect(suppliers, 'a dataset with no data yet still shows').toBeTruthy();
  expect(suppliers.options).toHaveLength(1);
  expect(suppliers.options[0].disabled, 'its placeholder is not choosable').toBe(true);
  expect(suppliers.options.map((o) => o.text)).not.toContain('Suppliers: SupplierName');
  await expect(groupSelect.locator('option', { hasText: 'No data yet' })).toBeDisabled();
  await expect(groupSelect.locator('option:checked')).toHaveText('Customers: Region');
  await expect(chartNote).toContainText('Email');
  await expect(chartNote).toContainText('Secret');
  // A withheld field of a dataset with no data yet is still named in the note.
  await expect(chartNote).toContainText('SupplierSecret (Suppliers)');
  expect(await page.evaluate(() => window.__xss), 'no script ran from a linked field name').toBeUndefined();

  // An own grouping saves with no link, and its caption reads as before.
  await groupSelect.selectOption({ label: 'ShipCountry' });
  await chartSave.click();
  await expect.poll(() => chartPuts.length).toBe(1);
  expect(chartPuts[0].body).toEqual({
    aggregation: 'count', measure_field_id: null, group_by_field_id: 'f-shipcountry', title: ITEM_TITLE,
  });
  await expect(chartForm).toBeHidden();
  await expect(paneBody.locator('.dd-provenance')).toContainText('Rows by ShipCountry');
  await expect(paneBody.locator('.dd-provenance')).not.toContainText('had no match');

  // A linked grouping saves with its link, and is marked again on reopen.
  await chartBtn.click();
  await expect(chartForm).toBeVisible();
  await expect(groupSelect.locator('option:checked')).toHaveText('ShipCountry');
  await groupSelect.selectOption({ label: 'Customers: Joined (over time)' });
  unlinkedRows = 1;
  await chartSave.click();
  await expect.poll(() => chartPuts.length).toBe(2);
  expect(chartPuts[1].body).toEqual({
    aggregation: 'count', measure_field_id: null, group_by_field_id: 'c-joined',
    group_by_link_id: 'link-customers', group_by_dataset_id: 'ds-customers', title: ITEM_TITLE,
  });
  await expect(paneBody.locator('.dd-provenance')).toContainText('1 row had no match in Customers');
  await chartBtn.click();
  await expect(chartForm).toBeVisible();
  await expect(groupSelect.locator('option:checked')).toHaveText('Customers: Joined (over time)');
  await chartForm.locator('[data-testid="tile-chart-cancel"]').click();

  // Even a count of 0 is stated.
  unlinkedRows = 0;
  await page.locator('#drilldown-close').click();
  await expect(panel).toBeHidden();
  await tile.locator('.wh-title').click();
  await expect(panel).toBeVisible();
  await expect(paneBody.locator('.dd-provenance')).toContainText('0 rows had no match in Customers');

  // A field id shared with the tile dataset still resolves to the link.
  await chartBtn.click();
  await expect(chartForm).toBeVisible();
  await groupSelect.selectOption({ label: 'Customers: Region' });
  await chartSave.click();
  await expect.poll(() => chartPuts.length).toBe(3);
  expect(chartPuts[2].body).toEqual({
    aggregation: 'count', measure_field_id: null, group_by_field_id: SHARED_ID,
    group_by_link_id: 'link-customers', group_by_dataset_id: 'ds-customers', title: ITEM_TITLE,
  });
  await expect(paneBody.locator('.dd-provenance')).toContainText('Rows by Region (Customers)');
  await expect(paneBody.locator('.dd-provenance')).toContainText('0 rows had no match in Customers');
  const rows = paneBody.locator('[data-testid="drilldown-table"] tbody tr');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0).locator('td').first()).toHaveText('North');
  await expect(rows.nth(1).locator('td').first()).toHaveText('North');
  await chartBtn.click();
  await expect(chartForm).toBeVisible();
  await expect(groupSelect.locator('option:checked')).toHaveText('Customers: Region');

  // A link offered by its dataset alone saves the dataset id, with no link id.
  await groupSelect.selectOption({ label: 'Regions: Zone' });
  await chartSave.click();
  await expect.poll(() => chartPuts.length).toBe(4);
  expect(chartPuts[3].body).toEqual({
    aggregation: 'count', measure_field_id: null, group_by_field_id: 'r-zone',
    group_by_dataset_id: 'ds-regions', title: ITEM_TITLE,
  });
  await expect(paneBody.locator('.dd-provenance')).toContainText('Rows by Zone (Regions)');
  await expect(paneBody.locator('.dd-provenance')).toContainText('0 rows had no match in Regions');
  await chartBtn.click();
  await expect(chartForm).toBeVisible();
  await expect(groupSelect.locator('option:checked')).toHaveText('Regions: Zone');
  await chartForm.locator('[data-testid="tile-chart-cancel"]').click();

  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  expect(pageErrors, 'no page error was raised').toEqual([]);
});
