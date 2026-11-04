// Gate for three phone-side defects found by reading the code in November 2026.
//
// Each block pins one of them, and each was written to FAIL first:
//
//   H1  a long press that selects nothing must still count as a tap. Pressing
//       blank paper for 600ms and lifting used to do nothing at all: the hold
//       timer fired, the hit test found no word, and the release was refused by
//       the tap-time ceiling. The comment in Reader.tsx says the opposite.
//   H2  an image finishing its load must not cancel the swipe already under the
//       finger. Image load -> scheduleMeasure -> setPageCount -> the gesture
//       effect re-registers -> its cleanup pins the page back and the closure's
//       `active` is gone, so the rest of the gesture is dead.
//   H3  a viewport change must still re-paginate once the field has lost focus.
//       `readViewport().keyboard` is `isEditableFocused()`, and Android does not
//       clear activeElement when the soft keyboard goes away, so the "don't
//       re-paginate while typing" guard stayed up forever.
//
// Run: node web/e2e/run.cjs tap-hold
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

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DOT =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

// H1: a picture the finger can land on. It is already loaded (fixed box), so the
// only variable is how long the finger stays.
const HTML_HOLD = `<h1>Hold On Blank Paper</h1>
<p>A short paragraph, so the page holds one column and nothing else.</p>
<p><img src="/img/dot.png" style="display:block;width:240px;height:280px" alt=""></p>`;

// H2: the fixture chapter (ten pages of prose) with pictures in FRONT of the
// text that have no dimensions in the markup — until they arrive they occupy
// nothing, so their load really does change the page count of a chapter already
// on screen. In front, not at the end: `lastTextPage()` counts the page the last
// piece of TEXT sits on, so pictures appended after the prose overflow into
// columns the reader can never reach and the count never moves. Four of them,
// because `.reader-paged .reader-content img` is capped at `max-height: 100%` —
// one picture is worth at most one column.
const HTML_SLOW =
  '<p>' +
  '<img src="/img/slow.png" alt="">'.repeat(4) +
  '</p>' +
  FX.html[FX.chapters[0].id];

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

  await ctx.route('**/img/dot.png', (route) =>
    route.fulfill({ contentType: 'image/png', body: Buffer.from(DOT, 'base64') }),
  );
  // Held open by the test, not by a timer: H2 needs the load to land at a known
  // point inside the swipe, and no delay value is reliable enough for that.
  let releaseSlow = () => {};
  const slowGate = new Promise((resolve) => (releaseSlow = resolve));
  await ctx.route('**/img/slow.png', async (route) => {
    await slowGate;
    await route.fulfill({
      contentType: 'image/svg+xml',
      // Sized under the column's `max-height` so the picture is drawn at its
      // own size instead of being clamped to one column.
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"></svg>',
    });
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
        RenderChapter: async (_b, cid) => ({
          title: '',
          html: (window.__html && window.__html[cid]) ?? (fx.html[cid] || ''),
        }),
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

  const openReader = async (html) => {
    const page = await ctx.newPage();
    page.on('console', (m) => {
      if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
    });
    await page.addInitScript(
      ({ cid, html }) => {
        window.__html = {};
        window.__html[cid] = html;
      },
      { cid: FX.chapters[0].id, html },
    );
    await page.goto(`${BASE}/books/${FX.book.id}/read`);
    await page.waitForSelector('.reader-stage .page-sheet');
    await page.waitForFunction(() => !!document.querySelector('.reader-content p'));
    await sleep(500);
    return page;
  };

  // The phone renders two bars (top and bottom), both carrying chrome-hidden
  // when they are away. Asking for "the top one is visible" keeps the assertion
  // about the state and not about how many bars happen to exist.
  const topBarOpen = async (page) =>
    page.evaluate(() => {
      const el = document.querySelector('.reader-chrome.top');
      return !!el && !el.classList.contains('chrome-hidden');
    });
  const pageNum = (page) =>
    page.evaluate(() => {
      const el = document.querySelector('.page-sheet .page-num');
      return el ? el.textContent : '';
    });

  // ---------------------------------------------------------------- H1
  // A hold that selects nothing is still a tap.
  {
    const page = await openReader(HTML_HOLD);
    await page.waitForFunction(() => {
      const i = document.querySelector('.reader-content img');
      return !!i && i.complete && i.naturalWidth > 0;
    });
    await sleep(300);
    const cdp = await ctx.newCDPSession(page);
    const box = await page.evaluate(() => {
      const r = document.querySelector('.reader-content img').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    const tap = async (ms) => {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: box.x, y: box.y }],
      });
      await sleep(ms);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await sleep(420);
    };

    await tap(90);
    check('a short tap on a picture opens the chrome', await topBarOpen(page), '');
    await tap(90);
    check('a second short tap closes it again', !(await topBarOpen(page)), '');

    // The hold: 620ms on the same spot, past TAP_MS (500), selecting nothing —
    // there is no word on a picture to select.
    await tap(620);
    const selected = await page.evaluate(() => (window.getSelection()?.toString() || '').length);
    check(
      'a 620ms hold with no selection still counts as a tap',
      await topBarOpen(page),
      `selectionLen=${selected}`,
    );
    await page.screenshot({ path: `${SHOTS}/tap-hold-h1.png` });
    await page.close();
  }

  // ---------------------------------------------------------------- H2
  // The picture lands mid-swipe and must not take the gesture away.
  {
    const page = await openReader(HTML_SLOW);
    const cdp = await ctx.newCDPSession(page);
    const before = await pageNum(page);
    const sheetsBefore = await page.evaluate(() => document.querySelectorAll('.page-sheet').length);

    const y = Math.round(PHONE.height * 0.5);
    const x1 = PHONE.width - 55;
    const x2 = 55;
    const N = 25;
    const step = async (i) => {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x1 + ((x2 - x1) * i) / N, y }],
      });
      await sleep(16);
    };
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: x1, y }],
    });
    for (let i = 1; i <= 8; i++) await step(i);
    // Let the picture in while the finger is still on the page: this is the
    // measure that changes the page count under the running gesture.
    releaseSlow();
    await sleep(260);
    // Read while the finger is still down: if the count did not move, the case
    // was never set up and a green result would mean nothing.
    const mid = await pageNum(page);
    for (let i = 9; i <= N; i++) await step(i);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(800);

    const after = await pageNum(page);
    const sheetsAfter = await page.evaluate(() => document.querySelectorAll('.page-sheet').length);
    const imgLoaded = await page.evaluate(
      () => !!document.querySelector('.reader-content img')?.complete,
    );
    // The page number, not the whole "1 / 14" label: the total moves when the
    // pictures arrive, so comparing the strings would count that as a turn.
    const cur = (s) => parseInt(String(s).split('/')[0], 10);
    check(
      'the page count really moved mid-gesture (precondition)',
      mid !== before,
      `${before} -> ${mid} imgLoaded=${imgLoaded} sheets=${sheetsBefore}->${sheetsAfter}`,
    );
    check(
      'a swipe still turns the page when an image loads mid-gesture',
      cur(after) === cur(before) + 1,
      `${before} -> ${after} (page ${cur(before)} -> ${cur(after)})`,
    );
    await page.screenshot({ path: `${SHOTS}/tap-hold-h2.png` });
    await page.close();
  }

  // ---------------------------------------------------------------- H3
  // Focus that outlives the keyboard must not freeze the geometry.
  {
    const page = await openReader(HTML_HOLD);
    await sleep(300);
    const h0 = await page.evaluate(() =>
      Math.round(document.querySelector('.reader-spread').getBoundingClientRect().height),
    );

    // A field left focused the way a composer leaves it behind: Android keeps
    // activeElement when the soft keyboard is dismissed.
    await page.evaluate(() => {
      const i = document.createElement('input');
      i.id = 'fake-composer';
      i.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.body.appendChild(i);
      i.focus();
    });
    // The viewport shrinks (a smaller window, a split screen): the guard reads
    // this as "the keyboard just opened" and refuses to re-paginate.
    await page.setViewportSize({ width: PHONE.width, height: 600 });
    await sleep(400);
    const hShrunk = await page.evaluate(() =>
      Math.round(document.querySelector('.reader-spread').getBoundingClientRect().height),
    );

    // The keyboard goes away — the field keeps focus, which is the whole point.
    await page.evaluate(() => document.getElementById('fake-composer').blur());
    await sleep(500);
    const hAfter = await page.evaluate(() =>
      Math.round(document.querySelector('.reader-spread').getBoundingClientRect().height),
    );

    check(
      'the page re-paginates to the new viewport once the field is done',
      Math.abs(hAfter - 600) <= 24,
      `start=${h0} whileFocused=${hShrunk} afterBlur=${hAfter} viewport=600`,
    );
    await page.screenshot({ path: `${SHOTS}/tap-hold-h3.png` });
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
