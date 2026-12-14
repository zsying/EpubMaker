// 听书: turning a chapter into speakable sentences, and the players that read
// them aloud.
//
// Two things live here because they are the same problem seen from both ends:
// what to say (spans with character offsets, so the reader can highlight and
// page to them) and how to say it (native engine, Web Speech, or the online
// neural voice). Everything above this file is engine-agnostic — the reader
// only ever pushes a sentence and listens for `start` / `done` / `idle`.
//
// The offset contract is the reader's: a span's `start`/`end` are positions in
// the chapter's rendered text, exactly what annotations and progress already
// use. Nothing here invents a second coordinate system.
import { chapterHost } from './sentence';

export type Span = { start: number; end: number; text: string };

/* ------------------------------- sentence ids ------------------------------ */

/** A sentence's id on the wire is `<chapter>:<index>`.
 *
 * A bare index is enough while the engine queue only ever holds one chapter,
 * and it stops being enough the moment the queue spans a boundary: the phone's
 * engine reads on with the screen off (that is the point of queueing a whole
 * chapter there), so by the time the page hears from it again the id may name a
 * chapter that is not the one on screen. Without the chapter in the id the page
 * cannot tell "sentence 4 of this chapter" from "sentence 4 of the next one",
 * and the two failure modes are both silent: the page stays on the old chapter
 * while the voice reads the new one, or the highlight lands on a different
 * sentence that happens to share the number.
 *
 * `lastIndexOf` on both ends: chapter ids are opaque strings and are allowed to
 * contain a colon, an index is not. */
export function spanSid(cid: string, index: number): string {
  return `${cid}:${index}`;
}

/** The inverse, or null for an id that cannot be one of ours. */
export function parseSid(sid: string): { cid: string; index: number } | null {
  if (!sid) return null;
  const at = sid.lastIndexOf(':');
  if (at <= 0 || at === sid.length - 1) return null;
  const cid = sid.slice(0, at);
  const index = Number(sid.slice(at + 1));
  if (!cid || !Number.isFinite(index) || index < 0 || !Number.isInteger(index)) return null;
  return { cid, index };
}

/* ------------------------------ sentence split ----------------------------- */

const BLOCK = new Set([
  'P',
  'DIV',
  'LI',
  'UL',
  'OL',
  'DL',
  'DT',
  'DD',
  'BLOCKQUOTE',
  'SECTION',
  'ARTICLE',
  'HEADER',
  'FOOTER',
  'ASIDE',
  'NAV',
  'MAIN',
  'FIGURE',
  'FIGCAPTION',
  'PRE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'TD',
  'TH',
  'TR',
  'TABLE',
  'BODY',
]);

/** Sentence-final marks. Nothing else ends a span. A semicolon, an ellipsis,
 * an em dash or a closing book-title mark all sit *inside* a sentence, and
 * cutting there is heard as a pause mid-thought — on the online voice it also
 * costs an extra request, so the seam becomes a real gap. */
const TERM = /[。！？!?]/;
/** Marks that may follow a terminator and still belong to that sentence:
 * closing quotes and brackets. Never an opening one, and never 》〉 — a book
 * title closes inside a sentence far more often than at the end of one. */
const CLOSER = /["'”’）)」』】〕]/;
/** Where an over-long span may be cut, best pause first. Same set the reader
 * hears as a beat: clause punctuation, ellipsis, em dash. */
const SOFT = /[，、,:：；;…—]/;

/** A character a voice can actually say. A span without one is a leftover —
 * see `mergeMuteSpans`. */
const SPEAKABLE = /[\p{L}\p{N}]/u;

/** Longest text handed to a single utterance. Cloud voices bill and stall by
 * length; the system engine's prosody also drifts on very long input, and a
 * 100-character cap is roughly one comfortable breath. */
const MAX_SPAN = 110;

function nearestBlock(node: Node, root: Element): Element | null {
  let el = node.parentElement;
  while (el && el !== root) {
    if (BLOCK.has(el.tagName)) return el;
    el = el.parentElement;
  }
  return null;
}

/** Pushes `raw` (starting at `start`) with surrounding whitespace trimmed, so
 * offsets stay exact while the spoken text has no leading spaces. */
function pushTrimmed(out: Span[], start: number, raw: string) {
  const lead = raw.length - raw.trimStart().length;
  const body = raw.trim();
  if (!body) return;
  out.push({ start: start + lead, end: start + lead + body.length, text: body });
}

/** Splits an over-long sentence at a comma near the cap, then recurses on the
 * remainder. Headings and run-on paragraphs otherwise come out as 400-character
 * blocks the engine reads in one flat breath. */
function pushSegment(out: Span[], start: number, raw: string) {
  let s = start;
  let t = raw;
  while (t.length > MAX_SPAN) {
    let at = -1;
    const floor = Math.floor(MAX_SPAN * 0.45);
    for (let i = Math.min(MAX_SPAN, t.length - 1); i >= floor; i--) {
      if (SOFT.test(t[i])) {
        at = i + 1;
        break;
      }
    }
    if (at < 0) {
      const sp = t.lastIndexOf(' ', MAX_SPAN);
      at = sp > floor ? sp : MAX_SPAN;
    }
    const head = t.slice(0, at);
    pushTrimmed(out, s, head);
    s += at;
    t = t.slice(at);
  }
  pushTrimmed(out, s, t);
}

/**
 * Joins spans that hold nothing a voice can say to the sentence beside them.
 *
 * The splitter cuts *before* the first character after a terminator that is
 * neither a terminator nor a closing quote, so a line ending in two marks —
 * "他停下脚步。、", a paragraph that is a bare 顿号 from a txt-converted book —
 * leaves the second mark behind as a span of its own. That span is unreadable,
 * and both engines fail on it in their own way: the phone's engine reports
 * neither `start` nor `done` (the reading stops there, silently), and the
 * online voice answers with no audio, which the player treats as three failed
 * attempts and then closes the session on.
 *
 * Merged into the sentence before it, the leftover is read as the pause it
 * already was, and no character is dropped on the way — offsets still cover it,
 * so the band and the progress record keep pointing at real text.
 *
 * A mute span at the very start of a chapter has no sentence before it; it
 * waits and joins the first one that comes. A chapter with nothing but marks
 * yields no spans at all, which `startListen` already answers with "这一章没有
 * 可朗读的文字".
 */
function mergeMuteSpans(spans: Span[]): Span[] {
  const out: Span[] = [];
  let lead: Span | null = null;
  for (const s of spans) {
    if (SPEAKABLE.test(s.text)) {
      if (lead) {
        out.push({ start: lead.start, end: s.end, text: lead.text + s.text });
        lead = null;
      } else {
        out.push(s);
      }
      continue;
    }
    const prev = out[out.length - 1];
    if (prev) {
      // Same sentence, one range: the gap between them is whitespace, and the
      // marks belong after the words they follow.
      prev.end = s.end;
      prev.text += s.text;
    } else if (lead) {
      lead.end = s.end;
      lead.text += s.text;
    } else {
      lead = { ...s };
    }
  }
  return out;
}

/**
 * Every sentence of a chapter, in reading order, with chapter-text offsets.
 * Paragraph boundaries always end a sentence: HTML has no sentence concept, and
 * a heading followed by prose must not be read as one breath.
 *
 * Works on a detached copy of the sanitized HTML (the caller passes `safeHtml`),
 * so it never touches the live reading pane — the reader's own offsets stay
 * whatever they were while this runs.
 */
export function chapterSpans(html: string): Span[] {
  const root = chapterHost(html);
  const out: Span[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);

  let offset = 0;
  let prevBlock: Element | null = null;
  let buf = '';
  let bufStart = 0;
  // Set when a sentence terminator has been seen; the sentence ends at the
  // first character after it that is neither a terminator nor a closing mark,
  // so quotes and brackets stay attached to the sentence they close.
  let sawTerm = false;

  const cut = () => {
    if (buf) pushSegment(out, bufStart, buf);
    buf = '';
    sawTerm = false;
  };

  let node: Node | null;
  while ((node = walker.nextNode())) {
    const text = node.textContent || '';
    if (!text) continue;
    const block = nearestBlock(node, root);
    if (prevBlock !== null && block !== prevBlock) cut();
    prevBlock = block;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\n' || ch === '\r') {
        cut();
        continue;
      }
      // The cut happens *before* the new character: "他说：「走吧。」然后…"
      // ends at 」 and the next span starts at 然.
      if (sawTerm && !TERM.test(ch) && !CLOSER.test(ch)) cut();
      if (!buf) bufStart = offset + i;
      buf += ch;
      if (TERM.test(ch)) sawTerm = true;
    }
    offset += text.length;
  }
  cut();
  return mergeMuteSpans(out);
}

/** Index of the span containing `offset` — the sentence being read when the
 * reader presses 听 at this position. Falls back to the first span that starts
 * after it (a position in whitespace between sentences). */
export function spanIndexAt(spans: Span[], offset: number): number {
  if (spans.length === 0) return 0;
  let lo = 0;
  let hi = spans.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].end <= offset) lo = mid + 1;
    else if (spans[mid].start > offset) hi = mid - 1;
    else {
      found = mid;
      break;
    }
  }
  if (found >= 0) return found;
  return Math.min(lo, spans.length - 1);
}

/* --------------------------------- engines -------------------------------- */

export type TtsEvent = {
  type: 'ready' | 'start' | 'done' | 'error' | 'idle';
  sid?: string;
  code?: string;
};

export type TtsEngine = 'system' | 'online';

type Sink = (e: TtsEvent) => void;
let sink: Sink | null = null;

/** One global callback fed by every engine; the reader registers it on mount. */
export function setTtsSink(fn: Sink | null) {
  sink = fn;
  const w = window as unknown as { __epubTts?: (e: TtsEvent) => void };
  if (fn) {
    w.__epubTts = (e) => sink?.(e);
  } else {
    // The Android bridge holds this name: leaving a dead closure behind keeps
    // the module (and everything the reader closed over) reachable.
    delete w.__epubTts;
  }
}

/* ---------------------------------- logging ---------------------------------
   The reader wants a trail it can look at after a week of real listening, not a
   measurement session. The engines are the only place that knows how long the
   network took and how much silence there was between sentences, so they report
   it here; where it goes (the on-device log) is the reader's business. */

export type TtsLogLevel = 'debug' | 'info' | 'warn';
export type TtsLogFn = (level: TtsLogLevel, msg: string, detail: string) => void;
let ttsLog: TtsLogFn | null = null;

export function setTtsLogger(fn: TtsLogFn | null) {
  ttsLog = fn;
}

function log(level: TtsLogLevel, msg: string, detail = '') {
  ttsLog?.(level, msg, detail);
}

/** Sentences between summary lines. One line per sentence would bury every
 * other category in a 300-entry ring buffer within ten minutes of listening;
 * the average and the worst case are what a tuning decision needs anyway. */
const LOG_EVERY = 20;
/** A fetch slower than this is worth its own line. */
const SLOW_FETCH_MS = 1500;
/** Silence between two sentences that is long enough to be heard as a stall. */
const SLOW_GAP_MS = 600;

/* ------------------------------ stall diagnostics --------------------------
   `record()` runs *after* `play()` returns, so everything between "pushed" and
   "finished" used to be a blind spot: a hung fetch and a hung `<audio>` both
   left the log with nothing in it, and they need completely different repairs
   (win the audio focus back / rebuild the element). The watchers below only
   *look* — nothing here settles, rejects or retries anything, so a stalled
   sentence stays stalled. What changes is that the next occurrence says which
   await it was.

   The first sample is deliberately late: a 110-character sentence legitimately
   takes twenty seconds to say, and a line for every long sentence would bury
   the one that matters. A sample is a warning only when nothing is moving —
   a slow sentence is not a stuck one. */
const PLAY_WATCH_MS = 15000;
const PLAY_SAMPLE_MS = 10000;
const PLAY_SAMPLES_MAX = 12;
const FETCH_WATCH_MS = 10000;
const FETCH_SAMPLE_MS = 20000;
const FETCH_SAMPLES_MAX = 6;

/** Media events worth keeping: each is a state change the element made on its
 * own, and a wedged element's last event is usually the whole story. */
const WATCHED_EVENTS = [
  'playing',
  'pause',
  'waiting',
  'stalled',
  'suspend',
  'emptied',
  'abort',
  'canplay',
  'loadedmetadata',
  'error',
];

/** Samples a pending operation until it is stopped, then forgets it. Returns
 * the stop function; the caller wires it to both outcomes.
 *
 * Never throws into the caller and never touches the operation itself: a
 * diagnostic line must not be the reason the reading stops. */
function watchPending(
  msg: string,
  first: number,
  every: number,
  max: number,
  sample: (n: number) => { detail: string; stuck: boolean },
): () => void {
  let stopped = false;
  let n = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number) => {
    timer = setTimeout(() => {
      if (stopped) return;
      n += 1;
      let s: { detail: string; stuck: boolean };
      try {
        s = sample(n);
      } catch (e) {
        s = { detail: `第 ${n} 次采样失败 ${String(e)}`, stuck: true };
      }
      try {
        log(s.stuck ? 'warn' : 'debug', msg, s.detail);
      } catch {
        /* where the log goes is the reader's business; never let it break playback */
      }
      if (n < max) arm(every);
    }, ms);
  };
  arm(first);
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}

/** The Android bridge, or null in a desktop / browser host. */
export function nativeTts(): {
  prepare(): void;
  speak(sid: string, text: string, rate: number): void;
  clear(): void;
  status(): string;
  voices(): string;
  setVoice(name: string): void;
  /** Optional: the notification/session surface, absent on older bridges. */
  setNowPlaying?(json: string): void;
  /** Optional: the bridge keeps its own queue and cursor, so pausing does not
   *  have to throw that queue away. Absent on older bridges, where the reader
   *  falls back to clearing and re-pushing. */
  pause?(): void;
  /** False when the bridge has no queue left to continue from. */
  resume?(): boolean;
} | null {
  const w = window as unknown as {
    EpubMakerTts?: { speak?: unknown };
  };
  const t = w.EpubMakerTts;
  return t && typeof t.speak === 'function' ? (t as ReturnType<typeof nativeTts>) : null;
}

/* ------------------------- the phone's media widget ------------------------
   A listening session has two faces: the bar in the app and the media
   notification in the shade. The notification is the reader's when the screen
   is off — it is also the only thing that keeps a stock ROM from treating this
   process as a background app to be trimmed. Both faces show the same three
   facts (what is being read, whether it is playing, which buttons make sense),
   so the reader publishes them here and the host paints them; and the host
   sends back the button that was pressed.

   The contract is deliberately one-way in each direction:
     out  native.setNowPlaying(json)      — chapter, book, playing, canPrev/Next
     in   window.__epubListen(command)    — toggle | prev | next | stop
   Nothing here decides anything: the reader owns the session, this is a wire. */

/** What the notification should show. `active: false` takes the widget away. */
export type NowPlaying = {
  active: boolean;
  playing: boolean;
  /** The chapter being read — the notification's title line. */
  title: string;
  /** The book — the line under it. */
  artist: string;
  canPrev: boolean;
  canNext: boolean;
};

/** A button on the media notification, or on a headset / lock screen. */
export type ListenCommand = 'toggle' | 'prev' | 'next' | 'stop';

/** Tells the host what to paint. A host without the bridge ignores it. */
export function publishNowPlaying(state: NowPlaying) {
  try {
    nativeTts()?.setNowPlaying?.(JSON.stringify(state));
  } catch {
    /* the widget is a mirror, never a dependency */
  }
}

/** Installs the channel the notification's buttons arrive on. */
export function setListenCommandHandler(fn: ((c: ListenCommand) => void) | null) {
  const w = window as unknown as { __epubListen?: (c: string) => void };
  if (fn) {
    w.__epubListen = (c) => fn(c as ListenCommand);
  } else {
    // Same reason as setTtsSink: a dead closure here would keep the reader
    // (and every DOM node it closed over) reachable for the session.
    delete w.__epubListen;
  }
}

/** Whether this host can read aloud at all, and with what. */
export function ttsAvailability(): { system: boolean; web: boolean } {
  const web =
    typeof window !== 'undefined' &&
    typeof window.speechSynthesis !== 'undefined' &&
    // Android's WebView ships the API surface with no voices; asking is the
    // only way to tell, and `getVoices()` is empty there.
    (window.speechSynthesis.getVoices?.().length ?? 0) > 0;
  return { system: !!nativeTts(), web };
}

/** Warm the Android engine up so the first tap does not pay the init cost. */
export function prepareTts(engine: TtsEngine) {
  if (engine === 'system') nativeTts()?.prepare();
}

/** Where the phone's engine is *now*, for a reader that has just come back.
 *
 * A screen-off WebView is frozen (see docs/troubleshooting.md): the `start`
 * events the engine emits during that time never arrive, while the engine keeps
 * reading — its queue lives in Java. So on the way back the only source of
 * truth is the bridge, and this is the question to ask it.
 *
 * `sid` is the id of the sentence sounding now (`null` when there is none) and
 * carries its chapter, so a queue that crossed a boundary while the screen was
 * off is still resolvable. `speaking` is whether there is speech left in the
 * engine; `active` is whether the session itself is still up — a paused one has
 * `speaking: false` but is not over, and the two are answered differently: the
 * first keeps the bar, the second takes it away. */
export function nativeVoicePosition(): {
  sid: string | null;
  speaking: boolean;
  active: boolean;
  paused: boolean;
} | null {
  const bridge = nativeTts();
  if (!bridge) return null;
  let raw = '';
  try {
    raw = bridge.status?.() || '';
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const st = JSON.parse(raw) as {
      sid?: unknown;
      speaking?: unknown;
      active?: unknown;
      paused?: unknown;
    };
    // An empty id is "no sentence sounding"; it is never id 0.
    const id = typeof st.sid === 'string' ? st.sid.trim() : '';
    return {
      sid: id ? id : null,
      speaking: st.speaking === true,
      // Bridges from before the session flags answered without them; `speaking`
      // is then the only evidence there was, so it stands in for `active`.
      active: st.active === undefined ? st.speaking === true : st.active === true,
      paused: st.paused === true,
    };
  } catch {
    return null;
  }
}

/* The Web Speech path — desktop only, and the fallback when the Android bridge
   is missing. It reports the same events so the reader needs no second path. */
let webSpeaking: SpeechSynthesisUtterance | null = null;

export function webSpeak(sid: string, text: string, rate: number): boolean {
  if (typeof window === 'undefined' || !window.speechSynthesis) return false;
  try {
    const u = new SpeechSynthesisUtterance(text);
    const zh = window.speechSynthesis.getVoices().find((v) => /^zh/i.test(v.lang));
    if (zh) u.voice = zh;
    u.lang = zh?.lang || 'zh-CN';
    u.rate = rate;
    u.onstart = () => sink?.({ type: 'start', sid });
    u.onend = () => sink?.({ type: 'done', sid });
    u.onerror = () => sink?.({ type: 'error', sid, code: 'web_speech' });
    webSpeaking = u;
    window.speechSynthesis.speak(u);
    return true;
  } catch {
    return false;
  }
}

export function webStop() {
  webSpeaking = null;
  try {
    window.speechSynthesis?.cancel();
  } catch {
    /* nothing to cancel */
  }
}

/* The online neural voice. A sentence is fetched from Go (base64 mp3), cached
   by content, and played through an <audio> element. Fetching starts the moment
   a sentence is pushed, so the audio is usually ready before the previous one
   ends — that overlap is what makes the reading sound continuous. */
type OnlineFetch = (text: string, voice: string, rate: number) => Promise<string>;

let onlineFetch: OnlineFetch | null = null;

type CachedAudio = { p: Promise<string>; chars: number };
const audioCache = new Map<string, CachedAudio>();
/** Sentences kept. The player prefetches four at a time, so this is several
 * windows deep — enough for a skipped-back sentence to be free, small enough
 * that a 500-chapter book cannot pile up. */
const CACHE_MAX = 24;
/** Characters of base64 kept, about 4 MB. The count cap alone is not a memory
 * bound: one long sentence is a few hundred KB of mp3 as text. */
const CACHE_CHARS = 4 << 20;
let cachedChars = 0;

function audioKey(text: string, voice: string, rate: number) {
  return `${voice}|${rate}|${text}`;
}

/** Bounded by both count and weight, oldest first. Called on insert and again
 * when a payload lands and its real size becomes known. */
function trimAudioCache() {
  for (const [k, v] of audioCache) {
    if (audioCache.size <= CACHE_MAX && cachedChars <= CACHE_CHARS) break;
    audioCache.delete(k);
    cachedChars -= v.chars;
  }
  if (cachedChars < 0) cachedChars = 0;
}

export function setOnlineFetcher(fn: OnlineFetch | null) {
  onlineFetch = fn;
  // A closed session's audio is dead weight — and on a phone it is megabytes.
  if (!fn) {
    audioCache.clear();
    cachedChars = 0;
  }
}

function fetchAudio(text: string, voice: string, rate: number): Promise<string> {
  const key = audioKey(text, voice, rate);
  const hit = audioCache.get(key);
  if (hit) return hit.p;
  if (!onlineFetch) return Promise.reject(new Error('no fetcher'));
  const t0 = Date.now();
  const entry: CachedAudio = { p: onlineFetch(text, voice, rate), chars: 0 };
  audioCache.set(key, entry);
  // A request that never answers is the other half of the blind spot: the
  // retry budget only counts rejections, and a promise that never settles is
  // not one. Watched per *request*, not per await, so a prefetch and the pump
  // waiting on the same promise report it once.
  const stopWatch = watchPending(
    '取音未返回',
    FETCH_WATCH_MS,
    FETCH_SAMPLE_MS,
    FETCH_SAMPLES_MAX,
    (n) => ({
      // Any request still open after ten seconds is worth knowing about, slow
      // network or not — the reader is waiting on it either way.
      stuck: true,
      detail:
        `第 ${n} 次采样 · 已 ${Date.now() - t0}ms · ${text.length}字 · ${voice} · 语速 ${rate}` +
        ` · 缓存项 ${audioCache.size}`,
    }),
  );
  entry.p.then(stopWatch, stopWatch);
  entry.p.then(
    (url) => {
      // Weighed once the payload exists: a promise is not what fills the heap.
      if (audioCache.get(key) !== entry) return;
      entry.chars = url.length;
      cachedChars += url.length;
      trimAudioCache();
    },
    () => {
      // A failed sentence must not be remembered as a failure.
      if (audioCache.get(key) === entry) {
        audioCache.delete(key);
        cachedChars -= entry.chars;
      }
    },
  );
  trimAudioCache();
  return entry.p;
}

/** Sequential online player: one <audio> at a time, prefetching ahead. */
export class OnlinePlayer {
  private queue: { sid: string; text: string }[] = [];
  private running = false;
  private stopped = false;
  /** The one element this player ever owns. A data-URL src holds the whole mp3
   * in memory and the element owns a decoder; `new Audio()` per sentence left
   * one behind each time and a long session grew by tens of MB. Re-sourcing
   * one element keeps exactly one decoder alive. */
  private el: HTMLAudioElement | null = null;
  /** Settles the sentence in flight. `stop()` has to call it: pausing an
   * element whose `play()` already resolved leaves the awaited promise pending
   * forever, and that suspended pump frame keeps the player (and its audio)
   * reachable for the rest of the session. */
  private settle: (() => void) | null = null;
  private lastEnd = 0;
  private stat = { n: 0, fetchSum: 0, fetchMax: 0, gapSum: 0, gapN: 0, gapMax: 0 };

  constructor(
    private voice: string,
    private rate: number,
  ) {}

  push(sid: string, text: string) {
    if (this.stopped) return;
    this.queue.push({ sid, text });
    // Prefetch now: the network is the slow part, not the playback.
    void fetchAudio(text, this.voice, this.rate).catch(() => {});
    void this.pump();
  }

  private async pump() {
    if (this.running || this.stopped) return;
    this.running = true;
    // Three failures in a row means the network or the voice is gone, not a
    // single hiccup. Walking the rest of the queue would then emit one error
    // per sentence — a toast storm that fixes nothing, so the player gives up
    // after the third miss and the reader tells the user once.
    //
    // Three, not two, and with a pause between them: the failure this used to
    // hit most often was one reset handshake (see internal/netx), which is gone
    // by the next attempt. Giving up on the second miss turned a two-second
    // network stutter into "the online voice broke".
    let misses = 0;
    while (this.queue.length > 0 && !this.stopped) {
      // Peeked, not shifted: a missed sentence is retried where it stands.
      // Dropping it meant the reader heard the next sentence with a hole in
      // between and was never told which one it lost.
      const item = this.queue[0];
      const hit = audioCache.has(audioKey(item.text, this.voice, this.rate));
      const t0 = Date.now();
      let url: string;
      try {
        url = await fetchAudio(item.text, this.voice, this.rate);
      } catch {
        if (++misses >= 3) {
          this.stop();
          sink?.({ type: 'error', sid: item.sid, code: 'online_failed' });
          break;
        }
        await new Promise((r) => setTimeout(r, 400 * misses));
        continue;
      }
      this.queue.shift();
      const fetchMs = Date.now() - t0;
      misses = 0;
      if (this.stopped) break;
      // Silence the reader actually hears: from the end of the previous
      // sentence to the moment this one can start.
      const gap = this.lastEnd ? Date.now() - this.lastEnd : -1;
      const t1 = Date.now();
      try {
        await this.play(url, item.sid);
      } catch {
        sink?.({ type: 'error', sid: item.sid, code: 'online_playback' });
        continue;
      }
      if (this.stopped) break;
      this.lastEnd = Date.now();
      this.record(item, fetchMs, hit, gap, this.lastEnd - t1);
      sink?.({ type: 'done', sid: item.sid });
    }
    this.running = false;
    if (!this.stopped && this.queue.length === 0) sink?.({ type: 'idle' });
  }

  /** Per-sentence numbers, kept quiet unless something was wrong; a rolling
   * average every LOG_EVERY sentences is what a later tuning pass reads. */
  private record(
    item: { sid: string; text: string },
    fetchMs: number,
    hit: boolean,
    gap: number,
    playMs: number,
  ) {
    const s = this.stat;
    s.n += 1;
    s.fetchSum += fetchMs;
    s.fetchMax = Math.max(s.fetchMax, fetchMs);
    if (gap > 0) {
      s.gapSum += gap;
      s.gapN += 1;
      s.gapMax = Math.max(s.gapMax, gap);
    }
    const tail = `取音 ${Math.round(fetchMs)}ms${hit ? '(缓存)' : ''} 静默 ${Math.max(0, Math.round(gap))}ms 播放 ${Math.round(playMs)}ms`;
    if (fetchMs >= SLOW_FETCH_MS) {
      log('debug', '在线取音偏慢', `句 ${item.sid} ${item.text.length}字 ${tail}`);
    } else if (gap >= SLOW_GAP_MS) {
      log('debug', '句间停顿偏长', `句 ${item.sid} ${item.text.length}字 ${tail}`);
    }
    if (s.n % LOG_EVERY === 0) this.summary();
  }

  private summary() {
    const s = this.stat;
    if (s.n === 0) return;
    log(
      'debug',
      '在线朗读统计',
      `${s.n} 句 · 取音 均 ${Math.round(s.fetchSum / s.n)}ms 最慢 ${Math.round(s.fetchMax)}ms` +
        ` · 静默 均 ${s.gapN ? Math.round(s.gapSum / s.gapN) : 0}ms 最长 ${Math.round(s.gapMax)}ms`,
    );
  }

  private play(url: string, sid: string): Promise<void> {
    if (!this.el) {
      this.el = new Audio();
      this.el.preload = 'auto';
    }
    const a = this.el;
    return new Promise((resolve, reject) => {
      let settled = false;
      // 0 = play() still pending, 1 = resolved, -1 = rejected. This one flag
      // is what the diagnostics exist for: a sentence that never answers has to
      // say whether the promise came back, because "the pipeline never started"
      // and "it started and then went quiet" are different repairs.
      let played = 0;
      let playedAt = 0;
      let lastT = 0;
      let stopWatch: () => void = () => {};
      const t0 = Date.now();
      const events: string[] = [];
      const onEvent = (e: Event) => {
        if (events.length < 16) events.push(`${e.type}@${Date.now() - t0}`);
      };
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        stopWatch();
        // The element is reused for the whole session, so a listener left
        // behind here is one that fires for every later sentence.
        for (const name of WATCHED_EVENTS) a.removeEventListener(name, onEvent);
        this.settle = null;
        a.onended = null;
        a.onerror = null;
        if (err) reject(err);
        else resolve();
      };
      this.settle = () => finish();
      a.onended = () => finish();
      a.onerror = () => finish(new Error('audio'));
      for (const name of WATCHED_EVENTS) a.addEventListener(name, onEvent);
      sink?.({ type: 'start', sid });
      try {
        a.src = url;
        const p = a.play();
        p.then(
          () => {
            played = 1;
            playedAt = Date.now() - t0;
          },
          () => {
            played = -1;
            playedAt = Date.now() - t0;
          },
        );
        p.catch((e) => finish(e instanceof Error ? e : new Error('play')));
        stopWatch = watchPending(
          '播放未结束',
          PLAY_WATCH_MS,
          PLAY_SAMPLE_MS,
          PLAY_SAMPLES_MAX,
          (n) => {
            const t = a.currentTime;
            // Nothing moving is what "stuck" means: the promise is still
            // pending, or the element is paused, errored, or not advancing.
            // A long sentence that keeps advancing is only slow.
            const stuck = played === 0 || a.paused || !!a.error || !(t > lastT);
            lastT = t;
            const state =
              played === 0
                ? 'play() 未 settle'
                : played > 0
                  ? `play() 已 resolve@${playedAt}ms`
                  : `play() 已 reject@${playedAt}ms`;
            const err = a.error ? ` · error=${a.error.code}` : '';
            const dur = Number.isFinite(a.duration) ? `${a.duration.toFixed(2)}s` : '未知';
            return {
              stuck,
              detail:
                `句 ${sid} · 第 ${n} 次采样 · 已 ${Date.now() - t0}ms · ${state}` +
                ` · paused=${a.paused} ended=${a.ended} · t=${t.toFixed(2)}/${dur}` +
                ` · readyState=${a.readyState} networkState=${a.networkState}${err}` +
                ` · src=${url.length}字 · 可见=${document.visibilityState}` +
                ` · 事件[${events.join(',') || '无'}]`,
            };
          },
        );
      } catch (e) {
        // A synchronous throw from play() rejects this promise exactly as it
        // did before; routing it through finish() also takes the watchers with
        // it, instead of leaving them sampling a sentence nobody is waiting on.
        finish(e instanceof Error ? e : new Error('play'));
      }
    });
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.queue = [];
    this.summary();
    this.settle?.();
    this.settle = null;
    const a = this.el;
    if (a) {
      a.pause();
      // Let go of the mp3 behind the data URL. Without this the element holds
      // the last sentence's audio until the player itself is collected.
      a.removeAttribute('src');
      a.load();
    }
  }
}
