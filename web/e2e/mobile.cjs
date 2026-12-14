// Mobile / touch acceptance for the reader.
//
// Runs the real built frontend in Edge with a 390x844 touch context and
// window.go mocked from the Go fixtures, then asserts the interactions a
// phone actually produces: tap, swipe, long-press selection.
//
// Design note: long-press selection is NOT synthesised via CDP touch gestures,
// because Chromium's gesture recogniser is unreliable there and a synthetic
// red/green would be meaningless. What matters behaviourally is "a selection
// exists but no mouseup ever arrives" — the code must react to that. So the
// selection is built directly and only `selectionchange` fires.
//
// Run: node web/e2e/run.cjs mobile
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const SHOTS = __sh;
fs.mkdirSync(SHOTS, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const PHONE = { width: 390, height: 844 };

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });
  const ctx = await browser.newContext({
    viewport: PHONE,
    hasTouch: true,
    isMobile: true, userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    deviceScaleFactor: 3,
  });
  // A real phone's WebView always reports Android in its user agent, and that
  // is what the app uses to choose the phone UI (api.ts isDesktopHost). Setting
  // it here is part of being a phone, not a test hook.
  //
  // The harness pretends to be the v3 host (window._wails), so the app's v3
  // file pickers try to import /wails/runtime.js — which vite preview does not
  // serve. Fulfil it with a stub whose Dialogs return the seeded paths.
  await ctx.route('**/wails/runtime.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body:
        'export const Dialogs = { OpenFile: async () => (window.__pickEpub || null) };\n' +
        'export const Call = { ByName: async () => null };\n',
    }),
  );
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });

  // Registered on the CONTEXT so extra pages (the back-hierarchy test opens
  // one with a clean history stack) get the same mock.
  await ctx.addInitScript((fx) => {
    // No readMode override: the new default (paged, v2 key) must hold on a
    // fresh profile — the reader tests below depend on it.
    localStorage.setItem('epubmaker.fontSize', '19');
    // A 1x1 png, distinct from the fixture cover so "the shelf repainted" is a
    // string comparison rather than a guess.
    const NEW_COVER =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    let downloadedFonts = [];
    window.__newCover = NEW_COVER;
    const covers = {};
    const canned = (word) => ({
      found: true,
      query: word,
      matched: word,
      lemmatized: false,
      entry: {
        word,
        phonetic: 'ˈhɑːbə',
        translation: 'n. 港，海港',
        definition: '',
        pos: 'n',
        tag: '',
        collins: 3,
        frq: 3000,
        bnc: 3100,
      },
      common: false,
      seenCount: 1,
      recorded: false,
      vocabId: '',
    });
    const backend = {
      Paths: async () => ({ appHome: '', configFile: '', dataDir: '', exportDir: '', logDir: '', dbFile: '' }),
      // One shelf, and it reports the shelf's real size rather than letting
      // currentShelf stay null. Without this the header pill silently falls back
      // to books.length — the already-filtered list — so a gate could not tell
      // whether the pill follows the search or merely echoes the grid it sits
      // above. The real shelf reports its stored count, which is the number the
      // reader used to see over a filtered list.
      ListShelves: async () => [
        { id: 'default', name: '书架', position: 0, bookCount: 30, hasLock: false, locked: false },
      ],
      // 30 books so the paged shelf has something to paginate: the fixture book
      // first (default order), then 29 generated ones with distinct titles.
      //
      // The keyword is applied here for the same reason the backend does it
      // there: the shelf shows a *smaller* list, not a hidden one. A mock that
      // ignored the argument made a filtered shelf indistinguishable from an
      // unfiltered one, so the empty state and the count pill could both lie
      // without a gate noticing.
      ListBooks: async (kw) => {
        const rest = [];
        for (let i = 1; i <= 29; i++) {
          const n = String(i).padStart(2, '0');
          rest.push({
            ...fx.book,
            id: 'bk' + n,
            title: 'Shelf Volume ' + n,
            author: i % 2 ? 'Author A' : 'Author B',
            // One tagged book, so the chip row exists and a keyword can hide
            // every book that carries the tag — the state where the filter's
            // own chip is the only way back.
            tags: i === 1 ? ['科幻'] : [],
            createdAt: new Date(Date.UTC(2026, 0, i)).toISOString(),
          });
        }
        // Per-book covers: a changed cover must repaint that one book, not the
        // whole shelf (the fixture shares one cover URL across the 30 books).
        // Delivered as thumbUrl because that is what the real list ships now —
        // the cards draw the small JPEG, never the full jacket.
        const all = [fx.book, ...rest].map((b) =>
          covers[b.id] ? { ...b, thumbUrl: covers[b.id] } : b,
        );
        // library.ListBooks runs `title LIKE %kw% OR author LIKE %kw%`; SQLite's
        // LIKE folds ASCII case, so does this.
        const q = (kw || '').trim().toLowerCase();
        if (!q) return all;
        return all.filter(
          (b) =>
            String(b.title || '').toLowerCase().includes(q) ||
            String(b.author || '').toLowerCase().includes(q),
        );
      },
      GetBook: async () => fx.book,
      // A test may swap the spine (window.__chapters) — the partial-nav case
      // needs a spine longer than the three chapters the fixture really has.
      ListChapters: async () => window.__chapters ?? fx.chapters,
      // A test may replace the outline (window.__toc) — the degenerate-nav case
      // needs one entry for a three-chapter book.
      BookTOC: async () => window.__toc ?? fx.toc,
      // A test may stage a chapter of its own (window.__chapterHtml) — the
      // notebook repair is checked against a hard-wrapped paragraph.
      RenderChapter: async (_b, cid) => ({
        title: '',
        html: (window.__chapterHtml && window.__chapterHtml[cid]) ?? (fx.html[cid] || ''),
      }),
      ChapterSource: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
      // Progress is stored so the preview-mode tests can prove a jumped-in
      // visit leaves the last-reading record untouched.
      GetProgress: async (bookId) =>
        window.__progressStore && window.__progressStore.bookId === bookId
          ? window.__progressStore
          : null,
      SaveProgress: async (bookId, chapterId, positionOffset, pageCount) => {
        window.__progressStore = { bookId, chapterId, positionOffset, pageCount, updatedAt: new Date().toISOString() };
        return window.__progressStore;
      },
      ListBookmarks: async () => [],
      ListAnnotations: async () => [],
      // The Me sub pages (书签/划线 lists) read these; returning null (the
      // Proxy fallback) crashes their `items.length` and takes the whole
      // React tree down with it.
      ListAllBookmarks: async () => [
        {
          id: 'bm1',
          bookId: fx.book.id,
          bookTitle: fx.book.title,
          chapterId: fx.chapters[0].id,
          chapterTitle: fx.chapters[0].title || 'Chapter 1',
          anchor: 0,
          label: '',
          createdAt: new Date().toISOString(),
        },
      ],
      ListAllAnnotations: async () => window.__annSeed || [],
      DictStatus: async () => ({ installed: true, path: '', entries: 770611 }),
      DictSources: async () => [
        { id: 'ecdict-mini', name: 'ECDICT 精简词库', desc: '约 12 万高频词', url: 'https://cdn.jsdelivr.net/gh/zsying/epubmaker-dict@master/ecdict-mini.csv', bytes: 18900000 },
      ],
      DownloadDict: async (id) => {
        if (id !== 'ecdict-mini') throw new Error('未知的词库: ' + id);
        return { entries: 123456, source: id };
      },
      ListFonts: async () => downloadedFonts.map((f) => ({ ...f })),
      DownloadFont: async (file) => {
        if (!downloadedFonts.some((f) => f.file === file)) {
          downloadedFonts.push({ file, size: 11626108 });
        }
        return { file, size: 11626108 };
      },
      DeleteFont: async (file) => {
        downloadedFonts = downloadedFonts.filter((f) => f.file !== file);
        return true;
      },
      LookupWord: async (_b, _c, _o, word) => fx.lookups[word.toLowerCase()] || canned(word),
      VocabStats: async () =>
        window.__vocabStats || { total: 0, new: 0, learning: 0, known: 0, ignored: 0, due: 0 },
      // The review pass fetches its own queue, so it can be seeded per test.
      VocabQueue: async () => window.__queueSeed || [],
      GradeVocab: async (id, known) => {
        window.__graded = [...(window.__graded || []), { id, known }];
        return { id, intervalDays: known ? 6 : 0.007 };
      },
      // The detour test seeds a notebook row at runtime (window.__vocabSeed);
      // empty by default so the vocab page renders its empty state. The mock
      // slices like the real backend does, so the paging tests can prove how
      // many rows each request asked for.
      ListVocab: async (status, keyword, offset = 0, limit = 40) => {
        window.__vocabCalls = [...(window.__vocabCalls || []), { offset, limit }];
        const all = (window.__vocabSeed || []).filter(
          (v) => (!status || v.status === status) && (!keyword || (v.term || '').includes(keyword)),
        );
        const items = all.slice(offset, offset + limit);
        return { items, total: all.length, hasMore: offset + items.length < all.length };
      },
      // Re-cutting a fragment sentence is a write; keep a record of it so the
      // test can prove which rows were repaired and to what.
      SetVocabContext: async (id, context) => {
        window.__setVocabContext = [...(window.__setVocabContext || []), { id, context }];
        return true;
      },
      VocabAdd: async (term) => {
        window.__vocabAdded = [...(window.__vocabAdded || []), term];
        return { id: 'v1' };
      },
      // How many notebook words nothing can explain, and the call that sends
      // them out for a gloss. Seeded at runtime so the flow can be driven
      // without a network: the mock writes the gloss onto the seeded row and
      // drops the gap count, exactly like the backend writing to dict_online.
      VocabGlossGaps: async () => window.__glossGaps || 0,
      FillVocabGlosses: async (limit) => {
        const gaps = window.__glossGaps || 0;
        const batch = (window.__vocabSeed || []).filter((v) => !v.translation).slice(0, limit);
        for (const v of batch) v.translation = 'n. 联网补的释义';
        window.__filled = [...(window.__filled || []), ...batch.map((v) => v.term)];
        window.__glossGaps = Math.max(0, gaps - batch.length);
        return {
          tried: Math.min(limit, gaps),
          filled: batch.length,
          notFound: 0,
          failed: 0,
          remaining: window.__glossGaps,
        };
      },
      // The lookup history page: seeded at runtime like the notebook, and paged
      // the same way so the calls themselves can be asserted on.
      ListLookupHistory: async (keyword, offset = 0, limit = 40) => {
        window.__histCalls = [...(window.__histCalls || []), { offset, limit }];
        const all = (window.__histSeed || []).filter(
          (h) => !keyword || (h.term || '').includes(keyword),
        );
        const items = all.slice(offset, offset + limit);
        return { items, total: all.length, hasMore: offset + items.length < all.length };
      },
      // Shelf progress badges: only the fixture book has been opened (10%).
      ListProgress: async () => [{ bookId: fx.book.id, percent: 0.1, updatedAt: '' }],
      // The mobile edit sheet must reach the backend with a structured patch.
      UpdateBook: async (id, patch) => {
        window.__lastUpdateBook = { id, patch };
        // Pointing the book at the uploaded href is what makes a new cover
        // visible: ListBooks paints whatever is recorded here for that id.
        if (patch.coverHref) covers[id] = NEW_COVER;
        return { ...fx.book, ...patch, tags: patch.tags ?? [] };
      },
      // Uploading only stores the image and hands back its href; the shelf
      // keeps painting the old cover until the book points at it.
      UploadCoverPath: async () => ({ href: 'epubmaker/covers/new.png', url: NEW_COVER }),
      // Import dedupe (frontend surface): the tests seed __importResult to
      // simulate the backend reporting a duplicate skip.
      ImportPaths: async () =>
        window.__importResult || { books: [], errors: [], duplicates: [] },
    };
    window.__lastUpdateBook = null;
    window.__progressStore = null;
    window.__annSeed = null;
    window.__pickEpub = null;
    window.__importResult = null;
    window.go = {
      app: {
        Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
        App: new Proxy(
          { SelectEpubFiles: async () => window.__pickEpub || '' },
          { get: (t, k) => (k in t ? t[k] : async () => '') },
        ),
      },
    };
    // Marks the page as hosted by the v3 (mobile) runtime. Data calls still go
    // through the v2 mock above — api.call prefers window.go — so this only
    // flips the host-capability decisions (native dialogs, drag-and-drop) that
    // the phone has to branch on.
    window._wails = {};
  }, FX);

  const base = 'http://localhost:4173';

  // ------------------------------------- T0 bottom tabs + the new shelf
  // The phone navigates from a bottom tab bar (thumb reach); the desktop top
  // bar is gone. If the top bar were still visible, or a tab did not switch
  // pages, the whole information architecture below is wrong.
  await page.goto(`${base}/`);
  await page.waitForSelector('.tabbar .tabbar-item');
  await page.waitForSelector('.book-card');
  await page.waitForTimeout(400);
  const tabs = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const topbar = document.querySelector('.topbar');
    const bar = document.querySelector('.tabbar');
    const barBox = bar ? bar.getBoundingClientRect() : null;
    const items = [...document.querySelectorAll('.tabbar .tabbar-item')].map((a) => {
      const r = a.getBoundingClientRect();
      return { text: a.textContent.trim(), left: Math.round(r.left), right: Math.round(r.right), visible: r.height > 0 };
    });
    return {
      vw,
      docScrollW: document.documentElement.scrollWidth,
      topbarHidden: !topbar || getComputedStyle(topbar).display === 'none',
      barBottom: barBox ? Math.round(barBox.bottom) : -1,
      vh: window.innerHeight,
      items,
    };
  });
  check('the desktop top bar is gone on the phone', tabs.topbarHidden, '');
  check(
    'the bottom tab bar has the four tabs, all visible',
    tabs.items.length === 4 &&
      tabs.items.map((i) => i.text).join(',') === '书架,生词本,AI,我的' &&
      tabs.items.every((i) => i.visible),
    JSON.stringify(tabs.items),
  );
  check(
    'the tab bar is docked to the bottom of the screen',
    Math.abs(tabs.barBottom - tabs.vh) <= 2,
    `barBottom=${tabs.barBottom} vh=${tabs.vh}`,
  );
  check('the shelf does not scroll sideways', tabs.docScrollW <= tabs.vw + 1, `scrollW=${tabs.docScrollW} vw=${tabs.vw}`);

  // The bar is a row of the app column, not a fixed overlay: the scroll pane
  // must end exactly where the bar starts. Reserving a fixed height that did
  // not match the bar left a strip of page background between the last row of
  // covers and the tabs, which read as a band covering the books.
  const shelfFrame = await page.evaluate(() => {
    const main = document.querySelector('.main');
    const bar = document.querySelector('.tabbar');
    const m = main.getBoundingClientRect();
    const b = bar.getBoundingClientRect();
    return {
      mainBottom: Math.round(m.bottom),
      barTop: Math.round(b.top),
      barBottom: Math.round(b.bottom),
      barPos: getComputedStyle(bar).position,
      vh: window.innerHeight,
    };
  });
  check(
    'the shelf ends exactly at the tab bar',
    shelfFrame.mainBottom === shelfFrame.barTop,
    JSON.stringify(shelfFrame),
  );
  check(
    'the bar sits in the flow at the very bottom of the window',
    shelfFrame.barPos === 'static' && shelfFrame.barBottom === shelfFrame.vh,
    JSON.stringify({ pos: shelfFrame.barPos, bottom: shelfFrame.barBottom, vh: shelfFrame.vh }),
  );

  // The five per-book buttons cannot fit under a half-width card, and the ⋯
  // menu is one more tap than the gesture people already know: the phone drops
  // both, and actions live behind a long-press on the cover.
  const cardUi = await page.evaluate(() => {
    const more = document.querySelector('.book-more');
    const grid = document.querySelector('.grid');
    const cols = grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0;
    const visibleCardBtns = [...document.querySelectorAll('.book-actions .btn')].filter(
      (b) => b.getBoundingClientRect().width > 0,
    ).length;
    return { moreGone: !more, visibleCardBtns, cols };
  });
  check('the card has no ⋯ menu and no inline buttons', cardUi.moreGone && cardUi.visibleCardBtns === 0, JSON.stringify(cardUi));
  check('the shelf is a two-cover grid', cardUi.cols === 2, `cols=${cardUi.cols}`);

  // Long-press the cover -> bottom sheet with edit / delete only; the reader
  // opens on a plain tap, and the tap that ends a long-press must be swallowed.
  const longPress = () =>
    page.evaluate(() => {
      const cover = document.querySelector('.book-card .cover');
      const r = cover.getBoundingClientRect();
      const t = new Touch({ identifier: 1, target: cover, clientX: r.left + 20, clientY: r.top + 20 });
      cover.dispatchEvent(new TouchEvent('touchstart', { touches: [t], changedTouches: [t], bubbles: true, cancelable: true }));
    });
  await longPress();
  await page.waitForTimeout(750);
  // Release, and the click the browser sends with it, back to back: that pair
  // is the tail of the gesture and must not open the reader.
  await page.evaluate(() => {
    const cover = document.querySelector('.book-card .cover');
    cover.dispatchEvent(new TouchEvent('touchend', { touches: [], changedTouches: [], bubbles: true, cancelable: true }));
    cover.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await page.waitForSelector('.sheet');
  await page.waitForTimeout(250);
  const lpItems = await page.evaluate(() =>
    [...document.querySelectorAll('.sheet .sheet-item')].map((el) => el.textContent.trim()),
  );
  check(
    'long-press offers edit and delete only',
    lpItems.some((t) => t.includes('编辑')) && lpItems.includes('删除') && !lpItems.includes('阅读') && !lpItems.includes('拆分'),
    JSON.stringify(lpItems),
  );
  await page.screenshot({ path: `${SHOTS}/m0b-sheet.png` });
  // The click above was the release's own; the sheet must still be there (the
  // finger lifted onto the menu it had just opened), and the reader untouched.
  await page.waitForTimeout(400);
  check('the tap after a long-press does not open the reader', !page.url().includes('/read'), page.url());
  check('the click that ends a long-press does not close the menu', (await page.locator('.sheet').count()) === 1, '');
  // A sheet opens under the thumb that asked for it, so its text must not be
  // selectable: the WebView's long-press selection would grab the book title
  // printed at the top of the panel.
  const sheetSelect = await page.evaluate(() => {
    const sheet = document.querySelector('.sheet');
    const title = document.querySelector('.sheet-title');
    return {
      sheet: getComputedStyle(sheet).userSelect,
      title: getComputedStyle(title).userSelect,
      mask: getComputedStyle(document.querySelector('.sheet-mask')).userSelect,
    };
  });
  check(
    'the menu text cannot be selected by a long-press',
    sheetSelect.sheet === 'none' && sheetSelect.title === 'none' && sheetSelect.mask === 'none',
    JSON.stringify(sheetSelect),
  );
  await page.evaluate(() => document.querySelector('.sheet-mask')?.click());
  await page.waitForTimeout(200);

  // The card used to open from the cover alone: a thumb aimed at the title or
  // the author line hit dead space and the card only hovered. Every pixel of
  // the card opens the book now, and the card shows a pressed frame first —
  // navigation is what removes it, so a tap with no press has no feedback.
  const cardTap = await page.evaluate(async () => {
    const card = document.querySelector('.book-card');
    const author = card.querySelector('.book-author');
    const r = author.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + 4, r.top + r.height / 2);
    author.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    // The pressed frame only exists for PRESS_MS (130ms) and the class lands a
    // frame or two after the click, so both it and the shrinking transform have
    // to be caught while they are still on screen — the card unmounts when the
    // reader opens.
    let pressed = false;
    let scale = 1;
    for (let i = 0; i < 10 && card.isConnected; i++) {
      await new Promise((res) => requestAnimationFrame(res));
      if (!card.classList.contains('pressing')) continue;
      pressed = true;
      scale = Math.min(scale, new DOMMatrix(getComputedStyle(card).transform).a);
    }
    return { hit: !!hit && author.contains(hit), pressed, scale: Math.round(scale * 1000) / 1000 };
  });
  check('the author line is a live tap target', cardTap.hit, JSON.stringify(cardTap));
  check('a tap on the card presses it before opening', cardTap.pressed, JSON.stringify(cardTap));
  check('the pressed card is visibly smaller', cardTap.scale < 1, `scale=${cardTap.scale}`);
  await page.waitForTimeout(400);
  check('a tap on the author line opens the reader', page.url().includes('/read'), page.url());
  await page.goto(`${base}/`);
  await page.waitForSelector('.book-card');

  // The buttons inside a card have destinations of their own; their click must
  // not also be read as "open the book", which would land on the reader 130ms
  // later and make 整理 / 拆分 / 删除 unreachable on the desktop.
  await page.evaluate(() => {
    const link = [...document.querySelectorAll('.book-card .book-actions a')].find((a) =>
      /edit/.test(a.getAttribute('href') || ''),
    );
    link.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await page.waitForTimeout(400);
  check(
    'a button inside the card keeps its own destination',
    page.url().includes('/edit') && !page.url().includes('/read'),
    page.url(),
  );
  await page.goto(`${base}/`);
  await page.waitForSelector('.book-card');

  // The import route: the header ＋ that opens a sheet whose working option is
  // WebDAV — the only import path a phone has.
  const fab = await page.evaluate(() => {
    const f = document.querySelector('.lib-plus-toggle');
    const r = f ? f.getBoundingClientRect() : null;
    return f && r ? { w: Math.round(r.width), visible: r.width > 0, right: Math.round(r.right), bottom: Math.round(r.bottom) } : null;
  });
  check('a header import button is visible on the shelf', !!fab && fab.visible, JSON.stringify(fab));
  await page.locator('.lib-plus-toggle').tap();
  await page.waitForSelector('.sheet');
  await page.waitForTimeout(250);
  const importSheet = await page.evaluate(() => {
    const link = [...document.querySelectorAll('.sheet .sheet-item')].find((el) => el.tagName === 'A');
    return { text: link ? link.textContent.trim() : null, href: link ? link.getAttribute('href') : null };
  });
  check('the import sheet leads to WebDAV', importSheet.href === '/webdav', JSON.stringify(importSheet));
  // A phone can still pick a file: the v3 runtime routes a SAF document
  // picker, so local import must be offered next to WebDAV.
  const localImport = await page.evaluate(() =>
    [...document.querySelectorAll('.sheet .sheet-item')].some(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('从本地文件导入'),
    ),
  );
  check('the import sheet offers local file import', localImport, '');
  await page.screenshot({ path: `${SHOTS}/m0c-import.png` });
  await page.evaluate(() => document.querySelector('.sheet-mask')?.click());
  await page.waitForTimeout(200);

  // Search collapses behind a normal-sized header icon; sort and ＋ live up
  // there too, and the dead-end hint bar ("点右下角的＋…") is gone entirely —
  // a phone cannot drag anyway, so the box was pure noise.
  const headUi = await page.evaluate(() => {
    const probe = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const svg = el.querySelector('svg');
      return { visible: r.width > 0, btn: Math.round(r.width), icon: svg ? Math.round(svg.getBoundingClientRect().width) : 0 };
    };
    return {
      inputHidden: (() => {
        const input = document.querySelector('.lib-head .lib-search-input');
        return !input || input.getBoundingClientRect().width === 0;
      })(),
      search: probe('.lib-search-toggle'),
      sort: probe('.lib-sort-toggle'),
      plus: probe('.lib-plus-toggle'),
      dropzone: !!document.querySelector('.dropzone'),
      dictBtn: [...document.querySelectorAll('.lib-head button')].some((b) => /词库/.test(b.textContent)),
    };
  });
  check('search collapses behind the header icon', headUi.inputHidden && headUi.search?.visible, JSON.stringify({ inputHidden: headUi.inputHidden, search: headUi.search }));
  check(
    'the header search/sort/plus icons are present and finger-sized',
    headUi.sort?.visible && headUi.plus?.visible && headUi.search.icon >= 18 && headUi.search.btn >= 36,
    JSON.stringify({ search: headUi.search, sort: headUi.sort, plus: headUi.plus }),
  );
  check('the import hint bar is gone from the phone shelf', !headUi.dropzone, '');
  await page.locator('.lib-search-toggle').tap();
  await page.waitForTimeout(250);
  const searchShown = await page.evaluate(() => {
    const input = document.querySelector('.lib-head .lib-search-input');
    return {
      shown: !!input && input.getBoundingClientRect().width > 0,
      // The caret has to be in the field the tap revealed: one tap is the whole
      // point of the door, and a box that appears without the keyboard is a box
      // the reader has to aim at again. The input is display:none until
      // .search-open lands, so this also pins WHICH frame the focus is taken in
      // — focus() on a hidden element does nothing at all, silently.
      focused: document.activeElement === input,
    };
  });
  check('tapping the icon reveals the search field', searchShown.shown, JSON.stringify(searchShown));
  check('the revealed search field takes the caret', searchShown.focused, JSON.stringify(searchShown));

  // A keyword typed into that field narrows the shelf; closing the field has to
  // take the keyword with it. The input is the only surface that shows a filter,
  // so a closed box that kept one would leave the shelf short of books with
  // nothing on screen saying why — the count pill would contradict the list.
  await page.locator('.lib-head .lib-search-input').fill('Shelf');
  await page.waitForTimeout(350);
  const typed = await page.evaluate(
    () => document.querySelector('.lib-head .lib-search-input')?.value ?? null,
  );
  check('the search field accepts a keyword', typed === 'Shelf', `value=${typed}`);

  // The pill and the list are read together: one says how many books there
  // are, the other shows them. A search that leaves the pill on the shelf's
  // full size contradicts every card count below it. 29 of the 30 fixture
  // books are titled "Shelf Volume NN"; the fixture book is not.
  const narrowed = await page.evaluate(() => ({
    pill: document.querySelector('.shelf-pill-count')?.textContent.trim() ?? null,
    cards: document.querySelectorAll('.book-card').length,
  }));
  check(
    'the count pill follows the keyword',
    narrowed.pill === '29 本' && narrowed.cards > 0,
    JSON.stringify(narrowed),
  );

  // A miss has to name the keyword. "这个书架还是空的 / 导入 EPUB…" over a
  // search result reads as "the shelf lost its books" and sends the reader off
  // to import them again.
  await page.locator('.lib-head .lib-search-input').fill('zzz');
  await page.waitForTimeout(500);
  const missed = await page.evaluate(() => ({
    empty: document.querySelector('.empty')?.textContent.trim() ?? null,
    pill: document.querySelector('.shelf-pill-count')?.textContent.trim() ?? null,
    cards: document.querySelectorAll('.book-card').length,
  }));
  check(
    'a search miss names the keyword instead of an empty shelf',
    !!missed.empty && missed.empty.includes('zzz') && !missed.empty.includes('这个书架还是空的'),
    JSON.stringify(missed),
  );
  check(
    'the count pill follows a search miss',
    missed.pill === '0 本' && missed.cards === 0,
    JSON.stringify(missed),
  );
  await page.screenshot({ path: `${SHOTS}/m0c-search-miss.png` });

  await page.locator('.lib-search-toggle').tap();
  await page.waitForTimeout(500);
  const afterClose = await page.evaluate(() => {
    const input = document.querySelector('.lib-head .lib-search-input');
    return {
      value: input?.value ?? null,
      hidden: !input || input.getBoundingClientRect().width === 0,
      pill: document.querySelector('.shelf-pill-count')?.textContent.trim() ?? null,
      empty: document.querySelector('.empty')?.textContent.trim() ?? null,
      cards: document.querySelectorAll('.book-card').length,
    };
  });
  check(
    'closing the search drops the keyword',
    afterClose.hidden && afterClose.value === '',
    JSON.stringify(afterClose),
  );
  // …and the shelf comes back whole: the closed field must not leave the list
  // short, either the cards or the number above them.
  check(
    'closing the search brings the whole shelf back',
    afterClose.pill === '30 本' && afterClose.cards > 0 && afterClose.empty === null,
    JSON.stringify(afterClose),
  );
  check(
    'the phone does not offer a file-based dictionary import',
    !headUi.dictBtn,
    `dictBtn=${headUi.dictBtn}`,
  );

  // A tag chip selects a category, and a keyword can then exclude every book
  // that carries it. The chip row is rebuilt from whatever the keyword
  // returned, so the active tag drops out of it — leaving the shelf filtered by
  // something no pixel admits to, and an empty state whose "清空标签筛选" points
  // at a control that is not on screen. The chip has to survive its own filter.
  await page.locator('.lib-tag-chip').filter({ hasText: '科幻' }).tap();
  await page.waitForTimeout(300);
  const tagged = await page.evaluate(() => ({
    cards: document.querySelectorAll('.book-card').length,
    pill: document.querySelector('.shelf-pill-count')?.textContent.trim() ?? null,
    chips: [...document.querySelectorAll('.lib-tag-chip')].map((b) => b.textContent.trim()),
  }));
  check(
    'a tag chip narrows the shelf and the pill follows it',
    tagged.cards === 1 && tagged.pill === '1 本' && tagged.chips.includes('科幻'),
    JSON.stringify(tagged),
  );

  await page.locator('.lib-search-toggle').tap();
  await page.waitForTimeout(250);
  // 14 of the 30 books are "Author B"; the one tagged 科幻 is not.
  await page.locator('.lib-head .lib-search-input').fill('Author B');
  await page.waitForTimeout(500);
  const tagEmpty = await page.evaluate(() => ({
    empty: document.querySelector('.empty')?.textContent.trim() ?? null,
    pill: document.querySelector('.shelf-pill-count')?.textContent.trim() ?? null,
    chips: [...document.querySelectorAll('.lib-tag-chip')].map((b) => b.textContent.trim()),
    cards: document.querySelectorAll('.book-card').length,
  }));
  check(
    'a keyword that leaves the tag with nothing says so',
    !!tagEmpty.empty && tagEmpty.empty.includes('标签「科幻」下还没有书'),
    JSON.stringify(tagEmpty),
  );
  check(
    'the pill counts the tag-filtered list, not the keyword results',
    tagEmpty.pill === '0 本' && tagEmpty.cards === 0,
    JSON.stringify(tagEmpty),
  );
  check(
    'the active tag keeps its chip, so the filter can be undone',
    tagEmpty.chips.includes('科幻') && tagEmpty.chips.includes('全部'),
    JSON.stringify(tagEmpty),
  );
  await page.screenshot({ path: `${SHOTS}/m0c-tag-empty.png` });
  if (tagEmpty.chips.includes('科幻')) {
    await page.locator('.lib-tag-chip').filter({ hasText: '科幻' }).tap();
    await page.waitForTimeout(400);
    const untagged = await page.evaluate(() => ({
      cards: document.querySelectorAll('.book-card').length,
      empty: document.querySelector('.empty')?.textContent.trim() ?? null,
      pill: document.querySelector('.shelf-pill-count')?.textContent.trim() ?? null,
    }));
    check(
      'tapping the active chip drops the tag and shows the keyword results',
      untagged.cards > 0 && untagged.empty === null && untagged.pill === '14 本',
      JSON.stringify(untagged),
    );
  }

  // Back to an unfiltered shelf: the paging case below counts from all 30.
  // Whatever the keyword left behind has to be cleared here, or every later
  // case measures a one-card shelf. Closing the field brings the full list back,
  // which also brings the chips back — so the tag can be dropped now even in a
  // build where it vanished along with its filter.
  await page.locator('.lib-search-toggle').tap();
  await page.waitForTimeout(500);
  const leftOn = await page.evaluate(() => {
    const on = document.querySelector('.lib-tag-chip.on');
    return on ? on.textContent.trim() : null;
  });
  if (leftOn && leftOn !== '全部') {
    await page.locator('.lib-tag-chip').filter({ hasText: '全部' }).tap();
    await page.waitForTimeout(400);
  }
  const cleanShelf = await page.evaluate(() => ({
    chips: [...document.querySelectorAll('.lib-tag-chip')].map((b) => b.textContent.trim()),
    on: document.querySelector('.lib-tag-chip.on')?.textContent.trim() ?? null,
    pill: document.querySelector('.shelf-pill-count')?.textContent.trim() ?? null,
  }));
  check(
    'closing the search leaves the tag row and the full shelf',
    cleanShelf.chips.includes('科幻') && cleanShelf.chips.includes('全部') &&
      cleanShelf.on === '全部' && cleanShelf.pill === '30 本',
    JSON.stringify(cleanShelf),
  );

  // The header ＋ opens the same import sheet as the FAB.
  await page.locator('.lib-plus-toggle').tap();
  await page.waitForSelector('.sheet');
  await page.waitForTimeout(250);
  const plusSheet = await page.evaluate(() => {
    const link = [...document.querySelectorAll('.sheet .sheet-item')].find((el) => el.tagName === 'A');
    return link ? link.getAttribute('href') : null;
  });
  check('the header ＋ opens the import sheet', plusSheet === '/webdav', `href=${plusSheet}`);
  await page.evaluate(() => document.querySelector('.sheet-mask')?.click());
  await page.waitForTimeout(200);

  // Sorting: the sheet offers the four orders and picking one reorders the grid.
  await page.locator('.lib-sort-toggle').tap();
  await page.waitForSelector('.sheet');
  await page.waitForTimeout(250);
  const sortItems = await page.evaluate(() =>
    [...document.querySelectorAll('.sheet .sheet-item')].map((el) => el.textContent.trim()),
  );
  check(
    'the sort sheet offers the four orders',
    ['默认排序', '按书名', '按作者', '按添加时间'].every((t) => sortItems.some((s) => s.includes(t))),
    JSON.stringify(sortItems),
  );
  const firstTitle = () =>
    page.evaluate(() => document.querySelector('.book-card .book-title')?.textContent.trim() ?? '');
  check('the default order starts with the fixture book', (await firstTitle()) === FX.book.title, await firstTitle());
  await page.evaluate(() => {
    [...document.querySelectorAll('.sheet .sheet-item')].find((el) => el.textContent.includes('按书名'))?.click();
  });
  await page.waitForTimeout(350);
  check('sorting by title puts Shelf Volume 01 first', (await firstTitle()) === 'Shelf Volume 01', await firstTitle());

  // Pagination: only the first page renders; scrolling the shelf loads more
  // until the whole 30-book shelf is visible.
  const countCards = () => page.evaluate(() => document.querySelectorAll('.book-card').length);
  const cardsBefore = await countCards();
  check('the shelf renders a first page, not all 30 books', cardsBefore > 0 && cardsBefore < 30, `cards=${cardsBefore}`);
  let cardsAfter = cardsBefore;
  for (let i = 0; i < 5 && cardsAfter < 30; i++) {
    await page.evaluate(() => {
      const sc = document.querySelector('.lib-scroll');
      sc.scrollTop = sc.scrollHeight;
    });
    await page.waitForTimeout(450);
    cardsAfter = await countCards();
  }
  check('scrolling down loads the rest of the shelf', cardsAfter === 30, `cards=${cardsBefore} -> ${cardsAfter}`);
  await page.screenshot({ path: `${SHOTS}/m0d-paged-shelf.png` });

  // ------------------------------------------- T0b card: progress + clamps
  // The chapter count is noise on a phone shelf; what the reader wants there
  // is how far they got. The badge must sit at the end of the author line and
  // survive a long author: the author shrinks, the badge never does.
  const cardMeta = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.book-card')];
    const anyChapterText = cards.some((c) =>
      [...c.querySelectorAll('.book-meta')].some((el) => /章$/.test(el.textContent.trim())),
    );
    const badges = [...document.querySelectorAll('.book-progress')].map((el) => el.textContent.trim());
    // Geometry on the card that actually carries a badge.
    const card = cards.find((c) => c.querySelector('.book-progress'));
    const title = card?.querySelector('.book-title');
    const author = card?.querySelector('.book-author');
    const progress = card?.querySelector('.book-progress');
    const tcs = title ? getComputedStyle(title) : null;
    const acs = author ? getComputedStyle(author) : null;
    const cr = card?.getBoundingClientRect();
    const ar = author?.getBoundingClientRect();
    const pr = progress?.getBoundingClientRect();
    return {
      anyChapterText,
      badges,
      titleClamp: tcs ? tcs.webkitLineClamp : null,
      authorOneLine: acs ? acs.whiteSpace === 'nowrap' && acs.overflow === 'hidden' : false,
      progressInside:
        cr && pr ? pr.right <= cr.right + 1 && pr.left >= cr.left - 1 && pr.width > 0 : false,
      authorClearOfBadge: ar && pr ? ar.right <= pr.left + 0.5 : false,
    };
  });
  check('the card no longer shows a chapter count', !cardMeta.anyChapterText, '');
  check(
    'the fixture book shows a 10% progress badge',
    cardMeta.badges.some((t) => t === '10%'),
    JSON.stringify(cardMeta.badges.slice(0, 5)),
  );
  check('the title clamps to two lines', cardMeta.titleClamp === '2', `clamp=${cardMeta.titleClamp}`);
  check('the author line clamps to one line', cardMeta.authorOneLine, '');
  check('the progress badge stays inside the card', cardMeta.progressInside, '');
  check('a long author never covers the progress badge', cardMeta.authorClearOfBadge, '');

  // Long-press is not a cover-only gesture: the thumb lands on the title or
  // the author line just as often. Both must open the same per-book sheet.
  const longPressOn = async (sel) => {
    await page.evaluate((s) => {
      const el = document.querySelector(s);
      const r = el.getBoundingClientRect();
      const t = new Touch({
        identifier: 1,
        target: el,
        clientX: r.left + Math.min(12, r.width / 2),
        clientY: r.top + r.height / 2,
      });
      el.dispatchEvent(
        new TouchEvent('touchstart', { touches: [t], changedTouches: [t], bubbles: true, cancelable: true }),
      );
    }, sel);
    await page.waitForTimeout(750);
    await page.evaluate((s) => {
      document.querySelector(s).dispatchEvent(
        new TouchEvent('touchend', { touches: [], changedTouches: [], bubbles: true, cancelable: true }),
      );
    }, sel);
  };
  const firstCard = '.book-card';
  await longPressOn(`${firstCard} .book-title`);
  await page.waitForTimeout(250);
  let menuOpen = (await page.locator('.sheet').count()) > 0;
  await page.evaluate(() => document.querySelector('.sheet-mask')?.click());
  await page.waitForTimeout(200);
  await longPressOn(`${firstCard} .book-author`);
  await page.waitForTimeout(250);
  const menuOpen2 = (await page.locator('.sheet').count()) > 0;
  await page.evaluate(() => document.querySelector('.sheet-mask')?.click());
  await page.waitForTimeout(200);
  check('long-press on the title opens the menu', menuOpen, '');
  check('long-press on the author opens the menu', menuOpen2, '');

  // The menu's edit entry stays on the phone: a bottom-sheet editor with only
  // 书名 / 作者 / 标签 / 封面, not the full desktop edit page.
  await longPressOn(`${firstCard} .book-title`);
  await page.waitForTimeout(250);
  await page.evaluate(() => {
    [...document.querySelectorAll('.sheet .sheet-item')].find((el) => el.textContent.includes('编辑'))?.click();
  });
  await page.waitForTimeout(300);
  const editor = await page.evaluate(() => {
    const sheet = document.querySelector('.edit-sheet');
    if (!sheet) return null;
    const inputs = [...sheet.querySelectorAll('input')].map((i) => i.value);
    return {
      inputs,
      hasCover: /更换封面/.test(sheet.textContent),
      hasSave: /保存/.test(sheet.textContent),
    };
  });
  check(
    'the mobile editor shows title/author/tags inputs and a cover row',
    !!editor && editor.inputs.length === 3 && editor.hasCover && editor.hasSave,
    JSON.stringify(editor),
  );
  if (editor) {
    // Fill the tags field and save; the backend must receive a structured patch.
    await page.evaluate(() => {
      const inputs = [...document.querySelectorAll('.edit-sheet input')];
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inputs[2], '小说, 历史');
      inputs[2].dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.evaluate(() => {
      [...document.querySelectorAll('.edit-sheet button')].find((b) => /保存/.test(b.textContent))?.click();
    });
    await page.waitForTimeout(500);
    const saved = await page.evaluate(() => window.__lastUpdateBook);
    check(
      'saving the editor calls UpdateBook with parsed tags',
      !!saved && typeof saved.patch?.title === 'string' && saved.patch?.author !== undefined &&
        Array.isArray(saved.patch?.tags) && saved.patch.tags.join() === '小说,历史',
      JSON.stringify(saved),
    );
  }
  await page.evaluate(() => document.querySelector('.sheet-mask')?.click());
  await page.waitForTimeout(200);

  // Changing the cover takes two calls: the upload stores the image and hands
  // back its href, and the book has to be pointed at it. Without the second
  // call the shelf keeps painting the old cover — the change looks like it did
  // nothing, which is exactly what was reported from the phone.
  await longPressOn(`${firstCard} .book-title`);
  await page.waitForTimeout(350);
  await page.evaluate(() =>
    [...document.querySelectorAll('.sheet .sheet-item')].find((b) => /编辑/.test(b.textContent))?.click(),
  );
  await page.waitForSelector('.edit-sheet');
  await page.evaluate(() => {
    window.__pickEpub = '/tmp/new-cover.png';
  });
  await page.evaluate(() =>
    [...document.querySelectorAll('.edit-sheet button')].find((b) => /更换封面/.test(b.textContent))?.click(),
  );
  await page.waitForTimeout(900);
  const coverFlow = await page.evaluate(() => {
    const patch = window.__lastUpdateBook?.patch ?? null;
    // The card of the book that was edited — not "some card on the shelf".
    const card = [...document.querySelectorAll('.book-card')].find(
      (c) => c.querySelector('.book-title')?.textContent.trim() === patch?.title,
    );
    return {
      patch,
      src: card?.querySelector('.cover img')?.getAttribute('src') ?? '',
      expected: window.__newCover,
      sheet: document.querySelectorAll('.edit-sheet').length,
    };
  });
  check(
    'changing the cover points the book at the new image',
    coverFlow.patch?.coverHref === 'epubmaker/covers/new.png',
    JSON.stringify(coverFlow.patch),
  );
  check(
    'the shelf repaints with the new cover',
    coverFlow.src === coverFlow.expected,
    `${String(coverFlow.src).slice(0, 46)} vs ${String(coverFlow.expected).slice(0, 46)}`,
  );
  check('the editor closes after the cover change', coverFlow.sheet === 0, String(coverFlow.sheet));
  await page.evaluate(() => {
    window.__pickEpub = null;
  });

  // The「我的」tab collects the low-frequency destinations the old top bar
  // spread across the screen: bookmarks, annotations, trash, WebDAV.
  await page.locator('.tabbar .tabbar-item[href="/me"]').tap();
  await page.waitForSelector('.me-row');
  await page.waitForTimeout(300);
  const meUi = await page.evaluate(() => ({
    rows: [...document.querySelectorAll('.me-row')].map((r) => ({
      title: r.querySelector('.me-rt')?.textContent.trim(),
      href: r.getAttribute('href'),
    })),
  }));
  check(
    'the 我的 tab reaches bookmarks, annotations, trash and WebDAV',
    ['/bookmarks', '/annotations', '/trash', '/webdav'].every((h) => meUi.rows.some((r) => r.href === h)),
    JSON.stringify(meUi.rows),
  );
  await page.screenshot({ path: `${SHOTS}/mobile-nav.png` });
  await page.locator('.tabbar .tabbar-item[href="/vocab"]').tap();
  await page.waitForTimeout(400);
  const vocabUi = await page.evaluate(() => {
    const filters = document.querySelector('.page.shell > .lib-tags');
    if (!filters) return { chips: 0, scrollable: false };
    return {
      chips: filters.querySelectorAll('button').length,
      scrollable: filters.scrollWidth >= filters.clientWidth - 1,
    };
  });
  check('the vocab filters render as a chip row', vocabUi.chips > 0, JSON.stringify(vocabUi));

  // The notebook is read-only now: no delete lane, and the status of a word is
  // a label on the metadata line rather than a button beside the word.
  const vocabHead = await page.evaluate(() => ({
    texts: [...document.querySelectorAll('.lib-head button')].map((b) => b.textContent.trim()),
    actions: document.querySelectorAll('.vocab-actions').length,
  }));
  check(
    'the notebook offers the history and no delete',
    vocabHead.texts.includes('查词历史') && !vocabHead.texts.includes('删除'),
    JSON.stringify(vocabHead.texts),
  );
  check('the notebook has no per-row action lane', vocabHead.actions === 0, `lanes=${vocabHead.actions}`);

  // ---- the metadata row is one line — provenance truncates, study does not ----
  await page.evaluate(() => {
    window.__vocabSeed = [
      {
        id: 'v-long',
        term: 'compensation',
        surface: 'compensation',
        bookId: '',
        chapterId: '',
        offset: 0,
        context: '',
        status: 'learning',
        lookups: 4,
        reviews: 2,
        lapses: 1,
        lastReviewedAt: '2026-10-20T00:00:00Z',
        intervalDays: 6,
        ease: 2.5,
        dueAt: new Date(Date.now() + 6 * 86400000).toISOString(),
        streak: 2,
        createdAt: '',
        updatedAt: '',
        bookTitle: 'Amplified: The Complete Series (The Magic Earbuds + Return of the Magic Earbuds)',
        chapterTitle: 'part0024',
        phonetic: 'ˌkɒmpenˈseɪʃn',
        translation: 'n. 赔偿，补偿金',
      },
    ];
  });
  // Leaving and re-entering the tab remounts the notebook, which is what makes
  // it refetch the seed.
  await page.locator('.tabbar .tabbar-item[href="/"]').tap();
  await page.waitForTimeout(300);
  await page.locator('.tabbar .tabbar-item[href="/vocab"]').tap();
  await page.waitForSelector('.vocab-meta');
  await page.waitForTimeout(300);
  const metaLine = await page.evaluate(() => {
    const row = document.querySelector('.vocab-meta');
    const origin = document.querySelector('.vocab-origin');
    const learn = document.querySelector('.vocab-learn');
    const status = document.querySelector('.vocab-status');
    if (!row || !origin) return null;
    const tops = [origin, learn, status].filter(Boolean).map((el) => el.getBoundingClientRect().top);
    return {
      height: Math.round(row.getBoundingClientRect().height),
      lines: Math.max(...tops) - Math.min(...tops),
      truncated: origin.scrollWidth > origin.clientWidth + 1,
      ellipsis: getComputedStyle(origin).textOverflow,
      learn: learn?.textContent.trim() ?? '',
      status: status?.textContent.trim() ?? '',
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  check(
    'a long book title keeps the metadata row on one line',
    !!metaLine && metaLine.height <= 24 && metaLine.lines < 4,
    JSON.stringify(metaLine),
  );
  check(
    'the provenance truncates with an ellipsis',
    metaLine?.truncated === true && metaLine.ellipsis === 'ellipsis',
    JSON.stringify(metaLine),
  );
  check(
    'the study line and the status stay whole beside it',
    /下次 .+后/.test(metaLine?.learn ?? '') && metaLine?.status === '学习中',
    JSON.stringify(metaLine),
  );
  check('the row does not push the page sideways', (metaLine?.pageOverflow ?? 1) <= 0, `overflow=${metaLine?.pageOverflow}px`);
  await page.screenshot({ path: `${SHOTS}/mobile-vocab-meta.png` });

  // ---- a fragment sentence is re-cut from the chapter ----
  // EPUB sources are hard-wrapped, so a word that happened to begin a line got a
  // "context" of nothing but itself: the old extraction counted the line wrap as
  // the end of a sentence. The chapter is still on disk, so the notebook re-cuts
  // those rows — but only the ones that need it, and only where the stored offset
  // still lands on the word.
  await page.evaluate((bookId) => {
    const html =
      // Leading newline on purpose: the reader parses chapters as a fragment and
      // keeps it, a document parser drops it, and one character is all it takes
      // to put every stored offset one to the left.
      '\n<p class="a">JJ Argus started writing for Star Books more\n' +
      'than two decades ago, spinning out 3 novelettes a month for minimal\n' +
      'compensation. He later wrote short fiction for Penthouse.</p>\n' +
      '<p class="b">More women, more bimbos, and nothing else worth printing.</p>';
    const host = document.createElement('div');
    host.innerHTML = html;
    const text = host.textContent || '';
    const at = (w) => text.indexOf(w);
    const row = (id, term, context, offset) => ({
      id,
      term,
      surface: term,
      bookId,
      chapterId: 'ch-wrap',
      offset,
      context,
      status: 'new',
      lookups: 2,
      reviews: 0,
      lapses: 0,
      lastReviewedAt: '',
      intervalDays: 0,
      ease: 0,
      dueAt: '',
      streak: 0,
      createdAt: '',
      updatedAt: '',
      bookTitle: 'Taboo',
      chapterTitle: 'About the author',
      phonetic: '',
      translation: 'n. 释义',
    });
    window.__chapterHtml = { 'ch-wrap': html };
    window.__setVocabContext = [];
    window.__vocabSeed = [
      // Cut at a source line wrap: only the word plus its own full stop.
      row('v-wrap', 'compensation', 'compensation.', at('compensation')),
      // Cut at a wrap that landed mid-sentence, after a colon.
      row('v-colon', 'bimbos', ': more women, more bimbos,', at('bimbos')),
      // Already a whole sentence: nothing to repair.
      row('v-ok', 'women', 'More women, more bimbos, and nothing else worth printing.', at('women')),
      // Stored offset no longer lands on the word — the chapter has moved, so
      // the sentence cannot be cut with any confidence.
      row('v-stale', 'novelettes', 'novelettes.', at('Penthouse')),
    ];
  }, FX.book.id);
  await page.locator('.tabbar .tabbar-item[href="/"]').tap();
  await page.waitForTimeout(300);
  await page.locator('.tabbar .tabbar-item[href="/vocab"]').tap();
  await page.waitForSelector('.note-card-text');
  await page.waitForFunction(() => (window.__setVocabContext || []).length >= 2, null, { timeout: 8000 });
  await page.waitForTimeout(400);
  const repaired = await page.evaluate(() => ({
    calls: window.__setVocabContext || [],
    texts: [...document.querySelectorAll('.note-card-text')].map((t) => t.innerText.trim()),
    chips: [...document.querySelectorAll('.note-card')].length,
  }));
  const byId = Object.fromEntries(repaired.calls.map((c) => [c.id, c.context]));
  check(
    'a sentence cut at a line wrap is re-cut from its paragraph',
    byId['v-wrap'] ===
      'JJ Argus started writing for Star Books more than two decades ago, spinning out 3 novelettes a month for minimal compensation.',
    JSON.stringify(byId['v-wrap']),
  );
  check(
    'a context that began after a colon is re-cut too',
    byId['v-colon'] === 'More women, more bimbos, and nothing else worth printing.',
    JSON.stringify(byId['v-colon']),
  );
  check(
    'a whole sentence and a stale offset are left alone',
    repaired.calls.length === 2 && !byId['v-ok'] && !byId['v-stale'],
    JSON.stringify(repaired.calls.map((c) => c.id)),
  );
  check(
    'the repaired sentence is what the notebook shows',
    repaired.texts.some((t) => t.startsWith('JJ Argus started writing')),
    JSON.stringify(repaired.texts),
  );
  await page.screenshot({ path: `${SHOTS}/mobile-vocab-repaired.png` });

  // ---- review pass: a second-level page with its actions at the bottom ----
  await page.evaluate(() => {
    const word = (id, term, translation) => ({
      id,
      term,
      surface: term,
      bookId: '',
      chapterId: '',
      offset: 0,
      context: '',
      status: 'new',
      lookups: 1,
      reviews: 0,
      lapses: 0,
      lastReviewedAt: '',
      intervalDays: 0,
      ease: 0,
      dueAt: '',
      streak: 0,
      createdAt: '',
      updatedAt: '',
      bookTitle: '',
      chapterTitle: '',
      phonetic: '',
      translation,
    });
    const first = word('r1', 'compensation', 'n. 赔偿');
    // A sentence, so the card has a headword to mark inside its example. The
    // word carries soft hyphens the way EPUB text does ("com­pen­sa­tion"), which
    // a plain indexOf does not match — the mark has to survive that.
    first.context = 'They demanded com\u00ADpen\u00ADsa\u00ADtion for the damage to the roof.';
    window.__queueSeed = [first, word('r2', 'clatter', 'n. 咔哒声')];
    window.__vocabStats = { total: 2, new: 2, learning: 0, known: 0, ignored: 0, due: 2 };
    window.__graded = [];
  });
  await page.locator('.tabbar .tabbar-item[href="/"]').tap();
  await page.waitForTimeout(300);
  await page.locator('.tabbar .tabbar-item[href="/vocab"]').tap();
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: /^复习 2$/ }).tap();
  await page.waitForSelector('.review-dock', { timeout: 4000 });
  await page.waitForTimeout(300);

  const reviewUi = await page.evaluate(() => {
    const dock = document.querySelector('.review-dock');
    const primary = document.querySelector('.review-primary');
    const dr = dock?.getBoundingClientRect();
    const pr = primary?.getBoundingClientRect();
    return {
      path: location.pathname,
      tabs: document.querySelectorAll('.tabbar').length,
      back: !!document.querySelector('.sub-head .sub-back') &&
        getComputedStyle(document.querySelector('.sub-head .sub-back')).display !== 'none',
      title: document.querySelector('.sub-head h1')?.textContent.trim() ?? '',
      progress: document.querySelector('.sub-head .tag')?.textContent.trim() ?? '',
      dockBottomGap: dr ? Math.round(window.innerHeight - dr.bottom) : -1,
      dockTop: dr ? Math.round(dr.top) : -1,
      dockShareOfScreen: dr ? Math.round(dr.top / window.innerHeight * 100) : -1,
      primaryHeight: pr ? Math.round(pr.height) : 0,
      primaryLabel: primary?.textContent.trim() ?? '',
      revealed: document.querySelectorAll('.review-trans').length,
      word: document.querySelector('.review-word')?.textContent.trim() ?? '',
    };
  });
  check('the review pass is its own route', reviewUi.path === '/vocab/review', reviewUi.path);
  check('a second-level page has no bottom tab bar', reviewUi.tabs === 0, `tabs=${reviewUi.tabs}`);
  check('the header offers a way back', reviewUi.back && reviewUi.title === '复习', JSON.stringify(reviewUi));
  check('the header shows the pass progress', /^1 \/ 2$/.test(reviewUi.progress), reviewUi.progress);
  check(
    'the actions sit in the bottom third, thumb-sized',
    reviewUi.dockTop > 844 * 0.6 && reviewUi.dockBottomGap === 0 && reviewUi.primaryHeight >= 44,
    JSON.stringify(reviewUi),
  );
  check(
    'the card shows the word before the gloss',
    reviewUi.word === 'compensation' && reviewUi.revealed === 0 && reviewUi.primaryLabel === '显示释义',
    JSON.stringify(reviewUi),
  );
  await page.screenshot({ path: `${SHOTS}/mobile-review-front.png` });

  await page.locator('.review-primary').tap();
  await page.waitForTimeout(300);
  const gradedUi = await page.evaluate(() => ({
    revealed: document.querySelectorAll('.review-trans').length,
    gloss: document.querySelector('.review-trans')?.textContent.trim() ?? '',
    // The headword is marked inside the sentence; the mark must be a rule under
    // the word now, not a block of colour behind it.
    mark: (() => {
      const m = document.querySelector('.review-context .vocab-hit');
      if (!m) return null;
      const s = getComputedStyle(m);
      return {
        text: m.textContent.trim(),
        bg: s.backgroundColor,
        line: s.textDecorationLine,
        style: s.textDecorationStyle,
        colour: s.textDecorationColor,
        thickness: s.textDecorationThickness,
      };
    })(),
    grades: [...document.querySelectorAll('.review-grades .btn')].map((b) => ({
      label: b.textContent.trim(),
      height: Math.round(b.getBoundingClientRect().height),
    })),
  }));
  check(
    'revealing shows the gloss and both grades',
    gradedUi.revealed === 1 && gradedUi.gloss.includes('赔偿') && gradedUi.grades.length === 2,
    JSON.stringify(gradedUi),
  );
  check(
    'the headword in the sentence is underlined, not filled',
    gradedUi.mark !== null &&
      gradedUi.mark.text.replace(/[\u00AD\u200B-\u200D\uFEFF]/g, '').toLowerCase() === 'compensation' &&
      (gradedUi.mark.bg === 'rgba(0, 0, 0, 0)' || gradedUi.mark.bg === 'transparent') &&
      gradedUi.mark.line === 'underline' &&
      gradedUi.mark.style === 'dotted',
    JSON.stringify(gradedUi.mark),
  );
  check(
    'both grades are thumb-sized',
    gradedUi.grades.every((g) => g.height >= 44),
    JSON.stringify(gradedUi.grades),
  );
  await page.screenshot({ path: `${SHOTS}/mobile-review-revealed.png` });

  await page.getByRole('button', { name: '认识' }).tap();
  await page.waitForTimeout(400);
  const afterGrade = await page.evaluate(() => ({
    graded: window.__graded || [],
    word: document.querySelector('.review-word')?.textContent.trim() ?? '',
    receipt: document.querySelector('.review-receipt')?.textContent.trim() ?? '',
    revealed: document.querySelectorAll('.review-trans').length,
  }));
  check(
    'grading reaches the backend and moves to the next word',
    afterGrade.graded.length === 1 && afterGrade.graded[0].known === true && afterGrade.word === 'clatter',
    JSON.stringify(afterGrade),
  );
  check(
    'the receipt says what the grade did, and the card folds back',
    afterGrade.receipt.includes('认识') && afterGrade.revealed === 0,
    JSON.stringify(afterGrade),
  );

  // Skipping the rest ends the pass; the summary is a page, not a dialog, and
  // its way out is in the same dock the thumb already sits on.
  await page.getByRole('button', { name: '跳过' }).tap();
  await page.waitForTimeout(400);
  const finished = await page.evaluate(() => {
    const dock = document.querySelector('.review-dock');
    const btn = document.querySelector('.review-dock .btn.primary');
    const dr = dock?.getBoundingClientRect();
    return {
      title: document.querySelector('.sub-head h1')?.textContent.trim() ?? '',
      scores: [...document.querySelectorAll('.review-score')].map((s) => s.textContent.replace(/\s+/g, ' ').trim()),
      exit: btn?.textContent.trim() ?? '',
      dockTop: dr ? Math.round(dr.top) : -1,
      tabs: document.querySelectorAll('.tabbar').length,
    };
  });
  check(
    'finishing the pass shows a summary with its exit in the dock',
    finished.title === '复习完成' && finished.exit === '返回生词本' && finished.scores.length >= 2,
    JSON.stringify(finished),
  );
  check('the summary keeps the dock at the bottom', finished.dockTop > 844 * 0.6, JSON.stringify(finished));
  await page.screenshot({ path: `${SHOTS}/mobile-review-done.png` });

  await page.locator('.review-dock .btn.primary').tap();
  await page.waitForTimeout(600);
  const backToNotebook = await page.evaluate(() => ({
    path: location.pathname,
    tabs: document.querySelectorAll('.tabbar').length,
  }));
  check(
    'leaving the pass lands back on the notebook with its tab bar',
    backToNotebook.path === '/vocab' && backToNotebook.tabs === 1,
    JSON.stringify(backToNotebook),
  );
  // The seeded queue is not what the rest of the run expects: put the notebook
  // back to its empty state so the later detour test starts from a clean page.
  await page.evaluate(() => {
    window.__vocabSeed = null;
    window.__vocabStats = null;
    window.__queueSeed = null;
  });

  // ---- lookup history (second-level page under the notebook) ----
  await page.evaluate(() => {
    window.__histSeed = [
      {
        term: 'clatter',
        lookups: 3,
        firstAt: '2026-03-01T10:00:00Z',
        lastAt: new Date().toISOString(),
        inNotebook: false,
        status: '',
        phonetic: 'ˈklætə',
        translation: 'n. 咔哒声',
      },
      {
        term: 'blorp',
        lookups: 1,
        firstAt: '2026-03-02T10:00:00Z',
        lastAt: '2026-03-02T10:00:00Z',
        inNotebook: true,
        status: 'learning',
        phonetic: '',
        translation: 'n. 虚构词',
      },
    ];
  });
  await page.getByRole('button', { name: '查词历史' }).tap();
  await page.waitForSelector('.hist-search', { timeout: 4000 });
  await page.waitForTimeout(250);
  const hist = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.note-card')];
    return {
      path: location.pathname,
      rows: rows.length,
      text: rows.map((r) => r.textContent.replace(/\s+/g, ' ')),
      rowButtons: [...document.querySelectorAll('.note-card .btn')].map((b) => b.textContent.trim()),
      outLabels: [...document.querySelectorAll('.hist-out')].map((b) => b.textContent.trim()),
      inLabels: [...document.querySelectorAll('.hist-in')].map((b) => b.textContent.trim()),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  check('the history page has its own route', hist.path === '/vocab/history', hist.path);
  check('every looked-up word is listed', hist.rows === 2, JSON.stringify(hist.text));
  check('the lookup count and time are shown', /查过 3 次/.test(hist.text[0] || ''), hist.text[0]);
  check('a row carries no button of its own', hist.rowButtons.length === 0, JSON.stringify(hist.rowButtons));
  check(
    'whether the word is in the notebook is stated, not offered',
    hist.outLabels.length === 1 && hist.outLabels[0].includes('未加入生词本'),
    JSON.stringify(hist.outLabels),
  );
  check(
    'words already in the notebook show their state',
    hist.inLabels.length === 1 && hist.inLabels[0].includes('已在生词本') && hist.inLabels[0].includes('学习中'),
    JSON.stringify(hist.inLabels),
  );
  check('the history page does not scroll sideways', hist.overflow <= 0, `overflow=${hist.overflow}px`);
  await page.screenshot({ path: `${SHOTS}/mobile-vocab-history.png` });

  // The row opens the word's card; the card is where the word is added, the same
  // tap the notebook's rows answer.
  await page.locator('.hist-body').first().tap();
  await page.waitForSelector('.vocab-sheet', { timeout: 3000 });
  await page.waitForTimeout(300);
  const card = await page.evaluate(() => ({
    path: location.pathname,
    word: (document.querySelector('.vocab-sheet-word') || {}).textContent || '',
    links: [...document.querySelectorAll('.vocab-sheet-links .vocab-sheet-link')].map((b) =>
      b.textContent.trim(),
    ),
    buttons: document.querySelectorAll('.vocab-sheet-links .btn').length,
    when: (document.querySelector('.vocab-sheet-origin') || {}).textContent || '',
  }));
  check(
    'a history row opens the word card in place',
    card.path === '/vocab/history' && card.word === 'clatter',
    JSON.stringify(card),
  );
  check(
    'the card offers 加入生词本 as a text link',
    card.buttons === 0 && card.links.length === 1 && card.links[0] === '加入生词本',
    JSON.stringify(card.links),
  );
  check('the card repeats when it was looked up', /查过 3 次/.test(card.when), card.when);

  await page.locator('.vocab-sheet-link').tap();
  await page.waitForTimeout(500);
  const added = await page.evaluate(() => ({
    added: window.__vocabAdded || [],
    links: document.querySelectorAll('.vocab-sheet-links .vocab-sheet-link').length,
    note: (document.querySelector('.vocab-sheet-learn') || {}).textContent || '',
  }));
  check(
    'adding from the card reaches the backend',
    added.added.includes('clatter'),
    JSON.stringify(added.added),
  );
  check(
    'the link disappears once the word is in',
    added.links === 0 && added.note.includes('已在生词本'),
    JSON.stringify(added),
  );

  await page.locator('.vocab-sheet-close').tap();
  await page.waitForTimeout(400);
  const rows2 = await page.evaluate(() =>
    [...document.querySelectorAll('.hist-in')].map((b) => b.textContent.trim()),
  );
  check(
    'the row behind the card caught up',
    rows2.length === 2 && rows2.some((l) => l.includes('待学')),
    JSON.stringify(rows2),
  );

  // ---- both word lists arrive a screenful at a time ----
  // The history is the list that grows without bound, so it is the one that
  // has to prove the paging works: 70 rows is more than one screenful at any
  // phone size, and more than the page size.
  await page.evaluate(() => {
    window.__histSeed = Array.from({ length: 70 }, (_, i) => ({
      term: `word${String(i).padStart(3, '0')}`,
      lookups: 1,
      firstAt: '2026-03-01T10:00:00Z',
      lastAt: '2026-03-01T10:00:00Z',
      inNotebook: false,
      status: '',
      phonetic: '',
      translation: 'n. 测试词',
    }));
    window.__histCalls = [];
  });
  // Leave and re-enter rather than navigating by URL: a reload would drop the
  // seeds, which live on the page the mock was injected into.
  await page.goBack();
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    window.__histCalls = [];
  });
  await page.getByRole('button', { name: '查词历史' }).tap();
  await page.waitForSelector('.note-card', { timeout: 4000 });
  await page.waitForTimeout(400);
  const paged = await page.evaluate(() => ({
    rows: document.querySelectorAll('.note-card').length,
    calls: window.__histCalls || [],
    foot: (document.querySelector('.list-foot') || {}).textContent || '',
  }));
  check('the history opens on one screenful, not the whole log', paged.rows === 40, `${paged.rows} rows`);
  check(
    'the first request asks for the first page only',
    paged.calls.length === 1 && paged.calls[0].offset === 0 && paged.calls[0].limit === 40,
    JSON.stringify(paged.calls),
  );
  check('the tail says how much is left', /已显示 40\/70/.test(paged.foot), paged.foot);

  const scrollToBottom = () =>
    page.evaluate(() => {
      const el = document.querySelector('.main');
      if (el) el.scrollTop = el.scrollHeight;
      window.scrollTo(0, document.body.scrollHeight);
    });
  for (let i = 0; i < 5; i++) {
    await scrollToBottom();
    await page.waitForTimeout(500);
    const n = await page.evaluate(() => document.querySelectorAll('.note-card').length);
    if (n >= 70) break;
  }
  const scrolled = await page.evaluate(() => {
    const terms = [...document.querySelectorAll('.vocab-word')].map((e) => e.textContent);
    const calls = window.__histCalls || [];
    return {
      rows: terms.length,
      lastOffset: calls.length ? calls[calls.length - 1].offset : null,
      dupes: terms.length - new Set(terms).size,
      foot: (document.querySelector('.list-foot') || {}).textContent || '',
    };
  });
  check('reaching the bottom pulls the next page', scrolled.rows === 70, `${scrolled.rows} rows`);
  check('the next request continues where the first stopped', scrolled.lastOffset === 40, `${scrolled.lastOffset}`);
  check('paging never repeats a row', scrolled.dupes === 0, `${scrolled.dupes} duplicates`);
  check('the tail reports the end of the list', /已显示全部 70 个词/.test(scrolled.foot), scrolled.foot);
  await page.screenshot({ path: `${SHOTS}/mobile-vocab-history-paged.png` });

  // Back to the seeded fixture so the rest of the run is not reading 70 words.
  await page.evaluate(() => {
    window.__histSeed = null;
    window.__histCalls = [];
  });

  // The notebook pages the same way — same shape, but it also re-cuts stale
  // sentences page by page, so it gets its own check.
  await page.evaluate(() => {
    window.__vocabSeed = Array.from({ length: 60 }, (_, i) => ({
      id: `p${i}`,
      term: `term${String(i).padStart(3, '0')}`,
      surface: `term${i}`,
      bookId: '',
      chapterId: '',
      offset: 0,
      context: '',
      status: 'new',
      lookups: 1,
      reviews: 0,
      lapses: 0,
      lastReviewedAt: '',
      intervalDays: 0,
      ease: 0,
      dueAt: '',
      streak: 0,
      createdAt: '',
      updatedAt: '',
      bookTitle: '',
      chapterTitle: '',
      phonetic: '',
      translation: 'n. 测试词',
    }));
    window.__vocabCalls = [];
  });
  await page.goBack();
  await page.waitForTimeout(900);
  const notebookPaged = await page.evaluate(() => ({
    path: location.pathname,
    rows: document.querySelectorAll('.note-card').length,
    calls: window.__vocabCalls || [],
    foot: (document.querySelector('.list-foot') || {}).textContent || '',
  }));
  check(
    'the notebook opens on one screenful too',
    notebookPaged.path === '/vocab' && notebookPaged.rows === 40,
    JSON.stringify({ path: notebookPaged.path, rows: notebookPaged.rows }),
  );
  check(
    'the notebook asks for its first page only',
    notebookPaged.calls.length === 1 &&
      notebookPaged.calls[0].offset === 0 &&
      notebookPaged.calls[0].limit === 40,
    JSON.stringify(notebookPaged.calls),
  );
  check(
    'the notebook footer counts the whole list',
    /已显示 40\/60/.test(notebookPaged.foot),
    notebookPaged.foot,
  );
  await page.screenshot({ path: `${SHOTS}/mobile-vocab-paged.png` });
  await page.evaluate(() => {
    window.__vocabSeed = null;
    window.__vocabCalls = [];
  });

  // ---- a word nothing can explain can be sent out for a gloss ----
  // This is the only place the app talks to a server, so what is asserted here
  // is the shape of the offer (it appears only when there is work, it names the
  // count) and that the fetched gloss lands on the row that lacked one.
  await page.evaluate(() => {
    window.__vocabSeed = [
      {
        id: 'g1',
        term: 'zorblat',
        surface: 'zorblat',
        bookId: '',
        chapterId: '',
        offset: 0,
        context: 'a zorblat appeared',
        status: 'new',
        lookups: 1,
        reviews: 0,
        lapses: 0,
        lastReviewedAt: '',
        intervalDays: 0,
        ease: 2.5,
        dueAt: '',
        streak: 0,
        createdAt: '',
        updatedAt: '',
        bookTitle: '',
        chapterTitle: '',
        phonetic: '',
        translation: '',
      },
    ];
    window.__glossGaps = 1;
    window.__filled = [];
  });
  // Switching the filter remounts the query effect without leaving the route.
  await page.locator('.page.shell > .lib-tags button').nth(1).tap();
  await page.waitForTimeout(600);
  const gapBar = await page.evaluate(() => {
    const bar = document.querySelector('.vocab-gap-bar');
    return {
      shown: !!bar,
      text: (bar || {}).textContent || '',
      trans: [...document.querySelectorAll('.vocab-trans')].map((e) => e.textContent),
    };
  });
  check(
    'a word with no gloss gets an offer to fetch one',
    gapBar.shown && /1 个词还没有释义/.test(gapBar.text),
    JSON.stringify(gapBar),
  );
  check(
    'until then the row says exactly what it knows',
    gapBar.trans.length === 1 && gapBar.trans[0] === '（词库无释义）',
    JSON.stringify(gapBar.trans),
  );

  await page.getByRole('button', { name: '联网补全' }).tap();
  await page.waitForTimeout(900);
  const afterFill = await page.evaluate(() => ({
    trans: [...document.querySelectorAll('.vocab-trans')].map((e) => e.textContent),
    bar: !!document.querySelector('.vocab-gap-bar'),
    filled: window.__filled || [],
  }));
  check(
    'the fetched gloss lands on the row that lacked one',
    afterFill.trans.length === 1 && afterFill.trans[0] === 'n. 联网补的释义',
    JSON.stringify(afterFill.trans),
  );
  check(
    'the offer disappears once nothing is missing',
    !afterFill.bar && afterFill.filled.length === 1,
    JSON.stringify(afterFill),
  );
  await page.screenshot({ path: `${SHOTS}/mobile-vocab-gloss.png` });

  await page.evaluate(() => {
    window.__vocabSeed = null;
    window.__glossGaps = 0;
    window.__filled = [];
    window.__vocabCalls = [];
  });

  await page.goto(`${base}/books/${FX.book.id}/read`);
  await page.waitForSelector('.reader-stage .page-sheet');
  await page.waitForFunction(() => !!document.querySelector('.reader-content p'));
  await page.waitForTimeout(500);

  const pageNum = () =>
    page.evaluate(() => {
      const el = document.querySelector('.page-sheet .page-num');
      const h = document.querySelector('.reader-content h1');
      return `${h ? h.textContent.slice(0, 12) : ''}|${el ? el.textContent : ''}`;
    });
  const toInt = (s) => parseInt(s.split('|')[1], 10);
  const box = (sel) =>
    page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    }, sel);

  const spread = await box('.reader-spread');
  check('spread rendered on phone', !!spread && spread.width > 250, spread ? `${Math.round(spread.width)}x${Math.round(spread.height)}` : 'none');

  // ------------------------------------------------- T1b fill the screen
  // A phone is a screen, not a sheet of paper. At 390x844 the paged reader used
  // to keep a 0.72 width/height ratio, so the sheet came out 320x444 and left
  // ~400px of the screen empty above and below. These assertions pin down the
  // "one page fills the screen" behaviour: the sheet covers the viewport, stays
  // inside it, and the text column is wide enough to be worth reading.
  const geo = await page.evaluate(() => {
    const sp = document.querySelector('.reader-spread').getBoundingClientRect();
    const col = document.querySelector('.reader-columns');
    const cs = col ? getComputedStyle(col) : null;
    const root = document.querySelector('.reader-content');
    const first = root ? root.querySelector('p, h1') : null;
    const fr = first ? first.getBoundingClientRect() : null;
    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      w: Math.round(sp.width),
      h: Math.round(sp.height),
      left: Math.round(sp.left),
      top: Math.round(sp.top),
      // .reader-columns is the whole chapter laid out as columns, so its own
      // width is the total. The single-page column width is columnWidth.
      contentW: cs ? Math.round(parseFloat(cs.columnWidth)) : 0,
      contentH: cs ? Math.round(parseFloat(cs.height)) : 0,
      // How far the chapter heading sits below the top of the screen. The first
      // thing a reader sees when opening a chapter should not be 60px of
      // nothing — that is a book margin, and there is no book here.
      h1Top: (() => {
        const h = root ? root.querySelector('h1') : null;
        if (!h) return -1;
        return Math.round(h.getBoundingClientRect().top - sp.top);
      })(),
      textLeft: fr ? Math.round(fr.left - sp.left) : -1,
    };
  });
  const pct = (a, b) => `${Math.round((a / b) * 100)}%`;
  check(
    'the page spans the full viewport width',
    geo.w >= geo.vw - 2,
    `sheet=${geo.w} viewport=${geo.vw} (${pct(geo.w, geo.vw)})`,
  );
  check(
    'the page spans the full viewport height',
    geo.h >= geo.vh * 0.92,
    `sheet=${geo.h} viewport=${geo.vh} (${pct(geo.h, geo.vh)})`,
  );
  check(
    'the page never overflows the viewport',
    geo.left >= -1 && geo.top >= -1 && geo.left + geo.w <= geo.vw + 1 && geo.top + geo.h <= geo.vh + 1,
    `box=${geo.left},${geo.top} ${geo.w}x${geo.h}`,
  );
  check(
    'the text column is nearly the full width',
    geo.contentW >= geo.vw * 0.82,
    `column=${geo.contentW} viewport=${geo.vw} (${pct(geo.contentW, geo.vw)})`,
  );
  // The page-turn band sits on the outer edge. If the text starts inside it,
  // tapping a word at the margin turns the page instead of opening the card.
  check(
    'text starts clear of the page-turn edge band',
    geo.textLeft >= 16,
    `textLeft=${geo.textLeft}px`,
  );
  check(
    'the chapter heading sits near the top of the sheet',
    geo.h1Top >= 0 && geo.h1Top <= 40,
    `h1Top=${geo.h1Top}px`,
  );

  // A sheet that spans the screen must not paint the book's furniture on it.
  // The page used to carry a "gutter" gradient down whichever side faced the
  // spine, which edge-to-edge reads as a grey smear along one side of the text.
  // Sampled from a real screenshot because the smudge is a rendering result
  // (::after + gradients), not something a computed style would reveal.
  const shotPath = `${SHOTS}/m0-edges.png`;
  await page.screenshot({ path: shotPath });
  const edges = await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + b64;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const y = Math.round(img.height / 2);
    const at = (x) => {
      const d = g.getImageData(x, y, 1, 1).data;
      return (d[0] + d[1] + d[2]) / 3;
    };
    const scale = img.width / window.innerWidth;
    // Sample *inside the margin*, not 30px in: the text column starts at the
    // margin, so a fixed 30px offset can land on a glyph and read as a smudge.
    const pad = Math.max(2, Math.round(10 * scale));
    return {
      leftEdge: +at(1).toFixed(1),
      leftInner: +at(pad).toFixed(1),
      rightInner: +at(img.width - pad).toFixed(1),
      rightEdge: +at(img.width - 2).toFixed(1),
    };
  }, fs.readFileSync(shotPath).toString('base64'));
  const spreadOf = Math.max(
    Math.abs(edges.leftEdge - edges.leftInner),
    Math.abs(edges.rightEdge - edges.rightInner),
  );
  check(
    'the full-screen sheet has no gutter shading at either edge',
    spreadOf <= 4,
    `left ${edges.leftEdge}/${edges.leftInner} right ${edges.rightEdge}/${edges.rightInner}`,
  );

  // ----------------------------------- T1b the chrome stays mounted while hidden
  // Mounting/unmounting the bars is what made the whole page flash on Android
  // WebView (layer tree churn). The bars must always be in the DOM, merely
  // hidden, so opening the chrome is an opacity change and nothing else.
  // visibility must stay 'visible' too: flipping it forces a style/paint pass
  // that shows as another page-wide flicker.
  const chromeMounted = await page.evaluate(() => {
    const bars = [...document.querySelectorAll('.reader-chrome')];
    return {
      count: bars.length,
      allHidden: bars.every(
        (b) => b.classList.contains('chrome-hidden') && getComputedStyle(b).visibility === 'visible',
      ),
      tapHighlight: getComputedStyle(document.documentElement).webkitTapHighlightColor,
    };
  });
  check(
    'the touch chrome stays mounted (hidden) while closed',
    chromeMounted.count >= 2 && chromeMounted.allHidden,
    JSON.stringify(chromeMounted),
  );
  check(
    'the WebView tap highlight is disabled document-wide',
    chromeMounted.tapHighlight === 'rgba(0, 0, 0, 0)',
    chromeMounted.tapHighlight,
  );

  // The app theme is a document-wide attribute set before React renders.
  const themeAtBoot = await page.evaluate(() => ({
    attr: document.documentElement.dataset.appTheme,
    body: getComputedStyle(document.body).backgroundColor,
  }));
  check(
    'the app boots with a theme attribute on <html>',
    typeof themeAtBoot.attr === 'string' && themeAtBoot.attr.length > 0,
    JSON.stringify(themeAtBoot),
  );

  // ---------------------------------------------------------------- T1 overflow
  const ovf = await page.evaluate(() => ({
    docScroll: document.documentElement.scrollWidth,
    docClient: document.documentElement.clientWidth,
    bodyScroll: document.body.scrollWidth,
    innerW: window.innerWidth,
  }));
  check(
    'no horizontal overflow at 390px',
    ovf.docScroll <= ovf.innerW + 1 && ovf.bodyScroll <= ovf.innerW + 1,
    JSON.stringify(ovf),
  );

  // ------------------------------------------------------- T2 tap zones
  // Tap-only reader: a tap looks a word up or toggles the chrome — it NEVER
  // turns a page (the old thirds split meant a slightly mis-aimed tap skipped
  // a page). Page turns are horizontal swipes, pinned in T5.
  const midX = PHONE.width / 2;
  const midY = spread ? (spread.top + spread.bottom) / 2 : PHONE.height / 2;

  const pageNumText = () =>
    page.evaluate(() => {
      const el = document.querySelector('.page-num');
      return el ? el.textContent.trim() : '';
    });
  const dismissCard = async () => {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  };

  // A blank tap in the middle third opens the chrome.
  let openedAt = null;
  for (const x of [midX - 50, midX, midX + 50]) {
    for (const y of [midY, 8, PHONE.height - 8]) {
      await page.touchscreen.tap(x, y);
      await page.waitForTimeout(340);
      if ((await page.locator('.dict-card').count()) > 0) {
        await dismissCard();
        continue;
      }
      if ((await page.locator('.reader-chrome:not(.chrome-hidden)').count()) > 0) {
        openedAt = { x, y };
        break;
      }
    }
    if (openedAt) break;
  }
  check(
    'a blank tap in the middle third reveals the chrome',
    !!openedAt,
    openedAt ? `at ${Math.round(openedAt.x)},${Math.round(openedAt.y)}` : 'no tap opened the chrome',
  );

  // The anti-flicker rule: no backdrop-filter on the phone chrome (its mount
  // used to flash the whole page on Android WebView).
  const noBlur = await page.evaluate(() => {
    const bar = document.querySelector('.reader-chrome');
    return bar ? getComputedStyle(bar).backdropFilter === 'none' : null;
  });
  check('the phone chrome drops backdrop-filter (flash fix)', noBlur === true, `backdropFilter none=${noBlur}`);

  // Edge taps no longer turn pages: the page number must stay put and the tap
  // must toggle the chrome instead.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  async function tapEdgeNoTurn(dir) {
    const before = await pageNumText();
    const xs =
      dir > 0
        ? [PHONE.width - 6, PHONE.width - 24, Math.round(PHONE.width * 0.86)]
        : [6, 24, Math.round(PHONE.width * 0.14)];
    let chromeOpened = false;
    for (const x of xs) {
      for (const y of [midY, 8, PHONE.height - 8]) {
        await page.touchscreen.tap(x, y);
        await page.waitForTimeout(360);
        if ((await page.locator('.dict-card').count()) > 0) {
          await dismissCard();
          continue;
        }
        if ((await pageNumText()) !== before) return { moved: true, chrome: false, at: { x, y } };
        if ((await page.locator('.reader-chrome:not(.chrome-hidden)').count()) > 0) {
          chromeOpened = true;
          break;
        }
      }
      if (chromeOpened) break;
    }
    return { moved: false, chrome: chromeOpened, at: null };
  }
  const edgeFwd = await tapEdgeNoTurn(1);
  check('a tap at the right edge no longer turns the page', !edgeFwd.moved, JSON.stringify(edgeFwd));
  check('a tap at the right edge reveals the chrome', edgeFwd.chrome, JSON.stringify(edgeFwd));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  const edgeBack = await tapEdgeNoTurn(-1);
  check('a tap at the left edge no longer turns the page', !edgeBack.moved, JSON.stringify(edgeBack));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);

  // -------------------------------- T3 chrome buttons stay inside
  // Make sure the chrome is open (T2 left it closed) with a middle tap.
  let reopened = false;
  for (const x of [midX - 50, midX, midX + 50]) {
    for (const y of [midY, 8]) {
      await page.touchscreen.tap(x, y);
      await page.waitForTimeout(340);
      if ((await page.locator('.dict-card').count()) > 0) {
        await dismissCard();
        continue;
      }
      if ((await page.locator('.reader-chrome:not(.chrome-hidden)').count()) > 0) {
        reopened = true;
        break;
      }
    }
    if (reopened) break;
  }
  check('the middle-third tap re-opens the chrome', reopened, '');

  const chromeOverflow = await page.evaluate(() => {
    const bars = Array.from(document.querySelectorAll('.reader-chrome'));
    const bad = [];
    let seen = 0;
    for (const bar of bars) {
      for (const el of Array.from(bar.querySelectorAll('button'))) {
        const r = el.getBoundingClientRect();
        if (r.width === 0) continue;
        seen++;
        if (r.right > window.innerWidth + 1 || r.left < -1) {
          bad.push({ text: (el.textContent || '').trim().slice(0, 10), left: Math.round(r.left), right: Math.round(r.right) });
        }
      }
    }
    return { bad, seen, bars: bars.length };
  });
  check(
    'every chrome button sits inside the viewport',
    chromeOverflow.bad.length === 0,
    `bars=${chromeOverflow.bars} buttons=${chromeOverflow.seen} ${JSON.stringify(chromeOverflow.bad).slice(0, 180)}`,
  );
  await page.screenshot({ path: `${SHOTS}/m1-chrome.png` });

  // close the chrome again so it does not cover the word we tap next
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);

  // ------------------------------------------------------- T4 tap a word -> card
  const wordRect = (word) =>
    page.evaluate((w) => {
      const root = document.querySelector('.reader-content');
      if (!root) return null;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walker.nextNode())) {
        const i = (n.textContent || '').indexOf(w);
        if (i < 0) continue;
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + w.length);
        const b = r.getBoundingClientRect();
        if (b.width > 0 && b.top > 0 && b.bottom < window.innerHeight && b.left > 0 && b.right < window.innerWidth) {
          return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
        }
      }
      return null;
    }, word);

  const harbour = await wordRect('harbour');
  check('found a word to tap', !!harbour, JSON.stringify(harbour));
  if (harbour) {
    await page.touchscreen.tap(harbour.x, harbour.y);
    await page.waitForTimeout(600);
    const card = await page.evaluate(() => {
      const el = document.querySelector('.dict-card');
      return el ? (el.querySelector('.dict-word')?.textContent || '') : null;
    });
    check('tap on a word opens the dictionary card', !!card && /harbour/i.test(card), String(card));
    await page.screenshot({ path: `${SHOTS}/m2-word-tap.png` });
    // Dismiss whatever the tap left open. An open card or chrome bar sits over
    // the page and would swallow the swipe's touchstart — real behaviour, but not
    // what the next assertion is about.
    for (let i = 0; i < 4; i++) {
      const cards = await page.locator('.dict-card').count();
      const bars = await page.locator('.reader-chrome:not(.chrome-hidden)').count();
      if (cards === 0 && bars === 0) break;
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
    }
    check('overlays dismissed before the swipe', (await page.locator('.dict-card').count()) === 0, '');
  }

  // --------------------------------------------- T5 swipe left -> next page
  const cdp = await ctx.newCDPSession(page);
  async function swipe(x1, y1, x2, y2, steps = 12) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x1, y: y1 }] });
    for (let i = 1; i <= steps; i++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x1 + ((x2 - x1) * i) / steps, y: y1 + ((y2 - y1) * i) / steps }],
      });
      await new Promise((r) => setTimeout(r, 16));
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }

  const before = await pageNum();
  await swipe(PHONE.width - 60, midY, 70, midY);
  await page.waitForTimeout(500);
  const after = await pageNum();
  check('swipe left turns to the next page', toInt(after) > toInt(before) || after.split('|')[0] !== before.split('|')[0], `${before} -> ${after}`);
  await page.screenshot({ path: `${SHOTS}/m3-swipe.png` });

  // ---------------------------------- T6 selection appears without any mouseup
  const selInfo = await page.evaluate(() => {
    const root = document.querySelector('.reader-content');
    if (!root) return null;
    // The app turns the selection flag on for the lifetime of a word
    // selection (user-select:none would make Blink drop it entirely).
    root.classList.add('allow-sel');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const w = 'keeper';
      const i = (n.textContent || '').indexOf(w);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + w.length);
      const b = r.getBoundingClientRect();
      if (b.width <= 0) continue;
      // Drop any existing card, then make the selection the way a long press
      // does — a range plus a selectionchange, and deliberately no mouseup.
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
      return { text: sel.toString(), left: b.left, top: b.top };
    }
    return null;
  });
  await page.waitForTimeout(400);
  const toolbar = await page.locator('.sel-toolbar').count();
  check(
    'a selection (no mouseup) shows the selection toolbar',
    !!selInfo && toolbar === 1,
    `sel=${JSON.stringify(selInfo && selInfo.text)} toolbar=${toolbar}`,
  );
  await page.screenshot({ path: `${SHOTS}/m4-selection.png` });

  // --------------------- T6b a long-press selects ONE word, never the page
  // The WebView's own long-press inside a CSS-column layout can select the
  // whole content box, which paints a translucent overlay across the entire
  // page ("整面变暗"). The reader must own the gesture: 450ms -> a single word
  // range -> the selection toolbar, with native selection disabled.
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  const lpWord = await wordRect('keeper');
  if (lpWord) {
    await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y) || document.querySelector('.reader-stage');
      const t = new Touch({ identifier: 9, target: el, clientX: x, clientY: y });
      el.dispatchEvent(new TouchEvent('touchstart', { touches: [t], changedTouches: [t], bubbles: true, cancelable: true }));
    }, lpWord);
    await page.waitForTimeout(750);
    const lp = await page.evaluate(() => ({
      text: (window.getSelection()?.toString() || '').trim(),
      toolbar: document.querySelectorAll('.sel-toolbar').length,
      handles: [...document.querySelectorAll('.sel-handle')].map((el) => {
        const r = el.getBoundingClientRect();
        return { left: Math.round(r.left), top: Math.round(r.top), inVp: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth };
      }),
    }));
    await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y) || document.querySelector('.reader-stage');
      el.dispatchEvent(new TouchEvent('touchend', { touches: [], changedTouches: [], bubbles: true, cancelable: true }));
      window.getSelection()?.removeAllRanges();
      document.querySelector('.reader-content')?.classList.remove('allow-sel');
    }, lpWord);
    // No Escape here: dropping the selection already schedules the toolbar's
    // dismissal (debounced selectionchange), and a second Escape would fall
    // through the keydown ladder and EXIT the reader.
    await page.waitForTimeout(400);
    check(
      'a long-press selects the single word and shows the toolbar',
      lp.text === 'keeper' && lp.toolbar === 1,
      JSON.stringify(lp),
    );
    check(
      'two drag handles hang at the selection edges',
      lp.handles.length === 2 && lp.handles.every((h) => h.inVp) && lp.handles[0].left < lp.handles[1].left,
      JSON.stringify(lp.handles),
    );
  } else {
    check('a long-press selects the single word and shows the toolbar', false, 'no word rect for keeper');
  }

  // ------------------------------------- T7 an open overlay must not eat a swipe
  // The word card floats over the page, so a touch that starts on it never
  // reaches the stage's listeners. Looking a word up and then wanting to turn
  // the page is the most common sequence in this reader — the card is exactly
  // where the thumb already is.
  // NOTE: only Escape when something is actually open. A bare Escape with no
  // overlays falls through the keydown ladder and EXITS the reader.
  for (let i = 0; i < 3; i++) {
    if ((await page.locator('.dict-card, .sel-toolbar, .reader-chrome:not(.chrome-hidden)').count()) === 0) break;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
  }
  const beforeCard = await pageNum();
  const wordForCard = await wordRect('keeper');
  if (wordForCard) {
    await page.touchscreen.tap(wordForCard.x, wordForCard.y);
    await page.waitForTimeout(600);
    const cardBox = await box('.dict-card');
    check('word card opened for the swipe test', !!cardBox, cardBox ? `${Math.round(cardBox.width)}x${Math.round(cardBox.height)}` : 'none');
    if (cardBox) {
      // Start the drag on the card's word line (top-left, clear of the ×
      // button in the corner) and pull left. A drag that starts on a button is
      // a button press by design; the swipe must work from the card body.
      const sx = cardBox.left + 24;
      const sy = cardBox.top + 20;
      await swipe(sx, sy, sx - 220, sy);
      await page.waitForTimeout(500);
      const afterCard = await pageNum();
      const cardsLeft = await page.locator('.dict-card').count();
      check(
        'a swipe that starts on the word card still turns the page',
        toInt(afterCard) > toInt(beforeCard) && cardsLeft === 0,
        `${beforeCard} -> ${afterCard} cards=${cardsLeft}`,
      );
    }
  } else {
    check('word card opened for the swipe test', false, 'no visible word to tap');
  }

  // ------------------------ T7b a tap outside the word card dismisses it
  // The card is a floating layer over the text: a tap anywhere outside it must
  // close it (a tap inside it belongs to the card and must leave it open).
  for (let i = 0; i < 3; i++) {
    if ((await page.locator('.dict-card, .sel-toolbar, .reader-chrome:not(.chrome-hidden)').count()) === 0) break;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
  }
  const wordForDismiss = (await wordRect('keeper')) || (await wordRect('harbour'));
  if (wordForDismiss) {
    await page.touchscreen.tap(wordForDismiss.x, wordForDismiss.y);
    await page.waitForTimeout(600);
    check('word card opens for the outside-tap test', (await page.locator('.dict-card').count()) === 1, '');

    // A tap inside the card body (not a button) keeps it open.
    const cardNow = await box('.dict-card');
    if (cardNow) {
      await page.touchscreen.tap(cardNow.left + cardNow.width / 2, cardNow.top + cardNow.height - 6);
      await page.waitForTimeout(400);
      check('a tap inside the card keeps it open', (await page.locator('.dict-card').count()) === 1, '');
    }

    // A tap in the bottom-right corner — outside the card — dismisses it.
    const pageBeforeOutside = await pageNum();
    const outside = { x: Math.round(PHONE.width - 18), y: Math.round(PHONE.height - 22) };
    await page.touchscreen.tap(outside.x, outside.y);
    await page.waitForTimeout(500);
    const cardsLeftAfterOutside = await page.locator('.dict-card').count();
    const pageAfterOutside = await pageNum();
    check(
      'a tap outside the word card dismisses it',
      cardsLeftAfterOutside === 0,
      `cards=${cardsLeftAfterOutside} at ${outside.x},${outside.y}`,
    );
    check(
      'the dismissing tap does not turn the page',
      pageAfterOutside === pageBeforeOutside,
      `${pageBeforeOutside} -> ${pageAfterOutside}`,
    );
  } else {
    check('word card opens for the outside-tap test', false, 'no visible word to tap');
  }

  // -------------------------------- T8 a shorter viewport keeps things inside it
  // Rotation, the address bar sliding away and a soft keyboard all arrive as a
  // viewport height change. The page must re-fit and an open card must stay
  // reachable instead of hanging off the bottom edge.
  for (let i = 0; i < 3; i++) {
    if ((await page.locator('.sel-toolbar').count()) === 0) break;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  }
  // A real click clears the browser's selection before the click handler runs;
  // a synthetic tap does not, and a live selection makes every tap a no-op
  // (see onStageClick). Clear it so this measures the viewport, not the residue.
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await page.waitForTimeout(150);
  const shortWord = await wordRect('harbour');
  if (shortWord) {
    await page.touchscreen.tap(shortWord.x, shortWord.y);
    await page.waitForTimeout(700);
    const hadCard = await page.locator('.dict-card').count();
    check('word card opened before shrinking the viewport', hadCard === 1, `cards=${hadCard}`);
    await page.setViewportSize({ width: 390, height: 560 });
    await page.waitForTimeout(700);
    const shrunk = await page.evaluate(() => {
      const sp = document.querySelector('.reader-spread').getBoundingClientRect();
      const card = document.querySelector('.dict-card');
      const c = card ? card.getBoundingClientRect() : null;
      return {
        vh: window.innerHeight,
        sheetH: Math.round(sp.height),
        card: c ? { top: Math.round(c.top), bottom: Math.round(c.bottom), h: Math.round(c.height) } : null,
      };
    });
    check(
      'a shorter viewport re-fits the page',
      Math.abs(shrunk.sheetH - shrunk.vh) <= 2,
      `sheet=${shrunk.sheetH} viewport=${shrunk.vh}`,
    );
    check(
      'an open card stays inside the shorter viewport',
      !shrunk.card || (shrunk.card.bottom <= shrunk.vh + 1 && shrunk.card.top >= -1 && shrunk.card.h > 0),
      `cards=${hadCard} ${JSON.stringify(shrunk.card)}`,
    );
    await page.setViewportSize({ width: PHONE.width, height: PHONE.height });
    await page.waitForTimeout(500);
  }

  // ------------------------------------------- T9 Aa sheet: the font picker
  // The reading font row: 默认 plus the downloadable catalogue. Tapping an
  // undownloaded entry downloads it (mock stores it) and applies it at once;
  // the @font-face rule and the content's family must both reflect that.
  for (let i = 0; i < 4; i++) {
    if ((await page.locator('.dict-card, .sel-toolbar, .reader-chrome:not(.chrome-hidden), .sheet-mask').count()) === 0) break;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  }
  let settingsChrome = false;
  for (const x of [midX - 50, midX, midX + 50]) {
    for (const y of [midY, 8, PHONE.height - 8]) {
      await page.touchscreen.tap(x, y);
      await page.waitForTimeout(340);
      if ((await page.locator('.dict-card').count()) > 0) {
        await dismissCard();
        continue;
      }
      if ((await page.locator('.reader-chrome:not(.chrome-hidden)').count()) > 0) {
        settingsChrome = true;
        break;
      }
    }
    if (settingsChrome) break;
  }
  check('the chrome opens for the settings test', settingsChrome, '');
  await page.locator('.m-tab', { hasText: '设置' }).tap();
  await page.waitForSelector('.rd-sheet');
  const fontChips = await page.evaluate(() =>
    [...document.querySelectorAll('.rd-font')].map((el) => el.textContent.trim()),
  );
  check(
    'the Aa sheet lists 默认 plus the catalogue fonts',
    fontChips.length >= 3 && fontChips[0] === '默认' && fontChips.some((t) => t.includes('思源宋体')),
    JSON.stringify(fontChips),
  );
  await page.screenshot({ path: `${SHOTS}/m1b-aa-fonts.png` });
  await page.locator('.rd-font', { hasText: '思源宋体' }).tap();
  await page.waitForTimeout(700);
  const fontApplied = await page.evaluate(() => ({
    chips: [...document.querySelectorAll('.rd-font')].map((el) => el.textContent.trim()),
    content: getComputedStyle(document.querySelector('.reader-content')).fontFamily,
    faceInjected: !!document.getElementById('rd-custom-font-face'),
  }));
  check(
    'tapping an undownloaded font downloads then applies it',
    fontApplied.chips.some((t) => t.startsWith('思源宋体') && !t.includes('↓')) &&
      /EpubBookFont/.test(fontApplied.content) &&
      fontApplied.faceInjected,
    JSON.stringify(fontApplied),
  );
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);

  // ------------------------------ T10 the Me settings page shares reading prefs
  // Leave the reader, open Me, then Settings. The page must expose the same
  // controls as the Aa sheet (font catalogue, paged/scroll, themes) plus the
  // EPUB-font override switch, and it must persist into the very keys the
  // reader reads on mount.
  await page.locator('.m-top .chrome-icon').first().tap();
  await page.waitForTimeout(500);
  await page.locator('.tabbar .tabbar-item[href="/me"]').tap();
  await page.waitForTimeout(350);
  const meRows = await page.evaluate(() =>
    [...document.querySelectorAll('.me-row')].map((a) => a.getAttribute('href')),
  );
  check('the Me page links the settings page', meRows.includes('/settings'), JSON.stringify(meRows));

  await page.locator('.me-row[href="/settings"]').tap();
  await page.waitForTimeout(350);
  const settingsUi = await page.evaluate(() => ({
    back: !!document.querySelector('.sub-back'),
    title: document.querySelector('.sub-head h1')?.textContent,
    groups: [...document.querySelectorAll('.st-grp-title')].map((g) => g.textContent.trim()),
    // 字体收成一行摘要（0.4 重排）：页面上不应再有 chip，点开才在浮层里选
    fontRow: [...document.querySelectorAll('.st-row')]
      .map((r) => r.textContent.trim())
      .find((t) => t.startsWith('阅读字体')),
    chipsOnPage: document.querySelectorAll('.rd-font').length,
    seg: [...document.querySelectorAll('.rd-seg button')].map((b) => b.textContent),
    switch: !!document.querySelector('.rd-switch'),
  }));
  check(
    'the settings page is grouped, has a font row, mode segment and override switch',
    settingsUi.back &&
      settingsUi.title === '设置' &&
      settingsUi.groups.join() === '外观,阅读,AI,诊断' &&
      !!settingsUi.fontRow &&
      settingsUi.chipsOnPage === 0 &&
      settingsUi.seg.join().includes('翻页') &&
      settingsUi.switch,
    JSON.stringify(settingsUi),
  );
  // 字体目录搬进浮层：点「阅读字体」打开，chip 在浮层里
  await page.locator('.st-row', { hasText: '阅读字体' }).tap();
  await page.waitForTimeout(300);
  const fontSheetUi = await page.evaluate(() => ({
    sheet: !!document.querySelector('.font-sheet'),
    chips: document.querySelectorAll('.font-sheet .rd-font').length,
  }));
  check(
    'the font catalogue lives in a sheet',
    fontSheetUi.sheet && fontSheetUi.chips >= 3,
    JSON.stringify(fontSheetUi),
  );
  await page.locator('.font-sheet .sheet-item.cancel').tap();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${SHOTS}/m3a-settings.png` });
  // Toggling the override off must persist to the reader's key. Targeted by
  // label: the settings page also carries the diagnostic-log switch, and a bare
  // `.rd-switch` now matches two elements.
  await page.locator('.rd-switch[aria-label="覆盖书籍字体"]').tap();
  await page.waitForTimeout(200);
  const overrideOff = await page.evaluate(() => localStorage.getItem('epubmaker.readFontOverride'));
  check('the override switch persists to the reader key', overrideOff === '0', `value=${overrideOff}`);
  await page.locator('.rd-switch[aria-label="覆盖书籍字体"]').tap(); // back on (default)

  // -------------------------------- T10b the theme picker re-themes the app
  // Five themes, document-wide: picking one must flip the <html> attribute,
  // persist, and drive both the app surfaces (body background) and the reader
  // paper variable — not just one page.
  const themeLabels = await page.evaluate(() =>
    [...document.querySelectorAll('.st-th')].map((el) => el.textContent.trim()),
  );
  check(
    'the settings page offers five app themes',
    themeLabels.length === 5,
    JSON.stringify(themeLabels),
  );
  const expectBody = {
    亮白: 'rgb(246, 247, 249)',
    纸白: 'rgb(243, 236, 221)',
    护眼: 'rgb(207, 230, 210)',
    暗黑: 'rgb(18, 20, 23)',
    墨蓝: 'rgb(16, 21, 31)',
  };
  const expectPaper = {
    亮白: '#ffffff',
    纸白: '#f9f3e4',
    护眼: '#d9ecd9',
    暗黑: '#16181d',
    墨蓝: '#151c2b',
  };
  const themeAttr = { 亮白: 'light', 纸白: 'sepia', 护眼: 'green', 暗黑: 'dark', 墨蓝: 'midnight' };
  for (const label of ['纸白', '暗黑', '墨蓝', '护眼', '亮白']) {
    await page.locator('.st-th', { hasText: label }).tap();
    await page.waitForTimeout(220);
    const st = await page.evaluate(() => ({
      attr: document.documentElement.dataset.appTheme,
      body: getComputedStyle(document.body).backgroundColor,
      paper: getComputedStyle(document.documentElement).getPropertyValue('--rd-paper').trim(),
      stored: localStorage.getItem('epubmaker.appTheme'),
    }));
    check(
      `choosing ${label} re-themes the whole app`,
      st.attr === themeAttr[label] &&
        st.stored === themeAttr[label] &&
        st.body === expectBody[label] &&
        st.paper === expectPaper[label],
      `want ${themeAttr[label]}/${expectBody[label]}/${expectPaper[label]} got ${JSON.stringify(st)}`,
    );
  }
  await page.screenshot({ path: `${SHOTS}/m3c-theme-light.png` });

  // ----------------------------------- T10c secondary pages drop the tab bar
  // The bottom bar belongs to the three top-level destinations only; a stacked
  // page carries its own back header and must give the content the full height.
  const secPage = await page.evaluate(() => ({
    path: location.pathname,
    tabs: document.querySelectorAll('.tabbar').length,
    withTabs: !!document.querySelector('main.with-tabs'),
    subTop: document.querySelector('.sub-head')?.getBoundingClientRect().top,
  }));
  check(
    'the settings page hides the tab bar',
    secPage.path === '/settings' && secPage.tabs === 0 && !secPage.withTabs,
    JSON.stringify(secPage),
  );
  check(
    'the sub header sits flush with the viewport top',
    typeof secPage.subTop === 'number' && Math.abs(secPage.subTop) <= 2,
    `top=${secPage.subTop}`,
  );

  // ------------------------------------- T11 sub pages get a back-capable header
  await page.locator('.sub-back').tap(); // /settings -> /me (no tab bar here)
  await page.waitForTimeout(300);
  await page.locator('.me-row[href="/bookmarks"]').tap();
  try {
    await page.waitForSelector('.sub-head', { timeout: 4000 });
  } catch {
    console.log(
      '[T11 debug]',
      JSON.stringify(
        await page.evaluate(() => ({
          path: location.pathname,
          back: !!document.querySelector('.sub-back'),
          h1: document.querySelector('h1') && document.querySelector('h1').textContent,
          rows: [...document.querySelectorAll('.me-row')].map((a) => a.getAttribute('href')),
          main: (document.querySelector('main') || document.body).innerHTML.slice(0, 400),
        })),
      ),
    );
    throw new Error('sub-head missing after navigating to /bookmarks');
  }
  const subUi = await page.evaluate(() => ({
    back: !!document.querySelector('.sub-back'),
    title: document.querySelector('.sub-head h1')?.textContent,
    path: location.pathname,
  }));
  check('the bookmarks page shows a back header with its title', subUi.back && subUi.title === '书签', JSON.stringify(subUi));
  await page.screenshot({ path: `${SHOTS}/m3b-sub-back.png` });

  // -------------------------------------- T11b the dictionary row imports
  // The row opens a sheet: the online download (one blocking backend call)
  // and the local csv import. The happy path here is the download — the
  // mock answers immediately and the toast must confirm the install.
  await page.locator('.sub-back').tap(); // /bookmarks -> /me
  await page.waitForTimeout(300);
  const dictRow = await page.evaluate(() => {
    const el = [...document.querySelectorAll('button.me-row')].find((r) =>
      r.textContent.includes('查词词库'),
    );
    return el ? { text: el.textContent.trim(), disabled: el.disabled } : null;
  });
  check('the Me page offers the dictionary row', !!dictRow && !dictRow.disabled, JSON.stringify(dictRow));
  await page.locator('button.me-row', { hasText: '查词词库' }).tap();
  await page.waitForSelector('.dict-sheet', { timeout: 4000 });
  const dictSheet = await page.evaluate(() => ({
    state: document.querySelector('.dict-state-text')?.textContent.trim() || '',
    labels: [...document.querySelectorAll('.dict-label')].map((el) => el.textContent.trim()),
    items: [...document.querySelectorAll('.dict-item')].map((el) => el.textContent.trim()),
  }));
  check(
    'the dictionary sheet shows its state, the online download and the local import',
    dictSheet.state.length > 0 &&
      dictSheet.labels.join('/') === '在线下载/从本地导入' &&
      dictSheet.items.some((t) => t.includes('ECDICT CSV')),
    JSON.stringify(dictSheet),
  );
  await page.locator('.dict-item', { hasText: 'ECDICT 精简词库' }).tap();
  await page.waitForSelector('.toast', { timeout: 5000 });
  const dictToast = await page.evaluate(() => document.querySelector('.toast')?.textContent || '');
  check('the online download completes with a toast', dictToast.includes('词库安装完成'), dictToast);

  /* ===================== T12-T15 word-hit precision, CJK selection,
     handle-drag toolbar, notebook detour lock =====================
  Re-enter the reader and walk to the chapter end, where the fixture keeps the
  accented (café) and Chinese paragraphs. All of these run away from the older
  tests so none of the navigation here shifts their page state. */
  await page.goto(`${base}/books/${FX.book.id}/read/${FX.chapters[0].id}`);
  await page.waitForSelector('.reader-content');
  await page.waitForTimeout(800);

  // Hold-to-select helpers that mirror a real touch sequence.
  const touchAt = async (pt, type) => {
    await page.evaluate(
      ({ x, y, type }) => {
        const el = document.elementFromPoint(x, y) || document.querySelector('.reader-stage');
        const t = new Touch({ identifier: 7, target: el, clientX: x, clientY: y });
        const touches = type === 'touchend' ? [] : [t];
        const changed = type === 'touchend' ? [t] : [t];
        el.dispatchEvent(
          new TouchEvent(type, { touches, changedTouches: changed, bubbles: true, cancelable: true }),
        );
      },
      { ...pt, type },
    );
  };
  const wordRectAfter = async (needle) => {
    const chStart = await page.evaluate(() => (document.querySelector('.reader-content')?.textContent || '').slice(0, 60));
    for (let i = 0; i < 40; i++) {
      const r = await wordRect(needle);
      if (r) return r;
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(420);
      const now = await page.evaluate(() => (document.querySelector('.reader-content')?.textContent || '').slice(0, 60));
      if (now !== chStart) return null; // walked into the next chapter — not here
    }
    return null;
  };

  // ---------------------------------- T12 an accented word is looked up whole
  // é used to stop the latin word expansion: tapping café opened a card for
  // "caf". The whole word must reach the dictionary.
  const cafRect = await wordRectAfter('café');
  check('found the accented word near the chapter end', !!cafRect, JSON.stringify(cafRect));
  if (cafRect) {
    await page.touchscreen.tap(cafRect.x, cafRect.y);
    await page.waitForTimeout(600);
    const looked = await page.evaluate(() => document.querySelector('.dict-card .dict-word')?.textContent || '');
    check('an accented word is looked up whole', looked === 'café', looked);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
  }

  // ------------------------------ T13 Chinese: hold selects one character
  // A bare tap on Chinese must keep the page behaviour (no dictionary card —
  // there are no Chinese entries); a long press selects exactly one character
  // and raises the toolbar, so 划线 works on Chinese text too.
  const cjkAt = await page.evaluate(() => {
    const root = document.querySelector('.reader-content');
    if (!root) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const i = (n.textContent || '').indexOf('守塔人');
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i + 1); // 塔
      r.setEnd(n, i + 2);
      const b = r.getBoundingClientRect();
      if (b.width > 0 && b.top > 0 && b.bottom < window.innerHeight && b.left > 0 && b.right < window.innerWidth) {
        return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
      }
    }
    return null;
  });
  check('found a Chinese character on the page', !!cjkAt, JSON.stringify(cjkAt));
  if (cjkAt) {
    await touchAt(cjkAt, 'touchstart');
    await page.waitForTimeout(750);
    const held = await page.evaluate(() => ({
      text: (window.getSelection()?.toString() || '').trim(),
      toolbar: document.querySelectorAll('.sel-toolbar').length,
    }));
    check('a long press on a Chinese character selects it', held.text === '塔' && held.toolbar === 1, JSON.stringify(held));
    await touchAt(cjkAt, 'touchend');
    // Dismiss the way a reader does — a tap on the page margin. Calling
    // removeAllRanges() directly emptied the DOM selection but left the
    // reader's own lock (selLockRef) set, so the next long press was ignored
    // and T14 saw no toolbar at all.
    const vpNow = page.viewportSize();
    await page.touchscreen.tap(vpNow.width - 5, 420);
    await page.waitForTimeout(500);
    const dismissed = await page.evaluate(() => ({
      toolbar: document.querySelectorAll('.sel-toolbar').length,
      sel: (window.getSelection()?.toString() || '').trim(),
    }));
    check(
      'a tap on the margin dismisses the selection',
      dismissed.toolbar === 0 && dismissed.sel === '',
      JSON.stringify(dismissed),
    );
    // The bare-tap half of this test runs after T14: a tap on the left of the
    // page turns back a page and would invalidate the café rect below.
  }

  // ------------------------- T14 dragging a handle keeps the toolbar up
  // The drag itself hides the toolbar (it would chase the thumb); on release
  // it must come back with the reshaped selection, or the reshaping is a dead
  // end and 查词/划线 can never be reached.
  // T13's margin tap toggles the reader chrome, and the bar sits over the top of
  // the page — right where café is. A raised bar swallows the long press, so
  // make sure it is down before pressing.
  const chromeUp = await page.evaluate(() => {
    const el = document.querySelector('.m-top');
    return el ? getComputedStyle(el).opacity === '1' : false;
  });
  if (chromeUp) {
    const vp2 = page.viewportSize();
    await page.touchscreen.tap(vp2.width - 5, 420);
    await page.waitForTimeout(450);
  }
  // T13 has moved the reader on (its long press can page), so re-resolve the
  // word here rather than trusting a rect captured before it.
  const cafeNow = cafRect ? (await wordRect('café')) || (await wordRectAfter('café')) : null;
  if (cafeNow) {
    const byAt = await page.evaluate(() => {
      const root = document.querySelector('.reader-content');
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walker.nextNode())) {
        const text = n.textContent || '';
        const i = text.indexOf('café');
        if (i < 0) continue;
        const j = text.indexOf('by', i);
        if (j < 0) continue;
        const r = document.createRange();
        r.setStart(n, j);
        r.setEnd(n, j + 2);
        const b = r.getBoundingClientRect();
        if (b.width > 0 && b.top > 0 && b.bottom < window.innerHeight) return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
        return null;
      }
      return null;
    });
    await touchAt(cafeNow, 'touchstart');
    await page.waitForTimeout(700);
    const startSel = await page.evaluate(() => (window.getSelection()?.toString() || '').trim());
    const endHandle = await box('.sel-handle.end');
    if (endHandle && byAt) {
      const hx = endHandle.left + 7;
      const hy = endHandle.top + 7;
      await touchAt({ x: hx, y: hy }, 'touchstart'); // on the handle itself
      for (let i = 1; i <= 6; i++) {
        await touchAt({ x: hx + ((byAt.x - hx) * i) / 6, y: hy + ((byAt.y + 22 - hy) * i) / 6 }, 'touchmove');
        await page.waitForTimeout(30);
      }
      // Mid-drag: the menu must stay on screen. Hiding it while the finger
      // moves made it look like the toolbar was gone for good.
      const midDrag = await page.evaluate(() => ({
        toolbar: document.querySelectorAll('.sel-toolbar').length,
        sel: (window.getSelection()?.toString() || '').trim(),
      }));
      check(
        'the toolbar stays up while a handle is dragged',
        midDrag.toolbar === 1,
        JSON.stringify({ toolbar: midDrag.toolbar, sel: midDrag.sel.slice(0, 40) }),
      );
      await touchAt({ x: byAt.x, y: byAt.y + 22 }, 'touchend');
      await page.waitForTimeout(500);
      const dragged = await page.evaluate(() => ({
        text: (window.getSelection()?.toString() || '').trim(),
        toolbar: document.querySelectorAll('.sel-toolbar').length,
        handles: document.querySelectorAll('.sel-handle').length,
      }));
      check(
        'dragging the end handle extends the selection',
        dragged.text.startsWith('café') && dragged.text.length > startSel.length,
        `start="${startSel}" end="${dragged.text}"`,
      );
      check(
        'the toolbar returns after the drag (with the reshaped selection)',
        dragged.toolbar === 1 && dragged.handles === 2,
        JSON.stringify(dragged),
      );
      await page.screenshot({ path: `${SHOTS}/m5-handle-drag.png` });
    } else {
      check('dragging the end handle extends the selection', false, `handle=${!!endHandle} by=${!!byAt}`);
      check('the toolbar returns after the drag (with the reshaped selection)', false, 'drag never ran');
    }
    // Clean up before the CJK tap / detour tests. Note the reader re-asserts
    // a locked selection once after removeAllRanges, so the first Escape only
    // peels the toolbar — check where we ended up before leaving the reader.
    await page.evaluate(() => {
      window.getSelection()?.removeAllRanges();
      document.querySelector('.reader-content')?.classList.remove('allow-sel');
    });
    await page.waitForTimeout(350);
  }

  // A bare tap on the Chinese character: whatever the tap does (page turn or
  // chrome), it must NOT open a lookup card. Runs after T14 because the tap
  // may turn the page back, invalidating the café rect.
  if (cjkAt) {
    await page.touchscreen.tap(cjkAt.x, cjkAt.y);
    await page.waitForTimeout(500);
    const noCard = await page.evaluate(() => document.querySelectorAll('.dict-card').length);
    check('a bare tap on Chinese opens no dictionary card', noCard === 0, `cards=${noCard}`);
    for (let i = 0; i < 3; i++) {
      if ((await page.locator('.reader-chrome:not(.chrome-hidden)').count()) === 0) break;
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
    }
  }

  // --------------------------- T15 the notebook jump locks page AND menu
  // Seeding a row at the chapter's late "café" occurrence: the jump must land
  // on the page that holds the word (the mark inside the viewport), keep the
  // word selected with the toolbar up, and show the detour banner.
  const anchorOffset = await page.evaluate(() => {
    const root = document.querySelector('.reader-content');
    return root ? (root.textContent || '').lastIndexOf('café') : -1;
  });
  check('computed a late anchor offset for the seeded word', anchorOffset > 0, `offset=${anchorOffset}`);
  await page.evaluate(
    ({ bookId, chapterId, offset }) => {
      window.__vocabSeed = [
        {
          id: 'v9',
          term: 'café',
          surface: 'café',
          bookId,
          chapterId,
          offset,
          context: '',
          status: 'new',
          lookups: 2,
          reviews: 0,
          lastReviewedAt: '',
          intervalDays: 0,
          ease: 0,
          dueAt: '',
          streak: 0,
          lapses: 0,
          createdAt: '',
          updatedAt: '',
          bookTitle: 'The Lantern Keeper',
          chapterTitle: 'The Lantern Keeper',
          phonetic: '',
          translation: 'n. 咖啡馆',
        },
      ];
    },
    { bookId: FX.book.id, chapterId: FX.chapters[0].id, offset: anchorOffset },
  );
  // Leave the reader for the vocab tab. Escape peels one layer at a time; the
  // selection lock can re-assert once, so loop until the tab bar is back.
  for (let i = 0; i < 5; i++) {
    if ((await page.locator('.tabbar').count()) > 0) break;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(450);
  }
  await page.waitForTimeout(300);
  await page.locator('.tabbar .tabbar-item[href="/vocab"]').tap();
  await page.waitForTimeout(600);
  const vocabRow = await page.evaluate(() => {
    const el = document.querySelector('.note-card-main');
    return el ? { text: el.textContent.slice(0, 30), disabled: el.disabled } : null;
  });
  check('the seeded word sits in the notebook', !!vocabRow && !vocabRow.disabled, JSON.stringify(vocabRow));

  // The row opens the word's own sheet, not the book: the tap asks "what was
  // this?", and leaving the notebook is a second, deliberate tap on 定位原文.
  await page.locator('.note-card-main').tap();
  await page.waitForSelector('.vocab-sheet', { timeout: 4000 });
  const sheet = await page.evaluate(() => {
    const links = [...document.querySelectorAll('.vocab-sheet-links .vocab-sheet-link')];
    return {
      path: location.pathname,
      word: (document.querySelector('.vocab-sheet-word') || {}).textContent || '',
      actions: links.map((b) => b.textContent.trim()),
      buttons: document.querySelectorAll('.vocab-sheet-links .btn').length,
    };
  });
  check(
    'a notebook row opens the word sheet, in place',
    sheet.path === '/vocab' && sheet.word === 'café' && sheet.actions.includes('定位原文'),
    JSON.stringify(sheet),
  );
  // The actions are footnotes now, not a button bar.
  check('the sheet\'s actions are text links', sheet.buttons === 0, JSON.stringify(sheet));
  // The seeded row had no sentence at all; the repair pass re-cut one from the
  // chapter on the way into the sheet, so the AI link has something to work with.
  check(
    'the AI link is there once the sentence has been recovered',
    sheet.actions.some((a) => a.includes('AI')),
    JSON.stringify(sheet.actions),
  );
  await page.locator('.vocab-sheet-links .vocab-sheet-link', { hasText: '定位原文' }).tap();
  await page.waitForSelector('.reader-content', { timeout: 5000 });
  await page.waitForTimeout(1100);
  const detour = await page.evaluate(() => {
    const mark = document.querySelector('mark.hl-vocab');
    const r = mark ? mark.getBoundingClientRect() : null;
    return {
      banner: document.querySelectorAll('.detour-bar').length,
      mark: !!mark,
      markOnScreen: !!r && r.top >= -2 && r.bottom <= window.innerHeight + 2,
      toolbar: document.querySelectorAll('.sel-toolbar').length,
      selText: (window.getSelection()?.toString() || '').trim(),
    };
  });
  check(
    'the notebook jump locks the page on the word, no popups',
    detour.banner === 1 && detour.mark && detour.markOnScreen && detour.toolbar === 0 && detour.selText === '',
    JSON.stringify(detour),
  );
  await page.screenshot({ path: `${SHOTS}/m6-detour-lock.png` });

  // --------------------------- T15b the preview visit is locked
  // Turning pages, the slider and the chapter buttons are all dead in preview:
  // a visit that drifts through the book is what clobbers the reading record.
  for (let i = 0; i < 3; i++) {
    if (!(await page.evaluate(() => !!window.getSelection()?.toString()))) break;
    await page.keyboard.press('Escape'); // peel the selection layer first
    await page.waitForTimeout(300);
  }
  const slideBefore = await page.evaluate(() => document.querySelector('.m-slider')?.value);
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(400);
  const slideAfter = await page.evaluate(() => document.querySelector('.m-slider')?.value);
  check('a preview visit cannot turn pages', slideBefore === slideAfter, `${slideBefore} -> ${slideAfter}`);
  const previewUi = await page.evaluate(() => {
    const bar = document.querySelector('.detour-bar');
    const btns = bar ? [...bar.querySelectorAll('.btn')] : [];
    const rects = btns.map((b) => b.getBoundingClientRect());
    const oneRow = rects.length === 3 && rects.every((r) => Math.abs(r.top - rects[0].top) < 2);
    const equal = rects.length === 3 && Math.abs(rects[0].width - rects[2].width) < 4;
    return {
      sliderDisabled: document.querySelector('.m-slider')?.disabled,
      buttons: btns.map((b) => b.textContent.trim()),
      oneRow,
      equal,
    };
  });
  check(
    'the preview toolbar is three equal buttons on one row',
    previewUi.sliderDisabled === true &&
      JSON.stringify(previewUi.buttons) === JSON.stringify(['返回', '跳到最后阅读', '从当前开始阅读']) &&
      previewUi.oneRow &&
      previewUi.equal,
    JSON.stringify(previewUi),
  );

  // --------------------------- T15c 从当前开始阅读 ends the visit and records it
  await page.locator('.detour-bar .btn', { hasText: '从当前开始阅读' }).tap();
  await page.waitForTimeout(900);
  const afterResume = await page.evaluate(async (bookId) => {
    const p = await window.go.app.Backend.GetProgress(bookId);
    return { banner: document.querySelectorAll('.detour-bar').length, progress: p };
  }, FX.book.id);
  check(
    '从当前开始阅读 ends the preview and records progress',
    afterResume.banner === 0 &&
      afterResume.progress &&
      afterResume.progress.chapterId === FX.chapters[0].id,
    JSON.stringify(afterResume),
  );

  // --------------------------- T15d annotation jump previews without touching progress
  // Seed a last-reading record at a known spot, then jump in from 划线: the
  // record must survive the visit, and 跳到最后阅读 must land back on it.
  for (let i = 0; i < 5; i++) {
    if ((await page.locator('.tabbar').count()) > 0) break;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  }
  await page.waitForTimeout(300);
  await page.evaluate(({ bookId, chapterId }) =>
    window.go.app.Backend.SaveProgress(bookId, chapterId, 500, 1),
  { bookId: FX.book.id, chapterId: FX.chapters[0].id });
  // Seed the annotation BEFORE entering the list page — it fetches on mount.
  await page.evaluate(({ bookId, chapterId, offset }) => {
    window.__annSeed = [
      {
        id: 'an1', bookId, bookTitle: 'The Lantern Keeper', chapterId, chapterTitle: 'The Lantern Keeper',
        text: 'café', note: '', color: 'yellow', startOffset: offset, endOffset: offset + 4, createdAt: '',
      },
    ];
  }, { bookId: FX.book.id, chapterId: FX.chapters[0].id, offset: anchorOffset });
  await page.locator('.tabbar .tabbar-item[href="/me"]').tap();
  await page.waitForTimeout(500);
  await page.locator('.me-row[href="/annotations"]').tap();
  await page.waitForTimeout(500);
  await page.locator('.note-card-main').tap();
  await page.waitForSelector('.reader-content', { timeout: 5000 });
  await page.waitForTimeout(1100);
  const annPreview = await page.evaluate(async (bookId) => {
    const p = await window.go.app.Backend.GetProgress(bookId);
    return {
      banner: document.querySelectorAll('.detour-bar').length,
      toolbar: document.querySelectorAll('.sel-toolbar').length,
      selText: (window.getSelection()?.toString() || '').trim(),
      progress: p,
    };
  }, FX.book.id);
  check(
    'an annotation jump previews quietly with progress intact',
    annPreview.banner === 1 &&
      annPreview.toolbar === 0 &&
      annPreview.selText === '' &&
      annPreview.progress &&
      annPreview.progress.positionOffset === 500 &&
      annPreview.progress.chapterId === FX.chapters[0].id,
    JSON.stringify(annPreview),
  );
  await page.locator('.detour-bar .btn', { hasText: '跳到最后阅读' }).tap();
  await page.waitForTimeout(900);
  const afterJumpBack = await page.evaluate(async (bookId) => ({
    banner: document.querySelectorAll('.detour-bar').length,
    progress: await window.go.app.Backend.GetProgress(bookId),
  }), FX.book.id);
  check(
    '跳到最后阅读 leaves the preview with the record untouched',
    afterJumpBack.banner === 0 && afterJumpBack.progress.chapterId === FX.chapters[0].id,
    JSON.stringify(afterJumpBack),
  );

  // --------------------------- T15e a long title keeps the top bar to one row
  await page.evaluate(() => {
    const t = document.querySelector('.m-title');
    if (t) {
      t.textContent =
        '第一章 一个特别特别特别长的章节标题用来验证顶栏永远保持单行显示不会被换行也不会把返回按钮或书签挤出屏幕之外去'.repeat(2);
    }
  });
  await page.waitForTimeout(250);
  const topbar = await page.evaluate(() => {
    const back = document.querySelector('.m-top .chrome-icon');
    const title = document.querySelector('.m-title');
    const star = document.querySelector('.m-top .chrome-icon.star');
    if (!back || !title || !star) return null;
    const bb = back.getBoundingClientRect();
    const tb = title.getBoundingClientRect();
    const sb = star.getBoundingClientRect();
    const barEl = back.closest('.m-top');
    const bar = barEl.getBoundingClientRect();
    const padTop = parseFloat(getComputedStyle(barEl).paddingTop) || 0;
    const cy = (r) => r.top + r.height / 2;
    return {
      // The row itself, without the safe-area padding that lifts it clear of a
      // status bar. Asserting on the raw height fails on an edge-to-edge host
      // by exactly the inset, which is the one thing the bar is supposed to do.
      barH: bar.height - padTop,
      sameRow: Math.abs(cy(bb) - cy(sb)) < 3 && Math.abs(cy(tb) - cy(sb)) < 3,
      fits: tb.right <= sb.left + 1 && tb.left >= bb.right - 1,
    };
  });
  check(
    'a long title keeps back / title / bookmark on one row',
    !!topbar && topbar.sameRow && topbar.fits && topbar.barH < 70,
    JSON.stringify(topbar),
  );

  // --------------------------- T15f bookmark jump previews and 返回 goes back
  // Exiting the reader now pops one level: back to the annotations list this
  // visit came from (a sub page, no tab bar) — hop up to /me from there.
  for (let i = 0; i < 5; i++) {
    if ((await page.locator('.tabbar').count()) > 0) break;
    if ((await page.locator('.sub-back').count()) > 0) {
      await page.locator('.sub-back').tap();
      await page.waitForTimeout(500);
      break;
    }
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  }
  await page.waitForTimeout(300);
  await page.locator('.tabbar .tabbar-item[href="/me"]').tap();
  await page.waitForTimeout(500);
  await page.locator('.me-row[href="/bookmarks"]').tap();
  await page.waitForTimeout(500);
  await page.locator('.note-card-main').tap();
  await page.waitForSelector('.reader-content', { timeout: 5000 });
  await page.waitForTimeout(900);
  const bmPreview = await page.evaluate(() => ({
    banner: document.querySelectorAll('.detour-bar').length,
    buttons: [...document.querySelectorAll('.detour-bar .btn')].map((b) => b.textContent.trim()),
  }));
  check(
    'a bookmark jump opens the locked preview',
    bmPreview.banner === 1 &&
      JSON.stringify(bmPreview.buttons) === JSON.stringify(['返回', '跳到最后阅读', '从当前开始阅读']),
    JSON.stringify(bmPreview),
  );
  await page.locator('.detour-bar .btn', { hasText: '返回' }).tap();
  await page.waitForTimeout(700);
  const backHome = await page.evaluate(() => ({
    path: location.pathname,
    head: document.querySelector('.sub-head')?.textContent || '',
  }));
  check('返回 in a bookmark preview goes back to the list', backHome.path === '/bookmarks' && backHome.head.includes('书签'), JSON.stringify(backHome));

  // --------------------------- T16 hardware back walks the operation hierarchy
  // A fresh page keeps the history stack honest: the shelf first, everything
  // else pushed on top of it. One back per layer: overlay -> page -> previous
  // page. At the root there is nothing left to pop — on the device the Java
  // side then shows the 退出 prompt; the harness asserts history exhaustion.
  const p2 = await ctx.newPage();
  // location.replace swaps the about:blank entry in place, so the shelf really
  // is the bottom of this page's history stack.
  await p2.evaluate((b) => location.replace(b), base);
  await p2.waitForSelector('.book-card');
  await p2.waitForTimeout(500);

  // Layer 1: the import sheet. Back closes the sheet, never the shelf.
  await p2.locator('.lib-plus-toggle').tap();
  await p2.waitForTimeout(400);
  check('the import sheet is open', (await p2.locator('.sheet-mask').count()) === 1);
  await p2.goBack();
  await p2.waitForTimeout(400);
  const stillShelf = await p2.evaluate(() => ({
    path: location.pathname,
    sheet: document.querySelectorAll('.sheet-mask').length,
    fab: !!document.querySelector('.lib-plus-toggle'),
  }));
  check('hardware back closes the import sheet and keeps the shelf', stillShelf.path === '/' && stillShelf.sheet === 0 && stillShelf.fab, JSON.stringify(stillShelf));

  // Duplicate import: the picker + backend report a skip, never a new book.
  await p2.evaluate(() => {
    window.__pickEpub = ['/import/dup.epub'];
    window.__importResult = { books: [], errors: [], duplicates: ['dup.epub（已有《The Lantern Keeper》）'] };
  });
  const dupCardsBefore = await p2.evaluate(() => document.querySelectorAll('.book-card').length);
  await p2.locator('.lib-plus-toggle').tap();
  await p2.waitForTimeout(300);
  await p2.locator('.sheet .sheet-item', { hasText: '从本地文件导入' }).tap();
  await p2.waitForTimeout(800);
  const dupToast = await p2.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join('|'));
  check(
    'a duplicate import is reported as skipped, not failed',
    dupToast.includes('跳过重复') && dupToast.includes('The Lantern Keeper'),
    dupToast,
  );
  const dupCardsAfter = await p2.evaluate(() => document.querySelectorAll('.book-card').length);
  check('a duplicate import adds no shelf entry', dupCardsAfter === dupCardsBefore, `${dupCardsBefore} -> ${dupCardsAfter}`);
  await p2.evaluate(() => {
    window.__pickEpub = null;
    window.__importResult = null;
  });
  // Close the sheet with the back key — the same guard as above (tapping the
  // cancel item races the toast that is still on screen).
  await p2.goBack();
  await p2.waitForTimeout(400);

  // Layer 2: reader page. Back leaves the reader to the shelf.
  await p2.locator('.book-card .cover').first().tap();
  await p2.waitForSelector('.reader-content', { timeout: 5000 });
  await p2.waitForTimeout(900);
  await p2.goBack();
  await p2.waitForTimeout(500);
  check('hardware back leaves the reader to the shelf', (await p2.evaluate(() => location.pathname)) === '/');
  // Root: nothing left to pop — on the device the Java side prompts to exit.
  const exhausted = await p2.goBack();
  check('at the shelf top there is no history left to pop', exhausted === null);
  await p2.close();


  // ------------------ T16 a word never reaches into the block below it
  // Chain EPUBs put a heading immediately above a paragraph. `textContent`
  // has no block boundaries in it, so expanding "Dedication" across the node
  // edge used to return "DedicationThis" — a word that exists nowhere.
  await page.evaluate(
    ({ bookId, chapterId }) => {
      window.__chapterHtml = {
        [chapterId]:
          '<h2>Dedication</h2><p>This book is dedicated to all my readers who wanted any excuse at all.</p>' +
          '<p>One<br/>Two</p>',
      };
      history.pushState({}, '', `/books/${bookId}/read/${chapterId}`);
      dispatchEvent(new PopStateEvent('popstate'));
    },
    { bookId: FX.book.id, chapterId: FX.chapters[0].id },
  );
  await page.waitForSelector('.reader-content h2', { timeout: 5000 });
  await page.waitForTimeout(500);
  const headAt = await page.evaluate(() => {
    const h = document.querySelector('.reader-content h2');
    if (!h || !h.firstChild) return null;
    const r = document.createRange();
    r.selectNodeContents(h);
    const b = r.getBoundingClientRect();
    if (!b.width) return null;
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  });
  check('the heading is on screen to tap', !!headAt, JSON.stringify(headAt));
  if (headAt) {
    await page.touchscreen.tap(headAt.x, headAt.y);
    await page.waitForTimeout(700);
    const headWord = await page.evaluate(
      () => (document.querySelector('.dict-card .dict-word') || {}).textContent || '',
    );
    check(
      'a word in a heading stops at the block edge',
      headWord === 'Dedication',
      JSON.stringify(headWord),
    );
    await dismissCard();
  }

  // A forced line break is a boundary too: <br/> leaves no character in the
  // text stream, so "One" and "Two" on two lines used to be one word.
  const brAt = await page.evaluate(() => {
    const walker = document.createTreeWalker(document.querySelector('.reader-content'), NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      if ((n.textContent || '').trim() === 'One') {
        const r = document.createRange();
        r.selectNodeContents(n);
        const b = r.getBoundingClientRect();
        if (b.width) return { x: b.left + b.width - 4, y: b.top + b.height / 2 };
      }
    }
    return null;
  });
  check('the line before the <br/> is on screen', !!brAt, JSON.stringify(brAt));
  if (brAt) {
    await page.touchscreen.tap(brAt.x, brAt.y);
    await page.waitForTimeout(700);
    const brWord = await page.evaluate(
      () => (document.querySelector('.dict-card .dict-word') || {}).textContent || '',
    );
    check('a word stops at a forced line break', brWord === 'One', JSON.stringify(brWord));
    await dismissCard();
  }

  // Leave and re-enter the reader so it fetches the stubbed outline/spine again
  // (same SPA, so the overrides survive the round trip).
  const reenterReader = async () => {
    await page.evaluate(() => {
      history.pushState({}, '', '/');
      dispatchEvent(new PopStateEvent('popstate'));
    });
    await page.waitForTimeout(500);
    await page.evaluate(
      ({ bookId, chapterId }) => {
        history.pushState({}, '', `/books/${bookId}/read/${chapterId}`);
        dispatchEvent(new PopStateEvent('popstate'));
      },
      { bookId: FX.book.id, chapterId: FX.chapters[0].id },
    );
    await page.waitForSelector('.reader-content h2', { timeout: 5000 });
    await page.waitForTimeout(500);
  };
  // Open the reader chrome (a tap that is not on a word), then the TOC drawer.
  const openTocDrawer = async () => {
    for (const y of [PHONE.height - 8, midY, 8]) {
      await page.touchscreen.tap(PHONE.width / 2, y);
      await page.waitForTimeout(340);
      if ((await page.locator('.dict-card').count()) > 0) await dismissCard();
      if ((await page.locator('.m-tab', { hasText: '目录' }).count()) > 0) {
        await page.locator('.m-tab', { hasText: '目录' }).tap();
        await page.waitForSelector('.drawer-item, .toc-item', { timeout: 3000 });
        await page.waitForTimeout(400);
        return true;
      }
    }
    return false;
  };
  const readDrawer = () =>
    page.evaluate(() => ({
      header: (document.querySelector('.drawer-head') || {}).textContent || '',
      rows: [...document.querySelectorAll('.drawer-item')].map((el) => el.textContent.trim()),
      carets: document.querySelectorAll('.toc-caret:not(.toc-caret-empty)').length,
    }));
  const closeDrawer = async () => {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  };

  // ------------------------ T17 an outline that lists one entry for N chapters
  // A converted EPUB whose nav holds a single "Start" still has 28 chapters in
  // the spine. Drawing that one node made the drawer contradict its own header
  // ("目录 · 28 章", one row). The complete chapter list takes over.
  await page.evaluate(() => {
    window.__toc = [{ href: 'OEBPS/ch1.xhtml', title: 'Start' }];
  });
  await reenterReader();
  const tocOpen = await openTocDrawer();
  check('the chrome opens for the TOC test', tocOpen, '');
  if (tocOpen) {
    const outline = await readDrawer();
    check(
      'an outline that lists one chapter falls back to the chapter list',
      outline.rows.length === FX.chapters.length,
      `${outline.rows.length} rows: ${JSON.stringify(outline.rows)}`,
    );
    check(
      'the header count matches the list behind it',
      outline.header.includes(`${FX.chapters.length} 章`),
      outline.header,
    );
    await page.screenshot({ path: `${SHOTS}/mobile-toc-fallback.png` });
    await closeDrawer();
  }

  // ------------------ T18 an outline that names only *some* of the chapters
  // "Taboo" (calibre): 29 spine documents, a flat nav of three labels. Three is
  // more than one, so the old "more than one" test kept the tree and the drawer
  // drew 3 rows under a "29 章" header — 26 chapters unreachable. Reaching
  // every chapter is the rule now, not reaching more than one.
  await page.evaluate((fx) => {
    const extra = [];
    for (let i = 0; i < 26; i++) {
      extra.push({
        id: `x${i}`,
        bookId: fx.book.id,
        index: 3 + i,
        title: `Split ${String(i + 4).padStart(2, '0')}`,
        href: `OEBPS/x/${i}.xhtml`,
        updatedAt: fx.book.createdAt,
      });
    }
    window.__chapters = [...fx.chapters, ...extra];
    // Flat, and only the first three documents.
    window.__toc = fx.chapters.map((c) => ({ href: c.href, title: c.title }));
  }, FX);
  await reenterReader();
  const partialOpen = await openTocDrawer();
  check('the chrome opens for the partial-nav test', partialOpen, '');
  if (partialOpen) {
    const partial = await readDrawer();
    check(
      'an outline that skips chapters still falls back to the chapter list',
      partial.rows.length === 29,
      `${partial.rows.length} rows`,
    );
    check(
      'the count in the header matches the rows again',
      partial.header.includes('29 章'),
      partial.header,
    );
    check(
      'the fallback list has no tree carets',
      partial.carets === 0,
      `${partial.carets} carets`,
    );
    await page.screenshot({ path: `${SHOTS}/mobile-toc-partial.png` });
    await closeDrawer();
  }

  // ------------------- T19 a nav that is nested *and* covers the whole spine
  // The fallback above must not eat the real thing: a hierarchical outline that
  // names every chapter is a better menu than a flat list, and keeps the tree.
  await page.evaluate(() => {
    window.__chapters = null;
  });
  await page.evaluate((fx) => {
    const [a, b, c] = fx.chapters;
    window.__toc = [
      {
        href: a.href,
        title: 'Part One',
        children: [
          { href: b.href, title: b.title },
          { href: c.href, title: c.title },
        ],
      },
    ];
  }, FX);
  await reenterReader();
  const treeOpen = await openTocDrawer();
  check('the chrome opens for the nested-nav test', treeOpen, '');
  if (treeOpen) {
    const tree = await readDrawer();
    check(
      'a nested outline that covers every chapter keeps the tree',
      tree.carets === 1 && tree.rows.length === 3,
      `${tree.carets} carets, ${tree.rows.length} rows: ${JSON.stringify(tree.rows)}`,
    );
    await page.screenshot({ path: `${SHOTS}/mobile-toc-tree.png` });
    await closeDrawer();
  }
  await page.evaluate(() => {
    window.__chapters = null;
    window.__toc = null;
  });

  // ------------------------------------------------------------------- summary
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  await browser.close();
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error('HARNESS ERROR', e);
  process.exit(2);
});
