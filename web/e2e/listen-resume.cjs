// Coming back from a screen that was off: the page and the progress have to
// land where the voice is, not where they were when the screen went dark.
//
// The claim: with the phone's engine reading, the WebView is frozen while the
// screen is off (docs/troubleshooting.md), so `start` events never arrive and
// `index` / the page / the saved position all stay at the sentence that was
// sounding at that moment — the reader comes back, sees an old page, and leaving
// the reader records it. The bridge is the only witness left (`status().sid`),
// and this gate is that reconciliation.
//
//   F1  a session with the system engine paints its band;
//   F2  the bridge says sentence 13 is sounding now (no event ever arrived):
//       the page adopts it — and the engine is NOT started over;
//   F3  the band is on the new page, and the bar's counter agrees;
//   F4  the position is written, so closing the app now keeps the heard page;
//   F5  a queue that drained while the screen was off is reported as paused,
//       not as a play button that reads nothing;
//   F6  a reader who turned away before the screen went off keeps their page.
//
// Run: node web/e2e/run.cjs listen-resume
// Needs a built bundle on http://localhost:4173.
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __fx = __e2e.FIXTURES;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const BOOK = FX.book;
const CHAPTER = FX.chapters[1];

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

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
      // The bridge as the Java side now answers it: a sentence and whether the
      // queue still has work. The gate moves these the way a frozen WebView
      // would have "moved" them without telling JS.
      window.__tts = {
        calls: [],
        saves: [],
        position: { ready: true, error: '', rate: 1, voice: '', sid: '', speaking: true },
      };
      const rec =
        (m, ret) =>
        (...args) => {
          window.__tts.calls.push({ m, args });
          return typeof ret === 'function' ? ret() : ret;
        };
      window.EpubMakerTts = {
        prepare: rec('prepare'),
        speak: rec('speak'),
        clear: rec('clear'),
        status: () => JSON.stringify(window.__tts.position),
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
        SaveProgress: async (...args) => {
          window.__tts.saves.push(args);
          return null;
        },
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
      localStorage.setItem('epubmaker.listen.engine', 'system');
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
  const counter = () =>
    page.evaluate(() => (document.querySelector('.listen-bar .lb-sub')?.textContent || '').trim());
  const paused = () =>
    page.evaluate(
      () => document.querySelector('.listen-bar .lb-play')?.getAttribute('aria-label') === '继续朗读',
    );
  const speaks = () => page.evaluate(() => window.__tts.calls.filter((c) => c.m === 'speak').length);
  /** The screen went off and the engine read on: JS was told nothing, the bridge
   *  knows. The id carries its chapter (`cid:index`), and "" means the queue ran
   *  out. */
  const frozenVoice = (n, speaking = true) =>
    page.evaluate(
      ({ sid, speaking }) => {
        window.__tts.position = {
          ...window.__tts.position,
          sid,
          speaking,
          active: sid !== '' || speaking,
        };
        document.dispatchEvent(new Event('visibilitychange'));
      },
      { sid: n === '' ? '' : `${CHAPTER.id}:${n}`, speaking },
    );

  // Start listening the way the phone chrome does.
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) =>
      (b.textContent || '').includes('听书'),
    );
    btn?.click();
  });
  await page.waitForSelector('.listen-bar', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(400);

  // F1
  const startPage = await num();
  check('the session reads with a band on the page', (await marks()) > 0 && startPage > 0, `page ${startPage}`);

  // F2: the sentence the engine is on now, delivered only through the bridge.
  const before = await num();
  const speaksBefore = await speaks();
  await frozenVoice(13);
  await page.waitForTimeout(700);
  const after = await num();
  check('the page catches up with the voice', after !== before, `${before} -> ${after}`);
  check('the engine is not started over', (await speaks()) === speaksBefore, `${speaksBefore} speak(s)`);

  // F3
  check('the bar reports where the voice is', /^14\//.test(await counter()), await counter());
  check('the band is on the caught-up page', (await marks()) > 0, `${await marks()} box(es)`);

  // F4: the debounced write follows the page, so an exit now keeps it.
  const saved = await page.evaluate(() => window.__tts.saves.length);
  await page.waitForTimeout(400);
  const lastOffset = await page.evaluate(() => {
    const s = window.__tts.saves;
    return s.length ? Number(s[s.length - 1][2]) : -1;
  });
  check('the heard position is written', saved > 0 && lastOffset > 0, `off ${lastOffset}`);

  // F5: the queue drained while the screen was off — the chapter ended and no
  // `idle` ever arrived. The session has stopped; it must say so.
  await frozenVoice('', false);
  await page.waitForTimeout(400);
  check('a drained queue is reported as paused', await paused(), '');
  check('and the page stays where the voice stopped', (await num()) === after, `page ${await num()}`);

  // F6: a reader who turned away before the screen went off keeps their page.
  await page.click('.listen-bar .lb-meta'); // back to the voice, then away again
  await page.waitForTimeout(300);
  await page.evaluate(() => window.__swipe(300, 420, 60, 420, 10));
  await page.waitForTimeout(500);
  const awayPage = await num();
  await frozenVoice(20);
  await page.waitForTimeout(600);
  check('a reader who turned away keeps their page', (await num()) === awayPage, `page ${await num()}`);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await browser.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
