// The word sheet, and the example sentence behind it.
//
// Two regressions, one script:
//
// 1. A 446-character stored context cut mid-word at both ends ("esses and joined
//    garden clubs … the thirty-year-old mother of Madel") — the old 220-char
//    cap. Re-cutting it from the chapter must return the whole 600-character
//    sentence the word actually sits in.
// 2. Tapping a notebook row used to leave for the book. It must open the sheet
//    instead, and the sheet must offer the way to the page and to the AI.
//
// Run: node web/e2e/run.cjs vocabcard
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP, __data = __e2e.DATA;
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';

// The real chapter the words came from (Lessons in Chemistry, ch.1), pulled off
// the phone: one paragraph, one 600-character sentence.
const XHTML = fs.readFileSync(__data + '/ch1.xhtml', 'utf8');
const HTML = XHTML.slice(XHTML.indexOf('<body>') + 6, XHTML.indexOf('</body>'));

// Exactly what the phone's notebook held for "would" before this change.
const LEGACY =
  'esses and joined garden clubs and drove legions of children around in seatbeltless cars without giving it a second thought; back before anyone knew there\u2019d even be a sixties movement, much less one that its participants would spend the next sixty years chronicling; back when the big wars were over and the secret wars had just begun and people were starting to think fresh and believe everything was possible, the thirty-year-old mother of Madel';
const FULL_START = 'Back in 1961, when women wore shirtwaist dresses';
const FULL_END = 'her life was over.';

function mock(fx) {
  window.__lookups = [];
  window.__fixes = [];
  // Built in the page: `addInitScript` serialises its argument, so a factory
  // function on the fixture would arrive as nothing at all.
  const item = {
    id: 'v1',
    term: 'would',
    surface: 'would',
    bookId: 'b1',
    chapterId: 'c1',
    offset: fx.offset,
    context: fx.legacy,
    status: 'new',
    lookups: 2,
    reviews: 0,
    lastReviewedAt: '',
    intervalDays: 0,
    ease: 2.5,
    dueAt: '',
    streak: 0,
    lapses: 0,
    createdAt: '2026-10-27T02:47:48Z',
    updatedAt: '2026-10-27T02:47:48Z',
    bookTitle: 'Lessons in Chemistry',
    chapterTitle: 'Chapter 1: November 1961',
    phonetic: 'wʊd',
    translation: 'aux. 将会；愿意',
  };
  const chapter = () => ({ title: 'Chapter 1', html: fx.html });
  const backend = {
    ListVocab: async () => ({ items: [item], total: 1, hasMore: false }),
    VocabStats: async () => ({ total: 1, new: 1, learning: 0, known: 0, ignored: 0, due: 0 }),
    VocabGlossGaps: async () => 0,
    SetVocabContext: async (id, context) => {
      window.__fixes.push(context);
      return true;
    },
    AIExplainCached: async () => window.__cachedAnswer || null,
    ExplainInContext: async (word, sentence) => ({
      word,
      meaning: '（AI）本句中 would 表示过去将来的意愿',
      translation: '（AI）整句译文',
      pos: 'aux.',
      note: '',
      cached: false,
      conversationId: 'cv-9',
    }),
    RenderChapter: async () => chapter(),
    ChapterSource: async () => chapter(),
    GetBook: async () => fx.book,
    ListBooks: async () => [fx.book],
    ListChapters: async () => fx.chapters,
    BookTOC: async () => fx.toc,
    GetProgress: async () => null,
    SaveProgress: async () => null,
    ListBookmarks: async () => [],
    ListAnnotations: async () => [],
    DictStatus: async () => ({ installed: true, path: '', entries: 770000 }),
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
          translation: 'aux. 将会',
          definition: '',
          pos: 'aux',
          tag: '',
          collins: 3,
          frq: 90,
          bnc: 90,
        },
        common: false,
        seenCount: 2,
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

const FX = {
  html: HTML,
  legacy: LEGACY,
  offset: 0,
  book: {
    id: 'b1',
    title: 'Lessons in Chemistry',
    author: 'Bonnie Garmus',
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
  chapters: [
    { id: 'c1', bookId: 'b1', index: 0, title: 'Chapter 1: November 1961', href: 'c1.xhtml', updatedAt: '' },
  ],
  toc: [{ href: 'c1.xhtml', title: 'Chapter 1: November 1961' }],
};

async function main() {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });

  /* ---------- 1. the sentence the reader is given at lookup time ---------- */

  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.addInitScript(mock, FX);
  await page.goto(`${BASE}/books/b1/read`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.reader-content p');

  const spot = await page.evaluate(() => {
    const root = document.querySelector('.reader-content');
    const p = Array.from(root.querySelectorAll('p')).find((el) =>
      el.textContent.includes('seatbeltless'),
    );
    const node = p.firstChild;
    const at = node.textContent.indexOf('would');
    const r = document.createRange();
    r.setStart(node, at);
    r.setEnd(node, at + 5);
    const b = r.getBoundingClientRect();
    // The offset the notebook stores is counted through the WHOLE chapter, not
    // through the paragraph: measure it with a range from the root.
    const upto = document.createRange();
    upto.setStart(root, 0);
    upto.setEnd(node, at);
    return {
      chapterOffset: upto.toString().length,
      x: Math.round(b.left + b.width / 2),
      y: Math.round(b.top + b.height / 2),
    };
  });
  FX.offset = spot.chapterOffset;
  await page.mouse.click(spot.x, spot.y);
  await page.waitForFunction(() => window.__lookups.length > 0, null, { timeout: 6000 });
  const ctx = await page.evaluate(() => window.__lookups[0].context);
  check('查词时上下文从句子开头开始', ctx.startsWith(FULL_START), ctx.slice(0, 40));
  check('查词时上下文到句号结束', ctx.trimEnd().endsWith(FULL_END), ctx.slice(-28));
  check('上下文完整包含触发词', ctx.includes('seatbeltless'));
  check('整句 583 字符没有被截', ctx.length >= 560, `${ctx.length} 字符`);
  const lookOffset = await page.evaluate(() => window.__lookups[0].offset);
  check('查词记录的偏移与章节一致', lookOffset === spot.chapterOffset, `${lookOffset} / ${spot.chapterOffset}`);
  await page.close();

  /* ---------- 2. the notebook row, the sheet, the AI, 定位原文 ---------- */

  const p2 = await browser.newPage({ viewport: { width: 420, height: 860 } });
  await p2.addInitScript(mock, FX);
  await p2.goto(`${BASE}/vocab`, { waitUntil: 'networkidle' });
  await p2.waitForSelector('.note-card');

  const clamp = await p2.$eval('.note-card-text', (el) =>
    getComputedStyle(el).webkitLineClamp,
  );
  check('列表例句显示 5 行（原来 3 行）', clamp === '5', clamp);

  // The repair path: the row's stored fragment is re-cut from the chapter and
  // saved, without the reader doing anything.
  await p2.waitForFunction(() => window.__fixes.length > 0, null, { timeout: 8000 }).catch(() => {});
  const fixed = await p2.evaluate(() => window.__fixes[0] || '');
  check('旧例句被重新从章节里切出来', fixed.startsWith(FULL_START) && fixed.endsWith(FULL_END));
  check('重切结果写回了后端', fixed.length >= 560, `${fixed.length} 字符`);

  await p2.waitForFunction(
    () => (document.querySelector('.note-card-text')?.textContent || '').includes('her life was over'),
    null,
    { timeout: 6000 },
  ).catch(() => {});
  const rowText = await p2.$eval('.note-card-text', (el) => el.textContent);
  check('列表卡片显示完整句子', rowText.trimEnd().endsWith(FULL_END), rowText.slice(-24));

  await p2.click('.note-card-main');
  await p2.waitForSelector('.vocab-sheet');
  check('点词打开单词卡片，不再进原文', new URL(p2.url()).pathname === '/vocab', p2.url());

  const quote = await p2.$eval('.vocab-sheet-quote p', (el) => el.textContent);
  check('卡片里的原句完整', quote.startsWith(FULL_START) && quote.trimEnd().endsWith(FULL_END));
  const marked = await p2.$eval('.vocab-sheet-quote mark', (el) => el.textContent).catch(() => '');
  check('原句里标出了这个词', marked.toLowerCase() === 'would', marked);
  const links = await p2.evaluate(() => ({
    items: [...document.querySelectorAll('.vocab-sheet-links .vocab-sheet-link')].map((e) =>
      e.textContent.trim(),
    ),
    buttons: document.querySelectorAll('.vocab-sheet-links .btn').length,
  }));
  check(
    '卡片底部是「定位原文」和「AI 解释」两条文字链接',
    links.items.length === 2 &&
      links.items.some((b) => b.includes('定位原文')) &&
      links.items.some((b) => b.includes('AI')),
    links.items.join(' | '),
  );
  check('不是按钮（没有 .btn）', links.buttons === 0, String(links.buttons));

  await p2.locator('.vocab-sheet-links .vocab-sheet-link', { hasText: 'AI' }).click();
  await p2.waitForSelector('.ai-sheet');
  const meaning = await p2.$eval('.ai-explain', (el) => el.textContent);
  check('卡片里能查 AI', meaning.includes('过去将来'), meaning);
  const chat = await p2.$$eval('.ai-open-chat', (els) => els.length);
  check('AI 结果带「查看完整对话」', chat === 1, String(chat));

  // The 583-character sentence is quoted, not reprinted: folded to four lines
  // with a way to open it, so the answer starts on the first screen.
  const folded = await p2.$eval('.ai-sentence', (el) => ({
    folded: el.classList.contains('is-folded'),
    shown: el.clientHeight,
    whole: el.scrollHeight,
  }));
  const moreBtn = await p2.$$eval('.ai-sentence-more', (els) => els.map((e) => e.textContent));
  check('面板里的长句折成 4 行', folded.folded && folded.shown < folded.whole, JSON.stringify(folded));
  check('折叠有「展开整句」', moreBtn.length === 1 && moreBtn[0].includes('展开'), moreBtn.join('|'));
  await p2.click('.ai-sentence-more');
  await p2.waitForTimeout(200);
  const opened = await p2.$eval('.ai-sentence', (el) => ({
    folded: el.classList.contains('is-folded'),
    shown: el.clientHeight,
    whole: el.scrollHeight,
    text: el.textContent.length,
  }));
  check(
    '展开后整句都在，文字没被改',
    !opened.folded && opened.text >= 560 && opened.shown >= opened.whole - 2,
    JSON.stringify(opened),
  );
  const stillThere = await p2.$eval('.ai-explain', (el) => el.textContent.length);
  check('展开没有把答案挤掉', stillThere > 0, `${stillThere} 字`);

  await p2.click('.ai-sheet-close');
  await p2.waitForTimeout(300);
  check('关掉 AI 面板回到单词卡片', (await p2.$$('.vocab-sheet')).length === 1);

  await p2.locator('.vocab-sheet-links .vocab-sheet-link', { hasText: '定位原文' }).click();
  await p2.waitForURL(/\/books\/b1\/read\/c1/, { timeout: 6000 }).catch(() => {});
  check('卡片里的「定位原文」进正文章节', /\/books\/b1\/read\/c1/.test(p2.url()), p2.url());

  /* ---------- 4. a word whose AI answer is already on the device ---------- */
  // The card shows the answer itself, so a second door to it would be noise.
  const p3 = await browser.newPage({ viewport: { width: 420, height: 860 } });
  await p3.addInitScript(mock, FX);
  await p3.addInitScript(() => {
    window.__cachedAnswer = {
      word: 'would',
      meaning: '（缓存）本句中 would 表示过去将来的意愿',
      translation: '（缓存）整句译文',
      pos: 'aux.',
      note: '',
      cached: true,
      conversationId: 'cv-9',
    };
  });
  await p3.goto(`${BASE}/vocab`, { waitUntil: 'networkidle' });
  await p3.waitForSelector('.note-card-main');
  await p3.waitForTimeout(1500); // the repair pass rewrites the row behind it
  await p3.click('.note-card-main');
  await p3.waitForSelector('.vocab-sheet');
  await p3.waitForTimeout(400);
  const answered = await p3.evaluate(() => ({
    gloss: (document.querySelector('.dict-ai-meaning') || {}).textContent || '',
    links: [...document.querySelectorAll('.vocab-sheet-links .vocab-sheet-link')].map((e) =>
      e.textContent.trim(),
    ),
  }));
  check('问过的词，答案直接躺在卡片里', answered.gloss.includes('缓存'), answered.gloss);
  check(
    '答案在卡片里时不再给 AI 链接，只留定位原文',
    answered.links.length === 1 && answered.links[0] === '定位原文',
    answered.links.join(' | '),
  );
  await p3.close();

  await browser.close();
  const bad = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - bad}/${results.length} passed`);
  process.exit(bad ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
