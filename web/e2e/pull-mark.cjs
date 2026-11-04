// Pulling the page down marks it.
//
// The claim being tested: a deliberate downward pull on a page pulls a tag out
// of its top edge, and letting go past the point marks the page; the same pull
// on a marked page takes the tag away. The failures to rule out:
//   - the tag fires while the finger is still moving (a mark nobody released);
//   - a short pull — the kind a thumb makes while settling — marks the page;
//   - the gesture eats the tap: pulling 40px and letting go must not open the
//     chrome as if it had been a tap;
//   - the gesture eats the page turn: a horizontal swipe still has to turn;
//   - the tag and the bookmark are two different truths (tag says marked, the
//     bookmarks list says not);
//   - a cancelled gesture leaves the tag hanging half pulled.
//
// Touches are synthesised in the page (see pageturn-drag.cjs for why). The
// backend is the acceptance harness' window.go seam, recording every call so
// "no call before the release" is a fact and not an impression.
//
// Run: node web/e2e/run.cjs pull-mark
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP, __data = __e2e.DATA;
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';

const XHTML = fs.readFileSync(__data + '/ch1.xhtml', 'utf8');
const BODY = XHTML.slice(XHTML.indexOf('<body>') + 6, XHTML.indexOf('</body>'));
const HTML = Array.from({ length: 6 }, () => BODY).join('\n');

// The backend, with bookmarks kept in a mutable store so the reader's own
// ListBookmarks and the writes it makes agree with each other.
function mock(fx) {
  const chapter = () => ({ title: 'Chapter 1', html: fx.html });
  const calls = [];
  const store = { bookmarks: (fx.bookmarks || []).slice(), seq: 0 };
  window.__calls = calls;
  window.__store = store;
  const backend = {
    RenderChapter: async () => chapter(),
    ChapterSource: async () => chapter(),
    GetBook: async () => fx.book,
    ListBooks: async () => [fx.book],
    ListChapters: async () => fx.chapters,
    BookTOC: async () => fx.toc,
    GetProgress: async () => fx.progress,
    SaveProgress: async () => null,
    ListBookmarks: async () => store.bookmarks.slice(),
    AddBookmark: async (bookId, chapterId, anchor, label) => {
      calls.push({ m: 'add', bookId, chapterId, anchor, label });
      const hit = store.bookmarks.find(
        (b) => b.chapterId === chapterId && b.anchor === anchor,
      );
      if (hit) return hit; // the backend merges a duplicate into the row it has
      const b = {
        id: 'bm' + ++store.seq,
        bookId,
        chapterId,
        anchor,
        label: label || '',
        createdAt: '2026-11-01T10:00:00Z',
      };
      store.bookmarks.push(b);
      return b;
    },
    DeleteBookmark: async (id) => {
      calls.push({ m: 'del', id });
      store.bookmarks = store.bookmarks.filter((b) => b.id !== id);
      return null;
    },
    ListAnnotations: async () => [],
    // A tap on a word asks for a lookup; the gesture must never become one,
    // but the mock still has to answer or the reader's card crashes on null.
    LookupWord: async () => ({
      found: false,
      query: '',
      matched: '',
      lemmatized: false,
      common: false,
      seenCount: 0,
      recorded: false,
      vocabId: '',
    }),
    DictStatus: async () => ({ installed: true, path: '', entries: 770000 }),
  };
  window.go = {
    app: {
      Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
      App: new Proxy({}, { get: () => async () => '' }),
    },
  };
}

// Synthetic touches. `target` must be inside the reader's listener host.
const TOUCH = `
(() => {
  const host = () => document.querySelector('.reader-stage');
  let last = null;
  const mk = (x, y) => new Touch({ identifier: 7, target: host(), clientX: x, clientY: y, pageX: x, pageY: y });
  const fire = (type, touches, changed) =>
    host().dispatchEvent(new TouchEvent(type, {
      bubbles: true, cancelable: true, composed: true,
      touches, targetTouches: touches, changedTouches: changed,
    }));
  window.__g = {
    down(x, y) { last = mk(x, y); fire('touchstart', [last], [last]); },
    move(x, y) { last = mk(x, y); fire('touchmove', [last], [last]); },
    up(x, y) { const t = mk(x, y); fire('touchend', [], [t]); last = null; },
    cancel() { fire('touchcancel', [], last ? [last] : []); last = null; },
  };
})();
`;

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
  tags: [],
  deletedAt: null,
  createdAt: '',
  updatedAt: '',
};

function fixture(bookmarks) {
  return {
    html: HTML,
    book: BOOK,
    chapters: [
      {
        id: 'c1',
        bookId: 'b1',
        index: 0,
        title: 'Chapter 1: November 1961',
        href: 'c1.xhtml',
        updatedAt: '',
      },
    ],
    toc: [{ href: 'c1.xhtml', title: 'Chapter 1: November 1961' }],
    progress: null,
    bookmarks: bookmarks || [],
  };
}

// Everything the assertions look at. `h` is the ribbon's own height, which is
// the only honest answer to "does the page look marked".
const STATE = `(() => {
  const wrap = document.querySelector('.page-tag-wrap');
  const tag = document.querySelector('.page-tag');
  const num = document.querySelector('.page-sheet .page-num');
  const top = document.querySelector('.reader-chrome.top');
  const cs = tag ? getComputedStyle(tag) : null;
  return {
    tag: !!tag,
    h: tag ? Math.round(tag.getBoundingClientRect().height) : null,
    drag: wrap ? wrap.dataset.drag : null,
    armed: wrap ? wrap.dataset.armed : null,
    on: wrap ? wrap.classList.contains('on') : null,
    label: document.querySelector('.page-tag-label')?.textContent || '',
    labelOpacity: document.querySelector('.page-tag-label')
      ? Number(getComputedStyle(document.querySelector('.page-tag-label')).opacity)
      : null,
    pe: cs ? cs.pointerEvents : null,
    page: num ? num.textContent.trim() : null,
    chromeHidden: top ? top.className.includes('chrome-hidden') : null,
    toast: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent.trim()),
    calls: window.__calls.slice(),
    bookmarks: window.__store.bookmarks.length,
    bmIds: window.__store.bookmarks.map((b) => b.id),
    card: !!document.querySelector('.dict-card'),
  };
})()`;

async function openReader(ctx, bookmarks) {
  const p = await ctx.newPage();
  await p.addInitScript(mock, fixture(bookmarks));
  await p.addInitScript(TOUCH);
  await p.goto(`${BASE}/books/b1/read`, { waitUntil: 'networkidle' });
  await p.waitForSelector('.reader-content p');
  await p.waitForSelector('.page-sheet .page-num');
  await p.waitForTimeout(250);
  return p;
}

const state = (p) => p.evaluate(STATE);
const g = {
  down: (p, x, y) => p.evaluate(([x, y]) => window.__g.down(x, y), [x, y]),
  move: (p, x, y) => p.evaluate(([x, y]) => window.__g.move(x, y), [x, y]),
  up: (p, x, y) => p.evaluate(([x, y]) => window.__g.up(x, y), [x, y]),
  cancel: (p) => p.evaluate(() => window.__g.cancel()),
};

// A pull: straight down, no horizontal drift, with a couple of move events so
// the gesture is a drag and not a teleport.
async function pull(p, x, y0, distance) {
  await g.down(p, x, y0);
  for (const f of [0.3, 0.65, 1]) {
    await g.move(p, x, y0 + Math.round(distance * f));
  }
}

async function main() {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });

  /* ---------- 1. at rest the page shows nothing ---------- */
  let p = await openReader(ctx);
  let s0 = await state(p);
  check('the tag element exists and hangs shut', s0.tag && s0.h === 0, `h=${s0.h}`);
  check('it does not take the finger\'s taps', s0.pe === 'none', s0.pe);

  /* ---------- 2. a short pull is not a mark ---------- */
  await pull(p, 195, 520, 60);
  const mid = await state(p);
  check('the ribbon follows the finger', mid.h > 10 && mid.h < 60, `h=${mid.h}`);
  check('it is not armed yet', mid.armed !== 'true', String(mid.armed));
  await g.up(p, 195, 580);
  await p.waitForTimeout(320);
  const short = await state(p);
  check(
    'letting go short writes nothing',
    short.calls.length === 0 && short.h === 0 && short.armed === 'false',
    `calls=${JSON.stringify(short.calls)} h=${short.h}`,
  );
  check(
    'and it is not read as a tap on the page',
    short.chromeHidden === s0.chromeHidden,
    `${s0.chromeHidden} -> ${short.chromeHidden}`,
  );
  check('no word card was opened by the drag', !short.card, String(short.card));

  /* ---------- 3. the tag arms, then marks on release ---------- */
  await pull(p, 195, 520, 120);
  await p.waitForTimeout(220); // the label fades in; read it after it has
  const armed = await state(p);
  check('crossing the threshold arms the ribbon', armed.armed === 'true', armed.armed);
  check('the label says what letting go will do', /添加/.test(armed.label), armed.label);
  check('the label is shown once armed', Number(armed.labelOpacity) > 0.5, armed.labelOpacity);
  check('but nothing is written before the release', armed.calls.length === 0, JSON.stringify(armed.calls));
  check('the window grows no wider than the pull', armed.h > 60, `h=${armed.h}`);

  await g.up(p, 195, 640);
  await p.waitForTimeout(400);
  const marked = await state(p);
  const add = marked.calls.find((c) => c.m === 'add');
  check(
    'the release marks the page',
    !!add && add.chapterId === 'c1' && typeof add.anchor === 'number' && add.anchor >= 0,
    JSON.stringify(add),
  );
  check('exactly one bookmark was written', marked.calls.length === 1, JSON.stringify(marked.calls));
  check('the tag stays hanging', marked.h > 0 && marked.on === true, `h=${marked.h} on=${marked.on}`);
  check('the page did not turn under it', marked.page === s0.page, `${s0.page} -> ${marked.page}`);
  check('the reader says so', marked.toast.some((t) => /已添加书签/.test(t)), marked.toast.join(' | '));

  /* ---------- 4. the same pull takes it away ---------- */
  await pull(p, 195, 520, 120);
  const armedAgain = await state(p);
  check('pulling a marked page warns the other way', /删除/.test(armedAgain.label), armedAgain.label);
  await g.up(p, 195, 640);
  await p.waitForTimeout(400);
  const cleared = await state(p);
  const del = cleared.calls.find((c) => c.m === 'del');
  check(
    'the release deletes that bookmark',
    !!del && del.id === marked.bmIds[0],
    `${JSON.stringify(del)} vs ${marked.bmIds}`,
  );
  check('the tag goes away with it', cleared.h === 0 && cleared.on === false, `h=${cleared.h}`);
  check('and the reader says so', cleared.toast.some((t) => /已删除/.test(t)), cleared.toast.join(' | '));

  /* ---------- 5. a cancelled pull leaves the page as it found it ---------- */
  await pull(p, 195, 520, 120);
  await g.cancel(p);
  await p.waitForTimeout(320);
  const cancelled = await state(p);
  check(
    'a cancelled pull marks nothing and retracts',
    cancelled.calls.length === 2 && cancelled.h === 0 && cancelled.armed === 'false',
    `calls=${cancelled.calls.length} h=${cancelled.h}`,
  );

  /* ---------- 6. the swipe still turns the page ---------- */
  await g.down(p, 320, 500);
  for (const x of [280, 200, 120]) await g.move(p, x, 500);
  await g.up(p, 120, 500);
  await p.waitForTimeout(420);
  const turned = await state(p);
  check('a horizontal swipe still turns the page', turned.page !== s0.page, `${s0.page} -> ${turned.page}`);
  check('and the new page carries no tag', turned.h === 0, `h=${turned.h}`);

  /* ---------- 7. a tag that came from the notebook drawer ---------- */
  // The bookmark is already on page 1; opening the book must show it hanging,
  // which is what makes the tag the page's own state rather than the gesture's.
  const p2 = await openReader(ctx, [
    { id: 'bm0', bookId: 'b1', chapterId: 'c1', anchor: 0, label: '', createdAt: '2026-10-01T09:00:00Z' },
  ]);
  await p2.waitForTimeout(200);
  const restored = await state(p2);
  check(
    'a page bookmarked elsewhere opens with its tag hanging',
    restored.h > 0 && restored.on === true,
    `h=${restored.h} on=${restored.on}`,
  );
  check('and no gesture is needed to see it', restored.calls.length === 0, JSON.stringify(restored.calls));

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
