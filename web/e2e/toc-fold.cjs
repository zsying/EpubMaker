const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
// The table of contents as a fold-out list, not a wall.
//
// Two claims:
//   - a nested outline opens folded. Only the groups on the path to the chapter
//     being read are open, so 目录 says where the reader is without dumping the
//     whole tree;
//   - the fold control is big enough to hit. The caret column is aimed at, not
//     read: 22px is the width of the glyph, not of a thumb.
//
// The fixture is three levels deep on purpose (部 → 章 → 节). A flat outline
// proves nothing about folding.
//
// Run: node web/e2e/run.cjs toc-fold
// Needs a built bundle on http://localhost:4173.
const { chromium } = require('playwright-core');

const BOOK = {
  id: 'fold-book',
  title: 'Fold',
  author: 'Fixture',
  createdAt: new Date().toISOString(),
};
const META = [
  ['c0', 'c0.xhtml', '第一部 甲'],
  ['c1', 'c1.xhtml', '第一章 子一'],
  ['c2', 'c2.xhtml', '第一节 小小一'],
  ['c3', 'c3.xhtml', '第二章 子二'],
  ['c4', 'c4.xhtml', '第二部 乙'],
  ['c5', 'c5.xhtml', '第三章 子三'],
];
const CHAPTERS = META.map(([id, href, title], index) => ({
  id,
  bookId: BOOK.id,
  index,
  title,
  href,
  updatedAt: BOOK.createdAt,
}));
const TOC = [
  {
    title: '第一部 甲',
    href: 'c0.xhtml',
    children: [
      {
        title: '第一章 子一',
        href: 'c1.xhtml',
        children: [{ title: '第一节 小小一', href: 'c2.xhtml' }],
      },
      { title: '第二章 子二', href: 'c3.xhtml' },
    ],
  },
  {
    title: '第二部 乙',
    href: 'c4.xhtml',
    children: [{ title: '第三章 子三', href: 'c5.xhtml' }],
  },
];
const HTML = Object.fromEntries(
  META.map(([id, , title]) => [
    id,
    `<h2>${title}</h2>` +
      Array.from(
        { length: 12 },
        (_, i) =>
          `<p>${title} 的第 ${i + 1} 段。这里放一些正文，好让分页与滚动都有内容可量。</p>`,
      ).join(''),
  ]),
);

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

// Every fixture travels as an argument: addInitScript serializes the function
// source only, so reach-around references would be undefined in the page.
function mock({ BOOK, CHAPTERS, TOC, HTML }) {
  const backend = {
    Paths: async () => ({
      appHome: '',
      configFile: '',
      dataDir: '',
      exportDir: '',
      logDir: '',
      dbFile: '',
    }),
    ListBooks: async () => [BOOK],
    GetBook: async () => BOOK,
    ListChapters: async () => CHAPTERS,
    BookTOC: async () => TOC,
    RenderChapter: async (_b, c) => ({ title: '', html: HTML[c] || '' }),
    ChapterSource: async (_b, c) => ({ title: '', html: HTML[c] || '' }),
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
}

// The rows on screen, in outline order, and the headers' text too — a folded
// group is absent from the DOM, which is what "folded" has to mean.
const rows = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.toc-row')].map((r) => {
      const label = r.querySelector('.toc-item, .drawer-item');
      return (label?.textContent || '').trim();
    }),
  );
const carets = (page) => page.evaluate(() => document.querySelectorAll('.toc-caret:not(.toc-caret-empty)').length);
const caretBox = (page, i = 0) =>
  page.evaluate((n) => {
    const el = document.querySelectorAll('.toc-caret:not(.toc-caret-empty)')[n];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, mid: r.y + r.height / 2, label: el.getAttribute('aria-label') };
  }, i);
// The caret of the row whose label is `title`.
const caretOf = (page, title) =>
  page.evaluate((t) => {
    const row = [...document.querySelectorAll('.toc-row')].find(
      (r) => (r.querySelector('.toc-item, .drawer-item')?.textContent || '').trim() === t,
    );
    const el = row?.querySelector('.toc-caret:not(.toc-caret-empty)');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, mid: r.y + r.height / 2, label: el.getAttribute('aria-label') };
  }, title);
const clickCaret = (page, title) =>
  page.evaluate((t) => {
    const row = [...document.querySelectorAll('.toc-row')].find(
      (r) => (r.querySelector('.toc-item, .drawer-item')?.textContent || '').trim() === t,
    );
    const el = row?.querySelector('.toc-caret:not(.toc-caret-empty)');
    if (!el) return false;
    el.click();
    return true;
  }, title);
const clickLabel = (page, title) =>
  page.evaluate((t) => {
    const row = [...document.querySelectorAll('.toc-row')].find(
      (r) => (r.querySelector('.toc-item, .drawer-item')?.textContent || '').trim() === t,
    );
    const el = row?.querySelector('.toc-item, .drawer-item');
    if (!el) return false;
    el.click();
    return true;
  }, title);

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });

  /* ================================================================== desktop
     Scroll mode keeps the outline in a permanent left column, so the fold is
     observable without opening anything. */
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    await ctx.route('**/wails/runtime.js', (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body:
          'export const Dialogs = { OpenFile: async () => null };\n' +
          'export const Call = { ByName: async () => null };\n',
      }),
    );
    await ctx.addInitScript(mock, { BOOK, CHAPTERS, TOC, HTML });
    await ctx.addInitScript(() => {
      localStorage.setItem('epubmaker.readMode.v2', 'scroll');
    });
    const page = await ctx.newPage();
    await page.goto(`http://localhost:4173/books/${BOOK.id}/read/${CHAPTERS[0].id}`);
    await page.waitForSelector('.toc .toc-row');
    await page.waitForTimeout(500);

    // ---------------------------------------------------------------- D1
    // 第一部 is the chapter being read, so it is open; 第一章 is not, so it is
    // folded; 第二部 is not on the path at all, so it is folded too.
    const first = await rows(page);
    check(
      'a nested outline opens folded',
      JSON.stringify(first) ===
        JSON.stringify(['第一部 甲', '第一章 子一', '第二章 子二', '第二部 乙']),
      JSON.stringify(first),
    );
    check(
      'only the groups on the path to the current chapter are open',
      (await carets(page)) === 3,
      `${await carets(page)} carets`,
    );
    check(
      'a folded group keeps its children out of the DOM',
      !(await page.evaluate(() => document.body.textContent.includes('第一节 小小一'))),
      '',
    );

    // ---------------------------------------------------------------- D2
    // The caret folds and unfolds — and it says which it will do.
    const before = await caretOf(page, '第一章 子一');
    check('the caret announces its state', before?.label === '展开', before?.label || 'none');
    await clickCaret(page, '第一章 子一');
    await page.waitForTimeout(200);
    const opened = await rows(page);
    check(
      'the caret opens the group under it',
      opened.length === 5 && opened.includes('第一节 小小一'),
      JSON.stringify(opened),
    );
    check(
      'and the label flips to 折叠',
      (await caretOf(page, '第一章 子一'))?.label === '折叠',
      '',
    );
    await clickCaret(page, '第一章 子一');
    await page.waitForTimeout(200);
    check('and closes it again', (await rows(page)).length === 4, '');

    // ---------------------------------------------------------------- D3
    // The target: a caret column wide enough to aim at, and live edge to edge.
    const box = await caretOf(page, '第一章 子一');
    check('the caret is a target, not a glyph', !!box && box.w >= 28, box ? `${Math.round(box.w)}x${Math.round(box.h)}` : 'none');
    check('and it is as tall as the row', !!box && box.h >= 30, box ? `${Math.round(box.h)}` : 'none');
    // 2px inside its own right edge: without the wider column this is the
    // label's territory.
    await page.mouse.click(box.right - 2, box.mid);
    await page.waitForTimeout(200);
    check(
      'a click on the far edge of the caret still folds',
      (await rows(page)).length === 5,
      `${(await rows(page)).length} rows`,
    );
    // Put it back.
    await page.mouse.click(box.right - 2, box.mid);
    await page.waitForTimeout(200);

    // ---------------------------------------------------------------- D4
    // Reading into a chapter inside a folded group opens that group: the path
    // is where the reader went, so hiding it would be a TOC that lost him.
    await clickLabel(page, '第二部 乙');
    await page.waitForTimeout(700);
    const afterNav = await rows(page);
    check(
      'opening a chapter inside a folded group opens that group',
      afterNav.includes('第三章 子三'),
      JSON.stringify(afterNav),
    );

    // ---------------------------------------------------------------- D5
    // Fold everything by hand, then 定位 to the current chapter brings the path
    // back. This is the escape hatch a folded outline needs.
    for (const t of ['第一部 甲', '第二部 乙', '第一章 子一', '第三章 子三']) {
      if (await caretOf(page, t)) {
        await clickCaret(page, t);
        await page.waitForTimeout(120);
      }
    }
    const folded = await rows(page);
    check(
      'the reader can fold the path by hand too',
      folded.length <= 2,
      JSON.stringify(folded),
    );
    await page.locator('.toc .toc-locate').click();
    await page.waitForTimeout(600);
    const located = await rows(page);
    check(
      '定位 expands the path to the chapter being read',
      located.includes('第二部 乙') && located.includes('第三章 子三'),
      JSON.stringify(located),
    );
    await page.screenshot({ path: __sh + '/toc-fold-desktop.png' });
    await ctx.close();
  }

  /* ==================================================================== phone
     The drawer is the surface a thumb actually meets, so the target is
     measured here — with touch events, not synthetic clicks. */
  {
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
    await ctx.addInitScript(mock, { BOOK, CHAPTERS, TOC, HTML });
    await ctx.addInitScript(() => {
      localStorage.setItem('epubmaker.readMode.v2', 'paged');
    });
    const page = await ctx.newPage();
    await page.goto(`http://localhost:4173/books/${BOOK.id}/read/${CHAPTERS[0].id}`);
    await page.waitForSelector('.page-sheet .page-num');
    await page.waitForTimeout(500);

    // Open the chrome (a tap that is not on a word), then the 目录 tab.
    let opened = false;
    for (const y of [820, 420, 12]) {
      await page.touchscreen.tap(195, y);
      await page.waitForTimeout(340);
      if ((await page.locator('.dict-card').count()) > 0) {
        await page.evaluate(() => document.querySelector('.dict-card .dict-close')?.click());
      }
      if ((await page.locator('.m-tab', { hasText: '目录' }).count()) > 0) {
        await page.locator('.m-tab', { hasText: '目录' }).tap();
        await page.waitForSelector('.drawer .toc-row', { timeout: 3000 });
        await page.waitForTimeout(400);
        opened = true;
        break;
      }
    }
    check('the drawer opens on a phone', opened, '');

    if (opened) {
      const m1 = await rows(page);
      await page.screenshot({ path: __sh + '/toc-fold-phone-open.png' });
      check(
        'the drawer opens folded too',
        JSON.stringify(m1) ===
          JSON.stringify(['第一部 甲', '第一章 子一', '第二章 子二', '第二部 乙']),
        JSON.stringify(m1),
      );

      // ------------------------------------------------------------ M1
      const t = await caretOf(page, '第一章 子一');
      check(
        'on touch the caret column is thumb-sized',
        !!t && t.w >= 40,
        t ? `${Math.round(t.w)}x${Math.round(t.h)}` : 'none',
      );
      check(
        'and it spans the row height',
        !!t && t.h >= 32,
        t ? `${Math.round(t.h)}` : 'none',
      );

      // ------------------------------------------------------------ M2
      // A real touch 3px inside that column's trailing edge. The label starts
      // at the column's right edge, so this point is inside the fold control
      // and nowhere near the chapter it belongs to.
      await page.touchscreen.tap(t.right - 3, t.mid);
      await page.waitForTimeout(350);
      const m2 = await rows(page);
      check(
        'a thumb on the far edge of the caret folds the group',
        m2.length === 5 && m2.includes('第一节 小小一'),
        JSON.stringify(m2),
      );
      const t2 = await caretOf(page, '第一章 子一');
      await page.touchscreen.tap(t2.right - 3, t2.mid);
      await page.waitForTimeout(350);
      check('and folds it back', (await rows(page)).length === 4, `${(await rows(page)).length} rows`);

      // ------------------------------------------------------------ M3
      // The label beside the caret still opens a chapter — the wider control
      // must not have eaten the row itself.
      const labelBox = await page.evaluate(() => {
        const row = [...document.querySelectorAll('.toc-row')].find(
          (r) => (r.querySelector('.drawer-item')?.textContent || '').trim() === '第二章 子二',
        );
        const r = row.querySelector('.drawer-item').getBoundingClientRect();
        return { x: r.right - 30, y: r.y + r.height / 2 };
      });
      await page.touchscreen.tap(labelBox.x, labelBox.y);
      await page.waitForTimeout(900);
      const heading = await page.evaluate(
        () => document.querySelector('.reader-content h2')?.textContent?.trim() || '',
      );
      check('a tap on the label still opens that chapter', heading === '第二章 子二', heading || 'none');
      await page.screenshot({ path: __sh + '/toc-fold-phone.png' });
    }
    await ctx.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  await browser.close();
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error('HARNESS ERROR', e);
  process.exit(2);
});
