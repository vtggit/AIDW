'use strict';

// Proof for issue #1008 — a wizard definition card is chosen from the
// keyboard as it is by the pointer, and the chosen card is marked by
// more than a tint.
//
// The API is mocked through one page.route('**/api/**'): the auth
// config, /api/auth/me answering for an admin, the definitions read
// listing Billing (which has one step) and Onboarding (which has none)
// and, from the create on, Returns too, with the definitions, steps and
// flows reads each counted, and [] for any other read.  The rows are
// numbered as the server numbers them, and every list also holds a null
// row for the wizard to skip.  The test signs in through
// #access_token= in the URL, at /studio.html?panel=wizard (1440x900),
// and in order: no card is marked at first while every card
// is focusable.  Billing is focused and chosen with Enter: its step
// shows, it carries aria-current="true" beside its "selected" class
// while Onboarding carries neither, its background differs from
// Onboarding's, its box shadow is an inset 3 px bar in the accent
// colour, and Onboarding has no such bar.  Onboarding is focused and
// chosen with Space: Billing's step leaves, only Onboarding is marked,
// with the bar, and the Space key's own default action is prevented.
// Returns is created: the list draws again with three cards and
// Onboarding keeps its marks.  A click on Billing still chooses it — its
// step shows again and only Billing is marked.  No page error is raised.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

// ---- computed-style helpers ----------------------------------------------

// Parses a computed colour string into [r, g, b] in 0-255. Handles the
// legacy "rgb(r, g, b)" / "rgba(r, g, b, a)" forms, "#rrggbb" tokens and
// the "color(srgb <r> <g> <b>[/ <a>])" form; a background given by
// color-mix serializes as either of the first two, so both are accepted.
function parseColor(value) {
  const text = String(value === null || value === undefined ? '' : value).trim().toLowerCase();
  if (text === '') return null;
  if (text.startsWith('#')) {
    let hex = text.slice(1);
    if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
    if (hex.length !== 6 && hex.length !== 8) return null;
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
  }
  let match = text.match(/^rgba?\(([^)]+)\)$/);
  if (match) {
    const parts = match[1].split(/[\s,/]+/).filter((part) => part !== '');
    if (parts.length < 3) return null;
    return [Number(parts[0]), Number(parts[1]), Number(parts[2])].map((v) => Math.round(v));
  }
  // A background given by color-mix serializes in the color(srgb ...)
  // form, whose components are 0-1 numbers (or percentages).
  match = text.match(/^color\(srgb\s+([^)]+)\)$/);
  if (!match) return null;
  const parts = match[1].trim().split(/\s+/);
  if (parts.length < 3) return null;
  const to255 = (part) => {
    if (part.endsWith('%')) return Math.round((Number(part.slice(0, -1)) / 100) * 255);
    const num = Number(part);
    return Math.round(num > 1 ? num : num * 255);
  };
  return [to255(parts[0]), to255(parts[1]), to255(parts[2])];
}

// The shadow layers a computed box-shadow value holds, each as
// { x, y, blur, spread, inset, color } with the lengths in px (an empty
// list for '' or 'none').  A layer may serialize its colour first or
// last, so the colour and the inset keyword are taken out and the four
// remaining lengths read as x, y, blur, spread in order.
function parseBoxShadow(value) {
  const text = String(value === null || value === undefined ? '' : value).trim();
  if (text === '' || text.toLowerCase() === 'none') return [];
  return text.split(/,(?![^(]*\))/).map((layer) => {
    const colorMatch = layer.match(/(rgba?\([^)]*\)|color\(srgb[^)]*\)|#[0-9a-f]{3,8})/i);
    const lengths = layer
      .replace(/rgba?\([^)]*\)/g, ' ')
      .replace(/color\([^)]*\)/g, ' ')
      .replace(/#[0-9a-f]{3,8}/g, ' ')
      .split(/\s+/)
      .filter((part) => part !== '' && !/^inset$/i.test(part))
      .map((part) => Number(part.replace(/px$/i, '')))
      .filter((num) => Number.isFinite(num));
    return {
      x: lengths[0],
      y: lengths[1] === undefined ? 0 : lengths[1],
      blur: lengths[2] === undefined ? 0 : lengths[2],
      spread: lengths[3] === undefined ? 0 : lengths[3],
      inset: /\binset\b/i.test(layer),
      color: colorMatch ? colorMatch[1] : null,
    };
  });
}

// The start-edge bar a card's shadow layers hold: an inset layer 3 px
// into the start edge (left in LTR), with no y offset, no blur and no
// spread.
function startBar(layers, direction) {
  return layers.find((layer) => {
    if (!layer.inset || layer.y !== 0 || layer.blur !== 0 || layer.spread !== 0) return false;
    return (direction === 'rtl' ? -layer.x : layer.x) === 3;
  });
}

// ---- the mocked store -----------------------------------------------------

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts them only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca-boot-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

// The server's ids are numbers; a card's own id comes back from its
// dataset as a string, so choosing and filtering must not compare them
// by strict identity.
const BILLING = { id: 1008, name: 'Billing', process_key: 'billing', version: '1', status: 'draft' };
const ONBOARDING = { id: 1009, name: 'Onboarding', process_key: 'onboarding', version: '1', status: 'draft' };
// The step Billing has and Onboarding has none of.
const BILLING_STEP = {
  id: 4008,
  process_definition_id: BILLING.id,
  ordinal: 1,
  name: 'Charge the invoice',
  step_key: 'charge-invoice',
  step_type: 'service',
};

test('issue1008 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before every
  // document load, so the token in the hash is judged against it.
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  // One route for every API call: the reads answer the planned rows and
  // count themselves, and the definition create answers with the
  // definition it authored so the definitions read lists it from then on.
  // Each list holds a null row as well: a row the server left null is
  // skipped, never drawn and never fatal.
  const rows = {
    defs: [BILLING, null, ONBOARDING],
    steps: [BILLING_STEP, null],
    flows: [null],
  };
  const reads = { defs: 0, steps: 0, flows: 0 };
  let nextDefinitionId = 1010;

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const auth = request.headers()['authorization'] || null;
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      return auth === 'Bearer ' + ADMIN_JWT ? json(200, ADMIN_ME) : json(401, { detail: 'Not authenticated' });
    }
    if (auth !== 'Bearer ' + ADMIN_JWT) return json(401, { detail: 'Not authenticated' });
    if (url.pathname === '/api/process-definitions') {
      if (request.method() === 'GET') {
        reads.defs += 1;
        return json(200, rows.defs);
      }
      const body = JSON.parse(request.postData() || '{}');
      const created = {
        id: nextDefinitionId++,
        name: body.name,
        process_key: body.process_key,
        version: '1',
        status: 'draft',
      };
      rows.defs.push(created);
      return json(201, created);
    }
    if (url.pathname === '/api/process-steps') {
      reads.steps += 1;
      return json(200, rows.steps);
    }
    if (url.pathname === '/api/sequence-flows') {
      reads.flows += 1;
      return json(200, rows.flows);
    }
    return json(200, []);
  });

  const cardNamed = (name) => page.locator('#wizard-definitions .wizard-card', { hasText: name });
  const stepRows = page.locator('#wizard-steps .wizard-row');
  const flowRows = page.locator('#wizard-flows .wizard-row');
  const markedCards = page.locator('#wizard-definitions .wizard-card[aria-current="true"]');
  const selectedCards = page.locator('#wizard-definitions .wizard-card.selected');
  const billingStep = page.locator('#wizard-steps .wizard-row', { hasText: BILLING_STEP.name });

  // The marks a card is drawn with, as the browser computes them.
  const marksFor = (name) =>
    page.evaluate((cardName) => {
      const cards = Array.from(document.querySelectorAll('#wizard-definitions .wizard-card'));
      const card = cards.find((el) => (el.textContent || '').trim().startsWith(cardName));
      if (!card) return null;
      const style = getComputedStyle(card);
      return {
        cursor: style.cursor,
        background: style.backgroundColor,
        shadow: style.boxShadow,
        direction: style.direction,
        accent: getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim(),
      };
    }, name);

  await page.goto('/studio.html?panel=wizard#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  const cards = page.locator('#wizard-definitions .wizard-card');
  await expect(cards, 'both definitions are listed, a null row is not drawn').toHaveCount(2);

  // ------------------------------------------------------------------
  // No card is marked at first, while every card can take focus.
  // ------------------------------------------------------------------
  await expect.poll(() => reads.defs, 'the definitions read was counted').toBeGreaterThan(0);
  await expect(markedCards).toHaveCount(0);
  await expect(selectedCards).toHaveCount(0);
  for (const name of ['Billing', 'Onboarding']) {
    await expect(cardNamed(name), 'a card is focusable from the keyboard')
      .toHaveAttribute('tabindex', '0');
  }

  // ------------------------------------------------------------------
  // Billing, focused, is chosen with Enter.
  // ------------------------------------------------------------------
  const billing = cardNamed('Billing');
  const onboarding = cardNamed('Onboarding');
  await billing.focus();
  await expect(billing, 'the card takes focus').toBeFocused();
  await page.keyboard.press('Enter');

  await expect(billingStep, "Billing's step shows").toBeVisible();
  await expect(stepRows, "one step row shows, a null row is not drawn").toHaveCount(1);
  await expect.poll(() => reads.steps, 'the steps read was counted').toBeGreaterThan(0);
  await expect(markedCards).toHaveCount(1);
  await expect(markedCards, 'Billing is the marked card').toHaveText(/Billing/);
  await expect(selectedCards).toHaveCount(1);
  await expect(selectedCards, 'Billing carries the selected class').toHaveText(/Billing/);

  const afterEnter = {
    billing: await marksFor('Billing'),
    onboarding: await marksFor('Onboarding'),
  };
  expect(afterEnter.billing, 'Billing is listed').not.toBeNull();
  expect(afterEnter.onboarding, 'Onboarding is listed').not.toBeNull();
  expect(afterEnter.billing.cursor, 'a card shows the pointer cursor').toBe('pointer');
  expect(afterEnter.onboarding.cursor, 'a card shows the pointer cursor').toBe('pointer');
  expect(parseColor(afterEnter.billing.background), 'the chosen background parses as a colour').not.toBeNull();
  expect(parseColor(afterEnter.onboarding.background), 'the unchosen background parses as a colour').not.toBeNull();
  expect(
    JSON.stringify(parseColor(afterEnter.billing.background)),
    'the chosen card is tinted differently from the unchosen one'
  ).not.toBe(JSON.stringify(parseColor(afterEnter.onboarding.background)));

  const billingBar = startBar(parseBoxShadow(afterEnter.billing.shadow), afterEnter.billing.direction);
  expect(billingBar, 'the chosen card carries a 3 px bar at its start edge').toBeTruthy();
  expect(billingBar.inset, 'the bar is an inset shadow').toBe(true);
  expect(
    JSON.stringify(parseColor(billingBar.color)),
    'the bar is the accent colour'
  ).toBe(JSON.stringify(parseColor(afterEnter.billing.accent)));
  expect(
    startBar(parseBoxShadow(afterEnter.onboarding.shadow), afterEnter.onboarding.direction),
    'the unchosen card has no start-edge bar'
  ).toBeFalsy();

  // ------------------------------------------------------------------
  // Onboarding, focused, is chosen with Space — and the key's own
  // default action is prevented, so the page does not scroll.
  // ------------------------------------------------------------------
  await onboarding.focus();
  await expect(onboarding, 'the card takes focus').toBeFocused();
  await page.evaluate(() => {
    window.__spaceDefaultPrevented = null;
    document.addEventListener('keydown', (event) => {
      if (event.key === ' ') window.__spaceDefaultPrevented = event.defaultPrevented;
    }, { once: true });
  });
  await page.keyboard.press('Space');

  expect(await page.evaluate(() => window.__spaceDefaultPrevented), "the Space key's default action is prevented")
    .toBe(true);
  await expect(billingStep, "Billing's step leaves").toHaveCount(0);
  await expect(stepRows, 'a definition with no steps draws no step row').toHaveCount(0);
  await expect(page.locator('#wizard-steps [data-testid="wizard-steps-empty"]'),
    'the steps region still draws its empty state around the null row').toBeVisible();
  await expect(flowRows, 'a list of no rows but a null one draws no flow row').toHaveCount(0);
  await expect(page.locator('#wizard-flows [data-testid="wizard-flows-empty"]'),
    'the flows region still draws its empty state around the null row').toBeVisible();
  await expect.poll(() => reads.flows, 'the flows read was counted').toBeGreaterThan(0);
  await expect(markedCards).toHaveCount(1);
  await expect(markedCards, 'Onboarding is the marked card').toHaveText(/Onboarding/);
  await expect(selectedCards).toHaveCount(1);
  await expect(selectedCards).toHaveText(/Onboarding/);

  const afterSpace = await marksFor('Onboarding');
  expect(afterSpace, 'Onboarding is still listed').not.toBeNull();
  expect(
    startBar(parseBoxShadow(afterSpace.shadow), afterSpace.direction),
    'the chosen card keeps its start-edge bar'
  ).toBeTruthy();

  // ------------------------------------------------------------------
  // Returns is created: the list draws again with three cards, and
  // Onboarding keeps its marks.
  // ------------------------------------------------------------------
  await page.locator('#wizard-def-name').fill('Returns');
  await page.locator('#wizard-def-key').fill('returns');
  await page.locator('#wizard-create-def-btn').click();
  await expect(cards, 'the list draws again with three cards').toHaveCount(3);
  await expect(cardNamed('Returns')).toBeVisible();
  await expect(markedCards).toHaveCount(1);
  await expect(markedCards, 'Onboarding keeps aria-current').toHaveText(/Onboarding/);
  await expect(selectedCards).toHaveCount(1);
  await expect(selectedCards, 'Onboarding keeps its selected class').toHaveText(/Onboarding/);
  await expect(cardNamed('Returns'), 'a redrawn card is still focusable')
    .toHaveAttribute('tabindex', '0');

  // ------------------------------------------------------------------
  // A click on Billing still chooses it.
  // ------------------------------------------------------------------
  await billing.click();
  await expect(billingStep, "Billing's step shows again").toBeVisible();
  await expect(markedCards).toHaveCount(1);
  await expect(markedCards, 'only Billing is marked').toHaveText(/Billing/);
  await expect(selectedCards).toHaveCount(1);
  await expect(selectedCards).toHaveText(/Billing/);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
