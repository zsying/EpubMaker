// The notebook must be driven by the schedule: the header counts what is due,
// each row says when it comes back, and a grade reports the new interval.
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP;
const { chromium } = require('playwright-core');

const SHOTS = __sh;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const iso = (ms) => new Date(Date.now() + ms).toISOString();

const item = (over) => ({
  id: over.term,
  term: over.term,
  surface: over.term,
  bookId: 'b1',
  chapterId: 'c1',
  offset: 10,
  context: `a sentence with ${over.term} in it`,
  status: 'new',
  lookups: 2,
  reviews: 0,
  lastReviewedAt: '',
  intervalDays: 0,
  ease: 2.5,
  dueAt: '',
  streak: 0,
  lapses: 0,
  createdAt: '2026-10-01T00:00:00Z',
  updatedAt: '2026-10-01T00:00:00Z',
  bookTitle: 'The Lantern Keeper',
  chapterTitle: 'Chapter One',
  phonetic: 'blɔːp',
  translation: 'n. 虚构词',
  ...over,
});

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });
  const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });

  const graded = [];
  await page.addInitScript(() => {
    window.__state = {
      items: [
        {
          term: 'blorp', surface: 'blorp', status: 'learning', lookups: 3, reviews: 2,
          lastReviewedAt: new Date(Date.now() - 6 * 86400000).toISOString(),
          intervalDays: 6, ease: 2.7, dueAt: new Date(Date.now() - 3600000).toISOString(),
          streak: 2, lapses: 1,
        },
        {
          term: 'crag', surface: 'crag', status: 'new', lookups: 2, reviews: 0,
          lastReviewedAt: '', intervalDays: 0, ease: 2.5, dueAt: '',
          streak: 0, lapses: 0,
        },
        {
          term: 'blimp', surface: 'blimp', status: 'known', lookups: 2, reviews: 4,
          lastReviewedAt: new Date(Date.now() - 86400000).toISOString(),
          intervalDays: 45, ease: 2.8, dueAt: new Date(Date.now() + 9 * 86400000).toISOString(),
          streak: 4, lapses: 0,
        },
      ],
    };
    const mk = (o) => ({
      id: o.term, term: o.term, surface: o.surface, bookId: 'b1', chapterId: 'c1', offset: 10,
      context: `a sentence with ${o.term} in it`, status: o.status, lookups: o.lookups,
      reviews: o.reviews, lastReviewedAt: o.lastReviewedAt, intervalDays: o.intervalDays,
      ease: o.ease, dueAt: o.dueAt, streak: o.streak, lapses: o.lapses,
      createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z',
      bookTitle: 'The Lantern Keeper', chapterTitle: 'Chapter One',
      phonetic: 'blɔːp', translation: 'n. 虚构词',
    });
    const due = () => window.__state.items.filter((i) => !i.dueAt || new Date(i.dueAt) <= new Date());
    const backend = {
      // The list endpoint is paged since 0.4 (api.listVocab casts to Page<>):
      // a bare array here makes the page read `items` off an array and render
      // nothing, which is why this suite hung on .note-card after that change.
      ListVocab: async (status, keyword, offset, limit) => {
        const all = window.__state.items.filter((i) => {
          if (status && status !== 'all' && i.status !== status) return false;
          if (keyword && !i.term.toLowerCase().includes(String(keyword).toLowerCase())) return false;
          return true;
        });
        const start = offset || 0;
        return {
          items: all.slice(start, start + (limit || 200)).map(mk),
          total: all.length,
          hasMore: start + (limit || 200) < all.length,
        };
      },
      VocabStats: async () => {
        const items = window.__state.items;
        const count = (s) => items.filter((i) => i.status === s).length;
        return {
          total: items.length,
          new: count('new'),
          learning: count('learning'),
          known: count('known'),
          ignored: count('ignored'),
          due: due().length,
        };
      },
      VocabQueue: async (limit) => due().slice(0, limit).map(mk),
      GradeVocab: async (id, known) => {
        const it = window.__state.items.find((i) => i.term === id);
        // Mirrors the Go scheduler closely enough to drive the UI.
        const next = known
          ? (it.intervalDays <= 0 ? 1 : it.intervalDays < 1 ? 1 : it.intervalDays < 6 ? 6 : Math.round(it.intervalDays * it.ease))
          : 10 / 1440;
        it.intervalDays = next;
        it.ease = known ? Math.min(2.8, it.ease + 0.1) : Math.max(1.3, it.ease - 0.32);
        it.dueAt = new Date(Date.now() + next * 86400000).toISOString();
        it.reviews += 1;
        it.status = !known ? 'learning' : next >= 21 ? 'known' : 'learning';
        window.__graded = window.__graded || [];
        window.__graded.push({ id, known, interval: next });
        return mk(it);
      },
      SetVocabStatus: async () => true,
      DeleteVocab: async () => true,
      Paths: async () => ({}),
      DictStatus: async () => ({ installed: true, path: '', entries: 1 }),
    };
    window.go = {
      app: {
        Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
        App: new Proxy({}, { get: () => async () => '' }),
      },
    };
  });

  const base = 'http://localhost:4173';
  await page.goto(base + '/vocab');
  await page.waitForSelector('.note-card');
  await page.waitForTimeout(400);

  /* 1. the header counts what is due, not everything unmastered ---------------- */
  const head = await page.locator('.lib-head .tag').first().textContent();
  check('header counts due words, not unmastered ones', /今日到期 2/.test(head || ''), head || '');
  check('total and known still shown', /3 词/.test(head || '') && /已掌握 1/.test(head || ''), head || '');
  const reviewBtn = await page.locator('.lib-head button.btn.primary').textContent();
  check('review button offers the due count', /复习 2/.test(reviewBtn || ''), reviewBtn || '');

  /* 2. every row says when it comes back -------------------------------------- */
  // The counts moved into the row's tooltip when the meta line was cut to one
  // line (origin + schedule + status); read both, the assertions cover both.
  const metas = await page.$$eval('.note-card-meta', (els) =>
    els.map((e) => e.textContent + ' :: ' + (e.getAttribute('title') || '')),
  );
  const overdueRow = metas.find((m) => m.includes('blorp')) || '';
  const futureRow = metas.find((m) => m.includes('blimp')) || '';
  const all = metas.join(' | ');
  check('an overdue word reads as due today', /下次 今天到期/.test(all), all);
  check('a scheduled word shows its next date', /下次 9 天后/.test(all), all);
  check('a never-scheduled word says so', /还没复习过/.test(all), all);
  check('a repeatedly forgotten word reports its lapses', /忘过 1 次/.test(all), all);
  check('review history is still there', /复习 2 次/.test(all), all);
  await page.screenshot({ path: path.join(SHOTS, '11-vocab-scheduled.png') });

  /* 3. a grade reports the new interval --------------------------------------- */
  await page.click('.lib-head button.btn.primary');
  await page.waitForSelector('.review-card');
  await page.click('.review-primary');
  await page.waitForTimeout(150);
  await page.click('button:has-text("认识")');
  await page.waitForTimeout(400);
  const hint = await page.locator('.review-receipt').first().textContent();
  check('the receipt names the word and the next interval', /blorp：认识，下次 16 天后/.test(hint || ''), hint || '');
  await page.screenshot({ path: path.join(SHOTS, '12-review-receipt.png') });
  // second card: a word that was never scheduled graduates to one day
  await page.click('.review-primary');
  await page.waitForTimeout(150);
  await page.click('button:has-text("认识")');
  await page.waitForTimeout(400);
  const done = await page.locator('.review-done').first().textContent();
  check('the pass ends on a scoreboard', /认识/.test(done || '') && /不记得/.test(done || ''), done || '');
  const gradeCalls = await page.evaluate(() => window.__graded);
  check('both grades reached the scheduler', gradeCalls.length === 2 && gradeCalls[1].interval === 1, JSON.stringify(gradeCalls));
  await page.screenshot({ path: path.join(SHOTS, '13-review-done.png') });

  await page.click('button:has-text("返回生词本")');
  await page.waitForSelector('.note-card');
  await page.waitForTimeout(300);
  const after = await page.locator('.lib-head .tag').first().textContent();
  check('after the pass nothing is left due', /今日到期 0/.test(after || ''), after || '');
  const disabled = await page.locator('.lib-head button.btn.primary').isDisabled();
  check('the review button is disabled when nothing is due', disabled === true);

  /* 4. a miss is scheduled ten minutes out ------------------------------------ */
  await page.evaluate(() => {
    window.__state.items[0].dueAt = new Date(Date.now() - 60000).toISOString();
  });
  await page.reload();
  await page.waitForSelector('.note-card');
  await page.click('.lib-head button.btn.primary');
  await page.waitForSelector('.review-card');
  await page.click('.review-primary');
  await page.click('button:has-text("不记得")');
  await page.waitForTimeout(400);
  const missHint = await page.locator('.review-receipt').first().textContent();
  check('a miss says when it comes back', /不记得，10 分钟后再看/.test(missHint || ''), missHint || '');
  const state = await page.evaluate(() => window.__graded);
  check('the miss went through the scheduler', state[state.length - 1].known === false, JSON.stringify(state));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await browser.close();
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
