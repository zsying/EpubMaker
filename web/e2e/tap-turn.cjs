// Gate for 点两侧翻页: the opt-in tap zones, added November 2026.
//
// ADR-43 shipped "a tap never turns a page" because a zone wide enough to hit
// eats the first characters of every line. This change does not relitigate
// that — it hands the trade-off to the reader as a switch. The gate therefore
// has to pin three different things:
//
//   T1  the zones work when on (left back, right forward), and the middle still
//       opens the chrome — that is the only thing keeping the feature usable.
//   T2  the zones beat the word lookup. They have to: text lives inside an 18%
//       strip, and a lookup that won would leave the switch answering only on
//       the 22px margin nobody aims at. If this ever flips, the feature is dead
//       even though T1 stays green.
//   T3  off means off. The reader who liked ADR-43's feel must get exactly the
//       old behaviour back, not "mostly off".
//
// Plus two guards on the neighbours this could damage: a long press on a word
// inside a zone still selects (it must never turn), and scroll mode ignores the
// zones (there is no next page to turn towards there).
//
// Run: node web/e2e/run.cjs tap-turn
// Needs the built frontend served at localhost:4173:
//   cd web && ../node_modules/.bin/vite preview --port 4173 --strictPort
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const BASE = 'http://localhost:4173';
const SHOTS = __sh;
fs.mkdirSync(SHOTS, { recursive: true });

const PHONE = { width: 390, height: 844 };
const HTML = FX.html[FX.chapters[0].id];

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
        SaveProgress: async (bookId, chapterId, positionOffset, pageCount) => {
          window.__saved = { bookId, chapterId, positionOffset, pageCount };
          return window.__saved;
        },
        ListBookmarks: async () => [],
        ListAnnotations: async () => [],
        ListAllBookmarks: async () => [],
        ListAllAnnotations: async () => [],
        AddBookmark: async () => ({ id: 'bm-new', anchor: 0, label: '' }),
        DeleteBookmark: async () => true,
        DictStatus: async () => ({ installed: true, path: '', entries: 770611 }),
        ListFonts: async () => [],
        EdgeVoices: async () => [],
        LookupWord: async (b, c, o, word) => ({
          found: true,
          query: word,
          matched: word,
          lemmatized: false,
          entry: {
            word,
            phonetic: '',
            translation: 'n. 测试',
            definition: '',
            pos: 'n',
            tag: '',
            collins: 1,
            frq: 1,
            bnc: 1,
          },
          common: false,
          seenCount: 1,
          recorded: false,
          vocabId: '',
        }),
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

  // `prefs` is written before the app boots, the way the settings pages write
  // it. tapTurn: undefined leaves the key absent (= the shipped default).
  const openReader = async (prefs = {}) => {
    const page = await ctx.newPage();
    page.on('console', (m) => {
      if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
    });
    await page.addInitScript(
      ({ html, cid, prefs }) => {
        window.__html = {};
        window.__html[cid] = html;
        for (const [k, v] of Object.entries(prefs)) {
          if (v === null) localStorage.removeItem(k);
          else localStorage.setItem(k, v);
        }
      },
      { html: HTML, cid: FX.chapters[0].id, prefs },
    );
    await page.goto(`${BASE}/books/${FX.book.id}/read`);
    await page.waitForSelector('.reader-stage .page-sheet');
    await page.waitForFunction(() => !!document.querySelector('.reader-content p'));
    await sleep(500);
    return page;
  };

  const pageNum = (page) =>
    page.evaluate(() => {
      const el = document.querySelector('.page-sheet .page-num');
      return el ? parseInt(String(el.textContent).split('/')[0], 10) : NaN;
    });
  const topBarOpen = (page) =>
    page.evaluate(() => {
      const el = document.querySelector('.reader-chrome.top');
      return !!el && !el.classList.contains('chrome-hidden');
    });
  const dictOpen = (page) => page.evaluate(() => !!document.querySelector('.dict-card'));

  // The zone geometry comes from the DOM, never from a screenshot estimate: the
  // checks below are only meaningful if the taps really land where the code
  // thinks the strip is.
  const geo = (page) =>
    page.evaluate(() => {
      const spread = document.querySelector('.reader-spread').getBoundingClientRect();
      const sheet = document.querySelector('.page-sheet').getBoundingClientRect();
      const p = document.querySelector('.reader-content p');
      const pr = p ? p.getBoundingClientRect() : null;
      return {
        left: spread.left,
        right: spread.right,
        top: spread.top,
        bottom: spread.bottom,
        sheetW: sheet.width,
        paraLeft: pr ? pr.left : 0,
        paraTop: pr ? pr.top : 0,
      };
    });

  const makeTap = async (page) => {
    const cdp = await ctx.newCDPSession(page);
    return async (x, y, ms = 80) => {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await sleep(ms);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await sleep(470);
    };
  };

  // The first character of a paragraph that is ON SCREEN and INSIDE the left
  // strip. Measured from a real Range, not from the paragraph box: page 2 starts
  // mid-paragraph, so the box coords taken on page 1 point at nothing (they did,
  // and the 620ms press landed on blank paper and turned the page).
  const firstCharPoint = (page) =>
    page.evaluate(() => {
      const spread = document.querySelector('.reader-spread').getBoundingClientRect();
      const sheet = document.querySelector('.page-sheet').getBoundingClientRect();
      const maxX = spread.left + sheet.width * 0.18;
      for (const p of document.querySelectorAll('.reader-content p')) {
        const node = p.firstChild;
        if (!node || node.nodeType !== 3 || !(node.textContent || '').trim()) continue;
        const r = document.createRange();
        r.setStart(node, 0);
        r.setEnd(node, Math.min(2, node.textContent.trim().length));
        const b = r.getBoundingClientRect();
        if (!b.width || !b.height) continue;
        if (b.left < spread.left + 2) continue;
        if (b.right > maxX) continue;
        if (b.top < spread.top + 40 || b.bottom > spread.bottom - 40) continue;
        return { x: b.left + b.width / 2, y: b.top + b.height / 2, left: Math.round(b.left) };
      }
      return null;
    });

  // ---------------------------------------------------------------- T1
  // On: the zones turn, the middle does not.
  {
    const page = await openReader({
      'epubmaker.readMode.v2': 'paged',
      'epubmaker.tapTurn': '1',
    });
    const g = await geo(page);
    const tap = await makeTap(page);
    const y = (g.top + g.bottom) / 2;
    const edge = g.sheetW * 0.09; // inside the 18% strip, away from its border
    // The chrome check needs a spot with no word under it: a tap on text is a
    // lookup, and a lookup never opens the chrome — that is ADR-43, not this
    // change. The gap at the foot of the page is the honest target.
    const blankY = g.bottom - 30;

    const p0 = await pageNum(page);
    await tap(g.right - edge, y);
    const p1 = await pageNum(page);
    check('a tap on the right strip turns forward', p1 === p0 + 1, `${p0} -> ${p1}`);
    check('and it did not open the chrome', !(await topBarOpen(page)), '');

    await tap(g.left + edge, y);
    const p2 = await pageNum(page);
    check('a tap on the left strip turns back', p2 === p0, `${p1} -> ${p2}`);

    await tap((g.left + g.right) / 2, blankY);
    check('a tap in the middle still opens the chrome', await topBarOpen(page), '');
    check(
      'and the middle tap did not turn the page',
      (await pageNum(page)) === p2,
      `${p2} -> ${await pageNum(page)}`,
    );
    await page.screenshot({ path: `${SHOTS}/tap-turn-on.png` });
    await page.close();
  }

  // ---------------------------------------------------------------- T2
  // On: the strip beats the word lookup, and a press still selects.
  {
    const page = await openReader({
      'epubmaker.readMode.v2': 'paged',
      'epubmaker.tapTurn': '1',
    });
    const g = await geo(page);
    const tap = await makeTap(page);
    const y = (g.top + g.bottom) / 2;
    // The first characters of a paragraph inside the left strip, on whichever
    // page is currently shown.
    let hit = await firstCharPoint(page);
    check(
      'precondition: the first character sits inside the left strip',
      !!hit,
      hit ? `x=${Math.round(hit.x)} strip=${Math.round(g.sheetW * 0.18)} sheet=${Math.round(g.sheetW)}` : 'no paragraph in the strip',
    );

    // Forward first: on page 1 there is nowhere to go back to, and a turn that
    // cannot happen proves nothing about the router.
    const p0 = await pageNum(page);
    await tap(g.right - g.sheetW * 0.09, y);
    const p1 = await pageNum(page);
    check('precondition: the reader is now on page 2', p1 === p0 + 1, `${p0} -> ${p1}`);

    // Re-measure: this is a different page, and a different paragraph.
    hit = await firstCharPoint(page);
    await tap(hit.x, hit.y);
    check(
      'a tap on a word inside the strip turns the page',
      (await pageNum(page)) === p0,
      `${p1} -> ${await pageNum(page)}`,
    );
    check('and no dictionary card appears', !(await dictOpen(page)), '');

    // Back to page 2 to press on a word there: a press is a selection, and a
    // selection must never turn the page.
    await tap(g.right - g.sheetW * 0.09, y);
    const back = await pageNum(page);
    const press = await firstCharPoint(page);
    await tap(press.x, press.y, 620);
    const sel = await page.evaluate(() => (window.getSelection()?.toString() || '').length);
    check(
      'a long press on that word still selects it instead of turning',
      sel > 0 && (await pageNum(page)) === back,
      `selectionLen=${sel} page=${back}->${await pageNum(page)}`,
    );
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await page.screenshot({ path: `${SHOTS}/tap-turn-word.png` });
    await page.close();
  }

  // ---------------------------------------------------------------- T3a
  // A fresh install has no key at all. It must behave like "off": the zones are
  // opt-in, and ADR-43's feel is what a reader gets before asking.
  {
    // The context is shared, so localStorage is too: a page opened after T1
    // would inherit its '1'. Deleting the key is what makes this "fresh".
    const page = await openReader({ 'epubmaker.readMode.v2': 'paged', 'epubmaker.tapTurn': null });
    const g = await geo(page);
    const tap = await makeTap(page);
    const p0 = await pageNum(page);
    const bar0 = await topBarOpen(page);
    await tap(g.right - g.sheetW * 0.09, g.bottom - 30);
    check(
      'no key set: a strip tap does not turn the page',
      (await pageNum(page)) === p0,
      `${p0} -> ${await pageNum(page)}`,
    );
    check(
      'no key set: it opens the chrome, the old way',
      (await topBarOpen(page)) !== bar0,
      `chrome ${bar0} -> ${await topBarOpen(page)}`,
    );
    const stored = await page.evaluate(() => localStorage.getItem('epubmaker.tapTurn'));
    check('the reader wrote the default down rather than leaving it absent', stored === '0', `stored=${stored}`);
    await page.close();
  }

  // ---------------------------------------------------------------- T3
  // Explicitly off: exactly the ADR-43 behaviour. Each strip gets its own page:
  // once the chrome is open its bottom bar covers the foot of the page, and the
  // second tap would land on the bar (it did).
  for (const side of ['right', 'left']) {
    const page = await openReader({
      'epubmaker.readMode.v2': 'paged',
      'epubmaker.tapTurn': '0',
    });
    const g = await geo(page);
    const tap = await makeTap(page);
    const edge = g.sheetW * 0.09;
    // The foot of the page: the assertion is about the chrome, so the tap must
    // not land on a word and be answered by a lookup instead.
    const y = g.bottom - 30;
    const p0 = await pageNum(page);
    const bar0 = await topBarOpen(page);

    await tap(side === 'right' ? g.right - edge : g.left + edge, y);
    check(
      `switched off, a tap on the ${side} strip does not turn the page`,
      (await pageNum(page)) === p0,
      `${p0} -> ${await pageNum(page)}`,
    );
    check(
      `switched off, the ${side} strip opens the chrome instead`,
      (await topBarOpen(page)) !== bar0,
      `chrome ${bar0} -> ${await topBarOpen(page)}`,
    );
    await page.screenshot({ path: `${SHOTS}/tap-turn-off-${side}.png` });
    await page.close();
  }

  // ---------------------------------------------------------------- T4
  // Scroll mode ignores the zones: on, a tap on the side answers nothing.
  {
    const page = await ctx.newPage();
    await page.addInitScript(
      ({ html, cid }) => {
        localStorage.setItem('epubmaker.fontSize', '19');
        localStorage.setItem('epubmaker.readMode.v2', 'scroll');
        localStorage.setItem('epubmaker.tapTurn', '1');
        window.__html = {};
        window.__html[cid] = html;
      },
      { html: HTML, cid: FX.chapters[0].id },
    );
    await page.goto(`${BASE}/books/${FX.book.id}/read`);
    await page.waitForSelector('.reader-main');
    await sleep(600);
    const box = await page.evaluate(() => {
      const m = document.querySelector('.reader-main').getBoundingClientRect();
      return { left: m.left, right: m.right, top: m.top, h: m.height };
    });
    const tap = await makeTap(page);
    const chapterOf = () =>
      page.evaluate(
        () => document.querySelector('.reader-chrome.top')?.textContent?.trim().slice(0, 20) ?? '',
      );
    const before = await chapterOf();
    const top0 = await page.evaluate(() => document.querySelector('.reader-main').scrollTop);

    await tap(box.right - 20, box.top + box.h * 0.5);
    const afterChapter = await chapterOf();
    const chromeAfterSide = await topBarOpen(page);
    check(
      'scroll mode: a tap on the right side neither turns nor changes chapter',
      afterChapter === before,
      `${before} -> ${afterChapter} chrome=${chromeAfterSide}`,
    );
    check(
      'scroll mode: it stays where it was',
      (await page.evaluate(() => document.querySelector('.reader-main').scrollTop)) === top0,
      '',
    );
    await page.close();
  }

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
