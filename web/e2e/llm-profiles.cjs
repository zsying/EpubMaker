const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
// Multiple LLM configurations on /llm, and what switching between them means.
//
// Claims under test (2026-11-02, ADR-50):
//   - the 接口 card lists every saved provider; the one in force carries the
//     dot and a 使用中 mark, the others carry neither;
//   - a row tap SWITCHES (one call, no dialog, a toast) — that is the whole
//     point of the change, and it must never require opening the form;
//   - tapping the row already in force is a no-op, not a re-save;
//   - 编辑 opens a dialog holding that row's four fields, with the key field
//     blank and labelled with the mask, because the page never receives a key;
//   - the page must never send a key it was not given: every save and every
//     test carries '' when the field was left alone;
//   - 测试连接 tests the values IN THE FORM, with the profile id, so an
//     unsaved key can be proved before it is stored;
//   - 新增 takes a preset into address + model, a blank name resolves to the
//     provider's name, and the first profile added becomes the one in force;
//   - deleting is two taps inside the dialog, and deleting the profile in
//     force hands the role to whatever is left;
//   - with nothing configured the card says so and still offers 新增.
//
// The backend half (migration of the old single-config file, per-profile key
// retention, cache keys per model) is covered by aiconfig_test.go and
// ai_test.go; this file is the page's side of the contract.
//
// Run: node web/e2e/run.cjs llm-profiles
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';

function mock(fx) {
  let seq = 100;
  const st = (window.__prof = {
    profiles: fx.profiles.map((p) => ({ ...p })),
    activeId: fx.activeId,
    save: [],
    del: [],
    act: [],
    test: [],
  });
  const active = () => st.profiles.find((p) => p.id === st.activeId) || null;
  const view = () => {
    const a = active();
    return {
      baseUrl: a ? a.baseUrl : '',
      model: a ? a.model : '',
      keySet: !!(a && a.keySet),
      keyHint: a ? a.keyHint : '',
      configured: !!(a && a.baseUrl && a.model),
      contextLength: a ? a.contextLength || 0 : 0,
      contextLengthDefault: 8192,
      presets: fx.presets,
      profiles: st.profiles.map((p) => ({ ...p })),
      activeId: st.activeId,
      chatSystem: '',
      chatSystemDefault: '你是 EpubMaker 的英语阅读助手。（默认）',
    };
  };
  const nameFor = (baseUrl) => {
    const hit = fx.presets.find((p) => p.baseUrl === baseUrl);
    if (hit) return hit.name;
    return baseUrl.replace(/^https?:\/\//, '').replace(/\/.*$/, '') || '我的接口';
  };
  const backend = {
    GetAIConfig: async () => view(),
    AISaveProfile: async (id, name, baseUrl, apiKey, model, contextLength) => {
      st.save.push({ id, name, baseUrl, apiKey, model, contextLength });
      if (!/^https?:\/\//.test(baseUrl)) throw new Error('接口地址必须以 http:// 或 https:// 开头');
      if (!model) throw new Error('请填写模型名称');
      const row = {
        id: id || 'p' + ++seq,
        name: name || nameFor(baseUrl),
        baseUrl,
        model,
        contextLength,
        keySet: apiKey ? true : !!(id && (st.profiles.find((p) => p.id === id) || {}).keySet),
        keyHint: apiKey ? '…' + apiKey.slice(-4) : (st.profiles.find((p) => p.id === id) || {}).keyHint || '',
      };
      const i = st.profiles.findIndex((p) => p.id === row.id);
      if (i >= 0) st.profiles[i] = row;
      else {
        st.profiles.push(row);
        if (!st.activeId) st.activeId = row.id;
      }
      return { ...row };
    },
    AIDeleteProfile: async (id) => {
      st.del.push(id);
      const i = st.profiles.findIndex((p) => p.id === id);
      if (i < 0) return true;
      st.profiles.splice(i, 1);
      if (st.activeId === id) st.activeId = st.profiles.length ? st.profiles[0].id : '';
      return true;
    },
    AIActivateProfile: async (id) => {
      st.act.push(id);
      if (!st.profiles.some((p) => p.id === id)) throw new Error('配置不存在，可能已被删除');
      st.activeId = id;
      return true;
    },
    AITestProfile: async (id, baseUrl, apiKey, model, contextLength) => {
      st.test.push({ id, baseUrl, apiKey, model, contextLength });
      if (!model) return { ok: false, error: '请填写模型名称' };
      return { ok: true, reply: '连接正常' };
    },
    AIPromptList: async () => [],
  };
  window.go = {
    app: {
      Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
      App: new Proxy({}, { get: () => async () => '' }),
    },
  };
  window._wails = {};
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' : ''}${detail}`);
}

const PRESETS = [
  { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { name: 'Ollama（本地）', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:7b', note: '本地运行，密钥可留空', contextLength: 4096 },
];

const TWO = {
  activeId: 'p1',
  presets: PRESETS,
  profiles: [
    { id: 'p1', name: '便宜', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', keySet: true, keyHint: '…9f2a', contextLength: 4096 },
    { id: 'p2', name: '准的', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', keySet: true, keyHint: '…77c1' },
    { id: 'p3', name: '本机', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:7b', keySet: false, keyHint: '' },
  ],
};

const rows = (p) =>
  p.evaluate(() =>
    [...document.querySelectorAll('.ai-prof-row')].map((r) => {
      const pick = r.querySelector('.ai-prof-pick');
      const b = r.querySelector('.ai-prof-main b');
      const sub = r.querySelector('.ai-prof-main small');
      return {
        title: (b?.textContent || '').replace(/\s+/g, ' ').trim(),
        sub: (sub?.textContent || '').trim(),
        // How much the subtitle had to be cut: the row must say model and host
        // without an ellipsis eating the host's tail on a 390px phone.
        overflow: sub ? sub.scrollWidth - sub.clientWidth : 0,
        on: r.classList.contains('on'),
        pressed: pick?.getAttribute('aria-pressed'),
        label: pick?.getAttribute('aria-label'),
        hasEdit: !!r.querySelector('button:not(.ai-prof-pick)'),
        h: Math.round(r.getBoundingClientRect().height),
      };
    }),
  );

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  const ctx = await browser.newContext({
    viewport: { width: 360, height: 760 },
    isMobile: true,
    hasTouch: true,
  });
  await ctx.addInitScript(mock, TWO);
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(String(e).slice(0, 200)));

  /* ---------- 1. the list, and who is in force ---------- */
  await p.goto(`${BASE}/llm`, { waitUntil: 'networkidle' });
  await p.waitForSelector('.ai-prof-row');
  let r = await rows(p);
  check('every saved provider is a row', r.length === 3, r.map((x) => x.title).join(' / '));
  check(
    'the one in force carries the dot and the 使用中 mark',
    r[0].on && r[0].title.includes('使用中') && !r[1].on && !r[1].title.includes('使用中'),
    JSON.stringify(r.map((x) => [x.title, x.on])),
  );
  check(
    'each row says model and host, and the key hint stays in the dialog',
    r[0].sub === 'deepseek-chat · api.deepseek.com' && r[1].sub === 'gpt-4o · api.openai.com',
    `${r[0].sub} / ${r[1].sub}`,
  );
  // The port is not part of the row: it names an instance, not a provider, and
  // it was the 3px that pushed this line over on the phone. The address with
  // the port is still in the form — checked below.
  check(
    'a keyless local provider is labelled as such, and drops the port',
    r[2].sub === 'qwen2.5:7b · 无密钥 · localhost',
    r[2].sub,
  );
  check(
    'no subtitle is clipped at 360px (the narrowest phone we ship on)',
    r.every((x) => x.overflow <= 1),
    r.map((x) => x.overflow).join(','),
  );
  check(
    'the active row announces itself to a screen reader',
    r[0].pressed === 'true' && r[0].label.includes('当前使用'),
    `${r[0].pressed} / ${r[0].label}`,
  );
  check('every row has an edit button', r.every((x) => x.hasEdit));
  check('rows are thumb-sized', r.every((x) => x.h >= 44), r.map((x) => x.h).join(','));

  /* ---------- 2. a row tap switches, and nothing else ---------- */
  await p.locator('.ai-prof-row', { hasText: '准的' }).locator('.ai-prof-pick').tap();
  await p.waitForTimeout(400);
  let st = await p.evaluate(() => ({
    act: window.__prof.act,
    activeId: window.__prof.activeId,
    dialog: document.querySelectorAll('.llm-dialog').length,
    toast: (document.querySelector('.toast') || {}).textContent || '',
  }));
  check('tapping a row makes it the one in force', st.activeId === 'p2', JSON.stringify(st.act));
  check('…without opening the form', st.dialog === 0);
  check('…and it says so', st.toast.includes('准的'), st.toast);
  r = await rows(p);
  check(
    'the mark moved, and the old row is a plain row again',
    r[1].on && r[1].title.includes('使用中') && !r[0].on,
    JSON.stringify(r.map((x) => [x.title, x.on])),
  );

  /* ---------- 3. tapping the row already in force is a no-op ---------- */
  const acts = await p.evaluate(() => window.__prof.act.length);
  await p.locator('.ai-prof-row', { hasText: '准的' }).locator('.ai-prof-pick').tap();
  await p.waitForTimeout(300);
  check(
    'tapping the row in force does not re-save or re-switch',
    (await p.evaluate(() => window.__prof.act.length)) === acts,
  );

  /* ---------- 4. the dialog holds that row's fields, with no key in it ---------- */
  await p.locator('.ai-prof-row', { hasText: '便宜' }).locator('button', { hasText: '编辑' }).tap();
  await p.waitForSelector('.llm-dialog');
  const d = await p.evaluate(() => {
    const dlg = document.querySelector('.llm-dialog');
    const inputs = [...dlg.querySelectorAll('input')];
    const labels = [...dlg.querySelectorAll('.field label')].map((l) => l.textContent.trim());
    const key = inputs.find((i) => i.type === 'password');
    return {
      title: dlg.querySelector('.llm-dialog-title').textContent.trim(),
      labels,
      name: inputs[0].value,
      baseUrl: inputs[1].value,
      model: inputs[2].value,
      contextValue: inputs[3].value,
      keyValue: key ? key.value : null,
      keyLabel: labels.find((l) => l.includes('API 密钥')) || '',
    };
  });
  check('editing opens a dialog titled 编辑接口', d.title === '编辑接口', d.title);
  check(
    'with the row it was opened from',
    d.name === '便宜' && d.baseUrl === 'https://api.deepseek.com/v1' && d.model === 'deepseek-chat',
    JSON.stringify([d.name, d.baseUrl, d.model]),
  );
  check('and the profile window is in the new field', d.contextValue === '4096', d.contextValue);
  check(
    'and an empty key field that says what is stored',
    d.keyValue === '' && d.keyLabel.includes('…9f2a'),
    `${JSON.stringify(d.keyValue)} / ${d.keyLabel}`,
  );

  /* ---------- 5. saving without retyping the key sends a blank one ---------- */
  await p.locator('.llm-dialog input').nth(2).fill('deepseek-reasoner');
  await p.locator('.llm-dialog button', { hasText: '保存修改' }).tap();
  await p.waitForTimeout(500);
  st = await p.evaluate(() => ({
    save: window.__prof.save,
    dialog: document.querySelectorAll('.llm-dialog').length,
  }));
  check(
    'a model-only save sends the blank key back',
    st.save.length === 1 && st.save[0].apiKey === '' && st.save[0].model === 'deepseek-reasoner',
    JSON.stringify(st.save),
  );
  check('a model-only save keeps the window it did not touch',
    st.save[0].contextLength === 4096, String(st.save[0].contextLength));
  check('and the dialog closes', st.dialog === 0);
  r = await rows(p);
  check('the new model shows on the row', r[0].sub.includes('deepseek-reasoner'), r[0].sub);

  /* ---------- 6. 测试连接 tests the form, before it is saved ---------- */
  await p.locator('.ai-prof-row', { hasText: '便宜' }).locator('button', { hasText: '编辑' }).tap();
  await p.waitForSelector('.llm-dialog');
  await p.locator('.llm-dialog button', { hasText: '测试连接' }).tap();
  await p.waitForTimeout(400);
  st = await p.evaluate(() => ({
    test: window.__prof.test,
    msg: (document.querySelector('.llm-dialog .ai-set-test') || {}).textContent || '',
  }));
  check(
    'the test carries the form values and the profile id, still no key',
    st.test.length === 1 &&
      st.test[0].id === 'p1' &&
      st.test[0].apiKey === '' &&
      st.test[0].model === 'deepseek-reasoner',
    JSON.stringify(st.test),
  );
  check('the answer is printed in the dialog', st.msg.includes('连接成功'), st.msg);

  /* ---------- 7. a new one: preset fills the form, blank name resolves ---------- */
  await p.locator('.llm-dialog button', { hasText: '取消' }).tap();
  await p.waitForTimeout(300);
  await p.locator('.ai-set-actions button', { hasText: '新增配置' }).tap();
  await p.waitForSelector('.llm-dialog');
  const fresh = await p.evaluate(() => {
    const dlg = document.querySelector('.llm-dialog');
    const inputs = [...dlg.querySelectorAll('input')];
    return {
      title: dlg.querySelector('.llm-dialog-title').textContent.trim(),
      empty: inputs.slice(0, 3).every((i) => i.value === ''),
      presets: [...dlg.querySelectorAll('.field select option')].map((o) => o.textContent.trim()),
      saveOn: ![...dlg.querySelectorAll('button')].find((b) => b.textContent.includes('保存')).disabled,
    };
  });
  check('新增 opens an empty form', fresh.title === '新增接口' && fresh.empty, fresh.title);
  check('保存 is disabled until there is an address and a model', fresh.saveOn === false);
  check(
    'the preset list is offered inside the form',
    fresh.presets.some((t) => t.startsWith('DeepSeek')),
    fresh.presets.join(' / '),
  );
  await p.locator('.llm-dialog select').selectOption({ label: 'OpenAI' });
  await p.waitForTimeout(200);
  const filled = await p.evaluate(() => {
    const inputs = [...document.querySelectorAll('.llm-dialog input')];
    return { baseUrl: inputs[1].value, model: inputs[2].value };
  });
  check(
    'picking a preset fills address and model',
    filled.baseUrl === 'https://api.openai.com/v1' && filled.model === 'gpt-4o-mini',
    JSON.stringify(filled),
  );
  await p.locator('.llm-dialog button', { hasText: '保存' }).tap();
  await p.waitForTimeout(500);
  st = await p.evaluate(() => ({ save: window.__prof.save, activeId: window.__prof.activeId }));
  check(
    'a blank name is sent as blank and comes back as the provider name',
    st.save.length === 2 && st.save[1].name === '' && st.save[1].id === '',
    JSON.stringify(st.save[1] || {}),
  );
  r = await rows(p);
  check(
    'the new row appears, named after the provider, and does not steal 使用中',
    r.length === 4 && r[3].title.startsWith('OpenAI') && !r[3].on && r[1].on,
    JSON.stringify(r.map((x) => [x.title, x.on])),
  );

  /* ---------- 8. delete: two taps, inside the dialog ---------- */
  await p.locator('.ai-prof-row', { hasText: '准的' }).locator('button', { hasText: '编辑' }).tap();
  await p.waitForSelector('.llm-dialog');
  check(
    'delete is not one tap away',
    (await p.locator('.llm-dialog button', { hasText: '确认删除' }).count()) === 0,
  );
  await p.locator('.llm-dialog button', { hasText: '删除这组配置' }).tap();
  await p.waitForTimeout(200);
  await p.locator('.llm-dialog button', { hasText: '确认删除' }).tap();
  await p.waitForTimeout(500);
  st = await p.evaluate(() => ({
    del: window.__prof.del,
    activeId: window.__prof.activeId,
    dialog: document.querySelectorAll('.llm-dialog').length,
  }));
  check('the confirmed delete reaches the backend', st.del.join() === 'p2', JSON.stringify(st.del));
  check('the dialog closes', st.dialog === 0);
  r = await rows(p);
  check(
    'deleting the profile in force hands the role to what is left',
    st.activeId === 'p1' && r.length === 3 && r[0].on,
    `${st.activeId} / ${r.map((x) => x.on).join(',')}`,
  );

  /* ---------- 9. nothing configured: a hint, and a way out ---------- */
  // A fresh context, not a reload: the mock is an init script, so a reload
  // re-seeds the fixture and an empty state has to be launched, not staged.
  const ctx2 = await browser.newContext({
    viewport: { width: 360, height: 760 },
    isMobile: true,
    hasTouch: true,
  });
  await ctx2.addInitScript(mock, { activeId: '', presets: PRESETS, profiles: [] });
  const p2 = await ctx2.newPage();
  await p2.goto(`${BASE}/llm`, { waitUntil: 'networkidle' });
  await p2.waitForSelector('.ai-set');
  const empty = await p2.evaluate(() => {
    // Both cards carry .ai-set; the 接口 one is the one titled 接口.
    const card = [...document.querySelectorAll('.ai-set')].find(
      (c) => (c.querySelector('.section-title') || {}).textContent.trim() === '接口',
    );
    return {
      hint: (card?.querySelector('.empty') || {}).textContent || '',
      add: !!(card && [...card.querySelectorAll('button')].find((b) => b.textContent.includes('新增配置'))),
      rows: card ? card.querySelectorAll('.ai-prof-row').length : -1,
    };
  });
  check('an empty card says there is nothing yet', empty.hint.includes('还没有接口配置'), empty.hint);
  check('and still offers 新增配置', empty.add && empty.rows === 0);

  /* ---------- 10. the window field (P2) ---------- */
  await p.locator('.ai-set-actions button', { hasText: '新增配置' }).tap();
  await p.waitForSelector('.llm-dialog');
  const ctxField = p.locator('.llm-dialog input[aria-label="上下文长度（tokens）"]');
  check('the window field starts blank', (await ctxField.inputValue()) === '');
  // By value: the Ollama option's label also carries its note, so a label
  // match on just the name would never find it.
  await p.locator('.llm-dialog select').selectOption({
    value: 'http://localhost:11434/v1|qwen2.5:7b',
  });
  await p.waitForTimeout(200);
  check('the Ollama preset fills its documented 4096 window',
    (await ctxField.inputValue()) === '4096', await ctxField.inputValue());
  check('the hint says the value is not sent to the provider',
    (await p.locator('.llm-dialog .ai-set-hint').textContent()).includes('不会下发给服务商'));
  await ctxField.fill('2048');
  await p.locator('.llm-dialog button', { hasText: '保存' }).tap();
  await p.waitForTimeout(500);
  const saved = await p.evaluate(() => window.__prof.save.slice(-1)[0]);
  check('the typed window reaches the backend as a number',
    saved && saved.contextLength === 2048, JSON.stringify(saved));
  await p.locator('.ai-prof-row', { hasText: 'Ollama' }).locator('button', { hasText: '编辑' }).tap();
  await p.waitForSelector('.llm-dialog');
  check('and comes back when the row is edited',
    (await p.locator('.llm-dialog input[aria-label="上下文长度（tokens）"]').inputValue()) === '2048');
  await p.locator('.llm-dialog button', { hasText: '取消' }).tap();

  check('no page errors along the way', errs.length === 0, errs.join(' | '));

  const failed = results.filter((x) => !x.ok);
  await browser.close();
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
