// The shelf must survive navigation: no "加载中…" where the grid was, no
// rebuild of the whole page, and one request per visit (not two).
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const SHELF = JSON.parse(fs.readFileSync(__dir + '/shelf.json', 'utf8'));
const SHOTS = __sh;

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
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

  await page.addInitScript(({ fx, shelf }) => {
    window.__calls = {};
    const bump = (k) => { window.__calls[k] = (window.__calls[k] || 0) + 1; };
    const shelfBooks = () => {
      const list = window.__shelf ?? shelf.books;
      return list;
    };
    const backend = {
      ListBooks: async (kw) => {
        bump('ListBooks');
        bump(kw ? 'ListBooks:search' : 'ListBooks:all');
        const all = shelfBooks();
        const k = (kw || '').trim();
        return k ? all.filter((b) => (b.title + b.author).toLowerCase().includes(k.toLowerCase())) : all;
      },
      Paths: async () => ({ configFile: 'C:/x/config.json', dataDir: 'C:/x/data', exportDir: 'C:/x/export', logDir: 'C:/x/logs' }),
      DictStatus: async () => ({ installed: true, path: 'C:/x/dict.db', entries: 770611 }),
      SelectEpubFiles: async () => ['D:/x/The Newly Imported.epub'],
      ImportPaths: async () => {
        bump('ImportPaths');
        window.__shelf = [shelf.imported, ...shelfBooks()];
        return { books: [shelf.imported], errors: [] };
      },
      ListAllBookmarks: async () => [],
      ListAllAnnotations: async () => [],
      GetBook: async () => fx.book,
      ListChapters: async () => fx.chapters,
      BookTOC: async () => fx.toc,
      RenderChapter: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
      ChapterSource: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
      GetProgress: async () => null,
      SaveProgress: async () => ({}),
      ListBookmarks: async () => [],
      ListAnnotations: async () => [],
      LookupWord: async (_b, _c, _o, w) => ({ found: false, query: w, matched: w, lemmatized: false, entry: null, common: false, seenCount: 0, recorded: false, vocabId: '' }),
      VocabStats: async () => ({ total: 0, new: 0, learning: 0, known: 0, ignored: 0 }),
      ListVocab: async () => ({ items: [], total: 0, hasMore: false }),
    };
    window.go = {
      app: {
        Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
        App: new Proxy({ SelectEpubFiles: backend.SelectEpubFiles }, { get: (t, k) => (k in t ? t[k] : async () => '') }),
      },
    };

    // Samples one frame at a time while the page is the library: how many
    // cards are mounted, and whether the placeholder or the grid is on screen.
    window.__startProbe = (ms) => {
      window.__probe = [];
      const t0 = performance.now();
      const tick = () => {
        if (location.pathname === '/') {
          const covers = [...document.querySelectorAll('.cover img')];
          window.__probe.push({
            t: Math.round(performance.now() - t0),
            cards: document.querySelectorAll('.book-card').length,
            grid: !!document.querySelector('.grid'),
            loading: !!document.querySelector('.loading'),
            empty: !!document.querySelector('.page.library .empty'),
            covers: covers.length,
            ready: covers.filter((i) => i.complete && i.naturalWidth > 0).length,
          });
        }
        if (performance.now() - t0 < ms) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    };
  }, { fx: FX, shelf: SHELF });

  const base = 'http://localhost:4173';
  const shelfState = () => page.evaluate(() => ({
    cards: document.querySelectorAll('.book-card').length,
    grid: !!document.querySelector('.grid'),
    loading: !!document.querySelector('.loading'),
    calls: window.__calls,
  }));

  /* 1. first visit ------------------------------------------------------------ */
  await page.goto(base + '/');
  await page.waitForSelector('.grid .book-card');
  await page.waitForTimeout(300);
  let s = await shelfState();
  check('shelf renders the fixture books', s.cards === 12, `${s.cards} cards`);
  check('one request per visit, not two', s.calls.ListBooks === 1, JSON.stringify(s.calls));
  check('all covers decoded on first paint', await page.evaluate(() =>
    [...document.querySelectorAll('.cover img')].every((i) => i.complete && i.naturalWidth > 0)));

  /* 2. away and back (topbar) ------------------------------------------------- */
  await page.evaluate(() => window.__startProbe(2000));
  await page.click('header.topbar a[href="/bookmarks"]');
  await page.waitForURL('**/bookmarks');
  await page.waitForTimeout(400);
  await page.click('header.topbar a[href="/"]');
  await page.waitForSelector('.grid .book-card');
  await page.waitForTimeout(1400);
  let probe = await page.evaluate(() => window.__probe);
  check('probe captured the return', probe.length > 20, `${probe.length} frames`);
  check('no "加载中…" frame on the way back', probe.every((p) => !p.loading),
    `${probe.filter((p) => p.loading).length} loading frames`);
  check('the grid never disappeared', probe.every((p) => p.grid),
    `${probe.filter((p) => !p.grid).length} gridless frames`);
  check('the cards never dropped below the full shelf', probe.every((p) => p.cards >= 12),
    `min ${Math.min(...probe.map((p) => p.cards))}`);
  const firstReady = probe.find((p) => p.ready === p.covers && p.covers === 12);
  check('covers are painted from the first frame back', !!firstReady && firstReady.t <= 40,
    firstReady ? `${firstReady.ready}/${firstReady.covers} ready at ${firstReady.t}ms` : JSON.stringify(probe[0]));
  s = await shelfState();
  check('returning costs exactly one request', s.calls.ListBooks === 2, JSON.stringify(s.calls));
  await page.screenshot({ path: path.join(SHOTS, '09-shelf.png') });

  /* 3. import while watching -------------------------------------------------- */
  await page.evaluate(() => window.__startProbe(2500));
  await page.click('button:has-text("导入 EPUB")');
  await page.waitForTimeout(1200);
  probe = await page.evaluate(() => window.__probe);
  check('import adds the book to the shelf', (await shelfState()).cards === 13);
  check('import shows no "加载中…"', probe.every((p) => !p.loading),
    `${probe.filter((p) => p.loading).length} loading frames`);
  check('import keeps the existing cards mounted', probe.every((p) => p.cards >= 12),
    `min ${Math.min(...probe.map((p) => p.cards))}`);
  check('import is followed by exactly one refresh', (await shelfState()).calls.ImportPaths === 1, JSON.stringify((await shelfState()).calls));
  await page.screenshot({ path: path.join(SHOTS, '10-shelf-after-import.png') });

  /* 4. through the reader ---------------------------------------------------- */
  await page.evaluate(() => window.__startProbe(3000));
  await page.click('.book-card .cover');
  await page.waitForURL('**/read');
  await page.waitForSelector('.reader-content p');
  await page.waitForTimeout(500);
  await page.keyboard.press('Backspace');
  await page.waitForSelector('.grid .book-card');
  await page.waitForTimeout(1600);
  probe = await page.evaluate(() => window.__probe);
  check('coming back from the reader shows no "加载中…"', probe.every((p) => !p.loading),
    `${probe.filter((p) => p.loading).length} loading frames`);
  check('coming back from the reader keeps the grid mounted', probe.every((p) => p.grid));
  check('coming back from the reader keeps the cards', probe.every((p) => p.cards >= 13),
    `min ${Math.min(...probe.map((p) => p.cards))}`);
  const back = probe[0];
  check('covers painted immediately on return', back.ready === 13, `${back.ready}/${back.covers} at ${back.t}ms`);

  /* 5. search still works, and does not blank the shelf ---------------------- */
  await page.evaluate(() => window.__startProbe(1600));
  await page.fill('input[placeholder="搜索书名或作者…"]', 'Harbour');
  await page.waitForTimeout(1100);
  probe = await page.evaluate(() => window.__probe);
  check('search filters the shelf', (await shelfState()).cards === 1, `${(await shelfState()).cards} cards`);
  check('search does not blank the shelf while typing', probe.every((p) => p.grid && !p.loading));
  await page.fill('input[placeholder="搜索书名或作者…"]', '');
  await page.waitForTimeout(600);
  check('clearing the search restores the shelf', (await shelfState()).cards === 13);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await browser.close();
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
