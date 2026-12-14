// A book with no author must not be given one.
//
// The card used to print 未知作者 whenever the field was empty, and a converter
// that leaves "Unknown" / "N/A" behind in the metadata printed that verbatim.
// The title and the jacket already fill the card, so the author line is simply
// left out — and when the book has reading progress, only the badge row shows.
//
// Run: node web/e2e/run.cjs shelf-author
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const PHONE = { width: 360, height: 758 };

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

// The five shapes an author field arrives in: absent, blank, and the three
// placeholders converters write, plus one real name to prove nothing else moved.
const BOOKS = [
  { title: '无作者之一', author: '' },
  { title: '无作者之二', author: '   ' },
  { title: '转换器占位', author: 'Unknown' },
  { title: '另一处占位', author: 'N/A' },
  { title: '有作者', author: '三毛' },
  { title: '无作者有进度', author: '' },
];

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });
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

  await ctx.addInitScript((books) => {
    const rows = books.map((b, i) => ({
      id: 'b' + (i + 1),
      title: b.title,
      author: b.author,
      language: 'zh',
      publisher: '',
      description: '',
      identifier: '',
      coverHref: null,
      coverUrl: null,
      thumbUrl: null,
      sourceName: null,
      chapterCount: 3,
      tags: [],
      shelfId: 'default',
      deletedAt: null,
      createdAt: '2026-01-01T00:00:0' + i + 'Z',
      updatedAt: '2026-01-01T00:00:0' + i + 'Z',
    }));
    const backend = {
      ListShelves: async () => [
        { id: 'default', name: '书架', position: 0, bookCount: rows.length, hasLock: false, locked: false },
      ],
      ListBooks: async () => rows,
      // The sixth book is mid-read: it has a badge but no author line.
      ListProgress: async () => [{ bookId: 'b6', percent: 0.42, updatedAt: '2026-01-02T00:00:00Z' }],
      DictStatus: async () => ({ installed: true, path: '', entries: 770000 }),
    };
    window.go = {
      app: {
        Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
        App: new Proxy({}, { get: () => async () => '' }),
      },
    };
    window._wails = {};
  }, BOOKS);

  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.book-card');
  await page.waitForTimeout(350);

  /** Everything the card of `title` says about its author. */
  const authorOf = (title) =>
    page.evaluate((t) => {
      const card = [...document.querySelectorAll('.book-card')].find(
        (c) => c.querySelector('.book-title')?.textContent.trim() === t,
      );
      if (!card) return null;
      const span = card.querySelector('.book-author');
      const meta = card.querySelector('.book-meta');
      const badge = card.querySelector('.book-progress');
      const body = card.querySelector('.book-body');
      const cs = body && getComputedStyle(body);
      const bodyRight = body ? body.getBoundingClientRect().right - parseFloat(cs.paddingRight) : 0;
      return {
        spanText: span ? span.textContent.trim() : null,
        metas: card.querySelectorAll('.book-meta').length,
        // Rendered or not: a span left in the DOM at zero width is the same lie.
        visible: !!span && span.getBoundingClientRect().width > 0,
        hasBadge: !!badge,
        badgeRight: badge ? Math.round(badge.getBoundingClientRect().right) : null,
        bodyRight: Math.round(bodyRight),
        cardText: card.textContent,
        jacket: !!card.querySelector('.jacket'),
      };
    }, title);

  // A1 — an empty author field prints no author, and no stand-in either.
  const blank = await authorOf('无作者之一');
  check('an empty author prints no author span', !!blank && !blank.visible, JSON.stringify(blank?.spanText));
  check('and leaves out the whole meta row', !!blank && blank.metas === 0, `${blank?.metas} rows`);
  check('the card still draws its jacket', !!blank && blank.jacket);

  // A2 — whitespace is empty too.
  const spaces = await authorOf('无作者之二');
  check('a whitespace author prints nothing', !!spaces && !spaces.visible && spaces.metas === 0, JSON.stringify(spaces));

  // A3 — "Unknown" from a converter is a placeholder, not a name.
  const unknown = await authorOf('转换器占位');
  check('a literal "Unknown" is treated as no author', !!unknown && !unknown.visible && unknown.metas === 0, JSON.stringify(unknown?.spanText));

  const na = await authorOf('另一处占位');
  check('and so is "N/A"', !!na && !na.visible && na.metas === 0, JSON.stringify(na?.spanText));

  // A4 — a real author is still printed, unchanged.
  const real = await authorOf('有作者');
  check('a real author still shows', !!real && real.visible && real.spanText === '三毛', JSON.stringify(real?.spanText));

  // A5 — progress is not the author's passenger: the badge survives alone, and
  // it stays pinned to the row's end the way it is when an author is present.
  const withProgress = await authorOf('无作者有进度');
  check('progress still shows without an author', !!withProgress && withProgress.hasBadge && !withProgress.visible, JSON.stringify(withProgress));
  check('and the badge sits at the row end', !!withProgress && Math.abs(withProgress.badgeRight - withProgress.bodyRight) <= 2,
    `${withProgress?.badgeRight} vs ${withProgress?.bodyRight}`);

  // A6 — no card anywhere says 未知作者 or Unknown.
  const stray = await page.evaluate(() =>
    [...document.querySelectorAll('.book-card')]
      .filter((c) => /未知作者|Unknown|N\/A/.test(c.textContent))
      .map((c) => c.querySelector('.book-title')?.textContent),
  );
  check('no card prints a placeholder author', stray.length === 0, JSON.stringify(stray));

  // A7 — the row is gone, not merely empty: an empty div would still cost the
  // column gap, so what is left in the body must be the title alone.
  const bodyKids = await page.evaluate(() => {
    const kids = (t) => {
      const card = [...document.querySelectorAll('.book-card')].find(
        (c) => c.querySelector('.book-title')?.textContent.trim() === t,
      );
      const b = card?.querySelector('.book-body');
      return b ? [...b.children].map((el) => el.className) : [];
    };
    return { blank: kids('无作者之一'), real: kids('有作者') };
  });
  check('the body holds only the title when there is no author', bodyKids.blank.length === 1, JSON.stringify(bodyKids.blank));
  check('and the author line is still a row of its own otherwise', bodyKids.real.length === 2, JSON.stringify(bodyKids.real));

  await page.screenshot({ path: path.join(__sh, 'shelf-author.png') });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await browser.close();
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
