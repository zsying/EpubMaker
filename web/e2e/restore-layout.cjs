// Gate for keeping the TEXT, not the page number, when pagination changes
// underneath the reader.
//
// The offset map is rebuilt on every measure. Reading "the offset of the page I
// am on" out of the map AFTER the rebuild answers with whatever text the page
// number has just been given, so a re-flow silently swaps the page under the
// reader — and the position it then saves is the swapped one. On a phone that
// was the difference between reopening 邓小平时代 at 第16章's page and reopening
// it twenty pages early (ADR-60): the first measure after a mount came out at
// 101 pages, the second at 119, and the second kept page 98 of the first.
//
// Dragging the window narrow re-paginates deterministically, so the invariant
// can be asserted without waiting for a font:
//
//   R1  the re-flow really happened, and by several pages
//   R2  the page it saved afterwards still contains the offset it was showing
//   R3  and it wrote that offset down at all, rather than keeping the old one
//
// Run: node web/e2e/run.cjs restore-layout
// Needs the built frontend served at localhost:4173:
//   cd web && ../node_modules/.bin/vite preview --port 4173 --strictPort
const fs = require('fs');
const __e2e = require('./e2e-paths.cjs');
const __fx = __e2e.FIXTURES;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const BASE = 'http://localhost:4173';
// Narrow enough for one page per screen: a two-page spread snaps to an even
// page index, which can hide a one-page drift — exactly the size of the bug.
const WIDE = { width: 720, height: 900 };
// Far narrower: a one-page spread at 720 is ~1000 characters, so the shift has
// to be worth several pages before "keep the page number" and "keep the text"
// can be told apart at all.
const NARROW = { width: 430, height: 900 };

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });
  const ctx = await browser.newContext({ viewport: WIDE });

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
      window.__saves = [];
      // Where the reader has to come back to, stashed for the reload below.
      const saved = () => {
        const off = Number(localStorage.getItem('__rl_off') || 0);
        if (!off) return null;
        return {
          bookId: fx.book.id,
          chapterId: localStorage.getItem('__rl_cid') || fx.chapters[0].id,
          positionOffset: off,
          pageCount: 0,
          updatedAt: '',
        };
      };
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
        GetProgress: () => saved(),
        SaveProgress: async (bookId, chapterId, positionOffset, pageCount) => {
          window.__saves.push({ positionOffset, pageCount });
          return { bookId, chapterId, positionOffset, pageCount, updatedAt: '' };
        },
        ListBookmarks: async () => [],
        ListAnnotations: async () => [],
        ListAllBookmarks: async () => [],
        ListAllAnnotations: async () => [],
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

  const read = () =>
    page.evaluate(() => {
      const foot = (document.querySelector('.m-foot')?.textContent || '').replace(/\s+/g, '');
      let m = foot.match(/第(\d+)\/(\d+)页/);
      if (!m) {
        const sheet = document.querySelector('.page-sheet');
        m = (sheet?.querySelector('.page-num')?.textContent || '').match(/(\d+)\s*\/\s*(\d+)/);
      }
      const saves = window.__saves;
      const last = saves.length ? saves[saves.length - 1] : null;
      return {
        page: m ? Number(m[1]) : null,
        pages: m ? Number(m[2]) : null,
        saved: last ? last.positionOffset : null,
      };
    });

  const open = async () => {
    await page.goto(`${BASE}/books/${FX.book.id}/read`);
    await page.waitForSelector('.reader-stage .page-sheet');
    await page.waitForFunction(() => !!document.querySelector('.reader-content p'));
    await sleep(1400);
  };

  // First visit: measure the chapter the same way the offsets do, then aim a
  // little past the middle of it.
  await open();
  const len = await page.evaluate(
    () => (document.querySelector('.reader-content')?.textContent || '').length,
  );
  const offset = Math.round(len * 0.55);
  await page.evaluate(
    ({ off, cid }) => {
      localStorage.setItem('__rl_off', String(off));
      localStorage.setItem('__rl_cid', cid);
    },
    { off: offset, cid: FX.chapters[0].id },
  );

  // Second visit: it has to come back there.
  await open();
  const landed = await read();
  check(
    'the reader restored into the middle of the chapter',
    landed.page !== null && landed.pages > 3 && landed.page > 1,
    JSON.stringify(landed),
  );

  // Re-flow under it: same height, narrower page, more pages.
  const before = await read();
  await page.evaluate(() => (window.__saves = []));
  await page.setViewportSize(NARROW);
  await sleep(1600); // measure + the 600ms progress debounce
  const after = await read();

  console.log('  before', JSON.stringify(before));
  console.log('  after ', JSON.stringify(after));

  const pageSize = after.pages ? Math.ceil(len / after.pages) : 0;
  check(
    'R1 the pagination really changed, by several pages',
    before.pages !== null && after.pages !== null && after.pages >= before.pages + 3,
    `${before.pages} -> ${after.pages} (page ~${pageSize} chars)`,
  );
  // The page holding the same text starts at or before the old offset and runs
  // past it. A reader that kept the page NUMBER instead ends up a long way
  // earlier, which is the drift this gate exists to catch.
  check(
    'R2 the page it saved still contains the text it was showing',
    before.saved !== null &&
      after.saved !== null &&
      after.saved <= before.saved &&
      before.saved < after.saved + Math.ceil(pageSize * 1.5),
    `${before.saved} -> ${after.saved} (page starts at ${after.saved}, size ${pageSize})`,
  );
  check(
    'R3 and it wrote the surviving offset down',
    after.saved !== null,
    after.saved === null ? 'nothing saved after the re-flow' : `saved ${after.saved}`,
  );

  await browser.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
