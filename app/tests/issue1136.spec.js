'use strict';

// Proof for issue #1136 — the admin's dashboard boxes send once, hand
// the focus back, and stand a field's error under the field
// (app/js/dashboard_manage.js):
//   • while a create, a rename's Save or a delete's confirm is out its
//     box carries aria-busy="true" and its button aria-disabled="true":
//     a double click on Create or Confirm delete and Enter pressed twice
//     in the rename field each leave exactly one request out, and both
//     marks go when the answer comes; and the card of a delete that is
//     out keeps that busy confirmation — its own Delete stands no fresh
//     one to send the same DELETE again, and a press of the busy
//     Confirm sends nothing either
//   • closing without sending — Escape in the box, or its Cancel — hands
//     the focus back to the control that opened it (New dashboard for
//     the create form, the card's own Rename or Delete for its form or
//     confirmation); a created or deleted dashboard hands the focus to
//     New dashboard and a renamed one to its card's Rename, the card
//     found again in the grid as it is redrawn
//   • the create form's error line is the element directly after the
//     name field's label, before the description; an error about the
//     name puts aria-invalid="true" and an aria-describedby naming the
//     line's own unique id on that name, a blank name puts the focus in
//     it, and a refused create keeps the server's message beside the
//     typed value so the send may be made again — that message is the
//     422 body's own detail-array msg, in a refused create and in a
//     refused rename alike
//
// The API is mocked through one page.route('**/api/**'): the boot reads
// /api/auth/config, /api/auth/me and GET /api/dashboards — the last
// holding the server's DashboardResponse records — answer at once, and
// every write (POST /api/dashboards, PUT and DELETE
// /api/dashboards/{id}) is recorded on arrival and answered 400 ms
// later.  A switch makes the next writes answer 422 with FastAPI's body
// for a name over 255 characters, once for the create and once again
// for the rename.
//
// Identity: the criteria concern roles, so the test also runs as a
// non-admin (role 'user'): a second pass at the end, after a full
// reload booted the production way — the token in the URL hash as
// #access_token=...&state=ca-boot, that state stored first by the init
// script, /api/auth/config and /api/auth/me mocked for that user — finds
// no admin control while the page still renders.

const { test, expect } = require('@playwright/test');

test.setTimeout(60 * 1000);

const BOOT_STATE = 'ca-boot';
// JWT-shaped tokens: the hash adopts one only against the tab's own
// pending-login state (the production path).
const ADMIN_JWT = 'ca1136-admin.eyJzdWIiOiJhZG1pbiJ9.sig';
const VIEWER_JWT = 'ca1136-viewer.eyJzdWIiOiJ2aWV3ZXIifQ.sig';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const VIEWER_ME = { authenticated: true, user: { id: 2, username: 'viewer', roles: ['user'] } };

// Long enough that the second press of a double click, or the second
// Enter, arrives while the first request is still unanswered.
const WRITE_DELAY_MS = 400;

// The server's own words for a name over 255 characters.
const TOO_LONG = 'String should have at most 255 characters';
const REQUIRED = 'Dashboard name is required.';

const OPS_ID = 'dash-1136-ops';
const SALES_ID = 'dash-1136-sales';
const FINANCE_ID = 'dash-1136-finance';
const CREATED = 'Finance';
const RENAMED = 'Sales EMEA';

// The list as the server sends it (DashboardResponse).
const DASHBOARDS = [
  {
    id: OPS_ID, name: 'Operations', description: null, grid_columns: 12,
    created_at: '2026-01-05T09:00:00Z', updated_at: '2026-01-05T09:00:00Z',
  },
  {
    id: SALES_ID, name: 'Sales', description: 'Regional pipeline', grid_columns: 12,
    created_at: '2026-01-06T09:00:00Z', updated_at: '2026-01-06T09:00:00Z',
  },
];

test('issue1136 freeform', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The production boot: the pending-login state is stored before every
  // document load, so a JWT in the hash is adopted only against it.
  await page.addInitScript((state) => sessionStorage.setItem('aicrm_oidc_state', state), BOOT_STATE);

  // Stateful mock: the grid changes only through the admin's own writes,
  // every one of them recorded on arrival and answered after a delay.
  const dashboards = DASHBOARDS.map((d) => Object.assign({}, d));
  const posts = [];   // POST /api/dashboards bodies, in arrival order
  const puts = [];    // PUT /api/dashboards/{id} as { id, body }
  const deletes = []; // DELETE /api/dashboards/{id}'s ids
  // The switch: how many of the next writes answer 422 with FastAPI's
  // body for a name over 255 characters.
  let refuseWrites = 1;

  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const auth = request.headers()['authorization'] || null;
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    // The answer comes late: a press during the wait lands on a write
    // that is already out.
    const late = (status, body) => setTimeout(() => json(status, body), WRITE_DELAY_MS);
    const lateNoContent = () =>
      setTimeout(() => route.fulfill({ status: 204, body: '' }), WRITE_DELAY_MS);
    // FastAPI's body for a name longer than the column allows.
    const tooLong = (name) => ({
      detail: [{
        type: 'string_too_long',
        loc: ['body', 'name'],
        msg: TOO_LONG,
        input: name,
        ctx: { max_length: 255 },
      }],
    });
    // The switch, armed: the next writes answer the FastAPI body.
    const refuseNext = () => {
      if (refuseWrites <= 0) return false;
      refuseWrites -= 1;
      return true;
    };

    if (url.pathname === '/api/auth/config') return json(200, AUTH_CONFIG);
    if (url.pathname === '/api/auth/me') {
      if (auth === 'Bearer ' + ADMIN_JWT) return json(200, ADMIN_ME);
      if (auth === 'Bearer ' + VIEWER_JWT) return json(200, VIEWER_ME);
      return json(401, { detail: 'Not authenticated' });
    }
    if (method === 'GET' && url.pathname === '/api/dashboards') return json(200, dashboards);
    if (method === 'POST' && url.pathname === '/api/dashboards') {
      const body = JSON.parse(request.postData() || '{}');
      posts.push(body);
      if (refuseNext()) return late(422, tooLong(body.name));
      const created = {
        id: FINANCE_ID,
        name: body.name,
        description: body.description || null,
        grid_columns: 12,
        created_at: '2026-02-01T10:00:00Z',
        updated_at: '2026-02-01T10:00:00Z',
      };
      dashboards.push(created);
      return late(201, created);
    }
    const dashMatch = /^\/api\/dashboards\/([^/]+)$/.exec(url.pathname);
    if (dashMatch) {
      const id = decodeURIComponent(dashMatch[1]);
      const dash = dashboards.find((d) => d.id === id) || null;
      if (method === 'PUT') {
        const body = JSON.parse(request.postData() || '{}');
        puts.push({ id, body });
        if (refuseNext()) return late(422, tooLong(body.name));
        if (dash) dash.name = body.name;
        return late(200, dash || { id, name: body.name });
      }
      if (method === 'DELETE') {
        deletes.push(id);
        for (let i = dashboards.length - 1; i >= 0; i -= 1) {
          if (dashboards[i].id === id) dashboards.splice(i, 1);
        }
        return lateNoContent();
      }
    }
    if (method === 'GET' && url.pathname === '/api/dashboard-items') return json(200, []);
    if (method === 'GET' && url.pathname === '/api/dashboard-item-layouts') return json(200, []);
    return json(200, []); // any other read
  });

  // ------------------------------------------------------------------
  // The admin, booted the production way, on the dashboard page.
  // ------------------------------------------------------------------
  await page.goto('/#access_token=' + encodeURIComponent(ADMIN_JWT) + '&state=' + BOOT_STATE);
  await expect(page.locator('#auth-status'), 'signed in as the admin')
    .toContainText('Signed in · admin');

  const newBtn = page.locator('[data-testid="new-dashboard-btn"]');
  await expect(newBtn, 'the admin gets the New dashboard button').toBeVisible();
  const opsCard = page.locator(`[data-testid="dashboard"][data-id="${OPS_ID}"]`);
  const salesCard = page.locator(`[data-testid="dashboard"][data-id="${SALES_ID}"]`);
  await expect(opsCard.locator('h3'), 'the grid holds the server\'s dashboards')
    .toHaveText('Operations');
  await expect(salesCard.locator('h3')).toHaveText('Sales');

  const createForm = page.locator('[data-testid="dashboard-create-form"]');
  const createName = page.locator('[data-testid="dash-create-name"]');
  const createError = page.locator('[data-testid="dash-create-error"]');
  const createBtn = page.locator('[data-testid="dash-create-submit"]');

  // ------------------------------------------------------------------
  // The create form closes without sending, the focus going back to New
  // dashboard: first by an Escape in it, then by its Cancel.
  // ------------------------------------------------------------------
  await newBtn.click();
  await expect(createForm, 'the button opens the create form').toHaveCount(1);
  await expect(createName, 'the focus goes into the name').toBeFocused();
  await page.keyboard.press('Escape');
  await expect(createForm, 'Escape closes the form').toHaveCount(0);
  await expect(newBtn, 'Escape hands the focus back to New dashboard').toBeFocused();

  await newBtn.click();
  await expect(createForm, 'the button opens the form again').toHaveCount(1);
  await page.locator('[data-testid="dash-create-cancel"]').click();
  await expect(createForm, 'Cancel closes the form').toHaveCount(0);
  await expect(newBtn, 'Cancel hands the focus back to New dashboard').toBeFocused();
  expect(posts.length, 'nothing was sent').toBe(0);

  // ------------------------------------------------------------------
  // A blank name: the line says so directly after the name's label, the
  // name carries the invalid mark and the described-by naming the line's
  // own unique id, the focus stands in the name, and nothing is sent.
  // ------------------------------------------------------------------
  await newBtn.click();
  await expect(createForm).toHaveCount(1);
  await createBtn.click();
  await expect(createError, 'a blank name is required, in place').toHaveText(REQUIRED);
  await expect(createError, 'the line is shown').toBeVisible();
  await expect(createError, 'the line keeps the alert role')
    .toHaveAttribute('role', 'alert');
  const createMarking = await page.evaluate(() => {
    const input = document.querySelector('[data-testid="dash-create-name"]');
    const line = document.querySelector('[data-testid="dash-create-error"]');
    const desc = document.querySelector('[data-testid="dash-create-desc"]');
    if (!input || !line || !desc) return null;
    const label = input.closest('label');
    let sameId = 0;
    for (const el of document.querySelectorAll('[id]')) {
      if (el.id === line.id) sameId += 1;
    }
    return {
      afterLabel: !!label && label.nextElementSibling === line,
      beforeDescription: line.compareDocumentPosition(desc) === Node.DOCUMENT_POSITION_FOLLOWING,
      lineId: line.id,
      idsOnPage: sameId,
      invalid: input.getAttribute('aria-invalid'),
      describedBy: input.getAttribute('aria-describedby'),
      focused: document.activeElement === input,
    };
  });
  expect(createMarking, 'the form, its name and its line all stand').toBeTruthy();
  expect(createMarking.afterLabel, 'the line stands directly after the name\'s label').toBe(true);
  expect(createMarking.beforeDescription, 'the line stands before the description').toBe(true);
  expect(createMarking.lineId, 'the line carries its own id').not.toBe('');
  expect(createMarking.idsOnPage, 'the line\'s id is unique on the page').toBe(1);
  expect(createMarking.invalid, 'the blank name is marked invalid').toBe('true');
  expect(createMarking.describedBy, 'the name is described by the line').toBe(createMarking.lineId);
  expect(createMarking.focused, 'the blank name holds the focus').toBe(true);
  expect(posts.length, 'the blank name sent nothing').toBe(0);

  // ------------------------------------------------------------------
  // A refused create: while the send is out the form is busy and its
  // Create reads disabled; the answer brings the server's message, lifts
  // both marks, and leaves the typed name for the send to be made again.
  // ------------------------------------------------------------------
  await createName.fill(CREATED);
  await createBtn.click();
  await expect(createForm, 'the box is busy while the create is out')
    .toHaveAttribute('aria-busy', 'true');
  await expect(createBtn, 'the Create reads disabled while the create is out')
    .toHaveAttribute('aria-disabled', 'true');
  await expect.poll(() => posts.length, 'the press reached the backend once').toBe(1);
  expect(posts[0], 'the create carried the typed name').toEqual({ name: CREATED });

  await expect(createError, 'the refusal shows the server\'s message')
    .toHaveText(TOO_LONG);
  expect(await createError.textContent(),
    'the line carries the refusal\'s detail-array msg, not a standing fallback')
    .toBe(TOO_LONG);
  await expect(createBtn, 'the answer lifts the disabled mark')
    .not.toHaveAttribute('aria-disabled', 'true');
  await expect(createForm, 'the answer lifts the busy mark')
    .not.toHaveAttribute('aria-busy', 'true');
  await expect(createName, 'the typed name stands for the send to be made again')
    .toHaveValue(CREATED);
  await expect(createForm, 'the refused form stays open').toHaveCount(1);
  expect(posts.length, 'the refusal is one send').toBe(1);

  // ------------------------------------------------------------------
  // A double click on Create: the second press lands while the first is
  // still out, so one create goes; the new card stands, the form closes
  // and the focus lands on New dashboard.
  // ------------------------------------------------------------------
  await createBtn.dblclick();
  await expect(createForm, 'the create closes the form').toHaveCount(0);
  await expect(page.locator('#toast'), 'the create toasts').toHaveText('Dashboard created.');
  const financeCard = page.locator(`[data-testid="dashboard"][data-id="${FINANCE_ID}"]`);
  await expect(financeCard.locator('h3'), 'the new card shows the created name')
    .toHaveText(CREATED);
  await expect(newBtn, 'the create hands the focus to New dashboard').toBeFocused();
  expect(posts, 'the double click sent one more create, no more')
    .toEqual([{ name: CREATED }, { name: CREATED }]);

  // ------------------------------------------------------------------
  // The rename form closes without sending, the focus going back to the
  // card's own Rename: first by an Escape in it, then by its Cancel.
  // ------------------------------------------------------------------
  const renameBtn = salesCard.locator('[data-testid="rename-dashboard"]');
  const renameForm = page.locator('[data-testid="dashboard-rename-form"]');
  const renameInput = page.locator('[data-testid="dash-rename-input"]');
  const renameError = page.locator('[data-testid="dash-rename-error"]');

  await renameBtn.click();
  await expect(renameForm, 'the card\'s Rename opens the form').toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(renameForm, 'Escape closes the form').toHaveCount(0);
  await expect(renameBtn, 'Escape hands the focus back to the card\'s Rename').toBeFocused();

  await renameBtn.click();
  await expect(renameForm).toHaveCount(1);
  await page.locator('[data-testid="dash-rename-cancel"]').click();
  await expect(renameForm, 'Cancel closes the form').toHaveCount(0);
  await expect(renameBtn, 'Cancel hands the focus back to the card\'s Rename').toBeFocused();
  expect(puts.length, 'the closed forms sent nothing').toBe(0);

  // A blank rename marks its input the same way, and sends nothing.
  await renameBtn.click();
  await expect(renameInput, 'the form is prefilled with the card\'s name')
    .toHaveValue('Sales');
  await renameInput.fill('   ');
  await page.locator('[data-testid="dash-rename-save"]').click();
  await expect(renameError, 'a blank rename is required, in place').toHaveText(REQUIRED);
  const renameMarking = await page.evaluate(() => {
    const input = document.querySelector('[data-testid="dash-rename-input"]');
    const line = document.querySelector('[data-testid="dash-rename-error"]');
    const other = document.querySelector('[data-testid="dash-create-error"]');
    if (!input || !line) return null;
    let sameId = 0;
    for (const el of document.querySelectorAll('[id]')) {
      if (el.id === line.id) sameId += 1;
    }
    return {
      invalid: input.getAttribute('aria-invalid'),
      describedBy: input.getAttribute('aria-describedby'),
      lineId: line.id,
      idsOnPage: sameId,
      sameLineAsCreate: !!other && other.id === line.id,
      focused: document.activeElement === input,
    };
  });
  expect(renameMarking, 'the rename form, its input and its line stand').toBeTruthy();
  expect(renameMarking.invalid, 'the blank rename is marked invalid').toBe('true');
  expect(renameMarking.describedBy, 'the rename is described by its own line').toBe(renameMarking.lineId);
  expect(renameMarking.lineId, 'the rename line carries its own id').not.toBe('');
  expect(renameMarking.idsOnPage, 'the rename line\'s id is unique on the page').toBe(1);
  expect(renameMarking.sameLineAsCreate, 'a second form\'s line is its own, not the create form\'s')
    .toBe(false);
  expect(renameMarking.focused, 'the blank rename holds the focus').toBe(true);
  expect(puts.length, 'the blank rename sent nothing').toBe(0);

  // Enter pressed twice in the field sends one PUT; the card's heading
  // changes and the focus lands on the redrawn card's Rename.
  await renameInput.fill(RENAMED);
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-testid="dash-rename-save"]'), 'the save reads disabled while the rename is out')
    .toHaveAttribute('aria-disabled', 'true');
  await expect(renameForm, 'the form is busy while the rename is out')
    .toHaveAttribute('aria-busy', 'true');
  await page.keyboard.press('Enter');
  await expect(renameForm, 'the rename closes the form').toHaveCount(0);
  await expect.poll(() => puts.length, 'one rename went out').toBe(1);
  expect(puts[0], 'the rename PUTs the typed name on the card\'s dashboard')
    .toEqual({ id: SALES_ID, body: { name: RENAMED } });
  await expect(salesCard.locator('h3'), 'the redrawn card shows the new name')
    .toHaveText(RENAMED);
  await expect(renameBtn, 'the rename hands the focus to the card\'s Rename').toBeFocused();

  // The switch armed once more, a refused rename: the line speaks the
  // detail array's own msg — the same extraction as a refused create —
  // the answer lifts both marks, and the typed name stands beside the
  // message so the send may be made again.
  refuseWrites = 1;
  await renameBtn.click();
  await renameInput.fill(RENAMED);
  await page.keyboard.press('Enter');
  await expect(renameForm, 'the box is busy while the refused rename is out')
    .toHaveAttribute('aria-busy', 'true');
  await expect(renameError, 'the refused rename reads the server\'s message out of its detail array')
    .toHaveText(TOO_LONG);
  await expect.poll(() => puts.length, 'the refused rename went out once').toBe(2);
  expect(puts[1], 'the refused rename carried the typed name')
    .toEqual({ id: SALES_ID, body: { name: RENAMED } });
  const refusedRename = await page.evaluate(() => {
    const form = document.querySelector('[data-testid="dashboard-rename-form"]');
    const input = document.querySelector('[data-testid="dash-rename-input"]');
    const button = document.querySelector('[data-testid="dash-rename-save"]');
    if (!form || !input || !button) return null;
    return {
      busy: form.getAttribute('aria-busy'),
      disabled: button.getAttribute('aria-disabled'),
      invalid: input.getAttribute('aria-invalid'),
      describedBy: input.getAttribute('aria-describedby'),
      typed: input.value,
    };
  });
  expect(refusedRename, 'the refused rename keeps its form open').toBeTruthy();
  expect(refusedRename.busy, 'the answer lifted the busy mark').toBeNull();
  expect(refusedRename.disabled, 'the answer lifted the disabled mark').toBeNull();
  expect(refusedRename.typed, 'the typed name stands for the send to be made again')
    .toBe(RENAMED);
  expect(refusedRename.invalid, 'the refused name keeps the invalid mark').toBe('true');
  expect(refusedRename.describedBy, 'and the described-by naming its own line').not.toBe('');
  await page.keyboard.press('Escape');
  await expect(renameForm, 'Escape closes the refused form').toHaveCount(0);
  await expect(renameBtn, 'the closed refusal hands the focus back to the card\'s Rename')
    .toBeFocused();

  // ------------------------------------------------------------------
  // The delete confirmation closes without sending, the focus going back
  // to the card's own Delete: first by an Escape in it, then by its
  // Cancel.
  // ------------------------------------------------------------------
  const deleteBtn = opsCard.locator('[data-testid="delete-dashboard"]');
  const deleteConfirm = page.locator('[data-testid="dashboard-delete-confirm"]');

  await deleteBtn.click();
  await expect(deleteConfirm, 'the card\'s Delete opens the confirmation').toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(deleteConfirm, 'Escape closes the confirmation').toHaveCount(0);
  await expect(deleteBtn, 'Escape hands the focus back to the card\'s Delete').toBeFocused();

  await deleteBtn.click();
  await expect(deleteConfirm).toHaveCount(1);
  await page.locator('[data-testid="dash-delete-cancel"]').click();
  await expect(deleteConfirm, 'Cancel closes the confirmation').toHaveCount(0);
  await expect(deleteBtn, 'Cancel hands the focus back to the card\'s Delete').toBeFocused();
  expect(deletes.length, 'the closed confirmations sent no DELETE').toBe(0);

  // A double click on Confirm delete: one DELETE goes, the card leaves
  // the grid and the focus lands on New dashboard.
  await deleteBtn.click();
  const confirmBtn = page.locator('[data-testid="dash-delete-confirm-btn"]');
  await confirmBtn.dblclick();
  // While the DELETE is out the card's own Delete stands no fresh
  // confirmation: the ask lands on the send already made, and a press of
  // the busy box's own Confirm sends nothing either.  Both presses run
  // together, so neither can follow the answer.
  const reopened = await page.evaluate((dashId) => {
    let card = null;
    for (const el of document.querySelectorAll('[data-testid="dashboard"]')) {
      if (el.getAttribute('data-id') === dashId) card = el;
    }
    if (!card) return null;
    const opener = card.querySelector('[data-testid="delete-dashboard"]');
    if (opener) opener.click();
    const boxes = document.querySelectorAll('[data-testid="dashboard-delete-confirm"]');
    const box = boxes.length === 1 ? boxes[0] : null;
    const confirm = box ? box.querySelector('[data-testid="dash-delete-confirm-btn"]') : null;
    if (confirm) confirm.click();
    return {
      openerFound: !!opener,
      boxes: boxes.length,
      busy: box ? box.getAttribute('aria-busy') : null,
      disabled: confirm ? confirm.getAttribute('aria-disabled') : null,
    };
  }, OPS_ID);
  expect(reopened, 'the card and its Delete still stand while the DELETE is out').toBeTruthy();
  expect(reopened.openerFound, 'the card carries its own Delete').toBe(true);
  expect(reopened.boxes, 'the card holds one confirmation, not one reopened fresh').toBe(1);
  expect(reopened.busy, 'the confirmation the press found is the busy one').toBe('true');
  expect(reopened.disabled, 'and its Confirm still reads disabled').toBe('true');
  await expect(deleteConfirm, 'the confirm closes the confirmation').toHaveCount(0);
  await expect.poll(() => deletes.length, 'one DELETE went out').toBe(1);
  expect(deletes, 'the DELETE is the card\'s dashboard').toEqual([OPS_ID]);
  await expect(opsCard, 'the card left the grid').toHaveCount(0);
  await expect(newBtn, 'the delete hands the focus to New dashboard').toBeFocused();
  expect(deletes.length, 'the double click sent one DELETE, no more').toBe(1);

  // ------------------------------------------------------------------
  // A fresh page, booted the production way as the viewer: no admin
  // control in it at all, and the page still renders.
  // ------------------------------------------------------------------
  // A fragment-only URL change is a same-document navigation and
  // Auth.init() would not re-run, so the hash is set first and the
  // document then reloads with it — a full load, the production way.
  await page.goto('/#access_token=' + encodeURIComponent(VIEWER_JWT) + '&state=' + BOOT_STATE);
  await page.reload();
  await expect(page.locator('#auth-status'), 'signed in as the viewer')
    .toContainText('Signed in · viewer');

  await expect(page.locator('[data-testid="new-dashboard-btn"]'),
    'no New dashboard button for the viewer').toHaveCount(0);
  await expect(page.locator('[data-testid="rename-dashboard"]'),
    'no per-card Rename for the viewer').toHaveCount(0);
  await expect(page.locator('[data-testid="delete-dashboard"]'),
    'no per-card Delete for the viewer').toHaveCount(0);
  await expect(salesCard.locator('h3'), 'the page still renders its dashboards')
    .toHaveText(RENAMED);
  await expect(financeCard.locator('h3'), 'the created card stands')
    .toHaveText(CREATED);

  expect(pageErrors, 'no page error was raised').toEqual([]);
});
