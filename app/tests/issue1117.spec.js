'use strict';

// Proof for issue #1117 — in Studio, the Audit history table's Entity id
// column is wide enough for a normal identifier: at 1440x900 the fourth
// column header is at least 200 px wide, the 17-character identifier
// "ds-orders-monthly" fits its cell without horizontal clipping, and the
// 72-character unbreakable identifier is cut with an ellipsis on one
// line like every other row (overflow: hidden, text-overflow: ellipsis,
// white-space: nowrap) — while the table's region does not scroll
// sideways on the 1,280 px desktop column.
//
// Boots /studio.html?panel=audit at 1440x900 against one mocked
// page.route('**/api/**'): admin auth (auth config + /api/auth/me) and
// GET /api/audit answering with exactly two events — one carrying the
// 17-character identifier, one the 72-character unbreakable one.

const { test, expect } = require('@playwright/test');

const AUTH_CONFIG = { authEnabled: true, authMode: 'development' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };

// The two entity ids the criterion names: 17 characters, and 72 with no
// break opportunities.
const SHORT_ID = 'ds-orders-monthly';
const LONG_ID = 'ds_' + 'x'.repeat(69);

const BASE = Date.parse('2026-11-02T09:00:00Z');
const EVENTS = [
    {
        id: 1,
        entity_type: 'dataset',
        entity_id: SHORT_ID,
        action: 'create',
        actor_sub: 'sub-admin-0001',
        actor_username: 'admin',
        actor_email: 'admin@example.com',
        actor_roles: 'admin',
        timestamp: BASE,
        details: { ref: 'evt-1' },
    },
    {
        id: 2,
        entity_type: 'dataset',
        entity_id: LONG_ID,
        action: 'update',
        actor_sub: 'sub-admin-0001',
        actor_username: 'admin',
        actor_email: 'admin@example.com',
        actor_roles: 'admin',
        timestamp: BASE + 3600000,
        details: { ref: 'evt-2' },
    },
];

test('issue1117 freeform', async ({ page }) => {
    expect(SHORT_ID.length, 'the short identifier is 17 characters').toBe(17);
    expect(LONG_ID.length, 'the long identifier is 72 characters').toBe(72);

    await page.setViewportSize({ width: 1440, height: 900 });

    // Every /api/** request is mocked (no backend): admin auth,
    // GET /api/audit answering with the two events, [] for anything
    // else Studio fetches on boot.
    await page.route('**/api/**', async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        const fulfill = (status, body) =>
            route.fulfill({ status, contentType: 'application/json', body });
        if (pathname === '/api/auth/config') {
            return fulfill(200, JSON.stringify(AUTH_CONFIG));
        }
        if (pathname === '/api/auth/me') {
            return fulfill(200, JSON.stringify(ADMIN_ME));
        }
        if (pathname === '/api/audit') {
            return fulfill(200, JSON.stringify(EVENTS));
        }
        return fulfill(200, '[]');
    });

    await page.goto('/studio.html?panel=audit');

    const rows = page.locator('[data-testid="audit-row"]');
    await expect(page.locator('[data-testid="audit-table"]')).toBeVisible();
    await expect(rows).toHaveCount(2);

    const shortCell = rows.locator('[data-testid="audit-entity-id"]', { hasText: SHORT_ID });
    const longCell = rows.locator('[data-testid="audit-entity-id"]', { hasText: LONG_ID });
    await expect(shortCell).toHaveCount(1);
    await expect(longCell).toHaveCount(1);

    // The fourth column header is at least 200 px wide.
    const th4 = await page.locator('.wh-audit-table thead th:nth-child(4)').boundingBox();
    expect(th4.width, 'the Entity id column header is at least 200 px wide')
        .toBeGreaterThanOrEqual(200);

    // The 17-character identifier fits its cell: no horizontal clipping.
    await expect(shortCell).toHaveText(SHORT_ID);
    expect(
        await shortCell.evaluate((td) => td.scrollWidth <= td.clientWidth + 1),
        'ds-orders-monthly fits without horizontal clipping'
    ).toBe(true);

    // The 72-character identifier is cut with an ellipsis but its row
    // stays one line high like the short row's, and the cell carries the
    // clipping styles.
    await expect(longCell).toHaveText(LONG_ID);
    const clipped = await longCell.evaluate((td) => ({
        clipped: td.scrollWidth > td.clientWidth + 1,
        overflow: getComputedStyle(td).overflow,
        textOverflow: getComputedStyle(td).textOverflow,
        whiteSpace: getComputedStyle(td).whiteSpace,
    }));
    expect(clipped.clipped, 'the 72-character identifier overflows its cell')
        .toBe(true);
    expect(clipped.overflow, 'the long identifier cell clips').toBe('hidden');
    expect(clipped.textOverflow, 'the long identifier cell ends with an ellipsis')
        .toBe('ellipsis');
    expect(clipped.whiteSpace, 'the long identifier cell does not wrap')
        .toBe('nowrap');

    const heights = await rows.evaluateAll((trs) =>
        trs.map((tr) => tr.getBoundingClientRect().height)
    );
    expect(
        Math.abs(heights[0] - heights[1]),
        'both rows are one line high'
    ).toBeLessThanOrEqual(1);

    // On the desktop column the table's region does not scroll sideways.
    const wrap = page.locator('[data-testid="audit-table-wrap"]');
    expect(
        await wrap.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        'no horizontal overflow in the table region at 1440x900'
    ).toBe(true);
});
