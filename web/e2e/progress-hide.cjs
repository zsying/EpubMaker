// Gate for the last-chance progress save.
//
// Both modes write the reading position on a debounce — 600ms when paging,
// 800ms when scrolling. That is fine while the page stays up, and useless the
// moment it doesn't: a phone freezes a backgrounded WebView immediately, so the
// timer never runs and the page the reader was on is the page the app forgets.
//
//   P1  a page turned 250ms ago is written when the page is hidden
//       (`pagehide` — the tab closing or being navigated away)
//   P2  and when the document goes invisible (visibilitychange — Home or
//       another app; the case a phone actually takes)
//   P3  the same holds while scrolling, where the debounce is 800ms
//
// Each case asserts the save did NOT happen on its own before the event, so a
// pass cannot come from the timer arriving early.
//
// Run: node web/e2e/run.cjs progress-hide
// Needs the built frontend served at localhost:4173:
//   cd web && ../node_modules/.bin/vite preview --port 4173 --strictPort
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const BASE = 'http://localhost:4173';
const PHONE = { width: 390, height: 844 };

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  await ctx.route('**/wails/runtime.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body:
        'export const Dialogs = { OpenFile: async () => null };\n' +
        'export const Call = { ByName: async () => null };\n',
    }),
  );

  await ctx.addInitScript(
    ({ fx }) => {
      localStorage.setItem('epubmaker.fontSize', '19');
      window.__saves = [];
      const backend = {
        Paths: async () => ({
          appHome: '',
          configFile: '',
          dataDir: '',
          exportDir: '',
          logDir: '',
          dbFile: '',
        }),
        ListBooks: async () => [fx.book],
        GetBook: async () => fx.book,
        ListChapters: async () => fx.chapters,
        BookTOC: async () => fx.toc,
        RenderChapter: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
        ChapterSource: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
        GetProgress: async () => null,
        // Every write is kept, with the moment it landed: the whole point of
        // this gate is telling a flush apart from a timer.
        SaveProgress: async (bookId, chapterId, positionOffset, pageCount) => {
          window.__saves.push({ bookId, chapterId, positionOffset, pageCount, at: Date.now() });
          return window.__saves[window.__saves.length - 1];
        },
        ListBookmarks: async () => [],
        ListAnnotations: async () => [],
        ListAllBookmarks: async () => [],
        ListAllAnnotations: async () => [],
        AddBookmark: async () => ({ id: 'bm-new', anchor: 0, label: '' }),
        DeleteBookmark: async () => true,
        DictStatus: async () => ({ installed: false, path: '', entries: 0 }),
        ListFonts: async () => [],
        EdgeVoices: async () => [],
      };
      window.go = {
        app: {
          Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
          App: new Proxy(
            { SelectEpubFiles: async () => '' },
            { get: (t, k) => (k in t ? t[k] : async () => '') },
          ),
        },
      };
      window._wails = {};
    },
    { fx: FX },
  );

  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });
  await page.goto(`${BASE}/books/${FX.book.id}/read`);
  await page.waitForSelector('.reader-stage .page-sheet');
  await page.waitForFunction(() => !!document.querySelector('.reader-content p'));
  // Let the open-chapter writes and the first debounce land, then start clean.
  await sleep(1200);
  const clear = () => page.evaluate(() => (window.__saves = []));
  const saves = () => page.evaluate(() => window.__saves.slice());
  const last = async () => {
    const s = await saves();
    return s.length ? s[s.length - 1] : null;
  };
  const hide = () =>
    page.evaluate(() => {
      // The property is a getter on Document.prototype; shadow it for the
      // duration of the event so the listener sees the hidden state a phone
      // would produce. Mirrors what the browser does when the tab is put away.
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));
      delete document.visibilityState;
    });

  // ---------------------------------------------------------------- P1
  await clear();
  await page.keyboard.press('ArrowRight');
  await sleep(250);
  const beforeHide = await last();
  check(
    'the debounce has not written 250ms after a page turn (precondition)',
    beforeHide === null,
    beforeHide ? `wrote ${beforeHide.positionOffset} early` : 'nothing yet',
  );
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await sleep(150);
  const afterPageHide = await last();
  check(
    'pagehide writes the page that was turned 250ms ago',
    !!afterPageHide && afterPageHide.positionOffset > 0,
    afterPageHide ? `offset=${afterPageHide.positionOffset} pages=${afterPageHide.pageCount}` : 'no write',
  );

  // ---------------------------------------------------------------- P2
  await clear();
  await page.keyboard.press('ArrowRight');
  await sleep(250);
  const beforeVis = await last();
  await hide();
  await sleep(150);
  const afterVis = await last();
  check(
    'visibilitychange (hidden) writes it too',
    beforeVis === null && !!afterVis && afterVis.positionOffset > 0,
    afterVis ? `offset=${afterVis.positionOffset}` : 'no write',
  );

  // ---------------------------------------------------------------- P3
  // Scroll mode: the same last chance, over an 800ms debounce.
  // The chrome is driven by state, not by its class -- peeling `chrome-hidden`
  // off leaves a bar that paints but takes no pointer events, so it has to be
  // opened the way a reader opens it.
  const openChrome = async () => {
    for (const y of [PHONE.height / 2, PHONE.height * 0.42, PHONE.height * 0.58]) {
      for (const x of [PHONE.width / 2, PHONE.width / 2 - 70, PHONE.width / 2 + 70]) {
        await page.touchscreen.tap(x, y);
        await sleep(380);
        const open = await page.evaluate(() => {
          const el = document.querySelector('.reader-chrome.top');
          return !!el && !el.classList.contains('chrome-hidden');
        });
        if (open) return true;
        if ((await page.locator('.dict-card').count()) > 0) {
          await page.keyboard.press('Escape');
          await sleep(200);
        }
      }
    }
    return false;
  };
  if (!(await openChrome())) throw new Error('the chrome never opened');
  await page.locator('.reader-chrome .m-tab', { hasText: '设置' }).first().tap();
  await page.waitForSelector('.rd-sheet');
  await page.locator('.rd-sheet button', { hasText: '滚动' }).first().tap();
  await sleep(600);
  const mask = page.locator('.sheet-mask');
  if ((await mask.count()) > 0) {
    await mask.first().tap({ position: { x: 6, y: 6 } });
    await sleep(300);
  }
  await clear();
  await page.evaluate(() => {
    const s = document.querySelector('.reader-main') || document.scrollingElement;
    s.scrollTop = 900;
    s.dispatchEvent(new Event('scroll'));
  });
  await sleep(250);
  const beforeScrollHide = await last();
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await sleep(150);
  const afterScrollHide = await last();
  check(
    'pagehide writes the scrolled position before the 800ms debounce',
    beforeScrollHide === null && !!afterScrollHide && afterScrollHide.positionOffset > 0,
    afterScrollHide ? `offset=${afterScrollHide.positionOffset}` : 'no write',
  );

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await browser.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
