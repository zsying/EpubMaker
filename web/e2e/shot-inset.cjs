// What the phone looks like when the host is edge-to-edge.
//
// The build under test has its `env(safe-area-inset-*)` replaced by fixed
// values (42px top / 24px bottom) -- the numbers an Android 15 device with
// targetSdk 35 hands to a WebView that fills the screen. This script does not
// assert; it takes pictures of the four places where something is pinned to a
// viewport edge, so the layout can be looked at before the real thing ships.
//
// Run: node web/e2e/run.cjs shot-inset
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const BASE = 'http://localhost:4173';
const OUT = __sh + '-inset';
fs.mkdirSync(OUT, { recursive: true });

const PHONE = { width: 360, height: 800 };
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
    deviceScaleFactor: 2,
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
      const backend = {
        Paths: async () => ({
          appHome: '', configFile: '', dataDir: '', exportDir: '', logDir: '', dbFile: '',
        }),
        ListBooks: async () => [fx.book],
        GetBook: async () => fx.book,
        ListChapters: async () => fx.chapters,
        BookTOC: async () => fx.toc,
        RenderChapter: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
        ChapterSource: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
        GetProgress: async () => null,
        SaveProgress: async () => null,
        ListBookmarks: async () => [],
        ListAnnotations: async () => [],
        ListAllBookmarks: async () => [],
        ListAllAnnotations: async () => [],
        DictStatus: async () => ({ installed: true, path: '', entries: 770611 }),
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

  // ---------------------------------------------------------------- shelf
  {
    const page = await ctx.newPage();
    await page.goto(`${BASE}/`);
    await sleep(1500);
    await page.screenshot({ path: `${OUT}/1-shelf.png` });
    const box = await page.evaluate(() => {
      const b = document.querySelector('.lib-select-actions, .mobile-tabs, .m-tabs');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { sel: b.className, bottom: Math.round(window.innerHeight - r.bottom) };
    });
    console.log('shelf bottom bar', JSON.stringify(box));
    await page.close();
  }

  // ----------------------------------------------------------------- paged
  {
    const page = await ctx.newPage();
    await page.goto(`${BASE}/books/${FX.book.id}/read`);
    await page.waitForSelector('.reader-stage .page-sheet');
    await sleep(700);
    await page.screenshot({ path: `${OUT}/2-paged-chrome-closed.png` });

    // Open the chrome the way a finger does.
    await page.touchscreen.tap(PHONE.width / 2, PHONE.height / 2);
    await sleep(500);
    await page.screenshot({ path: `${OUT}/3-paged-chrome-open.png` });

    const geom = await page.evaluate(() => {
      const m = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          top: Math.round(r.top),
          bottom: Math.round(window.innerHeight - r.bottom),
          padTop: cs.paddingTop,
          padBottom: cs.paddingBottom,
        };
      };
      return {
        innerH: window.innerHeight,
        topBar: m('.reader-chrome.top'),
        bottomBar: m('.reader-chrome.bottom'),
      };
    });
    console.log('paged', JSON.stringify(geom));
    await page.close();
  }

  // ---------------------------------------------------------------- scroll
  {
    const page = await ctx.newPage();
    await page.goto(`${BASE}/books/${FX.book.id}/read`);
    await page.waitForSelector('.reader-stage .page-sheet');
    await sleep(600);

    // 设置 -> 滚动 (the phone's own path: the desktop 滚动 button is not there).
    await page.touchscreen.tap(PHONE.width / 2, PHONE.height / 2);
    await sleep(400);
    const setBtn = page.locator('.reader-chrome.bottom button', { hasText: '设置' }).first();
    if (await setBtn.count()) {
      await setBtn.tap();
      await sleep(400);
      const rollBtn = page.locator('button', { hasText: '滚动' }).first();
      if (await rollBtn.count()) {
        await rollBtn.tap();
        await sleep(1200);
      }
    }
    await page.screenshot({ path: `${OUT}/4-scroll.png` });

    const geom = await page.evaluate(() => {
      const head = document.querySelector('.reader-head');
      const bar = document.querySelector('.reader-toolbar');
      const info = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return { top: Math.round(r.top), padTop: cs.paddingTop, bg: cs.backgroundColor };
      };
      return { innerH: window.innerHeight, head: info(head), bar: info(bar) };
    });
    console.log('scroll', JSON.stringify(geom));
    await page.close();
  }

  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
