// Gate for the tap router in scroll mode.
//
// Paged mode routes every touch tap through `routeTap()`, which weighs the
// dictionary card, an annotation mark, a word, and finally the chrome. Scroll
// mode had a second, hand-rolled copy of that list attached to a native click
// listener -- the same job with one rule left out: the tap that dismisses the
// card is supposed to do nothing else, because the card was the thing the
// finger was aimed at. Without it, dismissing a card over a paragraph looks up
// whatever sits under that same finger and a new card appears where the old one
// was.
//
// The two modes are NOT meant to be identical. Scroll mode toggles the chrome
// from the middle third only: a tap is often the tail of a scroll, and a menu
// over the text you were reading reads as a bug. That asymmetry is pinned here
// as well, so unifying the router cannot quietly swallow it.
//
//   S1  switching to scroll mode lands on the scrolling paper
//   S2  a tap in the middle third opens the chrome, a second one closes it
//   S3  a tap in the left third does not (the asymmetry above)
//   S4  a tap on a word still opens the dictionary card
//   S5  a tap elsewhere with the card open dismisses it and opens nothing
//
// Run: node web/e2e/run.cjs scroll-tap
// Needs the built frontend served at localhost:4173:
//   cd web && ../node_modules/.bin/vite preview --port 4173 --strictPort
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const BASE = 'http://localhost:4173';

const PHONE = { width: 390, height: 844 };

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    ({ fx }) => {
      localStorage.setItem('epubmaker.fontSize', '19');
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
        RenderChapter: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
        ChapterSource: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
        GetProgress: async () => null,
        SaveProgress: async () => null,
        ListBookmarks: async () => [],
        ListAnnotations: async () => [],
        ListAllBookmarks: async () => [],
        ListAllAnnotations: async () => [],
        AddBookmark: async () => ({ id: 'bm-new', anchor: 0, label: '' }),
        DeleteBookmark: async () => true,
        DictStatus: async () => ({ installed: true, path: '', entries: 770611 }),
        ListFonts: async () => [],
        EdgeVoices: async () => [],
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
    },
    { fx: FX },
  );
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });
  await page.goto(`${BASE}/books/${FX.book.id}/read`);
  await page.waitForSelector('.reader-stage .page-sheet');
  await page.waitForFunction(() => !!document.querySelector('.reader-content p'));
  await sleep(500);

  const cdp = await ctx.newCDPSession(page);
  const tap = async (x, y, wait = 420) => {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y }],
    });
    await sleep(60);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(wait);
  };
  const topBarOpen = () =>
    page.evaluate(() => {
      const el = document.querySelector('.reader-chrome.top');
      return !!el && !el.classList.contains('chrome-hidden');
    });
  const cardCount = () => page.locator('.dict-card').count();

  // ---------------------------------------------------------------- S1
  // A tap that lands on a word opens the card instead of the chrome, and which
  // points those are depends on the paragraph flow -- so try a few, dismissing
  // any card on the way, until one toggles the bar.
  const openChromeByTap = async () => {
    for (const x of [PHONE.width / 2, PHONE.width / 2 - 60, PHONE.width / 2 + 60]) {
      for (const y of [PHONE.height / 2, PHONE.height * 0.42, PHONE.height * 0.58]) {
        await tap(x, y);
        if ((await cardCount()) > 0) {
          await page.keyboard.press('Escape');
          await sleep(220);
          continue;
        }
        if (await topBarOpen()) return { x, y };
      }
    }
    return null;
  };
  const opened = await openChromeByTap();
  if (!opened) throw new Error('the chrome never opened in paged mode');
  // The phone's own path: 设置 sheet -> 滚动. (The 滚动 button beside the
  // desktop arrows is in the other branch of the same component.)
  await page.locator('.reader-chrome .m-tab', { hasText: '设置' }).first().tap();
  await page.waitForSelector('.rd-sheet');
  await page.locator('.rd-sheet button', { hasText: '滚动' }).first().tap();
  await sleep(500);
  // The sheet stays up after a mode change; dismiss it on its own mask so the
  // next taps land on the page and not on a floating panel.
  const mask = page.locator('.sheet-mask');
  if ((await mask.count()) > 0) {
    await mask.first().tap({ position: { x: 6, y: 6 } });
    await sleep(350);
  }
  await sleep(600);
  const inScroll = (await page.locator('.reader-paper').count()) === 1;
  check('switching to 滚动 lands on the scrolling paper', inScroll, `paper=${inScroll}`);
  // The chrome stays where it was; close it so the tap cases start from a
  // known state. Escape is only pressed while it is open -- a second one would
  // leave the reader.
  if (await topBarOpen()) {
    await page.keyboard.press('Escape');
    await sleep(300);
  }
  check('the chrome is closed before the tap cases', !(await topBarOpen()), '');

  // ---------------------------------------------------------------- S2
  await tap(PHONE.width / 2, PHONE.height / 2);
  check('a put-together tap in the middle third opens the chrome', await topBarOpen(), '');
  await tap(PHONE.width / 2, PHONE.height * 0.62);
  check('a second one closes it', !(await topBarOpen()), '');
  if ((await cardCount()) > 0) {
    // Defensive: a middle tap that landed on a word is a lookup, not a chrome
    // toggle. Not a failure -- but the next case would then start carded.
    await page.keyboard.press('Escape');
    await sleep(200);
  }

  // ---------------------------------------------------------------- S3
  // The documented asymmetry: the left third is not a chrome surface in scroll
  // mode. Pinned so unifying the router cannot erase it.
  await tap(24, PHONE.height * 0.55);
  const cardFromEdge = await cardCount();
  check(
    'a tap in the left third does not open the chrome',
    !(await topBarOpen()) && cardFromEdge === 0,
    `card=${cardFromEdge}`,
  );

  // ---------------------------------------------------------------- S4
  const word = await page.evaluate(() => {
    for (const p of document.querySelectorAll('.reader-content p')) {
      const t = p.firstChild;
      if (!t || t.nodeType !== 3 || !t.textContent.trim()) continue;
      const r = document.createRange();
      r.setStart(t, 0);
      r.setEnd(t, Math.min(5, t.textContent.length));
      const b = r.getBoundingClientRect();
      if (b.top < 140 || b.bottom > window.innerHeight - 120) continue;
      return {
        x: b.left + Math.min(18, b.width / 2),
        y: b.top + b.height / 2,
        text: t.textContent.slice(0, 12),
      };
    }
    return null;
  });
  if (!word) throw new Error('no paragraph was on screen to tap');
  await tap(word.x, word.y, 700);
  const cardOpen = await cardCount();
  check('a tap on a word opens the dictionary card', cardOpen === 1, `${word.text} card=${cardOpen}`);

  // ---------------------------------------------------------------- S5
  // The rule scroll mode was missing: the tap that dismisses the card is spent
  // on the card. Aim at a word a little below the card, so "dismiss" and "look
  // up whatever is under the finger" give visibly different answers.
  const away = await page.evaluate(() => {
    const c = document.querySelector('.dict-card');
    const cr = c ? c.getBoundingClientRect() : null;
    for (const p of document.querySelectorAll('.reader-content p')) {
      const t = p.firstChild;
      if (!t || t.nodeType !== 3 || !t.textContent.trim()) continue;
      const r = document.createRange();
      r.setStart(t, 0);
      r.setEnd(t, Math.min(5, t.textContent.length));
      const b = r.getBoundingClientRect();
      if (b.top < 140 || b.bottom > window.innerHeight - 120) continue;
      if (cr && b.top < cr.bottom + 12 && b.bottom > cr.top - 12) continue;
      return { x: b.left + Math.min(18, b.width / 2), y: b.top + b.height / 2, text: t.textContent.slice(0, 12) };
    }
    return null;
  });
  if (away) {
    await tap(away.x, away.y, 800);
    const left = await cardCount();
    const text = await page.evaluate(() => {
      const c = document.querySelector('.dict-card');
      return c ? c.textContent.replace(/\s+/g, ' ').slice(0, 60) : '';
    });
    check(
      'a tap away from an open card dismisses it and opens nothing',
      left === 0,
      `tapped ${away.text} -> cards=${left}${left ? ' [' + text + ']' : ''}`,
    );
  } else {
    check('a tap away from an open card dismisses it and opens nothing', false, 'no target found');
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
