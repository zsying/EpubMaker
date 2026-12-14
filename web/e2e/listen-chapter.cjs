// 听书 reading past a chapter boundary — with the screen off.
//
// Why this gate exists: the page hands the phone's engine a whole chapter at a
// time, because that queue is the only part of 听书 that survives a frozen
// WebView. A chapter is not a book, though, and when it ran out the engine
// simply drained: JS was frozen and nobody fetched the next one. A long listen
// with the screen off therefore stopped after a few minutes, and the reader came
// back to a session that had quietly ended.
//
// The fix is to queue the chapter after this one as well, with sentence ids that
// say which chapter they belong to (`cid:index`) — and to open that chapter when
// the voice gets there, whether the page is awake (a `start` event) or was
// frozen (the bridge's `status().sid`, see listen-resume.cjs).
//
//   C1  the engine is fed this chapter, ids carrying the chapter
//   C2  the next chapter is queued behind it
//   C3  in order: nothing of the next chapter is ahead of this one
//   C4  the voice entering the next chapter opens it
//   C5  and the page lands on the sentence it entered on
//   C6  the chapter is not queued twice (it is already in the engine)
//   C7  the reading position follows the voice into the new chapter
//   C8  the band is painted there
//
// Run: node web/e2e/run.cjs listen-chapter
// Needs a built bundle on http://localhost:4173.
const fs = require('fs');
const __e2e = require('./e2e-paths.cjs');
const __fx = __e2e.FIXTURES;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const BOOK = FX.book;
const CHAPTER = FX.chapters[1];
const NEXT = FX.chapters[2];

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
      window.__tts = { calls: [], saves: [] };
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
  await page.waitForSelector('.page-sheet .page-num');
  await page.waitForTimeout(400);

  const sids = () =>
    page.evaluate(() => window.__tts.calls.filter((c) => c.m === 'speak').map((c) => String(c.args[0])));
  const marked = () => page.evaluate(() => document.querySelectorAll('.listen-marks > span').length);
  const counter = () =>
    page.evaluate(() => (document.querySelector('.listen-bar .lb-sub')?.textContent || '').trim());
  const shownTitle = () =>
    page.evaluate(() =>
      (
        document.querySelector('.m-title')?.textContent ||
        document.querySelector('.chrome-center')?.textContent ||
        ''
      ).trim(),
    );

  // Start listening the way the phone chrome does.
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) =>
      (b.textContent || '').includes('听书'),
    );
    btn?.click();
  });
  await page.waitForSelector('.listen-bar', { timeout: 3000 }).catch(() => {});
  // The arming fetch is one RenderChapter plus a split: give it a moment.
  await page.waitForTimeout(900);

  // C1
  const queued = await sids();
  check(
    'the engine is fed this chapter, ids carrying the chapter',
    queued.length > 0 && queued[0] === `${CHAPTER.id}:0`,
    `${queued.length} sentence(s), first ${queued[0]}`,
  );

  // C2/C3: the next chapter is behind this one, in order.
  const firstNext = queued.findIndex((s) => s.startsWith(`${NEXT.id}:`));
  const lastHere = queued.map((s) => s.startsWith(`${CHAPTER.id}:`)).lastIndexOf(true);
  check(
    'the next chapter is queued behind this one',
    firstNext > 0 && queued[firstNext] === `${NEXT.id}:0`,
    firstNext > 0 ? `${queued.length - firstNext} sentence(s) from the next chapter` : 'not queued',
  );
  check(
    'and nothing of it is ahead of this chapter',
    firstNext > lastHere,
    `last of this chapter at ${lastHere}, first of the next at ${firstNext}`,
  );

  // C4/C5: the voice walks in. The page is only told by this event — the engine
  // has been reading the next chapter's queue for a while already.
  const pushesOfNext0 = queued.filter((s) => s === `${NEXT.id}:0`).length;
  await page.evaluate((sid) => window.__epubTts({ type: 'start', sid }), `${NEXT.id}:0`);
  await page.waitForTimeout(1200);

  const title = await shownTitle();
  check(
    'the voice entering the next chapter opens it',
    title.includes(NEXT.title),
    `showing "${title}", expected "${NEXT.title}"`,
  );
  check('and the page lands on the sentence it entered on', /^1\//.test(await counter()), await counter());

  // C6: already in the engine, so opening it must not read it again.
  const after = await sids();
  check(
    'the chapter is not queued twice',
    after.filter((s) => s === `${NEXT.id}:0`).length === pushesOfNext0,
    `${pushesOfNext0} -> ${after.filter((s) => s === `${NEXT.id}:0`).length}`,
  );

  // C7/C8
  const saved = await page.evaluate(() => window.__tts.saves.slice(-6));
  check(
    'the reading position follows the voice into the new chapter',
    saved.some((a) => a[1] === NEXT.id),
    saved.map((a) => `${String(a[1]).slice(0, 6)}@${a[2]}`).join(' '),
  );
  check('and the band is painted there', (await marked()) > 0, `${await marked()} box(es)`);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await browser.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
