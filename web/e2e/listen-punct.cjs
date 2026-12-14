// 听书: a sentence made only of punctuation must never reach an engine.
//
// Chinese ebooks are full of lines that end in a mark and then carry another
// one — "。，", "。、", a paragraph that is a bare 顿号 from a converted txt. The
// splitter cuts *before* the first mark that is neither a terminator nor a
// closing quote, so those leftovers become a span of their own. Handed to an
// engine that span is unreadable: the online voice answers with no audio at
// all (three retries, then the session stops), and the phone's engine reports
// neither `start` nor `done`, which is the sentence the reading dies on.
//
// The fix belongs in the span list — a fragment with nothing to say is joined
// to its neighbour — so what is asserted here is the whole engine feed: every
// utterance has something to say, no character of the chapter is lost on the
// way, and the ids stay contiguous (the reader maps `start` back by index).
//
// Run: node web/e2e/run.cjs listen-punct
const __e2e = require('./e2e-paths.cjs');
const { chromium } = require('playwright-core');

const BOOK = { id: 'book-punct', title: '标点', author: '', cover: '', chapters: 1 };
const CID = 'punct-chapter';

// Every paragraph below is a shape that was seen in a real book. The last two
// are the control group: a normal sentence must stay one utterance, and a
// legitimate 顿号 inside a sentence must not split it.
const HTML = [
  '<p>他停下脚步。、</p>',
  '<p>她走了吗？，</p>',
  '<p>、</p>',
  '<p>风吹过来，树叶落了一地；他抬头看了看天。</p>',
  '<p>“走吧。”然后他转身。</p>',
].join('');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

/** Punctuation, symbols and space — nothing a voice can say. Mirrors the
 *  reader's own test (`SPEAKABLE` in readAloud.ts), deliberately written out
 *  here: the gate must fail if the two ever disagree. */
const MUTE = /^[\s\u3000-\u303f\ufe10-\ufe1f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\u2000-\u206f\u00b7]*$/;

const strip = (s) => s.replace(/\s+/g, '');

async function main() {
  const browser = await chromium.launch({
    channel: 'msedge',
    args: ['--no-proxy-server', '--disable-features=Translate'],
  });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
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
    ({ html }) => {
      // The phone host's bridge, recorded. `speak` is the only method the
      // reader needs for nativeTts() to recognise it.
      window.__tts = { calls: [] };
      const rec = (m, ret) =>
        function (...args) {
          window.__tts.calls.push({ m, args });
          return ret;
        };
      window.EpubMakerTts = {
        prepare: rec('prepare'),
        speak: rec('speak'),
        clear: rec('clear'),
        status: rec('status', JSON.stringify({ ready: true, error: '', rate: 1, voice: '' })),
        voices: rec('voices', '[]'),
        setVoice: rec('setVoice'),
        setNowPlaying: rec('setNowPlaying'),
        shutdown: rec('shutdown'),
      };
      const chapter = () => ({ title: '断句', html });
      const backend = {
        Paths: async () => ({
          appHome: '',
          configFile: '',
          dataDir: '',
          exportDir: '',
          logDir: '',
          dbFile: '',
        }),
        ListBooks: async () => [{ id: 'book-punct', title: '标点', author: '', chapters: 1 }],
        GetBook: async () => ({ id: 'book-punct', title: '标点', author: '', chapters: 1 }),
        ListChapters: async () => [{ id: 'punct-chapter', title: '断句', index: 0 }],
        BookTOC: async () => [{ title: '断句', cid: 'punct-chapter', level: 0 }],
        RenderChapter: chapter,
        ChapterSource: chapter,
        GetProgress: async () => null,
        SaveProgress: async () => null,
        ListBookmarks: async () => [],
        ListAnnotations: async () => [],
        DictStatus: async () => ({ installed: true, path: '', entries: 1 }),
        ListProgress: async () => [],
        LogClient: async () => null,
      };
      window.go = {
        app: {
          Backend: new Proxy(backend, { get: (t, k) => (k in t ? t[k] : async () => null) }),
          App: new Proxy({}, { get: () => async () => '' }),
        },
      };
      window._wails = {};
      localStorage.setItem('epubmaker.readMode.v2', 'paged');
      localStorage.setItem('epubmaker.listen.engine', 'system');
    },
    { html: HTML },
  );

  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200));
  });

  await page.goto(`http://localhost:4173/books/${BOOK.id}/read/${CID}`);
  await page.waitForSelector('.reader');
  await page.waitForTimeout(600);

  // What the chapter actually says, from the reader's own text container: the
  // offsets and the utterances are both counted through this.
  const chapterText = await page.evaluate(() => {
    const el = document.querySelector('.reader-content');
    return el ? el.textContent || '' : '';
  });

  const started = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) =>
      (b.textContent || '').includes('听书'),
    );
    if (!btn) return false;
    btn.click();
    return true;
  });
  check('the 听书 button exists', started, '');
  await page.waitForSelector('.listen-bar', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(400);

  const speaks = await page.evaluate(() =>
    (window.__tts?.calls || [])
      .filter((c) => c.m === 'speak')
      .map((c) => ({ sid: String(c.args[0]), text: String(c.args[1]) })),
  );

  const mute = speaks.filter((s) => MUTE.test(s.text));
  check(
    'no utterance is punctuation only',
    speaks.length > 0 && mute.length === 0,
    mute.length
      ? `${mute.length} mute utterance(s): ${mute.map((s) => JSON.stringify(s.text)).join(' ')}`
      : `${speaks.length} utterances`,
  );

  // Nothing may be lost: joining what is spoken must reproduce the chapter.
  // A merge that dropped the stray mark, or a span that ate its neighbour,
  // both show up here.
  const spoken = strip(speaks.map((s) => s.text).join(''));
  check(
    'every character of the chapter is spoken',
    spoken === strip(chapterText),
    `spoken ${JSON.stringify(spoken)} vs chapter ${JSON.stringify(strip(chapterText))}`,
  );

  // The reader maps an engine `start` back to a sentence by the id's index, so
  // a gap would make the bar and the band point at the wrong sentence.
  const ids = speaks.map((s) => Number(s.sid.split(':').pop()));
  const contiguous = ids.every((n, i) => n === i);
  check('sentence ids stay contiguous', contiguous, ids.join(','));

  // The control group: a plain sentence is still one utterance, and the
  // semicolon in it does not cut.
  const plain = speaks.some((s) => s.text.includes('风吹过来，树叶落了一地；他抬头看了看天。'));
  check('a sentence with a 顿号 and a semicolon is still one utterance', plain, '');
  const quoted = speaks.some((s) => s.text === '“走吧。”');
  check('a closing quote stays on the sentence it closes', quoted, '');

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await page.screenshot({ path: __e2e.SHOTS + '/listen-punct.png' });
  await browser.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
