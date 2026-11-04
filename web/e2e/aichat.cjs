/* AI conversations page + word-card cached gloss + link back into the transcript
 * — acceptance run.
 *
 * The features under test:
 *   1. the AI tab lists the transcripts (a lookup is one conversation), one
 *      page at a time, and it has no back chevron (it is a top-level tab);
 *   2. opening a row shows the whole transcript, system prompt included, with
 *      JSON answers laid out as facts and the raw object one tap away;
 *   3. the composer is pinned to the bottom of the room and does not move with
 *      the transcript;
 *   4. a conversation can be continued, and 新对话 turns /ai/new into the real
 *      conversation URL;
 *   5. a word card opens with the AI gloss already showing when that exact
 *      word + sentence was explained before (cache read, no network), and both
 *      the card and the AI panel can jump to the full conversation;
 *   6. rows are deleted by swiping left, not by a button on every row.
 *
  * Run: node web/e2e/run.cjs aichat
 */
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const { chromium } = require('playwright-core');

const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    passed++;
    console.log('  ok   ' + name + (detail ? ' — ' + detail : ''));
  } else {
    failures.push(name);
    console.log('  FAIL ' + name + (detail ? ' — ' + detail : ''));
  }
}

const now = new Date().toISOString();
const SYS_LOOKUP = '你是英语阅读助手。读者正在读原版书，遇到了一个词，给你这个词和它所在的句子。';

const CONV = {
  c1: {
    id: 'c1',
    title: 'harbour',
    origin: 'lookup',
    createdAt: now,
    updatedAt: now,
    messages: [
      { id: 'm1', conversationId: 'c1', role: 'system', content: SYS_LOOKUP, createdAt: now },
      {
        id: 'm2',
        conversationId: 'c1',
        role: 'user',
        content: '单词：harbour\n句子：The boat came into the harbour.',
        createdAt: now,
      },
      {
        id: 'm3',
        conversationId: 'c1',
        role: 'assistant',
        // The real shape: the prompt asks for JSON, so this is what the
        // provider returned and what the transcript stores.
        content: '{"meaning":"港湾，这里指港口","translation":"船开进了港湾。"}',
        createdAt: now,
      },
    ],
  },
  c2: {
    id: 'c2',
    title: '虚拟语气怎么用？',
    origin: 'manual',
    createdAt: now,
    updatedAt: now,
    messages: [
      { id: 'n1', conversationId: 'c2', role: 'system', content: '你是 EpubMaker 的英语阅读助手。', createdAt: now },
      { id: 'n2', conversationId: 'c2', role: 'user', content: '虚拟语气怎么用？', createdAt: now },
      {
        id: 'n3',
        conversationId: 'c2',
        role: 'assistant',
        content: '虚拟语气表示与事实相反的假设。',
        createdAt: now,
      },
    ],
  },
};

// A long transcript, for the "composer does not move" check: it has to
// overflow, or pinning cannot be told apart from "it just fits".
CONV.c3 = {
  id: 'c3',
  title: '长对话',
  origin: 'manual',
  createdAt: now,
  updatedAt: now,
  messages: [{ id: 'l0', conversationId: 'c3', role: 'system', content: '你是英语阅读助手。', createdAt: now }],
};
for (let i = 1; i <= 14; i++) {
  CONV.c3.messages.push(
    {
      id: 'l' + i + 'u',
      conversationId: 'c3',
      role: 'user',
      content: '第 ' + i + ' 个问题：这一段的时态为什么这样用？',
      createdAt: now,
    },
    {
      id: 'l' + i + 'a',
      conversationId: 'c3',
      role: 'assistant',
      content: '第 ' + i + ' 个回答：因为叙事视角在过去，主语的动作先于另一个过去动作发生。'.repeat(2),
      createdAt: now,
    },
  );
}

// The backend humanises the preview (JSON answers would otherwise show their
// braces), so the mock does the same — the page under test is the list, not the
// Go side of this.
const previewOf = (content = '') => {
  const t = content.trim();
  if (t.startsWith('{')) {
    try {
      const o = JSON.parse(t);
      for (const k of ['meaning', 'summary', 'translation', 'text', 'note', 'gloss']) {
        if (typeof o[k] === 'string' && o[k].trim()) return o[k];
      }
    } catch {
      /* not JSON after all */
    }
  }
  return t;
};
const LIST = [CONV.c1, CONV.c2, CONV.c3].map((c) => ({
  id: c.id,
  title: c.title,
  origin: c.origin,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
  count: c.messages.length,
  preview: previewOf((c.messages[c.messages.length - 1] || {}).content).slice(0, 24),
}));
// Pad past one page, so "the first request is a slice" is provable.
for (let i = 4; i <= 32; i++) {
  LIST.push({
    id: 'c' + i,
    title: '对话 ' + i,
    origin: 'manual',
    createdAt: now,
    updatedAt: now,
    count: 3,
    preview: '第 ' + i + ' 条',
  });
}

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });

  await page.addInitScript(
    ({ fx, list, conv }) => {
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
      window.__chat = { sends: [], explainCached: [], pages: [], deleted: [] };
      const backend = {
        GetBook: async () => fx.book,
        ListBooks: async () => [fx.book],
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
        VocabStats: async () => ({ total: 0, new: 0, learning: 0, known: 0, ignored: 0 }),
        ListVocab: async () => ({ items: [], total: 0, hasMore: false }),
        Vocabulary: async () => [],

        // ---- the feature under test ----
        // Paged, like the real backend: the page must not ask for everything.
        AIPromptList: async () => [
          {
            id: 'sys-chat',
            name: '对话',
            content: '默认对话提示词：跟随 LLM 配置的开场。',
            system: true,
            createdAt: '',
            updatedAt: '',
          },
          {
            id: 'p1',
            name: '苏格拉底式',
            content: '你用反问引导读者自己得出答案，不给直接结论。',
            system: false,
            createdAt: '',
            updatedAt: '',
          },
        ],
        // 签名与后端一致：AIConversations(origin, keyword, offset, limit)。
        // 过滤走同一条路径，搜索/分类的断言才不会绕过真实形状。
        AIConversations: async (origin, keyword, offset, limit) => {
          window.__chat.pages.push({ origin: origin || '', keyword: keyword || '', offset, limit });
          const rows = list.filter((c) => {
            if (origin && c.origin !== origin) return false;
            const k = (keyword || '').trim().toLowerCase();
            if (!k) return true;
            return (c.title + ' ' + (c.preview || '')).toLowerCase().includes(k);
          });
          const start = offset || 0;
          const size = limit || 30;
          const slice = rows.slice(start, start + size);
          return { items: slice, total: rows.length, hasMore: start + slice.length < rows.length };
        },
        // Deep copy on read: the real transport serialises, and handing the
        // page the mock's live array makes a send look duplicated (the store
        // and the component would both append the same turn to one array).
        AIConversation: async (id) => (conv[id] ? JSON.parse(JSON.stringify(conv[id])) : null),
        AIConversationDelete: async (id) => {
          window.__chat.deleted.push(id);
          const i = list.findIndex((c) => c.id === id);
          if (i >= 0) list.splice(i, 1);
          return true;
        },
        AIChatSend: async (id, text, promptId = '') => {
          const cid = id || 'c-new';
          window.__chat.sends.push({ id, text, promptId });
          if (!conv[cid]) {
            conv[cid] = {
              id: cid,
              title: text.slice(0, 40),
              origin: 'manual',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              messages: [],
            };
          }
          conv[cid].messages.push(
            {
              id: 'u' + window.__chat.sends.length,
              conversationId: cid,
              role: 'user',
              content: text,
              createdAt: new Date().toISOString(),
            },
            {
              id: 'a' + window.__chat.sends.length,
              conversationId: cid,
              role: 'assistant',
              content: '这是模型的回答：' + text.slice(0, 8),
              createdAt: new Date().toISOString(),
            },
          );
          return {
            conversationId: cid,
            user: {
              id: 'u' + window.__chat.sends.length,
              conversationId: cid,
              role: 'user',
              content: text,
              createdAt: new Date().toISOString(),
            },
            assistant: {
              id: 'a' + window.__chat.sends.length,
              conversationId: cid,
              role: 'assistant',
              content: '这是模型的回答：' + text.slice(0, 8),
              createdAt: new Date().toISOString(),
            },
          };
        },
        AIExplainCached: async (word, sentence) => {
          window.__chat.explainCached.push({ word, sentence });
          if (!/harbour/i.test(word)) return null;
          return {
            word,
            meaning: '港湾，这里指港口',
            translation: '船开进了港湾。',
            pos: 'n.',
            note: '',
            cached: true,
            conversationId: 'c1',
          };
        },
        // The panel's own ask: a fresh answer, also filed under c1 so the
        // "查看完整对话" link has somewhere to go.
        ExplainInContext: async (word) => ({
          word,
          meaning: '港湾，这里指港口',
          translation: '船开进了港湾。',
          pos: 'n.',
          note: '',
          cached: false,
          conversationId: 'c1',
        }),
        VocabularyAdd: async () => ({ id: 'v1' }),
      };
      window.go = {
        app: {
          Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
          App: new Proxy({}, { get: () => async () => '' }),
        },
      };
    },
    { fx: FX, list: LIST, conv: CONV },
  );

  const base = 'http://localhost:4173';

  /* ------------------------------- 1. the list ------------------------------ */
  await page.goto(base + '/');
  await page.waitForSelector('.book-card');
  await page.locator('.tabbar-item', { hasText: 'AI' }).tap();
  await page.waitForSelector('.note-card');
  check('the AI tab opens /ai', new URL(page.url()).pathname === '/ai', page.url());

  // A top-level tab has nothing above it: no chevron, and no back button in the
  // DOM at all (not merely hidden), because pressing it would leave the app.
  check('the tab header has no back button', (await page.locator('.sub-back').count()) === 0);

  const rows = await page.locator('.note-card').count();
  check('the first request is one page, not everything', rows === 30, `rows=${rows}`);
  const pages = await page.evaluate(() => window.__chat.pages);
  check(
    'the page asks for a bounded slice',
    pages[0] && pages[0].offset === 0 && pages[0].limit === 30,
    JSON.stringify(pages[0]),
  );
  // The count lives on the shared header now; `.sub-tag` was SubHeader's own
  // truncation hook and there is no SubHeader on a tab.
  const tag = await page.locator('.lib-head .tag').textContent();
  check('the header labels the total', tag === '32 条', tag || '');

  const badges = await page.locator('.ai-origin').allTextContents();
  check('rows are badged by origin', badges.slice(0, 2).join(',') === '查词,对话', badges.slice(0, 2).join(','));
  const preview = await page.locator('.ai-row-preview').first().textContent();
  check('a row previews the last thing said', /港湾/.test(preview || ''), preview || '');
  const previews = await page.locator('.ai-row-preview').allTextContents();
  check(
    'no row previews raw JSON',
    previews.every((t) => !t.trim().startsWith('{')),
    previews.slice(0, 3).join(' | '),
  );

  // The delete action is a gesture, so no row carries a visible button.
  const delOpacity = await page.evaluate(() =>
    getComputedStyle(document.querySelector('.ai-swipe-del')).opacity,
  );
  check('no delete button is showing', delOpacity === '0', delOpacity);

  /* ------------------------------- 2. paging ------------------------------- */
  // Growing on scroll is the point: reaching the bottom asks for the next
  // slice by itself. (The button under the sentinel is the same action for a
  // browser without IntersectionObserver; touching it here would race the
  // observer, which fires as soon as the tap scrolls it into view.)
  // 0.4: the list is a page with its own scroller now (`.lib-scroll`, the
  // four-tab skeleton), so `.main` no longer has anything to scroll.
  await page.evaluate(() => {
    for (const sel of ['.lib-scroll', '.main']) {
      const el = document.querySelector(sel);
      if (el) el.scrollTop = el.scrollHeight;
    }
  });
  await page.waitForFunction(() => document.querySelectorAll('.note-card').length === 32);
  const titles = await page.locator('.note-card-title').allTextContents();
  check('加载更多 appends the rest', titles.length === 32, `titles=${titles.length}`);
  check('the pages do not overlap', new Set(titles).size === 32, `${new Set(titles).size} unique`);
  check('and it says when the list ends', (await page.locator('.ai-more-end').count()) === 1);

  /* ----------------------------- 3. the transcript -------------------------- */
  await page.locator('.note-card-main').first().tap();
  await page.waitForSelector('.ai-transcript');
  check('a row opens /ai/<id>', page.url().endsWith('/ai/c1'), page.url());
  const sys = page.locator('.ai-msg-system');
  check('the system prompt is in the transcript', (await sys.count()) === 1);
  const sysOpen = await page.evaluate(() => {
    const d = document.querySelector('.ai-msg-system');
    if (!d) return '';
    d.open = true;
    return d.textContent || '';
  });
  check('the system prompt text is complete', sysOpen.includes('英语阅读助手'), sysOpen.slice(0, 40));

  const keys = await page.locator('.ai-json-key').allTextContents();
  check(
    'a JSON answer is laid out as facts',
    keys.includes('释义') && keys.includes('翻译'),
    keys.join(','),
  );
  const bubble = await page.evaluate(() => {
    const b = document.querySelector('.ai-msg-assistant');
    const clone = b.cloneNode(true);
    clone.querySelectorAll('.ai-json-raw').forEach((n) => n.remove());
    return clone.textContent || '';
  });
  check('no bare JSON is left in the bubble', !bubble.includes('{'), bubble.slice(0, 50));
  check(
    'the raw JSON starts collapsed',
    await page.evaluate(() => !document.querySelector('.ai-json-raw').open),
  );
  const raw = await page.evaluate(() => {
    const d = document.querySelector('.ai-json-raw');
    if (!d) return '';
    d.open = true;
    return d.textContent || '';
  });
  check('the raw JSON is one tap away', raw.includes('"meaning"'), raw.slice(0, 40));

  /* ------------------------- 4. continue the conversation ------------------- */
  await page.locator('.ai-composer textarea').fill('为什么用 came 而不是 come？');
  await page.locator('.ai-composer button').tap();
  await page.waitForFunction(() => document.querySelectorAll('.ai-msg').length >= 3);
  const sends = await page.evaluate(() => window.__chat.sends);
  check('continue sends to the same conversation', sends[0] && sends[0].id === 'c1', JSON.stringify(sends[0]));
  const after = await page.locator('.ai-msg').allTextContents();
  check(
    'the answer is appended exactly once',
    after.filter((t) => t.includes('这是模型的回答')).length === 1 &&
      after.some((t) => t.includes('为什么用 came')),
    after.length + ' bubbles: ' + after.map((t) => t.slice(0, 10)).join(' / '),
  );

  /* ---------------------- 5. the composer stays put ------------------------- */
  await page.goto(base + '/ai/c3');
  await page.waitForSelector('.ai-transcript .ai-msg');
  const before = await page.evaluate(() => {
    const c = document.querySelector('.ai-composer').getBoundingClientRect();
    const t = document.querySelector('.ai-transcript');
    return {
      top: Math.round(c.top),
      bottom: Math.round(c.bottom),
      vh: window.innerHeight,
      overflow: t.scrollHeight - t.clientHeight,
      scrollTop: Math.round(t.scrollTop),
    };
  });
  check('a long transcript scrolls inside the room', before.overflow > 100, `overflow=${before.overflow}`);
  check('the latest turn is on screen when it opens', before.scrollTop > 0, `scrollTop=${before.scrollTop}`);
  check(
    'the composer sits on the bottom edge',
    Math.abs(before.bottom - before.vh) <= 1,
    `bottom=${before.bottom} vh=${before.vh}`,
  );
  const afterScroll = await page.evaluate(() => {
    const t = document.querySelector('.ai-transcript');
    t.scrollTop = 0;
    const c = document.querySelector('.ai-composer').getBoundingClientRect();
    return {
      top: Math.round(c.top),
      scrollTop: Math.round(t.scrollTop),
      height: Math.round(c.height),
    };
  });
  await sleep(120);
  const still = await page.evaluate(() => {
    const c = document.querySelector('.ai-composer').getBoundingClientRect();
    return { top: Math.round(c.top), height: Math.round(c.height) };
  });
  check(
    '…and it does not move when the transcript scrolls',
    afterScroll.scrollTop === 0 && still.top === before.top && still.height === afterScroll.height,
    JSON.stringify({ before: before.top, after: still.top }),
  );

  /* --------------------------- 6. a manual chat ----------------------------- */
  await page.goto(base + '/ai');
  await page.waitForSelector('.note-card');
  // 0.4: the AI list is a top-level tab and now wears the shared `.lib-head`
  // (the same header as 书架 / 生词本 / 我的); `.sub-head` is left to the
  // conversation page, which has something to go back to.
  await page.locator('.lib-head button.btn.primary').tap();
  // Step 1 is the prompt chooser now: titles on top, the selected prompt's
  // text underneath, 开始对话 to confirm. The seeded 对话 row is preselected.
  await page.waitForSelector('.ai-choose');
  check('新对话 opens /ai/new', page.url().endsWith('/ai/new'), page.url());
  const pre = await page.locator('.ai-choose-preview').textContent();
  check('the standing prompt is preselected and previewed', /默认对话提示词/.test(pre || ''), pre || '');
  await page.locator('.ai-choose-row', { hasText: '苏格拉底式' }).tap();
  const pickedPre = await page.locator('.ai-choose-preview').textContent();
  check('picking another row previews its text', /反问/.test(pickedPre || ''), pickedPre || '');
  await page.locator('.ai-choose-actions .btn.primary').tap();
  await page.waitForSelector('.ai-composer textarea');
  check('开始对话 enters the room with the composer', page.url().endsWith('/ai/new'), page.url());
  await page.locator('.ai-composer textarea').fill('虚拟语气到底怎么用？');
  await page.locator('.ai-composer button').tap();
  await page.waitForFunction(() => document.querySelectorAll('.ai-msg').length >= 2);
  check('the first message creates the conversation', page.url().endsWith('/ai/c-new'), page.url());
  const sends2 = await page.evaluate(() => window.__chat.sends);
  check(
    'a new chat sends an empty id and the picked prompt',
    sends2.length === 1 && sends2[0].id === '' && sends2[0].promptId === 'p1',
    JSON.stringify(sends2),
  );

  /* --------------------- 7. the word card's cached AI gloss ----------------- */
  const openReader = async () => {
    await page.goto(base + `/books/${FX.book.id}/read`);
    await page.waitForSelector('.reader-stage .page-sheet');
    await page.waitForFunction(() => !!document.querySelector('.reader-content p'));
  };
  // Both words are found by name: the heading comes first in the text, so a
  // "first long word" search would test the miss path and call it a hit.
  const wordAt = (word) =>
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
        if (
          b.width > 0 &&
          b.top > 0 &&
          b.bottom < window.innerHeight &&
          b.left > 0 &&
          b.right < window.innerWidth
        ) {
          return { x: b.left + b.width / 2, y: b.top + b.height / 2, word: w };
        }
      }
      return null;
    }, word);

  await openReader();
  const rect = (await wordAt('harbour')) || (await wordAt('Lantern'));
  check('a word is on screen to tap', !!rect, JSON.stringify(rect));
  if (rect) {
    await page.touchscreen.tap(rect.x, rect.y);
    await page.waitForSelector('.dict-card');
    const asked = await page.evaluate(() => window.__chat.explainCached);
    check('the card asks the cache, not the network', asked.length === 1, JSON.stringify(asked[0]));
    if (/harbour/i.test(rect.word)) {
      await page.waitForSelector('.dict-ai', { timeout: 4000 });
      const gloss = await page.locator('.dict-ai').textContent();
      check('a cached explanation shows without a tap', /港湾/.test(gloss || ''), gloss || '');
      check('and it names the sentence it came from', /船开进了港湾/.test(gloss || ''), gloss || '');
      // The card is a summary; the conversation is the record. This is the way
      // from one to the other, right where the answer already is.
      await page.locator('.dict-ai-open').tap();
      await page.waitForSelector('.ai-transcript');
      check('the gloss links to its conversation', page.url().endsWith('/ai/c1'), page.url());
    } else {
      // The fixture's first word is not the one with a cached gloss; the
      // negative case is still worth asserting — a miss must stay quiet.
      check('a miss leaves the card unchanged', (await page.locator('.dict-ai').count()) === 0);
      await page.locator('.dict-close').tap();
    }
  }

  /* -------------------- 8. the AI panel's way into the record --------------- */
  await openReader();
  const rect2 = (await wordAt('harbour')) || (await wordAt('Lantern'));
  if (rect2) {
    await page.touchscreen.tap(rect2.x, rect2.y);
    await page.waitForSelector('.dict-card');
    await page.locator('.ai-chip').tap();
    await page.waitForSelector('.ai-open-chat', { timeout: 8000 });
    await page.locator('.ai-open-chat').tap();
    await page.waitForSelector('.ai-transcript');
    check('the AI panel links to the transcript', page.url().endsWith('/ai/c1'), page.url());
  }

  /* --------------------------- 9. swipe to delete --------------------------- */
  await page.goto(base + '/ai');
  await page.waitForSelector('.note-card');
  const before9 = await page.locator('.note-card').count();
  const box = await page.locator('.ai-swipe-body').first().boundingBox();
  await page.mouse.move(box.x + box.width - 40, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 150, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await sleep(300);
  const swiped = await page.evaluate(() => {
    const row = document.querySelector('.ai-swipe');
    const del = document.querySelector('.ai-swipe-del');
    return {
      open: row.className.includes('open'),
      shift: getComputedStyle(document.querySelector('.ai-swipe-body')).transform,
      opacity: getComputedStyle(del).opacity,
      path: location.pathname,
    };
  });
  check('a left swipe opens the row', swiped.open && swiped.shift !== 'none', JSON.stringify(swiped));
  check('the delete action appears', swiped.opacity === '1', swiped.opacity);
  check('the swipe does not navigate', swiped.path === '/ai', swiped.path);

  await page.locator('.ai-swipe-del').first().tap();
  await page.waitForFunction((n) => document.querySelectorAll('.note-card').length === n - 1, before9);
  const deleted = await page.evaluate(() => window.__chat.deleted);
  check('delete removes that row', deleted[0] === 'c1', JSON.stringify(deleted));
  check(
    'the total follows the delete',
    (await page.locator('.lib-head .tag').textContent()) === '31 条',
    (await page.locator('.lib-head .tag').textContent()) || '',
  );

  check('no page errors', errors.length === 0, errors.slice(0, 2).join(' | '));

  console.log(`\n${passed} passed, ${failures.length} failed`);
  await browser.close();
  process.exit(failures.length ? 1 : 0);
})();
