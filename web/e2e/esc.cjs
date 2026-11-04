// Escape must peel one layer at a time in the reader: word card, selection
// toolbar, menu bar, and only then the book itself.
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
  const saves = [];
  page.on('console', (m) => { if (m.type() === 'error') console.log('  [console]', m.text()); });

  await page.addInitScript((fx) => {
    localStorage.setItem('epubmaker.readMode', window.__mode || 'paged');
    localStorage.setItem('epubmaker.fontSize', '26');
    const canned = (word) => ({
      found: true, query: word, matched: word, lemmatized: false,
      entry: { word, phonetic: 'ˈhɑːbə', translation: 'n. 港，海港', definition: '', pos: 'n', tag: '', collins: 3, frq: 3000, bnc: 3100 },
      common: false, seenCount: 1, recorded: false, vocabId: '',
    });
    const backend = {
      GetBook: async () => fx.book,
      ListChapters: async () => fx.chapters,
      BookTOC: async () => fx.toc,
      RenderChapter: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
      ChapterSource: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
      GetProgress: async () => ({ bookId: fx.book.id, chapterId: fx.chapters[0].id, positionOffset: 0, pageCount: 1, updatedAt: new Date().toISOString() }),
      SaveProgress: async (...a) => { (window.__saves = window.__saves || []).push(a); return {}; },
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
        Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
        App: new Proxy({}, { get: () => async () => '' }),
      },
    };
  }, FX);

  const base = 'http://localhost:4173';
  const bookUrl = `${base}/books/${FX.book.id}/read`;

  const inReader = () => page.evaluate(() => !!document.querySelector('.reader-stage'));
  const counts = () => page.evaluate(() => ({
    card: document.querySelectorAll('.dict-card').length,
    sel: document.querySelectorAll('.sel-toolbar').length,
    chrome: document.querySelectorAll('.reader-chrome').length,
  }));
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
          return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
        }
      }
      return null;
    }, word);

  await page.goto(bookUrl);
  await page.waitForSelector('.reader-stage .page-sheet');
  await page.waitForFunction(() => !!document.querySelector('.reader-content p'));
  await page.waitForTimeout(400);

  /* 1. word card is the first layer ------------------------------------------- */
  const harbour = await wordRect('harbour');
  check('found "harbour" on the page', !!harbour, JSON.stringify(harbour));
  await page.mouse.click(harbour.x, harbour.y);
  await page.waitForTimeout(450);
  let c = await counts();
  check('click opens the dictionary card', c.card === 1, JSON.stringify(c));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  c = await counts();
  check('Escape closes the card', c.card === 0, JSON.stringify(c));
  check('…and stays in the reader', await inReader());

  /* 2. selection toolbar is a layer too --------------------------------------- */
  const keeper = await wordRect('keeper');
  await page.mouse.dblclick(keeper.x, keeper.y);
  await page.waitForTimeout(450);
  c = await counts();
  check('double click opens the selection toolbar', c.sel === 1, JSON.stringify(c));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  c = await counts();
  check('Escape closes the selection toolbar', c.sel === 0 && c.card === 0, JSON.stringify(c));
  check('…and stays in the reader', await inReader());

  /* 3. the menu bar is the last layer ----------------------------------------- */
  await page.keyboard.press('Enter');
  await page.waitForTimeout(350);
  c = await counts();
  check('Enter opens the reader chrome', c.chrome > 0, JSON.stringify(c));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(350);
  c = await counts();
  check('Escape closes the chrome', c.chrome === 0, JSON.stringify(c));
  check('…and stays in the reader', await inReader());

  /* 4. a bar raised by hovering counts as the same layer ---------------------- */
  await page.mouse.move(640, 854);
  await page.waitForTimeout(400);
  c = await counts();
  check('hovering the bottom edge raises the chrome', c.chrome > 0, JSON.stringify(c));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(350);
  c = await counts();
  check('Escape dismisses a hover-raised chrome', c.chrome === 0, JSON.stringify(c));
  check('…and stays in the reader', await inReader());
  // the probe must stay muted while the pointer stays in the band,
  await page.mouse.move(660, 852);
  await page.waitForTimeout(400);
  c = await counts();
  check('mousemove inside the band does not instantly re-raise it', c.chrome === 0, JSON.stringify(c));
  // …and come back to life once the pointer leaves it.
  await page.mouse.move(640, 430);
  await page.waitForTimeout(250);
  await page.mouse.move(640, 854);
  await page.waitForTimeout(400);
  c = await counts();
  check('leaving and re-entering the band raises it again', c.chrome > 0, JSON.stringify(c));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  /* 5. with nothing open, Escape leaves the book ------------------------------ */
  await page.screenshot({ path: path.join(SHOTS, '06-before-exit.png') });
  await page.mouse.move(640, 430);
  await page.waitForTimeout(200);
  check('nothing is open before the final Escape', (await counts()).chrome === 0);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  check('Escape with no overlay leaves the reader', !(await inReader()));
  const left = await page.evaluate(() => location.pathname);
  check('…to the library', left === '/', left);

  /* 6. scroll mode: the same layering, card first ---------------------------- */
  await page.evaluate(() => localStorage.setItem('epubmaker.readMode', 'scroll'));
  await page.goto(bookUrl);
  await page.waitForFunction(() => !!document.querySelector('.reader-content p'));
  await page.waitForTimeout(500);
  const h2 = await wordRect('harbour');
  if (h2) {
    await page.mouse.click(h2.x, h2.y);
    await page.waitForTimeout(450);
    check('scroll mode: click opens the card', (await counts()).card === 1);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
    check('scroll mode: Escape closes it and stays', (await counts()).card === 0 && (await inReader()));
  } else {
    check('scroll mode: found a word to click', false);
  }
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  check('scroll mode: second Escape leaves the reader', !(await inReader()));

  /* 7. typing in a field does not eject the reader --------------------------- */
  await page.goto(bookUrl);
  await page.waitForFunction(() => !!document.querySelector('.reader-content p'));
  await page.waitForTimeout(400);
  const noteField = await page.evaluate(() => {
    // Open the annotation popover is too involved here; the guard is the same
    // for any input, so an injected one stands in for it.
    const el = document.createElement('textarea');
    el.id = 'probe-input';
    document.querySelector('.reader-stage').appendChild(el);
    el.focus();
    return document.activeElement.id;
  });
  check('focused field is reachable', noteField === 'probe-input');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  check('Escape in a focused field keeps the reader open', await inReader());
  check('…and only drops focus', await page.evaluate(() => document.activeElement !== document.getElementById('probe-input')));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await browser.close();
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
