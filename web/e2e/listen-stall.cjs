// A sentence that never answers used to freeze 听书 in silence. The online
// player awaits two things per sentence — the fetch and the <audio> — and
// neither had a timeout: an element that fires neither `ended` nor `error`, or
// a request that never settles, left `pump()` parked on that await forever.
// `running` stayed true, so every later `push()` hit `if (this.running) return`
// and the whole session died with no toast, no log line and no way back short
// of 退出听书. On the phone it looks exactly like the reading "stopped".
//
// The claim this gate pins: a sentence that never answers must not freeze the
// session silently — the reader is told, or the reading moves on.
//
//   H1  an <audio> that never fires `ended` / `error` does not leave the
//       session frozen in silence;
//   H2  a fetch that never settles does not leave the session frozen in
//       silence either;
//   H3  when it does give up, it says so once and says what to do about it.
//
// Both scenarios are driven from a fresh page: the player's queue and audio
// cache are module state, and a second scenario has to start without the first
// one's wreckage. (`page.reload()` would do that too, but it also clears the
// mock's memory, which is the one thing that must survive here.)
//
// Run: node web/e2e/run.cjs listen-stall
// Needs a built bundle on http://localhost:4173.
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __fx = __e2e.FIXTURES;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const BOOK = FX.book;
const CHAPTER = FX.chapters[1];

/** How long a sentence may go unanswered before the session counts as frozen.
 *  Generous on purpose: the fix is free to pick its own bound (and to retry a
 *  few times before giving up), and this gate is about "never" vs "eventually",
 *  not about the exact number. */
const BUDGET_MS = 45000;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

async function openReader(ctx, label) {
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log(`  [${label} console.error]`, m.text().slice(0, 200));
  });
  await page.goto(`http://localhost:4173/books/${BOOK.id}/read/${CHAPTER.id}`);
  await page.waitForSelector('.reader');
  await page.waitForSelector('.page-sheet .page-num');
  await page.waitForTimeout(400);
  return page;
}

const sentenceNo = (page) =>
  page.evaluate(() => {
    const m = /(\d+)\//.exec(document.querySelector('.listen-bar .lb-sub')?.textContent || '');
    return m ? Number(m[1]) : -1;
  });
const errors = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.toasts .toast.error')].map((t) => (t.textContent || '').trim()),
  );
const paused = (page) =>
  page.evaluate(
    () => document.querySelector('.listen-bar .lb-play')?.getAttribute('aria-label') === '继续朗读',
  );

/** Starts 听书 and waits until the player has actually reached the hung
 *  sentence, so a pass can never come from "the scenario never ran". */
async function startAndReach(page, armed) {
  await page.evaluate((a) => {
    window.__e2e.hangPlay = a === 'play';
    window.__e2e.hangFetch = a === 'fetch';
  }, armed);
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) =>
      (b.textContent || '').includes('听书'),
    );
    btn?.click();
  });
  await page.waitForSelector('.listen-bar', { timeout: 3000 }).catch(() => {});
  await page
    .waitForFunction(() => window.__e2e.plays > 0 || window.__e2e.calls.length > 0, null, {
      timeout: 8000,
    })
    .catch(() => {});
}

/** Waits for the session to prove it is not frozen: either the reader was told,
 *  or the reading moved past the sentence that never answered. */
async function waitUnfrozen(page) {
  const t0 = Date.now();
  const start = await sentenceNo(page);
  while (Date.now() - t0 < BUDGET_MS) {
    const [errs, now, isPaused] = await Promise.all([errors(page), sentenceNo(page), paused(page)]);
    if (errs.length > 0 || (start > 0 && now > start) || isPaused) {
      return { errs, now, start, isPaused, waited: Date.now() - t0 };
    }
    await page.waitForTimeout(500);
  }
  const [errs, now, isPaused] = await Promise.all([errors(page), sentenceNo(page), paused(page)]);
  return { errs, now, start, isPaused, waited: Date.now() - t0, timedOut: true };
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
      // hangPlay: the element accepts the play call and then goes quiet — no
      // `ended`, no `error`. hangFetch: the request is accepted and never
      // answers. Both are the shapes a wedged decoder / a dead socket take, and
      // neither is a *rejection*, which is the only thing the existing retry
      // budget knows how to count.
      window.__e2e = { calls: [], plays: 0, hangPlay: false, hangFetch: false };
      window.__tts = { calls: [] };

      const srcs = new WeakMap();
      Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        configurable: true,
        get() {
          return srcs.get(this) || '';
        },
        set(v) {
          // Swallowed: decoding a data URL would make this gate depend on
          // codecs, and an undecodable one raises `error` — which is the very
          // event H1 says must not be required for the session to recover.
          srcs.set(this, v);
        },
      });
      HTMLMediaElement.prototype.play = function () {
        const el = this;
        window.__e2e.plays += 1;
        if (window.__e2e.hangPlay) return Promise.resolve();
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
        status: () =>
          JSON.stringify({ ready: true, error: '', rate: 1, voice: '', sid: '', speaking: false }),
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
        VocabStats: async () => ({ total: 0, new: 0, learning: 0, known: 0, ignored: 0 }),
        ListProgress: async () => [],
        EdgeVoices: async () => [{ name: 'zh-CN-XiaoxiaoNeural', label: '晓晓' }],
        TtsEdge: async (text) => {
          window.__e2e.calls.push(text);
          // Never settles: the socket is open and nothing ever comes back.
          if (window.__e2e.hangFetch) return new Promise(() => {});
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

  // ---- H1: an <audio> that never answers --------------------------------
  {
    const page = await openReader(ctx, 'play');
    await startAndReach(page, 'play');
    const reached = await page.evaluate(() => window.__e2e.plays);
    check('H1 setup: the hung <audio> was actually reached', reached > 0, `play() × ${reached}`);

    const r = await waitUnfrozen(page);
    const frozen = r.timedOut && r.errs.length === 0 && !r.isPaused && r.now === r.start;
    check(
      'H1 an <audio> that never answers does not freeze the session in silence',
      !frozen,
      frozen
        ? `still frozen after ${Math.round(r.waited / 1000)}s: no toast, still "playing", sentence ${r.start}`
        : `told / moved on after ${Math.round(r.waited / 1000)}s (sentence ${r.start} → ${r.now}, toasts ${r.errs.length})`,
    );
    if (!frozen && r.errs.length) {
      check('H3 it says what to do about it', /在线音色请求失败/.test(r.errs[0] || ''), r.errs[0] || '');
      check('H3 and says it once', r.errs.length === 1, r.errs.join(' | '));
    }
    await page.close();
  }

  // ---- H2: a fetch that never settles -----------------------------------
  {
    const page = await openReader(ctx, 'fetch');
    await startAndReach(page, 'fetch');
    const reached = await page.evaluate(() => window.__e2e.calls.length);
    check('H2 setup: the hung fetch was actually reached', reached > 0, `TtsEdge × ${reached}`);

    const r = await waitUnfrozen(page);
    const frozen = r.timedOut && r.errs.length === 0 && !r.isPaused && r.now === r.start;
    check(
      'H2 a fetch that never settles does not freeze the session in silence',
      !frozen,
      frozen
        ? `still frozen after ${Math.round(r.waited / 1000)}s: no toast, still "playing", sentence ${r.start}`
        : `told / moved on after ${Math.round(r.waited / 1000)}s (sentence ${r.start} → ${r.now}, toasts ${r.errs.length})`,
    );
    await page.close();
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await browser.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
