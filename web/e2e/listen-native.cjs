// 听书 in the notification shade: what the native side is told, and what the
// notification's own buttons are allowed to do.
//
// The phone's media widget is a Java notification driving a MediaSession; the
// reader is the only thing that knows where the voice is. This test drives the
// seam between them — the phone host is mocked as a recorder, so the assertions
// are about the contract, not about Android:
//
//   out  EpubMakerTts.setNowPlaying(json)   chapter/book title + playing state
//   in   window.__epubListen('toggle'|'prev'|'next'|'stop')
//
// Run: node web/e2e/run.cjs listen-native
// Needs a built bundle on http://localhost:4173 (npm run build --workspace web,
// then npx vite preview --port 4173 --strictPort).
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const SHOTS = __sh;
fs.mkdirSync(SHOTS, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const PHONE = { width: 390, height: 844 };
const CHAPTER = FX.chapters[1]; // a title that differs from the book's
const BOOK = FX.book;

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
    ({ fx, cid }) => {
      // The phone host's TTS bridge. Every call is recorded, and the shape is
      // the real one: only `speak` is required for nativeTts() to recognise the
      // bridge, the rest must tolerate being absent in older builds.
      window.__tts = { calls: [] };
      const rec = (m, ret) =>
        function (...args) {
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
        RenderChapter: async (_b, c) => ({ title: '', html: fx.html[c] || '' }),
        ChapterSource: async (_b, c) => ({ title: '', html: fx.html[c] || '' }),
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
      // Reading mode does not matter for listening, but the paged reader is the
      // default and the phone is what the widget ships to.
      localStorage.setItem('epubmaker.readMode.v2', 'paged');
      window.__cid = cid;
    },
    { fx: FX, cid: CHAPTER.id },
  );

  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });

  await page.goto(`http://localhost:4173/books/${BOOK.id}/read/${CHAPTER.id}`);
  await page.waitForSelector('.reader');
  await page.waitForTimeout(600);

  const tts = () => page.evaluate(() => window.__tts.calls);
  const nowPlaying = async () => {
    const calls = await tts();
    const last = [...calls].reverse().find((c) => c.m === 'setNowPlaying');
    if (!last) return null;
    try {
      return JSON.parse(last.args[0]);
    } catch {
      return { bad: last.args[0] };
    }
  };

  // Start listening the way a reader does. The phone chrome is always mounted
  // (only its opacity changes), so the button is clicked through the DOM rather
  // than tapped: the chrome would otherwise have to be opened first, which is a
  // different test (mobile.cjs covers the band).
  const started = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) =>
      (b.textContent || '').includes('听书'),
    );
    if (!btn) return false;
    btn.click();
    return true;
  });
  check('the phone chrome has a 听书 button', started, '');
  await page.waitForSelector('.listen-bar', { timeout: 3000 }).catch(() => {});
  check('starting a session shows the listen bar', (await page.locator('.listen-bar').count()) === 1, '');

  // T1: the notification needs a title, and the reader is the only place that
  // knows which chapter is being read.
  const np = await nowPlaying();
  check(
    'the native side is told what is playing',
    !!np && np.active === true && np.playing === true,
    JSON.stringify(np),
  );
  check(
    'the notification names the chapter and the book',
    !!np && np.title === CHAPTER.title && np.artist === BOOK.title,
    JSON.stringify({ title: np && np.title, artist: np && np.artist }),
  );
  // The engine was fed from where the session started (the first sentence of
  // the chapter, since the reader opened at the top).
  const speaks = (await tts()).filter((c) => c.m === 'speak');
  check('the system engine is fed the chapter', speaks.length > 0, `${speaks.length} sentence(s)`);
  check(
    'the first sentence queued is the chapter opening',
    speaks.length > 0 && String(speaks[0].args[0]) === `${CHAPTER.id}:0`,
    speaks.length ? `sid=${speaks[0].args[0]}` : '',
  );

  // Move the voice forward the way the engine does, so 上一句/下一句 have a
  // nonzero position to work from.
  await page.evaluate(
    (sid) => window.__epubTts && window.__epubTts({ type: 'start', sid }),
    `${CHAPTER.id}:3`,
  );
  await page.waitForTimeout(120);

  // T2: play/pause from the notification.
  const toggled = await page.evaluate(() =>
    typeof window.__epubListen === 'function' ? window.__epubListen('toggle') : 'missing',
  );
  check('the notification has a control channel (window.__epubListen)', toggled !== 'missing', String(toggled));
  await page.waitForTimeout(200);
  const paused = await nowPlaying();
  check(
    'pause from the notification pauses the reader',
    !!paused && paused.playing === false && paused.active === true,
    JSON.stringify(paused),
  );
  const clearedOnPause = (await tts()).some((c) => c.m === 'clear');
  check('pausing silences the engine', clearedOnPause, '');
  check(
    'the bar offers to continue',
    (await page.locator('.lb-play').getAttribute('aria-label')) === '继续朗读',
    String(await page.locator('.lb-play').getAttribute('aria-label')),
  );

  // T3: 下一句 from the notification. Resuming first would hide the bug where a
  // paused session ignores the skip button, so it is pressed while paused:
  // like every music player, skipping implies "play from there".
  await page.evaluate(() => window.__epubListen('next'));
  await page.waitForTimeout(250);
  const afterNext = await nowPlaying();
  // The widget has no sentence counter on purpose (it would mean one
  // notification update per sentence), so what it must show is "playing again":
  // a skip is a request to listen, like every other player.
  check(
    'next from the notification resumes playback',
    !!afterNext && afterNext.playing === true && afterNext.active === true,
    JSON.stringify(afterNext),
  );
  const afterNextSpeaks = (await tts()).filter((c) => c.m === 'speak');
  check(
    'next queues the following sentence',
    afterNextSpeaks.some((c) => String(c.args[0]) === `${CHAPTER.id}:4`),
    afterNextSpeaks.map((c) => c.args[0]).join(','),
  );

  // T4: 上一句.
  await page.evaluate(() => window.__epubListen('prev'));
  await page.waitForTimeout(250);
  const afterPrev = (await tts()).filter((c) => c.m === 'speak');
  check(
    'prev queues the previous sentence',
    afterPrev.some((c) => String(c.args[0]) === `${CHAPTER.id}:3`),
    afterPrev.map((c) => c.args[0]).join(','),
  );

  // T5: pausing from the bar must reach the notification too — otherwise the
  // shade would keep showing a play arrow while the app is paused.
  await page.locator('.lb-play').click();
  await page.waitForTimeout(200);
  const fromBar = await nowPlaying();
  check(
    'pausing in the app updates the notification',
    !!fromBar && fromBar.playing === false,
    JSON.stringify(fromBar),
  );

  // T6: closing from the notification ends the session.
  await page.evaluate(() => window.__epubListen('stop'));
  await page.waitForTimeout(250);
  check('stop from the notification closes the listen bar', (await page.locator('.listen-bar').count()) === 0, '');
  const ended = await nowPlaying();
  check('stop tells the notification to go away', !!ended && ended.active === false, JSON.stringify(ended));
  await page.screenshot({ path: `${SHOTS}/listen-native.png` });

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
