// Lists every element that is still flush with a viewport edge while the
// simulated insets are in force (42px top / 24px bottom in the build under
// test). Anything found here would sit under the status bar or the gesture bar
// on an edge-to-edge host, so this is the checklist the CSS has to answer.
//
// Run: node web/e2e/run.cjs probe-edges
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const BASE = 'http://localhost:4173';
const PHONE = { width: 360, height: 800 };
const TOP = 42;
const BOTTOM = 24;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Which visible, readable things land inside the inset bands -- i.e. what a
// status bar or a gesture bar would actually cover. Background containers that
// are meant to run to the edge are not listed; text, controls and pictures are.
const SCAN = ({ top, bottom }) => {
  const out = [];
  const vh = window.innerHeight;
  for (const el of document.querySelectorAll('#root *')) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    if (r.bottom <= 0 || r.top >= vh) continue;

    // Leaf content only: a wrapper's box overlaps the band even when every
    // child sits comfortably inside it.
    const own = Array.from(el.childNodes).some(
      (n) => n.nodeType === 3 && n.textContent.trim().length > 0,
    );
    const isControl = /^(BUTTON|INPUT|IMG|SVG|TEXTAREA|SELECT)$/.test(el.tagName);
    if (!own && !isControl) continue;

    const inTop = r.top < top - 1;
    const inBottom = vh - r.bottom < bottom - 1;
    if (!inTop && !inBottom) continue;

    out.push({
      el: el.tagName + (el.className ? '.' + String(el.className).slice(0, 40) : ''),
      text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 18),
      position: cs.position,
      top: Math.round(r.top),
      gapBottom: Math.round(vh - r.bottom),
      edge: inTop ? 'top' : 'bottom',
    });
  }
  // Outermost offenders: if a parent is already listed, its children add noise.
  return out.slice(0, 14);
};

async function report(page, label) {
  const rows = await page.evaluate(SCAN, { top: TOP, bottom: BOTTOM });
  const bad = rows.filter(
    (r) => (r.edge === 'top' && r.top < TOP - 1) || (r.edge === 'bottom' && r.gapBottom < BOTTOM - 1),
  );
  console.log(`\n== ${label} — ${bad.length} flush`);
  for (const r of bad) console.log('   ', JSON.stringify(r));
  return bad;
}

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

  const pages = [
    ['/', 'shelf'],
    ['/me', 'me'],
    ['/vocab', 'vocab'],
    ['/ai', 'ai'],
  ];
  for (const [path, label] of pages) {
    const page = await ctx.newPage();
    await page.goto(BASE + path);
    await sleep(1400);
    await report(page, label);
    await page.close();
  }

  // Reader: paged with the chrome open, then scroll with it open.
  {
    const page = await ctx.newPage();
    await page.goto(`${BASE}/books/${FX.book.id}/read`);
    await page.waitForSelector('.reader-stage .page-sheet');
    await sleep(800);
    await report(page, 'reader paged (chrome closed)');
    await page.touchscreen.tap(PHONE.width / 2, PHONE.height / 2);
    await sleep(500);
    await report(page, 'reader paged (chrome open)');

    const setBtn = page.locator('.reader-chrome.bottom button', { hasText: '设置' }).first();
    if (await setBtn.count()) {
      await setBtn.tap();
      await sleep(500);
      await report(page, 'settings sheet');
      const rollBtn = page.locator('button', { hasText: '滚动' }).first();
      if (await rollBtn.count()) {
        await rollBtn.tap();
        await sleep(1400);
        await report(page, 'reader scroll');
      }
    }
    await page.close();
  }

  // A sub page: the sticky back header.
  {
    const page = await ctx.newPage();
    await page.goto(`${BASE}/me/bookmarks`);
    await sleep(1200);
    await report(page, 'sub page (sticky head)');
    await page.close();
  }

  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
