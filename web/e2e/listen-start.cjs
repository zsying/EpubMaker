// Starting 听书 hands the bottom of the screen to the player.
//
// The reader opens the chrome, taps 听书, and is left with two bars stacked: the
// tab row (目录/书签/划线/听书/设置) still up, and the player sitting 158px higher
// to clear it. From then on the tab row is a bar with one control on it, and the
// player is where a thumb does not reach.
//
// What is asserted here is the handover itself: the chrome closes on the same
// tap that starts the session, the player takes the thumb's slot at the bottom,
// and the reader can still bring the chrome back by tapping the page (the
// handover is a consequence of STARTING, not a rule that the chrome may never
// open again while the voice reads).
//
// Run: node web/e2e/run.cjs listen-start
const fs = require('fs');
const __e2e = require('./e2e-paths.cjs');
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__e2e.FIXTURES, 'utf8'));
const BOOK = FX.book;
const CHAPTER = FX.chapters[1];

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const TOUCH = `
(() => {
  const el = () => document.querySelector('.reader-stage');
  const mk = (x, y) => new Touch({ identifier: 3, target: el(), clientX: x, clientY: y, pageX: x, pageY: y });
  const fire = (type, touches, changed) =>
    el().dispatchEvent(new TouchEvent(type, {
      bubbles: true, cancelable: true, composed: true,
      touches, targetTouches: touches, changedTouches: changed,
    }));
  window.__tap = (x, y) => {
    const t = mk(x, y);
    fire('touchstart', [t], [t]);
    fire('touchend', [], [t]);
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
      window.EpubMakerTts = {
        prepare: () => null,
        speak: () => null,
        clear: () => null,
        status: () => JSON.stringify({ ready: true, error: '', rate: 1, voice: '' }),
        voices: () => '[]',
        setVoice: () => null,
        setNowPlaying: () => null,
        shutdown: () => null,
      };
      const chapter = (_b, c) => ({ title: '', html: fx.html[c] || '' });
      const backend = {
        Paths: async () => ({ appHome: '', configFile: '', dataDir: '', exportDir: '', logDir: '', dbFile: '' }),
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
        DictStatus: async () => ({ installed: true, path: '', entries: 1 }),
        LookupWord: async (b, c, off, word, ctx) => ({
          found: false, query: word, recorded: false, entry: null, base: null, context: ctx,
        }),
        ListProgress: async () => [],
        LogClient: async () => null,
      };
      window.go = {
        app: {
          Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
          App: new Proxy({}, { get: () => async () => '' }),
        },
      };
      window._wails = {};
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

  const chromeState = () =>
    page.evaluate(() => {
      const bottom = document.querySelector('.reader-chrome.m-bottom');
      const bar = document.querySelector('.listen-bar');
      const r = bar?.getBoundingClientRect();
      return {
        chrome: !!bottom,
        hidden: bottom ? bottom.classList.contains('chrome-hidden') : null,
        bar: !!bar,
        barBottom: r ? Math.round(innerHeight - r.bottom) : null,
        barTop: r ? Math.round(r.top) : null,
        innerHeight: innerHeight,
      };
    });

  // A tap in the middle of the page opens the chrome — the way a thumb does it.
  // In the left margin, so the tap cannot land on a word (that would open the
  // dictionary card instead of the chrome).
  const box = await page.evaluate(() => {
    const r = document.querySelector('.reader-stage').getBoundingClientRect();
    return { x: Math.round(r.left) + 6, y: Math.round(r.top + r.height / 2) };
  });
  await page.evaluate(([x, y]) => window.__tap(x, y), [box.x, box.y]);
  await page.waitForTimeout(500);
  const open = await chromeState();
  check('a tap opens the chrome', open.chrome && open.hidden === false, JSON.stringify(open));

  // 听书 lives in the tab row.
  const tapped = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('.m-tabs .m-tab')].find((b) =>
      (b.textContent || '').includes('听书'),
    );
    if (!btn) return false;
    btn.click();
    return true;
  });
  check('the tab row offers 听书', tapped, '');
  await page.waitForSelector('.listen-bar', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(500);

  const started = await chromeState();
  check('the player is up', started.bar, JSON.stringify(started));
  check(
    'and the tab row is gone from the screen with it',
    started.hidden === true,
    `chrome-hidden=${started.hidden}`,
  );
  // The bar sits at the thumb's slot, not lifted clear of a bar that is no
  // longer there.
  check(
    'the player takes the bottom of the screen',
    started.barBottom !== null && started.barBottom <= 24,
    `${started.barBottom}px clear of the bottom (was 158 while the chrome was up)`,
  );

  // Only one bar is on screen: the chrome's tabs must not be painted behind it.
  const painted = await page.evaluate(() => {
    const tabs = document.querySelector('.reader-chrome.m-bottom');
    if (!tabs) return { visible: false, opacity: null };
    const cs = getComputedStyle(tabs);
    return { visible: cs.visibility !== 'hidden' && Number(cs.opacity) > 0.05, opacity: cs.opacity };
  });
  check('no tab row is drawn under the player', !painted.visible, JSON.stringify(painted));

  // The handover is a lock now (ADR-65): while the voice is reading, a tap on
  // the page must not bring the chrome back. It used to — this assertion had
  // the opposite sign, and that is exactly what made 听书 unusable with a
  // finger on the glass: every accidental touch covered the page with menus.
  await page.evaluate(([x, y]) => window.__tap(x, y), [box.x, box.y]);
  await page.waitForTimeout(500);
  const reopened = await chromeState();
  check('a tap on the page leaves the chrome down', reopened.hidden === true, JSON.stringify(reopened));

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await page.screenshot({ path: __e2e.SHOTS + '/listen-start.png' });
  await browser.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
