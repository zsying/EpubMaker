const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
/* 三个一级页面（书架 / 生词本 / AI 对话）第二行的一致性探针。
 *
 * 用户报的两个问题：
 *   1. 生词本的过滤行（全部 / 待学 …）比书架的标签订阅行高了一点，按钮也不像同一套控件；
 *   2. AI 对话页没有搜索、没有分类过滤。
 *
 * 这里量的是几何而非感觉：三页的 .lib-head 底边到 chip 行顶边的间距、chip 自身高度、
 * chip 在行内的偏移、滚动区顶边，必须逐像素相同；再验 AI 页的过滤与搜索真的落到
 * 后端（mock 记录每次调用的参数），以及 paging 在换过滤条件时归零。
 */
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';

const MOCK = `
(() => {
  const books = Array.from({ length: 14 }, (_, i) => ({
    id: 'bk' + i,
    title: ['岛上书店', '人类简史', 'The Bare Bones', '漫长的告别', '三体', '夜色温柔'][i % 6] + (i > 5 ? ' ' + i : ''),
    author: ['加布瑞埃拉', '尤瓦尔', 'Stephen King', '钱德勒', '刘慈欣', '菲茨杰拉德'][i % 6],
    chapterCount: 12 + i,
    updatedAt: '2026-10-2' + (i % 9),
    createdAt: '2026-09-0' + (1 + (i % 9)),
    tags: i % 3 === 0 ? ['小说'] : i % 3 === 1 ? ['历史'] : [],
    thumbUrl: '',
    coverUrl: '',
  }));
  const words = Array.from({ length: 12 }, (_, i) => ({
    id: 'w' + i, term: 'serendipity' + (i || ''), surface: 'serendipity', phonetic: 'seron',
    translation: 'n. 意外发现珍奇事物的本领',
    context: 'It was pure serendipity that they met at the fair.',
    bookTitle: '岛上书店', chapterTitle: '第三章',
    status: i % 3 === 0 ? 'learning' : i % 3 === 1 ? 'known' : 'new',
    dueAt: '2026-10-2' + (i % 9), lookups: 2, reviews: 1, lapses: 0,
  }));
  // 40 条：够触发 paging（PAGE = 30）。
  const origins = ['lookup', 'parse', 'summarize', 'manual'];
  const chats = Array.from({ length: 40 }, (_, i) => ({
    id: 'c' + i,
    title: (i % 4 === 0 ? 'harbour' : i % 4 === 1 ? '第 3 句' : i % 4 === 2 ? '第一章' : '虚拟语气怎么用') + ' ' + i,
    origin: origins[i % 4],
    preview: i % 4 === 2 ? '爱丽丝犯困。' : '这句话的意思是……',
    updatedAt: '2026-10-27T12:0' + (i % 9) + ':00Z',
    count: 3 + (i % 5),
  }));
  window.__calls = [];
  window.__chatRow = (c) => ({ ...c });
  const match = (c, origin, kw) => {
    if (origin && c.origin !== origin) return false;
    const k = (kw || '').trim().toLowerCase();
    if (!k) return true;
    return (c.title + ' ' + (c.preview || '')).toLowerCase().includes(k);
  };
  const fns = {
    ListBooks: async () => books,
    ListBookProgress: async () => [],
    DictStatus: async () => ({ installed: true, path: '/x/dict.db', entries: 100214 }),
    DictSources: async () => [],
    VocabStats: async () => ({ total: 96, new: 40, learning: 15, known: 41, ignored: 0, due: 7 }),
    ListVocab: async () => ({ items: words, total: 96, hasMore: false }),
    VocabGlossGaps: async () => 0,
    AIConversations: async (origin, keyword, offset, limit) => {
      const rows = chats.filter((c) => match(c, origin, keyword));
      const off = offset || 0;
      const size = limit || 30;
      const slice = rows.slice(off, off + size);
      window.__calls.push({ origin: origin || '', keyword: keyword || '', offset: off, limit: size, n: slice.length });
      return { items: slice, total: rows.length, hasMore: off + slice.length < rows.length };
    },
    AIConversation: async () => null,
    AIPromptList: async () => [],
    ListAllBookmarks: async () => [{ id: 'b0' }, { id: 'b1' }],
    ListAllAnnotations: async () => Array.from({ length: 38 }, (_, i) => ({ id: 'a' + i })),
    ListTrash: async () => [{ id: 't1' }],
    GetAIConfig: async () => ({ model: 'deepseek-chat', configured: true, keySet: true }),
    GetLogState: async () => ({ enabled: true }),
    AppVersion: async () => '0.4.0',
    ListFonts: async () => [],
  };
  // 手机宿主没有 window.go；这里两者都放，让 hasNativeDialogs() 读到 _wails 判为 phone，
  // 而 call() 仍走 window.go（省掉 /wails/runtime.js 的 404）。
  window._wails = {};
  window.go = { app: { Backend: fns, App: {} } };
  try {
    if (localStorage.getItem('__seeded')) return;
    localStorage.setItem('__seeded', '1');
    localStorage.setItem('epubmaker.appTheme', 'light');
  } catch (e) {}
})();
`;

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

const PROBE = () => {
  const box = (el) => (el ? el.getBoundingClientRect() : null);
  const head = document.querySelector('.page.shell > .lib-head');
  const row = document.querySelector('.page.shell > .lib-tags');
  const chip = row ? row.querySelector('.lib-tag-chip') : null;
  const scroll = document.querySelector('.page.shell > .lib-scroll');
  const h1 = head ? head.querySelector('h1') : null;
  const cs = chip ? getComputedStyle(chip) : null;
  const hs = head ? getComputedStyle(head) : null;
  const hb = box(head);
  const rb = box(row);
  const cb = box(chip);
  return {
    headTop: hb ? Math.round(hb.top) : null,
    headH: hb ? Math.round(hb.height) : null,
    h1H: h1 ? Math.round(box(h1).height) : null,
    headMB: hs ? hs.marginBottom : null,
    rowTop: rb ? Math.round(rb.top) : null,
    rowH: rb ? Math.round(rb.height) : null,
    gap: hb && rb ? Math.round(rb.top - (hb.top + hb.height)) : null,
    chipH: cb ? Math.round(cb.height) : null,
    chipTop: cb ? Math.round(cb.top) : null,
    chipLeft: cb ? Math.round(cb.left) : null,
    chipInRow: rb && cb ? Math.round(cb.top - rb.top) : null,
    chipPad: cs ? [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].join(' ') : null,
    chipRadius: cs ? cs.borderRadius : null,
    chipFont: cs ? cs.fontSize : null,
    chipLine: cs ? cs.lineHeight : null,
    chips: row ? row.querySelectorAll('.lib-tag-chip').length : 0,
    scrollTop: box(scroll) ? Math.round(box(scroll).top) : null,
    width: window.innerWidth,
  };
};

const PAGES = [
  { path: '/', name: 'shelf' },
  { path: '/vocab', name: 'vocab' },
  { path: '/ai', name: 'ai' },
];

async function run(ctx, tag, screenshots) {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('ERR', e.message));
  const probes = {};
  for (const p of PAGES) {
    await page.goto(BASE + p.path, { waitUntil: 'networkidle' });
    await page.waitForTimeout(500);
    probes[p.name] = await page.evaluate(PROBE);
    if (screenshots) await page.screenshot({ path: `${__tmp}/three-${p.name}-${tag}.png` });
  }

  console.log(`\n[${tag}] geometry`);
  for (const p of PAGES) {
    const g = probes[p.name];
    console.log(
      `  ${p.name.padEnd(6)} head=${g.headTop}+${g.headH} h1=${g.h1H} mb=${g.headMB} ` +
        `row=${g.rowTop}+${g.rowH} gap=${g.gap} chip=${g.chipTop}h${g.chipH} inRow=${g.chipInRow} ` +
        `pad=${g.chipPad} r=${g.chipRadius} font=${g.chipFont}/${g.chipLine} scroll=${g.scrollTop}`,
    );
  }
  const base = probes[PAGES[0].name];
  for (const p of PAGES.slice(1)) {
    const g = probes[p.name];
    check(`${tag}: ${p.name} 头部底边与 chip 行间距 = 书架 (${base.gap})`, g.gap === base.gap, `${g.gap}`);
    check(`${tag}: ${p.name} chip 高度 = 书架 (${base.chipH})`, g.chipH === base.chipH, `${g.chipH}`);
    check(`${tag}: ${p.name} chip 在行内偏移 = 书架 (${base.chipInRow})`, g.chipInRow === base.chipInRow, `${g.chipInRow}`);
    check(`${tag}: ${p.name} chip 内边距 = 书架 (${base.chipPad})`, g.chipPad === base.chipPad, g.chipPad || '');
    check(`${tag}: ${p.name} chip 圆角/字号 = 书架`, g.chipRadius === base.chipRadius && g.chipFont === base.chipFont,
      `${g.chipRadius}/${g.chipFont}`);
    check(`${tag}: ${p.name} chip 行高 = 书架 (${base.rowH})`, g.rowH === base.rowH, `${g.rowH}`);
    check(`${tag}: ${p.name} 滚动区顶边 = 书架 (${base.scrollTop})`, g.scrollTop === base.scrollTop, `${g.scrollTop}`);
    // The header row must be the same height on all three tabs — that is what
    // decides where the list starts. The h1 *inside* it need not be: the shelf's
    // title is a pill (18px on a phone, a switcher rather than a word) while the
    // other two are plain text. What must never happen is the pill making the
    // row taller, which is exactly what it did — 8px, on desktop only, so the
    // grid moved every time you switched tabs. `h1H` stays in the detail line.
    check(`${tag}: ${p.name} 头部行高 = 书架 (${base.headH}px)`, g.headH === base.headH,
      `${g.headH}/h1 ${g.h1H}`);
  }
  check(`${tag}: 三页都有 chip 行`, PAGES.every((p) => probes[p.name].chips >= 2),
    PAGES.map((p) => `${p.name}:${probes[p.name].chips}`).join(' '));
  return { page, probes };
}

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });

  /* ---------------- phone 360 ---------------- */
  const phone = await browser.newContext({
    viewport: { width: 360, height: 758 },
    deviceScaleFactor: 3,
    isMobile: true, userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    hasTouch: true,
  });
  await phone.addInitScript(MOCK);
  const { page } = await run(phone, '360', true);

  console.log('\n[360] AI 对话：搜索 + 分类过滤');
  await page.goto(BASE + '/ai', { waitUntil: 'networkidle' });
  await page.waitForTimeout(400);
  const chipText = await page.$$eval('.lib-tags .lib-tag-chip', (els) => els.map((e) => e.textContent.trim()));
  check('分类 chip 是 全部/查词/拆句/导读/对话', chipText.join(',') === '全部,查词,拆句,导读,对话', chipText.join(','));

  const rowsNow = async () =>
    page.$$eval('.ai-row-head .ai-origin', (els) => els.map((e) => e.textContent.trim()));
  const calls = async () => page.evaluate(() => window.__calls.slice());

  const allRows = await rowsNow();
  check('默认列出全部对话（第一页 30 条）', allRows.length === 30, `${allRows.length}`);

  await page.evaluate(() => (window.__calls = []));
  await page.click('.lib-tags .lib-tag-chip:nth-child(2)'); // 查词
  await page.waitForTimeout(350);
  const afterFilter = await calls();
  const last = afterFilter[afterFilter.length - 1] || {};
  check('点「查词」把 origin=lookup 交给后端', last.origin === 'lookup' && last.offset === 0, JSON.stringify(last));
  const lookupRows = await rowsNow();
  check('过滤后只剩查词行', lookupRows.length === 10 && lookupRows.every((t) => t === '查词'), `${lookupRows.length}`);
  const chipOn = await page.$eval('.lib-tags .lib-tag-chip.on', (e) => e.textContent.trim());
  check('选中的 chip 是「查词」', chipOn === '查词', chipOn);
  await page.screenshot({ path: __tmp + '/three-ai-filtered-360.png' });

  await page.evaluate(() => (window.__calls = []));
  await page.click('.lib-search-toggle');
  await page.waitForTimeout(200);
  const inputVisible = await page.isVisible('.lib-search-input');
  check('手机点放大镜后出现搜索框', inputVisible);
  const headOpen = await page.evaluate(() => {
    const head = document.querySelector('.page.shell > .lib-head');
    const input = document.querySelector('.lib-search-input');
    const row = document.querySelector('.page.shell > .lib-tags');
    return {
      headH: Math.round(head.getBoundingClientRect().height),
      inputW: Math.round(input.getBoundingClientRect().width),
      rowTop: Math.round(row.getBoundingClientRect().top),
      rowBottom: Math.round(row.getBoundingClientRect().bottom),
    };
  });
  check('展开后搜索框占满一行', headOpen.inputW > 300, `${headOpen.inputW}px`);

  await page.fill('.lib-search-input', '12');
  await page.waitForTimeout(450);
  const afterSearch = await calls();
  const s = afterSearch[afterSearch.length - 1] || {};
  check('输入关键词把 keyword 交给后端', s.keyword === '12' && s.origin === 'lookup' && s.offset === 0, JSON.stringify(s));
  const searched = await rowsNow();
  const titles = await page.$$eval('.ai-row-head .note-card-title', (els) => els.map((e) => e.textContent.trim()));
  check('搜索结果只剩命中的行', searched.length > 0 && searched.length < 10, `${searched.length}`);
  check('命中行标题里都有关键词', titles.every((t) => t.includes('12')), titles.slice(0, 3).join(' | '));
  await page.screenshot({ path: __tmp + '/three-ai-search-360.png' });

  // 清除关键词 + 回到全部：列表回到 30 条
  await page.fill('.lib-search-input', '');
  await page.waitForTimeout(400);
  await page.click('.lib-tags .lib-tag-chip:nth-child(1)'); // 全部
  await page.waitForTimeout(400);
  const backAll = await rowsNow();
  check('清空后回到全部', backAll.length === 30, `${backAll.length}`);

  // paging 归零：滚到底拉第二页，再换过滤条件必须从 offset 0 开始
  await page.evaluate(() => {
    const s = document.querySelector('.lib-scroll');
    s.scrollTop = s.scrollHeight;
  });
  await page.waitForTimeout(500);
  const paged = await calls();
  const p2 = paged[paged.length - 1] || {};
  check('滚到底拉第二页 (offset 30)', p2.offset === 30, JSON.stringify(p2));
  const rowsPaged = await rowsNow();
  check('第二页追加后 40 条', rowsPaged.length === 40, `${rowsPaged.length}`);

  await page.click('.lib-tags .lib-tag-chip:nth-child(4)'); // 导读
  await page.waitForTimeout(400);
  const afterSwitch = await calls();
  const sw = afterSwitch[afterSwitch.length - 1] || {};
  check('换过滤条件从 offset 0 重新开始', sw.offset === 0 && sw.origin === 'summarize', JSON.stringify(sw));
  const sumRows = await rowsNow();
  check('导读只有 10 条', sumRows.length === 10 && sumRows.every((t) => t === '导读'), `${sumRows.length}`);
  await page.screenshot({ path: __tmp + '/three-ai-origin-360.png' });

  // chip 行固定：滚动列表后不动
  const rowBefore = await page.$eval('.page.shell > .lib-tags', (e) => Math.round(e.getBoundingClientRect().top));
  await page.evaluate(() => {
    const s = document.querySelector('.lib-scroll');
    s.scrollTop = 400;
  });
  await page.waitForTimeout(250);
  const rowAfter = await page.$eval('.page.shell > .lib-tags', (e) => Math.round(e.getBoundingClientRect().top));
  check('滚动时 chip 行固定', rowBefore === rowAfter, `${rowBefore}→${rowAfter}`);

  /* ---------------- desktop ---------------- */
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await desktop.addInitScript(MOCK);
  const d = await run(desktop, '1280', true);

  const dp = d.page;
  await dp.goto(BASE + '/ai', { waitUntil: 'networkidle' });
  await dp.waitForTimeout(400);
  const deskSearch = await dp.evaluate(() => {
    const input = document.querySelector('.lib-search-input');
    const toggle = document.querySelector('.lib-search-toggle');
    return {
      inputVisible: input ? getComputedStyle(input).display !== 'none' : false,
      toggleHidden: toggle ? getComputedStyle(toggle).display === 'none' : true,
      width: input ? Math.round(input.getBoundingClientRect().width) : 0,
    };
  });
  check('桌面：搜索框常驻', deskSearch.inputVisible && deskSearch.width > 150, `${deskSearch.width}px`);
  check('桌面：放大镜按钮不显示', deskSearch.toggleHidden);
  await dp.fill('.lib-search-input', '第一章');
  await dp.waitForTimeout(400);
  const dCalls = await dp.evaluate(() => window.__calls.slice());
  const dc = dCalls[dCalls.length - 1] || {};
  check('桌面：搜索同样走后端', dc.keyword === '第一章', JSON.stringify(dc));
  const dTitles = await dp.$$eval('.ai-row-head .note-card-title', (els) => els.map((e) => e.textContent.trim()));
  check('桌面：搜索结果正确', dTitles.length > 0 && dTitles.every((t) => t.includes('第一章')), `${dTitles.length}`);
  await dp.screenshot({ path: __tmp + '/three-ai-desktop-search.png' });

  const dNew = await dp.$eval('.page.shell > .lib-head .btn.primary', (e) => ({
    text: e.textContent.trim(),
    h: Math.round(e.getBoundingClientRect().height),
  }));
  check('桌面：新对话按钮在头部', dNew.text === '新对话' && dNew.h > 0, `${dNew.text} ${dNew.h}px`);

  await browser.close();
  console.log(`\n=== ${passed} passed, ${failures.length} failed ===`);
  if (failures.length) {
    console.log(failures.map((f) => '  - ' + f).join('\n'));
    process.exit(1);
  }
})();
