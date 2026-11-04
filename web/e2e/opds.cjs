const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
// Drives /opds in a plain browser with an injected backend, so the page can be
// checked without building the Wails host. Deleted after the run.
const { chromium } = require('playwright');

const FEEDS = {
  root: {
    title: 'Project Gutenberg',
    requested: 'https://www.gutenberg.org/ebooks.opds/',
    self: 'https://www.gutenberg.org/ebooks.opds/',
    next: '',
    prev: '',
    entries: [
      {
        id: 'nav1',
        title: 'Popular',
        author: '',
        summary: 'Our most popular books.',
        language: '',
        updated: '',
        thumbnail: '',
        navHref: 'https://www.gutenberg.org/ebooks/search.opds/?sort_order=downloads',
        downloads: [],
      },
      {
        id: 'nav2',
        title: 'Latest',
        author: '',
        summary: 'Our latest releases.',
        language: '',
        updated: '',
        thumbnail: '',
        navHref: 'https://www.gutenberg.org/ebooks/search.opds/?sort_order=release_date',
        downloads: [],
      },
    ],
  },
  list: {
    title: 'All Books',
    requested: 'https://www.gutenberg.org/ebooks/search.opds/?sort_order=downloads',
    self: '',
    next: 'https://www.gutenberg.org/ebooks/search.opds/?sort_order=downloads&start_index=26',
    prev: '',
    entries: [
      {
        id: 'b1',
        title: 'Pride and Prejudice',
        author: '',
        summary: '',
        language: '',
        updated: '',
        thumbnail: '',
        navHref: 'https://www.gutenberg.org/ebooks/1342.opds',
        downloads: [],
      },
      {
        id: 'b2',
        title: 'Moby Dick; Or, The Whale',
        author: '',
        summary: '',
        language: '',
        updated: '',
        thumbnail: '',
        navHref: 'https://www.gutenberg.org/ebooks/2701.opds',
        downloads: [],
      },
    ],
  },
  detail: {
    title: 'Pride and Prejudice by Jane Austen',
    requested: 'https://www.gutenberg.org/ebooks/1342.opds',
    self: '',
    next: '',
    prev: '',
    entries: [
      {
        id: 'd1',
        title: 'Pride and Prejudice',
        author: 'Austen, Jane',
        summary: 'A novel of manners in which Elizabeth Bennet and Mr. Darcy.',
        language: 'en',
        updated: '',
        thumbnail: '',
        navHref: '',
        downloads: [
          {
            rel: 'http://opds-spec.org/acquisition',
            href: 'https://www.gutenberg.org/ebooks/1342.epub.images',
            type: 'application/epub+zip',
            title: 'EPUB (older e-readers)',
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
  OpdsSources: async () => ([
    { id: 'gutenberg', name: 'Project Gutenberg', desc: '七万余本公版书', url: 'https://www.gutenberg.org/ebooks.opds/',
      searchUrl: 'https://www.gutenberg.org/ebooks/search.opds/?query={search}' },
  ]),
  OpdsBrowse: async (src, query, target) => {
    window.__calls.push(['browse', query, target]);
    const isRoot = !query && (!target || target === 'https://www.gutenberg.org/ebooks.opds/');
    if (isRoot) return window.__feeds.root;
    if (target && target.includes('1342')) return window.__feeds.detail;
    return window.__feeds.list;
  },
  OpdsImport: async (src, items) => {
    window.__calls.push(['import', items]);
    return { books: [{ id: 'newbook', title: items[0].name }], errors: [] };
  },
} } };
`;

(async () => {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server'],
  });
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 800 } });
  await ctx.addInitScript(MOCK);
  await ctx.addInitScript(`window.__feeds = ${JSON.stringify(FEEDS)};`);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('response', (r) => {
    if (r.status() === 404) console.log('404:', r.url());
  });
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text());
  });

  await page.goto('http://localhost:4173/opds', { waitUntil: 'networkidle' });

  // 1. source picker
  await page.waitForSelector('.opds-src-name');
  const srcName = await page.textContent('.opds-src-name');
  console.log('source row:', srcName);

  // 2. enter the catalog -> navigation entries
  await page.click('.opds-src');
  await page.waitForSelector('.opds-row');
  console.log('root entries:', await page.locator('.opds-row').count());
  console.log('root first title:', await page.textContent('.opds-title'));
  await page.screenshot({ path: __tmp + '/opds-root.png' });

  // 3. step into "Popular"
  await page.click('.opds-row >> nth=0');
  await page.waitForFunction(
    () => document.querySelector('.opds-title')?.textContent === 'Pride and Prejudice',
  );
  console.log('list entries:', await page.locator('.opds-row').count());
  console.log('next button:', await page.locator('text=下一页').count());
  await page.screenshot({ path: __tmp + '/opds-list.png' });

  // 4. back — the parent page is the catalog root again
  // The page used to draw its own 返回 button. Levels are history entries now,
  // and this viewport is 1100px wide, where .sub-back is deliberately hidden:
  // a desktop reader has the browser's own back. Step back the same way.
  await page.evaluate(() => history.back());
  await page.waitForFunction(
    () => document.querySelector('.opds-title')?.textContent === 'Popular',
  );
  console.log('back to root ok');

  // 5. step in again, then download the first book with one tap — the row has
  // no acquisition link of its own, only a per-book page, so the tap resolves
  // that page and imports what it finds.
  await page.click('.opds-row >> nth=0');
  await page.waitForFunction(
    () => document.querySelector('.opds-title')?.textContent === 'Pride and Prejudice',
  );
  await page.click('.opds-row >> nth=0');
  // A download is announced first now; confirming is part of the one tap.
  await page.waitForSelector('.opds-ask');
  await page.click('.opds-ask .btn.primary');
  await page.waitForSelector('.wd-result');
  console.log('result bar:', (await page.textContent('.wd-result')).trim());
  await page.screenshot({ path: __tmp + '/opds-imported.png' });

  const calls = await page.evaluate(() => window.__calls);
  console.log('import payload:', JSON.stringify(calls.filter((c) => c[0] === 'import')));

  // 7. phone width
  await page.setViewportSize({ width: 360, height: 780 });
  await page.waitForTimeout(200);
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    return { scrollW: doc.scrollWidth, clientW: doc.clientWidth };
  });
  console.log('phone overflow check:', JSON.stringify(overflow));
  await page.screenshot({ path: __tmp + '/opds-phone.png', fullPage: true });

  console.log('page errors:', errors.length ? errors : 'none');
  await browser.close();
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
