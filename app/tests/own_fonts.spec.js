// The pages bring their own typefaces (css/fonts.css and fonts/): no page asks another host
// for anything, every font file loads, and text is drawn in IBM Plex, not in whatever font the
// machine has.
const { test, expect } = require('@playwright/test');

for (const path of ['/', '/studio.html']) {
  test(`own fonts ${path}`, async ({ page, baseURL }) => {
    const elsewhere = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.protocol.startsWith('http') && url.origin !== new URL(baseURL).origin) {
        elsewhere.push(url.href);
      }
    });
    await page.route('**/api/**', (route) => route.fulfill({ status: 404, json: {} }));
    await page.goto(path);

    const faces = await page.evaluate(() =>
      Promise.all(
        Array.from(document.fonts, (face) =>
          face.load().then(
            () => 'loaded',
            () => face.family + ' ' + face.weight + ' ' + face.unicodeRange,
          ),
        ),
      ),
    );
    expect(faces).toEqual(Array(24).fill('loaded'));
    expect(
      await page.evaluate(() => getComputedStyle(document.body).fontFamily),
    ).toMatch(/^"?IBM Plex Sans"?,/);
    expect(elsewhere).toEqual([]);
  });
}
