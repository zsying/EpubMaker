const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
/* Hardware-back / history-stack acceptance run (the blank-screen regression).
 *
 * The reported bug: after reading a while, swiping back to leave the page left a
 * black screen that answered nothing, and only after several more swipes did
 * Android offer to exit. The cause was the overlay sentinel bookkeeping, not the
 * reader: every overlay pushed its own history entry and decided "was that pop
 * mine?" by looking at history.state, so in a nested stack (word card → AI
 * panel) one overlay dropped the other's entry. The next back then consumed a
 * real page entry, the guard swallowed the pop to close an overlay, and the URL
 * and the screen ended up on different pages.
 *
 * These checks assert the two invariants that keep that impossible:
 *   1. Any number of open overlays owns exactly ONE history entry.
 *   2. A back press either closes one overlay (URL and screen unchanged) or
 *      leaves the page (URL and screen both change) — never one without the
 *      other, and never an empty #root.
 *
  * Run: node web/e2e/run.cjs backstack
 */
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
const check = (name, ok, detail) => {
  if (ok) {
    passed++;
    console.log('  ok   ' + name);
  } else {
    failed++;
    console.log('  FAIL ' + name + (detail ? ' — ' + String(detail).slice(0, 300) : ''));
  }
};

const FILLER =
  'The tide had gone out for miles and the sand was still wet under his shoes, ' +
  'so every step left a mark that the next wave would take away again. ';
const HTML =
  '<h1>Chapter 1 · The Bare Beach</h1>' +
  Array.from({ length: 8 }, (_, i) => `<p>${i === 0 ? 'He walked the bare beach at dawn. ' : ''}${FILLER.repeat(3)}</p>`).join('');

const FX = {
  book: {
    id: 'b1', title: '返回栈验收', author: 'A', language: 'en', publisher: '', description: '',
    identifier: '', coverHref: null, coverUrl: null, sourceName: null, chapterCount: 1, tags: [],
    deletedAt: null, createdAt: '', updatedAt: '',
  },
  chapters: [{ id: 'c1', bookId: 'b1', index: 0, title: 'Chapter 1', href: 'c1.xhtml', updatedAt: '' }],
  toc: [{ href: 'c1.xhtml', title: 'Chapter 1' }],
  html: HTML,
};

const MOCK = (fx) => {
  window.__mock = { calls: { explain: 0 } };
  const backend = {
    GetBook: async () => fx.book,
    ListBooks: async () => [fx.book],
    ListChapters: async () => fx.chapters,
    BookTOC: async () => fx.toc,
    RenderChapter: async () => ({ title: '', html: fx.html }),
    ChapterSource: async () => ({ title: 'Chapter 1', html: fx.html }),
    GetProgress: async () => null,
    SaveProgress: async () => null,
    ListProgress: async () => [],
    ListBookmarks: async () => [],
    ListAnnotations: async () => [],
    ListAllAnnotations: async () => [],
    DictStatus: async () => ({ installed: true, path: '', entries: 770000 }),
    LookupWord: async (_b, _c, _o, word) => ({
      found: true, query: word, matched: word, lemmatized: false,
      entry: {
        word, phonetic: '/beə/',
        translation: 'adj. 赤裸的；光秃的\nadj. 仅有的；最基本的',
        definition: '', pos: 'adj', tag: '', collins: 3, frq: 2000, bnc: 2000,
      },
      common: false, seenCount: 1, recorded: true, vocabId: 'v1',
    }),
    GetAIConfig: async () => ({
      baseUrl: 'https://api.mock/v1', model: 'mock-gpt', keySet: true,
      keyHint: '…test', configured: true, presets: [],
    }),
    ExplainInContext: async (word) => {
      if (window.__mock.failExplain) throw new Error('mock provider down');
      window.__mock.calls.explain++;
      return {
        word, meaning: `这里的 ${word} 指光秃秃的沙面。`,
        translation: '天亮之前，他已经在这片海滩上走了好几个小时。',
        pos: 'adj.', note: '', cached: false,
      };
    },
    ParseSentence: async () => ({ translation: '翻译', segments: [], notes: [], cached: false }),
    LogClient: async () => true,
    GetLogState: async () => ({ enabled: true, path: '/tmp/app.log', size: 0, count: 0 }),
    ListLogEntries: async () => [],
  };
  window.go = { app: { Backend: backend } };
};

/** A hardware back: pops one history entry, exactly like the Android gesture.
 * The final press can walk the document out of the SPA, which kills the
 * evaluate context — that is the expected outcome there, not a failure. */
async function hardwareBack(page) {
  await page.evaluate(() => history.back()).catch(() => {});
  await sleep(450);
}

async function snapshot(page) {
  return page.evaluate(() => ({
    path: location.pathname,
    historyLength: history.length,
    rootKids: document.querySelector('#root')?.children.length ?? 0,
    bodyText: (document.body.innerText || '').slice(0, 40),
    dictCard: document.querySelectorAll('.dict-card').length,
    aiSheet: document.querySelectorAll('.ai-sheet').length,
    toc: document.querySelectorAll('.toc-drawer, .drawer').length,
    reader: document.querySelectorAll('.reader-content').length,
    library: document.querySelectorAll('.library').length,
  }));
}

async function wordPoint(page, word) {
  return page.evaluate((w) => {
    const hike = document.createTreeWalker(document.querySelector('.reader-content'), NodeFilter.SHOW_TEXT);
    let n;
    while ((n = hike.nextNode())) {
      const i = n.textContent.indexOf(w);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + w.length);
      const b = r.getBoundingClientRect();
      if (b.width > 0 && b.y > 80) return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    }
    return null;
  }, word);
}

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  const page = await browser.newPage({ viewport: { width: 420, height: 820 }, hasTouch: true, isMobile: true });
  await page.addInitScript(MOCK, FX);

  // Start on the shelf, then open the book the way a reader does, so the history
  // stack looks like a real session instead of a cold deep link.
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('.library', { timeout: 8000 });
  await page.evaluate(() => {
    history.pushState({}, '', '/books/b1/read');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.waitForSelector('.reader-content p', { timeout: 8000 });
  await sleep(600);

  const baseStack = (await snapshot(page)).historyLength;
  check('reader opened, one page entry', (await snapshot(page)).reader === 1, JSON.stringify(await snapshot(page)));

  /* ---------------- nested overlays own exactly one history entry ---------- */
  const pt = await wordPoint(page, 'bare');
  check('the test word is on the page', !!pt);
  await page.mouse.click(pt.x, pt.y);
  await page.waitForSelector('.dict-card', { timeout: 6000 });
  const withCard = await snapshot(page);
  check('opening the word card adds one history entry', withCard.historyLength === baseStack + 1, JSON.stringify(withCard));

  await page.locator('.dict-foot .ai-chip').click();
  await page.waitForSelector('.ai-sheet', { timeout: 8000 });
  const withBoth = await snapshot(page);
  check('the card is dismissed when the AI panel opens', withBoth.dictCard === 0, JSON.stringify(withBoth));
  check(
    'a second overlay does not add a second history entry',
    withBoth.historyLength === baseStack + 1,
    JSON.stringify(withBoth),
  );

  /* ---------------- back #1: closes the panel, keeps the page ------------- */
  await hardwareBack(page);
  const afterFirst = await snapshot(page);
  check('back closes the AI panel', afterFirst.aiSheet === 0, JSON.stringify(afterFirst));
  check('back does not move the page', afterFirst.path === '/books/b1/read', JSON.stringify(afterFirst));
  check('the reader is still on screen', afterFirst.reader === 1 && afterFirst.rootKids > 0, JSON.stringify(afterFirst));

  /* ---------------- back #2: leaves the reader, and the screen follows ---- */
  await hardwareBack(page);
  const afterSecond = await snapshot(page);
  check('the next back leaves the reader', afterSecond.path === '/', JSON.stringify(afterSecond));
  check(
    'the shelf rendered after leaving (no blank screen)',
    afterSecond.library === 1 && afterSecond.rootKids > 0,
    JSON.stringify(afterSecond),
  );

  /* ---------------- the reported sequence, repeated ----------------------- */
  // Long session flavour: open and close the card many times, then swipe back
  // out. What matters is not the length of the session history (history.back()
  // leaves the forward entry in place, so length never shrinks) but how many
  // presses it takes to leave: exactly one, with or without a card open.
  await page.evaluate(() => {
    history.pushState({}, '', '/books/b1/read');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.waitForSelector('.reader-content p', { timeout: 8000 });
  await sleep(500);

  for (let i = 0; i < 4; i++) {
    const p = await wordPoint(page, 'bare');
    await page.mouse.click(p.x, p.y);
    await page.waitForSelector('.dict-card', { timeout: 6000 });
    await page.locator('.dict-close').click();
    await sleep(200);
    const st = await snapshot(page);
    if (st.dictCard !== 0) console.log(`    cycle ${i}: card did not close`);
  }
  const afterLoop = await snapshot(page);
  check('the reader survived four card cycles', afterLoop.reader === 1, JSON.stringify(afterLoop));

  await hardwareBack(page);
  const afterLoopBack = await snapshot(page);
  check(
    'four closed cards leave no entry behind: one back leaves the reader',
    afterLoopBack.path === '/' && afterLoopBack.library === 1 && afterLoopBack.rootKids > 0,
    JSON.stringify(afterLoopBack),
  );

  // Now a card opened and left open, then a back that must close only it.
  await page.evaluate(() => {
    history.pushState({}, '', '/books/b1/read');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.waitForSelector('.reader-content p', { timeout: 8000 });
  await sleep(500);
  const p2 = await wordPoint(page, 'bare');
  await page.mouse.click(p2.x, p2.y);
  await page.waitForSelector('.dict-card', { timeout: 6000 });
  await hardwareBack(page);
  const afterCardBack = await snapshot(page);
  check('back closes the word card', afterCardBack.dictCard === 0, JSON.stringify(afterCardBack));
  check(
    '…and keeps the reader',
    afterCardBack.path === '/books/b1/read' && afterCardBack.reader === 1,
    JSON.stringify(afterCardBack),
  );

  await hardwareBack(page);
  const out = await snapshot(page);
  check(
    'one more back leaves cleanly to the shelf',
    out.path === '/' && out.library === 1 && out.rootKids > 0,
    JSON.stringify(out),
  );

  /* ---- navigating away with an overlay open must not bury its entry -------
   * Reported as 生词本 → 书籍正文 → 生词本 → 书架 → 退出: leaving a page while an
   * overlay was up pushed a real page ON TOP of the overlay's entry, so the next
   * back popped that entry and re-rendered the page the reader had just left.
   * One press must stay one level, whatever was open. */
  await page.evaluate(() => {
    history.pushState({}, '', '/books/b1/read');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.waitForSelector('.reader-content p', { timeout: 8000 });
  await sleep(500);

  const p3 = await wordPoint(page, 'bare');
  await page.mouse.click(p3.x, p3.y);
  await page.waitForSelector('.dict-card', { timeout: 6000 });
  // Force the AI panel into its error state: that state is the one with a link
  // out to 设置, which is a navigation taken with an overlay still open.
  await page.evaluate(() => {
    window.__mock.failExplain = true;
  });
  await page.locator('.dict-foot .ai-chip').click();
  await page.waitForSelector('.ai-error-msg', { timeout: 8000 });
  const beforeNav = await snapshot(page);
  await page.locator('.ai-sheet button:has-text("去设置")').click();
  await sleep(900);
  const afterNav = await snapshot(page);
  check(
    'leaving with an overlay open does not add a history entry',
    afterNav.historyLength === beforeNav.historyLength,
    `${beforeNav.historyLength} -> ${afterNav.historyLength}`,
  );
  check('…and lands where it was going', afterNav.path === '/settings', JSON.stringify(afterNav));

  await hardwareBack(page);
  const navBack1 = await snapshot(page);
  check(
    'one back returns to the reader — no phantom page in between',
    navBack1.path === '/books/b1/read' && navBack1.reader === 1,
    JSON.stringify(navBack1),
  );
  await hardwareBack(page);
  const navBack2 = await snapshot(page);
  check(
    'and the next back leaves to the shelf',
    navBack2.path === '/' && navBack2.library === 1 && navBack2.rootKids > 0,
    JSON.stringify(navBack2),
  );

  /* ---- the reader's own 返回 must work with a card on screen ------------- */
  // Enter through the shelf this time: a hand-pushed route has no router index,
  // and goUp() reads that index to choose between a pop and a replace.
  await page.waitForSelector('.library', { timeout: 8000 });
  await page.locator('.book-card').first().click();
  await page.waitForSelector('.reader-content p', { timeout: 8000 });
  await sleep(700);
  const p4 = await wordPoint(page, 'bare');
  await page.mouse.click(p4.x, p4.y);
  await page.waitForSelector('.dict-card', { timeout: 6000 });
  // The phone's chrome is pointer-events:none until revealed; the button's own
  // handler is what is under test, so call it the way a revealed tap would.
  const tapped = await page.evaluate(() => {
    const b = document.querySelector('.chrome-icon[aria-label="返回书架"]');
    if (!b) return false;
    b.click();
    return true;
  });
  check('the phone reader has a back button', tapped);
  await sleep(900);
  const exited = await snapshot(page);
  check(
    'the reader’s 后退 leaves in one press even with a card open',
    exited.path === '/' && exited.library === 1 && exited.dictCard === 0,
    JSON.stringify(exited),
  );
  // One more press at the shelf: on the phone this is the exit prompt, in the
  // browser it walks out of the SPA — what must NOT happen is the reader coming
  // back. (The evaluate can die with the context when the page unloads, so the
  // URL is read from Playwright, not from the document.)
  await page.evaluate(() => history.back()).catch(() => {});
  await sleep(500);
  const finalUrl = page.url();
  const backAtShelf = finalUrl.startsWith('http://localhost:4173/') && !finalUrl.includes('/read');
  check(
    'no leftover entry behind it: one press either stays or leaves, never the reader again',
    backAtShelf || !finalUrl.includes('localhost:4173'),
    finalUrl,
  );

  /* ---- tabs are siblings, not steps -------------------------------------
   * Reported: 书架 → 生词本 → 书架 → 生词本 could not be walked back in two
   * presses. Every tab switch pushed, so the stack became [/, /vocab, /, /vocab]
   * and the press after the shelf went back INTO the notebook. Tabs now replace
   * each other, which keeps 生词本 directly on the shelf. */
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('.library', { timeout: 8000 });
  const tabTo = async (label) => {
    await page.locator(`.tabbar-item:has-text("${label}")`).click();
    await sleep(450);
    return page.evaluate(() => ({ path: location.pathname, idx: (history.state || {}).idx ?? 0 }));
  };

  const t1 = await tabTo('生词本');
  check('生词本 sits one level above the shelf', t1.path === '/vocab' && t1.idx === 1, JSON.stringify(t1));
  const t2 = await tabTo('书架');
  check('the shelf tab returns to the root', t2.path === '/' && t2.idx === 0, JSON.stringify(t2));
  const t3 = await tabTo('生词本');
  check('re-entering the notebook does not stack a copy', t3.idx === 1, JSON.stringify(t3));
  const t4 = await tabTo('我的');
  check('a sibling tab replaces instead of stacking', t4.path === '/me' && t4.idx === 1, JSON.stringify(t4));
  const t5 = await tabTo('生词本');
  check('…so the notebook is still at depth 1', t5.idx === 1, JSON.stringify(t5));

  await hardwareBack(page);
  const tOut = await snapshot(page);
  check(
    'one back from 生词本 is the shelf',
    tOut.path === '/' && tOut.library === 1 && tOut.rootKids > 0,
    JSON.stringify(tOut),
  );
  await hardwareBack(page);
  await sleep(450);
  const tUrl = page.url();
  check(
    'the next back leaves — it never reopens the notebook',
    !tUrl.includes('/vocab') && !tUrl.includes('/read'),
    tUrl,
  );

  /* ---- a sub-page back lands on its tab, and the tab rule still holds ----- */
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('.library', { timeout: 8000 });
  await tabTo('我的');
  await page.locator('a[href="/settings"]').first().click();
  await sleep(700);
  const deep = await page.evaluate(() => ({ path: location.pathname, idx: (history.state || {}).idx ?? 0 }));
  check('设置 opens one level above 我的', deep.path === '/settings' && deep.idx === 2, JSON.stringify(deep));

  await page.locator('.sub-back').click();
  await sleep(700);
  const backToMe = await page.evaluate(() => ({ path: location.pathname, idx: (history.state || {}).idx ?? 0 }));
  check('the header chevron returns to 我的 without a copy', backToMe.path === '/me' && backToMe.idx === 1, JSON.stringify(backToMe));

  await page.locator('.tabbar-item:has-text("生词本")').click();
  await sleep(600);
  const fromDeep = await page.evaluate(() => ({ path: location.pathname, idx: (history.state || {}).idx ?? 0 }));
  check(
    'switching to 生词本 keeps it one level above the shelf',
    fromDeep.path === '/vocab' && fromDeep.idx === 1,
    JSON.stringify(fromDeep),
  );
  await hardwareBack(page);
  const deepOut = await snapshot(page);
  check(
    'and one back from there is still the shelf',
    deepOut.path === '/' && deepOut.library === 1 && deepOut.rootKids > 0,
    JSON.stringify(deepOut),
  );

  console.log(`\n${passed}/${passed + failed} passed`);
  await browser.close();
  process.exit(failed === 0 ? 0 : 1);
})();
