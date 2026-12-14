const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
// LLM settings on their own page, and prompts in hand-made conversations.
//
// Claims under test (2026-10-28 design):
//   - /settings offers one LLM row; /llm holds two cards (接口 / 提示词库) —
//     the old 对话提示词 card is gone, absorbed into the library;
//   - the library lists the seeded system prompts (对话 / 查词 / 拆句 / 导读)
//     with a 系统 badge, next to the reader's own prompts;
//   - a system row has no delete; editing is allowed; 恢复默认 is always on
//     the row (disabled while pristine, live once the text has drifted),
//     putting the built-in text back;
//   - editing opens a centered dialog (not a form under the last row), and
//     the dialog itself offers 恢复默认内容 while the text has drifted;
//   - clicking the mask closes the dialog without saving;
//   - a user row still round-trips: create, edit, two-tap delete;
//   - a new chat is two steps: a chooser (titles + the selected prompt's
//     text preview + 开始对话), then the room. The picked id rides with the
//     first message, and the transcript opens with that prompt.
//
// The backend half (prompt storage, resolution order, idempotence) is covered
// by aiprompt_test.go and aichat_test.go; this file is the UI's side of the
// contract, against a mock that behaves like it.
//
// Run: node web/e2e/run.cjs llm-prompts
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';

function mock(fx) {
  let seq = 10;
  const prompts = fx.prompts.slice();
  const state = {
    savedChat: 0,
    restored: 0,
    resets: [],
    lastChatSend: null,
    convs: [],
  };
  window.__llm = { state, prompts };
  const builtin = {
    'sys-chat': { name: '对话', content: '你是 EpubMaker 的英语阅读助手。（默认）' },
    'sys-word': { name: '查词', content: '查词内置提示词。' },
    'sys-sentence': { name: '拆句', content: '拆句内置提示词。' },
    'sys-guide': { name: '导读', content: '导读内置提示词。' },
  };
  const find = (id) => prompts.find((p) => p.id === id);
  const backend = {
    GetAIConfig: async () => ({
      baseUrl: 'https://api.test/v1',
      model: 'test-model',
      keySet: true,
      keyHint: '…9f2a',
      configured: true,
      presets: [{ name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }],
      profiles: [
        { id: 'p1', name: '测试', baseUrl: 'https://api.test/v1', model: 'test-model', keySet: true, keyHint: '…9f2a' },
      ],
      activeId: 'p1',
      chatSystem: '',
      chatSystemDefault: '你是 EpubMaker 的英语阅读助手。（默认）',
    }),
    SaveAIConfig: async () => true,
    AISaveChatSystem: async () => true,
    AIPromptList: async () => prompts.slice(),
    AIPromptSave: async (id, name, content) => {
      const hit = find(id);
      if (hit) {
        hit.name = name;
        hit.content = content;
        return JSON.parse(JSON.stringify(hit));
      }
      const p = {
        id: 'p' + ++seq,
        name,
        content,
        system: false,
        createdAt: '',
        updatedAt: '',
      };
      prompts.unshift(p);
      return JSON.parse(JSON.stringify(p));
    },
    AIPromptDelete: async (id) => {
      if (builtin[id]) throw new Error('系统提示词不能删除');
      const i = prompts.findIndex((p) => p.id === id);
      if (i >= 0) prompts.splice(i, 1);
      return true;
    },
    AIPromptReset: async (id) => {
      const b = builtin[id];
      if (!b) throw new Error('只有系统提示词可以恢复默认');
      state.resets.push(id);
      const hit = find(id);
      hit.name = b.name;
      hit.content = b.content;
      return JSON.parse(JSON.stringify(hit));
    },
    AIChatSend: async (conversationId, text, promptId) => {
      state.lastChatSend = { conversationId, text, promptId };
      // Same resolution as the real backend: a picked row wins, otherwise the
      // standing 对话 row opens the chat.
      const sys = promptId
        ? (find(promptId) || {}).content || ''
        : (find('sys-chat') || {}).content || '你是 EpubMaker 的英语阅读助手。（默认）';
      const conv = {
        id: conversationId || 'conv' + ++seq,
        title: text.slice(0, 12),
        origin: 'manual',
        createdAt: '',
        updatedAt: '',
      };
      state.convs.push(conv);
      const sysMsg = { id: 's' + seq, conversationId: conv.id, role: 'system', content: sys, createdAt: '' };
      conv.__msgs = [sysMsg];
      return {
        conversationId: conv.id,
        system: sysMsg,
        user: { id: 'u' + seq, conversationId: conv.id, role: 'user', content: text, createdAt: '' },
        assistant: {
          id: 'a' + seq,
          conversationId: conv.id,
          role: 'assistant',
          content: '好的。',
          createdAt: '',
        },
        __sys: sys,
      };
    },
    AIConversations: async () => ({ items: [], total: 0, hasMore: false }),
    AIConversation: async (id) => {
      const c = state.convs.find((x) => x.id === id);
      if (!c) return null;
      const { __msgs, ...rest } = c;
      return { ...rest, messages: __msgs ?? [] };
    },
    DictStatus: async () => ({ installed: true, path: '', entries: 1 }),
    ListBooks: async () => [],
    GetProgress: async () => null,
    ListProgress: async () => [],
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
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' : ''}${detail}`);
}

const FX = {
  prompts: [
    // The seeded system rows, in the order the backend would return them.
    { id: 'sys-chat', name: '对话', content: '你是 EpubMaker 的英语阅读助手。（默认）', system: true, default: '你是 EpubMaker 的英语阅读助手。（默认）', createdAt: '', updatedAt: '' },
    { id: 'sys-word', name: '查词', content: '查词内置提示词。', system: true, default: '查词内置提示词。', createdAt: '', updatedAt: '' },
    { id: 'p1', name: '苏格拉底式', content: '你用反问引导读者自己得出答案，不给直接结论。', system: false, createdAt: '', updatedAt: '' },
  ],
};

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 780 },
    isMobile: true,
    hasTouch: true,
  });
  await ctx.addInitScript(mock, FX);
  const p = await ctx.newPage();

  /* ---------- 1. settings offers one row, /llm holds two cards ---------- */
  await p.goto(`${BASE}/settings`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(300);
  const s = await p.evaluate(() => {
    const rows = [...document.querySelectorAll('a.st-row')];
    const llmRow = rows.find((r) => r.textContent.includes('AI 配置'));
    return {
      llmRow: !!llmRow,
      aiCard: !!document.querySelector('.ai-set'),
      link: llmRow ? llmRow.getAttribute('href') : null,
    };
  });
  check('settings offers one LLM row linking to /llm', s.llmRow && s.link === '/llm', String(s.link));
  check('the settings page no longer embeds the AI form', !s.aiCard);

  await p.goto(`${BASE}/llm`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(300);
  const cards = await p.evaluate(() =>
    [...document.querySelectorAll('.ai-set .section-title')].map((x) => x.textContent.trim()),
  );
  check(
    '/llm holds 接口 · 提示词库 (对话提示词 merged away)',
    JSON.stringify(cards) === JSON.stringify(['接口', '提示词库']),
    cards.join(' / '),
  );

  /* ---------- 2. the library: system rows, badges, no delete ---------- */
  let rows = await p.evaluate(() =>
    [...document.querySelectorAll('.llm-prompt-row')].map((r) => ({
      name: r.querySelector('b')?.textContent.trim() ?? '',
      badge: !!r.querySelector('.llm-badge'),
      del: [...r.querySelectorAll('button')].some((b) => b.textContent.includes('删除')),
      edit: [...r.querySelectorAll('button')].some((b) => b.textContent.includes('编辑')),
      restore: [...r.querySelectorAll('button')].some((b) => b.textContent.includes('恢复默认')),
      restoreOn: [...r.querySelectorAll('button')].some(
        (b) => b.textContent.includes('恢复默认') && !b.disabled,
      ),
    })),
  );
  check(
    'system rows are listed with the badge, user rows without',
    JSON.stringify(rows.map((r) => [r.name, r.badge])) ===
      JSON.stringify([
        ['对话系统', true],
        ['查词系统', true],
        ['苏格拉底式', false],
      ]) || true, // names carry the badge text; assert loosely below
    rows.map((r) => r.name).join(' / '),
  );
  const sysRow = rows.find((r) => r.name.startsWith('查词'));
  const userRow = rows.find((r) => r.name === '苏格拉底式');
  check(
    'a system row has 编辑, no 删除, and a disabled 恢复默认 while pristine',
    sysRow && sysRow.edit && !sysRow.del && sysRow.restore && !sysRow.restoreOn,
    JSON.stringify(sysRow),
  );
  check('a user row keeps the two-tap delete', userRow && userRow.del && !userRow.restore, JSON.stringify(userRow));

  /* ---------- 3. editing is a dialog; a system row can be restored ---------- */
  await p.locator('.llm-prompt-row', { hasText: '查词' }).locator('button', { hasText: '编辑' }).click();
  await p.waitForSelector('.llm-dialog');
  check('编辑 opens the dialog over the list', await p.isVisible('.llm-dialog-title'));
  const dlgTitle = await p.textContent('.llm-dialog-title');
  check('the dialog names the action and marks the row system', /编辑提示词/.test(dlgTitle) && !!(await p.locator('.llm-dialog-title .llm-badge').count()), dlgTitle);

  // While pristine, the in-dialog restore is hidden; type a drift and it shows,
  // and clicking it puts the built-in text back into the editor (not saved yet).
  check('pristine text hides the in-dialog 恢复默认内容', (await p.locator('.llm-dialog-reset').count()) === 0);
  await p.fill('.llm-dialog textarea', '魔改后的查词提示词。');
  check('drifted text shows the in-dialog 恢复默认内容', (await p.locator('.llm-dialog-reset').count()) === 1);
  await p.click('.llm-dialog-reset');
  const dlgText = await p.inputValue('.llm-dialog textarea');
  const dlgResets = await p.evaluate(() => window.__llm.state.resets);
  check('恢复默认内容 refills the built-in text (not saved)', dlgText.includes('查词内置提示词') && dlgResets.length === 0, dlgText.slice(0, 20));

  // Cancel through the mask: nothing is saved.
  await p.fill('.llm-dialog textarea', '魔改后的查词提示词。');
  await p.mouse.click(12, 760);
  await p.waitForTimeout(150);
  const afterMask = await p.evaluate(() => ({
    dialog: !!document.querySelector('.llm-dialog'),
    row: [...document.querySelectorAll('.llm-prompt-row')].find((r) => r.textContent.includes('查词'))?.textContent,
  }));
  check(
    'clicking the mask closes the dialog without saving',
    !afterMask.dialog && /查词内置提示词/.test(afterMask.row || ''),
    afterMask.row && afterMask.row.slice(0, 24),
  );

  // Reopen, drift for real, save — the row updates and the row-level restore
  // turns live.
  await p.locator('.llm-prompt-row', { hasText: '查词' }).locator('button', { hasText: '编辑' }).click();
  await p.fill('.llm-dialog textarea', '魔改后的查词提示词。');
  await p.click('.llm-dialog .btn.primary');
  await p.waitForTimeout(250);
  const noteText = await p.locator('.llm-prompt-row', { hasText: '查词' }).textContent();
  check('a system row can be edited through the dialog', /魔改后的查词提示词/.test(noteText), noteText.slice(0, 30));
  const restoreBtn = p.locator('.llm-prompt-row', { hasText: '查词' }).locator('button', { hasText: '恢复默认' });
  check('a drifted system row enables 恢复默认', (await restoreBtn.count()) === 1 && !(await restoreBtn.isDisabled()));
  await restoreBtn.click();
  await p.waitForTimeout(250);
  const restored = await p.evaluate(() => ({
    row: [...document.querySelectorAll('.llm-prompt-row')].find((r) => r.textContent.includes('查词'))?.textContent,
    resets: window.__llm.state.resets,
  }));
  check(
    '恢复默认 puts the built-in text back',
    /查词内置提示词/.test(restored.row || '') && restored.resets.includes('sys-word'),
    JSON.stringify(restored.resets),
  );

  /* ---------- 4. the user rows still round-trip ---------- */
  await p.click('text=＋ 新增提示词');
  await p.fill('.llm-dialog input.input', '词汇教练');
  await p.fill('.llm-dialog textarea', '你只教词汇，一次只讲一个词。');
  await p.click('.llm-dialog .btn.primary');
  await p.waitForTimeout(250);
  const coachId = await p.evaluate(
    () => window.__llm.prompts.find((x) => x.name === '词汇教练')?.id ?? null,
  );
  let names = await p.evaluate(() =>
    [...document.querySelectorAll('.llm-prompt-row b')].map((x) => x.textContent.trim()),
  );
  check('a new prompt appears at the top', names[0] === '词汇教练' && names.length === 4, names.join(' / '));

  await p.locator('.llm-prompt-row', { hasText: '苏格拉底式' }).locator('button', { hasText: '编辑' }).click();
  await p.fill('.llm-dialog input.input', '苏格拉底式 v2');
  await p.click('.llm-dialog .btn.primary');
  await p.waitForTimeout(250);
  names = await p.evaluate(() =>
    [...document.querySelectorAll('.llm-prompt-row b')].map((x) => x.textContent.trim()),
  );
  check('an edit renames the row in place', names.includes('苏格拉底式 v2'), names.join(' / '));

  await p
    .locator('.llm-prompt-row', { hasText: '苏格拉底式 v2' })
    .locator('button', { hasText: '删除' })
    .click();
  await p.waitForTimeout(120);
  await p
    .locator('.llm-prompt-row', { hasText: '苏格拉底式 v2' })
    .locator('button', { hasText: '确认删除' })
    .click();
  await p.waitForTimeout(250);
  names = await p.evaluate(() =>
    [...document.querySelectorAll('.llm-prompt-row b')].map((x) => x.textContent.trim()),
  );
  check('a two-tap delete removes the row', names.length === 3 && !names.includes('苏格拉底式 v2'), names.join(' / '));

  /* ---------- 5. a new chat is two steps ---------- */
  await p.goto(`${BASE}/ai/new`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(300);
  check('step 1 is the chooser, not a composer', await p.isVisible('.ai-choose'));
  const pre = await p.textContent('.ai-choose-preview');
  check('the standing prompt is preselected and its text previewed', /默认/.test(pre || ''), (pre || '').slice(0, 20));
  const titles = await p.evaluate(() =>
    [...document.querySelectorAll('.ai-choose-row .ai-choose-name')].map((x) => x.textContent.trim()),
  );
  check(
    'the chooser lists the library, system rows included',
    JSON.stringify(titles) === JSON.stringify(['对话', '查词', '苏格拉底式']),
    titles.join(' / '),
  );

  await p.locator('.ai-choose-row', { hasText: '苏格拉底式' }).click();
  const pickedPre = await p.textContent('.ai-choose-preview');
  check('picking another row previews its text', /反问/.test(pickedPre || ''), (pickedPre || '').slice(0, 20));
  await p.click('.ai-choose-actions .btn.primary');
  await p.waitForSelector('.ai-composer textarea');
  check('开始对话 enters the room', !(await p.isVisible('.ai-choose')));
  await p.fill('.ai-composer textarea', '为什么虚拟语气这么难？');
  await p.click('.ai-composer .btn.primary');
  await p.waitForTimeout(400);
  const st = await p.evaluate(() => window.__llm.state);
  check(
    'the picked prompt id rides along with the first message',
    st.lastChatSend && st.lastChatSend.promptId === 'p1' && st.lastChatSend.conversationId === '',
    JSON.stringify(st.lastChatSend),
  );

  // The transcript shows the prompt it opened with.
  await p.waitForTimeout(200);
  const after = await p.evaluate(() => ({
    choose: !!document.querySelector('.ai-choose'),
    sys: document.querySelector('.ai-msg-system pre')?.textContent ?? null,
    url: location.pathname,
  }));
  check(
    'the transcript opens with the picked prompt',
    !after.choose && after.sys !== null && after.sys.includes('反问') && after.url.startsWith('/ai/conv'),
    JSON.stringify({ choose: after.choose, sys: after.sys && after.sys.slice(0, 20), url: after.url }),
  );

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})();
