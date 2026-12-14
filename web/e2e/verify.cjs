// Drives the reader in a plain Chromium (Edge) against the real built frontend,
// with window.go mocked from fixtures dumped out of the Go backend. Verifies the
// click / hover / drag behaviour that the Wails window cannot be scripted for.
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

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });

  await page.addInitScript((fx) => {
    localStorage.setItem('epubmaker.readMode', window.__mode || 'paged');
    localStorage.setItem('epubmaker.fontSize', '26');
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
      GetBook: async () => fx.book,
      ListChapters: async () => fx.chapters,
      BookTOC: async () => fx.toc,
      RenderChapter: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
      ChapterSource: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
      GetProgress: async () => ({
        bookId: fx.book.id,
        chapterId: fx.chapters[0].id,
        positionOffset: 0,
        pageCount: 1,
        updatedAt: new Date().toISOString(),
      }),
      SaveProgress: async () => ({}),
      ListBookmarks: async () => [],
      ListAnnotations: async () => [],
      DictStatus: async () => ({ installed: true, path: '', entries: 770611 }),
      LookupWord: async (_b, _c, _o, word) => fx.lookups[word.toLowerCase()] || canned(word),
      ListBooks: async () => [fx.book],
      VocabStats: async () => ({ total: 3, new: 3, learning: 0, known: 0, ignored: 0 }),
      ListVocab: async () => ({ items: [], total: 0, hasMore: false }),
      SetVocabStatus: async () => true,
      DeleteVocab: async () => true,
      VocabAdd: async () => ({ id: 'v1' }),
    };
    window.go = {
      app: {
        Backend: new Proxy(backend, {
          get: (t, k) => (k in t ? t[k] : async () => null),
        }),
        App: new Proxy({}, { get: () => async () => '' }),
      },
    };
  }, FX);

  const base = 'http://localhost:4173';
  const bookUrl = `${base}/books/${FX.book.id}/read`;

  // ---------------------------------------------------------------- paged mode
  await page.goto(bookUrl);
  await page.waitForSelector('.reader-stage .page-sheet');
  await page.waitForFunction(() => !!document.querySelector('.reader-content p'));
  await page.waitForTimeout(400);

  // Page position, keyed by chapter too: a turn past the last page of a chapter
  // opens the next chapter at "1 / N", which must not look like "no movement".
  const pageNum = () =>
    page.evaluate(() => {
      const el = document.querySelector('.page-sheet .page-num');
      const h = document.querySelector('.reader-content h1');
      return `${h ? h.textContent.slice(0, 12) : ''}|${el ? el.textContent : ''}`;
    });
  const box = (sel) => page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  }, sel);

  // Word rect inside the live page (must be inside the visible sheet).
  const wordRect = (word) =>
    page.evaluate((w) => {
      const root = document.querySelector('.reader-content');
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
          return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width };
        }
      }
      return null;
    }, word);

  const spread = await box('.reader-spread');
  check('spread rendered', !!spread && spread.width > 300, spread ? `${Math.round(spread.width)}x${Math.round(spread.height)}` : 'none');
  const startPage = await pageNum();

  /* A. one click on a word opens the dictionary card --------------------------- */
  const harbour = await wordRect('harbour');
  check('found "harbour" on screen', !!harbour, JSON.stringify(harbour));
  if (harbour) {
    await page.mouse.click(harbour.x, harbour.y);
    await page.waitForTimeout(450);
    const card = await page.evaluate(() => {
      const el = document.querySelector('.dict-card');
      return el ? { word: el.querySelector('.dict-word')?.textContent, trans: el.querySelector('.dict-trans')?.textContent } : null;
    });
    check('click on word opens the dictionary card', !!card && /harbour/i.test(card.word || ''), JSON.stringify(card));
    check('word click did not toggle the chrome', (await page.locator('.reader-chrome').count()) === 0);
    check('page did not turn on a word click', (await pageNum()) === startPage);
    await page.screenshot({ path: path.join(SHOTS, '01-word-click.png') });
  }

  /* B. double click selects and does not flash the card ------------------------ */
  await page.mouse.click(5, 5); // dismiss the card (margin click is a page turn back; page 0 so no-op)
  await page.waitForTimeout(250);
  const keeper = await wordRect('keeper');
  if (keeper) {
    await page.mouse.dblclick(keeper.x, keeper.y);
    await page.waitForTimeout(450);
    const sel = await page.evaluate(() => window.getSelection()?.toString() || '');
    const cardCount = await page.locator('.dict-card').count();
    const toolbar = await page.locator('.sel-toolbar').count();
    check('double click still selects the word', /keeper/i.test(sel), JSON.stringify(sel));
    check('double click shows the selection toolbar', toolbar === 1);
    check('double click does not leave a dictionary card open', cardCount === 0, `cards=${cardCount}`);
    await page.screenshot({ path: path.join(SHOTS, '02-double-click.png') });
  }

  /* C. click the page edge turns ------------------------------------------------- */
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await page.mouse.click(5, 5);
  await page.waitForTimeout(200);
  const toInt = (s) => parseInt(s.split('|')[1], 10);
  const chap = (s) => s.split('|')[0];
  const p0 = toInt(await pageNum());
  const midY = (spread.top + spread.bottom) / 2;
  await page.mouse.click(spread.right - 12, midY);
  await page.waitForTimeout(350);
  const p1 = toInt(await pageNum());
  check('click on the right page edge turns forward', p1 > p0, `${p0} -> ${p1}`);
  await page.mouse.click(spread.left + 12, midY);
  await page.waitForTimeout(350);
  const p2 = toInt(await pageNum());
  check('click on the left page edge turns back', p2 === p0, `${p1} -> ${p2}`);
  const step = p1 - p0;

  /* D. drag along the page edge turns exactly one page --------------------------- */
  await page.mouse.click(5, 5);
  await page.waitForTimeout(200);
  const p3 = toInt(await pageNum());
  await page.mouse.move(spread.right - 12, midY);
  await page.mouse.down();
  await page.mouse.move(spread.right - 60, midY, { steps: 6 });
  await page.mouse.move(spread.right - 130, midY, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  const p4 = toInt(await pageNum());
  check('drag left in the page edge turns exactly one spread', p4 - p3 === step, `${p3} -> ${p4} (step ${step})`);
  // dragging back the other way returns
  await page.mouse.move(spread.left + 12, midY);
  await page.mouse.down();
  await page.mouse.move(spread.left + 80, midY, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  const p5 = toInt(await pageNum());
  check('drag right in the left page edge turns back', p5 === p3, `${p4} -> ${p5}`);
  await page.screenshot({ path: path.join(SHOTS, '03-after-drag.png') });

  /* E. a word near the middle still looks up rather than toggling the chrome ----- */
  const chromeBefore = await page.locator('.reader-chrome').count();

  /* F. detour: the floating bar must not be covered by the edge-triggered chrome */
  await page.evaluate((st) => {
    history.replaceState({ usr: st, key: 'detour', idx: 0 }, '');
  }, { offset: 0, preview: { source: 'vocab', label: 'lantern', offset: 0, word: 'lantern', surface: 'lantern' } });
  await page.reload();
  await page.waitForSelector('.reader-stage .page-sheet');
  await page.waitForTimeout(500);
  const bar = await page.locator('.detour-bar.floating').count();
  check('detour banner is shown', bar === 1);
  await page.mouse.move(640, 850);
  await page.waitForTimeout(400);
  const chromeInDetour = await page.locator('.reader-chrome').count();
  check('hovering the bottom edge during a detour opens no chrome', chromeInDetour === 0, `chrome=${chromeInDetour}`);
  const barHit = await page.evaluate(() => {
    const el = document.querySelector('.detour-bar.floating');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const back = [...el.querySelectorAll('button')].find((b) => b.textContent.includes('返回'));
    const br = back.getBoundingClientRect();
    const cx = br.left + br.width / 2;
    const cy = br.top + br.height / 2;
    const top = document.elementFromPoint(cx, cy);
    return { barBottomGap: window.innerHeight - r.bottom, topIsInside: !!top && el.contains(top), topText: top?.textContent?.slice(0, 12) };
  });
  check('detour buttons are the topmost element under the pointer', !!barHit && barHit.topIsInside, JSON.stringify(barHit));
  // Enter opens the chrome on purpose: the bar must lift above it, not vanish
  // behind it.
  await page.keyboard.press('Enter');
  await page.waitForTimeout(350);
  const lifted = await page.evaluate(() => {
    const bar = document.querySelector('.detour-bar.floating');
    const chrome = document.querySelector('.reader-chrome.bottom');
    if (!bar || !chrome) return null;
    const b = bar.getBoundingClientRect();
    const c = chrome.getBoundingClientRect();
    const btn = [...bar.querySelectorAll('button')].find((x) => x.textContent.includes('返回'));
    const r = btn.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      gap: Math.round(window.innerHeight - b.bottom),
      clearsChrome: b.bottom <= c.top + 1,
      clickable: !!top && bar.contains(top),
    };
  });
  check('chrome opened with Enter lifts the detour bar above it', !!lifted && lifted.clearsChrome && lifted.clickable, JSON.stringify(lifted));
  await page.screenshot({ path: path.join(SHOTS, '04b-detour-with-chrome.png') });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS, '04-detour.png') });

  /* G. control: without a detour the bottom edge still reveals the chrome ------- */
  await page.evaluate(() => history.replaceState({ usr: null, key: 'plain', idx: 0 }, ''));
  await page.reload();
  await page.waitForSelector('.reader-stage .page-sheet');
  await page.waitForTimeout(400);
  await page.mouse.move(640, 850);
  await page.waitForTimeout(400);
  const chromeNormal = await page.locator('.reader-chrome.bottom').count();
  check('bottom edge still reveals the chrome outside a detour', chromeNormal === 1, `chrome=${chromeNormal}`);
  await page.screenshot({ path: path.join(SHOTS, '05-chrome-normal.png') });

  /* H. scroll mode: one click on a word looks it up ---------------------------- */
  await page.evaluate(() => localStorage.setItem('epubmaker.readMode', 'scroll'));
  await page.reload();
  await page.waitForSelector('.reader-content p');
  await page.waitForTimeout(400);
  await page.evaluate(() => history.replaceState({ usr: null, key: 'scroll', idx: 0 }, ''));
  const harbour2 = await wordRect('harbour');
  if (harbour2) {
    await page.mouse.click(harbour2.x, harbour2.y);
    await page.waitForTimeout(450);
    const card2 = await page.evaluate(() => document.querySelector('.dict-card .dict-word')?.textContent || '');
    check('scroll mode: click on a word opens the card', /harbour/i.test(card2), JSON.stringify(card2));
    await page.screenshot({ path: path.join(SHOTS, '06-scroll-click.png') });
  } else {
    check('scroll mode: found "harbour"', false);
  }

  /* I. resizing the window re-paginates --------------------------------------- */
  // The resize listeners used to be registered once, before the paged DOM
  // existed, so they watched a null ref and a window resize never re-measured
  // the book. Dragging the window smaller left the sheet at its old width.
  await page.evaluate(() => localStorage.setItem('epubmaker.readMode', 'paged'));
  await page.reload();
  await page.waitForSelector('.reader-stage .page-sheet');
  await page.waitForTimeout(500);
  const sheetBefore = await page.evaluate(() => {
    const r = document.querySelector('.reader-spread').getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), pages: parseFloat((document.querySelector('.page-num').textContent || '0 / 0').split('/')[1]) };
  });
  await page.setViewportSize({ width: 900, height: 760 });
  await page.waitForTimeout(600);
  const sheetAfter = await page.evaluate(() => {
    const r = document.querySelector('.reader-spread').getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), pages: parseFloat((document.querySelector('.page-num').textContent || '0 / 0').split('/')[1]) };
  });
  check(
    'resizing the window re-measures the page',
    // Desktop keeps the paper ratio and may switch between one and two pages,
    // so the assertion is that BOTH the sheet and the page count changed — not
    // a specific geometry.
    sheetAfter.h !== sheetBefore.h && sheetAfter.pages !== sheetBefore.pages,
    `${sheetBefore.w}x${sheetBefore.h} (${sheetBefore.pages}p) -> ${sheetAfter.w}x${sheetAfter.h} (${sheetAfter.pages}p)`,
  );

  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
