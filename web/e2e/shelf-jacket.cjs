// The jacket of a book that has no cover.
//
// Books imported without a jacket used to print their whole title into the
// cover box: five lines of body text on grey, one paragraph per card. The cover
// is now a printed jacket — a flat colour, one large form, the title set into a
// corner — with the colour, the form and the type's corner all drawn from the
// title.
//
// What has to stay true: the choice is deterministic (a book keeps its jacket),
// a shelf mixes pale and dark covers and more than one form, the type never
// spills out of the 74px-wide cover that four columns produce, and it stays
// readable on every colour the hash can produce.
//
// Run: node web/e2e/run.cjs shelf-jacket
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const path = require('path');
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const PHONE = { width: 360, height: 758 };
// A 1x1 PNG: the one book that does have a cover, so "still paints the image"
// is tested without depending on the fixtures' covers.
const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1cAAAAASUVORK5CYII=';
// Long, short and Latin titles: the shapes the type has to survive.
const TITLES = [
  '邓小平时代',
  '三体',
  'A Tale of Two Cities',
  '漫长的告别',
  '人类简史：从动物到上帝，一部关于人类发展的宏大叙事',
  '岛上书店',
  'The Remains of the Day',
  '唐诗里的烟火人间',
  '中华好诗词：唐宋词名家精品集（共10册）',
  'Hermione Granger and the Quarterback',
  '鲜衣怒马少年时：唐宋诗人的诗酒江湖',
  '夜色温柔',
];

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });

  const mock = (titles, pixel) => {
    const books = titles.map((title, i) => ({
      id: 'b' + i,
      title,
      author: '作者' + i,
      language: 'zh',
      publisher: '',
      description: '',
      identifier: '',
      coverHref: null,
      coverUrl: i === 0 ? pixel : null,
      thumbUrl: i === 0 ? pixel : null,
      sourceName: null,
      chapterCount: 3,
      tags: [],
      shelfId: 'default',
      deletedAt: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    }));
    const backend = {
      ListShelves: async () => [
        { id: 'default', name: '书架', position: 0, bookCount: books.length, hasLock: false, locked: false },
      ],
      ListBooks: async () => books,
      ListProgress: async () => [],
      DictStatus: async () => ({ installed: true, path: '', entries: 770000 }),
    };
    window.go = {
      app: {
        Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
        App: new Proxy({}, { get: () => async () => '' }),
      },
    };
    window._wails = {};
  };

  const ctx = await browser.newContext({
    viewport: PHONE,
    hasTouch: true,
    isMobile: true,
    userAgent:
      'Mozilla/5.0 (Linux; Android 13; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    deviceScaleFactor: 3,
  });
  await ctx.route('**/wails/runtime.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body:
        'export const Dialogs = { OpenFile: async () => null };\n' +
        'export const Call = { ByName: async () => null };\n',
    }),
  );
  await ctx.addInitScript(`(${mock.toString()})(${JSON.stringify(TITLES)}, ${JSON.stringify(PIXEL)});`);

  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });
  page.on('pageerror', (e) => console.log('  [pageerror]', e.message));

  /** Every jacket on screen, with the geometry and the colours the checks need. */
  const jackets = () =>
    page.evaluate(() => {
      // Resolve a CSS colour token to rgb without trusting any assumed format:
      // the palette is hsl today, and the gate must not care.
      const rgb = (css) => {
        const d = document.createElement('div');
        d.style.color = css;
        document.body.appendChild(d);
        const c = getComputedStyle(d).color;
        d.remove();
        const m = c.match(/[\d.]+/g) || [];
        return m.slice(0, 3).map(Number);
      };
      const lum = ([r, g, b]) => {
        const f = (v) => {
          v /= 255;
          return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const contrast = (a, b) => {
        const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
        return (hi + 0.05) / (lo + 0.05);
      };

      return [...document.querySelectorAll('.book-card')].map((card) => {
        const j = card.querySelector('.jacket');
        const img = card.querySelector('.cover img');
        if (!j) return { hasImg: !!img };
        const t = j.querySelector('.jacket-title');
        const mark = j.querySelector('.jacket-mark');
        const cr = card.querySelector('.cover').getBoundingClientRect();
        const tr = t.getBoundingClientRect();
        const laidHeight = () => {
          const r = document.createRange();
          r.selectNodeContents(t);
          return r.getBoundingClientRect().height;
        };
        const cs = getComputedStyle(j);
        const raw = (n) => cs.getPropertyValue(n).trim();
        const ink = rgb(raw('--jc-ink'));
        const bg1 = rgb(raw('--jc-bg1'));
        const bg2 = rgb(raw('--jc-bg2'));
        return {
          hasImg: !!img,
          shape: [...j.classList].find((c) => /^jk-p\d$/.test(c)) ?? '',
          hue: raw('--jc-a'),
          // How light the cover itself is: the only honest way to tell a pale
          // jacket from a dark one (both have high contrast with their ink).
          bgLum: Math.round(lum(bg1) * 100) / 100,
          // The worse of the two stops: the gradient runs bg1 → bg2 and the type
          // may sit at either end of it.
          contrast: Math.min(contrast(ink, bg1), contrast(ink, bg2)),
          title: t.textContent,
          font: parseFloat(getComputedStyle(t).fontSize),
          // How much of the cover the type block takes: the form lives in the
          // other band, so this is the number that keeps them apart.
          typeShare: Math.round(((tr.height / cr.height) * 1000)) / 1000,
          inside: tr.top >= cr.top - 1 && tr.bottom <= cr.bottom + 1 && tr.left >= cr.left - 1 && tr.right <= cr.right + 1,
          // A Range measures the glyph box, not the line box, so lines are
          // counted against the line-height. Three is the clamp: a title with
          // more of them is meant to ellipsize, one with fewer must show in
          // full — which is what `clipped` checks.
          lines: Math.round(laidHeight() / (parseFloat(getComputedStyle(t).lineHeight) || 1)),
          clipped: (() => {
            const lh = parseFloat(getComputedStyle(t).lineHeight) || 1;
            const lines = Math.round(laidHeight() / lh);
            return t.clientHeight + 1.5 < Math.min(lines, 3) * lh;
          })(),
          mark: mark ? Math.round(mark.getBoundingClientRect().height) : 0,
          markColor: mark ? getComputedStyle(mark).backgroundColor : '',
          coverW: Math.round(cr.width),
          coverH: Math.round(cr.height),
        };
      });
    });

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.book-card');
  await page.waitForTimeout(400);

  const first = await jackets();
  const bare = first.filter((j) => !j.hasImg);
  console.log(
    '  [measure]',
    JSON.stringify(bare.map((j) => ({ s: j.shape, c: j.hue, k: +j.contrast.toFixed(1), f: j.font }))),
  );
  check('every coverless book has a jacket', bare.length === 11, `${first.length} cards`);
  check('a book with a cover still draws the image', first.filter((j) => j.hasImg).length === 1, '');
  check(
    'the jacket carries the title',
    bare.every((j) => j.title && TITLES.includes(j.title)),
    JSON.stringify(bare.map((j) => j.title).slice(0, 3)),
  );
  check(
    'no card falls back to the old grey paragraph',
    (await page.locator('.cover .placeholder').count()) === 0,
    '',
  );

  const hues = new Set(bare.map((j) => j.hue));
  const shapes = new Set(bare.map((j) => j.shape));
  check('the colours vary across a shelf', hues.size >= 6, `${hues.size} palettes`);
  check('more than one form is in use', shapes.size >= 3, [...shapes].join(' '));
  const pale = bare.filter((j) => j.bgLum > 0.5).length;
  check(
    'the shelf mixes pale and dark covers',
    pale >= 2 && pale <= bare.length - 2,
    `${pale} pale / ${bare.length - pale} dark`,
  );
  check(
    'the title stays readable on every palette (4.5:1)',
    bare.every((j) => j.contrast >= 4.5),
    `min ${Math.min(...bare.map((j) => j.contrast)).toFixed(1)}:1`,
  );
  check(
    'the accent rule is drawn above the title',
    bare.every((j) => j.mark >= 1 && j.markColor !== 'rgba(0, 0, 0, 0)'),
    `${bare[0].mark}px`,
  );
  check('the title sits inside the cover', bare.every((j) => j.inside), '');
  check(
    'the type keeps to its band of the cover',
    bare.every((j) => j.typeShare <= 0.5),
    `max ${Math.max(...bare.map((j) => j.typeShare))}`,
  );
  check(
    'a title that fits is not clipped',
    bare.filter((j) => j.title.length <= 4).every((j) => !j.clipped),
    JSON.stringify(bare.filter((j) => j.title.length <= 4 && j.clipped).map((j) => `${j.title} ${j.lines}行`)),
  );
  check('two per row is a 150px-wide cover', bare[0].coverW > 140, `${bare[0].coverW}×${bare[0].coverH}`);
  await page.screenshot({ path: path.join(__sh, 'shelf-jacket-1-two.png') });

  // The same book must come back to the same jacket: nothing stores the choice,
  // so it is the hash alone.
  const before = first.map((j) => [j.hue, j.shape].join('/'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.book-card');
  await page.waitForTimeout(400);
  const after = (await jackets()).map((j) => [j.hue, j.shape].join('/'));
  check('a book keeps its jacket across a reload', JSON.stringify(before) === JSON.stringify(after), '');

  // Four columns is the tightest cover: 74px wide, so the type has to step down
  // with it and the form still has to read as a form.
  await page.locator('.lib-sort-toggle').tap();
  await page.waitForSelector('.sheet');
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    [...document.querySelectorAll('.sheet-cols .sheet-col-chip')]
      .find((el) => el.textContent.trim() === '4')
      ?.click();
  });
  await page.waitForTimeout(400);
  await page.evaluate(() => document.querySelector('.sheet-mask')?.click());
  await page.waitForTimeout(300);

  const four = await jackets();
  const f4 = four.filter((j) => !j.hasImg);
  const long4 = f4.filter((j) => j.title.trim().length > 4);
  const short4 = f4.filter((j) => j.title.trim().length <= 4);
  console.log(
    '  [measure] 4 列',
    JSON.stringify(f4.map((j) => ({ w: j.coverW, f: j.font, t: j.typeShare }))),
  );
  check(
    'the type steps down with the cover',
    long4.every((j) => j.font === long4[0].font) && long4[0].font < bare[0].font,
    `${bare[0].font}px → ${long4[0].font}px at ${long4[0].coverW}px`,
  );
  check('and stays legible', long4[0].font >= 9, `${long4[0].font}px`);
  check(
    'a short title is still set large',
    short4.length >= 2 && short4.every((j) => j.font > long4[0].font),
    `${short4[0].font}px vs ${long4[0].font}px`,
  );
  check('a four-column jacket keeps its title inside', f4.every((j) => j.inside), '');
  check(
    'still readable at four per row',
    f4.every((j) => j.contrast >= 4.5),
    `min ${Math.min(...f4.map((j) => j.contrast)).toFixed(1)}:1`,
  );
  check('the forms survive the small cover', new Set(f4.map((j) => j.shape)).size >= 3, [...new Set(f4.map((j) => j.shape))].join(' '));
  const fits = await page.evaluate(() => {
    const sc = document.querySelector('.lib-scroll');
    return (sc ? sc.scrollWidth - sc.clientWidth : 0) + (document.documentElement.scrollWidth - document.documentElement.clientWidth);
  });
  check('the jacket does not push the page sideways', fits <= 0, String(fits));
  await page.screenshot({ path: path.join(__sh, 'shelf-jacket-2-four.png') });

  // Dark theme: the pale jackets must not turn into holes in the panel, and the
  // dark ones must not disappear into it.
  await page.evaluate(() => localStorage.setItem('epubmaker.appTheme', 'dark'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.book-card');
  await page.waitForTimeout(400);
  const dark = (await jackets()).filter((j) => !j.hasImg);
  check('the jacket survives the dark theme', dark.every((j) => j.title && j.contrast >= 4.5), '');
  await page.screenshot({ path: path.join(__sh, 'shelf-jacket-3-dark.png') });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await browser.close();
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
