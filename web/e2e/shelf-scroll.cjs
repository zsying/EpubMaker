// Coming back from a book leaves the shelf where it was.
//
// The shelf is a place you browse: you scroll to #24, open it, decide it is not
// tonight's book, and close it. Landing back at the top means finding #25 again
// by hand, every time — so the position is remembered for the visit and put
// back on the way in.
//
// Two things make this more than `scrollTop = saved`:
//   - the phone paints the shelf in pages (12 cards at two per row), so a deep
//     position needs more cards than the first page holds: the restore has to
//     keep asking for the next page until the target is on screen, or the
//     browser clamps the scroll to the end of what exists;
//   - the position belongs to a shelf and an order. A re-sort or a different
//     shelf must not inherit it, so the memory is keyed by both.
//
// Run: node web/e2e/run.cjs shelf-scroll
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

function mock() {
  const mk = (i) => ({
    id: 'b' + i,
    title: '书' + String(i).padStart(2, '0'),
    author: '',
    language: 'zh',
    publisher: '',
    description: '',
    identifier: '',
    coverHref: null,
    coverUrl: null,
    thumbUrl: null,
    sourceName: null,
    chapterCount: 1,
    tags: [],
    shelfId: 'default',
    deletedAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  });
  const books = Array.from({ length: 40 }, (_, i) => mk(i + 1));
  // A real shelf is ordered by when a book was last read, so opening one moves
  // it to the front. That re-sort is what makes the restore more than a single
  // `scrollTop =`: React re-inserts every card, the scroller is empty for a
  // frame, and the browser clamps the offset to 0 in the middle of it.
  let reorder = false;
  const opened = [];
  window.__reorderAfterReading = (on) => {
    reorder = on;
  };
  const shelves = [
    { id: 'default', name: '书架', position: 0, bookCount: books.length, hasLock: false, locked: false },
  ];
  const chapter = () => ({ title: 'Chapter 1', html: '<p>正文</p>' });
  const backend = {
    ListShelves: async () => shelves,
    ListBooks: async () => {
      if (!reorder || opened.length === 0) return books;
      const i = books.findIndex((b) => b.id === opened[opened.length - 1]);
      if (i <= 0) return books;
      return [books[i], ...books.slice(0, i), ...books.slice(i + 1)];
    },
    ListProgress: async () => [],
    DictStatus: async () => ({ installed: true, path: '', entries: 1 }),
    GetBook: async (id) => {
      opened.push(id);
      return books.find((b) => b.id === id) ?? books[0];
    },
    ListChapters: async () => [
      { id: 'c1', bookId: 'b1', index: 0, title: 'Chapter 1', href: 'c1.xhtml', updatedAt: '' },
    ],
    BookTOC: async () => [{ href: 'c1.xhtml', title: 'Chapter 1' }],
    RenderChapter: chapter,
    ChapterSource: chapter,
    GetProgress: async () => null,
    SaveProgress: async () => null,
    ListBookmarks: async () => [],
    ListAnnotations: async () => [],
    LogClient: async () => null,
  };
  window.go = {
    app: {
      Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
      App: new Proxy({}, { get: () => async () => '' }),
    },
  };
  window._wails = {};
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
  await ctx.addInitScript(mock);

  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('.book-card');
  await page.waitForTimeout(400);

  const view = () =>
    page.evaluate(() => {
      const el = document.querySelector('.lib-scroll');
      const box = el.getBoundingClientRect();
      // The first card whose top is inside the visible part of the scroller —
      // the anchor a reader would point at.
      const first = [...document.querySelectorAll('.book-card')]
        .map((c) => ({ top: c.getBoundingClientRect().top, title: c.querySelector('.book-title')?.textContent }))
        .filter((c) => c.top >= box.top - 1)
        .sort((a, b) => a.top - b.top)[0];
      return {
        top: Math.round(el.scrollTop),
        max: Math.round(el.scrollHeight - el.clientHeight),
        cards: document.querySelectorAll('.book-card').length,
        first: first?.title ?? null,
      };
    });

  // Scroll down in steps: the phone's paging only grows when the sentinel comes
  // into view, so one big jump would stop at the end of page one.
  const start = await view();
  check('the shelf paints its first page', start.cards === 12 && start.top === 0, JSON.stringify(start));

  // Tripwire for a phone-only fix: Android WebView drops the offset to 0 when
  // the shelf's cards are re-ordered, and scroll anchoring is what it acts on.
  // Desktop chromium keeps the offset either way, so this cannot assert the
  // behaviour — only that the line is still there.
  const anchorPolicy = await page.evaluate(
    () => getComputedStyle(document.querySelector('.lib-scroll')).overflowAnchor,
  );
  check('the scroller keeps the browser from re-anchoring it', anchorPolicy === 'none', anchorPolicy);
  for (let i = 0; i < 8; i++) {
    await page.evaluate(() => {
      const el = document.querySelector('.lib-scroll');
      el.scrollTop = el.scrollTop + 500;
    });
    await page.waitForTimeout(220);
  }
  const deep = await view();
  check('scrolling deeper loads more cards', deep.cards > 12, `${deep.cards} cards`);
  check('and the shelf is scrolled well past the first page', deep.top > 1500, `${deep.top}px of ${deep.max}`);

  // Open the book that is at the top of the viewport, the way a reader does.
  const anchor = deep.first;
  await page.evaluate((title) => {
    const card = [...document.querySelectorAll('.book-card')].find(
      (c) => c.querySelector('.book-title')?.textContent === title,
    );
    card?.click();
  }, anchor);
  await page.waitForSelector('.reader', { timeout: 5000 });
  await page.waitForTimeout(300);

  // Back to the shelf.
  await page.goBack();
  await page.waitForSelector('.book-card', { timeout: 5000 });
  await page.waitForTimeout(800);
  const back = await view();

  check('the shelf is not back at the top', back.top > 0, `${back.top}px`);
  check(
    'it is where it was left',
    Math.abs(back.top - deep.top) <= 2,
    `${deep.top} -> ${back.top}`,
  );
  check('with the same book at the top of the screen', back.first === anchor, `${anchor} -> ${back.first}`);

  // The memory follows the reader: scrolled back to the top, the next visit
  // restores the top, not the deep position from the visit before. Scrolled
  // with a wheel rather than by writing scrollTop, because a real scroll is
  // also what tells the restore to let go of the list.
  await page.mouse.move(200, 400);
  await page.mouse.wheel(0, -6000);
  await page.waitForTimeout(400);
  const top = await view();
  await page.evaluate(() => {
    const card = document.querySelector('.book-card');
    card?.click();
  });
  await page.waitForSelector('.reader', { timeout: 5000 });
  await page.goBack();
  await page.waitForSelector('.book-card', { timeout: 5000 });
  await page.waitForTimeout(800);
  const second = await view();
  check(
    'a visit made from the top comes back to the top',
    Math.abs(second.top - top.top) <= 2 && second.top < 60,
    `${top.top} -> ${second.top}`,
  );

  // Now the case only the phone showed: the shelf re-sorts while you are away
  // (you just read a book, so it moves to the front), every card is re-inserted,
  // and the browser clamps the offset to 0 in the gap. The position has to
  // survive that, or "back where I was" is a promise the feature cannot keep.
  //
  // Only the re-sort is reproduced here — desktop chromium reorders without
  // ever emptying the container, so it does not clamp and cannot reproduce the
  // jump. The clamp itself was measured on the phone (WebView empties the
  // scroller for a frame while React re-inserts the cards); what a desktop gate
  // can hold down is the part that used to be untested: the offset surviving a
  // re-sort, and the re-sort actually happening.
  await page.evaluate(() => window.__reorderAfterReading(true));
  for (let i = 0; i < 8; i++) {
    await page.evaluate(() => {
      const el = document.querySelector('.lib-scroll');
      el.scrollTop = el.scrollTop + 500;
    });
    await page.waitForTimeout(220);
  }
  const deep2 = await view();
  check('the shelf can be scrolled deep again', deep2.top > 1500, `${deep2.top}px`);
  await page.evaluate((title) => {
    const card = [...document.querySelectorAll('.book-card')].find(
      (c) => c.querySelector('.book-title')?.textContent === title,
    );
    card?.click();
  }, deep2.first);
  await page.waitForSelector('.reader', { timeout: 5000 });
  await page.waitForTimeout(300);
  await page.goBack();
  await page.waitForSelector('.book-card', { timeout: 5000 });
  // Long enough for the re-sort to land, which is the moment it would break.
  await page.waitForTimeout(1200);
  const afterResort = await view();
  check(
    'a re-sort on the way back does not reset the offset',
    Math.abs(afterResort.top - deep2.top) <= 2,
    `${deep2.top} -> ${afterResort.top}`,
  );
  const nowFirst = await page.evaluate(
    () => document.querySelector('.book-card .book-title')?.textContent ?? null,
  );
  check(
    'and the book that was read really did move to the front',
    nowFirst === deep2.first,
    `${deep2.first} -> ${nowFirst}`,
  );

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await page.screenshot({ path: __e2e.SHOTS + '/shelf-scroll.png' });
  await browser.close();
  process.exit(failed ? 1 : 0);
}

const __e2e = require('./e2e-paths.cjs');
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
