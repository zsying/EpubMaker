const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
/* 0.4 AI acceptance run — drives the built bundle against a Backend mock.
 *
 * The mock is injected with addInitScript (window.go before the app's own
 * scripts run), so nothing is written into web/dist and the binary never sees
 * a mock. Point the suite at a `vite preview` of web/dist on port 4173.
 *
 * Desktop (mouse) covers: the guide entry in the top bar, the per-send privacy
 * dialog (cancel + confirm), the summary panel, the cache badge on a second
 * ask, the error state with retry and the door to settings, the preflight that
 * turns the dialog into "go configure it" when nothing is set up, the word
 * card's contextual gloss, the selection's sentence parse, and mask-to-close.
 *
 * Touch (phone emulation) covers: opening the chrome from the margin band to
 * reach the same entry, the whole guide flow by touch, the gesture exemption (a
 * drag inside the panel must not turn the page behind it) and the long-press
 * selection path.
 *
  * Run: node web/e2e/run.cjs ai
 */
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const READER = BASE + '/books/b1/read';

const OK = (n) => console.log('  ok   ' + n);
const NO = (n, d) => console.log('  FAIL ' + n + (d ? ' — ' + d : ''));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FILLER =
  'The tide had gone out for miles and the sand was still wet under his shoes, ' +
  'so every step left a mark that the next wave would take away again. ';
const HTML =
  '<h1>Chapter 1 · The Bare Beach</h1>' +
  Array.from({ length: 8 }, (_, i) => `<p>${i === 0 ? 'He walked the bare beach at dawn. ' : ''}${FILLER.repeat(3)}</p>`).join('');

const FX = {
  book: {
    id: 'b1', title: 'AI 验收', author: 'A', language: 'en', publisher: '', description: '',
    identifier: '', coverHref: null, coverUrl: null, sourceName: null, chapterCount: 1, tags: [],
    deletedAt: null, createdAt: '', updatedAt: '',
  },
  chapters: [{ id: 'c1', bookId: 'b1', index: 0, title: 'Chapter 1', href: 'c1.xhtml', updatedAt: '' }],
  toc: [{ href: 'c1.xhtml', title: 'Chapter 1' }],
  html: HTML,
};

const MOCK = (fx) => {
  const m = {
    calls: { explain: 0, parse: 0, summarize: 0, save: 0 },
    log: [],
    // Flipped by the suite: `aiFail` makes every AI call reject the way a dead
    // network does; `configured: false` makes the settings read as empty.
    aiFail: false,
    configured: true,
    settingsSaved: 0,
  };
  window.__mock = m;
  const fail = () => {
    throw new Error('AI 请求失败：dial tcp 1.2.3.4:443: i/o timeout');
  };
  const backend = {
    GetBook: async () => fx.book,
    ListBooks: async () => [fx.book],
    ListChapters: async () => fx.chapters,
    BookTOC: async () => fx.toc,
    RenderChapter: async () => ({ title: '', html: fx.html }),
    ChapterSource: async () => ({ title: 'Chapter 1', html: fx.html }),
    GetProgress: async () => null,
    SaveProgress: async () => {
      m.calls.save++;
      return null;
    },
    ListBookmarks: async () => [],
    ListAnnotations: async () => [],
    ListAllAnnotations: async () => [],
    DictStatus: async () => ({ installed: true, path: '', entries: 770000 }),
    LookupWord: async (_b, _c, _o, word, context) => ({
      found: true, query: word, matched: word, lemmatized: false,
      entry: {
        word, phonetic: '/beə/',
        translation: 'adj. 赤裸的；光秃的\nadj. 仅有的；最基本的\nv. 露出；揭开',
        definition: '',
        pos: 'adj', tag: '', collins: 3, frq: 2000, bnc: 2000,
      },
      common: false, seenCount: 1, recorded: true, vocabId: 'v1',
    }),
    AddAnnotation: async (bookId, chapterId, startOffset, endOffset, pageIndex, text, color) => ({
      id: 'a1', bookId, chapterId, startOffset, endOffset, text, color,
      note: '', pageIndex, createdAt: '', updatedAt: '',
    }),
    GetAIConfig: async () => ({
      baseUrl: m.configured ? 'https://api.mock/v1' : '',
      model: m.configured ? 'mock-gpt' : '',
      keySet: m.configured,
      keyHint: m.configured ? '…test' : '',
      configured: m.configured,
      presets: [],
      profiles: m.configured
        ? [{ id: 'p1', name: 'Mock', baseUrl: 'https://api.mock/v1', model: 'mock-gpt', keySet: true, keyHint: '…test' }]
        : [],
      activeId: m.configured ? 'p1' : '',
    }),
    SaveAIConfig: async () => {
      m.settingsSaved++;
      return null;
    },
    AITestConnection: async () => ({ ok: true, reply: '连接正常' }),
    // A plain function, not an arrow: the payload check below reads
    // `arguments`, which an arrow does not bind.
    ExplainInContext: async function (word, sentence) {
      m.calls.explain++;
      // Recorded as an argument list, not a named object: if the frontend went
      // back to sending dictionary senses, the log would carry them and the
      // payload check below would fail.
      m.log.push({ kind: 'explain', word, sentence, argCount: arguments.length });
      if (m.aiFail) fail();
      return {
        word,
        meaning: `这里的 ${word} 指退潮后露出的、光秃秃的沙面。`,
        translation: '天亮之前，他已经在这片海滩上走了好几个小时。',
        pos: 'adj.',
        note: `bare 修饰 sand 时强调“什么也没有覆盖”。`,
        cached: m.calls.explain > 1,
      };
    },
    ParseSentence: async (sentence) => {
      m.calls.parse++;
      m.log.push({ kind: 'parse', sentence });
      if (m.aiFail) fail();
      return {
        translation: '他已经在这片海滩上走了很久，脚下的沙还是湿的。',
        segments: [
          { text: 'He had walked', role: 'subject+predicate', gloss: '他走过' },
          { text: 'this beach', role: 'object', gloss: '这片海滩' },
          { text: 'for hours', role: 'adverbial', gloss: '已经好几个小时' },
          { text: 'before dawn', role: 'time', gloss: '天亮之前' },
        ],
        notes: ['过去完成时表示比“天亮”更早的动作。', 'for hours 说明持续时间。'],
        cached: false,
      };
    },
    SummarizeChapter: async () => {
      m.calls.summarize++;
      if (m.aiFail) fail();
      return {
        summary:
          '本章写一个人在天亮前走过退潮后的海滩，湿沙上的脚印被下一道浪抹掉，' +
          '他在想那封还没拆开的信。',
        points: ['天没亮就出门', '脚印被浪抹掉', '心里想着那封信'],
        terms: [
          { term: 'tide', gloss: 'n. 潮水；潮汐' },
          { term: 'bare', gloss: 'adj. 光秃的；赤裸的' },
          { term: 'shoes', gloss: 'n. 鞋（shoe 的复数）' },
        ],
        truncated: true,
        cached: m.calls.summarize > 1,
      };
    },
  };
  window.go = {
    app: {
      Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
      App: new Proxy({}, { get: () => async () => '' }),
    },
  };
};

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) {
    pass++;
    OK(name);
  } else {
    fail++;
    NO(name, detail);
  }
}

// Where a word sits in the reader content: in-viewport hits only (the spread
// keeps off-page columns laid out with real, unclickable coordinates).
async function wordRect(page, needle) {
  return page.evaluate((n) => {
    const root = document.querySelector('.reader-content');
    if (!root) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const t = node.textContent || '';
      const i = t.indexOf(n);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(node, i);
      r.setEnd(node, i + n.length);
      const b = r.getBoundingClientRect();
      if (b.width === 0 || b.left < 0 || b.top < 0) continue;
      if (b.right > window.innerWidth || b.bottom > window.innerHeight) continue;
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    }
    return null;
  }, needle);
}

async function sentenceRect(page, sentence) {
  return page.evaluate((s) => {
    const root = document.querySelector('.reader-content');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const t = node.textContent || '';
      const i = t.indexOf(s);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(node, i);
      r.setEnd(node, i + s.length);
      const b = r.getBoundingClientRect();
      if (b.left < 0 || b.right > window.innerWidth) continue;
      if (b.top < 0 || b.bottom > window.innerHeight) continue;
      return { x: b.left, y: b.top + b.height / 2, w: b.width };
    }
    return null;
  }, sentence);
}

const calls = (page) => page.evaluate(() => window.__mock.calls);

async function desktopRun() {
  console.log('\n== desktop (mouse) ==');
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const four04 = [];
  page.on('response', (r) => {
    if (r.status() === 404) four04.push(r.url());
  });
  page.on('pageerror', (e) => check('no page error', false, e.message));
  await page.addInitScript(MOCK, FX);
  await page.goto(READER, { waitUntil: 'networkidle' });
  await page.waitForSelector('.reader-content p', { timeout: 8000 });
  await sleep(600); // pagination measures after the content lands

  /* 1 — the entry is a chapter action in the top bar, not a floating chip */
  // Desktop reveals the chrome from the top edge (64px band), exactly like 目录
  // and 书签 — the guide entry shares that bar.
  // The chrome dismisses itself once used, and only re-arms after the pointer
  // leaves the edge band — so reaching for it again means stepping away first,
  // exactly like a hand would.
  const reveal = async () => {
    await page.mouse.move(640, 320);
    await sleep(150);
    await page.mouse.move(640, 8);
    await sleep(400);
  };
  await reveal();
  const entry = page.locator('.ai-guide-btn');
  check('guide entry rendered', (await entry.count()) >= 1);
  check('no floating chip left over the text', (await page.locator('.ai-guide-chip').count()) === 0);
  let box = null;
  if (await entry.count()) box = await entry.first().boundingBox();
  check('entry sits in the top bar', box && box.y < 64, box ? `y=${Math.round(box.y)}` : 'no box');
  check(
    'entry sits in the top bar next to the other chapter actions',
    box &&
      (await page.locator('.reader-chrome.top button', { hasText: '书签' }).count()) === 1 &&
      Math.abs(box.y - (await page.locator('.reader-chrome.top button', { hasText: '书签' }).boundingBox()).y) < 12,
  );
  check('entry is labelled', (await entry.first().textContent()).includes('AI 导读'));

  /* 2 — every send asks first: the privacy dialog names model + size */
  await reveal();
  await entry.first().click();
  const dialog = page.locator('.modal-backdrop .ai-confirm');
  check('privacy dialog appears', await dialog.isVisible());
  let dtext = (await dialog.textContent()) || '';
  check('dialog names the model', dtext.includes('mock-gpt'), dtext.slice(0, 120));
  check('dialog states the size', /\d/.test(dtext) && dtext.includes('字'));
  check('dialog warns about accuracy', dtext.includes('可能不准确'));
  let c = await calls(page);
  check('nothing sent before confirming', c.summarize === 0, 'summarize=' + c.summarize);
  await dialog.locator('button', { hasText: '取消' }).click();
  await sleep(200);
  check('cancel closes the dialog', !(await dialog.isVisible()));
  c = await calls(page);
  check('cancel sends nothing', c.summarize === 0);

  /* 3 — confirm → the summary lands in the bottom panel */
  await reveal();
  await entry.first().click();
  await page.locator('.ai-confirm-actions button', { hasText: '生成导读' }).click();
  const sheet = page.locator('.ai-sheet');
  await page.waitForSelector('.ai-summary', { timeout: 6000 });
  check('AI panel opens', await sheet.isVisible());
  check('panel title is the guide', (await page.locator('.ai-sheet-title').textContent()).includes('导读'));
  check('summary rendered', (await page.locator('.ai-summary').textContent()).length > 20);
  check('three points', (await page.locator('.ai-points li').count()) === 3);
  check('three terms', (await page.locator('.ai-term').count()) === 3);
  check('truncation disclosed', await page.locator('.ai-trunc').isVisible());
  check('no cache badge on first ask', (await page.locator('.ai-cache-badge').count()) === 0);
  c = await calls(page);
  check('exactly one summarize call', c.summarize === 1, 'summarize=' + c.summarize);

  /* 4 — a second identical ask shows the cache badge */
  await sheet.locator('.ai-sheet-close').click();
  await sleep(200);
  check('panel closed by its ✕', (await sheet.isVisible()) === false);
  await reveal();
  await entry.first().click();
  await page.locator('.ai-confirm-actions button', { hasText: '生成导读' }).click();
  await page.waitForSelector('.ai-cache-badge', { timeout: 6000 });
  OK('cache badge on a second ask');
  await sheet.locator('.ai-sheet-close').click();

  /* 5 — failure is a soft state: retry + a way to settings */
  await page.evaluate(() => {
    window.__mock.aiFail = true;
  });
  await reveal();
  await entry.first().click();
  await page.locator('.ai-confirm-actions button', { hasText: '生成导读' }).click();
  await page.waitForSelector('.ai-error-msg', { timeout: 6000 });
  check('error message shown', (await page.locator('.ai-error-msg').textContent()).includes('AI 请求失败'));
  check('retry offered', (await page.locator('.ai-error-actions button', { hasText: '重试' }).count()) === 1);
  check('settings offered', (await page.locator('.ai-error-actions button', { hasText: '去设置' }).count()) === 1);
  const beforeRetry = (await calls(page)).summarize;
  await page.locator('.ai-error-actions button', { hasText: '重试' }).click();
  await sleep(600);
  check('retry re-asks while still failing', await page.locator('.ai-error-msg').isVisible());
  c = await calls(page);
  check('a failed ask is never cached — the retry really re-asks', c.summarize === beforeRetry + 1);
  await page.evaluate(() => {
    window.__mock.aiFail = false;
  });
  await page.locator('.ai-error-actions button', { hasText: '重试' }).click();
  await page.waitForSelector('.ai-summary', { timeout: 6000 });
  OK('retry after recovery succeeds');
  await sheet.locator('.ai-sheet-close').click();

  /* 6 — nothing configured: the dialog is a door, not a dead end */
  await page.evaluate(() => {
    window.__mock.configured = false;
  });
  await reveal();
  await entry.first().click();
  dtext = (await page.locator('.ai-confirm').textContent()) || '';
  check('unconfigured dialog says so', dtext.includes('还没有配置'), dtext.slice(0, 120));
  check(
    'no confirm button when there is nothing to confirm',
    (await page.locator('.ai-confirm-actions button', { hasText: '生成导读' }).count()) === 0,
  );
  const before = (await calls(page)).summarize;
  await page.locator('.ai-confirm-actions button', { hasText: '去设置' }).click();
  await sleep(500);
  check('「去设置」 navigates to /settings', page.url().includes('/settings'), page.url());
  // The AI settings moved to their own page (0.4): settings offers one row,
  // and the form — plus the prompt cards — live at /llm.
  check(
    'settings hands off to the LLM page',
    (await page.locator('a.st-row', { hasText: 'AI 配置' }).count()) === 1,
  );
  const llmErrs = [];
  const onErr = (e) => llmErrs.push(String(e).slice(0, 300));
  page.on('pageerror', onErr);
  await page.locator('a.st-row', { hasText: 'AI 配置' }).click();
  let llmOk = true;
  try {
    await page.waitForSelector('.ai-set', { timeout: 5000 });
  } catch {
    llmOk = false;
  }
  check('which holds the AI settings form', llmOk, page.url());
  page.off('pageerror', onErr);
  c = await calls(page);
  check('nothing was sent from the unconfigured dialog', c.summarize === before);
  await page.evaluate(() => {
    window.__mock.configured = true;
  });

  /* 7 — word card → contextual gloss (grounded on the sentence it sits in) */
  await page.goto(READER, { waitUntil: 'networkidle' });
  await page.waitForSelector('.reader-content p', { timeout: 8000 });
  await sleep(600);
  const bare = await wordRect(page, 'bare');
  check('the test word is on the page', !!bare);
  if (bare) {
    await page.mouse.click(bare.x, bare.y);
    await page.waitForSelector('.dict-card', { timeout: 6000 });
    check('word card opens on the word', (await page.locator('.dict-word').textContent()).trim() === 'bare');
    const dictChip = page.locator('.dict-foot .ai-chip');
    check('✦ AI button on the word card', await dictChip.isVisible());
    await dictChip.click();
    await page.waitForSelector('.ai-sheet .ai-explain', { timeout: 6000 });
    check('explain panel title', (await page.locator('.ai-sheet-title').textContent()).includes('释义'));
    check('the word is highlighted in the sentence', (await page.locator('.ai-hl').textContent()) === 'bare');
    check(
      'the word is explained in context',
      ((await page.locator('.ai-explain').textContent()) || '').includes('沙'),
    );
    check('the part of speech is shown', ((await page.locator('.ai-pos').textContent()) || '') === 'adj.');
    check(
      'the whole sentence is translated',
      ((await page.locator('.ai-trans').textContent()) || '').includes('海滩'),
    );
    check(
      'the dictionary senses are no longer listed',
      (await page.locator('.ai-senses').count()) === 0,
    );
    const log = await page.evaluate(() => window.__mock.log.slice(-1));
    check(
      'explain was grounded on the page sentence',
      JSON.stringify(log).includes('beach'),
      JSON.stringify(log).slice(0, 160),
    );
    check(
      'the model is not asked to pick among senses',
      log[0] && log[0].argCount === 2,
      JSON.stringify(log),
    );
    // Opening the panel takes the word card away: two answers to the same
    // question must not stack on screen.
    check(
      'the word card is gone once the panel is up',
      (await page.locator('.dict-card').count()) === 0,
    );
    await page.locator('.ai-sheet-close').click();
    await sleep(300);
    check('panel dismissed', (await page.locator('.ai-sheet').count()) === 0);
  }

  /* 8 — selection → sentence parse */
  const rect = await sentenceRect(page, 'The tide had gone out for miles');
  check('the test sentence is on the page', !!rect);
  if (rect) {
    await page.mouse.move(rect.x + 2, rect.y);
    await page.mouse.down();
    for (let i = 1; i <= 6; i++) await page.mouse.move(rect.x + 2 + (rect.w * i) / 6, rect.y);
    await page.mouse.up();
    await sleep(300);
    const tb = page.locator('.sel-toolbar');
    check('selection toolbar appears', await tb.isVisible());
    const aiBtn = tb.locator('.ai-chip');
    check('✦ AI button on the toolbar', (await aiBtn.count()) === 1);
    await aiBtn.click();
    await page.waitForSelector('.ai-sheet .ai-trans', { timeout: 6000 });
    check('parse panel title', (await page.locator('.ai-sheet-title').textContent()).includes('拆句'));
    check('translation shown', (await page.locator('.ai-trans').textContent()).length > 10);
    check('four segments', (await page.locator('.ai-seg').count()) === 4);
    check('two grammar notes', (await page.locator('.ai-notes li').count()) === 2);

    /* 9 — the mask closes the panel */
    await page.mouse.click(6, 6);
    await sleep(300);
    check('tapping the mask closes the panel', (await page.locator('.ai-sheet').count()) === 0);
  }

  check(
    'no unexpected 404s',
    // /wails/runtime.js is expected here: the gates run in a plain browser,
    // which has no host to serve it. Two of them, because the reader subscribes
    // to two host events (dropped file, shared import) and each subscription
    // re-attempts the import — that is the app telling itself "no backend",
    // not a missing asset.
    four04.every((u) => u.includes('favicon') || u.includes('/wails/runtime.js')),
    four04.join(', '),
  );
  await browser.close();
}

async function touchRun() {
  console.log('\n== touch (phone emulation) ==');
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (Linux; Android 13; JEF-AN00) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => check('no page error', false, e.message));
  await page.addInitScript(MOCK, FX);
  await page.goto(READER, { waitUntil: 'networkidle' });
  await page.waitForSelector('.reader-content p', { timeout: 8000 });
  await sleep(700);

  check('media query says touch-primary', await page.evaluate(() => matchMedia('(pointer: coarse)').matches));
  const cdp = await ctx.newCDPSession(page);
  const touch = (type, x, y) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: [{ x, y, id: 1 }] });

  // The chrome is closed by default; the margin band above the text opens it —
  // that band is the entry point for every chapter action on a phone.
  const entry = page.locator('.ai-guide-btn');
  // The touch bars stay mounted and fade out (opacity + pointer-events) so the
  // compositor keeps their layer — "hidden" here means fully transparent and
  // untappable, not detached.
  const chromeOpacity = () =>
    page.evaluate(() => getComputedStyle(document.querySelector('.reader-chrome.top')).opacity);
  check('the entry is hidden until the chrome opens', (await chromeOpacity()) === '0');
  await touch('touchStart', 195, 10);
  await touch('touchEnd', 195, 10);
  await sleep(500);
  check('tapping the top margin opens the chrome', (await chromeOpacity()) === '1');
  check('the entry is reachable once the chrome is open', await entry.isVisible());
  const tbox = await entry.boundingBox();
  check('entry sits in the phone top bar', tbox && tbox.y < 60, tbox ? 'y=' + Math.round(tbox.y) : 'no box');

  /* the whole guide flow by touch */
  await entry.tap();
  check('privacy dialog by touch', await page.locator('.modal-backdrop .ai-confirm').isVisible());
  await page.locator('.ai-confirm-actions button', { hasText: '生成导读' }).tap();
  await page.waitForSelector('.ai-summary', { timeout: 8000 });
  OK('summary panel by touch');

  /* gesture exemption: a drag that starts inside the panel must scroll the
     panel, never turn the page behind it (red line 5f) */
  const beforeDrag = await calls(page);
  const sbox = await page.locator('.ai-sheet-body').boundingBox();
  const cx = Math.round(sbox.x + sbox.width / 2);
  const cy = Math.round(sbox.y + sbox.height / 2);
  await touch('touchStart', cx, cy);
  for (let i = 1; i <= 5; i++) await touch('touchMove', cx - i * 20, cy);
  await touch('touchEnd', cx - 100, cy);
  await sleep(1100);
  const afterDrag = await calls(page);
  check(
    'drag inside the AI panel does not turn the page',
    afterDrag.save === beforeDrag.save,
    `save ${beforeDrag.save}→${afterDrag.save}`,
  );
  check('the panel survived the drag', await page.locator('.ai-summary').isVisible());

  /* long-press a word → selection toolbar → ✦ AI, the phone's main path */
  await page.locator('.ai-sheet-close').tap();
  await sleep(400);
  const bare = await wordRect(page, 'bare');
  check('test word present on the phone layout', !!bare);
  if (bare) {
    await touch('touchStart', Math.round(bare.x), Math.round(bare.y));
    await sleep(700);
    await touch('touchEnd', Math.round(bare.x), Math.round(bare.y));
    await sleep(500);
    const tb = page.locator('.sel-toolbar');
    check('long-press opens the selection toolbar', await tb.isVisible());
    if (await tb.count()) {
      await tb.locator('.ai-chip').tap();
      await page.waitForSelector('.ai-sheet .ai-trans', { timeout: 8000 });
      OK('sentence parse opens from the touch selection');
      check('segments rendered', (await page.locator('.ai-seg').count()) === 4);
    }
  }

  await browser.close();
}

(async () => {
  await desktopRun();
  await touchRun();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('HARNESS ERROR', e);
  process.exit(2);
});
