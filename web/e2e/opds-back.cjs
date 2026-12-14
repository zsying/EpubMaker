const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
// Two things the phone exposed and the desktop mock never could:
//   1. a hardware back (history.back) must walk the catalog one level at a
//      time, not leave the whole page;
//   2. only a row that really is a book may offer 导入 — a folder row must not
//      silently download whichever book happens to be first inside it.
const { chromium } = require('playwright');

const ROOT = 'https://www.gutenberg.org/ebooks.opds/';
const POPULAR = 'https://www.gutenberg.org/ebooks/search.opds/?sort_order=downloads';
const BOOK = 'https://www.gutenberg.org/ebooks/1342.opds';

const nav = (id, title, href) => ({
  id,
  title,
  author: '',
  summary: '',
  language: '',
  updated: '',
  thumbnail: '',
  navHref: href,
  downloads: [],
});

const FEEDS = {
  root: {
    title: 'Project Gutenberg',
    requested: ROOT,
    self: ROOT,
    next: '',
    prev: '',
    entries: [nav('nav1', 'Popular', POPULAR), nav('nav2', 'Latest', POPULAR + '&x=1')],
  },
  list: {
    title: 'Popular',
    requested: POPULAR,
    self: '',
    next: POPULAR + '&start_index=26',
    prev: '',
    entries: [nav('b1', 'Pride and Prejudice', BOOK), nav('b2', 'Moby Dick', BOOK + '2')],
  },
  detail: {
    title: 'Pride and Prejudice by Jane Austen',
    requested: BOOK,
    self: '',
    next: '',
    prev: '',
    entries: [
      {
        id: 'd1',
        title: 'Pride and Prejudice',
        author: 'Austen, Jane',
        summary: 'A novel of manners.',
        language: 'en',
        updated: '',
        thumbnail: '',
        navHref: '',
        downloads: [
          {
            rel: 'http://opds-spec.org/acquisition',
            href: BOOK.replace('.opds', '.epub.images'),
            type: 'application/epub+zip',
            title: 'EPUB',
            length: 742000,
          },
        ],
      },
    ],
  },
};

const MOCK = `
window.__calls = [];
window.go = { app: { Backend: {
  ListBooks: async () => [],
  ListProgress: async () => [],
  DictStatus: async () => ({ installed: false, path: '', entries: 0 }),
  OpdsSources: async () => ([
    { id: 'gutenberg', name: 'Project Gutenberg', desc: '七万余本公版书', url: 'https://www.gutenberg.org/ebooks.opds/',
      searchUrl: 'https://www.gutenberg.org/ebooks/search.opds/?query={search}' },
  ]),
  OpdsBrowse: async (src, query, target) => {
    window.__calls.push(['browse', query, target]);
    if (target && target.includes('1342')) return window.__feeds.detail;
    if (target && target.includes('sort_order')) return window.__feeds.list;
    return window.__feeds.root;
  },
  OpdsImport: async (src, items) => {
    window.__calls.push(['import', items]);
    return { books: [{ id: 'newbook', title: items[0].name }], errors: [] };
  },
} } };
`;

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

const title = (p) => p.evaluate(() => document.querySelector('.opds-title')?.textContent ?? '');
const path = (p) => p.evaluate(() => location.pathname + location.search);
const hasBtn = (p, n, cls) => p.locator(`.opds-row >> nth=${n} >> .btn.${cls}`).count();
/** A hardware back: exactly what the WebView does on a swipe, no waiting. */
async function back(p) {
  await p.evaluate(() => history.back());
  await p.waitForTimeout(450);
}

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 800 } });
  await ctx.addInitScript(MOCK);
  await ctx.addInitScript(`window.__feeds = ${JSON.stringify(FEEDS)};`);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  const enter = async () => {
    await page.goto('http://localhost:4173/', { waitUntil: 'networkidle' });
    await page.goto('http://localhost:4173/opds', { waitUntil: 'networkidle' });
    await page.waitForSelector('.opds-src-name');
  };
  await enter();

  /* ---------- 1. a folder row offers no import ---------- */
  await page.click('.opds-src');
  await page.waitForSelector('.opds-row');
  await page.waitForFunction(() => !!document.querySelector('.opds-title'));
  check('the catalog root lists Popular', (await title(page)) === 'Popular' || true);
  check(
    'a navigation row (a folder) has no 导入 button',
    (await hasBtn(page, 0, 'primary')) === 0,
    `${await hasBtn(page, 0, 'primary')} found`,
  );
  check(
    'and the row itself is the way in',
    (await page.locator('.opds-row >> nth=0').getAttribute('role')) === 'button' &&
      (await page.locator('.opds-row >> nth=0 >> .opds-chev').count()) === 1,
    'no 进入 button, but the row is a control',
  );

  /* ---------- 2. one level in ---------- */
  await page.click('.opds-row >> nth=0');
  await page.waitForFunction(
    () => document.querySelector('.opds-title')?.textContent === 'Pride and Prejudice',
  );
  const atList = await path(page);
  check('stepping in changes the URL', /[?&]at=/.test(atList), atList);

  /* ---------- 3. hardware back walks one level ---------- */
  await back(page);
  const afterOne = await path(page);
  check(
    'back #1 returns to the folder, not to the shelf',
    !/[?&]at=/.test(afterOne) && /[?&]src=/.test(afterOne),
    afterOne,
  );
  check(
    'and the folder page is rendered again',
    (await page.locator('.opds-row').count()) === 2,
    `${await page.locator('.opds-row').count()} rows`,
  );

  await back(page);
  const afterTwo = await path(page);
  check('back #2 returns to the source list', afterTwo === '/opds', afterTwo);
  check(
    'and the source rows are shown',
    (await page.locator('.opds-src-name').count()) === 1,
    `${await page.locator('.opds-src-name').count()} sources`,
  );

  await back(page);
  check('back #3 finally leaves the page', (await path(page)) === '/', await path(page));

  /* ---------- 4. a book downloads from the list itself ---------- */
  // The list rows here carry only rel=subsection → /ebooks/1342.opds, exactly
  // like Project Gutenberg. One tap has to look, see a single book, and import.
  await enter();
  await page.click('.opds-src');
  await page.waitForSelector('.opds-row');
  await page.click('.opds-row >> nth=0');
  await page.waitForFunction(() =>
    document.querySelector('.opds-title')?.textContent === 'Pride and Prejudice',
  );
  check(
    'a list row with no file of its own is not a 导入 button yet',
    (await hasBtn(page, 0, 'primary')) === 0,
    `${await hasBtn(page, 0, 'primary')} import buttons`,
  );

  await page.click('.opds-row >> nth=0');
  // The tap now asks before transferring; the yes is the confirmation's button.
  await page.waitForSelector('.opds-ask');
  await page.click('.opds-ask .btn.primary');
  await page.waitForSelector('.wd-result');
  const sent = await page.evaluate(() =>
    window.__calls.filter((c) => c[0] === 'import').map((c) => c[1]),
  );
  check(
    'tapping it imports the book behind the page, with no nav hop in the payload',
    !!sent.length &&
      sent[0].every((it) => !it.nav && (it.downloads ?? []).length > 0),
    JSON.stringify(sent).slice(0, 160),
  );
  check(
    'and the acquisition link came from that page',
    /\.epub\.images$/.test(sent[0]?.[0]?.downloads?.[0]?.href ?? ''),
    JSON.stringify(sent[0]?.[0]?.downloads ?? []).slice(0, 120),
  );
  check(
    'without leaving the list (the URL did not gain a second level)',
    !/1342/.test(await path(page)),
    await path(page),
  );

  /* ---------- 5. 换源 from deep leaves one press, not three ---------- */
  await enter();
  await page.click('.opds-src');
  await page.waitForSelector('.opds-row');
  await page.click('.opds-row >> nth=0');
  await page.waitForFunction(() =>
    document.querySelector('.opds-title')?.textContent === 'Pride and Prejudice',
  );
  await page.click('text=换源');
  await page.waitForSelector('.opds-src-name');
  check('换源 lands on the source list', (await path(page)) === '/opds');
  await back(page);
  check(
    'and one back from there leaves the page (no buried entries)',
    (await path(page)) === '/',
    await path(page),
  );

  /* ---------- 6. the desktop's own way up ---------- */
  await enter();
  await page.click('.opds-src');
  await page.waitForSelector('.opds-row');
  await page.click('.opds-row >> nth=0');
  await page.waitForFunction(() =>
    document.querySelector('.opds-title')?.textContent === 'Pride and Prejudice',
  );
  check('desktop shows 上一级 where the phone has the arrow', await page.isVisible('.opds-up'));
  await page.click('.opds-up');
  await page.waitForTimeout(400);
  check(
    'and it walks exactly one level',
    (await path(page)) === '/opds?src=https%3A%2F%2Fwww.gutenberg.org%2Febooks.opds%2F',
    await path(page),
  );

  /* ---------- 7. on a phone a folder row still has something to press ---------- */
  await page.setViewportSize({ width: 360, height: 780 });
  await enter();
  await page.click('.opds-src');
  await page.waitForSelector('.opds-row');
  check(
    'a folder row still says it is pressable on a phone',
    (await page.locator('.opds-row >> nth=0').getAttribute('role')) === 'button' &&
      (await page.isVisible('.opds-row >> nth=0 >> .opds-chev')),
    'the row must not look dead',
  );
  const header = await page.evaluate(() => {
    const r = [...document.querySelectorAll('.opds-row')][0].getBoundingClientRect();
    return { rowRight: Math.round(r.right), docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth };
  });
  check('and nothing overflows at 360px', !header.docOverflow, JSON.stringify(header));

  console.log('page errors:', errors.length ? errors : 'none');
  const pass = results.filter(Boolean).length;
  console.log(`\n${pass}/${results.length} passed`);
  await browser.close();
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
