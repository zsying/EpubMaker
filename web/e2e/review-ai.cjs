const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
// The review card's AI gloss.
//
// Two words, two states:
//   * "would" was explained with AI while reading — its answer must already be
//     on the card once the gloss is revealed, with no network call;
//   * "garden" never was — the card must offer ✦ 查 AI 释义, and asking must
//     land the answer in the panel *and* leave it on the card afterwards.
//
// Also checks the rule the card exists for: nothing of the meaning (dictionary
// or AI) is on screen before 显示释义 is tapped.
//
// Run: node web/e2e/run.cjs review-ai
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';

const WOULD = {
  id: 'v1',
  term: 'would',
  surface: 'would',
  bookId: 'b1',
  chapterId: 'c1',
  offset: 0,
  context:
    'Back in 1961, when women wore shirtwaist dresses and joined garden clubs, nobody would have believed that her life was over.',
  status: 'learning',
  lookups: 3,
  reviews: 1,
  lastReviewedAt: '2026-10-28T02:00:00Z',
  intervalDays: 1,
  ease: 2.5,
  dueAt: '2026-10-29T02:00:00Z',
  streak: 1,
  lapses: 0,
  createdAt: '2026-10-27T02:47:48Z',
  updatedAt: '2026-10-28T02:00:00Z',
  bookTitle: 'Lessons in Chemistry',
  chapterTitle: 'Chapter 1: November 1961',
  phonetic: 'wʊd',
  translation: 'aux. 将会；愿意',
};

const GARDEN = {
  ...WOULD,
  id: 'v2',
  term: 'garden',
  surface: 'garden',
  context: 'They joined garden clubs and drove legions of children around in seatbeltless cars.',
  status: 'new',
  lookups: 1,
  reviews: 0,
  intervalDays: 0,
  dueAt: '2026-10-29T02:00:00Z',
  phonetic: 'ˈɡɑːdn',
  translation: 'n. 花园',
};

function mock(fx) {
  window.__asks = [];
  const backend = {
    VocabQueue: async () => fx.items,
    VocabStats: async () => ({ total: 2, new: 1, learning: 1, known: 0, ignored: 0, due: 2 }),
    AIExplainCached: async (word) => (word === 'would' ? fx.cached : null),
    ExplainInContext: async (word, sentence) => {
      window.__asks.push({ word, sentence });
      return fx.fresh;
    },
    GradeVocab: async (id) => ({ ...fx.items.find((it) => it.id === id), intervalDays: 6 }),
  };
  window.go = {
    app: {
      Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
      App: new Proxy({}, { get: () => async () => '' }),
    },
  };
}

const FX = {
  items: [WOULD, GARDEN],
  cached: {
    word: 'would',
    meaning: '（缓存）这里的 would 是过去将来时的意愿：当年没人会相信……',
    translation: '（缓存）1961 年，没人会相信她的生活已经结束了。',
    pos: 'aux.',
    note: '（缓存）与 back when 从句配合，表示从过去看将来。',
    cached: true,
    conversationId: 'cv-9',
  },
  fresh: {
    word: 'garden',
    meaning: '（新查）garden 这里是定语，garden clubs 指园艺俱乐部。',
    translation: '（新查）她们加入园艺俱乐部……',
    pos: 'n.',
    note: '',
    cached: false,
    conversationId: 'cv-10',
  },
};

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const cardText = (p) =>
  p.evaluate(() => {
    const card = document.querySelector('.review-card');
    if (!card) return null;
    return {
      text: card.textContent,
      ai: (document.querySelector('.review-card .dict-ai') || {}).textContent || '',
      ask: (document.querySelector('.review-ai-ask') || {}).textContent || '',
      trans: (document.querySelector('.review-trans') || {}).textContent || '',
      context: (document.querySelector('.review-context') || {}).textContent || '',
    };
  });

async function main() {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });

  // A phone, because that is where a pass is actually done and where the
  // fixed dock leaves the least room for the card.
  const page = await browser.newPage({ viewport: { width: 360, height: 758 }, hasTouch: true });
  await page.addInitScript(mock, FX);
  await page.goto(`${BASE}/vocab/review`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.review-card');

  /* ---------- 1. nothing is spoiled before the reveal ---------- */

  const before = await cardText(page);
  check('未揭晓时卡片只有单词', before.text.includes('would') && !before.trans, before.text.trim());
  check('未揭晓时没有释义', !before.trans, before.trans);
  check('未揭晓时不泄露 AI 答案', !before.ai && !before.ask, before.ai || before.ask);

  /* ---------- 2. a word that was explained before ---------- */

  await page.click('.review-primary');
  await page.waitForSelector('.dict-ai');
  const cached = await cardText(page);
  check('揭晓后释义出现', cached.trans.includes('将会'), cached.trans);
  check('查过的词，AI 释义直接显示在卡片上', cached.ai.includes('（缓存）'), cached.ai);
  check('AI 释义里有整句翻译', cached.ai.includes('整句'), cached.ai);
  check('AI 释义里有 note', cached.ai.includes('过去将来'), cached.ai);
  check('查过的词不再给「查 AI」入口', !(await page.$('.review-ai-ask')), 'no ✦ link');
  check(
    'AI 释义挂在原句下面，不是替代原句',
    cached.context.includes('shirtwaist') && cached.ai.includes('（缓存）'),
    cached.context.slice(0, 24),
  );

  const asked = await page.evaluate(() => window.__asks.length);
  check('显示缓存答案不发请求', asked === 0, `${asked} 次调用`);

  // The card must fit the phone: the fixed dock covers the bottom, and a block
  // that pushed the headword off the top would be a card you cannot read.
  const box = await page.evaluate(() => {
    const r = document.querySelector('.review-card').getBoundingClientRect();
    const dock = document.querySelector('.review-dock').getBoundingClientRect();
    return { top: Math.round(r.top), head: Math.round(document.querySelector('.review-word').getBoundingClientRect().top), dockTop: Math.round(dock.top), stage: document.querySelector('.main').scrollHeight };
  });
  check('卡片顶部没有被裁掉', box.head >= 0 && box.top >= -1, JSON.stringify(box));

  /* ---------- 3. the way into the transcript ---------- */

  await page.click('.dict-ai-open');
  await page.waitForURL(/\/ai\/cv-9/, { timeout: 6000 }).catch(() => {});
  check('「查看对话」进到这次对话', /\/ai\/cv-9/.test(page.url()), page.url());
  await page.goBack().catch(() => {});
  await page.waitForSelector('.review-card');
  await page.click('.review-primary');

  /* ---------- 4. a word nobody has asked about ---------- */

  await page.click('.review-grade.btn:not(.primary)'); // 不记得 → next card
  await page.waitForFunction(
    () => (document.querySelector('.review-word') || {}).textContent === 'garden',
    null,
    { timeout: 6000 },
  );
  const second = await cardText(page);
  check('下一张卡回到未揭晓状态', !second.trans && !second.ai && !second.ask, second.text.trim());

  await page.click('.review-primary');
  await page.waitForSelector('.review-ai-ask');
  const freshCard = await cardText(page);
  check('没查过的词给出「查 AI 释义」', freshCard.ask.includes('查 AI 释义'), freshCard.ask);
  check('没查过的词没有 AI 块', !freshCard.ai, freshCard.ai);

  await page.click('.review-ai-ask');
  await page.waitForSelector('.ai-sheet');
  const panel = await page.evaluate(() => ({
    meaning: (document.querySelector('.ai-explain') || {}).textContent || '',
    sentence: (document.querySelector('.ai-sentence') || {}).textContent || '',
    badge: document.querySelectorAll('.ai-cache-badge').length,
    asks: window.__asks.length,
    word: window.__asks[0] && window.__asks[0].word,
    sent: window.__asks[0] && window.__asks[0].sentence,
  }));
  check('点 ✦ 真的发起了请求', panel.asks === 1 && panel.word === 'garden', JSON.stringify(panel));
  check('请求带的是这张卡的句子', panel.sent === GARDEN.context, (panel.sent || '').slice(0, 30));
  check('面板里出现新答案', panel.meaning.includes('（新查）'), panel.meaning);
  check('面板顶部就引用了这句原句', panel.sentence.includes('garden clubs'), panel.sentence.slice(0, 30));
  check('新答案不标「缓存结果」', panel.badge === 0, String(panel.badge));

  await page.click('.ai-sheet-close');
  await page.waitForTimeout(300);
  const after = await cardText(page);
  check('关掉面板后答案留在卡片上', after.ai.includes('（新查）'), after.ai);
  check('答案留下后「查 AI」入口收起', !after.ask, after.ask);

  /* ---------- 5. grading still works with the block on the card ---------- */

  const dockVisible = await page.evaluate(() => {
    const d = document.querySelector('.review-dock').getBoundingClientRect();
    return d.bottom <= window.innerHeight + 1 && d.top > window.innerHeight * 0.4;
  });
  check('评分按钮仍在拇指区、没被卡片挤走', dockVisible);
  await page.click('.review-grade.primary');
  await page.waitForSelector('.review-done', { timeout: 6000 });
  const done = await page.evaluate(() => ({
    scores: document.querySelector('.review-done').textContent,
    page: document.body.textContent,
    grade: document.querySelectorAll('.review-grade').length,
  }));
  check(
    '评完进入结算页',
    done.scores.includes('认识') && done.scores.includes('不记得') && done.grade === 0,
    done.scores.trim().slice(0, 40),
  );
  check('结算页头写着本轮词数', done.page.includes('本轮 2 词'), '本轮 2 词');

  /* ---------- 6. a 460-character sentence: the card scrolls, it does not clip ---------- */

  const LONG =
    'Back in 1961, when women wore shirtwaist dresses and joined garden clubs and drove legions of children around in seatbeltless cars without giving it a second thought; back before anyone knew there\u2019d even be a sixties movement, much less one that its participants would spend the next sixty years chronicling; back when the big wars were over and the secret wars had just begun and people were starting to think fresh and believe everything was possible, the thirty-year-old mother of Madel';

  const tall = await browser.newPage({ viewport: { width: 360, height: 758 }, hasTouch: true });
  await tall.addInitScript(mock, { ...FX, items: [{ ...WOULD, id: 'v9', context: LONG }] });
  await tall.goto(`${BASE}/vocab/review`, { waitUntil: 'networkidle' });
  await tall.waitForSelector('.review-card');
  await tall.click('.review-primary');
  await tall.waitForSelector('.dict-ai');
  const tallBox = await tall.evaluate(() => {
    const main = document.querySelector('.main');
    main.scrollTop = 0;
    const word = document.querySelector('.review-word').getBoundingClientRect();
    const scrolled = main.scrollHeight > main.clientHeight + 4;
    main.scrollTop = main.scrollHeight;
    const ai = document.querySelector('.review-card .dict-ai').getBoundingClientRect();
    const dock = document.querySelector('.review-dock').getBoundingClientRect();
    return {
      wordTop: Math.round(word.top),
      scrolled,
      aiBottom: Math.round(ai.bottom),
      dockTop: Math.round(dock.top),
    };
  });
  check(
    '长句 + AI 块：卡片可滚动，词没有被顶出屏幕',
    tallBox.wordTop >= 0 && tallBox.scrolled,
    JSON.stringify(tallBox),
  );
  check(
    '滚到底时 AI 块不被固定底栏永久遮住',
    tallBox.aiBottom <= tallBox.dockTop + 2,
    JSON.stringify(tallBox),
  );
  await tall.close();

  await browser.close();
  const bad = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - bad}/${results.length} passed`);
  process.exit(bad ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
