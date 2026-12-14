/* Back with nothing behind it — the "退出手势 leaves the app from a config page"
 * report.
 *
 * The reported shape: on the phone, sitting on a stacked page (LLM 配置, 设置),
 * the edge-swipe answered "再按一次退出 EpubMaker" instead of going up a level.
 * The host asks the page (`window.__wailsBack()`), and the page said no — it
 * looked at react-router's `idx`, which is 0 whenever the document was loaded
 * straight at that URL. Android does exactly that when it restores a reclaimed
 * app, and so does any deep link. Depth is then real, the stack is not.
 *
 * The fix has two halves, and both are asserted here:
 *   - a page with nothing behind it still has a level above it, which it
 *     declares through `setUpTarget` (the very same value its chevron uses);
 *   - the four tab roots really are the top, so there back means "leave".
 *
 * Run: node web/e2e/run.cjs back-up
 */
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
const check = (name, ok, detail) => {
  if (ok) {
    passed++;
    console.log('  ok   ' + name);
  } else {
    failed++;
    console.log('  FAIL ' + name + (detail ? ' — ' + String(detail).slice(0, 300) : ''));
  }
};

/** Enough of the backend for these pages to mount. Missing methods fall through
 * to the (absent) host runtime and reject; the pages then show their empty or
 * error state, which is all a navigation test needs. */
const MOCK = () => {
  const backend = {
    ListBooks: async () => [],
    Trash: async () => [],
    DictStatus: async () => ({ installed: false, path: '', entries: 0 }),
    LogState: async () => ({ enabled: false, path: '', size: 0, count: 0 }),
    AppVersion: async () => ({ version: '0.0.0-test', commit: '', builtAt: '' }),
    ListAllBookmarks: async () => [],
    ListAllAnnotations: async () => [],
    AIConfig: async () => ({ baseUrl: '', model: '', keySet: false, keyHint: '', configured: false, presets: [], profiles: [] }),
    AIPromptList: async () => [],
    AIConversations: async () => ({ items: [], total: 0 }),
    WifiShareStatus: async () => ({ running: false, url: '', address: '' }),
    ListLookupHistory: async () => ({ items: [], total: 0 }),
    LogClient: async () => true,
  };
  window.go = { app: { Backend: backend, App: {} } };
};

async function open(browser, url) {
  const page = await browser.newPage({
    viewport: { width: 420, height: 820 },
    hasTouch: true,
    isMobile: true,
  });
  await page.addInitScript(MOCK);
  await page.goto(BASE + url, { waitUntil: 'networkidle' });
  await sleep(700);
  return page;
}

const state = (page) =>
  page.evaluate(() => ({
    path: location.pathname,
    idx: history.state && typeof history.state.idx === 'number' ? history.state.idx : null,
    len: history.length,
    subTitle: (document.querySelector('.sub-head h1') || {}).textContent || null,
    rootKids: document.querySelector('#root')?.children.length ?? 0,
  }));

/** Presses the host's back the way MainActivity does. */
const pressBack = (page) =>
  page.evaluate(() => {
    try {
      return !!(window.__wailsBack && window.__wailsBack());
    } catch {
      return false;
    }
  });

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });

  /* ---------------- a deep document: the reported bug ---------------------- */
  {
    const page = await open(browser, '/llm');
    const before = await state(page);
    check('LLM 配置 loads as a lone document (idx 0)', before.idx === 0 && before.path === '/llm', JSON.stringify(before));

    const handled = await pressBack(page);
    await sleep(600);
    const after = await state(page);
    check('back is handled instead of asking to leave the app', handled === true, String(handled));
    check('it goes up one level, to 设置', after.path === '/settings', JSON.stringify(after));
    check('and the page that arrived is really rendered', after.subTitle === '设置' && after.rootKids > 0, JSON.stringify(after));
    await page.close();
  }

  /* ---------------- the same at one more level ---------------------------- */
  {
    const page = await open(browser, '/settings');
    check('设置 loads as a lone document', (await state(page)).idx === 0, JSON.stringify(await state(page)));
    const handled = await pressBack(page);
    await sleep(600);
    const after = await state(page);
    check('back from 设置 goes to 我的', handled === true && after.path === '/me', JSON.stringify(after));
    await page.close();
  }

  /* ---------------- a page that declares nothing -------------------------- */
  {
    // 在线书库 has no chevron in its deep state, so there is no declared parent;
    // the fallback is the shelf, never the exit prompt.
    const page = await open(browser, '/opds');
    const handled = await pressBack(page);
    await sleep(600);
    const after = await state(page);
    check('an undeclared stacked page still goes up, to the shelf', handled === true && after.path === '/', JSON.stringify(after));
    await page.close();
  }

  /* ---------------- declared parents are the ones used -------------------- */
  for (const [url, expect, title] of [
    ['/vocab/history', '/vocab', '查词历史'],
    ['/wifi', '/me', 'Wi-Fi 传书'],
  ]) {
    const page = await open(browser, url);
    const handled = await pressBack(page);
    await sleep(600);
    const after = await state(page);
    check(
      `${title}: back uses the parent the page declares (${expect})`,
      handled === true && after.path === expect,
      JSON.stringify(after),
    );
    await page.close();
  }

  /* ---------------- the top of the stack: leaving is correct -------------- */
  for (const root of ['/', '/vocab']) {
    const page = await open(browser, root);
    const handled = await pressBack(page);
    await sleep(500);
    const after = await state(page);
    check(
      `at ${root} back is left to the host (exit prompt)`,
      handled === false && after.path === root,
      `${handled} ${JSON.stringify(after)}`,
    );
    await page.close();
  }

  /* --------- a restored document on a tab root: the tab must still work ---- */
  /* Same root cause, other half: the tab bar decided 书架 by `idx > 0` alone,
     so on a document that booted at idx 0 the shelf tab did nothing at all —
     a dead button on 我的 / 生词本 / AI after Android restored the app. */
  for (const root of ['/me', '/vocab', '/ai']) {
    const page = await open(browser, root);
    const before = await state(page);
    await page.locator('.tabbar-item:has-text("书架")').click();
    await sleep(700);
    const after = await state(page);
    check(
      `${root} as a lone document: the 书架 tab still goes home`,
      before.idx === 0 && before.path === root && after.path === '/' && after.idx === 0,
      `${JSON.stringify(before)} -> ${JSON.stringify(after)}`,
    );
    await page.close();
  }

  /* ---------------- the ordinary stack is untouched ----------------------- */
  {
    const page = await open(browser, '/');
    await page.locator('a[href="/me"]').first().click();
    await sleep(700);
    const walked = await state(page);
    check('tapping 我的 stacks one page', walked.path === '/me' && walked.idx === 1, JSON.stringify(walked));
    const handled = await pressBack(page);
    await sleep(600);
    const after = await state(page);
    check('back pops it as before', handled === true && after.path === '/', JSON.stringify(after));
    await page.close();
  }

  /* ---------------- no page errors along the way -------------------------- */
  {
    const page = await open(browser, '/llm');
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e).slice(0, 120)));
    await pressBack(page);
    await sleep(500);
    check('no page errors from the up-navigation', errors.length === 0, errors.join(' | '));
    await page.close();
  }

  await browser.close();
  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed === 0 ? 0 : 1);
})();
