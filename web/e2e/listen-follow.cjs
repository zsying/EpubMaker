// 听书 follows the voice — and stops following when the reader turns away.
//
// The claim being tested is the one the reader actually feels:
//   - a session paints a band on the sentence it is reading;
//   - turning a page by hand stops the page chasing the voice (otherwise the
//     swipe looks like it never happened: the next sentence re-paged a second
//     later);
//   - while away, the voice keeps reading and the page stays where the reader
//     put it;
//   - the bar offers the way back, and that way back is where the voice is now,
//     not where it was when the reader left;
//   - a sentence start, once back in the band's care, turns the page again.
//
// The engine is faked at window.__epubTts — the seam readAloud.ts installs for
// the Java bridge — so every "the engine says sentence N started" below is the
// real handler being called with a real TtsEvent, not a UI shortcut.
//
// Run: node web/e2e/run.cjs listen-follow
// Needs a built bundle on http://localhost:4173.
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const BOOK = FX.book;
const CHAPTER = FX.chapters[1];

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

// Synthetic swipes, same shape as pageturn-drag.cjs: all the events of one
// gesture are dispatched in a single task, so timing is not a variable.
const TOUCH = `
(() => {
  const fire = (el, type, x, y) => {
    const t = new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
    el.dispatchEvent(
      new TouchEvent(type, {
        bubbles: true,
        cancelable: true,
        touches: type === 'touchend' ? [] : [t],
        targetTouches: type === 'touchend' ? [] : [t],
        changedTouches: [t],
      }),
    );
  };
  window.__swipe = (x0, y0, x1, y1, steps = 10) => {
    const el = document.querySelector('.reader-stage');
    fire(el, 'touchstart', x0, y0);
    for (let i = 1; i <= steps; i++) {
      fire(el, 'touchmove', x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps);
    }
    fire(el, 'touchend', x1, y1);
  };
})();
`;

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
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
      window.__tts = { calls: [] };
      const rec =
        (m, ret) =>
        (...args) => {
          window.__tts.calls.push({ m, args });
          return ret;
        };
      window.EpubMakerTts = {
        prepare: rec('prepare'),
        speak: rec('speak'),
        clear: rec('clear'),
        status: rec('status', JSON.stringify({ ready: true, error: '', rate: 1, voice: '' })),
        voices: rec('voices', '[]'),
        setVoice: rec('setVoice'),
        setNowPlaying: rec('setNowPlaying'),
        shutdown: rec('shutdown'),
      };

      const chapter = (_b, c) => ({ title: '', html: fx.html[c] || '' });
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
        RenderChapter: chapter,
        ChapterSource: chapter,
        GetProgress: async () => null,
        SaveProgress: async () => null,
        ListBookmarks: async () => [],
        ListAnnotations: async () => [],
        DictStatus: async () => ({ installed: true, path: '', entries: 770611 }),
        VocabStats: async () => ({ total: 0, new: 0, learning: 0, known: 0, ignored: 0, due: 0 }),
        ListProgress: async () => [],
      };
      window.go = {
        app: {
          Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
          App: new Proxy({}, { get: () => async () => '' }),
        },
      };
      window._wails = {};
      localStorage.setItem('epubmaker.fontSize', '19');
      localStorage.setItem('epubmaker.readMode.v2', 'paged');
    },
    { fx: FX },
  );

  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });

  await page.goto(`http://localhost:4173/books/${BOOK.id}/read/${CHAPTER.id}`);
  await page.waitForSelector('.reader');
  await page.addScriptTag({ content: TOUCH });
  await page.waitForSelector('.page-sheet .page-num');
  await page.waitForTimeout(400);

  const num = () =>
    page.evaluate(() => {
      const el = document.querySelector('.page-sheet .page-num');
      const m = (el?.textContent || '').match(/(\d+)/);
      return m ? Number(m[1]) : -1;
    });
  const marks = () => page.evaluate(() => document.querySelectorAll('.listen-marks > span').length);
  const away = () =>
    page.evaluate(() => !!document.querySelector('.listen-bar .lb-meta.lb-away'));
  const engineSays = (sid) =>
    page.evaluate((s) => {
      const fn = window.__epubTts;
      if (!fn) return false;
      fn({ type: 'start', sid: s });
      return true;
    }, `${CHAPTER.id}:${sid}`);

  // Start listening the way the phone chrome does.
  const started = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) =>
      (b.textContent || '').includes('听书'),
    );
    if (!btn) return false;
    btn.click();
    return true;
  });
  check('the chrome offers 听书', started, '');
  await page.waitForSelector('.listen-bar', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(300);

  // T1: a session paints its band. Two rAFs after the start (see showListenSpan).
  const firstMarks = await marks();
  check('the sentence being read is marked on the page', firstMarks > 0, `${firstMarks} box(es)`);

  // T2: the band claims the page it belongs to, so the counter is honest.
  const startPage = await num();
  check('the reader is on a real page', startPage > 0, `page ${startPage}`);

  // T3: a swipe the reader owns. The page moves, and following yields.
  await page.evaluate(() => window.__swipe(300, 420, 60, 420, 10));
  await page.waitForTimeout(500);
  const afterTurn = await num();
  check('a manual swipe turns the page', afterTurn === startPage + 1, `${startPage} -> ${afterTurn}`);
  check('and the band is taken off the page', (await marks()) === 0, '');
  check('the bar offers the way back', await away(), '');

  // T4: the voice keeps reading while the reader is away — and the page does
  // not chase it. That is the whole point of pausing the follow. (Whether the
  // band is painted on the page the reader turned to is not decided by the
  // follow any more, but by whether the sentence is on that page: see
  // listen-band.cjs.)
  await engineSays(4);
  await page.waitForTimeout(400);
  check('a sentence start does not steal the page back', (await num()) === afterTurn, `page ${await num()}`);
  check(
    'and the band stays on the page the sentence is on',
    (await marks()) === 0,
    `${await marks()} box(es) on page ${await num()}`,
  );

  // T5: the way back lands where the voice is NOW, not where it was.
  await page.click('.listen-bar .lb-meta');
  await page.waitForTimeout(600);
  check('the way back leaves the away state', !(await away()), '');
  check('and puts the band back', (await marks()) > 0, `${await marks()} box(es)`);
  const backPage = await num();
  const counter = await page.evaluate(() => (document.querySelector('.listen-bar .lb-sub')?.textContent || '').trim());
  // Which page a sentence falls on depends on the layout, so the claim is not
  // "the number went up" but "the page went back to the voice": the counter
  // says the session moved to sentence 5, and the page is no longer where the
  // reader left it.
  check('the way back reports where the voice is', /^5\//.test(counter), counter);
  check('the page went back to the voice', backPage !== afterTurn, `${afterTurn} -> ${backPage}`);

  // T6: back in the band's care, a sentence start turns the page again.
  await engineSays(8);
  await page.waitForTimeout(600);
  const chased = await num();
  check('following resumes: the page follows the voice', chased >= backPage, `${backPage} -> ${chased}`);
  check('and the band is on it', (await marks()) > 0, `${await marks()} box(es)`);

  // T7: stopping takes the band with it — no orphan boxes on a page with no
  // session behind them.
  await page.click('.listen-bar .lb-close');
  await page.waitForTimeout(400);
  check('stopping closes the bar', (await page.locator('.listen-bar').count()) === 0, '');
  check('and leaves no marks behind', (await marks()) === 0, '');

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await browser.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
