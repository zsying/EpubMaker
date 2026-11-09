// The jacket of a book that has no cover.
//
// Books imported without a jacket used to print their whole title into the
// cover box: five lines of body text on grey, one paragraph per card. The cover
// is now a cloth binding — a colour and a weave picked from the title, with the
// title stamped on it — so a shelf of them has colour and variety while still
// saying which book is which.
//
// What has to stay true: the choice is deterministic (a book keeps its jacket),
// the colours actually vary across a shelf, and the stamped title never spills
// out of the 76px-wide cover that four columns produce.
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
// Long, short and Latin titles: the three shapes the stamp has to survive.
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

  /** Every jacket on screen, with the geometry the assertions need. */
  const jackets = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.book-card')].map((card) => {
        const j = card.querySelector('.jacket');
        const img = card.querySelector('.cover img');
        const t = card.querySelector('.jacket-title');
        if (!j) return { covered: !!img, hasImg: !!img };
        const cr = card.querySelector('.cover').getBoundingClientRect();
        const jr = j.getBoundingClientRect();
        const tr = t ? t.getBoundingClientRect() : null;
        const cs = getComputedStyle(j);
        return {
          hasImg: !!img,
          weave: [...j.classList].find((c) => c.startsWith('jk-p')) ?? '',
          cloth: cs.getPropertyValue('--jk-a').trim(),
          bg: cs.backgroundImage,
          ink: cs.color,
          title: t ? t.textContent : '',
          font: t ? parseFloat(getComputedStyle(t).fontSize) : 0,
          // The stamp must sit inside both the cover and its frame, and the
          // title must not be clipped by the 4-line clamp on short cards.
          inside: tr ? tr.top >= cr.top - 1 && tr.bottom <= cr.bottom + 1 && tr.left >= cr.left - 1 && tr.right <= cr.right + 1 : false,
          overflow: t ? t.scrollHeight - t.clientHeight : 0,
          frame: getComputedStyle(j, '::before').borderTopWidth,
          coverW: Math.round(cr.width),
        };
      }),
    );

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.book-card');
  await page.waitForTimeout(400);

  const first = await jackets();
  console.log('  [measure]', JSON.stringify(first.map((j) => [j.cloth, j.weave, j.font, j.overflow])));
  check('every coverless book has a jacket', first.filter((j) => !j.hasImg).length === 11, `${first.length} cards`);
  check('a book with a cover still draws the image', first.filter((j) => j.hasImg).length === 1, '');
  check(
    'the jacket carries the title',
    first.filter((j) => !j.hasImg).every((j) => j.title && TITLES.includes(j.title)),
    JSON.stringify(first.filter((j) => !j.hasImg).map((j) => j.title).slice(0, 3)),
  );
  check(
    'no card falls back to the old grey paragraph',
    (await page.locator('.cover .placeholder').count()) === 0,
    '',
  );

  const cloths = new Set(first.filter((j) => !j.hasImg).map((j) => j.cloth));
  const weaves = new Set(first.filter((j) => !j.hasImg).map((j) => j.weave));
  check('the cloth colours actually vary across a shelf', cloths.size >= 5, `${cloths.size} colours`);
  check('so do the weaves', weaves.size >= 3, `${[...weaves].join(' ')}`);
  check(
    'the stamped title sits inside the cover',
    first.filter((j) => !j.hasImg).every((j) => j.inside),
    '',
  );
  check(
    'and is not clipped by the line clamp',
    first.filter((j) => !j.hasImg).every((j) => j.overflow <= 1),
    JSON.stringify(first.filter((j) => j.overflow > 1).map((j) => j.title)),
  );
  check(
    'the frame is drawn',
    first.filter((j) => !j.hasImg).every((j) => parseFloat(j.frame) >= 1),
    first.find((j) => !j.hasImg)?.frame ?? '',
  );
  const inks = new Set(first.filter((j) => !j.hasImg).map((j) => j.ink));
  check('one ink for every cloth', inks.size === 1, [...inks].join(' '));
  check('two per row is a 170px-wide cover', first.find((j) => !j.hasImg).coverW > 140, String(first.find((j) => !j.hasImg).coverW));
  await page.screenshot({ path: path.join(__sh, 'shelf-jacket-1-two.png') });

  // The same book must come back to the same jacket: nothing stores the choice,
  // so it is the hash alone.
  const before = first.map((j) => [j.cloth, j.weave].join('/'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.book-card');
  await page.waitForTimeout(400);
  const after = (await jackets()).map((j) => [j.cloth, j.weave].join('/'));
  check('a book keeps its jacket across a reload', JSON.stringify(before) === JSON.stringify(after), '');

  // Four columns is the tightest cover and the one that used to be a wall of
  // grey: 76px wide, so the type has to step down with it.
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
  const f0 = four.find((j) => !j.hasImg);
  console.log('  [measure] 4 列', JSON.stringify(four.map((j) => [j.coverW, j.font, j.overflow])));
  check('four per row still stamps the title', four.filter((j) => !j.hasImg).every((j) => j.title), '');
  check(
    'the type steps down with the cover',
    f0.font < first.find((j) => !j.hasImg).font &&
      four.filter((j) => !j.hasImg).every((j) => j.font === f0.font),
    `${first.find((j) => !j.hasImg).font}px → ${f0.font}px at ${f0.coverW}px`,
  );
  check('and stays legible', f0.font >= 8, `${f0.font}px`);
  check(
    'a four-column jacket keeps its title inside',
    four.filter((j) => !j.hasImg).every((j) => j.inside),
    '',
  );
  const fits = await page.evaluate(() => {
    const sc = document.querySelector('.lib-scroll');
    return (sc ? sc.scrollWidth - sc.clientWidth : 0) + (document.documentElement.scrollWidth - document.documentElement.clientWidth);
  });
  check('the stamp does not push the page sideways', fits <= 0, String(fits));
  await page.screenshot({ path: path.join(__sh, 'shelf-jacket-2-four.png') });

  // Dark theme: the cloth must stay a jacket, not a hole in the panel.
  await page.evaluate(() => localStorage.setItem('epubmaker.appTheme', 'dark'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.book-card');
  await page.waitForTimeout(400);
  const dark = (await jackets()).find((j) => !j.hasImg);
  check('the jacket survives the dark theme', !!dark && dark.cloth !== '', dark ? dark.cloth : '');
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
