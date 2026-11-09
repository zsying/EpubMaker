// 目录 / 书签 / 划线 are three views of one drawer on the phone. Reaching the
// next one used to mean closing the panel, finding the chrome it was covering,
// and tapping again — three taps for what a thumb should do in one. The drawer
// now carries its own switch at the foot.
//
//   D1  the phone's drawer has the switch, with the open view marked;
//   D2  it is pinned to the drawer's foot — scrolling the list does not move it;
//   D3  书签 swaps the panel in place (no close-then-open), with its list;
//   D4  划线 does the same, and the mark follows;
//   D5  目录 comes back;
//   D6  ✕ still closes the whole thing, switch and all.
//
// Run: node web/e2e/run.cjs drawer-switch
// Needs a built bundle on http://localhost:4173.
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __fx = __e2e.FIXTURES;
const SHOTS = __e2e.SHOTS;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const BOOK = FX.book;
const CHAPTER = FX.chapters[1];

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const BOOKMARKS = [
  {
    id: 'bm-1',
    bookId: BOOK.id,
    chapterId: CHAPTER.id,
    anchor: 2,
    label: '第一处',
    createdAt: '2026-11-09T09:00:00+08:00',
  },
  {
    id: 'bm-2',
    bookId: BOOK.id,
    chapterId: FX.chapters[0].id,
    anchor: 0,
    label: '开头',
    createdAt: '2026-11-09T09:10:00+08:00',
  },
];

const ANNOTATIONS = [
  {
    id: 'an-1',
    bookId: BOOK.id,
    chapterId: CHAPTER.id,
    startOffset: 0,
    endOffset: 10,
    text: '一条足够长的划线文本，用来占住一行',
    color: 'yellow',
    note: '批注',
    pageIndex: 1,
    createdAt: '2026-11-09T09:20:00+08:00',
    updatedAt: '2026-11-09T09:20:00+08:00',
  },
];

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
    ({ fx, bookmarks, annotations }) => {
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
        ListBookmarks: async () => bookmarks,
        ListAnnotations: async () => annotations,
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
    },
    { fx: FX, bookmarks: BOOKMARKS, annotations: ANNOTATIONS },
  );

  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });

  await page.goto(`http://localhost:4173/books/${BOOK.id}/read/${CHAPTER.id}`);
  await page.waitForSelector('.reader');
  await page.waitForSelector('.page-sheet .page-num');
  await page.waitForTimeout(400);

  const masks = () => page.evaluate(() => document.querySelectorAll('.drawer-mask').length);
  const drawerTitle = () =>
    page.evaluate(() => {
      const h = document.querySelector('.drawer .drawer-head');
      if (!h) return '';
      // The head holds buttons too; the title is the leading text node.
      return [...h.childNodes]
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent.trim())
        .join('')
        .trim();
    });
  const marked = () =>
    page.evaluate(() => {
      const el = document.querySelector('.drawer-switch-tab.on span');
      return el ? el.textContent.trim() : '';
    });
  const rows = () => page.evaluate(() => document.querySelectorAll('.drawer-row').length);
  const footTop = () =>
    page.evaluate(() => {
      const el = document.querySelector('.drawer-switch');
      return el ? Math.round(el.getBoundingClientRect().top) : -1;
    });
  const viewH = () => page.evaluate(() => window.innerHeight);
  const tapTab = (label) =>
    page.evaluate((t) => {
      const btn = [...document.querySelectorAll('.m-tabs .m-tab')].find(
        (b) => (b.textContent || '').trim().startsWith(t),
      );
      btn?.click();
      return !!btn;
    }, label);
  const tapSwitch = (label) =>
    page.evaluate((t) => {
      const btn = [...document.querySelectorAll('.drawer-switch-tab')].find(
        (b) => (b.textContent || '').trim() === t,
      );
      btn?.click();
      return !!btn;
    }, label);

  // The mobile chrome is hidden until the page is tapped.
  await page.evaluate(() => document.querySelector('.reader-stage')?.click());
  await page.waitForTimeout(400);
  check('the phone chrome offers 目录', await tapTab('目录'), '');
  await page.waitForSelector('.drawer', { timeout: 3000 });
  await page.waitForTimeout(300);

  // D1
  check('the drawer carries the three-way switch', (await page.locator('.drawer-switch-tab').count()) === 3, '');
  check('the open view is marked', (await marked()) === '目录', await marked());
  await page.screenshot({ path: path.join(SHOTS, 'drawer-1-toc.png') });

  // D2: pinned to the foot, and scrolling the list does not move it.
  const foot0 = await footTop();
  check('the switch sits at the drawer foot', foot0 > 0 && foot0 < (await viewH()), `top ${foot0}`);
  await page.evaluate(() => {
    const b = document.querySelector('.drawer .drawer-body');
    if (b) b.scrollTop = b.scrollHeight;
  });
  await page.waitForTimeout(250);
  check('and stays there while the list scrolls', (await footTop()) === foot0, `${await footTop()} vs ${foot0}`);

  // D3: 书签 swaps the panel in place.
  check('the switch offers 书签', await tapSwitch('书签'), '');
  await page.waitForTimeout(300);
  check('the bookmarks view takes the same panel', (await drawerTitle()).includes('书签'), await drawerTitle());
  check('without closing it first', (await masks()) === 1, `${await masks()} mask(s)`);
  check('and its list is drawn', (await rows()) === BOOKMARKS.length, `${await rows()} row(s)`);
  check('the mark follows', (await marked()) === '书签', await marked());
  await page.screenshot({ path: path.join(SHOTS, 'drawer-2-bookmarks.png') });

  // D4
  check('the switch offers 划线', await tapSwitch('划线'), '');
  await page.waitForTimeout(300);
  check('the annotations view takes the same panel', (await drawerTitle()).includes('划线'), await drawerTitle());
  check('with its own list', (await rows()) === ANNOTATIONS.length, `${await rows()} row(s)`);
  check('the mark follows again', (await marked()) === '划线', await marked());

  // D5
  check('and 目录 comes back', await tapSwitch('目录'), '');
  await page.waitForTimeout(300);
  check('the toc view returns', (await drawerTitle()).includes('目录') || (await marked()) === '目录', await marked());

  // D6
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('.drawer .drawer-head .btn')].find(
      (b) => (b.textContent || '').trim() === '✕',
    );
    btn?.click();
  });
  await page.waitForTimeout(300);
  check('✕ closes the drawer and its switch', (await masks()) === 0, `${await masks()} mask(s)`);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await browser.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
