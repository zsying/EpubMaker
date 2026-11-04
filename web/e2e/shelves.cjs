const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
// Shelves: switch, password, batch move.
//
// Runs the real built frontend in Edge with a phone-shaped touch context, and a
// STATEFUL mock of the Go backend behind it: shelves, books and password hashes
// live in localStorage (what the database is), while "which shelf is unlocked"
// lives in page memory (what the backend's process is). Reloading the page
// therefore reproduces the real rule — a restart puts every shelf back behind
// its password — and the test asserts exactly that.
//
// Run: node web/e2e/run.cjs shelves
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const PHONE = { width: 390, height: 844 };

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
  // The app talks to the v3 host through /wails/runtime.js; vite preview does
  // not serve it, and nothing here needs the native bridge.
  await ctx.route('**/wails/runtime.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body:
        'export const Dialogs = { OpenFile: async () => null };\n' +
        'export const Call = { ByName: async () => null };\n',
    }),
  );

  await ctx.addInitScript(() => {
    // ---- persisted half (the database) ----
    const KEY = '__shelves_state';
    let st = null;
    try {
      st = JSON.parse(localStorage.getItem(KEY) || 'null');
    } catch {
      st = null;
    }
    if (!st) {
      const mk = (id, title) => ({
        id,
        title,
        author: '作者' + id.slice(1),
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
        createdAt: '2026-01-0' + id.slice(1) + 'T00:00:00Z',
        updatedAt: '2026-01-0' + id.slice(1) + 'T00:00:00Z',
      });
      st = {
        shelves: [
          { id: 'default', name: '书架', position: 0, createdAt: 't', updatedAt: 't' },
        ],
        books: [mk('b1', '一号'), mk('b2', '二号'), mk('b3', '三号'), mk('b4', '四号')],
        passwords: {},
      };
      localStorage.setItem(KEY, JSON.stringify(st));
    }
    const save = () => localStorage.setItem(KEY, JSON.stringify(st));

    // ---- the process's memory: what was unlocked in this session ----
    const unlocked = new Set();
    window.__calls = [];
    const calls = window.__calls;
    const hasLock = (id) => !!(st.passwords[id] && st.passwords[id].length);
    const isLocked = (id) => hasLock(id) && !unlocked.has(id);
    const dto = (s) => ({
      id: s.id,
      name: s.name,
      position: s.position,
      bookCount: st.books.filter((b) => b.shelfId === s.id && !b.deletedAt).length,
      hasLock: hasLock(s.id),
      locked: isLocked(s.id),
    });

    const backend = {
      ListShelves: async () => st.shelves.map(dto),
      ListBooks: async (keyword, shelfId) => {
        calls.push({ method: 'ListBooks', shelfId });
        return st.books
          .filter((b) => !b.deletedAt)
          .filter((b) => (shelfId ? b.shelfId === shelfId && !isLocked(shelfId) : !isLocked(b.shelfId)))
          .filter((b) => !keyword || b.title.includes(keyword));
      },
      CreateShelf: async (name) => {
        const n = String(name || '').trim();
        if (!n) throw new Error('书架名不能为空');
        if (st.shelves.some((s) => s.name === n)) throw new Error('已经有叫「' + n + '」的书架了');
        const s = { id: 's' + (st.shelves.length + 1), name: n, position: st.shelves.length, createdAt: 't', updatedAt: 't' };
        st.shelves.push(s);
        save();
        return dto(s);
      },
      RenameShelf: async (id, name) => {
        const s = st.shelves.find((x) => x.id === id);
        if (!s) throw new Error('书架不存在');
        s.name = String(name).trim();
        save();
        return dto(s);
      },
      DeleteShelf: async (id) => {
        if (id === 'default') throw new Error('默认书架不能删除');
        let moved = 0;
        for (const b of st.books) {
          if (b.shelfId === id) {
            b.shelfId = 'default';
            moved++;
          }
        }
        st.shelves = st.shelves.filter((s) => s.id !== id);
        delete st.passwords[id];
        save();
        return { moved };
      },
      MoveBooks: async (ids, shelfId) => {
        calls.push({ method: 'MoveBooks', ids: [...ids], shelfId });
        if (isLocked(shelfId)) throw new Error('书架已锁定，请先解锁');
        let n = 0;
        for (const b of st.books) {
          if (ids.includes(b.id) && b.shelfId !== shelfId) {
            b.shelfId = shelfId;
            n++;
          }
        }
        save();
        return n;
      },
      SetShelfLock: async (id, oldPw, newPw) => {
        const s = st.shelves.find((x) => x.id === id);
        if (!s) throw new Error('书架不存在');
        if (hasLock(id) && st.passwords[id] !== oldPw) {
          calls.push({ method: 'SetShelfLock', wrong: true });
          throw new Error('密码不正确');
        }
        if (newPw) {
          if (String(newPw).length < 4) throw new Error('密码需要 4–32 位');
          st.passwords[id] = String(newPw);
          unlocked.add(id);
        } else {
          delete st.passwords[id];
          unlocked.delete(id);
        }
        save();
        return dto(s);
      },
      UnlockShelf: async (id, pw) => {
        calls.push({ method: 'UnlockShelf', id, pw });
        if (!hasLock(id)) return { ok: true, retryAfterMs: 0 };
        if (String(pw) === st.passwords[id]) {
          unlocked.add(id);
          return { ok: true, retryAfterMs: 0 };
        }
        return { ok: false, retryAfterMs: 0 };
      },
      LockShelf: async (id) => {
        unlocked.delete(id);
        return null;
      },
      LockAllShelves: async () => {
        unlocked.clear();
        return null;
      },
      ListProgress: async () => [],
      DictStatus: async () => ({ installed: true, path: '', entries: 770000 }),
      DeleteBook: async (id) => {
        const b = st.books.find((x) => x.id === id);
        if (b) b.deletedAt = 't';
        save();
        return { deleted: true, movedToTrash: true };
      },
    };
    window.go = {
      app: {
        Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
        App: new Proxy({}, { get: () => async () => '' }),
      },
    };
    window._wails = {};
  });

  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });
  page.on('dialog', (d) => d.accept());
  const cdp = await ctx.newCDPSession(page);

  // ---- helpers ----
  const pillText = () => page.locator('.shelf-pill').innerText();
  const pill = () => page.locator('.shelf-pill');
  const rows = () => page.locator('.shelf-row');
  const rowByName = (name) =>
    page
      .locator('.shelf-row')
      .filter({ has: page.locator('.shelf-row-name').filter({ hasText: new RegExp(`^${name}$`) }) });
  const cards = () => page.locator('.book-card');
  const toastText = async () => (await page.locator('.toasts').innerText().catch(() => '')) || '';
  const calls = () => page.evaluate(() => window.__calls);

  async function openSwitcher() {
    await pill().click();
    await page.waitForSelector('.shelf-row');
  }

  // The switcher stays open behind the ⋯ menu and the password form, so after
  // saving one comes back to the list rather than to the grid. Several steps
  // below therefore only need "the list is on screen", not another click.
  async function ensureSwitcher() {
    if ((await page.locator('.shelf-row').count()) > 0) return;
    await openSwitcher();
  }
  async function closeSwitcher() {
    await page.locator('.sheet .sheet-item.cancel').click();
    await page.waitForTimeout(120);
  }
  // A real hold: the app's long-press timer is 500ms and it listens to plain
  // touch events, so a CDP touch hold is the honest way to reach the menu.
  async function longPress(locator) {
    const box = await locator.boundingBox();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y }],
    });
    await page.waitForTimeout(650);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(150);
  }

  await page.goto(`${BASE}/`);
  await page.waitForSelector('.book-card');

  // ------------------------------- T1 the pill says which shelf this is
  const t1 = await pillText();
  check('the header names the shelf and its size', /书架/.test(t1) && /4 本/.test(t1), t1);
  check('four cards are on the default shelf', (await cards().count()) === 4);

  // ------------------------------- T2 the switcher lists every shelf
  await openSwitcher();
  check('the switcher lists the default shelf', (await rows().count()) === 1);
  const row1 = await rowByName('书架').innerText();
  check('the row carries the count', /4 本/.test(row1), row1);

  // ------------------------------- T3 create a shelf and land on it
  await page.locator('.sheet-item', { hasText: '新建书架' }).click();
  await page.waitForSelector('.shelf-form');
  await page.locator('.shelf-form input').fill('小说');
  await page.locator('.shelf-form .btn.primary').click();
  await page.waitForTimeout(400);
  const t3 = await pillText();
  check('creating a shelf switches to it', /小说/.test(t3) && /0 本/.test(t3), t3);
  check('the new shelf is empty', (await page.locator('.empty').count()) === 1);
  check('no book card on the new shelf', (await cards().count()) === 0);

  // The lock/import affordances: importing into a locked shelf would land the
  // book elsewhere, so the ＋ is only there when the shelf can receive it.
  await openSwitcher();
  check('the switcher now lists two shelves', (await rows().count()) === 2);
  await closeSwitcher();

  // ------------------------------- T4 switching back shows the books again
  await openSwitcher();
  await rowByName('书架').locator('.shelf-row-main').click();
  await page.waitForTimeout(300);
  check('switching back paints the default shelf', (await cards().count()) === 4);
  check('the pill follows the switch', /书架/.test(await pillText()));

  // ------------------------------- T5 selection, entered from the hold menu
  await longPress(cards().first());
  const menuText = await page.locator('.sheet').first().innerText();
  check('the hold menu offers multi-select', /多选/.test(menuText), menuText.split('\n')[0]);
  await page.locator('.sheet-item', { hasText: '多选' }).click();
  await page.waitForTimeout(150);
  check('selection mode starts with that book selected', /已选 1 本/.test(await page.locator('.lib-selectbar').innerText()));
  check('the selected card is marked', (await page.locator('.book-card.selected').count()) === 1);

  await cards().nth(1).click();
  await cards().nth(2).click();
  await page.waitForTimeout(120);
  const bar = await page.locator('.lib-selectbar').innerText();
  check('tapping more cards grows the selection', /已选 3 本/.test(bar), bar);
  check(
    'every card carries a check, three of them ticked',
    (await page.locator('.book-check').count()) === 4 &&
      (await page.locator('.book-card.selected').count()) === 3,
  );
  // A card in selection mode is a checkbox, never a door.
  check('tapping a selected card does not open the reader', page.url().endsWith('/'));

  // ------------------------------- T6a the form replaces the sheet it came from
  // Two bottom sheets share the same edge: whichever is painted second takes the
  // taps. Opening 新建书架 from the move sheet used to leave the move sheet on
  // top, so the form was visible as a sliver and its input could never be
  // focused — which reads as "the keyboard does not open".
  await page.locator('.lib-select-actions .btn.primary').click();
  await page.waitForTimeout(200);
  await page.locator('.sheet-item', { hasText: '新建书架' }).click();
  await page.waitForSelector('.shelf-form');
  check(
    'creating from the move sheet leaves one sheet on screen',
    (await page.locator('.sheet').count()) === 1,
    `${await page.locator('.sheet').count()} sheets`,
  );
  const hit = await page.evaluate(() => {
    const i = document.querySelector('.shelf-form input');
    const r = i.getBoundingClientRect();
    i.focus();
    return {
      top: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.tagName,
      active: document.activeElement === i,
    };
  });
  check('the input is the topmost thing at its own position', hit.top === 'INPUT', hit.top);
  check('the input takes focus, so a tap would open the keyboard', hit.active);
  await page.locator('.shelf-form input').fill('临时');
  await page.locator('.shelf-form .btn.primary').click();
  await page.waitForTimeout(500);
  check(
    'creating from the move sheet goes back to the move sheet',
    (await page.locator('.shelf-move-item').count()) === 2,
    `${await page.locator('.shelf-move-item').count()} targets`,
  );
  check(
    'the batch is still selected after creating',
    /已选 3 本/.test(await page.locator('.lib-selectbar').innerText()),
    await page.locator('.lib-selectbar').innerText(),
  );
  check(
    'creating a target does not walk off the current shelf',
    /书架/.test(await pillText()) && (await cards().count()) === 4,
    await pillText(),
  );
  await page.locator('.sheet-item.cancel').click();
  await page.waitForTimeout(150);
  // Put the list back to two so the counts below stay honest.
  await openSwitcher();
  await rowByName('临时').locator('.shelf-row-more').click();
  await page.waitForTimeout(150);
  await page.locator('.sheet-item.danger').click();
  await page.waitForTimeout(600);
  await closeSwitcher();

  // ------------------------------- T6 batch move
  await page.locator('.lib-select-actions .btn.primary').click();
  await page.waitForTimeout(200);
  const moveRows = await page.locator('.shelf-move-item').allInnerTexts();
  check(
    'the move sheet lists the other shelf only',
    moveRows.length === 1 && /小说/.test(moveRows[0]),
    JSON.stringify(moveRows),
  );
  await page.locator('.sheet-item', { hasText: '小说' }).click();
  await page.waitForTimeout(500);
  check('the move reports what it moved', /已移动 3 本到「小说」/.test(await toastText()), await toastText());
  const mv = (await calls()).find((c) => c.method === 'MoveBooks');
  check('the backend got one call with three ids', !!mv && mv.ids.length === 3, JSON.stringify(mv));
  check('the selection is over after the move', (await page.locator('.lib-selectbar').count()) === 0);
  check('one book is left on the default shelf', (await cards().count()) === 1);

  // ------------------------------- T7 the moved books are on 小说
  await openSwitcher();
  const rowNovel = await rowByName('小说').innerText();
  check('the switcher counts the moved books', /3 本/.test(rowNovel), rowNovel);
  await rowByName('小说').locator('.shelf-row-main').click();
  await page.waitForTimeout(300);
  check('the destination shelf holds them', (await cards().count()) === 3);

  // ------------------------------- T8 set a password
  await openSwitcher();
  await rowByName('小说').locator('.shelf-row-more').click();
  await page.waitForTimeout(150);
  await page.locator('.sheet-item', { hasText: '设置密码' }).click();
  await page.waitForSelector('.shelf-form');
  const note = await page.locator('.shelf-form-note').innerText();
  check('the form says a forgotten password cannot be recovered', /无法/.test(note), note);
  await page.locator('.shelf-form input').fill('1234');
  await page.locator('.shelf-form .btn.primary').click();
  await page.waitForTimeout(400);
  check('setting a password keeps the shelf open', /3 本/.test(await pillText()), await pillText());

  // ------------------------------- T8b leaving and coming back, no restart
  // Typing the password proves it for *this visit*, not for the rest of the
  // session. Switching away from an unlocked shelf has to lock it again, or the
  // password only looks real after the app is killed and reopened.
  await ensureSwitcher();
  await rowByName('书架').locator('.shelf-row-main').click();
  await page.waitForTimeout(300);

  // The switcher's rows have to describe the lock that leaving just put back,
  // not the state they were drawn with while the shelf was still open.
  await ensureSwitcher();
  await page.waitForTimeout(300);
  const rowAfterLeaving = await rowByName('小说').innerText();
  check(
    'the row shows its lock as soon as the shelf is left',
    /\u{1F512}/u.test(rowAfterLeaving),
    rowAfterLeaving.replace(/\n/g, ' '),
  );

  await rowByName('小说').locator('.shelf-row-main').click();
  await page.waitForTimeout(500);
  const askedAgain = (await page.locator('.unlock-form').count()) === 1;
  check('coming back in the same session asks for the password again', askedAgain);
  if (askedAgain) {
    await page.locator('.unlock-form input').fill('1234');
    await page.locator('.unlock-form .btn.primary').click();
    await page.waitForTimeout(600);
    check('the password still opens it a second time', (await cards().count()) === 3);
  } else {
    await ensureSwitcher();
    await rowByName('书架').locator('.shelf-row-main').click();
    await page.waitForTimeout(300);
  }

  // ------------------------------- T9 a restart puts the password back
  // The whole point of remembering the lock in the backend's memory rather than
  // in localStorage: quitting the app must re-lock what was opened. Leaving the
  // shelf first also proves the switch actually leaves.
  await ensureSwitcher();
  await rowByName('书架').locator('.shelf-row-main').click();
  await page.waitForTimeout(300);
  check('leaving the shelf switches back', (await cards().count()) === 1);

  await page.reload();
  await page.waitForTimeout(800);
  await openSwitcher();
  const rowLocked = await rowByName('小说').innerText();
  check(
    'after a restart the row shows a lock and its size',
    /\u{1F512}/u.test(rowLocked) && /3 本/.test(rowLocked),
    rowLocked.replace(/\n/g, ' '),
  );

  await rowByName('小说').locator('.shelf-row-main').click();
  await page.waitForSelector('.unlock-form');
  check(
    'switching to it asks for the password',
    /解锁「小说」/.test(await page.locator('.sheet-title').last().innerText()),
  );

  // A wrong password keeps the form open and says why.
  await page.locator('.unlock-form input').fill('0000');
  await page.locator('.unlock-form .btn.primary').click();
  await page.waitForTimeout(500);
  const err = await page.locator('.unlock-form .shelf-form-error').innerText();
  check('a wrong password is refused in place', /密码不正确/.test(err), err);
  check('the wrong password did not switch shelves', /书架/.test(await pillText()), await pillText());

  await page.locator('.unlock-form input').fill('1234');
  await page.locator('.unlock-form .btn.primary').click();
  await page.waitForTimeout(700);
  check(
    'the right password opens the shelf',
    /小说/.test(await pillText()) && (await cards().count()) === 3,
    await pillText(),
  );

  // ------------------------------- T10 the locked shelf's own screen
  // The remembered shelf is 小说 now, so a restart opens straight onto its lock
  // screen — which is exactly the view the password exists to produce.
  await page.reload();
  await page.waitForTimeout(800);
  check('a restart opens the locked shelf', (await page.locator('.shelf-locked').count()) === 1);
  const lockText = await page.locator('.shelf-locked').innerText();
  check(
    'the lock screen names the shelf and its size',
    /小说/.test(lockText) && /3 本书/.test(lockText),
    lockText.replace(/\n/g, ' '),
  );
  check('a locked shelf paints no books', (await cards().count()) === 0);
  check('a locked shelf offers no import', (await page.locator('.lib-plus-toggle').count()) === 0);
  check('the header still says which shelf it is', /小说/.test(await pillText()));

  // Unlock from the shelf's own screen.
  await page.locator('.shelf-locked .btn.primary').click();
  await page.waitForSelector('.unlock-form');
  await page.locator('.unlock-form input').fill('1234');
  await page.locator('.unlock-form .btn.primary').click();
  await page.waitForTimeout(700);
  check('unlocking from the lock screen loads the books', (await cards().count()) === 3);
  check('the lock screen is gone', (await page.locator('.shelf-locked').count()) === 0);

  // ------------------------------- T11 moving into a locked shelf
  await openSwitcher();
  await rowByName('书架').locator('.shelf-row-main').click();
  await page.waitForTimeout(300);
  await longPress(cards().first());
  await page.locator('.sheet-item', { hasText: '多选' }).click();
  await page.waitForTimeout(150);
  await page.locator('.lib-select-actions .btn.primary').click();
  await page.waitForTimeout(200);
  // 小说 is unlocked in this session, so this is the plain path; lock it first
  // to prove the picker asks.
  await page.locator('.sheet-item.cancel').click();
  await page.waitForTimeout(120);
  await page.evaluate(() => window.go.app.Backend.LockShelf('s2'));
  await page.evaluate(() => window.__calls.length = 0);
  await page.locator('.lib-select-actions .btn.primary').click();
  await page.waitForTimeout(200);
  await page.locator('.sheet-item', { hasText: '小说' }).click();
  await page.waitForSelector('.unlock-form');
  check('moving into a locked shelf asks for its password', /解锁「小说」/.test(await page.locator('.sheet-title').last().innerText()));
  await page.locator('.unlock-form input').fill('1234');
  await page.locator('.unlock-form .btn.primary').click();
  await page.waitForTimeout(700);
  check('the move goes through after unlocking', /已移动 1 本到「小说」/.test(await toastText()), await toastText());

  // ------------------------------- T12 deleting a shelf keeps its books
  await openSwitcher();
  await rowByName('小说').locator('.shelf-row-more').click();
  await page.waitForTimeout(150);
  // The ⋯ menu is a second sheet on top of the switcher, so it is the last one.
  const menuDel = await page.locator('.sheet').last().innerText();
  check('the delete item says the books move back', /移回/.test(menuDel), menuDel.replace(/\n/g, ' '));
  await page.locator('.sheet-item.danger').click();
  await page.waitForTimeout(700);
  check('deleting reports the books moved', /书架已删除，4 本书移回/.test(await toastText()), await toastText());
  await ensureSwitcher();
  check('the shelf is gone from the switcher', (await rows().count()) === 1);
  const back = await rowByName('书架').innerText();
  check('every book is back on the default shelf', /4 本/.test(back), back);
  await closeSwitcher();

  // The default shelf is not deletable: its menu has no such item.
  await ensureSwitcher();
  await rowByName('书架').locator('.shelf-row-more').click();
  await page.waitForTimeout(200);
  check(
    'the default shelf offers no delete',
    (await page.locator('.sheet-item.danger').count()) === 0,
    await page.locator('.sheet').last().innerText(),
  );

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) {
    console.log('FAILED:');
    for (const f of failed) console.log('  - ' + f.name + (f.detail ? ' — ' + f.detail : ''));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
