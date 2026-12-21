'use strict';

// Proof for the load-sequence schedule line: the schedule words and
// notes, the admin picker and its save, and the non-admin read-only
// line.  One mocked route keeps the sequences and records writes;
// the page clock stands at 2026-12-17 12:00 UTC.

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
  test.expect(stuck, `element(s) still showing a loading placeholder after the proof: ${stuck.join(', ')} -- every render path must reach a terminal state (data, an empty note or an error), or declare data-loading-ok`).toEqual([]);
});

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
const ADMIN_JWT = 'ca-boot-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const USER_JWT = 'ca-boot-user.eyJzdWIiOiJ1c2VyIn0.sig';
const NOW_ISO = '2026-12-17T12:00:00Z';
const NOW_MS = Date.UTC(2026, 11, 17, 12, 0, 0);
const FAIL_DETAIL = '<img src=x onerror=window.__pwned=1>Bad schedule';
const UNKNOWN_RAW = ' <img src=x onerror=window.__pwned=1>Fortnightly ';
const UNKNOWN_WORDS = 'Unknown: <img src=x onerror=window.__pwned=1>fortnightly';
const DAILY_NOTE = 'Last start 2026-12-17 06:00 UTC, next 2026-12-18 06:00 UTC.';
const HOURLY_NOTE = 'Last start 2026-12-17 09:30 UTC, next due now.';

function initialStore() {
  return [
    { id: 'seq-daily', name: 'Daily load sequence with a very long name for ellipsis', schedule_cadence: 'daily', schedule_enabled: true, last_fired_at: '2026-12-17T06:00:00Z', created_at: NOW_ISO, updated_at: NOW_ISO },
    { id: 'seq-hourly', name: 'Hourly spaced', schedule_cadence: ' Hourly ', schedule_enabled: null, last_fired_at: '2026-12-17T09:30:00Z', created_at: NOW_ISO, updated_at: NOW_ISO },
    { id: 'seq-weekly', name: 'Weekly never started', schedule_cadence: 'weekly', schedule_enabled: true, last_fired_at: null, created_at: NOW_ISO, updated_at: NOW_ISO },
    { id: 'seq-off', name: 'Daily switched off', schedule_cadence: 'daily', schedule_enabled: false, last_fired_at: '2026-12-17T06:00:00Z', created_at: NOW_ISO, updated_at: NOW_ISO },
    { id: 'seq-none', name: 'No schedule yet', schedule_cadence: null, schedule_enabled: null, last_fired_at: null, created_at: NOW_ISO, updated_at: NOW_ISO },
    { id: 'seq-unknown', name: 'Unknown cadence', schedule_cadence: UNKNOWN_RAW, schedule_enabled: true, last_fired_at: null, created_at: NOW_ISO, updated_at: NOW_ISO },
    null,
  ];
}

function bpmnFor(id) {
  return {
    process_key: 'proc_' + id,
    bpmn_xml: '<?xml version="1.0" encoding="UTF-8"?>'
      + '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="def_' + id + '">'
      + '<bpmn:process id="proc_' + id + '" isExecutable="false">'
      + '<bpmn:serviceTask name="Step one"/><bpmn:serviceTask name="Step two"/>'
      + '</bpmn:process></bpmn:definitions>',
  };
}

// Boot the page the production way for a given token: the token rides
// the URL hash as #access_token=...&state=..., with the state stored
// first by page.addInitScript.  The boot proves the token was picked
// up that way: it arrives as the Authorization header on
// /api/auth/me.  The /api/auth/me mock flips the top-level `roles`
// array -- ["admin"] for the admin token, ["user"] for the viewer
// token -- so Auth.isAdmin() settles on the intended role.
async function bootAs(page, token, meAuthorizations, url = '/studio.html?panel=sequences') {
  await page.goto(url + '#access_token=' + encodeURIComponent(token) + '&state=' + BOOT_STATE);
  await expect.poll(() => meAuthorizations).toContain('Bearer ' + token);
}

test('issue1208 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err && err.message ? err.message : String(err)));

  await page.clock.install();
  await page.clock.setFixedTime(new Date(NOW_ISO));
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  let store = initialStore();
  const writes = [];
  let holdPut = false;
  let putWaiters = [];
  let holdList = false;
  let listWaiters = [];
  let failNextPut = false;
  const release = (waiters) => { waiters.splice(0).forEach((resolve) => resolve()); };

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') {
      return json(200, { authEnabled: true, authMode: 'development', issuer: '', clientId: '' });
    }
    if (url.pathname === '/api/auth/me') {
      const auth = request.headers()['authorization'] || '';
      const roles = auth === 'Bearer ' + ADMIN_JWT ? ['admin'] : auth === 'Bearer ' + USER_JWT ? ['user'] : [];
      return json(200, { authenticated: true, roles, user: { id: roles.includes('admin') ? 1 : 2, username: roles.includes('admin') ? 'admin' : 'user', roles } });
    }
    if (request.method() === 'GET' && url.pathname === '/api/load-sequences') {
      if (holdList) await new Promise((resolve) => listWaiters.push(resolve));
      return json(200, store);
    }
    const bpmnMatch = url.pathname.match(/^\/api\/load-sequences\/([^/]+)\/bpmn$/);
    if (request.method() === 'GET' && bpmnMatch) {
      return json(200, bpmnFor(decodeURIComponent(bpmnMatch[1])));
    }
    const entityMatch = url.pathname.match(/^\/api\/load-sequences\/([^/]+)$/);
    if (request.method() === 'PUT' && entityMatch) {
      const id = decodeURIComponent(entityMatch[1]);
      let body = {};
      try { body = JSON.parse(request.postData() || '{}'); } catch (_err) { body = {}; }
      writes.push({ method: 'PUT', url: url.pathname, body });
      if (holdPut) await new Promise((resolve) => putWaiters.push(resolve));
      if (failNextPut) {
        failNextPut = false;
        return json(400, { detail: FAIL_DETAIL });
      }
      const found = store.find((entry) => entry && entry.id === id);
      if (!found) return json(404, { detail: 'not found' });
      Object.assign(found, body);
      return json(200, { ...found });
    }
    if (entityMatch && request.method() === 'GET') {
      const found = store.find((entry) => entry && entry.id === decodeURIComponent(entityMatch[1]));
      return found ? json(200, { ...found }) : json(404, { detail: 'not found' });
    }
    return json(200, []);
  });

  const row = (id) => page.locator(`[data-testid="sequence-row"][data-id="${id}"]`);
  const line = page.locator('[data-testid="sequence-schedule"]');
  const picker = page.locator('[data-testid="sequence-schedule-picker"]');
  const note = page.locator('[data-testid="sequence-schedule-note"]');
  const wordsEl = page.locator('[data-testid="sequence-schedule-words"]');
  const when = (id) => row(id).locator('[data-testid="sequence-when"]');

  async function expectOptions(expected) {
    const actual = await picker.evaluate((el) => Array.from(el.options).map((o) => ({ value: o.value, text: o.textContent })));
    expect(actual).toEqual(expected);
  }
  async function choose(id, expectedValue, expectedNote) {
    await row(id).click();
    await expect(picker).toBeVisible();
    await expect(picker).toHaveValue(expectedValue);
    if (expectedNote === null) await expect(note).toHaveCount(0);
    else await expect(note).toHaveText(expectedNote);
  }
  async function expectNoHorizontalScroll() {
    const metrics = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      body: document.body.scrollWidth - document.body.clientWidth,
    }));
    expect(metrics.doc).toBeLessThanOrEqual(0);
    expect(metrics.body).toBeLessThanOrEqual(0);
  }
  const FOUR_OPTIONS = [
    { value: '', text: 'Not scheduled' },
    { value: 'hourly', text: 'Every hour' },
    { value: 'daily', text: 'Every day' },
    { value: 'weekly', text: 'Every week' },
  ];

  // ------------------------------------------------------------------
  // Admin boot, production way.
  // ------------------------------------------------------------------
  await page.goto('/studio.html?panel=sequences#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect.poll(() => page.evaluate(() => typeof Auth !== 'undefined' && Auth.isAdmin())).toBe(true);
  await expect(page.locator('[data-testid="sequence-row"]')).toHaveCount(6);
  await expect(line).toBeHidden();

  const firstElement = await page.evaluate(() => {
    const pane = document.querySelector('[data-testid="seq-detail-pane"]');
    return pane.firstElementChild ? pane.firstElementChild.getAttribute('data-testid') : null;
  });
  expect(firstElement).toBe('sequence-schedule');

  const described = await page.evaluate((nowMs) => {
    return {
      spaced: window.SequenceSchedule.describe({ schedule_cadence: ' Hourly ', schedule_enabled: null, last_fired_at: '2026-12-17T09:30:00Z' }, nowMs),
      none: window.SequenceSchedule.describe({ schedule_cadence: null, schedule_enabled: null }, nowMs),
      off: window.SequenceSchedule.describe({ schedule_cadence: 'daily', schedule_enabled: false, last_fired_at: '2026-12-17T06:00:00Z' }, nowMs),
      unknown: window.SequenceSchedule.describe({ schedule_cadence: ' Fortnightly ', last_fired_at: null }, nowMs),
      weekly: window.SequenceSchedule.describe({ schedule_cadence: 'weekly', last_fired_at: null }, nowMs),
      daily: window.SequenceSchedule.describe({ schedule_cadence: 'daily', last_fired_at: '2026-12-17T06:00:00Z' }, nowMs),
    };
  }, NOW_MS);
  expect(described).toEqual({
    spaced: { value: 'hourly', words: 'Every hour', note: HOURLY_NOTE },
    none: { value: '', words: 'Not scheduled', note: null },
    off: { value: '', words: 'Not scheduled', note: null },
    unknown: { value: 'unknown', words: 'Unknown: fortnightly', note: 'It never starts.' },
    weekly: { value: 'weekly', words: 'Every week', note: 'The first start is due now.' },
    daily: { value: 'daily', words: 'Every day', note: DAILY_NOTE },
  });

  // Rows carry their words, except the one without a schedule.
  await expect(when('seq-daily')).toHaveText('Every day');
  await expect(when('seq-hourly')).toHaveText('Every hour');
  await expect(when('seq-weekly')).toHaveText('Every week');
  await expect(when('seq-off')).toHaveText('Not scheduled');
  await expect(when('seq-unknown')).toHaveText(UNKNOWN_WORDS);
  await expect(row('seq-none').locator('[data-testid="sequence-when"]')).toHaveCount(0);
  await expect(row('seq-daily').locator('.wh-seq-name')).toHaveText('Daily load sequence with a very long name for ellipsis');
  expect(await row('seq-unknown').locator('img').count()).toBe(0);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();

  // Each sequence's line: value, note and options.
  await choose('seq-daily', 'daily', DAILY_NOTE);
  await expectOptions(FOUR_OPTIONS);
  await expect(picker.evaluate((el) => el.getBoundingClientRect().height)).resolves.toBeCloseTo(44, 1);
  const layout = await page.evaluate(() => {
    const pane = document.querySelector('[data-testid="seq-detail-pane"]');
    const schedule = document.querySelector('[data-testid="sequence-schedule"]');
    const detail = document.querySelector('[data-testid="sequence-detail"]');
    const label = schedule.querySelector('label');
    return {
      first: pane.firstElementChild === schedule,
      flowBelow: detail.getBoundingClientRect().top >= schedule.getBoundingClientRect().bottom - 1,
      labelledBy: label && label.getAttribute('for'),
      pickerId: document.querySelector('[data-testid="sequence-schedule-picker"]')?.id,
      docOverflow: document.documentElement.scrollHeight - document.documentElement.clientHeight,
    };
  });
  expect(layout).toEqual({ first: true, flowBelow: true, labelledBy: 'sequence-schedule-picker', pickerId: 'sequence-schedule-picker', docOverflow: layout.docOverflow });
  expect(layout.docOverflow).toBeLessThanOrEqual(1);
  await expectNoHorizontalScroll();

  await choose('seq-hourly', 'hourly', HOURLY_NOTE);
  await expectOptions(FOUR_OPTIONS);
  await choose('seq-weekly', 'weekly', 'The first start is due now.');
  await expectOptions(FOUR_OPTIONS);
  await choose('seq-off', '', null);
  await expectOptions(FOUR_OPTIONS);
  await choose('seq-none', '', null);
  await expectOptions(FOUR_OPTIONS);
  await choose('seq-unknown', 'unknown', 'It never starts.');
  await expectOptions([...FOUR_OPTIONS, { value: 'unknown', text: UNKNOWN_WORDS }]);
  expect(await line.locator('img').count()).toBe(0);

  // A first schedule, held on its way: the picker is disabled.
  await choose('seq-none', '', null);
  holdPut = true;
  await picker.selectOption('hourly');
  await expect.poll(() => putWaiters.length).toBe(1);
  await expect(picker).toBeDisabled();
  holdPut = false;
  release(putWaiters);
  await expect(picker).toHaveValue('hourly');
  await expect(note).toHaveText('The first start is due now.');
  await expect(when('seq-none')).toHaveText('Every hour');
  await expect(picker).toBeFocused();
  await expect(picker).toBeEnabled();
  expect(writes.filter((w) => w.url === '/api/load-sequences/seq-none')).toHaveLength(1);
  expect(writes.at(-1).body).toEqual({ schedule_cadence: 'hourly', schedule_enabled: true });

  // Switching one off keeps its stored word, and sends only the flag.
  await choose('seq-daily', 'daily', DAILY_NOTE);
  const beforeOff = writes.length;
  await picker.selectOption('');
  await expect(picker).toHaveValue('');
  await expect(note).toHaveCount(0);
  await expect(when('seq-daily')).toHaveText('Not scheduled');
  await expect(picker).toBeFocused();
  expect(writes.length).toBe(beforeOff + 1);
  expect(writes.at(-1).url).toBe('/api/load-sequences/seq-daily');
  expect(writes.at(-1).body).toEqual({ schedule_enabled: false });

  // Replacing the unknown one.
  await choose('seq-unknown', 'unknown', 'It never starts.');
  const beforeUnknown = writes.length;
  await picker.selectOption('weekly');
  await expect(picker).toHaveValue('weekly');
  await expect(note).toHaveText('The first start is due now.');
  await expect(when('seq-unknown')).toHaveText('Every week');
  await expect(picker).toBeFocused();
  expect(writes.length).toBe(beforeUnknown + 1);
  expect(writes.at(-1).body).toEqual({ schedule_cadence: 'weekly', schedule_enabled: true });
  await expectOptions(FOUR_OPTIONS);

  // A refused choice, with markup in its message, goes back.
  await choose('seq-weekly', 'weekly', 'The first start is due now.');
  failNextPut = true;
  await picker.selectOption('daily');
  await expect(page.locator('[data-testid="sequence-schedule-error"]')).toHaveText('Could not change the schedule. ' + FAIL_DETAIL);
  expect(await page.locator('[data-testid="sequence-schedule-error"] img').count()).toBe(0);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
  await expect(picker).toHaveValue('weekly');
  await expect(note).toHaveText('The first start is due now.');
  await expect(picker).toBeFocused();

  // Another row chosen before the answer: the line keeps that row's
  // schedule while the list answer is held, then the list refreshes.
  await choose('seq-daily', '', null);
  const beforeRace = writes.length;
  holdPut = true;
  await picker.selectOption('hourly');
  await expect.poll(() => putWaiters.length).toBe(1);
  holdList = true;
  await choose('seq-weekly', 'weekly', 'The first start is due now.');
  holdPut = false;
  release(putWaiters);
  await expect.poll(() => listWaiters.length).toBeGreaterThanOrEqual(1);
  await expect(picker).toHaveValue('weekly');
  await expect(note).toHaveText('The first start is due now.');
  await expect(when('seq-daily')).toHaveText('Not scheduled');
  holdList = false;
  release(listWaiters);
  await expect(when('seq-daily')).toHaveText('Every hour');
  await expect(picker).toHaveValue('weekly');
  expect(writes.length).toBe(beforeRace + 1);
  expect(writes.at(-1).body).toEqual({ schedule_cadence: 'hourly', schedule_enabled: true });

  // At 375 px there is no sideways scroll, a long name is cut, the
  // words stay whole, and the chosen row's words use its colour.
  await page.setViewportSize({ width: 375, height: 667 });
  await expectNoHorizontalScroll();
  const narrow = await page.evaluate(() => {
    const chosen = document.querySelector('[data-testid="sequence-row"][data-id="seq-weekly"]');
    const longRow = document.querySelector('[data-testid="sequence-row"][data-id="seq-daily"]');
    const name = longRow.querySelector('.wh-seq-name');
    const whenEl = longRow.querySelector('[data-testid="sequence-when"]');
    return {
      overflow: getComputedStyle(name).textOverflow,
      nameScroll: name.scrollWidth,
      nameClient: name.clientWidth,
      whenScroll: whenEl.scrollWidth,
      whenClient: whenEl.clientWidth,
      rowColour: getComputedStyle(chosen).color,
      chosenWhenColour: getComputedStyle(chosen.querySelector('[data-testid="sequence-when"]')).color,
    };
  });
  expect(narrow.overflow).toBe('ellipsis');
  expect(narrow.nameScroll).toBeGreaterThan(narrow.nameClient);
  expect(narrow.whenScroll).toBeLessThanOrEqual(narrow.whenClient);
  expect(narrow.chosenWhenColour).toBe(narrow.rowColour);

  expect(pageErrors).toEqual([]);
});

test('issue1208 freeform (viewer)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err && err.message ? err.message : String(err)));

  await page.clock.install();
  await page.clock.setFixedTime(new Date(NOW_ISO));
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));

  const store = initialStore();
  const writes = [];
  const meAuthorizations = [];

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.pathname === '/api/auth/config') {
      return json(200, { authEnabled: true, authMode: 'development', issuer: '', clientId: '' });
    }
    if (url.pathname === '/api/auth/me') {
      const auth = request.headers()['authorization'] || '';
      if (auth) meAuthorizations.push(auth);
      const roles = auth === 'Bearer ' + ADMIN_JWT ? ['admin'] : auth === 'Bearer ' + USER_JWT ? ['user'] : [];
      return json(200, { authenticated: true, roles, user: { id: roles.includes('admin') ? 1 : 2, username: roles.includes('admin') ? 'admin' : 'user', roles } });
    }
    if (request.method() === 'GET' && url.pathname === '/api/load-sequences') {
      return json(200, store);
    }
    const bpmnMatch = url.pathname.match(/^\/api\/load-sequences\/([^/]+)\/bpmn$/);
    if (request.method() === 'GET' && bpmnMatch) {
      return json(200, bpmnFor(decodeURIComponent(bpmnMatch[1])));
    }
    if (request.method() === 'PUT') {
      let body = {};
      try { body = JSON.parse(request.postData() || '{}'); } catch (_err) { body = {}; }
      writes.push({ method: 'PUT', url: url.pathname, body });
      return json(200, {});
    }
    const entityMatch = url.pathname.match(/^\/api\/load-sequences\/([^/]+)$/);
    if (entityMatch && request.method() === 'GET') {
      const found = store.find((entry) => entry && entry.id === decodeURIComponent(entityMatch[1]));
      return found ? json(200, { ...found }) : json(404, { detail: 'not found' });
    }
    return json(200, []);
  });

  const row = (id) => page.locator(`[data-testid="sequence-row"][data-id="${id}"]`);
  const line = page.locator('[data-testid="sequence-schedule"]');
  const picker = page.locator('[data-testid="sequence-schedule-picker"]');
  const note = page.locator('[data-testid="sequence-schedule-note"]');
  const wordsEl = page.locator('[data-testid="sequence-schedule-words"]');
  const when = (id) => row(id).locator('[data-testid="sequence-when"]');

  // A non-admin boots the production way, as role 'user'.
  await bootAs(page, USER_JWT, meAuthorizations);
  await expect(page.locator('[data-testid="sequence-row"]')).toHaveCount(6);
  await expect.poll(() => page.evaluate(() => typeof Auth !== 'undefined' && Auth.isAdmin())).toBe(false);
  await expect(line).toBeHidden();

  // The rows still carry their words, except the one without a schedule.
  await expect(when('seq-daily')).toHaveText('Every day');
  await expect(when('seq-hourly')).toHaveText('Every hour');
  await expect(when('seq-weekly')).toHaveText('Every week');
  await expect(when('seq-off')).toHaveText('Not scheduled');
  await expect(row('seq-none').locator('[data-testid="sequence-when"]')).toHaveCount(0);
  await expect(when('seq-unknown')).toHaveText(UNKNOWN_WORDS);
  expect(await row('seq-unknown').locator('img').count()).toBe(0);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();

  // A non-admin reads the words and has nothing to press: no picker,
  // no admin-marked control, and no other control in the line.
  async function readOnly(id, expectedWords, expectedNote) {
    await row(id).click();
    await expect(line).toBeVisible();
    await expect(wordsEl).toHaveText(expectedWords);
    if (expectedNote === null) await expect(note).toHaveCount(0);
    else await expect(note).toHaveText(expectedNote);
    await expect(picker).toHaveCount(0);
    await expect(line.locator('[data-requires-role="admin"]')).toHaveCount(0);
    await expect(line.locator('select, button, input, a')).toHaveCount(0);
  }

  await readOnly('seq-daily', 'Every day', DAILY_NOTE);
  await readOnly('seq-hourly', 'Every hour', HOURLY_NOTE);
  await readOnly('seq-weekly', 'Every week', 'The first start is due now.');
  await readOnly('seq-unknown', UNKNOWN_WORDS, 'It never starts.');
  expect(await line.locator('img').count()).toBe(0);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
  await readOnly('seq-off', 'Not scheduled', null);
  await readOnly('seq-none', 'Not scheduled', null);

  await expect(page.locator('[data-testid="sequence-create"]')).toHaveCount(0);
  expect(writes).toEqual([]);
  expect(pageErrors).toEqual([]);
});
