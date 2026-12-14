// The online voice is the optional engine, and it fails in bursts: a reset
// TLS handshake, a dropped CDN edge, a Wi-Fi handover. The player used to give
// up after two misses in a row and drop the sentence it was fetching — so a
// two-second network stutter ended the session with "在线音色请求失败", and a
// single lost sentence was never retried.
//
// The claim this gate pins: a sentence that fails is retried where it stands,
// twice more with a pause between attempts, and only the third miss ends the
// session — once, with a message.
//
//   R1  a sentence that misses twice in a row is still being read, and the
//       reader is told nothing;
//   R2  every attempt asked for the SAME sentence (nothing was dropped);
//   R3  the reading moved on to the next sentence;
//   R4  a sentence that misses three times stops the session and says so once.
//
// Run: node web/e2e/run.cjs listen-retry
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
      // What the synthesizer answers: the first `failTimes` requests for any
      // one sentence reject the way a reset handshake does, and `failAll` makes
      // everything fail. Counting per sentence rather than per call is what puts
      // two misses in a row on the *same* sentence — the case the retry budget
      // is about, and the one prefetching would otherwise hide.
      window.__e2e = { calls: [], attempts: new Map(), failTimes: 2, failAll: false };
      window.__tts = { calls: [] };

      // The player owns one <audio> element and waits for `ended`. Decoding a
      // data URL would make this gate depend on codecs and take a minute of
      // real time; here the source is swallowed and the end is announced. The
      // point under test is the retry, not the decoder.
      const srcs = new WeakMap();
      Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        configurable: true,
        get() {
          return srcs.get(this) || '';
        },
        set(v) {
          // Kept out of the element: decoding the data URL is not what this
          // gate is about, and an undecodable one would raise `error` instead.
          srcs.set(this, v);
        },
      });
      HTMLMediaElement.prototype.play = function () {
        const el = this;
        setTimeout(() => el.dispatchEvent(new Event('ended')), 120);
        return Promise.resolve();
      };

      const rec =
        (m) =>
        (...args) => {
          window.__tts.calls.push({ m, args });
        };
      window.EpubMakerTts = {
        prepare: rec('prepare'),
        speak: rec('speak'),
        clear: rec('clear'),
        status: () => JSON.stringify({ ready: true, error: '', rate: 1, voice: '', sid: '', speaking: false }),
        voices: () => '[]',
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
        EdgeVoices: async () => [{ name: 'zh-CN-XiaoxiaoNeural', label: '晓晓' }],
        TtsEdge: async (text) => {
          const e = window.__e2e;
          e.calls.push(text);
          const n = (e.attempts.get(text) || 0) + 1;
          e.attempts.set(text, n);
          if (e.failAll || n <= e.failTimes) {
            throw new Error('read tcp: connection reset by peer');
          }
          return 'AAAA';
        },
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
      localStorage.setItem('epubmaker.listen.engine', 'online');
      localStorage.setItem('epubmaker.listen.voice', 'zh-CN-XiaoxiaoNeural');
    },
    { fx: FX },
  );

  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });

  await page.goto(`http://localhost:4173/books/${BOOK.id}/read/${CHAPTER.id}`);
  await page.waitForSelector('.reader');
  await page.waitForSelector('.page-sheet .page-num');
  await page.waitForTimeout(400);

  const counter = () =>
    page.evaluate(() => (document.querySelector('.listen-bar .lb-sub')?.textContent || '').trim());
  const sentenceNo = () =>
    page.evaluate(() => {
      const m = /(\d+)\//.exec(document.querySelector('.listen-bar .lb-sub')?.textContent || '');
      return m ? Number(m[1]) : -1;
    });
  const errors = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.toasts .toast.error')].map((t) => (t.textContent || '').trim()),
    );
  const paused = () =>
    page.evaluate(
      () => document.querySelector('.listen-bar .lb-play')?.getAttribute('aria-label') === '继续朗读',
    );
  const fetchCalls = () => page.evaluate(() => window.__e2e.calls);

  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) =>
      (b.textContent || '').includes('听书'),
    );
    btn?.click();
  });
  await page.waitForSelector('.listen-bar', { timeout: 3000 }).catch(() => {});

  // R1: the first misses are absorbed rather than taken as "the voice is
  // gone" — the session keeps reading and nobody is told anything.
  await page.waitForFunction(() => window.__e2e.calls.length >= 3, null, { timeout: 8000 });
  await page.waitForTimeout(900);
  check('the synthesizer was asked more than once', (await fetchCalls()).length >= 3, '');
  check('the session is still reading after two misses', !(await paused()), `sentence ${await sentenceNo()}`);
  check('and nothing was reported to the reader', (await errors()).length === 0, (await errors()).join(' | '));

  // R2: the sentence that missed is asked for again rather than dropped.
  // Prefetching means the calls are not one sentence in a row (four are in
  // flight before the first has played), so the evidence is a repeated text.
  const counts = new Map();
  for (const t of await fetchCalls()) counts.set(t, (counts.get(t) || 0) + 1);
  const retried = [...counts.entries()].filter(([, n]) => n >= 2);
  check(
    'the missed sentence is retried, not dropped',
    retried.length > 0,
    retried.length ? `${retried[0][1]}× "${String(retried[0][0]).slice(0, 12)}…"` : 'no repeat',
  );

  // R3: it moved on rather than waiting on the lost sentence forever.
  await page.waitForFunction(
    () => {
      const m = /(\d+)\//.exec(document.querySelector('.listen-bar .lb-sub')?.textContent || '');
      return m && Number(m[1]) >= 2;
    },
    null,
    { timeout: 8000 },
  );
  check('the reading moved on to the next sentence', (await sentenceNo()) >= 2, `sentence ${await sentenceNo()}`);

  // R4: with every fetch failing, the third miss ends the session — and the
  // reader hears about it exactly once.
  await page.evaluate(() => (window.__e2e.failAll = true));
  await page.waitForFunction(
    () => document.querySelectorAll('.toasts .toast.error').length > 0,
    null,
    { timeout: 15000 },
  );
  await page.waitForTimeout(400);
  const errs = await errors();
  check('a sentence that cannot be fetched stops the session', await paused(), '');
  check('the reader is told once', errs.length === 1, errs.join(' | '));
  check('and told what to do about it', /在线音色请求失败/.test(errs[0] || ''), errs[0] || '');

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await browser.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
