// 翻页灵敏度：把「拖多长才翻页」变成一个真的能改的设置。
//
// What is being tested, and why it cannot be eyeballed:
//   - the same drag must turn the page at 灵敏 and return it at 稳重 (a setting
//     that only changes a number nobody can measure is not a setting);
//   - 标准 must still be exactly the shipped threshold (stride * 0.3, clamped
//     48..160) — an existing reader must not feel their book change under them;
//   - the flick shortcut has to scale too, or 稳重 could be beaten by a 20px
//     twitch;
//   - the Aa sheet shows the pixel distance the gesture actually uses, and
//     changing the level there takes effect without reopening the book;
//   - Me→设置 writes the same key the reader reads.
//
// Synthetic touches (in-page TouchEvent) keep the timing deterministic: each
// gesture is judged on distance, never on a race with the 120ms velocity
// window — the helper waits out that window before releasing, so the flick
// path is tested only where it is named.
//
// Run: node web/e2e/run.cjs turn-sensitivity
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP, __data = __e2e.DATA;
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const KEY = 'epubmaker.turnSensitivity';

const XHTML = fs.readFileSync(__data + '/ch1.xhtml', 'utf8');
const BODY = XHTML.slice(XHTML.indexOf('<body>') + 6, XHTML.indexOf('</body>'));
const HTML = Array.from({ length: 8 }, () => BODY).join('\n');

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
  };
})();
`;

const BOOK = {
  id: 'b1', title: 'Lessons in Chemistry', author: 'Bonnie Garmus', language: 'en',
  publisher: '', description: '', identifier: '', coverHref: null, coverUrl: null,
  thumbUrl: null, sourceName: null, chapterCount: 1, tags: [], deletedAt: null,
  createdAt: '', updatedAt: '',
};
const FX = {
  html: HTML,
  book: BOOK,
  chapters: [{ id: 'c1', bookId: 'b1', index: 0, title: 'Chapter 1', href: 'c1.xhtml', updatedAt: '' }],
  toc: [{ href: 'c1.xhtml', title: 'Chapter 1' }],
  progress: null,
};

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const GEO = `(() => {
  const el = document.querySelector('.reader-columns');
  if (!el) return { missing: true, url: location.pathname, text: document.body.innerText.slice(0, 120), html: document.getElementById('root')?.innerHTML.slice(0, 160) };
  const col = getComputedStyle(el);
  const base = col.transform;
  const m = base.match(/matrix(?:3d)?\\(([^)]+)\\)/);
  const n = m ? m[1].split(',').map(Number) : [0];
  return {
    stride: parseFloat(col.columnWidth) + parseFloat(col.columnGap),
    base: base.startsWith('matrix3d') ? n[12] : n[4],
  };
})()`;

const g = {
  down: (p, x, y) => p.evaluate(([x, y]) => window.__g.down(x, y), [x, y]),
  move: (p, x, y) => p.evaluate(([x, y]) => window.__g.move(x, y), [x, y]),
  up: (p, x, y) => p.evaluate(([x, y]) => window.__g.up(x, y), [x, y]),
};

async function openReader(ctx, level) {
  const p = await ctx.newPage();
  await p.addInitScript(mock, FX);
  await p.addInitScript(TOUCH);
  await p.goto(`${BASE}/books/b1/read`, { waitUntil: 'networkidle' });
  // The reader reads the key when it mounts, so it has to be written before
  // the mount — i.e. between two loads, not after this one.
  await p.evaluate((lv) => localStorage.setItem('epubmaker.turnSensitivity', lv), level);
  await p.reload({ waitUntil: 'networkidle' });
  await p.waitForSelector('.reader-content p');
  await p.waitForSelector('.page-sheet .page-num');
  // Paged mode only: the strip the swipe translates. Without it the gesture
  // assertions below have nothing to measure.
  await p.waitForSelector('.reader-columns');
  await p.waitForTimeout(250);
  return p;
}

/**
 * One slow swipe of `dist` px to the left. The 200ms pause before release
 * puts every sample outside the 120ms velocity window, so the gesture is
 * judged purely by distance — that is the point of these cases.
 */
async function swipe(p, dist) {
  await p.waitForSelector('.reader-columns', { timeout: 5000 });
  const x0 = 330;
  const y = 430;
  const before = await p.evaluate(GEO);
  if (before.missing) throw new Error('no .reader-columns: ' + JSON.stringify(before));
  await g.down(p, x0, y);
  for (let i = 1; i <= 4; i++) await g.move(p, x0 - (dist * i) / 4, y);
  await p.waitForTimeout(220);
  await g.up(p, x0 - dist, y);
  await p.waitForTimeout(460); // 210ms slide + margin
  const after = await p.evaluate(GEO);
  const delta = after.base - before.base;
  return { turned: Math.abs(delta + before.stride) < 0.6, delta, stride: before.stride };
}

/**
 * A fast flick: two moves, ~10ms apart, so `flickVelocity` (a 120ms window of
 * sampled positions) sees a real speed rather than one frame of noise. The
 * first move must clear the 12px dead zone, otherwise the drag is not live yet
 * and the second move would be its first — one sample is no velocity at all.
 */
async function flick(p, dist) {
  await p.waitForSelector('.reader-columns', { timeout: 5000 });
  const x0 = 330;
  const y = 430;
  const before = await p.evaluate(GEO);
  if (before.missing) throw new Error('no .reader-columns: ' + JSON.stringify(before));
  await g.down(p, x0, y);
  await g.move(p, x0 - 14, y);
  await g.move(p, x0 - dist, y);
  await g.up(p, x0 - dist, y);
  await p.waitForTimeout(460);
  const after = await p.evaluate(GEO);
  return { turned: Math.abs((after.base - before.base) + before.stride) < 0.6, stride: before.stride };
}

async function main() {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });

  /* ---------- 1. the four levels, on the same five distances ---------- */
  // Each distance sits between two of the levels' thresholds, so the whole
  // matrix says something: 0.05 under everything, 0.11 only 极灵敏, 0.22 not
  // 标准, 0.38 not 稳重, and 0.55 past all four.
  const levels = ['feather', 'light', 'normal', 'firm'];
  for (const lv of levels) {
    const p = await openReader(ctx, lv);
    const geo = await p.evaluate(GEO);
    const D = geo.stride;
    const expect = {
      feather: [false, true, true, true, true],
      light: [false, false, true, true, true],
      normal: [false, false, false, true, true],
      firm: [false, false, false, false, true],
    }[lv];
    const fractions = [0.05, 0.11, 0.22, 0.38, 0.55];
    const got = [];
    for (let i = 0; i < fractions.length; i++) {
      const dist = Math.round(D * fractions[i]);
      const r = await swipe(p, dist);
      got.push(r.turned);
      check(
        `${lv}: a ${dist}px drag (${Math.round(fractions[i] * 100)}% of ${Math.round(D)}px) ${expect[i] ? 'turns' : 'does not turn'}`,
        r.turned === expect[i],
        `turned=${r.turned} delta=${Math.round(r.delta)}`,
      );
    }
    check(
      `${lv}: verdicts are monotonic in distance`,
      got.every((on, i) => i === 0 || on || !got[i - 1]),
      got.join(','),
    );
    await p.close();
  }

  /* ---------- 2. 标准 is still the shipped threshold ---------- */
  {
    const p = await openReader(ctx, 'normal');
    const D = (await p.evaluate(GEO)).stride;
    const shipped = Math.min(Math.max(D * 0.3, 48), 160);
    const justUnder = Math.round(shipped - 6);
    const justOver = Math.round(shipped + 6);
    const a = await swipe(p, justUnder);
    check(`标准: ${justUnder}px (threshold ${Math.round(shipped)}) still returns the page`, !a.turned);
    const b = await swipe(p, justOver);
    check(`标准: ${justOver}px turns it`, b.turned, `delta=${Math.round(b.delta)}`);
    await p.close();
  }

  /* ---------- 3. a flick still counts, and 稳重 raises its floor ---------- */
  {
    const p = await openReader(ctx, 'firm');
    const short = 20; // above the old hard 16px floor, under 稳重's 27px
    const a = await flick(p, short);
    check(`稳重: a ${short}px flick (floor 27px) does not turn`, !a.turned);
    const b = await flick(p, 60);
    check('稳重: a 60px flick does turn', b.turned);
    await p.close();
  }
  {
    // 30px is the distance the flick shortcut exists for: far under 标准's
    // 121px drag threshold, comfortably over its 16px flick floor. A slow 30px
    // drag returns the page (section 1, 40px); the same 30px, thrown, turns it.
    const p = await openReader(ctx, 'normal');
    const a = await flick(p, 30);
    check('标准: a 30px flick turns even though a 30px drag would not', a.turned);
    await p.close();
  }

  /* ---------- 4. the Aa sheet: live, and honest about pixels ---------- */
  {
    const p = await openReader(ctx, 'normal');
    const D = (await p.evaluate(GEO)).stride;
    await p.evaluate(() => document.querySelector('.m-aa').closest('button').click());
    await p.waitForSelector('.rd-sheet', { state: 'visible' });
    const row = await p.evaluate(() => {
      const rows = [...document.querySelectorAll('.rd-set-row')];
      const r = rows.find((x) => x.textContent.includes('翻页灵敏度'));
      if (!r) return null;
      const on = r.querySelector('.rd-seg button.on');
      return {
        desc: r.querySelector('.rd-set-desc')?.textContent.trim(),
        on: on?.textContent,
        labels: [...r.querySelectorAll('.rd-seg button')].map((b) => b.textContent),
      };
    });
    const wantPx = Math.round(Math.min(Math.max(D * 0.3, 48), 160));
    check('Aa sheet has the row, with all four levels', !!row && row.labels.join('') === '极灵敏灵敏标准稳重', JSON.stringify(row?.labels));
    check('it starts on 标准', row?.on === '标准', row?.on);
    check(`the hint names the real distance (${wantPx}px)`, !!row && row.desc.includes(String(wantPx)), row?.desc);

    // Pick 稳重 from the sheet; the next swipe must obey it without a reload.
    await p.evaluate(() => {
      const r = [...document.querySelectorAll('.rd-set-row')].find((x) =>
        x.textContent.includes('翻页灵敏度'),
      );
      [...r.querySelectorAll('.rd-seg button')].find((b) => b.textContent === '稳重').click();
    });
    const after = await p.evaluate(() => ({
      stored: localStorage.getItem('epubmaker.turnSensitivity'),
      desc: [...document.querySelectorAll('.rd-set-row')]
        .find((x) => x.textContent.includes('翻页灵敏度'))
        .querySelector('.rd-set-desc').textContent.trim(),
    }));
    check('picking 稳重 writes the key at once', after.stored === 'firm', after.stored);
    check('and the hint follows', after.desc !== row?.desc, `${row?.desc} → ${after.desc}`);

    await p.evaluate(() => document.querySelector('.sheet-mask').click());
    await p.waitForSelector('.rd-sheet', { state: 'detached' });
    const mid = Math.round(D * 0.38);
    const r1 = await swipe(p, mid);
    check(`the same ${mid}px drag no longer turns at 稳重 (no reload)`, !r1.turned);

    // Back to 灵敏: it must turn again.
    await p.evaluate(() => document.querySelector('.m-aa').closest('button').click());
    await p.waitForSelector('.rd-sheet', { state: 'visible' });
    await p.evaluate(() => {
      const r = [...document.querySelectorAll('.rd-set-row')].find((x) =>
        x.textContent.includes('翻页灵敏度'),
      );
      [...r.querySelectorAll('.rd-seg button')].find((b) => b.textContent === '灵敏').click();
    });
    await p.evaluate(() => document.querySelector('.sheet-mask').click());
    await p.waitForSelector('.rd-sheet', { state: 'detached' });
    const r2 = await swipe(p, mid);
    check(`and it turns again after picking 灵敏`, r2.turned, `delta=${Math.round(r2.delta)}`);
    await p.close();
  }

  /* ---------- 5. Me→设置 writes the same key ---------- */
  {
    const p = await ctx.newPage();
    await p.addInitScript(mock, FX);
    await p.goto(`${BASE}/settings`, { waitUntil: 'networkidle' });
    // Earlier cases left the key on whatever they picked; this one asserts the
    // default row, so it starts from the default.
    await p.evaluate((k) => localStorage.setItem(k, 'normal'), KEY);
    await p.reload({ waitUntil: 'networkidle' });
    await p.waitForSelector('.st-row');
    const row = await p.evaluate(() => {
      const r = [...document.querySelectorAll('.st-row')].find((x) =>
        x.textContent.includes('翻页灵敏度'),
      );
      if (!r) return null;
      return {
        labels: [...r.querySelectorAll('.rd-seg button')].map((b) => b.textContent),
        small: r.querySelector('small')?.textContent,
        on: r.querySelector('.rd-seg button.on')?.textContent,
      };
    });
    check('settings page has the row on 标准', !!row && row.on === '标准', JSON.stringify(row?.labels));
    check('its hint is a share of the page, not a pixel count', !!row && /30%/.test(row.small), row?.small);
    await p.evaluate(() => {
      const r = [...document.querySelectorAll('.st-row')].find((x) =>
        x.textContent.includes('翻页灵敏度'),
      );
      [...r.querySelectorAll('.rd-seg button')].find((b) => b.textContent === '稳重').click();
    });
    const stored = await p.evaluate(() => localStorage.getItem('epubmaker.turnSensitivity'));
    check('clicking 稳重 stores firm', stored === 'firm', stored);
    const hint = await p.evaluate(
      () =>
        [...document.querySelectorAll('.st-row')]
          .find((x) => x.textContent.includes('翻页灵敏度'))
          .querySelector('small').textContent,
    );
    check('and the row says 50% now', /50%/.test(hint), hint);
    await p.screenshot({ path: __tmp + '/turn-settings.png', fullPage: false });
    await p.close();
  }

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
