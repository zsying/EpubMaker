// Export goes to a file, not through the WebView.
//
// The desktop used to build the EPUB into a buffer, base64 it, and let the
// browser download it — three copies of the book in memory and no way to pick
// where it lands. Now the desktop opens a native save dialog and the bytes go
// from the builder to the file. The phone has no save dialog: it still hands a
// staged file to the system share sheet, and that path must not regress.
//
// Run: node web/e2e/run.cjs export-file
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const FX = JSON.parse(fs.readFileSync(__fx, 'utf8'));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const SHELF = {
  id: 'default',
  name: '书架',
  position: 0,
  bookCount: 1,
  hasLock: false,
  locked: false,
};

/**
 * Installs the backend mock. `saveMode` is 'path' or 'cancel' — a function
 * cannot cross into the page, so the dialog's answer is encoded as data.
 */
function mockScript() {
  return ({ fx, shelf, saveMode }) => {
    window.__calls = [];
    window.__shared = null;
    const backend = {
      ListBooks: async () => [fx.book],
      ListShelves: async () => [shelf],
      ListProgress: async () => [],
      // The editor draws the same 导出 button, and the phone reaches the export
      // through it: the shelf card's action row is hidden at 390px.
      GetBook: async () => fx.book,
      ListChapters: async () => fx.chapters,
      ChapterSource: async (_b, cid) => ({ title: '', html: fx.html[cid] || '' }),
      ListImages: async () => [],
      DictStatus: async () => ({ installed: true, path: '', entries: 770611 }),
      ListVocab: async () => ({ items: [], total: 0, hasMore: false }),
      VocabStats: async () => ({ total: 0, new: 0, learning: 0, known: 0, ignored: 0 }),
      // The phone path stages a file and shares it; the desktop path must never
      // reach it.
      ExportBookFile: async (id) => {
        window.__calls.push(['ExportBookFile', id]);
        return { path: '/data/user/0/tmp/' + id + '.epub', filename: '书名.epub' };
      },
    };
    window.go = {
      app: {
        Backend: new Proxy(backend, {
          get: (t, k) => (k in t ? t[k] : async () => null),
        }),
        App: new Proxy(
          {
            ExportBookTo: async (id) => {
              window.__calls.push(['ExportBookTo', id]);
              if (saveMode === 'cancel') return { cancelled: true };
              return { path: 'C:/Users/reader/Desktop/' + id + '.epub', filename: '书名.epub' };
            },
          },
          { get: (t, k) => (k in t ? t[k] : async () => '') },
        ),
      },
    };
  };
}

async function openShelf(browser, opts) {
  const ctx = await browser.newContext(opts);
  await ctx.route('**/wails/runtime.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: 'export const Call = { ByName: async () => null };\n',
    }),
  );
  await ctx.addInitScript(mockScript(), {
    fx: FX,
    shelf: SHELF,
    saveMode: opts.saveMode,
  });
  if (opts.share) {
    await ctx.addInitScript(() => {
      window.EpubMakerNative = {
        shareExport: (p, f) => {
          window.__shared = [p, f];
        },
      };
    });
  }
  const page = await ctx.newPage();
  await page.goto(BASE + '/');
  // Attached, not visible: at 390px the action row exists but is display:none.
  await page.waitForSelector('.book-actions button', { state: 'attached' });
  return { ctx, page };
}

const exportButton = (page) => page.locator('.book-actions button', { hasText: '导出' });

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });

  // ---------------------------------------------------------------- desktop
  {
    const { ctx, page } = await openShelf(browser, {
      viewport: { width: 1280, height: 860 },
      saveMode: 'path',
    });

    await exportButton(page).click();
    await page.waitForTimeout(300);

    const calls = await page.evaluate(() => window.__calls);
    check(
      'the desktop asks the native save dialog for a destination',
      calls.some(([m, id]) => m === 'ExportBookTo' && id === FX.book.id),
      JSON.stringify(calls),
    );
    check(
      'the desktop does not build the book inline',
      !calls.some(([m]) => m === 'ExportBookFile'),
      JSON.stringify(calls),
    );

    const toast = await page
      .locator('.toast.success')
      .first()
      .textContent()
      .catch(() => '');
    check('the reader is told the file went somewhere', /已导出到/.test(toast), toast || '(no toast)');

    await ctx.close();
  }

  // -------------------------------------------------------------- cancelled
  {
    const { ctx, page } = await openShelf(browser, {
      viewport: { width: 1280, height: 860 },
      saveMode: 'cancel',
    });

    await exportButton(page).click();
    await page.waitForTimeout(600);

    // Closing the dialog is a decision, not a failure: an error toast here would
    // report a thing the reader did on purpose.
    const toasts = await page.locator('.toast').count();
    check('cancelling the dialog says nothing at all', toasts === 0, `${toasts} toast(s)`);
    check(
      'cancelling does not fall back to a download',
      !(await page.evaluate(() => window.__calls.some(([m]) => m === 'ExportBookFile'))),
    );

    await ctx.close();
  }

  // ------------------------------------------------------------------ phone
  {
    // At 390px the shelf card's action row is display:none; the phone reaches
    // the export by long-pressing a cover. That is the path that used to ask
    // Android for a save dialog (the editor header had the same button, and the
    // editor is desktop-only anyway).
    const { ctx, page } = await openShelf(browser, {
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent:
        'Mozilla/5.0 (Linux; Android 13; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      deviceScaleFactor: 3,
      share: true,
      saveMode: 'path',
    });

    const card = await page.locator('.book-card').first().boundingBox();
    const cdp = await ctx.newCDPSession(page);
    const at = { x: card.x + card.width / 2, y: card.y + card.height / 2 };
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: at.x, y: at.y }],
    });
    await page.waitForTimeout(700);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

    await page.waitForSelector('.sheet-item', { timeout: 5000 });
    const item = page.locator('.sheet-item', { hasText: '导出' });
    check('the phone offers the export from the long-press menu', (await item.count()) === 1);
    await item.click();
    await page.waitForTimeout(600);

    const shared = await page.evaluate(() => window.__shared);
    const calls = await page.evaluate(() => window.__calls);
    check(
      'the phone stages a file and hands it to the share sheet',
      !!shared && shared[1] === '书名.epub',
      JSON.stringify(shared),
    );
    check(
      'the phone never opens a save dialog',
      !calls.some(([m]) => m === 'ExportBookTo'),
      JSON.stringify(calls),
    );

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
