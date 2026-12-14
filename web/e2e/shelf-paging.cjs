// Shelf paging: how much of the shelf the phone paints before scrolling.
//
// The backend returns the whole shelf in one local query, so the page budget is
// a rendering cost, not a data one: 30 covers as base64 data URLs is real
// decoding work and the first paint should not pay for all of it.
//
// That budget used to be a flat 12 cards. Twelve is six rows at two per row —
// more than a phone screen — but only three rows at four per row, i.e. less
// than a screen, so the load-more sentinel sat inside the (240px-inflated)
// viewport on mount and the first page was immediately followed by a second
// one. The budget now follows the density: six rows, whatever the count.
//
// Run: node web/e2e/run.cjs shelf-paging
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const path = require('path');
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const PHONE = { width: 360, height: 758 };
// 30 books: enough that a page of 24 is not the whole shelf, so "did the
// second page arrive?" stays a real question at every density.
const TOTAL = 30;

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

  await ctx.addInitScript((total) => {
    const mk = (i) => ({
      id: 'b' + i,
      title: '第' + i + '本收藏',
      author: '作者' + i,
      language: 'zh',
      publisher: '',
      description: '',
      identifier: '',
      coverHref: null,
      // No cover bytes: the gate is about card counts, and base64 covers would
      // only make the timing depend on image decode speed.
      coverUrl: null,
      thumbUrl: null,
      sourceName: null,
      chapterCount: 3,
      tags: [],
      shelfId: 'default',
      deletedAt: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    const books = Array.from({ length: total }, (_, i) => mk(i + 1));
    const backend = {
      ListShelves: async () => [
        { id: 'default', name: '书架', position: 0, bookCount: books.length, hasLock: false, locked: false },
      ],
      ListBooks: async () => books,
      ListProgress: async () => [],
      DictStatus: async () => ({ installed: true, path: '', entries: 770000 }),
    };
    window.go = {
      app: {
        Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
        App: new Proxy({}, { get: () => async () => '' }),
      },
    };
    window._wails = {};
  }, TOTAL);

  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });
  page.on('pageerror', (e) => console.log('  [pageerror]', e.message));

  /** Everything the count assertions need, measured in one round trip. */
  const state = () =>
    page.evaluate(() => {
      const grid = document.querySelector('.grid');
      const sc = document.querySelector('.lib-scroll');
      const cards = grid ? [...grid.querySelectorAll('.book-card')] : [];
      const tops = cards.map((el) => Math.round(el.getBoundingClientRect().top));
      const rows = new Set(tops).size;
      const outer = sc ? sc.getBoundingClientRect() : null;
      const last = cards.length ? cards[cards.length - 1].getBoundingClientRect() : null;
      return {
        cards: cards.length,
        rows,
        cardH: cards.length ? Math.round(cards[0].getBoundingClientRect().height) : 0,
        // How far the rendered page reaches past the fold — negative means the
        // reader would see empty space and the sentinel.
        below: last && outer ? Math.round(last.bottom - outer.bottom) : null,
        scrollH: sc ? sc.scrollHeight : 0,
        clientH: sc ? sc.clientHeight : 0,
        sentinel: !!document.querySelector('.lib-sentinel, .grid + div'),
      };
    });

  // One jump to the bottom appends exactly one page: the reader has to scroll
  // again for the next, because the sentinel leaves the viewport the moment the
  // list grows. Repeat until it stops growing, like a thumb would.
  const scrollToEnd = async () => {
    let last = -1;
    for (let i = 0; i < 6; i++) {
      const n = await page.evaluate(() => {
        const s = document.querySelector('.lib-scroll');
        if (s) s.scrollTop = s.scrollHeight;
        return document.querySelectorAll('.book-card').length;
      });
      await page.waitForTimeout(450);
      const now = await page.evaluate(() => document.querySelectorAll('.book-card').length);
      if (now === n && now === last) break;
      last = now;
    }
  };
  const scrollToTop = async () => {
    await page.evaluate(() => {
      const s = document.querySelector('.lib-scroll');
      if (s) s.scrollTop = 0;
    });
    await page.waitForTimeout(250);
  };

  const openSheet = async () => {
    await page.locator('.lib-sort-toggle').tap();
    await page.waitForSelector('.sheet');
    await page.waitForTimeout(250);
  };
  const pickCols = async (label) => {
    await openSheet();
    await page.evaluate((l) => {
      [...document.querySelectorAll('.sheet-cols .sheet-col-chip')]
        .find((el) => el.textContent.trim() === l)
        ?.click();
    }, label);
    await page.waitForTimeout(400);
    await page.evaluate(() => document.querySelector('.sheet-mask')?.click());
    await page.waitForTimeout(250);
  };

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.book-card');
  await page.waitForTimeout(500);

  /* ---------------- 自动 / two per row: the historical six rows ---------------- */

  const auto = await state();
  console.log('  [measure] 自动', JSON.stringify(auto));
  check('自动 paints one page, not the shelf', auto.cards === 12, `${auto.cards} of ${TOTAL}`);
  check('自动 fills six rows', auto.rows === 6, `${auto.rows} rows, card ${auto.cardH}px`);
  check(
    'and that page is taller than the screen (no empty fold)',
    auto.below > 0,
    `last card ${auto.below}px past the fold`,
  );
  await page.waitForTimeout(700);
  check('nothing loads while the reader sits still', (await state()).cards === 12, '');
  await page.screenshot({ path: path.join(__sh, 'shelf-paging-1-two.png') });

  await scrollToEnd();
  const autoEnd = await state();
  check('scrolling to the end loads the rest', autoEnd.cards === TOTAL, `${autoEnd.cards}`);

  /* ---------------- four per row: the budget must grow with the density ------- */

  await scrollToTop();
  await pickCols('4');
  const four = await state();
  console.log('  [measure] 4 列', JSON.stringify(four));
  check('4 per row starts at 24 (four columns × six rows)', four.cards === 24, `${four.cards}`);
  check('4 per row paints six rows', four.rows === 6, `${four.rows} rows, card ${four.cardH}px`);
  check(
    'the first page still reaches past the fold',
    four.below > 0,
    `last card ${four.below}px past the fold`,
  );
  await page.waitForTimeout(800);
  check(
    'and the sentinel does not fire on mount (the old double first page)',
    (await state()).cards === 24,
    `${(await state()).cards}`,
  );
  await page.screenshot({ path: path.join(__sh, 'shelf-paging-2-four.png') });

  await scrollToEnd();
  check('4 per row reaches the end the same way', (await state()).cards === TOTAL, '');

  /* ---------------- three per row, and remembering it ---------------- */

  await scrollToTop();
  await pickCols('3');
  const three = await state();
  console.log('  [measure] 3 列', JSON.stringify(three));
  check('3 per row starts at 18 (three columns × six rows)', three.cards === 18, `${three.cards}`);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.book-card');
  await page.waitForTimeout(500);
  const remembered = await state();
  check('the density is remembered, so is the budget', remembered.cards === 18, `${remembered.cards}`);

  // Back to 自动: two per row and twelve cards again.
  await pickCols('自动');
  const back = await state();
  check('自动 returns to 12 cards', back.cards === 12, `${back.cards}`);
  check(
    'and forgets the stored density',
    (await page.evaluate(() => localStorage.getItem('epubmaker.shelfCols'))) === null,
    '',
  );

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await browser.close();
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
