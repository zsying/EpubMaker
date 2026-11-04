const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
/* A word the dictionary does not have must offer the AI, not just say so.
 *
 * Reported: 词库未收录的单词，应该有 AI 的提示 —— 这种词更需 AI 帮助解析。
 * Names, coinages and domain terms are exactly the words a reader needs help
 * with, so "未收录" alone ended the answer at the least useful place.
 *
  * Run: node web/e2e/run.cjs dictmiss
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

const SENTENCE =
  'Bobbi and I first met Melissa at a poetry night in town, where we were performing. ';
const HTML =
  '<h1>Chapter 1 · Poetry Night</h1>' +
  `<p>${SENTENCE}${'The room was small and the lights were low. '.repeat(6)}</p>` +
  `<p>${SENTENCE.repeat(4)}</p>`;

const FX = {
  book: {
    id: 'b1', title: '未收录验收', author: 'A', language: 'en', publisher: '', description: '',
    identifier: '', coverHref: null, coverUrl: null, sourceName: null, chapterCount: 1, tags: [],
    deletedAt: null, createdAt: '', updatedAt: '',
  },
  chapters: [{ id: 'c1', bookId: 'b1', index: 0, title: 'Chapter 1', href: 'c1.xhtml', updatedAt: '' }],
  toc: [{ href: 'c1.xhtml', title: 'Chapter 1' }],
  html: HTML,
};

const MOCK = (fx) => {
  window.__mock = { calls: { explain: 0, word: '', sentence: '' } };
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
    // Every lookup misses: this suite only cares about what the card does then.
    LookupWord: async (_b, _c, _o, word) => ({
      found: false, query: word, matched: word, lemmatized: false,
      entry: null, common: false, seenCount: 0, recorded: false, vocabId: '',
    }),
    GetAIConfig: async () => ({
      baseUrl: 'https://api.mock/v1', model: 'mock-gpt', keySet: true,
      keyHint: '…test', configured: true, presets: [],
    }),
    ExplainInContext: async (word, sentence) => {
      window.__mock.calls.explain++;
      window.__mock.calls.word = word;
      window.__mock.calls.sentence = sentence || '';
      return {
        word,
        meaning: `${word} 在这里是个人名，指叙述者的朋友。`,
        translation: '我和博比第一次遇见梅丽莎，是在城里的一个诗歌之夜活动上，当时我们正在那里表演。',
        pos: 'n.', note: '专有名词，首字母大写。', cached: false,
      };
    },
    ParseSentence: async () => ({ translation: '翻译', segments: [], notes: [], cached: false }),
    LogClient: async () => true,
    GetLogState: async () => ({ enabled: true, path: '/tmp/app.log', size: 0, count: 0, max: 1, trim: 1 }),
    ListLogEntries: async () => [],
  };
  window.go = { app: { Backend: backend } };
};

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  const page = await browser.newPage({ viewport: { width: 420, height: 820 }, hasTouch: true, isMobile: true });
  await page.addInitScript(MOCK, FX);
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('.library', { timeout: 8000 });

  await page.locator('.book-card').first().click();
  await page.waitForSelector('.reader-content p', { timeout: 8000 });
  await sleep(700);

  // A word that is on screen and, per the mock, in no dictionary. No need to
  // dodge the 点两侧翻页 strips: that switch is off by default (ADR-48), so a
  // tap here is a lookup unless the reader turned the zones on themselves.
  const pt = await page.evaluate(() => {
    const walker = document.createTreeWalker(
      document.querySelector('.reader-content'),
      NodeFilter.SHOW_TEXT,
    );
    let n;
    while ((n = walker.nextNode())) {
      const i = n.textContent.indexOf('Bobbi');
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + 5);
      const b = r.getBoundingClientRect();
      if (b.width > 0 && b.y > 80) return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    }
    return null;
  });
  check('the test word is on the page', !!pt);
  await page.mouse.click(pt.x, pt.y);
  await page.waitForSelector('.dict-card', { timeout: 6000 });

  const card = await page.evaluate(() => {
    const el = document.querySelector('.dict-card');
    return {
      text: (el.innerText || '').replace(/\s+/g, ' ').trim(),
      fallback: el.querySelectorAll('.ai-fallback').length,
      fallbackText: (el.querySelector('.ai-fallback')?.textContent || '').trim(),
    };
  });
  console.log('card:', JSON.stringify(card).slice(0, 220));
  check('the card says the word was not found', /未收录/.test(card.text), card.text);
  check('…and offers the AI right there', card.fallback === 1, card.text);
  check('the offer names the word', /Bobbi/.test(card.fallbackText), card.fallbackText);

  await page.locator('.dict-card .ai-fallback').click();
  await page.waitForSelector('.ai-sheet', { timeout: 8000 });
  await sleep(600);

  const after = await page.evaluate(() => ({
    card: document.querySelectorAll('.dict-card').length,
    meaning: (document.querySelector('.ai-explain')?.textContent || '').trim(),
    trans: (document.querySelector('.ai-trans')?.textContent || '').trim(),
    pos: (document.querySelector('.ai-pos')?.textContent || '').trim(),
    calls: window.__mock.calls,
  }));
  console.log('panel:', JSON.stringify(after).slice(0, 320));
  check('opening the panel closes the card', after.card === 0, String(after.card));
  check('the panel explains the word', /人名/.test(after.meaning), after.meaning);
  check('…and translates the sentence', after.trans.length > 10, after.trans);
  check('…and gives the part of speech', after.pos.length > 0, after.pos);
  check('the AI was asked once', after.calls.explain === 1, String(after.calls.explain));
  check('the question carried the word', after.calls.word === 'Bobbi', after.calls.word);
  check(
    'the question carried the whole sentence, not a fragment',
    after.calls.sentence.includes('Melissa') && after.calls.sentence.length > 40,
    after.calls.sentence.slice(0, 120),
  );

  /* ---- 词库未安装: the same offer must survive (the AI needs no dictionary) */
  await page.evaluate(() => {
    window.go.app.Backend.DictStatus = async () => ({ installed: false, path: '', entries: 0 });
  });
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('.library', { timeout: 8000 });
  await page.locator('.book-card').first().click();
  await page.waitForSelector('.reader-content p', { timeout: 8000 });
  await sleep(700);
  await page.mouse.click(pt.x, pt.y);
  await page.waitForSelector('.dict-card', { timeout: 6000 });
  const noDict = await page.evaluate(() => ({
    text: (document.querySelector('.dict-card').innerText || '').replace(/\s+/g, ' ').trim(),
    fallback: document.querySelectorAll('.dict-card .ai-fallback').length,
  }));
  check('with no dictionary installed the card still offers the AI', noDict.fallback === 1, JSON.stringify(noDict));

  console.log(`\n${passed}/${passed + failed} passed`);
  await browser.close();
  process.exit(failed === 0 ? 0 : 1);
})();
