// Shelf density: how many covers a row holds.
//
// The choice lives in the sort sheet (which is therefore titled 排序与视图) and
// reaches the phone layout only. That is not laziness: the desktop grid is
// `auto-fill minmax(210px, 1fr)` — a width-driven count that already responds to
// the window — while a phone has exactly one width, so the only way to fit more
// covers on it is to be told. A number picked on a 360px screen must not travel
// to a 1400px window where it would paint three enormous covers.
//
// Run: node web/e2e/run.cjs shelf-cols
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
// The real phone is 360 CSS px wide (1080 physical / dpr 3) — the tightest
// width four columns has to survive.
const PHONE = { width: 360, height: 758 };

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

  await ctx.addInitScript(() => {
    // Nine books: enough for three rows of three, few enough that one page
    // (six rows — 12 cards at two per row) paints all of them at once.
    const mk = (i) => ({
      id: 'b' + i,
      title: '第' + i + '本收藏',
      author: '作者' + i,
      language: 'zh',
      publisher: '',
      description: '',
      identifier: '',
      coverHref: null,
      coverUrl: null,
      thumbUrl: null,
      sourceName: null,
      chapterCount: 3,
      // Two tags on the first three books: the card draws them, and a 76px
      // card is exactly the width where they stop fitting.
      tags: i <= 3 ? ['英文原版', '小说'] : [],
      shelfId: 'default',
      deletedAt: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    const books = Array.from({ length: 9 }, (_, i) => mk(i + 1));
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
  });

  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.book-card');
  await page.waitForTimeout(300);

  const columns = () =>
    page.evaluate(() => {
      const g = document.querySelector('.grid');
      if (!g) return 0;
      const v = getComputedStyle(g).gridTemplateColumns.trim();
      return v ? v.split(/\s+/).length : 0;
    });
  const cards = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.book-card')].map((el) => {
        const r = el.getBoundingClientRect();
        return { w: Math.round(r.width), left: Math.round(r.left), right: Math.round(r.right) };
      }),
    );
  /** Cards the grid actually placed on one row. */
  const perRow = async () => {
    const list = await cards();
    if (!list.length) return 0;
    const top = Math.round(list[0].left);
    const tops = await page.evaluate(() =>
      [...document.querySelectorAll('.book-card')].map((el) => Math.round(el.getBoundingClientRect().top)),
    );
    const first = tops[0];
    return tops.filter((t) => Math.abs(t - first) < 4).length && top >= 0 ? tops.filter((t) => Math.abs(t - first) < 4).length : 0;
  };

  const chipState = () =>
    page.evaluate(() => {
      const grid = document.querySelector('.grid');
      const shown = [...grid.querySelectorAll('.book-tag')].filter(
        (el) => el.getBoundingClientRect().width > 0,
      );
      const clipped = shown.filter((el) => el.scrollWidth > el.clientWidth + 1);
      // Rendered chips only: the ones this density hides are still in the DOM,
      // so counting nodes would report two on every card.
      const perCard = [...grid.querySelectorAll('.book-card')].map(
        (c) =>
          [...c.querySelectorAll('.book-tag')].filter(
            (el) => el.getBoundingClientRect().width > 0,
          ).length,
      );
      return { shown: shown.length, clipped: clipped.length, maxPerCard: Math.max(0, ...perCard) };
    });

  const openSheet = async () => {
    await page.locator('.lib-sort-toggle').tap();
    await page.waitForSelector('.sheet');
    await page.waitForTimeout(250);
  };

  // C1 — the sheet is where density lives, next to the orders.
  await openSheet();
  const sheetInfo = await page.evaluate(() => {
    const title = document.querySelector('.sheet-title')?.textContent.trim() ?? '';
    const label = [...document.querySelectorAll('.sheet-label')].map((el) => el.textContent.trim());
    const chips = [...document.querySelectorAll('.sheet-cols .sheet-col-chip')].map((el) =>
      el.textContent.trim(),
    );
    const marked = document.querySelector('.sheet-cols .sheet-col-chip.on')?.textContent.trim() ?? '';
    return { title, label, chips, marked };
  });
  check('the sheet says it holds both jobs', /排序/.test(sheetInfo.title) && /视图|显示/.test(sheetInfo.title), sheetInfo.title);
  check('a 每行显示 section is there', sheetInfo.label.some((l) => l.includes('每行')), JSON.stringify(sheetInfo.label));
  check(
    'it offers 自动 and the three counts',
    sheetInfo.chips.length === 4 && sheetInfo.chips.includes('自动') && ['2', '3', '4'].every((n) => sheetInfo.chips.includes(n)),
    JSON.stringify(sheetInfo.chips),
  );
  check('an untouched install sits on 自动', sheetInfo.marked === '自动', sheetInfo.marked);
  check('and the phone grid is still two columns', (await columns()) === 2, String(await columns()));
  await page.screenshot({ path: path.join(__sh, 'shelf-cols-1-sheet.png') });

  // C2 — picking 3 folds the rows, in place (no close, no reload).
  await page.evaluate(() => {
    [...document.querySelectorAll('.sheet-cols .sheet-col-chip')].find((el) => el.textContent.trim() === '3')?.click();
  });
  await page.waitForTimeout(300);
  check('picking 3 makes three columns', (await columns()) === 3, String(await columns()));
  check('the sheet stays open to compare against the grid', (await page.locator('.sheet').count()) === 1, '');
  check('the grid places three cards on a row', (await perRow()) === 3, String(await perRow()));
  const threeCards = await cards();
  const merged = new Set(threeCards.map((c) => `${c.left}-${c.right}`));
  check(
    'every card sits in its own column (no overlap)',
    merged.size === 3,
    `${merged.size} distinct spans of ${threeCards.length} cards`,
  );
  const tags3 = await chipState();
  check(
    'three columns keeps one tag chip, unclipped',
    tags3.shown > 0 && tags3.clipped === 0 && tags3.maxPerCard <= 1,
    JSON.stringify(tags3),
  );

  // C3 — a row full of narrower covers must still fit the screen.
  const fits = await page.evaluate(() => {
    const sc = document.querySelector('.lib-scroll');
    const doc = document.documentElement;
    return { scroll: sc ? sc.scrollWidth - sc.clientWidth : -1, page: doc.scrollWidth - doc.clientWidth };
  });
  check('three columns do not push the page sideways', fits.scroll <= 0 && fits.page <= 0, JSON.stringify(fits));

  await page.evaluate(() => document.querySelector('.sheet-mask')?.click());
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(__sh, 'shelf-cols-2-three.png') });

  // C4 — the choice is remembered, like every other display preference.
  const stored = await page.evaluate(() => localStorage.getItem('epubmaker.shelfCols'));
  check('the choice is written down', stored === '3', String(stored));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.book-card');
  await page.waitForTimeout(400);
  check('and comes back after a reload', (await columns()) === 3, String(await columns()));

  // C5 — four columns is the densest option and the tightest fit.
  await openSheet();
  await page.evaluate(() => {
    [...document.querySelectorAll('.sheet-cols .sheet-col-chip')].find((el) => el.textContent.trim() === '4')?.click();
  });
  await page.waitForTimeout(300);
  check('picking 4 makes four columns', (await columns()) === 4, String(await columns()));
  check('four cards on a row', (await perRow()) === 4, String(await perRow()));
  const fourCards = await cards();
  const narrowest = Math.min(...fourCards.map((c) => c.w));
  check('a four-column card is still wide enough to read a title', narrowest >= 60, `${narrowest}px`);
  const titleFits = await page.evaluate(() => {
    const t = document.querySelector('.book-card .book-title');
    const card = document.querySelector('.book-card');
    return t && card ? { tw: Math.round(t.getBoundingClientRect().width), cw: Math.round(card.getBoundingClientRect().width) } : null;
  });
  check(
    'the title fills its card rather than overflowing it',
    !!titleFits && titleFits.tw > 0 && titleFits.tw <= titleFits.cw,
    JSON.stringify(titleFits),
  );
  // A 76px card cannot hold two chips: they shrink (overflow:hidden makes a
  // flex item's automatic minimum 0) and both end up as "英…" / "小…". One chip
  // is the most that fits, so the row keeps the first and drops the rest --
  // including the active filter's highlight, which is the reason the row is
  // still drawn at this density at all.
  const tags = await chipState();
  check(
    'four columns keeps one tag chip instead of clipping two to "英…"',
    tags.shown > 0 && tags.clipped === 0 && tags.maxPerCard <= 1,
    JSON.stringify(tags),
  );

  await page.evaluate(() => document.querySelector('.sheet-mask')?.click());
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(__sh, 'shelf-cols-3-four.png') });

  // C6 — 自动 goes back to the layout the app shipped with, and forgets the key
  // (an absent key is what "never chosen" means, so a later default can move).
  await openSheet();
  await page.evaluate(() => {
    [...document.querySelectorAll('.sheet-cols .sheet-col-chip')].find((el) => el.textContent.trim() === '自动')?.click();
  });
  await page.waitForTimeout(300);
  check('自动 restores two columns', (await columns()) === 2, String(await columns()));
  const cleared = await page.evaluate(() => localStorage.getItem('epubmaker.shelfCols'));
  check('and removes the stored key', cleared === null, String(cleared));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await browser.close();
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
