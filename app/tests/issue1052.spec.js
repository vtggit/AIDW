'use strict';

// Proof for issue #1052 — the Process wizard's four blocks stand in two
// panes: the Definitions block in the list pane, the Steps, Flows and
// Generate blocks in the detail pane.  The API is mocked through one
// page.route('**/api/**'): the auth config, /api/auth/me answering for
// an admin, 14 definitions, 12 steps and 11 flows for the chosen one,
// and [] for any other read.  One definition's name holds
// <img src=x onerror=...>.
//
// The test signs in through #access_token= in the URL, at
// /studio.html?panel=wizard, chooses the first definition, and in
// order: the injected name reads as text and its handler never runs;
// at 1440x900 the panes stand side by side and end in the window, the
// page and the main region do not scroll while the definitions and the
// detail pane do, the form for a new definition does not move when the
// last definition is scrolled into view, and the chosen definition is
// still in view when Generate diagram is scrolled into view in the
// detail pane; each of the 14 labelled fields has its label above it,
// starting where it starts, and is at least 44 px tall, each button of
// the panel has the class btn and is at least 44 px tall, and a step's
// or a flow's row is at least 52 px tall; at 390x844 the detail pane
// stands below the list pane, nothing scrolls sideways, each field
// ends within the window, and the detail pane does not scroll on its
// own.  No page error is raised.

const { test, expect } = require('@playwright/test');

const BOOT_STATE = 'ca-boot';
// JWT-shaped (three dot-separated segments) so the hash token is only
// adopted when it answers the tab's own login state.
const ADMIN_JWT = 'ca1052-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const NOW = '2026-12-13T00:00:00+00:00';

// The 14 definitions the definitions read answers with; one of them
// holds the injected name.
const XSS_NAME = '<img src=x onerror=window.__pwned=1>';
const DEFINITIONS = Array.from({ length: 14 }, (_, i) => {
  const n = i + 1;
  return {
    id: 'def-1052-' + String(n).padStart(2, '0'),
    name: n === 3 ? XSS_NAME : 'Definition ' + n,
    process_key: 'process_' + n,
    version: String(n),
    status: 'published',
    created_at: NOW,
    updated_at: NOW,
  };
});
// The 12 steps and the 11 flows of the chosen (first) definition.
const CHOSEN_ID = DEFINITIONS[0].id;
const STEPS = Array.from({ length: 12 }, (_, i) => ({
  id: 'step-1052-' + (i + 1),
  process_definition_id: CHOSEN_ID,
  ordinal: i + 1,
  name: 'Step ' + (i + 1),
  step_key: 'step_' + (i + 1),
  step_type: 'user',
  service_impl: null,
  candidate_groups: null,
  form_key: null,
  created_at: NOW,
}));
const FLOWS = Array.from({ length: 11 }, (_, i) => ({
  id: 'flow-1052-' + (i + 1),
  process_definition_id: CHOSEN_ID,
  name: 'Flow ' + (i + 1),
  flow_key: 'flow_' + (i + 1),
  source_step: 'step_' + (i + 1),
  target_step: 'step_' + (i + 2),
  condition_expression: null,
  is_default: i === 0,
  created_at: NOW,
  updated_at: NOW,
}));

test('issue1052 freeform', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  await page.setViewportSize({ width: 1440, height: 900 });

  // The production boot: the pending-login state is stored before
  // every document load, so the hash token is judged against it.
  await page.addInitScript((state) => {
    sessionStorage.setItem('aicrm_oidc_state', state);
  }, BOOT_STATE);

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const auth = request.headers()['authorization'] || null;
    // The glob also matches URLs that carry /api/ only in their query
    // or fragment; those are not API calls, so they keep going to the
    // server.
    if (!url.pathname.startsWith('/api/')) {
      await route.continue();
      return;
    }
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (auth !== `Bearer ${ADMIN_JWT}`) return json(401, { detail: 'Not authenticated' });
    if (url.pathname === '/api/auth/me') return json(200, ADMIN_ME);
    if (url.pathname === '/api/process-definitions') return json(200, DEFINITIONS);
    if (url.pathname === '/api/process-steps') return json(200, STEPS);
    if (url.pathname === '/api/sequence-flows') return json(200, FLOWS);
    return json(200, []); // any other read
  });

  await page.goto(`/studio.html?panel=wizard#access_token=${encodeURIComponent(ADMIN_JWT)}&state=${BOOT_STATE}`);
  await expect(page.locator('#auth-status'), 'signed in as the admin').toHaveText('Signed in · admin');
  await expect(page.locator('#wizard-definitions .wizard-card'), 'the 14 definitions render')
    .toHaveCount(14);

  // ------------------------------------------------------------------
  // The injected name reads as text, and its handler never runs.
  // ------------------------------------------------------------------
  const xss = await page.evaluate((name) => {
    const card = Array.from(document.querySelectorAll('#wizard-definitions .wizard-card'))
      .find((c) => c.textContent.includes(name));
    if (!card) return { found: false };
    let onAttrs = 0;
    for (const el of [card, ...card.querySelectorAll('*')]) {
      for (const a of el.attributes) {
        if (a.name.startsWith('on')) onAttrs += 1;
      }
    }
    return {
      found: true,
      h3: card.querySelector('h3').textContent,
      imgs: card.querySelectorAll('img').length,
      onAttrs,
      pwned: typeof window.__pwned,
    };
  }, XSS_NAME);
  expect(xss.found, 'the definition with the injected name is listed').toBe(true);
  expect(xss.h3, 'the injected name reads as the card\'s headline').toBe(XSS_NAME);
  expect(xss.imgs, 'no element is injected through the name').toBe(0);
  expect(xss.onAttrs, 'no attribute whose name starts with "on"').toBe(0);
  expect(xss.pwned, 'window.__pwned stays undefined').toBe('undefined');

  // Choose the first definition: its 12 steps and 11 flows list.
  await page.locator('#wizard-definitions .wizard-card').first().click();
  await expect(page.locator('#wizard-steps .wizard-row'), 'the 12 steps list').toHaveCount(12);
  await expect(page.locator('#wizard-flows .wizard-row'), 'the 11 flows list').toHaveCount(11);

  // ------------------------------------------------------------------
  // At 1440x900: the panes stand side by side and end in the window.
  // ------------------------------------------------------------------
  const panes = await page.evaluate(() => {
    const rect = (s) => {
      const r = document.querySelector(s).getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width };
    };
    const style = (s) => getComputedStyle(document.querySelector(s));
    return {
      list: rect('.wz-list-pane'),
      detail: rect('.wz-detail-pane'),
      listBorder: style('.wz-list-pane').borderTopWidth,
      detailBorder: style('.wz-detail-pane').borderTopWidth,
      listRadius: style('.wz-list-pane').borderTopLeftRadius,
      detailRadius: style('.wz-detail-pane').borderTopLeftRadius,
      vw: window.innerWidth,
      vh: window.innerHeight,
    };
  });
  expect(panes.detail.left, 'the panes stand side by side').toBeGreaterThanOrEqual(panes.list.right - 1);
  expect(panes.list.top, 'the panes stand side by side').toBeLessThan(panes.detail.bottom);
  expect(panes.detail.top, 'the panes stand side by side').toBeLessThan(panes.list.bottom);
  expect(panes.detail.width, 'the detail pane is the wider one').toBeGreaterThan(panes.list.width);
  for (const [name, p] of [['the list pane', panes.list], ['the detail pane', panes.detail]]) {
    expect(p.left, name + ' ends in the window').toBeGreaterThanOrEqual(0);
    expect(p.top, name + ' ends in the window').toBeGreaterThanOrEqual(0);
    expect(p.right, name + ' ends in the window').toBeLessThanOrEqual(panes.vw);
    expect(p.bottom, name + ' ends in the window').toBeLessThanOrEqual(panes.vh);
  }
  expect(parseFloat(panes.listBorder), 'the list pane has a border').toBeGreaterThan(0);
  expect(parseFloat(panes.detailBorder), 'the detail pane has a border').toBeGreaterThan(0);
  expect(parseFloat(panes.listRadius), 'the list pane has a radius').toBeGreaterThan(0);
  expect(parseFloat(panes.detailRadius), 'the detail pane has a radius').toBeGreaterThan(0);

  // The page and the main region do not scroll; the definitions and
  // the detail pane do.
  const scroll = await page.evaluate(() => {
    const doc = document.scrollingElement;
    const main = document.querySelector('main.wh-main');
    const defs = document.getElementById('wizard-definitions');
    const detail = document.querySelector('.wz-detail-pane');
    return {
      mainFound: !!main,
      doc: doc.scrollHeight - doc.clientHeight,
      main: main ? main.scrollHeight - main.clientHeight : null,
      defs: defs.scrollHeight - defs.clientHeight,
      detail: detail.scrollHeight - detail.clientHeight,
    };
  });
  expect(scroll.mainFound, 'the main region is present on the page').toBe(true);
  expect(scroll.doc, 'the page does not scroll at 1440x900').toBeLessThanOrEqual(0);
  expect(scroll.main, 'the main region does not scroll at 1440x900').toBeLessThanOrEqual(0);
  expect(scroll.defs, 'the definitions scroll').toBeGreaterThan(0);
  expect(scroll.detail, 'the detail pane scrolls on its own').toBeGreaterThan(0);

  // With the last definition scrolled into view, the form for a new
  // one has not moved.
  const formBefore = await page.evaluate(() => {
    const r = document.querySelector('.wz-list-pane .wz-form').getBoundingClientRect();
    return { top: r.top, left: r.left };
  });
  const lastCard = await page.evaluate(() => {
    const list = document.getElementById('wizard-definitions');
    list.scrollTop = list.scrollHeight;
    const card = list.querySelector('.wizard-card:last-child');
    return {
      cardBottom: card.getBoundingClientRect().bottom,
      regionBottom: list.getBoundingClientRect().bottom,
    };
  });
  expect(lastCard.cardBottom, 'the last definition is scrolled into view')
    .toBeLessThanOrEqual(lastCard.regionBottom + 1);
  const formAfter = await page.evaluate(() => {
    const r = document.querySelector('.wz-list-pane .wz-form').getBoundingClientRect();
    return { top: r.top, left: r.left };
  });
  expect(Math.abs(formAfter.top - formBefore.top), 'the form for a new one has not moved')
    .toBeLessThanOrEqual(1);
  expect(Math.abs(formAfter.left - formBefore.left), 'the form for a new one has not moved')
    .toBeLessThanOrEqual(1);

  // With Generate diagram scrolled into view in the detail pane, that
  // definition is still in view.
  const generateInView = await page.evaluate(() => {
    const detail = document.querySelector('.wz-detail-pane');
    detail.scrollTop = detail.scrollHeight;
    const gen = document.getElementById('wizard-generate').getBoundingClientRect();
    const d = detail.getBoundingClientRect();
    const list = document.querySelector('.wz-list-pane').getBoundingClientRect();
    const card = document.querySelector('#wizard-definitions .wizard-card:last-child').getBoundingClientRect();
    return {
      genTop: gen.top,
      genBottom: gen.bottom,
      dTop: d.top,
      dBottom: d.bottom,
      lTop: list.top,
      lBottom: list.bottom,
      cardTop: card.top,
      cardBottom: card.bottom,
    };
  });
  expect(generateInView.genTop, 'Generate diagram is scrolled into view')
    .toBeGreaterThanOrEqual(generateInView.dTop - 1);
  expect(generateInView.genBottom, 'Generate diagram is scrolled into view')
    .toBeLessThanOrEqual(generateInView.dBottom + 1);
  expect(generateInView.cardTop, 'that definition is still in view')
    .toBeGreaterThanOrEqual(generateInView.lTop - 1);
  expect(generateInView.cardBottom, 'that definition is still in view')
    .toBeLessThanOrEqual(generateInView.lBottom + 1);

  // ------------------------------------------------------------------
  // The controls: each of the 14 labelled fields has its label above
  // it, starting where it starts, and is at least 44 px tall; each
  // button of the panel has the class btn and is at least 44 px tall;
  // a step's row and a flow's row are at least 52 px tall.
  // ------------------------------------------------------------------
  const fields = await page.evaluate(() => {
    const out = [];
    for (const label of document.querySelectorAll('[data-panel="wizard"] .wz-form label[for]')) {
      const field = document.getElementById(label.getAttribute('for'));
      if (!field) continue;
      const lr = label.getBoundingClientRect();
      const fr = field.getBoundingClientRect();
      out.push({
        id: field.id,
        above: lr.bottom <= fr.top + 1,
        aligned: Math.abs(fr.left - lr.left) <= 1,
        height: fr.height,
      });
    }
    return out;
  });
  expect(fields.length, 'the 14 labelled fields').toBe(14);
  for (const f of fields) {
    expect(f.above, f.id + ': the label is above the field').toBe(true);
    expect(f.aligned, f.id + ': the field starts where its label starts').toBe(true);
    expect(f.height, f.id + ' is at least 44 px tall').toBeGreaterThanOrEqual(44);
  }

  const buttons = await page.evaluate(() => {
    const out = [];
    for (const btn of document.querySelectorAll('[data-panel="wizard"] button')) {
      out.push({
        id: btn.id || btn.className,
        hasBtn: btn.classList.contains('btn'),
        height: btn.getBoundingClientRect().height,
      });
    }
    return out;
  });
  expect(buttons.length, 'the panel holds buttons').toBeGreaterThan(0);
  for (const b of buttons) {
    expect(b.hasBtn, b.id + ' has the class btn').toBe(true);
    expect(b.height, b.id + ' is at least 44 px tall').toBeGreaterThanOrEqual(44);
  }

  const rows = await page.evaluate(() => {
    const out = [];
    for (const row of document.querySelectorAll('#wizard-steps .wizard-row, #wizard-flows .wizard-row')) {
      out.push({
        where: row.closest('#wizard-steps') ? 'a step\'s' : 'a flow\'s',
        height: row.getBoundingClientRect().height,
      });
    }
    return out;
  });
  expect(rows.length, 'the 12 step rows and the 11 flow rows').toBe(23);
  for (const r of rows) {
    expect(r.height, r.where + ' row is at least 52 px tall').toBeGreaterThanOrEqual(52);
  }

  // ------------------------------------------------------------------
  // At 390x844: the detail pane stands below the list pane, and
  // neither the page, the main region nor a pane scrolls sideways.
  // ------------------------------------------------------------------
  await page.setViewportSize({ width: 390, height: 844 });
  const narrow = await page.evaluate(() => {
    const doc = document.scrollingElement;
    const main = document.querySelector('main.wh-main');
    const listEl = document.querySelector('.wz-list-pane');
    const detailEl = document.querySelector('.wz-detail-pane');
    const lr = listEl.getBoundingClientRect();
    const dr = detailEl.getBoundingClientRect();
    const fieldRights = [];
    for (const field of document.querySelectorAll('[data-panel="wizard"] .wz-form input, [data-panel="wizard"] .wz-form select')) {
      fieldRights.push(field.getBoundingClientRect().right);
    }
    return {
      mainFound: !!main,
      docX: doc.scrollWidth - doc.clientWidth,
      docY: doc.scrollHeight - doc.clientHeight,
      mainX: main ? main.scrollWidth - main.clientWidth : null,
      listX: listEl.scrollWidth - listEl.clientWidth,
      detailX: detailEl.scrollWidth - detailEl.clientWidth,
      detailY: detailEl.scrollHeight - detailEl.clientHeight,
      detailTop: dr.top,
      listBottom: lr.bottom,
      fieldRights,
      vw: window.innerWidth,
    };
  });
  expect(narrow.mainFound, 'the main region is present on the page').toBe(true);
  expect(narrow.detailTop, 'the detail pane stands below the list pane')
    .toBeGreaterThanOrEqual(narrow.listBottom - 1);
  expect(narrow.docX, 'the page does not scroll sideways at 390x844').toBeLessThanOrEqual(0);
  expect(narrow.mainX, 'the main region does not scroll sideways at 390x844').toBeLessThanOrEqual(0);
  expect(narrow.listX, 'the list pane does not scroll sideways at 390x844').toBeLessThanOrEqual(0);
  expect(narrow.detailX, 'the detail pane does not scroll sideways at 390x844').toBeLessThanOrEqual(0);
  for (const right of narrow.fieldRights) {
    expect(right, 'a field ends within the window').toBeLessThanOrEqual(narrow.vw);
  }
  expect(narrow.detailY, 'the detail pane does not scroll on its own at 390x844').toBeLessThanOrEqual(0);
  expect(narrow.docY, 'the page scrolls at 390x844').toBeGreaterThan(0);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
