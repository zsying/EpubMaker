const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
/* Where the word card lands when it grows after opening.
 *
 * The card is placed by `placeOverlay` from its measured height. A word that was
 * asked about before opens short (dictionary entry only) and then grows by a
 * whole AI block a moment later — and that second height was never measured, so
 * the clamp that keeps the card inside the window was computed against the
 * small one. Near the bottom of the page the card then hangs off the screen with
 * its last lines unreadable.
 *
 * This suite drives that exact sequence: a word in the last line of the page,
 * scrolled to sit just above the bottom edge, whose cached AI answer arrives
 * 250 ms after the card opens.
 *
  * Run: node web/e2e/run.cjs cardplace
 */
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const W = 420;
const H = 758;
const EDGE = 8;

let pass = 0;
let fail = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log('  ok   ' + name);
  } else {
    fail++;
    console.log('  FAIL ' + name + (detail ? ' — ' + detail : ''));
  }
}

const FILLER =
  'The closeness and familiarity of a family relationship is more than sufficient ' +
  'to push aside all thoughts of sexual relations, and for those who do find ' +
  'themselves aroused by a member of their close family, social disapproval ' +
  'normally leaves such thoughts where they began. ';
const HTML =
  '<h1>Introduction</h1>' +
  `<p>${FILLER.repeat(3)}</p>` +
  `<p>${FILLER.repeat(3)}</p>` +
  `<p>${FILLER.repeat(2)}In some cases, however, such thoughts rise to the level of fantasies.</p>`;

const BOOK = {
  id: 'b1', title: '性', author: 'A', language: 'en', publisher: '', description: '',
  identifier: '', coverHref: null, coverUrl: null, sourceName: null, chapterCount: 1,
  tags: [], deletedAt: null, createdAt: '', updatedAt: '',
};

// The answer the card will grow by. Long on purpose: it is what used to push the
// card's bottom past the window edge.
const ANSWER = {
  word: 'fantasies',
  meaning:
    '在本句中指停留在想象中的性幻想，并未付诸行动：社会的不赞同把这类念头限制在想象里，' +
    '而不是让它们变成现实中的行为。注意 thoughts 与 fantasies 之间的 of 结构，' +
    '它说明幻想是这些念头的内容而不是另一样东西。',
  translation:
    '而对于那些确实会对近亲产生性唤起或吸引力的人来说，社会的谴责通常使这类念头只停留在幻想层面。',
  pos: 'n.',
  note: 'leave sth on the level of… 表示“使某事只停留在……层面”。',
  cached: true,
  conversationId: 'cv-9',
};

// Everything the mock needs travels in `fx`: addInitScript serialises the
// function and drops its closure, so a module-level constant read inside it is
// `undefined` in the page (a blank screen, no error).
const FX = { book: BOOK, html: HTML, answer: ANSWER };

const MOCK = (fx) => {
  window.__mock = { cachedCalls: 0, lookups: 0 };
  const backend = {
    GetBook: async () => fx.book,
    ListBooks: async () => [fx.book],
    ListChapters: async () => [
      { id: 'c1', bookId: 'b1', index: 0, title: 'Introduction', href: 'c1.xhtml', updatedAt: '' },
    ],
    BookTOC: async () => [{ href: 'c1.xhtml', title: 'Introduction' }],
    RenderChapter: async () => ({ title: '', html: fx.html }),
    ChapterSource: async () => ({ title: 'Introduction', html: fx.html }),
    GetProgress: async () => null,
    SaveProgress: async () => null,
    ListBookmarks: async () => [],
    ListAnnotations: async () => [],
    ListAllAnnotations: async () => [],
    DictStatus: async () => ({ installed: true, path: '', entries: 770000 }),
    LookupWord: async (_b, _c, _o, word, context) => {
      window.__mock.lookups++;
      return {
        found: true,
        query: word,
        matched: word,
        lemmatized: true,
        entry: {
          word,
          phonetic: 'ˈfæntəsi',
          translation: 'n. 1.想象，幻想的产物 2.幻想，胡思乱想',
          definition: '',
          pos: 'n',
          tag: '',
          collins: 2,
          frq: 3000,
          bnc: 3000,
        },
        base: { word: 'fantasy', phonetic: 'ˈfæntəsi', translation: 'n. 想象；幻想' },
        common: false,
        seenCount: 2,
        recorded: false,
        vocabId: '',
        context,
      };
    },
    // The card reads the cache the moment it opens; a delay here is what the
    // real device has too (SQLite query + IPC), and it is what makes the card
    // paint once at its short height before growing.
    AIExplainCached: async () => {
      window.__mock.cachedCalls++;
      await new Promise((r) => setTimeout(r, 250));
      return window.__noCache ? null : fx.answer;
    },
    ExplainInContext: async (word) => ({ ...fx.answer, word, cached: false }),
    GetAIConfig: async () => ({
      baseUrl: 'https://api.mock/v1',
      model: 'mock-gpt',
      keySet: true,
      keyHint: '…test',
      configured: true,
      presets: [],
    }),
    ListVocab: async () => ({ items: [], total: 0, hasMore: false }),
  };
  window.go = {
    app: {
      Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
      App: new Proxy({}, { get: () => async () => '' }),
    },
  };
};

/** Puts `needle` where the reader would have to look for it: near the bottom
 * edge, which is where the card has no room left to grow into. */
async function parkWordNearBottom(page, needle, fraction) {
  return page.evaluate(
    ({ needle, fraction }) => {
      const main = document.querySelector('.reader-main');
      const root = document.querySelector('.reader-content');
      const find = () => {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const t = node.textContent || '';
          const i = t.indexOf(needle);
          if (i < 0) continue;
          const r = document.createRange();
          r.setStart(node, i);
          r.setEnd(node, i + needle.length);
          const b = r.getBoundingClientRect();
          if (b.width === 0) continue;
          return b;
        }
        return null;
      };
      let b = find();
      if (!b) return null;
      const want = window.innerHeight * fraction;
      main.scrollTo({ top: Math.max(0, main.scrollTop + b.bottom - want), behavior: 'auto' });
      b = find();
      if (!b) return null;
      const inside = b.top > 0 && b.bottom < window.innerHeight;
      return {
        x: Math.round(b.left + b.width / 2),
        y: Math.round(b.top + b.height / 2),
        top: Math.round(b.top),
        bottom: Math.round(b.bottom),
        vh: window.innerHeight,
        inside,
      };
    },
    { needle, fraction },
  );
}

function cardBox(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.dict-card');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      top: Math.round(r.top),
      bottom: Math.round(r.bottom),
      height: Math.round(r.height),
      vh: window.innerHeight,
      visibility: cs.visibility,
      hasAnswer: !!el.querySelector('.dict-ai'),
      text: (el.textContent || '').trim().length,
      scrollable: el.scrollHeight > el.clientHeight + 1,
    };
  });
}

const inside = (b) => b && b.top >= EDGE - 1 && b.bottom <= b.vh - EDGE + 1;

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });

  /* ---------- 1. a word at the bottom, whose answer is already cached -------- */
  const page = await browser.newPage({ viewport: { width: W, height: H } });
  page.on('pageerror', (e) => console.log('  PAGEERROR', e.message.slice(0, 200)));
  await page.addInitScript(() => {
    try {
      localStorage.setItem('epubmaker.readMode.v2', 'scroll');
    } catch {
      /* first navigation has no origin yet on some builds */
    }
  });
  await page.addInitScript(MOCK, FX);
  await page.goto(`${BASE}/books/b1/read/c1`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.reader-content p');
  await page.waitForTimeout(400);

  const spot = await parkWordNearBottom(page, 'fantasies', 0.84);
  check('the word sits near the bottom edge', !!spot && spot.inside, JSON.stringify(spot));

  await page.mouse.click(spot.x, spot.y);
  await page.waitForSelector('.dict-card', { timeout: 5000 });
  await page.waitForTimeout(60);
  const short = await cardBox(page);
  check('the card opens inside the window', inside(short), JSON.stringify(short));

  // The cached answer arrives and the card grows by a whole block.
  await page.waitForSelector('.dict-card .dict-ai', { timeout: 4000 });
  await page.waitForTimeout(300);
  const grown = await cardBox(page);
  check('the card did grow when the answer arrived', grown.height > short.height + 20,
    `${short.height} → ${grown.height}`);
  check('the answer is the cached one', /停留在想象中/.test(
    await page.evaluate(() => (document.querySelector('.dict-ai-meaning') || {}).textContent || ''),
  ));
  check('the grown card is still inside the window', inside(grown), JSON.stringify(grown));
  check('nothing is left hanging under the bottom edge', grown.bottom <= grown.vh - EDGE + 1,
    `bottom ${grown.bottom} / vh ${grown.vh}`);
  check('the card stays visible (no blank frame)', grown.visibility === 'visible', grown.visibility);
  // Not just "inside": it must not sit on top of the word it is explaining.
  // Growing off the bottom of the page, the only place left is above the word.
  check('and it settles above the word instead of burying it', grown.top < spot.top,
    `card ${grown.top} / word ${spot.top}`);
  // Whatever does not fit vertically has to be reachable by scrolling the card.
  check(
    'content that no longer fits is scrollable, not clipped away',
    grown.bottom <= grown.vh - EDGE + 1 && (grown.scrollable || grown.height <= H * 0.62 + 1),
    JSON.stringify({ h: grown.height, scrollable: grown.scrollable }),
  );

  await page.close();

  /* ---------- 2. the same card at the top of the page ----------------------- */
  // Growing downwards is harmless there, so this is the control: the fix must not
  // move a card that was already fine.
  const p2 = await browser.newPage({ viewport: { width: W, height: H } });
  await p2.addInitScript(() => {
    try {
      localStorage.setItem('epubmaker.readMode.v2', 'scroll');
    } catch {
      /* ignore */
    }
  });
  await p2.addInitScript(MOCK, FX);
  await p2.goto(`${BASE}/books/b1/read/c1`, { waitUntil: 'networkidle' });
  await p2.waitForSelector('.reader-content p');
  await p2.waitForTimeout(400);
  // A word from the first paragraph: the last one can only sit near the bottom,
  // the page has nowhere further to scroll.
  const top = await parkWordNearBottom(p2, 'closeness', 0.18);
  check('the word sits near the top edge', !!top && top.inside, JSON.stringify(top));
  await p2.mouse.click(top.x, top.y);
  await p2.waitForSelector('.dict-card', { timeout: 5000 });
  await p2.waitForSelector('.dict-card .dict-ai', { timeout: 4000 });
  await p2.waitForTimeout(300);
  const high = await cardBox(p2);
  check('a card near the top stays inside too', inside(high), JSON.stringify(high));
  check('and it opens downwards, under the word', high.top > top.top, `${high.top} vs ${top.top}`);
  await p2.close();

  /* ---------- 3. a word with no cached answer ------------------------------ */
  // Nothing grows, so the card must land where it always did.
  const p3 = await browser.newPage({ viewport: { width: W, height: H } });
  await p3.addInitScript(() => {
    try {
      localStorage.setItem('epubmaker.readMode.v2', 'scroll');
    } catch {
      /* ignore */
    }
  });
  // A word that never went through the AI: the cache read misses.
  await p3.addInitScript(() => {
    window.__noCache = true;
  });
  await p3.addInitScript(MOCK, FX);
  await p3.goto(`${BASE}/books/b1/read/c1`, { waitUntil: 'networkidle' });
  await p3.waitForSelector('.reader-content p');
  await p3.waitForTimeout(400);
  const spot3 = await parkWordNearBottom(p3, 'fantasies', 0.84);
  await p3.mouse.click(spot3.x, spot3.y);
  await p3.waitForSelector('.dict-card', { timeout: 5000 });
  await sleep(600);
  const plain = await cardBox(p3);
  check('a card with nothing to grow into is placed as before', inside(plain), JSON.stringify(plain));
  check('and it carries no AI block', !plain.hasAnswer, JSON.stringify(plain));
  await p3.close();

  await browser.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
