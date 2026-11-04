const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
// OPDS paging replaces the list. After the next page lands the reader must be
// looking at its FIRST row, not parked at the bottom of the one that just went
// away. This drives the built bundle in a plain browser with an injected
// backend, the same seam opds.cjs uses.
const { chromium } = require('playwright');

const HOST = 'https://www.gutenberg.org/ebooks.opds/';
const LIST1 = 'https://www.gutenberg.org/ebooks/search.opds/?sort_order=downloads';
const LIST2 = 'https://www.gutenberg.org/ebooks/search.opds/?sort_order=downloads&start_index=26';
const SUB = 'https://www.gutenberg.org/ebooks/search.opds/?sort_order=downloads&lang=en';

// 26 rows of realistic height: enough to scroll on both a phone and a laptop.
function rows(page) {
  return Array.from({ length: 26 }, (_, i) => ({
    id: `p${page}b${i}`,
    title: `第${page}页 · 第${i + 1}本`,
    author: 'Austen, Jane',
    summary: '一段够长的简介，让行高接近真实情况，也好把列表撑得足够高。',
    language: 'en',
    updated: '',
    thumbnail: '',
    navHref: '',
    downloads: [],
  }));
}

const FEEDS = {
  list1: { title: 'All Books', requested: LIST1, self: LIST1, next: LIST2, prev: '', entries: rows(1) },
  // The second page opens with a folder row, so stepping into a level from the
  // bottom of a list can be checked the same way paging is.
  list2: {
    title: 'All Books',
    requested: LIST2,
    self: LIST2,
    next: '',
    prev: LIST1,
    // The folder row sits LAST: the reader is parked at the bottom of the page
    // when they tap it, and Playwright must not scroll the list for us — that
    // would reset the position and make the check pass on its own.
    entries: [
      ...rows(2),
      {
        id: 'sub1',
        title: 'English only',
        author: '',
        summary: '',
        language: '',
        updated: '',
        thumbnail: '',
        navHref: SUB,
        downloads: [],
      },
    ],
  },
  // As tall as the others: a short page would clamp scrollTop to 0 by itself
  // and the check would pass without any code doing anything.
  sub: { title: 'English only', requested: SUB, self: SUB, next: '', prev: LIST2, entries: rows(3) },
};

const MOCK = `
window.go = { app: { Backend: {
  OpdsSources: async () => ([
    { id: 'gutenberg', name: 'Project Gutenberg', desc: '七万余本公版书', url: ${JSON.stringify(HOST)},
      searchUrl: 'https://www.gutenberg.org/ebooks/search.opds/?query={search}' },
  ]),
  OpdsBrowse: async (src, query, target) => {
    window.__calls.push(['browse', query, target]);
    // A real catalog takes a moment; the scroll reset has to survive that gap.
    await new Promise((r) => setTimeout(r, 250));
    if (target === ${JSON.stringify(LIST2)}) return window.__feeds.list2;
    if (target === ${JSON.stringify(SUB)}) return window.__feeds.sub;
    return window.__feeds.list1;
  },
  OpdsImport: async () => ({ books: [], errors: [] }),
} } };
`;

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name);
  else {
    failures++;
    console.log('  FAIL ' + name + (detail ? ' — ' + detail : ''));
  }
}

async function run(browser, label, viewport) {
  console.log(`\n[${label}] ${viewport.width}x${viewport.height}`);
  const ctx = await browser.newContext({ viewport });
  await ctx.addInitScript(MOCK);
  await ctx.addInitScript(`window.__feeds = ${JSON.stringify(FEEDS)}; window.__calls = [];`);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto('http://127.0.0.1:4173/opds?src=' + encodeURIComponent(HOST), {
    waitUntil: 'networkidle',
  });
  await page.waitForSelector('.opds-row');
  check('第一页渲染', (await page.locator('.opds-row').count()) === 26);

  // Park the viewport at the bottom, where the 下一页 button lives.
  await page.evaluate(() => {
    const main = document.querySelector('.main');
    main.scrollTop = main.scrollHeight;
  });
  const before = await page.evaluate(() => document.querySelector('.main').scrollTop);
  check('滚动到底之后位置不为 0', before > 0, `scrollTop=${before}`);

  await page.click('button:has-text("下一页")');
  await page.waitForFunction(
    () => [...document.querySelectorAll('.opds-title')].some((el) => el.textContent.includes('第2页')),
    undefined,
    { timeout: 5000 },
  );

  // One frame for the scroll reset to land after the commit.
  await page.waitForTimeout(120);
  const after = await page.evaluate(() => document.querySelector('.main').scrollTop);
  const firstRow = await page.evaluate(() => {
    const row = document.querySelector('.opds-row');
    return row ? row.getBoundingClientRect().top : -1;
  });
  check('翻页后回到顶部', after === 0, `scrollTop=${after}`);
  check('第一行在视口里可见', firstRow >= 0 && firstRow < viewport.height, `top=${firstRow}`);

  // Paging is a sibling, not a level: it must not stack history entries.
  const url = new URL(page.url());
  check('URL 指向第二页', url.searchParams.get('at') === LIST2, url.search);

  // Stepping into a sub-catalog from the bottom of a list is the same problem
  // and must follow the same rule.
  await page.evaluate(() => {
    const main = document.querySelector('.main');
    main.scrollTop = main.scrollHeight;
  });
  await page.click('.opds-row >> nth=26');
  await page.waitForFunction(
    (sub) => new URL(location.href).searchParams.get('at') === sub,
    SUB,
    { timeout: 5000 },
  );
  await page.waitForTimeout(120);
  const subTop = await page.evaluate(() => document.querySelector('.main').scrollTop);
  check('进入子目录也回到顶部', subTop === 0, `scrollTop=${subTop}`);

  check('没有 JS 错误', errors.length === 0, errors.join(' | '));

  await page.screenshot({ path: `${__tmp}/opds-page2-${label}.png` });
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  await run(browser, 'phone', { width: 360, height: 780 });
  await run(browser, 'desktop', { width: 1100, height: 800 });
  await browser.close();
  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  if (failures) process.exit(1);
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
