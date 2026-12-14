// 整理 is a desktop page, and the phone no longer offers it.
//
// The claim being tested: the phone's reader action row has five slots —
// 目录 · 书签 · 划线 · 听书 · 设置 — with no 整理 among them, and the route
// answers for itself when something older still points at it (a stale link, a
// carried-over history entry). What is ruled out:
//   - the tab still being there because only its handler was removed;
//   - a redirect that lands on a blank page or a desktop pane on a phone;
//   - the removal quietly taking the phone's simple edit with it: 书名 / 作者 /
//     标签 / 封面 must still be reachable from the shelf's long-press;
//   - the desktop losing 整理, which is where it belongs.
//   - a fifth slot squeezed in without the other four making room: 听书 joined
//     on 2026-10-30 (it starts from the page the reader is on), and this script
//     was written before that, so the count is asserted, not just the absence
//     of 整理.
//
// Run: node web/e2e/run.cjs organize-mobile
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP, __data = __e2e.DATA;
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const SHOTS = __sh;
fs.mkdirSync(SHOTS, { recursive: true });

const XHTML = fs.readFileSync(__data + '/ch1.xhtml', 'utf8');
const BODY = XHTML.slice(XHTML.indexOf('<body>') + 6, XHTML.indexOf('</body>'));
const HTML = Array.from({ length: 4 }, () => BODY).join('\n');

function mock(fx) {
  const backend = {
    RenderChapter: async () => ({ title: 'Chapter 1', html: fx.html }),
    ChapterSource: async () => ({ title: 'Chapter 1', html: fx.html }),
    GetBook: async () => fx.book,
    ListBooks: async () => [fx.book],
    ListChapters: async () => fx.chapters,
    BookTOC: async () => fx.toc,
    ListImages: async () => [],
    ListProgress: async () => [],
    GetProgress: async () => null,
    SaveProgress: async () => null,
    ListBookmarks: async () => [],
    ListAnnotations: async () => [],
    DictStatus: async () => ({ installed: true, path: '', entries: 770000 }),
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

const BOOK = {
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
  tags: ['小说'],
  deletedAt: null,
  createdAt: '',
  updatedAt: '',
};
const CHAPTERS = [
  { id: 'c1', bookId: 'b1', index: 0, title: 'Chapter 1', href: 'c1.xhtml', updatedAt: '' },
];
const FX = {
  html: HTML,
  book: BOOK,
  chapters: CHAPTERS,
  toc: [{ href: 'c1.xhtml', title: 'Chapter 1' }],
};

async function phoneCtx(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  await ctx.addInitScript(mock, FX);
  return ctx;
}

async function openReader(ctx) {
  const p = await ctx.newPage();
  await p.goto(`${BASE}/books/b1/read`, { waitUntil: 'networkidle' });
  await p.waitForSelector('.reader-content p');
  await p.waitForTimeout(300);
  // The touch chrome is always mounted and parked at opacity 0; a tap on the
  // right edge reveals it.
  const { w, h } = await p.evaluate(() => ({ w: innerWidth, h: innerHeight }));
  await p.mouse.click(w - 5, Math.round(h / 2));
  await p.waitForTimeout(350);
  return p;
}

async function main() {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });

  /* ---------- 1. the phone's action row ---------- */
  const ctx = await phoneCtx(browser);
  let p = await openReader(ctx);

  const bar = await p.evaluate(() => {
    const tabs = [...document.querySelectorAll('.m-tabs .m-tab')];
    const box = (el) => {
      const r = el.getBoundingClientRect();
      return { l: r.left, r: r.right, w: r.width, h: r.height };
    };
    return {
      // 设置 carries its glyph inside the label ("Aa" + 设置); the glyph is the
      // icon, not part of the name.
      labels: tabs.map((t) => t.textContent.trim().replace(/^Aa/, '')),
      boxes: tabs.map(box),
      chromeText: (document.querySelector('.reader-chrome.bottom') || {}).textContent || '',
      barBottom: (document.querySelector('.reader-chrome.bottom') || { getBoundingClientRect: () => ({ bottom: -1 }) })
        .getBoundingClientRect().bottom,
      vw: innerWidth,
      vh: innerHeight,
    };
  });

  check(
    'the phone action row is 目录 · 书签 · 划线 · 听书 · 设置',
    JSON.stringify(bar.labels) === JSON.stringify(['目录', '书签', '划线', '听书', '设置']),
    JSON.stringify(bar.labels),
  );
  check('and carries no 整理', !bar.chromeText.includes('整理'), bar.chromeText.trim());

  const inside = bar.boxes.every((b) => b.l >= -0.5 && b.r <= bar.vw + 0.5 && b.w > 40);
  const sameHeight = new Set(bar.boxes.map((b) => Math.round(b.h))).size === 1;
  check(
    'five tabs share the width without spilling off the edge',
    inside && sameHeight && bar.boxes.length === 5,
    bar.boxes.map((b) => `${Math.round(b.l)}..${Math.round(b.r)}`).join(' '),
  );
  // Removing a slot must not move the bar off the bottom edge or shrink the
  // rows to nothing: the gesture zone below it is fixed.
  check(
    'the bar still sits on the bottom edge at its full height',
    Math.abs(bar.barBottom - bar.vh) < 1.5 && bar.boxes[0].h >= 36,
    `bottom=${Math.round(bar.barBottom)} vh=${bar.vh} tab=${Math.round(bar.boxes[0].h)}px`,
  );
  await p.screenshot({ path: path.join(SHOTS, 'organize-bar-phone.png') });

  /* ---------- 2. an old link must not drop the phone into the editor ---------- */
  await p.goto(`${BASE}/books/b1/edit`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(350);
  const gate = await p.evaluate(() => ({
    text: (document.querySelector('.page') || {}).textContent || '',
    editor: document.querySelectorAll('.editor-grid').length,
    pane: document.querySelectorAll('.editor-grid .pane').length,
    // Any chapter tooling at all: the desktop page is built from these.
    toolbar: document.querySelectorAll('.editor-grid .section-title').length,
  }));
  check(
    'a stale 整理 link lands on an explanation, not the editor',
    gate.editor === 0 && gate.pane === 0 && gate.toolbar === 0,
    `editor-grid=${gate.editor}`,
  );
  check(
    'the explanation says where the phone edits instead',
    gate.text.includes('只在桌面端') && gate.text.includes('长按'),
    gate.text.trim().slice(0, 40),
  );
  await p.screenshot({ path: path.join(SHOTS, 'organize-gate-phone.png') });

  await p.locator('.page .btn', { hasText: '返回书架' }).click();
  await p.waitForSelector('.book-card');
  check('and it leads back to the shelf', new URL(p.url()).pathname === '/', p.url());

  /* ---------- 3. the phone keeps its simple edit ---------- */
  const shelf = await p.evaluate(() => {
    const link = [...document.querySelectorAll('.book-actions a')].find(
      (a) => a.textContent.trim() === '整理',
    );
    return {
      inDom: !!link,
      visible: link ? link.getBoundingClientRect().width > 0 : false,
      cardBtns: [...document.querySelectorAll('.book-actions .btn')].filter(
        (b) => b.getBoundingClientRect().width > 0,
      ).length,
    };
  });
  check(
    'the shelf hides the desktop action row on a phone',
    shelf.inDom && !shelf.visible && shelf.cardBtns === 0,
    JSON.stringify(shelf),
  );

  // Long-press the card -> 编辑 -> the four-field editor.
  await p.evaluate(() => {
    const cover = document.querySelector('.book-card .cover');
    const r = cover.getBoundingClientRect();
    const t = new Touch({ identifier: 1, target: cover, clientX: r.left + 20, clientY: r.top + 20 });
    cover.dispatchEvent(
      new TouchEvent('touchstart', { touches: [t], changedTouches: [t], bubbles: true, cancelable: true }),
    );
  });
  await p.waitForTimeout(700);
  await p.evaluate(() => {
    const cover = document.querySelector('.book-card .cover');
    cover.dispatchEvent(
      new TouchEvent('touchend', { touches: [], changedTouches: [], bubbles: true, cancelable: true }),
    );
    cover.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await p.waitForSelector('.sheet');
  await p.waitForTimeout(200);
  await p
    .locator('.sheet .sheet-item')
    .filter({ hasText: '编辑' })
    .first()
    .click();
  await p.waitForSelector('.edit-sheet');
  await p.waitForTimeout(200);
  const edit = await p.evaluate(() => {
    const sheet = document.querySelector('.edit-sheet');
    return {
      fields: [...sheet.querySelectorAll('.edit-field span')].map((s) => s.textContent.trim()),
      cover: !!sheet.querySelector('.edit-cover-row'),
      save: [...sheet.querySelectorAll('.btn')].some((b) => b.textContent.includes('保存')),
    };
  });
  check(
    'long-press still edits title / author / tags / cover',
    edit.fields.join(',') === '书名,作者,标签（用逗号分隔）' && edit.cover && edit.save,
    edit.fields.join(' / '),
  );
  await p.screenshot({ path: path.join(SHOTS, 'organize-edit-sheet-phone.png') });
  // 取消 closes the editor; the long-press menu it came from was replaced, so
  // there may or may not be a mask left — this is cleanup, not an assertion.
  await p.locator('.edit-sheet .btn', { hasText: '取消' }).click();
  await p.waitForTimeout(200);
  if (await p.locator('.sheet-mask').count()) {
    await p.mouse.click(5, 5);
    await p.waitForTimeout(150);
  }

  /* ---------- 4. the desktop keeps it ---------- */
  const desk = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await desk.addInitScript(mock, FX);
  // 整理 sits in the scroll-mode toolbar; paged desktop is the fullscreen
  // surface. Start the desktop in scroll mode to see that toolbar.
  await desk.addInitScript(() => localStorage.setItem('epubmaker.readMode.v2', 'scroll'));
  const d = await desk.newPage();
  await d.goto(`${BASE}/books/b1/read`, { waitUntil: 'networkidle' });
  await d.waitForSelector('.reader-content p');
  await d.waitForTimeout(400);
  const dv = await d.evaluate(() => {
    const a = [...document.querySelectorAll('.reader-toolbar a')].find(
      (x) => x.textContent.trim() === '整理',
    );
    return { has: !!a, href: a ? a.getAttribute('href') : null };
  });
  check('the desktop reader still offers 整理', dv.has && dv.href === '/books/b1/edit', String(dv.href));

  await d.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await d.waitForSelector('.book-card');
  await d.waitForTimeout(300);
  const dCard = await d.evaluate(() => {
    const a = [...document.querySelectorAll('.book-card .book-actions a')].find(
      (x) => x.textContent.trim() === '整理',
    );
    return a ? { visible: a.getBoundingClientRect().width > 0, href: a.getAttribute('href') } : null;
  });
  check(
    'and so does the desktop shelf card',
    !!dCard && dCard.visible && dCard.href === '/books/b1/edit',
    JSON.stringify(dCard),
  );

  await d.goto(`${BASE}/books/b1/edit`, { waitUntil: 'networkidle' });
  await d.waitForTimeout(400);
  const de = await d.evaluate(() => ({
    grid: document.querySelectorAll('.editor-grid').length,
  }));
  check(
    'the desktop 整理 page still opens with its chapter tooling',
    de.grid === 1,
    `editor-grid=${de.grid}`,
  );

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await browser.close();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
