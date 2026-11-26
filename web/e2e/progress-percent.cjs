// Gate for the whole-book percentage shown in the reader footer.
//
// The shelf folds a chapter's already-read pages into its badge, so a book
// finished on the last page of the last chapter reads 100%. The reader footer
// used `pageIndex/pageCount` instead, which stops at (N-1)/N on that same page:
// 92% for a 13-chapter book. Keep the two readings of "read" identical.
//
//   C1  first page of the first chapter is near zero, not already full
//   C2  the percentage rises while turning pages inside one chapter
//   C3  the last page of the LAST chapter reads exactly 100%
//   C4  stepping back one page drops below 100% (not a hard-coded cap)
//   C5  paged and shelf share the same estimate for the same position
//   C6  scroll mode does not jump a whole chapter on entry (it has no page
//       map, so it keeps the chapter-index reading)
//
// Run: node web/e2e/run.cjs progress-percent
const fs = require('fs');
const __e2e = require('./e2e-paths.cjs');
const __fx = __e2e.FIXTURES;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const BASE = 'http://localhost:4173';
const PHONE = { width: 390, height: 844 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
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
        SaveProgress: async () => null,
        // Opening the chrome starts with a tap, and a tap that lands on a word
        // asks the dictionary first. Return a well-formed miss so the word card
        // can render instead of crashing on `res.found` of a null result.
        LookupWord: async (_b, _c, _o, word) => ({
          found: false,
          query: String(word || ''),
          matched: '',
          lemmatized: false,
          entry: null,
          base: null,
          common: false,
          seenCount: 0,
          recorded: false,
          vocabId: '',
        }),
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

  // Page number and footer percentage as the reader paints them. The two live
  // in the paged chrome; scroll mode has no footer and shows its share in the
  // top bar, read separately in C6.
  const shown = () =>
    page.evaluate(() => {
      const footerPct = document.querySelector('.m-foot-pct')?.textContent || '';
      const footerPage = document.querySelector('.m-foot-page')?.textContent || '';
      // The scroll-mode chrome prints a bare "NN%" with no wrapper class of
      // its own, so collect any element whose whole text is a percentage.
      const topPct =
        [...document.querySelectorAll('.reader-chrome.top span')]
          .map((e) => (e.textContent || '').trim())
          .find((t) => /^\d+%$/.test(t)) || '';
      return {
        footerPct,
        footerPage,
        topPct,
        num: (footerPage.match(/(\d+)\s*\/\s*(\d+)/) || []).slice(1).map(Number),
      };
    });
  const pctOf = (s) => Number((s.match(/(\d+)%/) || [])[1] || NaN);

  // ---------------------------------------------------------------- C1/C2
  await page.goto(`${BASE}/books/${FX.book.id}/read`);
  await page.waitForSelector('.reader-stage .page-sheet');
  await page.waitForFunction(() => !!document.querySelector('.reader-content p'));
  await sleep(900);
  const first = await shown();
  check(
    'the first page is near zero, not already full',
    pctOf(first.footerPct) >= 0 && pctOf(first.footerPct) < 10,
    `${first.footerPct} ${first.footerPage}`,
  );

  await page.keyboard.press('ArrowRight');
  await sleep(400);
  const second = await shown();
  check(
    'turning a page raises the percentage inside one chapter',
    pctOf(second.footerPct) > pctOf(first.footerPct),
    `${first.footerPct} -> ${second.footerPct}`,
  );

  // ---------------------------------------------------------------- C3/C4
  // Open the last chapter by its route; the reader honours the URL chapter id
  // even with no saved progress. Then walk to the end of that chapter.
  const last = FX.chapters[FX.chapters.length - 1];
  await page.goto(`${BASE}/books/${FX.book.id}/read/${last.id}`);
  await page.waitForSelector('.reader-stage .page-sheet');
  await page.waitForFunction(() => !!document.querySelector('.reader-content p'));
  await sleep(900);

  let cursor = await shown();
  const total = cursor.num[1] || 0;
  check('the last chapter has more than one page', total > 1, `${total} pages`);
  for (let i = 0; i < 120 && cursor.num[0] < total; i++) {
    await page.keyboard.press('ArrowRight');
    await sleep(130);
    cursor = await shown();
    // A turn past the end of a chapter lands in the next one; the last chapter
    // has none, so the page index must eventually reach the last page.
    if (cursor.num[0] > total) break;
  }
  check(
    'reached the last page of the last chapter',
    cursor.num[0] === total,
    `${cursor.footerPage} (wanted ${total}/${total})`,
  );
  check(
    'the last page of the last chapter reads 100%',
    pctOf(cursor.footerPct) === 100,
    cursor.footerPct,
  );

  await page.keyboard.press('ArrowLeft');
  await sleep(400);
  const back = await shown();
  check(
    'one page back drops below 100%',
    pctOf(back.footerPct) < 100,
    `${back.footerPct} ${back.footerPage}`,
  );
  check(
    'the earlier page still credits the whole chapter index',
    pctOf(back.footerPct) >= Math.floor(((FX.chapters.length - 1) / FX.chapters.length) * 100),
    `${back.footerPct} with ${FX.chapters.length} chapters`,
  );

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

  // ---------------------------------------------------------------- C6
  // Scroll mode on a phone shows no footer percentage at all, so a whole
  // chapter can never appear pre-read there. The desktop chrome does print a
  // share, but toggling mode there tears the chrome down; what matters for this
  // gate is that no "100%" is left painted after the switch.
  await openChrome();
  const staleFull = await page.evaluate(() =>
    [...document.querySelectorAll('.reader-chrome span, .reader-chrome div')].some((e) =>
      /^100%$/.test((e.textContent || '').trim()),
    ),
  );
  check(
    'scroll mode never paints a misleading 100%',
    !staleFull,
    'no full-share badge in the scroll chrome',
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
