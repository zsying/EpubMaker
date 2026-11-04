const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
/* Shelf hardware-back: a back gesture while selecting must leave selection
 * mode, not the app.
 *
 * The native side asks the page (`window.__wailsBack()`) before leaving, so
 * calling that function here IS the back gesture: `true` means the page handled
 * it, `false` means MainActivity warns and, on the second press, exits.
 *
 * Two things are checked, in both orders the reader can produce them:
 *   - hold a card → 多选 → back: selection ends, the shelf stays, no sheet
 *     reappears, and the app is not asked to leave;
 *   - back on the plain shelf: still leaves (the shelf is the root page).
 *
  * Run: node web/e2e/run.cjs shelf-back
 */
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const PHONE = { width: 390, height: 844 };

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) {
    passed++;
    console.log('  ok   ' + name);
  } else {
    failed++;
    console.log('  FAIL ' + name + (detail ? ' — ' + String(detail).slice(0, 240) : ''));
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MOCK = () => {
  const mk = (id, title) => ({
    id,
    title,
    author: '作者' + id.slice(1),
    language: 'zh',
    publisher: '',
    description: '',
    identifier: '',
    coverHref: null,
    coverUrl: null,
    thumbUrl: null,
    sourceName: null,
    chapterCount: 3,
    tags: [],
    shelfId: 'default',
    deletedAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  });
  const books = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8'].map((id, i) =>
    mk(id, '书' + (i + 1)),
  );
  const shelf = {
    id: 'default',
    name: '书架',
    position: 0,
    bookCount: books.length,
    hasLock: false,
    locked: false,
  };
  const backend = {
    ListShelves: async () => [shelf],
    ListBooks: async () => books,
    DictStatus: async () => ({ ready: true, wordCount: 0, path: '' }),
    ListProgress: async () => [],
  };
  // api.ts looks for window.go.app.Backend[method] first; anything not listed
  // here answers with a harmless value so the page never reaches the host.
  window.go = {
    app: {
      Backend: new Proxy(backend, {
        get: (t, k) =>
          k in t
            ? t[k]
            : async () => {
                if (typeof k === 'string' && /^(List|Get)/.test(k)) return [];
                return null;
              },
      }),
      App: new Proxy({}, { get: () => async () => null }),
    },
  };
};

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });
  const ctx = await browser.newContext({
    viewport: PHONE,
    hasTouch: true,
    isMobile: true,
    userAgent:
      'Mozilla/5.0 (Linux; Android 13; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    deviceScaleFactor: 3,
  });
  // The app talks to the v3 host through /wails/runtime.js; vite preview does
  // not serve it. Every call is answered by the injected seam above, so this
  // stub only has to exist.
  await ctx.route('**/wails/runtime.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body:
        'export const Dialogs = { OpenFile: async () => null };\n' +
        'export const Call = { ByName: async () => null };\n',
    }),
  );
  await ctx.addInitScript(MOCK);

  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  // A real hold: the app's timer is 500ms and it listens to plain touch events,
  // so a CDP touch hold is the honest way to reach the menu. Synthetic
  // TouchEvent objects are not trusted and land differently.
  async function longPress(locator) {
    const box = await locator.boundingBox();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await sleep(700);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(200);
  }

  async function enterSelection() {
    await longPress(page.locator('.book-card').first());
    const ok = await page
      .locator('.sheet-item', { hasText: '多选' })
      .waitFor({ timeout: 4000 })
      .then(() => true)
      .catch(() => false);
    if (!ok) return false;
    await page.locator('.sheet-item', { hasText: '多选' }).click();
    await page.waitForSelector('.lib-selectbar', { timeout: 4000 });
    return true;
  }

  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('.book-card', { timeout: 8000 });
  await sleep(400);

  const cards = await page.locator('.book-card').count();
  check('书架渲染出了书', cards > 0, 'cards=' + cards);

  // ---- enter selection mode the way a phone does: hold the card ----
  check('长按 → 多选 进入选择模式', await enterSelection());
  const barText = await page.locator('.lib-selectbar').innerText().catch(() => '');
  check('进入了多选（已选 1 本）', /已选 1 本/.test(barText), barText);
  const withBar = await page.evaluate(() => ({
    idx: history.state && history.state.idx,
    guard: !!(history.state && history.state.__backGuard),
    len: history.length,
  }));
  check('多选占住了一层历史（哨兵在主条目之上）', withBar.guard === true, JSON.stringify(withBar));

  // ---- the back gesture ----
  const handled = await page.evaluate(() => window.__wailsBack());
  await sleep(500);
  const state = await page.evaluate(() => ({
    bar: document.querySelectorAll('.lib-selectbar').length,
    path: location.pathname,
    sheet: document.querySelectorAll('.sheet-item').length,
    cards: document.querySelectorAll('.book-card').length,
    idx: history.state && history.state.idx,
  }));
  check('返回手势被页面接住（不退出 app）', handled === true, 'handled=' + handled);
  check('退出多选，操作条消失', state.bar === 0, JSON.stringify(state));
  check('还停在书架上', state.path === '/' && state.cards > 0, JSON.stringify(state));
  check('书籍菜单没有跟着回来', state.sheet === 0, JSON.stringify(state));

  // ---- a plain shelf back still leaves: it is the root page ----
  const shelfBack = await page.evaluate(() => window.__wailsBack());
  check('空书架上的返回仍然交给系统（第二次才退出）', shelfBack === false, 'handled=' + shelfBack);

  // ---- and it can be re-entered: the sentinel is not stuck ----
  const again = await enterSelection();
  check('可以再次进入多选', again);
  const second = await page.evaluate(() => window.__wailsBack());
  await sleep(400);
  const after = await page.evaluate(() => ({
    bar: document.querySelectorAll('.lib-selectbar').length,
    path: location.pathname,
  }));
  check(
    '再次进入多选后返回同样只退多选',
    second === true && after.bar === 0 && after.path === '/',
    JSON.stringify({ second, after }),
  );

  check('没有 JS 错误', errors.length === 0, errors.join(' | '));

  await page.screenshot({ path: __tmp + '/shelf-back-final.png' });
  await ctx.close();
  await browser.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
