// Gate for "which chapter is this page in" on a document that holds two of them.
//
// 邓小平时代 packs 第15章 and 第16章 into one spine document (index_split_009:
// the nav points at #filepos1406264 and #filepos1500047). The reader's identity
// for a position is the document, so the top bar said 第15章 while the page was
// showing 第16章, and 下一章 skipped 第16章 entirely (it stepped documents, not
// sections).
//
// What this gate pins down:
//   S1  下一章 from the first section lands on the next SECTION, not the next
//       document — and the heading is actually on screen, not just named
//   S2  from the last section it still steps to the next document
//   S3  a TOC jump into the second section is named by that section
//   S4  the name survives exit and re-entry (the reported bug: reopening
//       showed 第15章 at 第16章's position)
//   S5  a document the nav does not name keeps its own title
//
// Run: node web/e2e/run.cjs section-title
// Needs a built bundle on http://localhost:4173.
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const PHONE = { width: 390, height: 844 };

const BOOK = { id: 'sec-book', title: 'Sections', author: 'Fixture', createdAt: '2026-11-05T00:00:00Z' };
const META = [
  ['c15', 'c15.xhtml', '第15章 整顿'],
  ['c17', 'c17.xhtml', '第17章 南巡'],
  ['c19', 'c19.xhtml', '附录 人名索引'],
];
const CHAPTERS = META.map(([id, href, title], index) => ({
  id,
  bookId: BOOK.id,
  index,
  title,
  href,
  updatedAt: BOOK.createdAt,
}));
// Two nav entries share one document (c15); the appendix (c19) is in no nav at
// all, which is the "nav never covers every document" case ADR-36 describes.
const TOC = [
  { title: '第15章 整顿', href: 'c15.xhtml#a15' },
  { title: '第16章 交接', href: 'c15.xhtml#a16' },
  { title: '第17章 南巡', href: 'c17.xhtml#a17' },
];

const para = (n, tag) =>
  `<p>${tag} 第 ${n} 段。这一段用来把分页撑开，让第二个小节的标题不会和本页页首落在同一屏上。</p>`;
const HTML = {
  // The anchor sits in the middle of the document, exactly like the real book:
  // 30 paragraphs of 第15章, then the 第16章 heading, then 12 more.
  c15:
    '<h2 data-anc="a15">第15章 整顿</h2>' +
    Array.from({ length: 30 }, (_, i) => para(i + 1, '整顿')).join('') +
    '<h2 data-anc="a16">第16章 交接</h2>' +
    Array.from({ length: 12 }, (_, i) => para(i + 1, '交接')).join(''),
  c17:
    '<h2 data-anc="a17">第17章 南巡</h2>' +
    Array.from({ length: 20 }, (_, i) => para(i + 1, '南巡')).join(''),
  c19: '<h2>附录 人名索引</h2>' + Array.from({ length: 10 }, (_, i) => para(i + 1, '索引')).join(''),
};

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The whole fixture travels as an argument: addInitScript serializes the
// function source, so a closure over these constants would be undefined in the
// page.
function mock({ BOOK, CHAPTERS, TOC, HTML }) {
  // Progress survives a reload the way the database would: sessionStorage is
  // per-tab and survives goto(), which is exactly "exit the reader and come
  // back". Keeping it in memory would have made S4 pass for the wrong reason.
  const load = () => {
    try {
      return JSON.parse(sessionStorage.getItem('__prog') || 'null');
    } catch {
      return null;
    }
  };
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
    GetProgress: async () => load(),
    SaveProgress: async (_b, c, off, pc) => {
      sessionStorage.setItem(
        '__prog',
        JSON.stringify({ bookId: BOOK.id, chapterId: c, positionOffset: off, pageCount: pc }),
      );
      return null;
    },
    ListBookmarks: async () => [],
    ListAnnotations: async () => [],
    ListAllBookmarks: async () => [],
    ListAllAnnotations: async () => [],
    DictStatus: async () => ({ installed: true, path: '', entries: 770611 }),
    VocabStats: async () => ({ total: 0, new: 0, learning: 0, known: 0, ignored: 0, due: 0 }),
    ListProgress: async () => [],
    ListFonts: async () => [],
    EdgeVoices: async () => [],
  };
  window.go = {
    app: {
      Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
      App: new Proxy({}, { get: () => async () => '' }),
    },
  };
  window._wails = {};
}

const title = (page) =>
  page.evaluate(() => (document.querySelector('.reader-chrome.top .m-title')?.textContent || '').trim());
const footPage = (page) =>
  page.evaluate(() => (document.querySelector('.m-foot-page')?.textContent || '').trim());
const pageNo = async (page) => {
  const m = /第\s*(\d+)\s*\/\s*(\d+)\s*页/.exec(await footPage(page));
  return m ? Number(m[1]) : 0;
};
const clickText = (page, sel, text) =>
  page.evaluate(
    ({ sel, text }) => {
      const el = [...document.querySelectorAll(sel)].find((b) =>
        (b.textContent || '').includes(text),
      );
      if (!el) return false;
      el.click();
      return true;
    },
    { sel, text },
  );
// Is the anchor's heading on the page being shown? Off-page columns sit outside
// the viewport, so position — not just text — is what makes this an assertion.
const anchorOnScreen = (page, id) =>
  page.evaluate((id) => {
    const el = document.querySelector(`.reader-content [data-anc="${id}"]`);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.top < window.innerHeight && r.bottom > 0 && r.left < window.innerWidth && r.right > 0;
  }, id);

async function openAt(page, cid) {
  await page.goto(`${BASE}/books/${BOOK.id}/read/${cid}`);
  await page.waitForSelector('.reader-chrome.top .m-title');
  await page.waitForFunction(() => !!document.querySelector('.reader-content p'));
  await sleep(900);
}

// Opens 目录 and clicks the 第16章 row. The row is a nav entry pointing inside
// the document the reader already has open, which is the whole point. The
// drawer's row is the button itself (.drawer-item); .toc-item is the docked
// outline's label. Clicking the .toc-row wrapper does nothing at all.
async function jumpTo16(page) {
  await clickText(page, '.reader-chrome .m-tab', '目录');
  await sleep(600);
  return page.evaluate(() => {
    const el = [...document.querySelectorAll('.drawer-item, .toc-item')].find((r) =>
      (r.textContent || '').includes('第16章'),
    );
    if (!el) return false;
    el.click();
    return true;
  });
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
  await ctx.addInitScript(mock, { BOOK, CHAPTERS, TOC, HTML });

  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });

  try {
    // ---------------------------------------------------------------- S0
    await openAt(page, 'c15');
    check('the first page is named by the first section', (await title(page)) === '第15章 整顿', await title(page));
    const startPage = await pageNo(page);
    check('the reader starts on page 1 (precondition)', startPage === 1, `${await footPage(page)}`);
    const total = await page.evaluate(() => {
      const m = /\/\s*(\d+)\s*页/.exec(document.querySelector('.m-foot-page')?.textContent || '');
      return m ? Number(m[1]) : 0;
    });
    check('the second section is on a later page (precondition)', total >= 2, `${total} pages`);

    // ---------------------------------------------------------------- S1
    // 下一章 from the 第15章 tail. The document holds 第16章 right here, so
    // stepping by document skips a whole chapter.
    await clickText(page, '.reader-chrome.bottom button', '下一章');
    await sleep(900);
    check('下一章 from the first section lands on the next section', (await title(page)) === '第16章 交接', await title(page));
    check('and its heading is the page being shown', await anchorOnScreen(page, 'a16'), '');
    check('which is not page 1 of the document', (await pageNo(page)) > 1, await footPage(page));

    // ---------------------------------------------------------------- S2
    // The way the bug was first noticed: jump from the TOC. Fresh document,
    // no stored progress, so the name cannot be inherited from anywhere.
    await page.evaluate(() => sessionStorage.removeItem('__prog'));
    await openAt(page, 'c15');
    const jumped = await jumpTo16(page);
    check('the TOC lists the second section of the document', jumped, '');
    await sleep(1000);
    check('a TOC jump is named by the section it names', (await title(page)) === '第16章 交接', await title(page));
    check('and it lands on that section, not on page 1', (await pageNo(page)) > 1, await footPage(page));

    // ---------------------------------------------------------------- S3
    // Leave and come back. Progress is a document id plus a character offset;
    // the name has to be derived again from that offset, not remembered.
    await sleep(800); // the 600ms progress debounce
    await page.goto(`${BASE}/`);
    await sleep(400);
    await openAt(page, 'c15');
    check('the section name survives exit and re-entry', (await title(page)) === '第16章 交接', await title(page));
    check('and the page it comes back to is the one it left', (await pageNo(page)) > 1, await footPage(page));

    // ---------------------------------------------------------------- S4
    // 第16章 is the last section of c15: the step has to fall through to the
    // next document rather than stall or wrap around.
    await clickText(page, '.reader-chrome.bottom button', '下一章');
    await sleep(900);
    check('下一章 from the last section goes to the next document', (await title(page)) === '第17章 南巡', await title(page));

    // ---------------------------------------------------------------- S5
    // c19 is in no nav entry: it must keep the document's own title instead of
    // inventing a section or going blank.
    await page.evaluate(() => sessionStorage.removeItem('__prog'));
    await openAt(page, 'c19');
    check('a document outside the nav keeps its title', (await title(page)) === '附录 人名索引', await title(page));
  } finally {
    await browser.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} ok`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
