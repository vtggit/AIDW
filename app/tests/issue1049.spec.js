'use strict';

// Proof for issue #1049 — the wizard's two diagram downloads.  They
// are buttons (type button, class btn btn-secondary, ids
// "wizard-download-xml" and "wizard-download-svg", labels "Download
// XML" and "Download SVG"), both off before a definition is chosen and
// its diagram is drawn.  They are on exactly while #wizard-svg holds a
// diagram and off while it does not: choosing another definition
// empties the region and turns both off.  One press on each saves
// exactly one file, named after the diagram's process key —
// billing.bpmn and then billing.svg — holding what the generate
// answer held, and the page's address does not change.  An answer to
// a generate for a definition that is no longer the chosen one
// changes nothing.  No page error is raised.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, and /api/auth/me answering for an admin; the definitions
// read with two definitions, Billing (billing) and Payroll (payroll);
// each one's POST /api/process-definitions/<id>/generate — Billing's
// answered at once, Payroll's held until the test releases it; [] for
// any other read.
//
// The test signs in through #access_token= in the URL, at
// /studio.html?panel=wizard (1440x900), collects the page's download
// events, and in order: before a definition is chosen, and before its
// diagram is drawn, both downloads are buttons and off; Billing is
// chosen and its diagram generated, both are on, a press on each saves
// exactly one file, billing.bpmn and then billing.svg, holding what
// the answer held, and the page's address does not change; Payroll is
// chosen, the diagram is gone and both are off; Payroll's diagram is
// asked for, Billing is chosen again, and only then does the answer
// arrive — no diagram is drawn and both stay off.

const fs = require('fs');
const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca1049';
// JWT-shaped token: the hash adopts it only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1049-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

const BILLING = { id: 'def-1049-billing', name: 'Billing', process_key: 'billing', version: '1', status: 'draft' };
const PAYROLL = { id: 'def-1049-payroll', name: 'Payroll', process_key: 'payroll', version: '1', status: 'draft' };

// The diagram each generate answer holds; a press on each download
// must save these bytes under the process key's name.
const BILLING_DIAGRAM = {
  process_key: 'billing',
  bpmn_xml:
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="billing-definitions">\n' +
    '  <bpmn:process id="billing" isExecutable="false">\n' +
    '    <bpmn:startEvent id="billing-start" name="Start billing"/>\n' +
    '  </bpmn:process>\n' +
    '</bpmn:definitions>\n',
  svg:
    '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="160" viewBox="0 0 420 160">' +
    '<rect x="20" y="40" width="160" height="60" rx="8"/>' +
    '<text x="40" y="75">billing</text>' +
    '<circle cx="340" cy="70" r="28"/>' +
    '<text x="300" y="125">billing</text></svg>',
};
const PAYROLL_DIAGRAM = {
  process_key: 'payroll',
  bpmn_xml:
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="payroll-definitions">\n' +
    '  <bpmn:process id="payroll" isExecutable="false">\n' +
    '    <bpmn:startEvent id="payroll-start" name="Start payroll"/>\n' +
    '  </bpmn:process>\n' +
    '</bpmn:definitions>\n',
  svg:
    '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="160" viewBox="0 0 420 160">' +
    '<rect x="20" y="40" width="160" height="60" rx="8"/>' +
    '<text x="40" y="75">payroll</text>' +
    '<circle cx="340" cy="70" r="28"/>' +
    '<text x="300" y="125">payroll</text></svg>',
};

test('issue1049 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the tab's pending-login state is stored
  // before every document load, so the token in the hash is judged
  // against it.
  await page.addInitScript((state) => sessionStorage.setItem('aicrm_oidc_state', state), BOOT_STATE);

  // Payroll's generate is held on a promise until the test releases
  // it; the route awaits it before answering.
  let releasePayrollGenerate;
  const payrollGenerateHold = new Promise((resolve) => { releasePayrollGenerate = resolve; });
  const meAuthorizations = [];
  const downloads = [];
  page.on('download', (download) => { downloads.push(download); });

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      meAuthorizations.push(request.headers()['authorization'] || null);
      return json(200, ADMIN_ME);
    }
    if (method === 'GET' && url.pathname === '/api/process-definitions') {
      return json(200, [BILLING, PAYROLL]);
    }
    if (method === 'POST' && url.pathname === `/api/process-definitions/${BILLING.id}/generate`) {
      return json(200, BILLING_DIAGRAM);
    }
    if (method === 'POST' && url.pathname === `/api/process-definitions/${PAYROLL.id}/generate`) {
      await payrollGenerateHold;
      return json(200, PAYROLL_DIAGRAM);
    }
    if (method === 'POST') return json(201, { id: 'created' });
    return json(200, []);
  });

  // The sign-in: a JWT-shaped token in the hash answering the tab's
  // pending-login state.
  await page.goto(
    '/studio.html?panel=wizard#access_token=' +
      encodeURIComponent(ADMIN_JWT) +
      '&state=' +
      BOOT_STATE
  );
  await expect.poll(() => meAuthorizations, 'the sign-in reaches /api/auth/me').toContain(
    'Bearer ' + ADMIN_JWT
  );

  const billingCard = page.locator('#wizard-definitions .wizard-card[data-id="' + BILLING.id + '"]');
  const payrollCard = page.locator('#wizard-definitions .wizard-card[data-id="' + PAYROLL.id + '"]');
  const xmlBtn = page.locator('#wizard-download-xml');
  const svgBtn = page.locator('#wizard-download-svg');
  const diagram = page.locator('#wizard-svg');

  // The definitions read answered: both cards are on screen, and the
  // token in the hash was adopted — the me call carried it as Bearer.
  await expect(billingCard).toBeVisible();
  await expect(payrollCard).toBeVisible();
  // The hash is cleaned once the token is adopted; the address now
  // stands as it must stay: the panel's deep link, no fragment.
  await expect.poll(() => page.url(), 'the hash is cleaned').not.toContain('#');
  const address = page.url();

  // ------------------------------------------------------------------
  // Before a definition is chosen, and before its diagram is drawn:
  // both downloads are buttons and off.
  // ------------------------------------------------------------------
  await expect(diagram, 'no diagram is drawn yet').toHaveText('');
  for (const btn of [xmlBtn, svgBtn]) {
    expect(await btn.evaluate((el) => el.tagName), 'the download is a button').toBe('BUTTON');
    await expect(btn).toHaveAttribute('type', 'button');
    await expect(btn).toHaveAttribute('class', 'btn btn-secondary');
    await expect(btn).toBeDisabled();
  }
  await expect(xmlBtn).toHaveText('Download XML');
  await expect(svgBtn).toHaveText('Download SVG');

  // ------------------------------------------------------------------
  // Billing is chosen and its diagram generated: both are on.
  // ------------------------------------------------------------------
  await billingCard.click();
  await expect(
    page.locator('#wizard-steps [data-testid="wizard-steps-empty"]'),
    'the chosen definition\'s steps read answered'
  ).toBeVisible();
  await page.click('[data-testid="wizard-generate"]');
  await expect(diagram.locator('svg'), 'the diagram is drawn').toBeVisible();
  await expect(xmlBtn, 'both are on').toBeEnabled();
  await expect(svgBtn).toBeEnabled();

  // A press on each saves exactly one file, named after the diagram's
  // process key, holding what the answer held.
  await xmlBtn.click();
  await expect.poll(() => downloads.length, 'the XML press saved one file').toBe(1);
  await svgBtn.click();
  await expect.poll(() => downloads.length, 'the SVG press saved one file').toBe(2);
  expect(downloads.map((save) => save.suggestedFilename())).toEqual(['billing.bpmn', 'billing.svg']);
  expect(fs.readFileSync(await downloads[0].path(), 'utf8')).toBe(BILLING_DIAGRAM.bpmn_xml);
  expect(fs.readFileSync(await downloads[1].path(), 'utf8')).toBe(BILLING_DIAGRAM.svg);

  // Pressing a download is not a navigation: the address does not
  // change.
  expect(page.url(), 'the page\'s address does not change').toBe(address);

  // ------------------------------------------------------------------
  // Payroll is chosen: the diagram is gone and both are off.
  // ------------------------------------------------------------------
  await payrollCard.click();
  await expect(diagram, 'the diagram is gone').toHaveText('');
  await expect(xmlBtn, 'both are off').toBeDisabled();
  await expect(svgBtn).toBeDisabled();

  // ------------------------------------------------------------------
  // Payroll's diagram is asked for, Billing is chosen again, and only
  // then does the answer arrive: no diagram is drawn and both stay
  // off.
  // ------------------------------------------------------------------
  const payrollAnswer = page.waitForResponse(
    (res) => res.url().includes(`/api/process-definitions/${PAYROLL.id}/generate`)
  );
  await page.click('[data-testid="wizard-generate"]');
  await billingCard.click();
  releasePayrollGenerate();
  await payrollAnswer;
  // The ignored answer leaves no trace of its own: give the page a
  // beat to process it before the "nothing changed" checks.
  await page.waitForTimeout(100);
  await expect(diagram, 'no diagram is drawn').toHaveText('');
  await expect(xmlBtn, 'both stay off').toBeDisabled();
  await expect(svgBtn).toBeDisabled();
  expect(page.url(), 'the address does not change').toBe(address);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
