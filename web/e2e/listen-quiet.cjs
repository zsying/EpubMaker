// While 听书 is on, the page is a page — not a form of input.
//
// The reader's request: once the voice is reading, tapping the text must not
// open a dictionary card, must not raise the menus, and long-pressing must not
// select. What is left is turning pages (a horizontal swipe), the bar's own
// controls, and getting out (back once leaves 听书, back again leaves the book).
//
// The reason this is more than taste: a tap that misses a turn lands on a word,
// `scheduleWordLookup` fires 160ms later, and the card comes up over the text
// while the voice keeps reading. Long-press is worse — the selection toolbar
// floats above the listen bar.
//
//   Q0  a tap on a word opens the card when NOT listening (the control)
//   Q1  the same tap opens nothing while it is
//   Q2  a tap on blank paper does not raise the chrome
//   Q3  and nothing navigates
//   Q4  a long press selects nothing and shows no toolbar
//   Q5  a horizontal swipe still turns the page
//   Q6  ✕ still ends the session
//   Q7  after which the same tap opens the card again
//   Q8  back leaves 听书 first, and the book second
//
// Run: node web/e2e/run.cjs listen-quiet
// Needs a built bundle on http://localhost:4173.
const fs = require('fs');
const __e2e = require('./e2e-paths.cjs');
const __fx = __e2e.FIXTURES;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));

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
  window.__tap = (x, y) => {
    const el = document.elementFromPoint(x, y) || document.body;
    fire(el, 'touchstart', x, y);
    fire(el, 'touchend', x, y);
  };
  window.__hold = async (x, y, ms) => {
    const el = document.elementFromPoint(x, y) || document.body;
    fire(el, 'touchstart', x, y);
    await new Promise((r) => setTimeout(r, ms));
    fire(el, 'touchend', x, y);
  };
})();
`;

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 758 },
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
        pause: rec('pause'),
        resume: rec('resume', true),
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
        ListAllBookmarks: async () => [],
        ListAllAnnotations: async () => [],
        DictStatus: async () => ({ installed: true, path: '', entries: 770611 }),
        ListFonts: async () => [],
        EdgeVoices: async () => [],
        VocabStats: async () => ({ total: 0, new: 0, learning: 0, known: 0, ignored: 0, due: 0 }),
        LookupWord: async (b, c, o, word) => ({
          found: true,
          query: word,
          matched: word,
          lemmatized: false,
          entry: {
            word,
            phonetic: '',
            definition: '',
            pos: 'n',
            tag: '',
            collins: 1,
            frq: 1,
            bnc: 1,
            translation: 'n. 测试',
          },
          common: false,
          seenCount: 1,
          recorded: false,
          vocabId: '',
        }),
      };
      window.go = {
        app: {
          Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
          App: new Proxy(
            { SelectEpubFiles: async () => '' },
            { get: (t, k) => (k in t ? t[k] : async () => '') },
          ),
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

  // Enter the book the way a reader does — from the shelf — so that the back
  // gesture has a page underneath it to pop (see Q8).
  await page.goto('http://localhost:4173/');
  await page.waitForSelector('.book-card', { timeout: 5000 });
  await page.click('.book-card');
  await page.waitForSelector('.reader');
  await page.addScriptTag({ content: TOUCH });
  await page.waitForSelector('.page-sheet .page-num');
  await page.waitForTimeout(400);

  const chromeUp = () =>
    page.evaluate(() => {
      const el = document.querySelector('.reader-chrome.top');
      return !!el && !el.classList.contains('chrome-hidden');
    });
  const cards = () => page.locator('.dict-card').count();
  const toolbar = () =>
    page.evaluate(() => {
      const el = document.querySelector('.sel-toolbar');
      const sel = window.getSelection();
      const content = document.querySelector('.reader-content');
      return {
        toolbar: !!el,
        selected: !!sel && sel.rangeCount > 0 && !sel.isCollapsed,
        text: sel ? String(sel).slice(0, 20) : '',
        userSelect: content ? getComputedStyle(content).userSelect : '',
        readerClass: document.querySelector('.reader')?.className ?? '',
        inReader: !!content?.closest('.reader'),
        match: content ? content.matches('.reader.listening .reader-content') : null,
        parent: content?.parentElement?.className ?? '',
      };
    });
  const num = () =>
    page.evaluate(() => {
      const el = document.querySelector('.page-sheet .page-num');
      const m = (el?.textContent || '').match(/(\d+)/);
      return m ? Number(m[1]) : -1;
    });
  const listening = () => page.evaluate(() => !!document.querySelector('.listen-bar'));

  // A point that really is on a word: first character of the first paragraph
  // with a text node, taken from a Range so it is the glyph and not the box.
  const wordPoint = await page.evaluate(() => {
    for (const p of document.querySelectorAll('.reader-content p')) {
      const t = p.firstChild;
      if (!t || t.nodeType !== 3 || !t.textContent.trim()) continue;
      const r = document.createRange();
      r.setStart(t, 0);
      r.setEnd(t, 1);
      const b = r.getBoundingClientRect();
      if (b.width > 1 && b.height > 1) {
        return { x: b.left + b.width / 2, y: b.top + b.height / 2, text: t.textContent.slice(0, 12) };
      }
    }
    return null;
  });
  if (!wordPoint) {
    console.log('FAIL  no word on the first page to aim at');
    await browser.close();
    process.exit(1);
  }

  // Q0: the control. Same point, same tap, no session — the card must appear.
  await page.evaluate((p) => window.__tap(p.x, p.y), wordPoint);
  await page.waitForTimeout(600);
  check(
    'a tap on a word opens the card when not listening',
    (await cards()) > 0,
    `tapped "${wordPoint.text}" -> ${await cards()} card(s)`,
  );
  await page.evaluate(() => window.__tap(8, 8));
  await page.waitForTimeout(400);

  // Start 听书 the way the phone chrome does, then pause it: the tap behaviour
  // is a property of the session, not of whether sound is coming out.
  await page.evaluate(() => {
    const stage = document.querySelector('.reader-stage') || document.body;
    stage.click();
  });
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('.m-tab')].find((b) =>
      (b.textContent || '').trim() === '听书',
    );
    btn?.click();
  });
  await page.waitForSelector('.listen-bar', { timeout: 3000 });
  await page.click('.listen-bar .lb-play');
  await page.waitForTimeout(400);
  check('the session is running for the checks below', await listening(), '');

  // Q1
  await page.evaluate((p) => window.__tap(p.x, p.y), wordPoint);
  await page.waitForTimeout(700);
  check(
    'the same tap opens nothing while listening',
    (await cards()) === 0 && !(await chromeUp()),
    `${await cards()} card(s), chrome ${(await chromeUp()) ? 'up' : 'down'}`,
  );

  // Q2: the left margin is blank paper (the sheet's MARGIN is 22px), so this
  // is not a word and not a turn zone — the old behaviour was "any tap toggles
  // the chrome".
  const blank = await page.evaluate(() => {
    const bar = document.querySelector('.listen-bar');
    const top = bar ? bar.getBoundingClientRect().top : window.innerHeight;
    return { x: 8, y: Math.min(420, top - 40) };
  });
  const before = await page.evaluate(() => location.pathname + '#' + history.length);
  await page.evaluate((p) => window.__tap(p.x, p.y), blank);
  await page.waitForTimeout(600);
  check('a tap on blank paper does not raise the chrome', !(await chromeUp()), '');

  // Q3
  const after = await page.evaluate(() => location.pathname + '#' + history.length);
  check('and nothing navigates', before === after, `${before} -> ${after}`);

  // Q4: a long press must not select, and must not raise the selection toolbar.
  await page.evaluate((p) => window.__hold(p.x, p.y, 700), wordPoint);
  await page.waitForTimeout(400);
  const sel = await toolbar();
  check(
    'a long press selects nothing and shows no toolbar',
    !sel.toolbar && !sel.selected,
    `toolbar=${sel.toolbar} selected=${sel.selected} userSelect=${sel.userSelect} text="${sel.text}"`,
  );

  // Q5: turning pages is the one thing the page still does.
  const startPage = await num();
  await page.evaluate(() => window.__swipe(320, 420, 60, 420, 10));
  await page.waitForTimeout(600);
  const turned = await num();
  check(
    'a horizontal swipe still turns the page',
    turned === startPage + 1,
    `${startPage} -> ${turned}`,
  );
  await page.evaluate(() => window.__swipe(60, 420, 320, 420, 10));
  await page.waitForTimeout(600);

  // Q6
  await page.click('.listen-bar .lb-close');
  await page.waitForTimeout(600);
  check(
    '✕ still ends the session, and stays in the book',
    !(await listening()) && (await page.evaluate(() => location.pathname)).includes('/read'),
    '',
  );

  // Q7: the block belonged to the session, not to the reader's hands for good.
  await page.evaluate((p) => window.__tap(p.x, p.y), wordPoint);
  await page.waitForTimeout(600);
  check(
    'after which the same tap opens the card again',
    (await cards()) > 0,
    `${await cards()} card(s)`,
  );
  await page.evaluate(() => window.__tap(8, 8));
  await page.waitForTimeout(300);

  // Q8: back leaves 听书 first, then the book.
  await page.evaluate(() => {
    const stage = document.querySelector('.reader-stage') || document.body;
    stage.click();
  });
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('.m-tab')].find((b) =>
      (b.textContent || '').trim() === '听书',
    );
    btn?.click();
  });
  await page.waitForSelector('.listen-bar', { timeout: 3000 });
  await page.waitForTimeout(300);
  const firstBack = await page.evaluate(() => window.__wailsBack?.());
  await page.waitForTimeout(700);
  const stillHere = await page.evaluate(() => location.pathname);
  check(
    'back leaves 听书 and keeps the book open',
    firstBack === true && !(await listening()) && stillHere.includes('/read'),
    `handled=${firstBack}, ${stillHere}`,
  );
  await page.evaluate(() => window.__wailsBack?.());
  await page.waitForTimeout(800);
  const gone = await page.evaluate(() => location.pathname);
  check('and the next back leaves the book', !gone.includes('/read'), `now ${gone}`);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await browser.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
