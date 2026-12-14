// Writing a note at the moment of highlighting.
//
// The claim being tested: 批注 in the selection toolbar marks the range and
// opens its note field in one press, with the cursor already in the field and
// the marked sentence echoed back into the popover — so a thought is written
// while the sentence is still on screen, instead of marking now and coming back
// later to a page whose reason has been forgotten. What is ruled out:
//   - the press marking the page but leaving the reader to hunt for the popover;
//   - a note written into a field the phone's keyboard has pushed off-screen,
//     with no memory of which sentence it is about;
//   - opening an EXISTING mark raising the keyboard, which is an interruption
//     when the reader only wanted to change its colour;
//   - 批注 quietly using yellow on a page being marked in green;
//   - offering 批注 in scroll mode, where highlights are not painted at all.
//
// Run: node web/e2e/run.cjs annotate-note
const fs = require('fs');
const path = require('path');
const __e2e = require('./e2e-paths.cjs');
const __dir = __e2e.DIR, __fx = __e2e.FIXTURES, __sh = __e2e.SHOTS, __tmp = __e2e.TMP, __data = __e2e.DATA;
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:4173';
const XHTML = fs.readFileSync(__data + '/ch1.xhtml', 'utf8');
const BODY = XHTML.slice(XHTML.indexOf('<body>') + 6, XHTML.indexOf('</body>')).trim();
const HTML = Array.from({ length: 4 }, () => BODY).join('\n');

function mock(fx) {
  const anns = fx.annotations.slice();
  const calls = { add: [], upd: [] };
  let seq = 0;
  window.__an = { anns, calls };
  const backend = {
    RenderChapter: async () => ({ title: 'Chapter 1', html: fx.html }),
    ChapterSource: async () => ({ title: 'Chapter 1', html: fx.html }),
    GetBook: async () => fx.book,
    ListBooks: async () => [fx.book],
    ListChapters: async () => fx.chapters,
    BookTOC: async () => fx.toc,
    GetProgress: async () => null,
    SaveProgress: async () => null,
    ListBookmarks: async () => [],
    ListAnnotations: async () => anns.slice(),
    AddAnnotation: async (_b, cid, start, end, page, text, color, note) => {
      calls.add.push({ start, end, text, color, note });
      const a = {
        id: 'a' + ++seq,
        bookId: 'b1',
        chapterId: cid,
        startOffset: start,
        endOffset: end,
        pageIndex: page,
        text,
        color,
        note,
        createdAt: '',
      };
      anns.push(a);
      return a;
    },
    UpdateAnnotation: async (id, color, note) => {
      calls.upd.push({ id, color, note });
      const i = anns.findIndex((x) => x.id === id);
      anns[i] = { ...anns[i], color, note };
      return anns[i];
    },
    DeleteAnnotation: async (id) => {
      const i = anns.findIndex((x) => x.id === id);
      if (i >= 0) anns.splice(i, 1);
      return true;
    },
    DictStatus: async () => ({ installed: true, path: '', entries: 770000 }),
  };
  window.go = {
    app: {
      Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
      App: new Proxy({}, { get: () => async () => '' }),
    },
  };
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const BOOK = {
  id: 'b1',
  title: 'Lessons in Chemistry',
  author: 'Bonnie Garmus',
  language: 'en',
  publisher: '',
  description: '',
  identifier: '',
  coverHref: null,
  coverUrl: null,
  thumbUrl: null,
  sourceName: null,
  chapterCount: 1,
  tags: [],
  deletedAt: null,
  createdAt: '',
  updatedAt: '',
};
const CHAPTERS = [
  { id: 'c1', bookId: 'b1', index: 0, title: 'Chapter 1', href: 'c1.xhtml', updatedAt: '' },
];
const FX = {
  html: HTML,
  book: BOOK,
  chapters: CHAPTERS,
  toc: [{ href: 'c1.xhtml', title: 'Chapter 1' }],
  annotations: [],
};

// Selects `len` characters of a paragraph, starting `at` characters into the
// first text node long enough to hold them — the same range a drag produces,
// since the reader listens to the selection rather than to the gesture.
const pick = (at, len) => `(() => {
  const root = document.querySelector('.reader-content');
  // What a long-press does before the selection exists: the paged content is
  // user-select:none, and a programmatic range inside it reads as empty text
  // until the flag is on. On a phone this is the reader's own doing; the test
  // has to do it because it is not using a finger.
  root.classList.add('allow-sel');
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = null;
  let n;
  while ((n = walker.nextNode())) {
    if (n.textContent.trim().length > ${at + len + 10}) {
      node = n;
      break;
    }
  }
  if (!node) return null;
  const r = document.createRange();
  r.setStart(node, ${at});
  r.setEnd(node, ${at + len});
  const s = window.getSelection();
  s.removeAllRanges();
  s.addRange(r);
  document.dispatchEvent(new Event('selectionchange'));
  return s.toString();
})()`;

const STATE = `(() => {
  const q = (s) => document.querySelector(s);
  const pop = q('.ann-popover');
  const note = q('.ann-note');
  return {
    toolbar: q('.sel-toolbar') ? q('.sel-toolbar').textContent.trim() : null,
    labels: q('.sel-toolbar')
      ? [...q('.sel-toolbar').children].map((b) => b.className.split(' ')[0])
      : [],
    marks: document.querySelectorAll('mark.hl').length,
    popover: !!pop,
    popLabel: pop ? pop.querySelector('.ann-quote')?.textContent || '' : null,
    noteValue: note ? note.value : null,
    focused: note ? document.activeElement === note : false,
    activeEl: document.activeElement
      ? document.activeElement.tagName + '.' + (document.activeElement.className || '')
      : 'none',
    toolbarCount: document.querySelectorAll('.sel-toolbar').length,
    selText: (window.getSelection()?.toString() || '').slice(0, 24),
    anns: window.__an.anns.map((a) => ({ id: a.id, color: a.color, note: a.note })),
    calls: { add: window.__an.calls.add, upd: window.__an.calls.upd },
    popInView: pop
      ? (() => {
          const r = pop.getBoundingClientRect();
          return r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1;
        })()
      : null,
  };
})()`;

const state = (p) => p.evaluate(STATE);

async function openReader(browser, opts) {
  const ctx = await browser.newContext(opts);
  const p = await ctx.newPage();
  await p.addInitScript(mock, FX);
  if (opts.readMode) {
    await p.addInitScript(
      (m) => localStorage.setItem('epubmaker.readMode.v2', m),
      opts.readMode,
    );
  }
  await p.goto(`${BASE}/books/b1/read`, { waitUntil: 'networkidle' });
  await p.waitForSelector('.reader-content p');
  await p.waitForTimeout(300);
  return p;
}

const DESKTOP = { viewport: { width: 1280, height: 860 } };
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };

async function main() {
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });

  /* ---------- 1. 批注 marks the range and hands over the note field ---------- */
  const p = await openReader(browser, DESKTOP);
  const picked = await p.evaluate(pick(0, 34));
  await p.waitForTimeout(250);
  let s = await state(p);
  check('the selection toolbar offers 批注', s.toolbar && s.toolbar.includes('批注'), s.toolbar);
  check(
    'and offers it before the colours',
    s.labels.indexOf('sel-note') >= 0 && s.labels.indexOf('sel-note') < s.labels.indexOf('swatch'),
    s.labels.join(','),
  );

  await p.locator('.sel-toolbar .sel-note').click();
  await p.waitForTimeout(350);
  s = await state(p);
  check('one press marks the page', s.marks === 1 && s.anns.length === 1, `${s.marks} mark(s)`);
  check(
    'the highlight is stored with an empty note, not a guessed one',
    s.calls.add.length === 1 && s.calls.add[0].note === '' && s.calls.add[0].color === 'yellow',
    JSON.stringify(s.calls.add),
  );
  check('and the note field is already open', s.popover && s.noteValue === '', String(s.popover));
  check('with the cursor in it', s.focused, `active=${s.activeEl}`);
  check(
    'the popover echoes the marked sentence back',
    (s.popLabel || '').slice(0, 12) === picked.slice(0, 12),
    JSON.stringify(s.popLabel),
  );
  check('and the popover is fully on screen', s.popInView === true, String(s.popInView));

  /* ---------- 2. saving writes the note onto that highlight ---------- */
  await p.locator('.ann-note').fill('她把量杯当成了观众');
  await p.locator('.ann-pop-actions .btn', { hasText: '保存' }).click();
  await p.waitForTimeout(350);
  s = await state(p);
  check(
    'saving stores the note on the mark just made',
    s.anns.length === 1 && s.anns[0].note === '她把量杯当成了观众',
    JSON.stringify(s.anns),
  );
  check('and closes the popover', !s.popover, String(s.popover));

  /* ---------- 3. opening an existing mark does not raise the keyboard ---------- */
  const mark = p.locator('mark.hl').first();
  const box = await mark.boundingBox();
  await p.mouse.click(box.x + 4, box.y + box.height / 2);
  await p.waitForTimeout(350);
  s = await state(p);
  check('tapping a mark reopens it', s.popover, String(s.popover));
  check('with the note it was saved with', s.noteValue === '她把量杯当成了观众', s.noteValue);
  check(
    'but does not put the cursor in the field',
    s.focused === false,
    String(s.focused),
  );
  await p.keyboard.press('Escape');
  await p.waitForTimeout(250);

  /* ---------- 4. 批注 keeps the colour the reader has been using ---------- */
  await p.evaluate(pick(60, 30));
  await p.waitForTimeout(250);
  await p.locator('.sel-toolbar .swatch.sw-green').click();
  await p.waitForTimeout(300);
  await p.evaluate(pick(120, 30));
  await p.waitForTimeout(250);
  await p.locator('.sel-toolbar .sel-note').click();
  await p.waitForTimeout(350);
  s = await state(p);
  const last = s.calls.add[s.calls.add.length - 1];
  check(
    'the next 批注 uses the colour last marked with',
    last && last.color === 'green',
    JSON.stringify(last),
  );
  check('so the page carries three marks, not one restyled', s.marks === 3, `${s.marks} mark(s)`);

  /* ---------- 5. a note can be written with no words at all ---------- */
  await p.locator('.ann-pop-actions .btn', { hasText: '保存' }).click();
  await p.waitForTimeout(300);
  s = await state(p);
  check(
    'saving an empty note leaves a plain highlight, not an error',
    s.anns.length === 3 && s.anns[2].note === '' && !s.popover,
    JSON.stringify(s.anns),
  );

  /* ---------- 6. scroll mode offers no 批注: nothing to hang it on ---------- */
  const scroll = await openReader(browser, { ...DESKTOP, readMode: 'scroll' });
  await scroll.evaluate(pick(0, 34));
  await scroll.waitForTimeout(300);
  const sc = await state(scroll);
  check(
    'scroll mode offers no 批注 and no colours',
    sc.toolbar === null || !/批注/.test(sc.toolbar),
    sc.toolbar,
  );

  /* ---------- 7. on a phone the press is the whole gesture ---------- */
  const phone = await openReader(browser, PHONE);
  await phone.evaluate(pick(0, 34));
  await phone.waitForTimeout(300);
  // Measured before the press: 批注 closes the selection toolbar.
  const bar = await phone.evaluate(() => {
    const t = document.querySelector('.sel-toolbar');
    const r = t.getBoundingClientRect();
    const kids = [...t.children].map((c) => {
      const k = c.getBoundingClientRect();
      return { l: Math.round(k.left), r: Math.round(k.right) };
    });
    return { l: r.left, r: r.right, vw: innerWidth, kids };
  });
  check(
    'the six-control toolbar still fits a 390px screen',
    bar.l >= -1 && bar.r <= bar.vw + 1 && bar.kids.every((k) => k.l >= -1 && k.r <= bar.vw + 1),
    `${Math.round(bar.l)}..${Math.round(bar.r)} of ${bar.vw}`,
  );

  await phone.locator('.sel-toolbar .sel-note').click();
  await phone.waitForTimeout(400);
  s = await state(phone);
  check('a phone press marks the page too', s.marks === 1, `${s.marks} mark(s)`);
  check('and the keyboard is raised for the note', s.focused, `active=${s.activeEl}`);
  check('with the field still visible above it', s.popInView === true, String(s.popInView));
  await phone.screenshot({ path: __sh + '/annotate-note-phone.png' });

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await browser.close();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
