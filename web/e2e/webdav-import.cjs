// A WebDAV batch import: the confirm button and the progress of a long batch.
//
// The verbs used to sit in the page flow above the listing, so picking a
// directory's worth of files and then reaching 导入选中 meant scrolling back up
// past everything that had just been ticked. And the backend took the whole
// list in one call, so between the tap and the last file there was a spinner
// and nothing else.
//
//   W1  the batch bar exists once anything is ticked, and is pinned to the
//       bottom edge;
//   W2  scrolling the file list does not move it — the button is reachable from
//       any scroll position, which is the whole point;
//   W3  it does not cover the last row (the page reserves its height);
//   W4  the import asks the backend once per file, one file each, in order;
//   W5  while it runs the bar says which file is in flight and counts up;
//   W6  the bar survives losing the selection mid-batch (it is the only
//       progress there is);
//   W7  stopping ends the batch after the file in flight, and says so;
//   W8  a finished batch clears the selection and reports what landed.
//
// Run: node web/e2e/run.cjs webdav-import
// Needs a built bundle on http://localhost:4173.
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const SHOTS = __e2e.SHOTS;
const { chromium } = require('playwright-core');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

/** A directory of files, named so the order is obvious in the assertions. */
function listing(n) {
  const rows = [];
  for (let i = 1; i <= n; i++) {
    rows.push({
      name: `卷${String(i).padStart(2, '0')}.epub`,
      path: `/books/卷${String(i).padStart(2, '0')}.epub`,
      isDirectory: false,
      size: 1024 * 1024 * (i + 2),
      lastModified: `2026-11-0${(i % 9) + 1}T10:00:00Z`,
    });
  }
  // Not an EPUB: it must never be picked up by the batch.
  rows.push({ name: '说明.txt', path: '/books/说明.txt', isDirectory: false, size: 1024, lastModified: null });
  return rows;
}

const FILES = listing(24);
const EPUB_COUNT = FILES.filter((f) => f.name.endsWith('.epub')).length;

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });
  const ctx = await browser.newContext({
    viewport: { width: 360, height: 758 },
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

  await ctx.addInitScript(
    ({ files }) => {
      // Every call the import makes, in order, with what it asked for and when
      // it was answered. The timestamps are what prove the calls are sequential
      // rather than a burst.
      window.__e2e = { imports: [], delay: 140 };
      const book = (name) => ({
        id: name,
        title: name.replace(/\.epub$/, ''),
        author: '',
        cover: '',
        shelfId: '',
        size: 1024,
        addedAt: '2026-11-09T10:00:00+08:00',
      });
      const backend = {
        Paths: async () => ({
          appHome: '',
          configFile: '',
          dataDir: '',
          exportDir: '',
          logDir: '',
          dbFile: '',
        }),
        ListBooks: async () => [],
        WebdavTest: async () => ({ connected: true, server: 'mock-dav', error: '' }),
        WebdavList: async () => files,
        WebdavImport: async (_conn, items) => {
          const e = window.__e2e;
          e.imports.push({ at: Date.now(), names: items.map((it) => it.name) });
          await new Promise((r) => setTimeout(r, e.delay));
          return { books: items.map((it) => book(it.name)), errors: [] };
        },
      };
      window.go = {
        app: {
          Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
          App: new Proxy({}, { get: () => async () => '' }),
        },
      };
      window._wails = {};
      localStorage.setItem(
        'epubmaker.webdav.conn',
        JSON.stringify({ baseUrl: 'https://dav.example.com', username: 'u', password: 'p', insecure: false }),
      );
    },
    { files: FILES },
  );

  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });

  await page.goto('http://localhost:4173/webdav');
  await page.waitForSelector('.wd-bulk, .btn.primary');
  // The connection form is filled from localStorage but not connected.
  await page.locator('button', { hasText: '连接并测试' }).first().click();
  await page.waitForSelector('.wd-list');
  await page.waitForTimeout(300);

  const rows = () => page.evaluate(() => document.querySelectorAll('.wd-row').length);
  check('the listing is drawn', (await rows()) === FILES.length, `${await rows()} row(s)`);

  const tick = (i) =>
    page.evaluate(
      (n) => {
        const boxes = document.querySelectorAll('.wd-cb');
        boxes[n]?.click();
        return boxes.length;
      },
      i,
    );

  const barBox = () =>
    page.evaluate(() => {
      const el = document.querySelector('.wd-bulk');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const btn = el.querySelector('.btn.primary');
      const b = btn ? btn.getBoundingClientRect() : null;
      return {
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        left: Math.round(r.left),
        right: Math.round(r.right),
        h: Math.round(r.height),
        btn: b ? { top: Math.round(b.top), bottom: Math.round(b.bottom), w: Math.round(b.width) } : null,
      };
    });
  const viewH = () => page.evaluate(() => window.innerHeight);
  const scrollMain = (px) =>
    page.evaluate((n) => {
      const m = document.querySelector('.main');
      m.scrollTop = n;
      return Math.round(m.scrollTop);
    }, px);

  check('nothing is selected, so no bar yet', (await barBox()) === null, '');

  // Tick the first five EPUBs.
  for (const i of [0, 1, 2, 3, 4]) await tick(i);
  await page.waitForTimeout(250);

  // W1
  const b1 = await barBox();
  const H = await viewH();
  check('ticking files brings up the batch bar', !!b1, JSON.stringify(b1));
  check(
    'it is pinned to the bottom edge',
    !!b1 && Math.abs(b1.bottom - H) <= 1 && Math.abs(b1.btn.bottom - H) < b1.h,
    `bar ${b1 && b1.bottom} / view ${H}`,
  );
  await page.screenshot({ path: path.join(SHOTS, 'webdav-1-bar.png') });

  // A toast that lands on the bottom edge would cover the bar's own buttons.
  const toastBottom = await page.evaluate(() => {
    const el = document.querySelector('.toasts');
    return el ? Math.round(parseFloat(getComputedStyle(el).bottom)) : -1;
  });
  check('a toast is lifted clear of the bar', toastBottom >= 60, `${toastBottom}px`);

  // W2: scroll the list both ways; the bar may not move.
  await scrollMain(900);
  await page.waitForTimeout(200);
  const b2 = await barBox();
  await scrollMain(0);
  await page.waitForTimeout(200);
  const b3 = await barBox();
  check(
    'scrolling the list does not move it',
    !!b2 && !!b3 && b2.top === b1.top && b3.top === b1.top,
    `${b1 && b1.top} → ${b2 && b2.top} → ${b3 && b3.top}`,
  );
  check(
    'and the confirm button stays on screen at any scroll position',
    !!b2 && b2.btn.top > 0 && b2.btn.bottom <= H,
    JSON.stringify(b2 && b2.btn),
  );

  // W3: the last row can still be scrolled clear of the bar.
  const gap = await page.evaluate(() => {
    const page_ = document.querySelector('.wd-has-bulk');
    const list = document.querySelector('.wd-list');
    const bar = document.querySelector('.wd-bulk');
    if (!page_ || !list || !bar) return null;
    return {
      pad: Math.round(parseFloat(getComputedStyle(page_).paddingBottom)),
      bar: Math.round(bar.getBoundingClientRect().height),
    };
  });
  check(
    'the page reserves the bar’s height at the foot of the list',
    !!gap && gap.pad >= gap.bar,
    JSON.stringify(gap),
  );

  // W4 + W5: run the batch and watch it.
  await page.evaluate(() => {
    [...document.querySelectorAll('.wd-bulk .btn')].find((b) => b.textContent.includes('导入选中'))?.click();
  });
  await page.waitForFunction(() => window.__e2e.imports.length >= 1, null, { timeout: 5000 });

  const progress = () =>
    page.evaluate(() => {
      const el = document.querySelector('.wd-bulk .wd-progress');
      if (!el) return null;
      const fill = el.querySelector('.wd-progress-fill');
      return {
        count: el.querySelector('.wd-progress-count')?.textContent.trim() ?? '',
        name: el.querySelector('.wd-progress-name')?.textContent.trim() ?? '',
        fill: fill ? Math.round(fill.getBoundingClientRect().width) : -1,
        track: el.querySelector('.wd-progress-track')
          ? Math.round(el.querySelector('.wd-progress-track').getBoundingClientRect().width)
          : -1,
        stop: [...document.querySelectorAll('.wd-bulk .btn')].map((b) => b.textContent.trim()),
      };
    });
  const p1 = await progress();
  check('the bar reports the file in flight', !!p1 && /^导入 \d+\/5$/.test(p1.count), JSON.stringify(p1));
  check('and names it', !!p1 && p1.name === '卷01.epub', `${p1 && p1.name}`);
  check('with a track that shows how far along', !!p1 && p1.track > 0, `${p1 && p1.track}px`);
  check('and 停止 as the only verb', !!p1 && p1.stop.includes('停止'), JSON.stringify(p1 && p1.stop));
  // Twenty-four rows each promising 导入中… is not progress, it is noise: the
  // bar is the one place that says which file is being fetched.
  const rowClaims = await page.evaluate(
    () => [...document.querySelectorAll('.wd-row .btn')].filter((b) => b.textContent.includes('导入中')).length,
  );
  check('the rows do not each claim to be importing', rowClaims === 0, `${rowClaims} row(s)`);
  await page.screenshot({ path: path.join(SHOTS, 'webdav-2-progress.png') });

  await page.waitForFunction(
    () => document.querySelector('.wd-bulk .wd-progress-count')?.textContent.trim() === '导入 3/5',
    null,
    { timeout: 5000 },
  );
  const p2 = await progress();
  check('the count moves as files land', p2.count === '导入 3/5', p2.count);
  check('and the name moves with it', p2.name === '卷03.epub', p2.name);
  check('the fill grows', p2.fill > p1.fill, `${p1.fill}px → ${p2.fill}px`);

  // W6: losing the selection mid-batch must not take the progress with it.
  await page.evaluate(() => {
    // The checkboxes are still live during a batch; unticking them all is the
    // one way a reader can empty `selectedEntries` from under the bar.
    document.querySelectorAll('.wd-cb').forEach((c) => c.checked && c.click());
  });
  await page.waitForTimeout(150);
  check('the bar survives an emptied selection', !!(await progress()), '');

  // W7: stop after the file in flight.
  await page.evaluate(() => {
    [...document.querySelectorAll('.wd-bulk .btn')].find((b) => b.textContent.includes('停止'))?.click();
  });
  await page.waitForFunction(() => !document.querySelector('.wd-bulk .wd-progress'), null, { timeout: 6000 });
  await page.waitForTimeout(300);
  const calls = await page.evaluate(() => window.__e2e.imports);
  const banner = await page.evaluate(() => {
    const el = document.querySelector('.wd-result');
    return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
  });
  check(
    'stopping ends the batch well short of five',
    calls.length >= 2 && calls.length < 5,
    `${calls.length} call(s) of 5`,
  );
  check('and the report says it was stopped', /已停止/.test(banner), banner);

  const oneEach = calls.every((c) => c.names.length === 1);
  check('every call asked for exactly one file', oneEach, JSON.stringify(calls.map((c) => c.names.length)));
  const ordered = calls.map((c) => c.names[0]);
  check(
    'and they were asked for in list order',
    ordered.every((n, i) => n === `卷0${i + 1}.epub`),
    JSON.stringify(ordered),
  );
  const sequential = calls.slice(1).every((c, i) => c.at - calls[i].at >= 120);
  check(
    'one at a time, not a burst',
    sequential,
    JSON.stringify(calls.map((c) => c.at - calls[0].at)),
  );

  // W8: a whole batch, end to end: every file imported, selection cleared.
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    window.__e2e.imports.length = 0;
    window.__e2e.delay = 20;
  });
  await page.evaluate(() => {
    document.querySelectorAll('.wd-cb').forEach((c) => c.click());
  });
  await page.waitForTimeout(250);
  const picked = await page.evaluate(() => document.querySelectorAll('.wd-row.sel').length);
  check('all the EPUBs can be ticked at once', picked === EPUB_COUNT, `${picked} of ${EPUB_COUNT}`);

  await page.evaluate(() => {
    [...document.querySelectorAll('.wd-bulk .btn')].find((b) => b.textContent.includes('导入选中'))?.click();
  });
  await page.waitForFunction(
    () => !document.querySelector('.wd-bulk') && document.querySelector('.wd-result'),
    null,
    { timeout: 20000 },
  );
  const all = await page.evaluate(() => window.__e2e.imports.length);
  const done = await page.evaluate(() => {
    const el = document.querySelector('.wd-result');
    return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
  });
  check('the whole batch was imported, one call each', all === EPUB_COUNT, `${all} call(s)`);
  check(
    'the report counts what landed',
    done.includes(`已成功导入 ${EPUB_COUNT} 本`),
    done,
  );
  check('and the bar is gone with the selection', (await barBox()) === null, '');

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await browser.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
