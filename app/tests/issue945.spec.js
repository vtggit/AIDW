// Proof for issue #945 — app/css/styles.css keeps only the rules a page
// or script still needs: a rule goes when every selector in its list
// names at least one class that no page or script mentions (a class
// counts as mentioned when it appears as a whole word anywhere in
// app/*.html or app/js/*.js, comments included).
//
// Reads the stylesheet, the pages and the scripts with Node's fs and
// checks the stylesheet directly:
//   • no rule is left whose every selector names a class that no page
//     or script mentions;
//   • no @keyframes is left whose name no stylesheet or script uses
//     elsewhere, and no @media block is left empty;
//   • the 40 rules the criteria keep are all there, in their order —
//     a rule here is its @media block (or none) and its selector, with
//     each run of white space as one space.
//
// Then boots /index.html and /studio.html with the API mocked through
// page.route (as app/tests/issue872.spec.js does), signed in as an
// admin: each loads css/styles.css with at least one rule and no page
// error is raised.
//
// Identity: the proof signs the pages in, so it also re-boots
// /studio.html the production way for a role 'user' non-admin after a
// full reload: the token in the URL hash (#access_token=...&state=ca-boot,
// the state stored first by an init script), /api/auth/config and
// /api/auth/me mocked for that user — the page still renders while the
// admin-only controls are absent.

const fs = require('fs');
const path = require('path');

const { test, expect } = require('@playwright/test');

const ROOT = path.resolve(__dirname, '..');
const STYLESHEET_NAME = 'styles.css';

// The 40 rules the criteria keep, in file order:
// [ @media condition or null, selector with each run of white space as
//   one space ].
const KEPT_RULES = [
  [null, ':root'],
  [null, '[data-theme="dark"]'],
  [null, '*, *::before, *::after'],
  [null, 'body'],
  [null, '#app'],
  [null, '.sidebar'],
  [null, '.version'],
  [null, '.main-content'],
  [null, '#page-title'],
  [null, '.page'],
  [null, '.page.active'],
  [null, '.dashboard-card'],
  [null, '.dashboard-card h3'],
  [null, '.btn'],
  [null, '.btn-primary'],
  [null, '.btn-primary:hover'],
  [null, '.btn-secondary'],
  [null, '.btn-secondary:hover'],
  [null, '.btn-danger'],
  [null, '.btn-danger:hover'],
  [null, '.btn-sm'],
  [null, '.badge'],
  ['@media (max-width: 768px)', '.sidebar'],
  ['@media (max-width: 768px)', '.sidebar.open'],
  ['@media (max-width: 768px)', '.main-content'],
  [null, '::-webkit-scrollbar'],
  [null, '::-webkit-scrollbar-track'],
  [null, '::-webkit-scrollbar-thumb'],
  [null, '::-webkit-scrollbar-thumb:hover'],
  [null, '#notification-container'],
  [null, '#shortcuts-toggle'],
  [null, '#shortcuts-toggle::after'],
  [null, '.auth-status'],
  [null, '.auth-status:hover'],
  [null, '.hidden'],
  [null, '.btn-sm'],
  ['@media print', '*'],
  ['@media print', 'nav, header, .sidebar, .hamburger, .theme-toggle, .user-menu, .search-container, .page-actions, .bulk-action-bar, .fab, .fab-button, .modal-overlay, .notification-container, .dashboard-header-actions, .view-all-link, .card-actions, .card-quick-actions, .no-results, .backend-unavailable-banner'],
  ['@media print', 'body'],
  ['@media print', '@page'],
];

const ADMIN_TOKEN = 'issue945-admin-token';
const VIEWER_TOKEN = 'issue945-viewer-token';
const AUTH_CONFIG = { authEnabled: true, authMode: 'development', issuer: '', clientId: '' };
const ADMIN_ME = { authenticated: true, user: { id: 1, username: 'admin', roles: ['admin'] } };
const VIEWER_ME = { authenticated: true, user: { id: 9, username: 'user', roles: ['user'] } };

// ----------------------------------------------------------------------
// Node-side stylesheet checks
// ----------------------------------------------------------------------

const normalize = (text) => text.replace(/\s+/g, ' ').trim();

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A class name as a whole word: not glued to another name character.
const wholeWord = (name) => new RegExp(
  '(?<![A-Za-z0-9_-])' + escapeRe(name) + '(?![A-Za-z0-9_-])'
);

function readDir(dir, ext) {
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith(ext))
    .sort()
    .map((name) => ({ name, text: fs.readFileSync(path.join(dir, name), 'utf8') }));
}

// Split a selector list on the commas that separate its selectors (the
// commas inside parentheses stay with their selector).
function splitSelectors(selectorList) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selectorList.length; i++) {
    const ch = selectorList[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(selectorList.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(selectorList.slice(start));
  return parts;
}

// The classes a single selector names.
function classesOf(selector) {
  const classes = [];
  for (const match of selector.matchAll(/\.([A-Za-z0-9_-]+)/g)) classes.push(match[1]);
  return classes;
}

// Brace scanning that steps over string literals, so a brace in a
// quoted value cannot throw off the parse.
function nextBrace(css, from) {
  let quote = null;
  for (let i = from; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '{') return i;
  }
  return -1;
}

function matchingBrace(css, openIndex) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Top-level walk: rules (with their @media condition, if any),
// @keyframes names and the rule count of each @media block.
function parseStylesheet(raw) {
  const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  const keyframes = [];
  const mediaBlocks = [];
  const walk = (chunk, media) => {
    let i = 0;
    while (i < chunk.length) {
      const ch = chunk[i];
      if (/\s/.test(ch) || ch === ';') { i += 1; continue; }
      const open = nextBrace(chunk, i);
      if (open === -1) break;
      const header = normalize(chunk.slice(i, open));
      const close = matchingBrace(chunk, open);
      if (close === -1) break;
      const body = chunk.slice(open + 1, close);
      if (/^@media\b/.test(header)) {
        const before = rules.length;
        walk(body, header);
        mediaBlocks.push({ condition: header, ruleCount: rules.length - before });
      } else if (/^@keyframes\b/.test(header)) {
        keyframes.push(header.replace(/^@keyframes\s+/, '').trim());
      } else {
        rules.push({ media, selector: header });
      }
      i = close + 1;
    }
  };
  walk(css, null);
  return { rules, keyframes, mediaBlocks };
}

// Remove one @keyframes at-rule (its whole block) from a stylesheet:
// the definition itself is not a use of the name.
function withoutKeyframes(raw, name) {
  const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  const def = css.match(new RegExp('@keyframes\\s+' + escapeRe(name) + '(?![A-Za-z0-9_-])'));
  if (!def) return css;
  const open = nextBrace(css, def.index);
  if (open === -1) return css;
  const close = matchingBrace(css, open);
  if (close === -1) return css;
  return css.slice(0, def.index) + css.slice(close + 1);
}

// A stylesheet uses a keyframe name when an animation or
// animation-name declaration names it; the name in any other
// declaration is not a use.
function cssUsesKeyframe(raw, name) {
  const declarations = withoutKeyframes(raw, name).matchAll(
    /(?:^|[{;\s])(?:-webkit-)?animation(?:-name)?\s*:\s*([^;}]+)/g
  );
  for (const declaration of declarations) {
    if (wholeWord(name).test(declaration[1])) return true;
  }
  return false;
}

// The string-literal contents of a script, comments skipped (a `//`
// inside a literal is content, not a comment). A script uses a
// keyframe name through a string — a comment or an identifier with the
// same spelling is not a use.
function scriptStrings(code) {
  const strings = [];
  let current = '';
  let quote = null;
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (quote) {
      if (ch === '\\' && i + 1 < code.length) {
        current += code[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) {
        strings.push(current);
        current = '';
        quote = null;
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; i += 1; continue; }
    if (ch === '/' && code[i + 1] === '/') {
      while (i < code.length && code[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    i += 1;
  }
  return strings;
}

function scriptUsesKeyframe(code, name) {
  return scriptStrings(code).some((literal) => wholeWord(name).test(literal));
}

test('issue945 freeform', async ({ page }) => {
  // ------------------------------------------------------------------
  // The stylesheet, read straight off disk
  // ------------------------------------------------------------------
  const stylesheets = readDir(path.join(ROOT, 'css'), '.css');
  const pages = readDir(ROOT, '.html');
  const scripts = readDir(path.join(ROOT, 'js'), '.js');
  const stylesheet = stylesheets.find((sheet) => sheet.name === STYLESHEET_NAME);
  expect(stylesheet, 'css/styles.css exists').toBeTruthy();

  const parsed = parseStylesheet(stylesheet.text);
  expect(parsed.rules.length, 'rules left in css/styles.css').toBeGreaterThan(0);

  // A class counts as mentioned when it appears as a whole word
  // anywhere in the pages or the scripts, comments included.
  const mentionedText = [...pages.map((p) => p.text), ...scripts.map((s) => s.text)].join('\n');
  const isMentioned = (className) => wholeWord(className).test(mentionedText);

  // No rule is left whose every selector names a class that no page or
  // script mentions.
  const offenders = parsed.rules.filter((rule) => {
    const selectors = splitSelectors(rule.selector).map(normalize);
    return selectors.length > 0 && selectors.every((selector) => {
      const classes = classesOf(selector);
      return classes.length > 0 && classes.some((c) => !isMentioned(c));
    });
  });
  expect(
    offenders.map((rule) => (rule.media ? rule.media + ' / ' : '') + rule.selector),
    'rules left whose every selector names a class no page or script mentions'
  ).toEqual([]);

  // No @keyframes is left whose name no stylesheet or script uses
  // elsewhere: a use is an animation declaration in a stylesheet or a
  // string literal in a script — the definition, a comment and a bare
  // identifier with the same spelling are not uses.
  const unusedKeyframes = parsed.keyframes.filter((name) =>
    !stylesheets.some((sheet) => cssUsesKeyframe(sheet.text, name))
    && !scripts.some((script) => scriptUsesKeyframe(script.text, name))
  );
  expect(unusedKeyframes, '@keyframes left that no stylesheet or script uses elsewhere').toEqual([]);

  // The usage check counts only real uses: a definition, a comment and
  // an identifier with the same spelling are not uses; an animation
  // declaration in a stylesheet and a string literal in a script are.
  const keyframeDef = '@keyframes ca-fade { from { opacity: 0; } to { opacity: 1; } }';
  expect(cssUsesKeyframe(keyframeDef, 'ca-fade'),
    'a definition is not a use').toBe(false);
  expect(cssUsesKeyframe(keyframeDef + '\n/* ca-fade */\n.a { width: 1px; }', 'ca-fade'),
    'a comment is not a use').toBe(false);
  expect(cssUsesKeyframe('.a { content: "ca-fade"; }', 'ca-fade'),
    'the name in another declaration is not a use').toBe(false);
  expect(cssUsesKeyframe(keyframeDef + '\n.a { animation: ca-fade 0.3s; }', 'ca-fade'),
    'an animation declaration is a use').toBe(true);
  expect(cssUsesKeyframe('.a { animation-name: ca-fade; }', 'ca-fade'),
    'an animation-name declaration is a use').toBe(true);
  expect(scriptUsesKeyframe('// ca-fade\nconst caFade = 1;', 'ca-fade'),
    'a comment or an identifier is not a use').toBe(false);
  expect(scriptUsesKeyframe('function slideUp() { return 1; }\nslideUp();', 'slideUp'),
    'an identifier with the same spelling is not a use').toBe(false);
  expect(scriptUsesKeyframe("el.style.animationName = 'ca-fade';", 'ca-fade'),
    'a string literal is a use').toBe(true);
  expect(scriptUsesKeyframe('el.style.animation = "ca-fade 0.3s";', 'ca-fade'),
    'a string literal is a use').toBe(true);

  // No @media block is left empty.
  const emptyMedia = parsed.mediaBlocks.filter((block) => block.ruleCount === 0);
  expect(emptyMedia, 'empty @media blocks left').toEqual([]);

  // The 40 rules the criteria keep are all there, in their order.
  let matched = 0;
  for (const rule of parsed.rules) {
    if (matched < KEPT_RULES.length
      && rule.media === KEPT_RULES[matched][0]
      && rule.selector === KEPT_RULES[matched][1]) {
      matched += 1;
    }
  }
  expect(matched, 'the 40 kept rules, in their order').toBe(KEPT_RULES.length);

  // ------------------------------------------------------------------
  // The pages, booted with the API mocked, signed in as an admin
  // ------------------------------------------------------------------
  const pageErrors = [];
  const meAuthorizations = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err && err.message ? err.message : String(err));
  });

  // The mock enforces the exact Bearer token for the current pass, so a
  // request from a page that failed to sign in cannot pass as
  // authenticated.
  let expectedToken = ADMIN_TOKEN;
  let meBody = ADMIN_ME;

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = request.url();
    const auth = request.headers()['authorization'] || null;
    let status;
    let body;
    if (url.includes('/api/auth/config')) {
      status = 200;
      body = AUTH_CONFIG;
    } else if (url.includes('/api/auth/me')) {
      meAuthorizations.push(auth);
      status = auth === `Bearer ${expectedToken}` ? 200 : 401;
      body = status === 200 ? meBody : { detail: 'Not authenticated' };
    } else if (auth !== `Bearer ${expectedToken}`) {
      status = 401;
      body = { detail: 'Not authenticated' };
    } else {
      status = 200;
      body = [];
    }
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  });

  // css/styles.css is loaded with at least one rule.
  const stylesRules = async () => page.evaluate(() => {
    for (const sheet of Array.from(document.styleSheets)) {
      if (!(sheet.href || '').includes('css/styles.css')) continue;
      try {
        return { loaded: true, rules: sheet.cssRules.length };
      } catch {
        return { loaded: true, rules: -1 };
      }
    }
    return { loaded: false, rules: 0 };
  });

  // /index.html, signed in as an admin.
  await page.goto(`/index.html#access_token=${ADMIN_TOKEN}`);
  await expect(page.locator('#auth-status')).toContainText('Signed in · admin');
  await expect(page.locator('#dashboards')).toContainText('No dashboards yet');
  const indexSheet = await stylesRules();
  expect(indexSheet.loaded, 'index.html loads css/styles.css').toBe(true);
  expect(indexSheet.rules, 'rules in css/styles.css on index.html').toBeGreaterThanOrEqual(1);
  expect(pageErrors, 'index.html page errors').toEqual([]);

  // /studio.html, signed in as an admin.
  await page.goto(`/studio.html#access_token=${ADMIN_TOKEN}`);
  await expect(page.locator('#auth-status')).toContainText('Signed in · admin');
  await expect(page.locator('#sources')).toContainText('No sources yet');
  const studioSheet = await stylesRules();
  expect(studioSheet.loaded, 'studio.html loads css/styles.css').toBe(true);
  expect(studioSheet.rules, 'rules in css/styles.css on studio.html').toBeGreaterThanOrEqual(1);
  expect(pageErrors, 'studio.html page errors').toEqual([]);

  // ------------------------------------------------------------------
  // Pass 2 — a role 'user' non-admin, booted the production way after a
  // full reload: the token rides the URL hash with the state the tab
  // stored first, /api/auth/config and /api/auth/me answer for that
  // user — the page still renders while the admin-only controls are
  // absent.
  // ------------------------------------------------------------------
  expectedToken = VIEWER_TOKEN;
  meBody = VIEWER_ME;
  meAuthorizations.length = 0;

  // A hash-only hop would skip the boot, so leave the document first.
  await page.goto('about:blank');
  await page.addInitScript(() => sessionStorage.setItem('aicrm_oidc_state', 'ca-boot'));
  await page.goto(`/studio.html#access_token=${VIEWER_TOKEN}&state=ca-boot`);
  await expect(page.locator('#auth-status')).toContainText('Signed in · user');

  // The hash token was adopted, the single-use state was consumed, and
  // /api/auth/me carried the viewer's token.
  expect(await page.evaluate(() => sessionStorage.getItem('aicrm_token'))).toBe(VIEWER_TOKEN);
  expect(await page.evaluate(() => sessionStorage.getItem('aicrm_oidc_state'))).toBeNull();
  await expect.poll(() => meAuthorizations).toContain(`Bearer ${VIEWER_TOKEN}`);

  // The page still renders for a non-admin...
  await expect(page.locator('#sources')).toContainText('No sources yet');
  await expect(page.locator('[data-testid="auth-status"]')).toContainText('Signed in · user');

  // ...while the admin-only controls are gone from the DOM.
  await expect(page.locator('[data-requires-role="admin"]')).toHaveCount(0);
  expect(pageErrors, 'viewer page errors').toEqual([]);
});
