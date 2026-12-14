// Wi-Fi 传书: the whole page on one screen, and a QR code that actually draws.
//
// Two failures this pins down:
//
// 1. The QR did not render in a built app. `import('qrcode')` becomes its own
//    chunk (`assets/browser-*.js`), and scripts/sync-frontend-dist.js pruned
//    every asset that index.html did not name — including that chunk, which is
//    only named inside `assets/index-*.js`. The module then 404'd and the
//    skeleton pulsed forever. The gate fails on any 404, so the pruning cannot
//    regress quietly.
// 2. The page was taller than a 360×758 phone: hero card, QR card, and a row
//    of stat boxes below the fold, with the "same Wi-Fi" advice printed twice.
//    The gate runs at the real phone size and requires every visible element to
//    end above the fold.
//
// Run: node web/e2e/run.cjs wifi
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const path = require('path');
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
// The real phone is 360×758 CSS px (1080 physical / dpr 3).
const PHONE = { width: 360, height: 758 };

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

  await ctx.addInitScript(() => {
    const URL = 'http://192.168.1.23:8080';
    const state = { running: false, calls: [] };
    const status = () => ({
      running: state.running,
      url: state.running ? URL : '',
      imports: state.running ? 2 : 0,
      duplicates: state.running ? 1 : 0,
      failures: [],
      lastImportUnix: state.running ? 1762677600 : 0,
    });
    const backend = {
      WifiShareStatus: async () => status(),
      WifiShareStart: async () => {
        state.calls.push('start');
        state.running = true;
        return status();
      },
      WifiShareStop: async () => {
        state.calls.push('stop');
        state.running = false;
        return status();
      },
      ListShelves: async () => [
        { id: 'default', name: '书架', position: 0, bookCount: 0, hasLock: false, locked: false },
      ],
      ListBooks: async () => [],
      ListProgress: async () => [],
      DictStatus: async () => ({ installed: true, path: '', entries: 770000 }),
    };
    window.__wifi = state;
    window.go = {
      app: {
        Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
        App: new Proxy({}, { get: () => async () => '' }),
      },
    };
    window._wails = {};
  });

  const page = await ctx.newPage();
  const bad = [];
  page.on('response', (r) => {
    if (r.status() >= 400) bad.push(`${r.status()} ${r.url()}`);
  });
  page.on('requestfailed', (r) => bad.push(`failed ${r.url()} ${r.failure()?.errorText || ''}`));
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });

  await page.goto(`${BASE}/wifi`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.wifi-card');
  await page.waitForTimeout(400);

  /** Is every visible block on this page above the fold? */
  const overflow = () =>
    page.evaluate(() => {
      const h = window.innerHeight;
      const bottom = (sel) => {
        const el = document.querySelector(sel);
        return el ? Math.round(el.getBoundingClientRect().bottom) : null;
      };
      return {
        viewport: h,
        doc: document.scrollingElement.scrollHeight - h,
        stats: bottom('.wifi-stats'),
        card: bottom('.wifi-card'),
        help: bottom('.wifi-hint'),
      };
    });

  // W1 — before starting: one offer, no QR, no counters.
  const off = await page.evaluate(() => ({
    button: document.querySelector('.wifi-toggle')?.textContent.trim() ?? '',
    qr: !!document.querySelector('.wifi-qr'),
    stats: !!document.querySelector('.wifi-stats'),
    state: document.body.innerText,
  }));
  check('off state offers 开启传书', /开启传书/.test(off.button), off.button);
  check('off state has no QR yet', !off.qr);
  check('off state has no counters yet', !off.stats);
  const offFit = await overflow();
  check('the offer fits the phone screen', offFit.doc <= 2, JSON.stringify(offFit));
  await page.screenshot({ path: path.join(__sh, 'wifi-1-off.png') });

  // W2 — starting the server reveals the code, the address and the tally.
  await page.locator('.wifi-toggle').tap();
  await page.waitForSelector('.wifi-qr');
  await page.waitForTimeout(700);
  const on = await page.evaluate(() => {
    const img = document.querySelector('.wifi-qr');
    const r = img.getBoundingClientRect();
    return {
      src: img.src.slice(0, 22),
      natural: img.naturalWidth,
      w: Math.round(r.width),
      h: Math.round(r.height),
      skeleton: !!document.querySelector('.wifi-qr-loading'),
      url: document.querySelector('.wifi-url')?.textContent.trim() ?? '',
      chips: [...document.querySelectorAll('.wifi-stat')].map((el) => el.textContent.trim()),
      stop: document.querySelector('.wifi-stop')?.textContent.trim() ?? '',
      calls: window.__wifi.calls,
    };
  });
  check('a QR image was drawn, not a skeleton', on.src.startsWith('data:image/png') && on.natural > 0 && !on.skeleton,
    `${on.src} natural ${on.natural}`);
  check('it is big enough to scan across a desk', on.w === 160 && on.h === 160, `${on.w}×${on.h}`);
  check('the address is shown', on.url === 'http://192.168.1.23:8080', on.url);
  check('the tally is a single row of chips', on.chips.length === 4, JSON.stringify(on.chips));
  check('the stop button replaced 开启传书', on.stop === '停止', on.stop);
  check('starting called the backend once', on.calls.filter((c) => c === 'start').length === 1, JSON.stringify(on.calls));

  // W3 — the whole thing, counters included, is above the fold.
  const onFit = await overflow();
  check('the page does not scroll', onFit.doc <= 2, JSON.stringify(onFit));
  check('even the counters end above the fold', onFit.stats !== null && onFit.stats <= onFit.viewport - 8,
    `${onFit.stats} <= ${onFit.viewport - 8}`);
  await page.screenshot({ path: path.join(__sh, 'wifi-2-on.png') });

  // W4 — one fact, said once. The old page repeated the Wi-Fi requirement in
  // the hero paragraph and again under the address.
  const copy = await page.evaluate(() => document.body.innerText);
  const wifiMentions = (copy.match(/同一 ?Wi-?Fi/gi) || []).length;
  check('the same-Wi-Fi advice is said once', wifiMentions === 1, `${wifiMentions} mentions`);
  check('the old hero paragraph is gone', !copy.includes('传输不经过任何服务器'));

  // W5 — nothing 404'd on the way. This is the check that would have caught
  // the pruned qrcode chunk.
  check('no asset failed to load', bad.length === 0, JSON.stringify(bad.slice(0, 3)));

  // W6 — stopping puts the offer back.
  await page.locator('.wifi-stop').tap();
  await page.waitForSelector('.wifi-toggle');
  await page.waitForTimeout(300);
  const stopped = await page.evaluate(() => ({
    qr: !!document.querySelector('.wifi-qr'),
    stats: !!document.querySelector('.wifi-stats'),
    calls: window.__wifi.calls,
  }));
  check('stopping calls the backend', stopped.calls.filter((c) => c === 'stop').length === 1, JSON.stringify(stopped.calls));
  check('and clears the code and counters', !stopped.qr && !stopped.stats);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await browser.close();
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
