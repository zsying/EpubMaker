// The band marks the sentence being read — where it is, not where you are.
//
// The reader's complaint: while listening, turning a page by hand made the
// marking disappear for good. It was one switch doing two jobs. "Following"
// means the page turns itself to keep up with the voice; "marking" means the
// sentence being read is drawn on whichever page holds it. Turning away has to
// stop the first and not the second, so paging back to the sentence puts the
// band back on it.
//
//   B1  the bar carries the way back as a control, not as small print
//   B2  it is disabled while the page already follows
//   B3  the bar still fits a 360px phone with it
//   B4  the sentence being read is marked
//   B5  a manual turn takes the band off the page (the sentence is not there)
//   B6  and the control becomes available
//   B7  turning back to the sentence brings the band back — the bug
//   B8  the control itself returns the page to the voice
//
// Run: node web/e2e/run.cjs listen-band
// Needs a built bundle on http://localhost:4173.
const fs = require('fs');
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
  // 360 CSS px: the narrow phone this bar has to survive, and the width the
  // real device reports.
  const ctx = await browser.newContext({
    viewport: { width: 360, height: 758 },
    hasTouch: true,
    isMobile: true,
    userAgent:
      'Mozilla/5.0 (Linux; Android 13; V2049A) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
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

  // Start listening the way the phone chrome does.
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) =>
      (b.textContent || '').includes('听书'),
    );
    btn?.click();
  });
  await page.waitForSelector('.listen-bar', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(400);

  // B1/B2: the way back is a control, and it tells the truth about itself.
  const bar = await page.evaluate(() => {
    const el = document.querySelector('.listen-bar');
    const ret = document.querySelector('.listen-bar [aria-label="回到听读位置"]');
    const title = document.querySelector('.listen-bar .lb-title');
    return {
      exists: !!ret,
      disabled: ret ? ret.disabled === true : null,
      tag: ret ? ret.tagName : '',
      overflow: el ? el.scrollWidth - el.clientWidth : -1,
      titleWidth: title ? Math.round(title.getBoundingClientRect().width) : -1,
    };
  });
  check('the bar carries the way back as a control', bar.exists && bar.tag === 'BUTTON', JSON.stringify(bar));
  check('and it is disabled while the page follows', bar.disabled === true, `disabled=${bar.disabled}`);
  check(
    'the bar still fits a 360px phone with it',
    bar.overflow <= 1 && bar.titleWidth >= 60,
    `overflow ${bar.overflow}px, title ${bar.titleWidth}px`,
  );

  // B4
  const startPage = await num();
  check(
    'the sentence being read is marked on the page',
    (await marks()) > 0 && startPage > 0,
    `${await marks()} box(es) on page ${startPage}`,
  );

  // B5/B6: a page of the reader's own.
  await page.evaluate(() => window.__swipe(300, 420, 60, 420, 10));
  await page.waitForTimeout(500);
  const awayPage = await num();
  check('a manual turn takes the band off that page', (await marks()) === 0 && awayPage === startPage + 1, `page ${awayPage}, ${await marks()} box(es)`);
  check(
    'and the way back becomes available',
    await page.evaluate(() => !document.querySelector('.listen-bar [aria-label="回到听读位置"]').disabled),
    '',
  );

  // B7: the bug. Back to the page the sentence is on — the band has to be there.
  await page.evaluate(() => window.__swipe(60, 420, 300, 420, 10));
  await page.waitForTimeout(600);
  check(
    'turning back to the sentence brings the band back',
    (await num()) === startPage && (await marks()) > 0,
    `page ${await num()}, ${await marks()} box(es)`,
  );

  // B8: and the control does the same thing from the bar.
  await page.evaluate(() => window.__swipe(300, 420, 60, 420, 10));
  await page.waitForTimeout(400);
  const offPage = await num();
  await page.click('.listen-bar [aria-label="回到听读位置"]');
  await page.waitForTimeout(700);
  check(
    'the control returns the page to the voice',
    (await num()) === startPage && (await marks()) > 0,
    `${offPage} -> ${await num()}, ${await marks()} box(es)`,
  );
  check(
    'and it is disabled again once the page follows',
    await page.evaluate(() => document.querySelector('.listen-bar [aria-label="回到听读位置"]').disabled === true),
    '',
  );

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await browser.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
