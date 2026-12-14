// A page turn the finger owns.
//
// The claim being tested: while the finger is down the page is exactly where
// the thumb has dragged it, and the release either finishes that journey or
// puts the page back — the reader is never told about a turn it has not already
// been shown. The failures to rule out:
//   - the page lags the finger, or eases towards it (i.e. the gesture is only
//     reported, not obeyed);
//   - a drag that stops short still flips the page (or a real turn is thrown
//     away because the finger was 3px short);
//   - the release snaps instead of sliding from where the page was;
//   - the box the text lives in moves while the text slides;
//   - a cancelled gesture leaves the page standing half turned;
//   - a chapter edge lets the page be dragged off into blank paper.
//
// This file uses a one-chapter book on purpose: at an edge with nothing behind
// it the paper must not move at all. Chapter edges that DO have a neighbour
// page are pageturn-chapter.cjs.
//
// Touch events are synthesised in the page (deterministic timing, all gestures
// in one task). The real input pipeline is covered by device-turn.mjs and
// device-chapter.mjs on a phone; this file is about the state machine.
//
// Run: node web/e2e/run.cjs pageturn-drag
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP, __data = __e2e.DATA;
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';

const XHTML = fs.readFileSync(__data + '/ch1.xhtml', 'utf8');
const BODY = XHTML.slice(XHTML.indexOf('<body>') + 6, XHTML.indexOf('</body>'));
const HTML = Array.from({ length: 6 }, () => BODY).join('\n');

function mock(fx) {
  const chapter = () => ({ title: 'Chapter 1', html: fx.html });
  const backend = {
    RenderChapter: async () => chapter(),
    ChapterSource: async () => chapter(),
    GetBook: async () => fx.book,
    ListBooks: async () => [fx.book],
    ListChapters: async () => fx.chapters,
    BookTOC: async () => fx.toc,
    GetProgress: async () => fx.progress,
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
const FX = {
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
};

function tx(tr) {
  if (!tr || tr === 'none') return 0;
  const m = tr.match(/matrix(?:3d)?\(([^)]+)\)/);
  if (!m) return NaN;
  const n = m[1].split(',').map(Number);
  return tr.startsWith('matrix3d') ? n[12] : n[4];
}

// Everything that must hold still while the page moves.
const STATE = `(() => {
  const q = (s) => document.querySelector(s);
  const clip = q('.reader-clip').getBoundingClientRect();
  const spread = q('.reader-spread');
  const band = q('.turn-veil-band');
  const dragLayer = q('.reader-drag');
  const label = q('.page-sheet .page-num');
  const col = getComputedStyle(q('.reader-columns'));
  return {
    drag: getComputedStyle(dragLayer).transform,
    dragTd: getComputedStyle(dragLayer).transitionDuration,
    base: col.transform,
    stride: parseFloat(col.columnWidth) + parseFloat(col.columnGap),
    contentW: parseFloat(col.columnWidth),
    classes: spread.className,
    veil: document.querySelectorAll('.turn-veil').length,
    veilClass: q('.turn-veil') ? q('.turn-veil').className : null,
    bandX: band ? tx2(getComputedStyle(band).transform) : null,
    bandW: band ? band.offsetWidth : 0,
    clip: [Math.round(clip.left), Math.round(clip.top), Math.round(clip.width), Math.round(clip.height)],
    spreadBox: [Math.round(spread.getBoundingClientRect().width)],
    sheets: document.querySelectorAll('.page-sheet').length,
    peeks: document.querySelectorAll('.turn-peek').length,
    label: label ? label.textContent : null,
    labelOp: label ? getComputedStyle(label).opacity : null,
    viewW: q('.reader-clip').getBoundingClientRect().width,
  };
  function tx2(tr) {
    if (!tr || tr === 'none') return 0;
    const m = tr.match(/matrix(?:3d)?\\(([^)]+)\\)/);
    if (!m) return NaN;
    const n = m[1].split(',').map(Number);
    return tr.startsWith('matrix3d') ? n[12] : n[4];
  }
})()`;

async function openReader(ctx) {
  const p = await ctx.newPage();
  await p.addInitScript(mock, FX);
  await p.addInitScript(TOUCH);
  await p.goto(`${BASE}/books/b1/read`, { waitUntil: 'networkidle' });
  await p.waitForSelector('.reader-content p');
  await p.waitForSelector('.page-sheet .page-num');
  await p.waitForTimeout(200);
  return p;
}

const state = (p) => p.evaluate(STATE);
const g = {
  down: (p, x, y) => p.evaluate(([x, y]) => window.__g.down(x, y), [x, y]),
  move: (p, x, y) => p.evaluate(([x, y]) => window.__g.move(x, y), [x, y]),
  up: (p, x, y) => p.evaluate(([x, y]) => window.__g.up(x, y), [x, y]),
  cancel: (p) => p.evaluate(() => window.__g.cancel()),
};

async function main() {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  const phone = {
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  };
  const ctx = await browser.newContext(phone);

  /* ---------- 1. the page follows the finger ---------- */
  let p = await openReader(ctx);
  let s0 = await state(p);
  check('phone layout: one sheet, a real stride', s0.sheets === 1 && s0.stride > 200, `stride ${s0.stride}`);
  const y = 420;
  const x0 = 300;
  await g.down(p, x0, y);
  await g.move(p, x0 - 6, y); // under the 12px dead zone: nothing yet
  const dead = await state(p);
  check('a nudge under the dead zone moves nothing', tx(dead.drag) === 0 && dead.veil === 0, dead.drag);

  const follows = [];
  for (const d of [40, 100, 160]) {
    await g.move(p, x0 - d, y);
    const st = await state(p);
    follows.push({ d, x: tx(st.drag), st });
  }
  check(
    'the page sits exactly where the finger put it',
    follows.every((f) => Math.abs(f.x + f.d) < 0.6),
    follows.map((f) => `${f.d}->${Math.round(f.x)}`).join(' '),
  );
  await p.waitForTimeout(160); // let the page number finish stepping aside
  const mid = await state(p);
  const midX = tx(mid.drag);
  check(
    'and it is still there after holding still',
    Math.abs(midX + 160) < 0.6,
    `${Math.round(midX)}px`,
  );
  check(
    'the drag class is on, and the veil rides along',
    /\bturn-drag\b/.test(mid.classes) && mid.veilClass.includes('drag'),
    mid.classes,
  );

  // The band must be at the same progress as the page, i.e. inside the sheet
  // and moving right-to-left as the next page comes in.
  const p1 = 160 / s0.stride;
  const wantBand = mid.viewW - p1 * (mid.viewW + mid.bandW);
  check(
    'the shadow sits where the page edge is',
    Math.abs(mid.bandX - wantBand) < 2,
    `${Math.round(mid.bandX)} vs ${Math.round(wantBand)}`,
  );

  // Nothing but pixels: the base strip, the clip box, the sheet slots and the
  // page count are untouched by a drag.
  const still = [s0, dead, ...follows.map((f) => f.st)];
  check(
    'the strip itself never moves during the drag',
    still.every((s) => tx(s.base) === tx(s0.base)),
    still.map((s) => Math.round(tx(s.base))).join(' '),
  );
  check(
    'the clip box and the sheet slots hold still',
    new Set(still.map((s) => s.clip.join(','))).size === 1 &&
      new Set(still.map((s) => s.sheets)).size === 1,
    [...new Set(still.map((s) => s.clip.join(',')))].join(' | '),
  );
  check(
    'the page number steps aside while the page is in the hand',
    Number(mid.labelOp) === 0,
    mid.labelOp,
  );

  /* ---------- 2. letting go short puts the page back ---------- */
  // Back to a sixth of a page: well under the threshold, and no flick.
  const shortD = Math.round(s0.stride * 0.15);
  await g.move(p, x0 - shortD, y);
  const beforeRelease = await state(p);
  check('dragging back shortens the turn', Math.abs(tx(beforeRelease.drag) + shortD) < 0.6, beforeRelease.drag);
  await g.up(p, x0 - shortD, y);
  const settleStart = await state(p);
  check(
    'the release slides instead of snapping',
    /\bturn-settle\b/.test(settleStart.classes) && parseFloat(settleStart.dragTd) > 0,
    `${settleStart.classes} transition=${settleStart.dragTd}`,
  );
  await p.waitForTimeout(60);
  const midSettle = await state(p);
  const clamped = Math.abs(tx(midSettle.drag));
  check(
    'the page is on its way back, between where it was and home',
    clamped > 0 && clamped < Math.abs(tx(beforeRelease.drag)),
    `released at ${Math.round(tx(beforeRelease.drag))}, now ${Math.round(tx(midSettle.drag))}`,
  );
  await p.waitForTimeout(400);
  const back = await state(p);
  check(
    'a short drag leaves the page exactly where it started',
    tx(back.drag) === 0 && tx(back.base) === tx(s0.base) && back.label === s0.label,
    `drag=${Math.round(tx(back.drag))} base=${Math.round(tx(back.base))} label=${back.label}`,
  );
  check(
    'and nothing is left mounted',
    back.veil === 0 && !/turn-(drag|settle)/.test(back.classes) && Number(back.labelOp) === 1,
    `${back.classes} veil=${back.veil} labelOp=${back.labelOp}`,
  );

  /* ---------- 3. letting go past a third turns the page ---------- */
  const far = Math.round(s0.stride * 0.62);
  await g.down(p, x0, y);
  for (let i = 1; i <= 4; i++) await g.move(p, x0 - (far / 4) * i, y);
  await g.up(p, x0 - far, y);
  await p.waitForTimeout(120);
  const settling = await state(p);
  check(
    'the released page keeps travelling towards the next one',
    tx(settling.drag) < -far * 0.9,
    `${Math.round(tx(settling.drag))} of ${-s0.stride}`,
  );
  await p.waitForTimeout(400);
  const done = await state(p);
  check(
    'it lands exactly one stride further',
    Math.abs(tx(done.base) - (tx(s0.base) - s0.stride)) < 0.6 && tx(done.drag) === 0,
    `base ${Math.round(tx(s0.base))} -> ${Math.round(tx(done.base))}, drag ${Math.round(tx(done.drag))}`,
  );
  check(
    'the page number came back on the new page',
    done.label !== s0.label && Number(done.labelOp) === 1 && done.veil === 0,
    `${s0.label} -> ${done.label}, veil=${done.veil}`,
  );

  /* ---------- 4. a flick turns the page however short it is ---------- */
  p = await openReader(ctx);
  s0 = await state(p);
  await g.down(p, x0, y);
  await g.move(p, x0 - 24, y);
  await p.waitForTimeout(10);
  await g.move(p, x0 - 48, y);
  await p.waitForTimeout(10);
  await g.move(p, x0 - 72, y);
  await g.up(p, x0 - 72, y);
  await p.waitForTimeout(500);
  const flicked = await state(p);
  check(
    'a 72px flick still finishes the turn',
    Math.abs(tx(flicked.base) - (tx(s0.base) - s0.stride)) < 0.6 && flicked.veil === 0,
    `base -> ${Math.round(tx(flicked.base))} (expected ${Math.round(tx(s0.base) - s0.stride)})`,
  );

  /* ---------- 5. a cancelled gesture interrupts the turn ---------- */
  p = await openReader(ctx);
  s0 = await state(p);
  await g.down(p, x0, y);
  for (const d of [60, 140, 220]) await g.move(p, x0 - d, y);
  const held = await state(p);
  check('the page is off its mark before the cancel', Math.abs(tx(held.drag) + 220) < 0.6, held.drag);
  await g.cancel(p);
  await p.waitForTimeout(420);
  const cancelled = await state(p);
  check(
    'a cancelled gesture puts the page back where it was',
    tx(cancelled.drag) === 0 && tx(cancelled.base) === tx(s0.base) && cancelled.veil === 0,
    `drag=${Math.round(tx(cancelled.drag))} base=${Math.round(tx(cancelled.base))}`,
  );

  /* ---------- 6. an edge with no neighbour refuses to lift the paper ---------- */
  // Page 1 of the only chapter of a one-chapter book: there is no previous
  // chapter to pull in, so no neighbour page exists to slide in behind this one.
  // The paper must stay where it is — nothing is promised that cannot be shown.
  // (The neighbour case is pageturn-chapter.cjs, which has real chapters on both
  // sides; the fallback there is the old cross-fade.)
  await g.down(p, 60, y);
  await g.move(p, 160, y);
  await g.move(p, 240, y);
  const edge = await state(p);
  check(
    'pulling at a chapter edge moves nothing',
    tx(edge.drag) === 0 && edge.veil === 0 && !/turn-drag/.test(edge.classes),
    `drag=${Math.round(tx(edge.drag))} veil=${edge.veil}`,
  );
  check('and there is no neighbour page to have pulled in', edge.peeks === 0, `${edge.peeks} peek layer(s)`);
  await g.up(p, 240, y);
  await p.waitForTimeout(300);
  const edgeEnd = await state(p);
  check(
    'and releasing there leaves the reader on its page',
    tx(edgeEnd.base) === tx(s0.base) && edgeEnd.label === s0.label && edgeEnd.veil === 0,
    edgeEnd.label,
  );

  /* ---------- 7. dragging back and forth picks the side the finger is on ---------- */
  await g.down(p, x0, y);
  for (const d of [80, 160]) await g.move(p, x0 - d, y);
  const fwd = await state(p);
  await g.move(p, x0 - 20, y);
  const shrunk = await state(p);
  check(
    'dragging back shortens the turn instead of finishing it',
    Math.abs(tx(fwd.drag) + 160) < 0.6 && Math.abs(tx(shrunk.drag) + 20) < 0.6,
    `${Math.round(tx(fwd.drag))} -> ${Math.round(tx(shrunk.drag))}`,
  );
  await g.cancel(p);
  await p.waitForTimeout(400);
  await p.close();

  /* ---------- 7b. a second flick catches the page still sliding ---------- */
  // A fast reader does not wait 210ms between flicks. The new touch has to take
  // the page where it is, not jump it to the next one and not ignore it.
  p = await openReader(ctx);
  s0 = await state(p);
  const firstD = Math.round(s0.stride * 0.55);
  await g.down(p, x0, y);
  for (let i = 1; i <= 4; i++) await g.move(p, x0 - (firstD / 4) * i, y);
  await g.up(p, x0 - firstD, y);
  await p.waitForTimeout(70); // mid-slide
  const sliding = await state(p);
  check(
    'the page is still sliding when the next touch lands',
    /\bturn-settle\b/.test(sliding.classes) && Math.abs(tx(sliding.drag)) > 8,
    `${sliding.classes} at ${Math.round(tx(sliding.drag))}`,
  );
  const caughtAt = tx(sliding.drag);
  // The sample above is a snapshot of a page that is STILL moving, so it has
  // drifted by the time the finger lands — comparing the caught position to it
  // measured the machine's frame pacing, not the behaviour (it went red the day
  // an unrelated stylesheet landed and shifted the animation's phase). Both the
  // catch and the 20px move therefore happen inside ONE task: no frame can slip
  // between them, so the only thing between the two reads is the drag itself.
  const catchRun = await p.evaluate(
    ([x, y, src]) => {
      window.__g.down(x, y);
      const at = eval(src);
      window.__g.move(x - 20, y);
      return { at, after: eval(src) };
    },
    [x0, y, STATE],
  );
  const caught = await state(p);
  check(
    'the new touch catches it where it is',
    /\bturn-drag\b/.test(caught.classes) &&
      Math.abs(tx(catchRun.after.drag) - (tx(catchRun.at.drag) - 20)) < 8,
    `sliding at ${Math.round(caughtAt)}, caught at ${Math.round(tx(catchRun.at.drag))}, now ${Math.round(
      tx(catchRun.after.drag),
    )} after a 20px drag`,
  );
  for (const d of [80, 160]) await g.move(p, x0 - d, y);
  await g.up(p, x0 - 160, y);
  await p.waitForTimeout(450);
  const afterCatch = await state(p);
  check(
    'and the two flicks are one page, not two',
    Math.abs(tx(afterCatch.base) - (tx(s0.base) - s0.stride)) < 0.6 && afterCatch.veil === 0,
    `base ${Math.round(tx(s0.base))} -> ${Math.round(tx(afterCatch.base))}`,
  );
  await p.close();

  /* ---------- 8. reduced motion is not a page under the thumb ---------- */
  const rm = await browser.newContext({ ...phone, reducedMotion: 'reduce' });
  p = await openReader(rm);
  s0 = await state(p);
  await g.down(p, x0, y);
  for (const d of [60, 140, 220]) await g.move(p, x0 - d, y);
  const rmHeld = await state(p);
  check(
    'prefers-reduced-motion never lifts the page',
    tx(rmHeld.drag) === 0 && rmHeld.veil === 0,
    `drag=${Math.round(tx(rmHeld.drag))} veil=${rmHeld.veil}`,
  );
  await g.up(p, x0 - 220, y);
  await p.waitForTimeout(400);
  const rmDone = await state(p);
  check(
    'but the swipe still turns the page, instantly',
    Math.abs(tx(rmDone.base) - (tx(s0.base) - s0.stride)) < 0.6,
    `base -> ${Math.round(tx(rmDone.base))}`,
  );
  await p.close();
  await rm.close();

  /* ---------- 9. the real input pipeline ---------- */
  // Same commit case, but through CDP touch events: the synthetic path above
  // proves the state machine, this proves a real touch reaches it.
  p = await openReader(ctx);
  s0 = await state(p);
  const cdp = await ctx.newCDPSession(p);
  const touch = (type, x, yy) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchEnd' ? [] : [{ x, y: yy, id: 1 }],
    });
  await touch('touchStart', 320, y);
  for (const d of [40, 90, 140, 190, 240]) {
    await touch('touchMove', 320 - d, y);
    await p.waitForTimeout(12);
  }
  const real = await state(p);
  check(
    'a real touch drags the page too',
    Math.abs(tx(real.drag) + 240) < 1.5,
    `${Math.round(tx(real.drag))}px at 240px of drag`,
  );
  await touch('touchEnd', 320 - 240, y);
  await p.waitForTimeout(500);
  const realDone = await state(p);
  check(
    'and its release finishes the turn',
    Math.abs(tx(realDone.base) - (tx(s0.base) - s0.stride)) < 0.6 && realDone.veil === 0,
    `base -> ${Math.round(tx(realDone.base))}`,
  );

  await browser.close();
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} passed`);
  process.exit(bad.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
