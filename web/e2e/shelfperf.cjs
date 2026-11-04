const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
// The shelf's cover path: thumbnails in, full jackets only as a fallback — and
// a re-fetch that changes nothing must not repaint the grid.
//
// Run: node web/e2e/run.cjs shelfperf
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const THUMB = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==thumb';
const FULL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BOOKS = [
  // Both sizes: the card must draw the thumbnail.
  { id: 'b-both', title: '两张图都有', thumbUrl: THUMB, coverUrl: FULL },
  // No thumbnail (a WEBP jacket cannot be decoded server-side): keep the cover.
  { id: 'b-cover', title: '只有原图', thumbUrl: null, coverUrl: FULL },
  // No image at all: the title stands in.
  { id: 'b-none', title: '没有封面', thumbUrl: null, coverUrl: null },
].map((b, i) => ({
  author: '作者',
  language: 'en',
  publisher: '',
  description: '',
  identifier: '',
  coverHref: b.coverUrl ? 'covers/x.png' : null,
  sourceName: null,
  chapterCount: 3,
  tags: [],
  deletedAt: null,
  createdAt: `2026-01-0${i + 1}T00:00:00Z`,
  updatedAt: '2026-01-01T00:00:00Z',
  ...b,
}));

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 3,
  });
  await ctx.addInitScript((books) => {
    const backend = {
      Paths: async () => ({ appHome: '', configFile: '', dataDir: '', exportDir: '', logDir: '', dbFile: '' }),
      ListBooks: async () => books,
      ListProgress: async () => [],
      DictStatus: async () => ({ installed: true, entries: 1, path: '', busy: false }),
      ListVocab: async () => ({ items: [], total: 0, hasMore: false }),
      VocabStats: async () => ({ total: 0, new: 0, learning: 0, known: 0, ignored: 0, due: 0 }),
      GetLogState: async () => ({ enabled: false, path: '', size: 0, count: 0, max: 0, trim: 0 }),
      LogClient: async () => true,
    };
    window.go = { app: { Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }) } };
  }, BOOKS);

  const page = await ctx.newPage();
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.book-card', { timeout: 8000 });
  await sleep(600);

  const srcs = await page.evaluate(() =>
    [...document.querySelectorAll('.book-card')].map((c) => {
      const img = c.querySelector('.cover img');
      return { title: c.querySelector('.book-title')?.textContent, src: img ? img.getAttribute('src') : null };
    }),
  );
  const byTitle = Object.fromEntries(srcs.map((s) => [s.title, s.src]));
  check('a book with both sizes draws the thumbnail', byTitle['两张图都有'] === THUMB, String(byTitle['两张图都有']).slice(0, 40));
  check('a book without a thumbnail falls back to its cover', byTitle['只有原图'] === FULL, String(byTitle['只有原图']).slice(0, 40));
  check('a book with no image draws the title instead', byTitle['没有封面'] === null, String(byTitle['没有封面']));

  // Coming back to the shelf re-fetches; the answer is identical, so the grid
  // must not be rebuilt (every rebuild writes each cover's src again).
  await page.evaluate(() => {
    window.__srcWrites = 0;
    const raw = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (n, v) {
      if (n === 'src') window.__srcWrites++;
      return raw.call(this, n, v);
    };
  });
  await page.locator('.tabbar-item:has-text("生词本")').click();
  await sleep(900);
  await page.locator('.tabbar-item:has-text("书架")').click();
  await page.waitForSelector('.book-card', { timeout: 8000 });
  await sleep(1200);

  const writes = await page.evaluate(() => window.__srcWrites);
  check(
    'an unchanged shelf paints each cover once, not twice',
    writes === 2,
    `${writes} src writes (2 cards have an image)`,
  );

  await browser.close();
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error('HARNESS ERROR', e);
  process.exit(2);
});
