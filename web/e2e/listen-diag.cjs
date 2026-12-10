// Observability for a 听书 session that stops without saying anything.
//
// `listen-stall` pins the *behaviour* we want — a sentence that never answers
// must not freeze the session in silence — and stays red until that is fixed.
// This gate pins something else and is green by design: when it does happen,
// the on-device log has to say WHICH await is stuck.
//
// Why that needs its own gate. `pump()` awaits two things per sentence, the
// fetch and the `<audio>`, and `record()` only runs *after* `play()` returns.
// So the whole "playback in progress" stretch was a blind spot: a hung fetch
// and a hung element both leave the log with nothing in it, and the two need
// completely different repairs (win the audio focus back / rebuild the
// element). The claim here is that they are no longer indistinguishable.
//
//   D1  play() never settles  -> a line says the promise is still pending;
//   D2  play() resolves, then the element goes quiet -> a line says the
//       promise settled and nothing came after it;
//   D3  the fetch never settles -> a line says the request never came back;
//   D4  a healthy session writes none of these (no log flood);
//   D5  a long but progressing sentence is not reported as stuck.
//
// D1 and D2 are the pair that matters: same symptom on screen, different line
// in the log. A gate that only asserted "something was logged" would pass on
// an implementation that cannot tell them apart.
//
// Each scenario runs in a fresh page: the player's queue and the audio cache
// are module state, and a second scenario must not inherit the first one's
// wreckage.
//
// Run: node web/e2e/run.cjs listen-diag
// Needs a built bundle on http://localhost:4173.
const fs = require('fs');
const __e2e = require('./e2e-paths.cjs');
const __fx = __e2e.FIXTURES;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const BOOK = FX.book;
const CHAPTER = FX.chapters[1];

/** How long to wait for the diagnostic line. The first sample of a pending
 *  `play()` is deliberately late (a 110-character sentence legitimately takes
 *  twenty seconds to say), so this has to clear that with room to spare. */
const BUDGET_MS = 40000;
/** A healthy session must stay quiet for longer than the first sample. */
const QUIET_MS = 20000;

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

/** Everything the engines wrote to the on-device log, newest last. */
const ttsLines = (page) =>
  page.evaluate(() => (window.__e2e.logs || []).filter((l) => l.cat === 'tts'));

async function start(page, opts) {
  await page.evaluate((o) => {
    window.__e2e.playMode = o.playMode;
    window.__e2e.playMs = o.playMs;
    window.__e2e.hangFetch = !!o.hangFetch;
  }, opts);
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

/** Polls until `pred` matches a logged line, or the budget runs out. */
async function waitForLine(page, pred, budget = BUDGET_MS) {
  const t0 = Date.now();
  let lines = [];
  while (Date.now() - t0 < budget) {
    lines = await ttsLines(page);
    const hit = lines.find(pred);
    if (hit) return { hit, lines, waited: Date.now() - t0 };
    await page.waitForTimeout(500);
  }
  return { hit: null, lines, waited: Date.now() - t0 };
}

const show = (l) => (l ? `${l.level} ${l.msg} | ${l.detail}` : '');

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
      // playMode:
      //   'ok'     — resolves, then fires `ended` after playMs (a real sentence)
      //   'silent' — resolves, then nothing ever comes out of the element
      //   'never'  — the promise itself never settles
      // hangFetch: the request is accepted and never answers.
      window.__e2e = {
        calls: [],
        plays: 0,
        logs: [],
        playMode: 'ok',
        playMs: 120,
        hangFetch: false,
      };
      window.__tts = { calls: [] };

      const srcs = new WeakMap();
      const playing = new WeakMap();
      Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        configurable: true,
        get() {
          return srcs.get(this) || '';
        },
        set(v) {
          // Swallowed on purpose: decoding a data URL would make this gate
          // depend on codecs, and the element must stay a black box here.
          srcs.set(this, v);
        },
      });
      // A healthy element has to *look* healthy — not paused, and a currentTime
      // that advances. Nothing here ever loads real audio, so without this the
      // diagnostics could not tell a long sentence from a wedged one and D5
      // would be asserting nothing.
      Object.defineProperty(HTMLMediaElement.prototype, 'paused', {
        configurable: true,
        get() {
          return !playing.has(this);
        },
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
        configurable: true,
        get() {
          const t0 = playing.get(this);
          return t0 === undefined ? 0 : (performance.now() - t0) / 1000;
        },
      });
      HTMLMediaElement.prototype.play = function () {
        const el = this;
        window.__e2e.plays += 1;
        if (window.__e2e.playMode === 'never') return new Promise(() => {});
        // Resolves, and then the element sits there paused: the shape a lost
        // audio focus takes.
        if (window.__e2e.playMode === 'silent') return Promise.resolve();
        playing.set(el, performance.now());
        setTimeout(() => {
          playing.delete(el);
          el.dispatchEvent(new Event('ended'));
        }, window.__e2e.playMs);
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
          if (window.__e2e.hangFetch) return new Promise(() => {});
          return 'AAAA';
        },
        // The engines' own trail, as the real backend keeps it.
        LogClient: async (level, cat, msg, detail) => {
          window.__e2e.logs.push({ level, cat, msg, detail: detail || '' });
          return true;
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

  // ---- D1: play() itself never settles ----------------------------------
  {
    const page = await openReader(ctx, 'never');
    await start(page, { playMode: 'never', playMs: 120 });
    const reached = await page.evaluate(() => window.__e2e.plays);
    check('D1 setup: the hung play() was actually reached', reached > 0, `play() × ${reached}`);

    const r = await waitForLine(page, (l) => /播放/.test(l.msg));
    check(
      'D1 play() that never settles is reported as still pending',
      !!r.hit && /未\s*settle|未返回|pending/i.test(r.hit.detail),
      r.hit ? `${show(r.hit)} (after ${Math.round(r.waited / 1000)}s)` : `no 播放 line in ${Math.round(r.waited / 1000)}s; tts lines: ${r.lines.map(show).join(' ; ') || '(none)'}`,
    );
    await page.close();
  }

  // ---- D2: play() resolves, the element then goes quiet ------------------
  {
    const page = await openReader(ctx, 'silent');
    await start(page, { playMode: 'silent', playMs: 120 });
    const reached = await page.evaluate(() => window.__e2e.plays);
    check('D2 setup: the silent <audio> was actually reached', reached > 0, `play() × ${reached}`);

    const r = await waitForLine(page, (l) => /播放/.test(l.msg));
    check(
      'D2 play() that resolved and then went silent is reported as settled',
      !!r.hit && /已\s*resolve|已返回|settled/i.test(r.hit.detail),
      r.hit ? `${show(r.hit)} (after ${Math.round(r.waited / 1000)}s)` : `no 播放 line in ${Math.round(r.waited / 1000)}s; tts lines: ${r.lines.map(show).join(' ; ') || '(none)'}`,
    );
    await page.close();
  }

  // ---- D3: the fetch never settles ---------------------------------------
  {
    const page = await openReader(ctx, 'fetch');
    await start(page, { playMode: 'ok', playMs: 120, hangFetch: true });
    const reached = await page.evaluate(() => window.__e2e.calls.length);
    check('D3 setup: the hung fetch was actually reached', reached > 0, `TtsEdge × ${reached}`);

    const r = await waitForLine(page, (l) => /取音/.test(l.msg));
    check(
      'D3 a fetch that never settles is reported',
      !!r.hit,
      r.hit ? `${show(r.hit)} (after ${Math.round(r.waited / 1000)}s)` : `no 取音 line in ${Math.round(r.waited / 1000)}s; tts lines: ${r.lines.map(show).join(' ; ') || '(none)'}`,
    );
    await page.close();
  }

  // ---- D4: a healthy session stays quiet ---------------------------------
  {
    const page = await openReader(ctx, 'healthy');
    await start(page, { playMode: 'ok', playMs: 120 });
    await page.waitForTimeout(QUIET_MS);
    const lines = await ttsLines(page);
    const noisy = lines.filter((l) => /播放未结束|取音未返回/.test(l.msg));
    check(
      'D4 a healthy session writes no stall diagnostics',
      noisy.length === 0,
      noisy.length ? noisy.map(show).join(' ; ') : `${lines.length} tts lines in ${QUIET_MS / 1000}s, none about a stall`,
    );
    await page.close();
  }

  // ---- D5: slow is not stuck ---------------------------------------------
  {
    const page = await openReader(ctx, 'slow');
    // Long enough to cross the first sample, then it ends normally.
    await start(page, { playMode: 'ok', playMs: 22000 });
    await page.waitForTimeout(QUIET_MS);
    const lines = await ttsLines(page);
    const warns = lines.filter((l) => /播放未结束|取音未返回/.test(l.msg) && l.level === 'warn');
    check(
      'D5 a long but progressing sentence is not reported as stuck',
      warns.length === 0,
      warns.length ? warns.map(show).join(' ; ') : `no warn after ${QUIET_MS / 1000}s (${lines.length} tts lines)`,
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
