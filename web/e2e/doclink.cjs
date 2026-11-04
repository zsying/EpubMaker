const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
// Chapter links: footnotes and cross-chapter links must actually go somewhere.
//
// The backend used to rewrite every <a href> the way it rewrites <img src>:
// it inlined the pointed-at XHTML document as a data URL. Nothing can display
// that, and the reader purifies chapter HTML with DOMPurify, whose
// DATA_URI_TAGS has no `a` — so the attribute was stripped and every footnote
// in every book became dead text. Rendering now emits data-doc-href with a path
// from the book root, and the reader resolves it itself.
//
// This gate covers the consuming half: the Go tests cover the rewrite.
//
//   L1  a link is visibly a link (underline + pointer), not body text
//   L2  a cross-chapter link switches chapter
//   L3  and lands on the anchor it names, not the top of the chapter
//   L4  a same-chapter link does not reload anything, it just moves
//   L5  an external URL says why it does nothing instead of doing nothing
//   L6  a real touch tap (paged mode, the routeTap path) follows a link too
//
// Run: node web/e2e/run.cjs doclink
// Needs a built bundle on http://localhost:4173.
const { chromium } = require('playwright-core');

const BOOK = {
  id: 'link-book',
  title: 'Links',
  author: 'Fixture',
  createdAt: new Date().toISOString(),
};
const CHAPTERS = [
  { id: 'c1', href: 'text/c1.xhtml', title: '第一章' },
  { id: 'c2', href: 'text/c2.xhtml', title: '第二章' },
].map((c, index) => ({ ...c, bookId: BOOK.id, index, updatedAt: BOOK.createdAt }));

const filler = (tag, n) =>
  Array.from({ length: n }, (_, i) => `<p>${tag} 第 ${i + 1} 段。正文要够长，翻页和滚动才有距离可量。</p>`).join('');

// The anchor sits well below the fold on purpose: landing on it proves the
// reader moved, landing on the top of the chapter does not.
const HTML = {
  c1:
    `<h2>第一章</h2>` +
    filler('甲', 14) +
    `<p>这里有一个<a data-doc-href="text/c2.xhtml#note">跨章注 1</a>和一个<a data-doc-href="#later">同章下文</a>，还有一个<a data-doc-href="https://example.com/x">外链</a>。</p>` +
    filler('乙', 6) +
    `<p data-anc="later">这是同章锚点所在的那一段。</p>` +
    filler('丙', 6),
  c2:
    `<h2>第二章</h2>` +
    filler('丁', 12) +
    `<p data-anc="note">这是第二章里注释落点的那一段。</p>` +
    // Long enough tail that the anchor can actually be scrolled to the upper
    // third: the reader aims at clientHeight/3, and with a short tail the
    // container clamps at its end instead, leaving the anchor on the bottom
    // edge — which made the assertion a coin flip rather than a check.
    filler('戊', 60),
};

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

function mock({ BOOK, CHAPTERS, HTML }) {
  const backend = {
    Paths: async () => ({ appHome: '', configFile: '', dataDir: '', exportDir: '', logDir: '', dbFile: '' }),
    ListBooks: async () => [BOOK],
    GetBook: async () => BOOK,
    ListChapters: async () => CHAPTERS,
    BookTOC: async () => [],
    RenderChapter: async (_b, c) => ({ title: '', html: HTML[c] || '' }),
    ChapterSource: async (_b, c) => ({ title: '', html: HTML[c] || '' }),
    GetProgress: async () => null,
    SaveProgress: async () => null,
    ListBookmarks: async () => [],
    ListAnnotations: async () => [],
    DictStatus: async () => ({ installed: true, path: '', entries: 770611 }),
    VocabStats: async () => ({ total: 0, new: 0, learning: 0, known: 0, ignored: 0, due: 0 }),
    ListProgress: async () => [],
  };
  window.go = {
    app: {
      Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
      App: new Proxy({}, { get: () => async () => '' }),
    },
  };
  window._wails = {};
}

// The visible page heading, so "did the chapter change" is read from the DOM
// rather than from a URL that a SPA never updates.
const heading = (page) =>
  page.evaluate(() => (document.querySelector('.reader-content h2')?.textContent || '').trim());

// Whether an element is inside the viewport — the whole point of "landed on the
// anchor" rather than "the anchor exists in the document".
const inView = (page, attr, value) =>
  page.evaluate(
    ({ attr, value }) => {
      const el = document.querySelector(`[${attr}="${value}"]`);
      if (!el) return { found: false };
      const r = el.getBoundingClientRect();
      return { found: true, top: Math.round(r.top), bottom: Math.round(r.bottom), h: window.innerHeight };
    },
    { attr, value },
  );

const linkStyle = (page) =>
  page.evaluate(() => {
    const a = document.querySelector('.reader-content a[data-doc-href]');
    if (!a) return null;
    const s = getComputedStyle(a);
    return { decoration: s.textDecorationLine, cursor: s.cursor, color: s.color };
  });

const clickLink = (page, text) =>
  page.evaluate((t) => {
    const a = [...document.querySelectorAll('.reader-content a[data-doc-href]')].find(
      (el) => (el.textContent || '').trim() === t,
    );
    if (!a) return false;
    a.click();
    return true;
  }, text);

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });

  /* ================================================================== scroll
     Scroll mode keeps the whole chapter in the document, so "did it move to
     the anchor" is a geometry question with a clear answer. */
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    await ctx.route('**/wails/runtime.js', (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body:
          'export const Dialogs = { OpenFile: async () => null };\n' +
          'export const Call = { ByName: async () => null };\n',
      }),
    );
    await ctx.addInitScript(mock, { BOOK, CHAPTERS, HTML });
    await ctx.addInitScript(() => {
      localStorage.setItem('epubmaker.readMode.v2', 'scroll');
    });
    const page = await ctx.newPage();
    await page.goto(`http://localhost:4173/books/${BOOK.id}/read/${CHAPTERS[0].id}`);
    await page.waitForSelector('.reader-content a[data-doc-href]');
    await page.waitForTimeout(400);

    // ---------------------------------------------------------------- L1
    // Without an href the browser gives <a> neither colour nor a pointer, so a
    // footnote marker reads as ordinary text and nobody taps it.
    const style = await linkStyle(page);
    check(
      'a link looks like a link, not body text',
      !!style && style.decoration.includes('underline') && style.cursor === 'pointer',
      style ? `${style.decoration} / ${style.cursor} / ${style.color}` : 'no link',
    );

    // ---------------------------------------------------------------- L2
    check('the chapter opens on 第一章', (await heading(page)) === '第一章', await heading(page));
    await clickLink(page, '跨章注 1');
    await page.waitForTimeout(700);
    check('a cross-chapter link switches chapter', (await heading(page)) === '第二章', await heading(page));

    // ---------------------------------------------------------------- L3
    // The anchor is 12 paragraphs down; the top of the chapter would show 丁 第 1 段.
    const note = await inView(page, 'data-anc', 'note');
    check(
      'and lands on the anchor it names, not the top of the chapter',
      note.found && note.top >= 0 && note.top < note.h,
      note.found ? `top=${note.top} of ${note.h}` : 'anchor missing',
    );

    // ---------------------------------------------------------------- L4
    // Back to 第一章 (through the URL, since the reader has no "go back a chapter"
    // control that a gate can press), then follow the same-chapter link.
    await page.goto(`http://localhost:4173/books/${BOOK.id}/read/${CHAPTERS[0].id}`);
    await page.waitForSelector('.reader-content a[data-doc-href]');
    await page.waitForTimeout(400);
    await clickLink(page, '同章下文');
    await page.waitForTimeout(700);
    check('a same-chapter link does not change chapter', (await heading(page)) === '第一章', await heading(page));
    const later = await inView(page, 'data-anc', 'later');
    check(
      'but it does move to that anchor',
      later.found && later.top >= 0 && later.top < later.h,
      later.found ? `top=${later.top} of ${later.h}` : 'anchor missing',
    );

    // ---------------------------------------------------------------- L5
    // An external URL cannot be rendered as a chapter and must not navigate the
    // webview. Doing nothing reads as a broken tap, so it says why.
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(200);
    await clickLink(page, '外链');
    await page.waitForTimeout(400);
    const toasted = await page.evaluate(() =>
      [...document.querySelectorAll('.toast, .toast-item, [class*="toast"]')].some((el) =>
        (el.textContent || '').includes('外部链接'),
      ),
    );
    check('an external URL explains itself instead of doing nothing', toasted, '');
    check('and the chapter did not change', (await heading(page)) === '第一章', await heading(page));

    await ctx.close();
  }

  /* ================================================================== touch
     On a phone the tap never reaches a click handler: the gesture ends and
     routeTap decides. Paged mode only, because that is where it differs. */
  {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent:
        'Mozilla/5.0 (Linux; Android 12; JEF-AN00) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36',
    });
    await ctx.route('**/wails/runtime.js', (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body:
          'export const Dialogs = { OpenFile: async () => null };\n' +
          'export const Call = { ByName: async () => null };\n',
      }),
    );
    await ctx.addInitScript(mock, { BOOK, CHAPTERS, HTML });
    await ctx.addInitScript(() => {
      localStorage.setItem('epubmaker.readMode.v2', 'paged');
    });
    const page = await ctx.newPage();
    await page.goto(`http://localhost:4173/books/${BOOK.id}/read/${CHAPTERS[0].id}`);
    await page.waitForSelector('.reader-content a[data-doc-href]');
    await page.waitForTimeout(600);

    // The link is 14 paragraphs in, so it is not on the first page: get to the
    // page that holds it by asking the reader to turn until it appears.
    for (let i = 0; i < 12; i++) {
      const visible = await page.evaluate(() => {
        const a = document.querySelector('.reader-content a[data-doc-href]');
        if (!a) return false;
        const r = a.getBoundingClientRect();
        return r.width > 0 && r.left >= 0 && r.right <= window.innerWidth;
      });
      if (visible) break;
      await page.evaluate(() => {
        const stage = document.querySelector('.reader');
        if (!stage) return;
        const ev = (type, x) =>
          stage.dispatchEvent(
            new TouchEvent(type, {
              bubbles: true,
              cancelable: true,
              touches: type === 'touchend' ? [] : [new Touch({ identifier: 1, target: stage, clientX: x, clientY: 400 })],
              changedTouches: [new Touch({ identifier: 1, target: stage, clientX: x, clientY: 400 })],
            }),
          );
        ev('touchstart', 300);
        ev('touchmove', 120);
        ev('touchend', 120);
      });
      await page.waitForTimeout(450);
    }

    // ---------------------------------------------------------------- L6
    const linkBox = await page.evaluate(() => {
      const a = [...document.querySelectorAll('.reader-content a[data-doc-href]')].find(
        (el) => (el.textContent || '').trim() === '跨章注 1',
      );
      if (!a) return null;
      const r = a.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    });
    check('the link reaches a page the finger can hit', !!linkBox && linkBox.w > 0, linkBox ? `${Math.round(linkBox.w)}x${Math.round(linkBox.h)}` : 'off page');

    if (linkBox) {
      // A real touch tap, not a synthesised click: this is the routeTap path.
      await page.touchscreen.tap(linkBox.x, linkBox.y);
      await page.waitForTimeout(800);
      check('a touch tap follows the link too', (await heading(page)) === '第二章', await heading(page));
    }

    await ctx.close();
  }

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
