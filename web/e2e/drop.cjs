// Dropping an .epub on the shelf must import it — not open the native picker,
// and not let the webview navigate to the file.
//
// The browser can only hand the page File objects with no path, so the real
// import is native: app/main.go enables file drop on the window, listens for
// WindowFilesDropped, and re-emits the paths as the host event "epub:dropped".
// This script stands in for that host — it serves a fake /wails/runtime.js so
// the app's own subscription is captured — and then drives both halves: the DOM
// drag events (highlight + preventDefault) and the event carrying the paths
// that actually get imported.
//
// The old "EnableFileDrop is off, so fall back to the picker" cases are gone by
// design: the handler is native and unconditional now, there is no JS-visible
// flag to turn it off.
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const { chromium } = require('playwright-core');

const SHELF = JSON.parse(fs.readFileSync(__dir + '/shelf.json', 'utf8'));
const SHOTS = __sh;

// Stands in for the host runtime: Call delegates to the injected backend (the
// same window.go seam every other script uses) and Events records whatever the
// app subscribes to, so a drop can be delivered like the Go side would.
const RUNTIME = `
export const Call = {
  ByName: async (fqn, ...args) => {
    const parts = fqn.split('.');
    const method = parts[parts.length - 1];
    const type = parts[parts.length - 2];
    const svc = window.go && window.go.app && window.go.app[type];
    const fn = svc && svc[method];
    if (typeof fn !== 'function') throw new Error('unknown bound method name: ' + fqn);
    return await fn(...args);
  },
};
export const Events = {
  On(name, cb) {
    window.__hostEvents = window.__hostEvents || {};
    window.__hostEvents[name] = cb;
    return () => { delete window.__hostEvents[name]; };
  },
};
export default { Call, Events };
`;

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
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

  await page.route('**/wails/runtime.js', (route) =>
    route.fulfill({ contentType: 'application/javascript', body: RUNTIME }),
  );

  await page.addInitScript(({ shelf }) => {
    window.__calls = {};
    window.__importArgs = [];
    const bump = (k) => { window.__calls[k] = (window.__calls[k] || 0) + 1; };
    const books = () => window.__shelf ?? shelf.books;

    const backend = {
      ListBooks: async (kw) => {
        bump('ListBooks');
        const k = (kw || '').trim();
        return k ? books().filter((b) => (b.title + b.author).toLowerCase().includes(k.toLowerCase())) : books();
      },
      Paths: async () => ({ configFile: 'C:/x/c.json', dataDir: 'C:/x/data', exportDir: 'C:/x/export', logDir: 'C:/x/logs' }),
      DictStatus: async () => ({ installed: true, path: 'C:/x/dict.db', entries: 770611 }),
      ImportPaths: async (paths) => {
        bump('ImportPaths');
        window.__importArgs.push(paths);
        window.__shelf = [shelf.imported, ...books()];
        return { books: [shelf.imported], errors: [] };
      },
      ListVocab: async () => ({ items: [], total: 0, hasMore: false }),
      VocabStats: async () => ({ total: 0, new: 0, learning: 0, known: 0, ignored: 0 }),
      ListAllBookmarks: async () => [],
      ListAllAnnotations: async () => [],
    };
    window.go = {
      app: {
        Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
        App: new Proxy({
          SelectEpubFiles: async () => {
            bump('SelectEpubFiles');
            return ['D:/x/picked.epub'];
          },
        }, { get: (t, k) => (k in t ? t[k] : async () => '') }),
      },
    };
  }, { shelf: SHELF });

  const base = 'http://localhost:4173';
  const state = () => page.evaluate(() => ({
    cards: document.querySelectorAll('.book-card').length,
    dropping: !!document.querySelector('.page.library.dropping'),
    zoneOver: !!document.querySelector('.dropzone.over'),
    calls: window.__calls,
    args: window.__importArgs,
    toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent),
  }));

  // One drag gesture, reported from inside the page because a synthetic
  // DataTransfer cannot survive the CDP boundary.
  const drag = (type) => page.evaluate((t) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['epub'], 'The Lantern.epub', { type: 'application/epub+zip' }));
    const ev = new DragEvent(t, { bubbles: true, cancelable: true, dataTransfer: dt });
    document.querySelector('.page.library').dispatchEvent(ev);
    return ev.defaultPrevented;
  }, type);

  // What the Go side does when the OS hands it dropped files.
  const emitDrop = (paths) => page.evaluate((p) => {
    const handlers = window.__hostEvents || {};
    const cb = handlers['epub:dropped'];
    if (!cb) throw new Error('the app did not subscribe to epub:dropped');
    cb({ name: 'epub:dropped', data: p });
  }, paths);

  /* 1. the app subscribes to the host drop event ----------------------------- */
  await page.goto(base + '/');
  await page.waitForSelector('.grid .book-card');
  await page.waitForFunction(() => !!(window.__hostEvents && window.__hostEvents['epub:dropped']), null, { timeout: 5000 });
  check('the app subscribes to the host drop event', true);

  /* 2. the whole shelf lights up, and the drop is claimed --------------------- */
  await drag('dragenter');
  check('dragging over the shelf marks the whole page', (await state()).dropping);
  check('the dashed dropzone lights up too', (await state()).zoneOver);
  await page.screenshot({ path: path.join(SHOTS, '15-drop-hover.png') });

  // Default action not prevented means WebView2 opens the file: the page is
  // replaced by an epub binary and the app is effectively gone.
  const overClaimed = await drag('dragover');
  check('dragover is claimed, so the webview cannot open the file', overClaimed);

  const dropClaimed = await drag('drop');
  await page.waitForTimeout(400);
  let s = await state();
  check('drop is claimed', dropClaimed);
  check('the highlight clears on drop', !s.dropping && !s.zoneOver, JSON.stringify({ d: s.dropping, z: s.zoneOver }));
  check('a path-less drop does not open the native picker', !s.calls.SelectEpubFiles, JSON.stringify(s.calls));
  check('a path-less drop is not imported', !s.calls.ImportPaths, JSON.stringify(s.calls));

  /* 3. the host event with real paths imports -------------------------------- */
  await emitDrop(['D:\\books\\The Lantern.epub']);
  await page.waitForTimeout(700);
  s = await state();
  check('the dropped path reaches ImportPaths', s.calls.ImportPaths === 1 &&
    s.args[0].length === 1 && s.args[0][0] === 'D:\\books\\The Lantern.epub', JSON.stringify(s.args));
  check('the dropped book lands on the shelf', s.cards === 13, `${s.cards} cards`);
  check('the import is announced', s.toasts.some((t) => /成功导入 1 本/.test(t)), JSON.stringify(s.toasts));
  await page.screenshot({ path: path.join(SHOTS, '14-drop-imported.png') });

  /* 4. a drop with nothing importable says so -------------------------------- */
  await emitDrop(['C:\\Users\\john\\notes.txt']);
  await page.waitForTimeout(400);
  s = await state();
  check('a non-epub drop is refused, not imported', s.calls.ImportPaths === 1, JSON.stringify(s.calls));
  check('a non-epub drop explains why', s.toasts.some((t) => /只能导入 \.epub/.test(t)), JSON.stringify(s.toasts));

  /* 5. a mixed drop imports the epubs and reports the rest ------------------- */
  await emitDrop(['C:\\x\\cover.jpg', 'D:\\books\\Second.epub']);
  await page.waitForTimeout(700);
  s = await state();
  check('only the epub in a mixed drop is imported',
    s.args.length === 2 && s.args[1].length === 1 && /Second\.epub$/.test(s.args[1][0]), JSON.stringify(s.args));
  check('the skipped files are counted', s.toasts.some((t) => /跳过 1 个非 EPUB/.test(t)), JSON.stringify(s.toasts));

  /* 6. elsewhere in the app the drop is redirected --------------------------- */
  await page.click('header.topbar a[href="/vocab"]');
  await page.waitForTimeout(400);
  await emitDrop(['D:\\books\\Third.epub']);
  await page.waitForTimeout(400);
  s = await state();
  check('a drop off the shelf does not import', s.calls.ImportPaths === 2, JSON.stringify(s.calls));
  check('a drop off the shelf points at the shelf',
    s.toasts.some((t) => /拖到书架才能导入/.test(t)), JSON.stringify(s.toasts));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await browser.close();
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
