// A page turn must always be able to end.
//
// Two ways the gesture could previously leave the page standing half turned,
// with nothing left that the reader could do about it:
//
//   1. A chapter turn commits, the peek slides in to cover the swap — and the
//      destination chapter never arrives. The handoff (`peekHandoffRef`) is
//      only dropped by a measure pass that consumes the chapter intent, so with
//      no chapter there is no measure, and the reader is left on a frozen slide
//      that refuses every later drag (beginDragTurn and turn() both bail on the
//      handoff). It looks exactly like a stuck page: "卡在中间，再拖动就过不去".
//   2. A second finger lands mid-drag. touchstart sees two touches and sets
//      `active = false`; the touchend that follows then returns early, so the
//      page is never put down and sits where the last touchmove left it.
//
// Both are state-machine holes, so both are tested without a real touch stack:
// synthetic TouchEvents in the page, exactly like pageturn-drag.cjs.
//
// Run: node web/e2e/run.cjs pageturn-stall
const fs = require('fs');
const __e2e = require('./e2e-paths.cjs');
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const XHTML = fs.readFileSync(__e2e.DATA + '/ch1.xhtml', 'utf8');
const BODY = XHTML.slice(XHTML.indexOf('<body>') + 6, XHTML.indexOf('</body>'));
const LONG = Array.from({ length: 6 }, () => BODY).join('\n');
const SHORT = BODY.slice(0, 900);

const BOOK = {
  id: 'b1', title: 'Stall', author: 'a', language: 'en', publisher: '', description: '',
  identifier: '', coverHref: null, coverUrl: null, thumbUrl: null, sourceName: null,
  chapterCount: 2, tags: [], deletedAt: null, createdAt: '', updatedAt: '',
};

/**
 * `stallFrom` — the c2 render call at which the host stops answering. The peek
 * asks for c2 once while the reader sits on the last page; the chapter turn
 * asks again. 2 means "the peek is fine, the chapter itself never comes back".
 */
function mock({ stall, book, short, long }) {
  const seen = {};
  const answer = (cid) => ({ title: cid === 'c1' ? 'Chapter 1' : 'Chapter 2', html: cid === 'c1' ? short : long });
  const backend = {
    RenderChapter: async (_book, cid) => {
      seen[cid] = (seen[cid] || 0) + 1;
      window.__calls = seen;
      if (stall && cid === 'c2' && seen[cid] >= stall) return new Promise(() => {});
      return answer(cid);
    },
    ChapterSource: async (_b, cid) => answer(cid),
    GetBook: async () => book,
    ListBooks: async () => [book],
    ListChapters: async () => [
      { id: 'c1', bookId: 'b1', index: 0, title: 'Chapter 1', href: 'c1.xhtml', updatedAt: '' },
      { id: 'c2', bookId: 'b1', index: 1, title: 'Chapter 2', href: 'c2.xhtml', updatedAt: '' },
    ],
    BookTOC: async () => [
      { href: 'c1.xhtml', title: 'Chapter 1' },
      { href: 'c2.xhtml', title: 'Chapter 2' },
    ],
    GetProgress: async () => null,
    SaveProgress: async () => null,
    ListBookmarks: async () => [],
    ListAnnotations: async () => [],
    DictStatus: async () => ({ installed: true, path: '', entries: 1 }),
    LookupWord: async () => ({ found: false, query: '', recorded: false, entry: null }),
    LogClient: async () => null,
  };
  window.go = {
    app: {
      Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
      App: new Proxy({}, { get: () => async () => '' }),
    },
  };
}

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
    /** A second finger lands: the browser now reports two touches. */
    secondFinger(x, y) {
      const a = last || mk(x, y);
      const b = mk(x + 40, y + 40);
      fire('touchstart', [a, b], [b]);
    },
  };
})();
`;

const STATE = `(() => {
  const tx = (el) => {
    if (!el) return null;
    const tr = getComputedStyle(el).transform;
    if (!tr || tr === 'none') return 0;
    const m = tr.match(/matrix(?:3d)?\\(([^)]+)\\)/);
    const n = m[1].split(',').map(Number);
    return Math.round(tr.startsWith('matrix3d') ? n[12] : n[4]);
  };
  const col = document.querySelector('.reader-columns');
  const cs = col ? getComputedStyle(col) : null;
  return {
    drag: tx(document.querySelector('.reader-drag')),
    base: tx(col),
    stride: cs ? Math.round(parseFloat(cs.columnWidth) + parseFloat(cs.columnGap)) : null,
    cls: (document.querySelector('.reader-spread')?.className || '').replace('reader-spread', '').trim(),
    num: document.querySelector('.page-sheet .page-num')?.textContent || null,
    peeks: document.querySelectorAll('.turn-peek').length,
    // Where the neighbour page sits. At rest it is a whole spread off-screen;
    // covering the sheet means it is not.
    peekLeft: (() => {
      const el = document.querySelector('.turn-peek');
      if (!el) return null;
      return Math.round(el.getBoundingClientRect().left);
    })(),
    title: document.querySelector('.m-title')?.textContent || null,
    calls: JSON.stringify(window.__calls || {}),
  };
})()`;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const g = {
  down: (p, x, y) => p.evaluate(([x, y]) => window.__g.down(x, y), [x, y]),
  move: (p, x, y) => p.evaluate(([x, y]) => window.__g.move(x, y), [x, y]),
  up: (p, x, y) => p.evaluate(([x, y]) => window.__g.up(x, y), [x, y]),
  second: (p, x, y) => p.evaluate(([x, y]) => window.__g.secondFinger(x, y), [x, y]),
};

async function openReader(ctx, opts) {
  const p = await ctx.newPage();
  p.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
  p.on('console', (m) => { if (m.type() === 'error') console.log('[console]', m.text().slice(0, 300)); });
  // The mock runs in the page: everything it needs travels as its argument,
  // never as a closure over this file.
  await p.addInitScript(mock, { ...opts, book: BOOK, short: SHORT, long: LONG });
  await p.addInitScript(TOUCH);
  await p.goto(`${BASE}/books/b1/read`, { waitUntil: 'networkidle' });
  await p.waitForSelector('.reader-columns');
  // The peek is fetched a beat after the page settles.
  await p.waitForFunction(() => document.querySelectorAll('.turn-peek').length > 0, null, {
    timeout: 5000,
  });
  return p;
}

async function main() {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });

  /* ---------- 1. the destination chapter never arrives ---------- */
  // The peek is answered (so the drag can start), the chapter itself is not.
  let p = await openReader(ctx, { stall: 2 });
  const s0 = await p.evaluate(STATE);
  check('the reader starts on the only page of chapter 1', s0.num === '1 / 1', s0.num);
  check('and the next chapter is laid out behind the page', s0.peeks === 1, `${s0.peeks} peek`);

  const y = 420;
  const D = Math.round(s0.stride * 0.7);
  await g.down(p, 340, y);
  for (let i = 1; i <= 5; i++) await g.move(p, 340 - (D / 5) * i, y);
  const held = await p.evaluate(STATE);
  check('the drag brings the next chapter in', held.drag < -s0.stride * 0.5, `${held.drag}px`);
  await g.up(p, 340 - D, y);
  await p.waitForTimeout(300);
  const settling = await p.evaluate(STATE);
  check(
    'the release commits to the chapter and leaves the slide standing while it loads',
    settling.drag <= -s0.stride * 0.9,
    `${settling.drag}px of -${s0.stride}, ${settling.cls}`,
  );
  check('the destination chapter was asked for and has not answered', /"c2":2/.test(settling.calls), settling.calls);

  // The wait is the point: a chapter that never lands must not own the screen.
  await p.waitForTimeout(2600);
  const given = await p.evaluate(STATE);
  check(
    'the page is handed back instead of staying half turned',
    given.drag === 0 && !/turn-(drag|settle)/.test(given.cls),
    `drag=${given.drag} cls="${given.cls}"`,
  );
  // The neighbour page may come back (it is cached, and the reader is still on
  // the page a chapter turn starts from) — what it may not do is stand over the
  // page it never became.
  check(
    'the chapter that never arrived is not left covering the page',
    given.peekLeft === null || given.peekLeft >= 389,
    `peek at x=${given.peekLeft}${given.peeks ? '' : ' (none)'}`,
  );
  check('and the reader is still in chapter 1, where he actually is', given.title === 'Chapter 1', given.title);

  // The gesture has to work again — this is the complaint, said as a test.
  await g.down(p, 340, y);
  await g.move(p, 340 - 120, y);
  const again = await p.evaluate(STATE);
  check('a new drag moves the page again', Math.abs(again.drag + 120) <= 1, `${again.drag}px after a 120px drag`);
  await g.up(p, 340 - 120, y);
  await p.waitForTimeout(500);
  const settled = await p.evaluate(STATE);
  check('and its release puts it back', settled.drag === 0, `${settled.drag}px`);
  await p.close();

  /* ---------- 2. a second finger during a drag ---------- */
  p = await openReader(ctx, { stall: 0 });
  const t0 = await p.evaluate(STATE);
  await g.down(p, 340, y);
  await g.move(p, 300, y);
  await g.move(p, 250, y);
  const live = await p.evaluate(STATE);
  check('one finger has the page off its mark', live.drag === -90, `${live.drag}px`);
  await g.second(p, 250, y);
  await p.waitForTimeout(80);
  await g.up(p, 250, y);
  await p.waitForTimeout(600);
  const multi = await p.evaluate(STATE);
  check(
    'a second finger ends the drag instead of parking the page halfway',
    multi.drag === 0 && !/turn-(drag|settle)/.test(multi.cls),
    `drag=${multi.drag} cls="${multi.cls}"`,
  );
  check('on the page it started from', multi.base === t0.base && multi.num === t0.num, `${multi.num}`);
  await p.close();

  await browser.close();
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} passed`);
  process.exit(bad.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
