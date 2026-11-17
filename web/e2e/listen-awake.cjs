// 听书 holds the screen on, and lets go the moment nobody is listening.
//
// Why this is a gate and not a detail: the screen is the only thing that keeps
// the reading *page* alive. The phone's foreground service and wake lock keep
// the process running, but a WebView whose screen went off is frozen — and a
// frozen page neither asks for the next sentence nor hands over the next
// chapter. A 2026-11-17 device log has that shape exactly: the online voice at
// 07:39, screen off at 07:59, fifteen minutes in which the process wrote not a
// single line, and the reading resuming the second the phone was unlocked.
//
// So the assertion is a sequence over the host's call log: on when the voice
// speaks, off when it pauses, on again when it resumes, off when the session
// ends — with no redundant calls in between (the flag is set through the
// bridge, and a call per render would be a call per sentence), and nothing at
// all when the reader has turned the switch off for pocket listening.
//
// Run: node web/e2e/run.cjs listen-awake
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
      // The host's own call log. A desktop browser has no EpubMakerNative, so
      // without this the feature is unobservable — and that is exactly why the
      // call is asserted here rather than on the phone.
      window.__awake = [];
      window.EpubMakerNative = {
        setKeepAwake: (n) => window.__awake.push(n),
      };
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
  const awake = () => page.evaluate(() => window.__awake.slice());

  async function startListening() {
    await page.goto(`http://localhost:4173/books/${BOOK.id}/read/${CHAPTER.id}`);
    await page.waitForSelector('.reader');
    await page.addScriptTag({ content: TOUCH });
    await page.waitForSelector('.page-sheet .page-num');
    await page.waitForTimeout(400);
    const box = await page.evaluate(() => {
      const r = document.querySelector('.reader-stage').getBoundingClientRect();
      return { x: Math.round(r.left) + 6, y: Math.round(r.top + r.height / 2) };
    });
    await page.evaluate(([x, y]) => window.__tap(x, y), [box.x, box.y]);
    await page.waitForTimeout(450);
    const tapped = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('.m-tabs .m-tab')].find((b) =>
        (b.textContent || '').includes('听书'),
      );
      if (!btn) return false;
      btn.click();
      return true;
    });
    if (!tapped) throw new Error('the tab row has no 听书');
    await page.waitForSelector('.listen-bar', { timeout: 3000 });
    await page.waitForTimeout(500);
  }

  await startListening();

  // 1. Starting is asking for the screen. One call, and it says "on".
  const first = await awake();
  check(
    'a session holds the screen on',
    first.length === 1 && first[0] === 1,
    JSON.stringify(first),
  );

  // 2. Paused is not listening: the phone may sleep while the reader is away.
  await page.click('.lb-play');
  await page.waitForTimeout(400);
  const paused = await awake();
  check(
    'pausing lets it sleep',
    paused.length === 2 && paused[1] === 0,
    JSON.stringify(paused),
  );

  // 3. Resuming takes it back.
  await page.click('.lb-play');
  await page.waitForTimeout(400);
  const resumed = await awake();
  check(
    'resuming holds it again',
    resumed.length === 3 && resumed[2] === 1,
    JSON.stringify(resumed),
  );

  // 4. Ending the session releases it — the shelf must not stay lit.
  await page.click('.lb-close');
  await page.waitForSelector('.listen-bar', { state: 'detached', timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(400);
  const stopped = await awake();
  check(
    'ending the session releases the screen',
    stopped.length === 4 && stopped[3] === 0,
    JSON.stringify(stopped),
  );

  // 5. No redundancy: the flag is set through the host, so a render per
  //    sentence must not become a call per sentence.
  check(
    'no call is repeated back to back',
    stopped.every((v, i) => i === 0 || v !== stopped[i - 1]),
    JSON.stringify(stopped),
  );

  // 6. Pocket listening: the switch is off, so the host is never asked at all.
  await page.evaluate(() => localStorage.setItem('epubmaker.listen.keepAwake', '0'));
  await startListening();
  const off = await awake();
  check('a reader who turned it off is never asked', off.length === 0, JSON.stringify(off));

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await page.screenshot({ path: __e2e.SHOTS + '/listen-awake.png' });
  await browser.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
