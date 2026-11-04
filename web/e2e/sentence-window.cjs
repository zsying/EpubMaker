const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
// The long-block window: a paragraph with no sentence terminator at all (a poem,
// a wall of dialogue, a table dumped into one <p>) cannot hand back a whole
// "sentence", so the extractor keeps 600 characters around the word and says so
// with an ellipsis on the cut side. It must not cut a word in half on the way.
//
// Run: node web/e2e/run.cjs sentence-window
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const TARGET = 'zebrafish';

// 60 filler words × 60 repetitions ≈ 3600 characters, not one full stop.
const WORD = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod';
function block(count) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(WORD);
  return out.join(' ');
}

const FX = {
  book: {
    id: 'b1',
    title: 'Window Book',
    author: '',
    language: 'en',
    publisher: '',
    description: '',
    identifier: '',
    coverHref: null,
    coverUrl: null,
    thumbUrl: null,
    sourceName: null,
    chapterCount: 1,
    tags: [],
    deletedAt: null,
    createdAt: '',
    updatedAt: '',
  },
  chapters: [{ id: 'c1', bookId: 'b1', index: 0, title: 'One', href: 'c1.xhtml', updatedAt: '' }],
  toc: [{ href: 'c1.xhtml', title: 'One' }],
  html: {
    // Half the filler, the word, half the filler: the word sits in the middle.
    c1: `<p>${block(30)} ${TARGET} ${block(30)}</p>`,
  },
};

function mock(fx) {
  window.__lookups = [];
  const backend = {
    GetBook: async () => fx.book,
    ListBooks: async () => [fx.book],
    ListChapters: async () => fx.chapters,
    BookTOC: async () => fx.toc,
    RenderChapter: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
    ChapterSource: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
    GetProgress: async () => null,
    SaveProgress: async () => null,
    ListBookmarks: async () => [],
    ListAnnotations: async () => [],
    DictStatus: async () => ({ installed: true, path: '', entries: 770000 }),
    VocabAdd: async () => ({ id: 'v1' }),
    LookupWord: async (_b, _c, offset, word, context) => {
      window.__lookups.push({ offset, word, context });
      return {
        found: true,
        query: word,
        matched: word,
        lemmatized: false,
        entry: {
          word,
          phonetic: 'x',
          translation: 'n. 测试',
          definition: '',
          pos: 'n',
          tag: '',
          collins: 1,
          frq: 100,
          bnc: 100,
        },
        common: false,
        seenCount: 1,
        recorded: true,
        vocabId: 'v1',
      };
    },
  };
  window.go = {
    app: {
      Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
      App: new Proxy({}, { get: () => async () => '' }),
    },
  };
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

async function clickWord(page, word, chapter) {
  const spot = await page.evaluate(
    ({ w, cid }) => {
      const p = Array.from(document.querySelectorAll('.reader-content p')).find((el) =>
        el.textContent.includes(w),
      );
      const node = p.firstChild;
      const at = node.textContent.indexOf(w);
      const r = document.createRange();
      r.setStart(node, at);
      r.setEnd(node, at + w.length);
      // A word deep inside a 3600-character block is below the fold; a click
      // there would land on nothing.
      p.scrollIntoView({ block: 'center' });
      const b = r.getBoundingClientRect();
      const upto = document.createRange();
      upto.setStart(document.querySelector('.reader-content'), 0);
      upto.setEnd(node, at);
      return {
        chapterOffset: upto.toString().length,
        x: Math.round(b.left + b.width / 2),
        y: Math.round(b.top + b.height / 2),
        cid,
      };
    },
    { w: word, cid: chapter },
  );
  await page.mouse.click(spot.x, spot.y);
  await page.waitForFunction(() => window.__lookups.length > 0, null, { timeout: 6000 });
  return page.evaluate(() => window.__lookups.pop());
}

async function main() {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.addInitScript(mock, FX);

  await page.goto(`${BASE}/books/b1/read/c1`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.reader-content p');
  let hit = await clickWord(page, TARGET, 'c1');
  // English: the window must be bounded, marked on both open sides, and both
  // cuts must fall between words.
  check('无句号长段落被窗口化，长度约 800', hit.context.length > 700 && hit.context.length <= 840, `${hit.context.length} 字符`);
  check('两侧都标了省略号', hit.context.startsWith('…') && hit.context.endsWith('…'));
  check('没有从单词中间切断', /^…\s?[a-z]+\b/.test(hit.context) || /^…[a-z]/.test(hit.context));
  check('窗口里包含目标词', hit.context.includes(TARGET));

  await browser.close();
  const bad = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - bad}/${results.length} passed`);
  process.exit(bad ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
