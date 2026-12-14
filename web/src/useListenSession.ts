import { useEffect, useRef, useState, type RefObject } from 'react';
import { api, setKeepAwake } from './api';
import type { Chapter } from './api';
import { textNodeAt } from './sentence';
import { toast } from './toast';
import {
  chapterSpans,
  nativeTts,
  nativeVoicePosition,
  OnlinePlayer,
  parseSid,
  prepareTts,
  publishNowPlaying,
  setListenCommandHandler,
  setOnlineFetcher,
  setTtsLogger,
  setTtsSink,
  spanIndexAt,
  spanSid,
  ttsAvailability,
  webSpeak,
  webStop,
  type ListenCommand,
  type NowPlaying,
  type Span,
  type TtsEngine,
  type TtsEvent,
} from './readAloud';
import { keepAwakeEnabled, type AppTheme, type ReadMode } from './readingPrefs';

// 听书 — the session that reads a chapter aloud, one sentence at a time.
//
// It owns a queue position and nothing else about the book: which sentence is
// speaking, which engine is speaking it, whether the page still follows the
// voice. Everything it needs from the reader arrives as an argument — the DOM
// to measure, the paged geometry to turn, the neighbour to read into — so a
// change here cannot quietly reach into a chapter, and a change to a chapter
// cannot quietly re-time the voice.
//
// The two directions are deliberately asymmetric. The reader CALLS into this
// hook (start, stop, jump, and the two follow switches the gesture needs). This
// hook calls back out through `openChapter` and `setPageIndex` only: it moves
// the page, it does not lay one out — the same line ADR-45 drew for the gesture.
//
// Why it is not in Reader.tsx: 615 lines of queue management, three engines,
// a media notification and a settings sheet sat between the chapter loader and
// the page turn, and every one of the twelve effects below had to be judged
// against two thousand lines of reading logic. ADR-46 split out the code that
// never touches the book; this is the first part that does touch it, and pays
// for the move with an explicit interface (ADR-47).

/** How many sentences may be queued ahead of the one being spoken. Four is
 * roughly 15-25 seconds of speech: enough to cover a slow network fetch of the
 * online voice, short enough that skipping forward feels immediate. */
const LISTEN_WINDOW = 4;

/** Writing the reading position is cheap but not free: one row, one connection
 *  (`SetMaxOpenConns(1)`), and a session advances every few seconds. Ten
 *  sentences is roughly a minute of listening and about a page of text, so the
 *  worst case a crash can lose is what one screen already covered. A pause, an
 *  exit and a chapter change always write immediately. */
const PROGRESS_SENTENCES = 10;
const PROGRESS_MS = 15_000;

const LISTEN_RATE_KEY = 'epubmaker.listen.rate';
const LISTEN_ENGINE_KEY = 'epubmaker.listen.engine';
const LISTEN_VOICE_KEY = 'epubmaker.listen.voice';

/** The rates the bar cycles through. 0.75 for a hard passage, 2 for skimming. */
export const LISTEN_RATES = [0.75, 1, 1.25, 1.5, 2];

/** What the phone's media widget is told when there is no session. Sending it
 * is how the notification is taken down; the host does not guess. */
export const INACTIVE_NOW_PLAYING: NowPlaying = {
  active: false,
  playing: false,
  title: '',
  artist: '',
  canPrev: false,
  canNext: false,
};

/** 听书 goes into the on-device log under its own category, so a week of real
 * listening is a record the reader can scroll back through — the numbers a
 * tuning decision needs (how slow a fetch was, how long the silence between
 * sentences) are not guessable after the fact. Fire and forget: a log write
 * must never be a reason for the reading to stutter or fail. */
function ttsLog(level: 'debug' | 'info' | 'warn', msg: string, detail = '') {
  void api.logClient(level, 'tts', msg, detail).catch(() => {});
}

type ListenState = {
  playing: boolean;
  /** Sentence being spoken right now. */
  index: number;
  engine: TtsEngine;
  rate: number;
  voice: string;
};

/** What a chapter open was asked to do. Structurally the reader's `PageIntent`;
 *  declared here so the hook does not import the page it lives beside. */
type OpenIntent = { type: 'first' | 'last' | 'restore'; offset?: number; cid?: string };

/** A box on screen, painted under the sentence being spoken. */
type MarkBox = { left: number; top: number; width: number; height: number };

export type ListenSessionArgs = {
  /** The chapter as rendered — the span list is extracted from it. */
  html: string;
  /** Which chapter `html` is. Sentence ids carry it: the engine's queue can
   *  hold more than one chapter, so a bare index stops being unambiguous the
   *  first time the voice crosses a boundary. */
  chapterId: string;
  /** The chapter after `cid` in reading order, or null at the end of the book. */
  chapterAfter: (cid: string) => Chapter | null;
  /** Rendered, speakable text of a chapter that is not on screen. Used to put
   *  the chapter AFTER this one into the engine's queue before the voice gets
   *  there — without it, a screen-off session stops at the end of a chapter and
   *  nothing is left to notice. */
  loadSpans: (cid: string) => Promise<Span[] | null>;
  /** Where the voice is, in the same offset the reading progress uses. The one
   *  record per book follows the voice while a session is reading, not the page
   *  the reader happens to be looking at. */
  onProgress: (cid: string, offset: number, why: string) => void;
  /** The chapter's text container: the band is measured against its nodes. */
  contentRef: RefObject<HTMLDivElement>;
  /** The visible page box: rects outside it belong to another column. */
  stageRef: RefObject<HTMLDivElement>;
  /** The scroll container (scroll mode reveals the sentence inside it). */
  mainRef: RefObject<HTMLDivElement>;
  mode: ReadMode;
  pageIndex: number;
  setPageIndex: (i: number) => void;
  /** Which page a character offset is on, in the current layout. */
  pageIndexForOffset: (offset: number) => number;
  /** Where the current page starts, in character offsets. */
  offsetForPage: (page: number) => number;
  /** Where the scroll viewport starts, in character offsets. */
  offsetAtViewportTop: () => number;
  /** Read into the neighbouring chapter at a boundary. */
  openChapter: (cid: string, intent?: OpenIntent | null) => void;
  next: Chapter | null;
  prev: Chapter | null;
  /** Named in the on-device log, which is how a tuning decision is read back. */
  chapterTitle: string;
  /** Geometry: the band has to be re-measured when any of these reflow the
   *  page under it. */
  fontSize: number;
  fontEpoch: number;
  theme: AppTheme;
};

export function useListenSession(args: ListenSessionArgs) {
  const {
    html,
    chapterId,
    chapterAfter,
    loadSpans,
    onProgress,
    contentRef,
    stageRef,
    mainRef,
    mode,
    pageIndex,
    setPageIndex,
    pageIndexForOffset,
    offsetForPage,
    offsetAtViewportTop,
    openChapter,
    next,
    prev,
    chapterTitle,
    fontSize,
    fontEpoch,
    theme,
  } = args;

  /* ---- the session ---- */
  const [listen, setListen] = useState<ListenState | null>(null);
  // Rectangles of the sentence being spoken, painted by a fixed layer above the
  // page. Never spans injected into the text: the chapter DOM belongs to React.
  const [listenMarks, setListenMarks] = useState<MarkBox[]>([]);
  const [listenSheet, setListenSheet] = useState(false);
  // Whether the page still follows the voice. A manual turn says "I want to
  // look over here": the reading must not drag the page back a second later,
  // which is exactly what it did — every sentence start re-paged, so a swipe
  // looked like it had never happened. The bar keeps the way home.
  const [following, setFollowing] = useState(true);
  const followRef = useRef(true);
  /** When the reader's own code last scrolled the text (following the voice,
   * restoring a position). A scroll inside this window is ours, not a signal
   * that the reader went somewhere else. */
  const autoScrollAtRef = useRef(0);
  const [edgeVoices, setEdgeVoices] = useState<Array<{ name: string; label: string }>>([]);
  // Preferences outlive the session; the session snapshots them when it starts
  // so changing the rate mid-chapter is an explicit action, not a side effect.
  const [listenRate, setListenRate] = useState<number>(() => {
    const v = Number(localStorage.getItem(LISTEN_RATE_KEY));
    return LISTEN_RATES.includes(v) ? v : 1;
  });
  const [listenEngine, setListenEngine] = useState<TtsEngine>(() =>
    localStorage.getItem(LISTEN_ENGINE_KEY) === 'online' ? 'online' : 'system',
  );
  const [listenVoice, setListenVoice] = useState<string>(
    () => localStorage.getItem(LISTEN_VOICE_KEY) || 'zh-CN-XiaoxiaoNeural',
  );
  // The engine calls back from outside React, so the handler is reached through
  // a ref that every render refreshes — the alternative is a closure that
  // speaks from a chapter two pages old.
  const listenRef = useRef<ListenState | null>(null);
  listenRef.current = listen;
  /** The span list of the chapter on screen (the bar's total, the band, the
   *  page the voice asks for). */
  const spansRef = useRef<Span[]>([]);
  /** Every chapter the session has text for, by id. The engine's queue may hold
   *  two chapters, so "sentence 12" is only meaningful together with one. */
  const spansByCid = useRef(new Map<string, Span[]>());
  /** How many sentences of each chapter have been handed to the engine. A
   *  chapter armed ahead is already in the queue; pushing it again on arrival
   *  would read it twice. */
  const pushedByCid = useRef(new Map<string, number>());
  /** Which chapter `html` is, for callbacks that fire outside React. */
  const chapterIdRef = useRef(chapterId);
  /** The chapter whose text is already in the queue behind the current one. */
  const triedArmRef = useRef(new Set<string>());
  /** Set when the voice moved into a chapter that is not on screen yet, so the
   *  html effect knows which sentence to land on instead of the first. */
  const pendingChapterRef = useRef<{ cid: string; index: number } | null>(null);
  /** The last progress write, for the "ten sentences or fifteen seconds" rule. */
  const lastProgressRef = useRef<{ cid: string; offset: number; at: number; n: number } | null>(
    null,
  );
  const progressCbRef = useRef(onProgress);
  progressCbRef.current = onProgress;
  const onlineRef = useRef<OnlinePlayer | null>(null);
  const listenHandlerRef = useRef<(e: TtsEvent) => void>(() => {});
  // Same trick for the notification's buttons: they arrive on a channel the
  // host owns, installed once, and must reach the session as it is *now*.
  const listenCmdRef = useRef<(c: ListenCommand) => void>(() => {});
  /** Same trick again for the return from a frozen WebView (see
   * `resumeFromFrozen`): the listener is registered once, the reconciler has to
   * be the one that knows the page as it is *now*. */
  const frozenRef = useRef<() => void>(() => {});
  /** The last now-playing record handed to the host, as JSON. Publishing is a
   * side effect with a real cost on the phone (a notification rebuild), and the
   * session object is recreated on every sentence — so equality is judged on
   * what the widget actually shows, not on the object identity. */
  const nowPlayingRef = useRef('');

  /** Whether 听书 is holding the screen on right now. Kept in a ref as well as
   * derived from `listen` because the release has to happen on unmount, where
   * the state is already gone. */
  const keepAwakeRef = useRef(false);

  // Screen on while the voice is speaking, off the moment it stops.
  //
  // The phone's own engine can read with the screen off because its queue and
  // its cursor live in the native bridge. Neither engine can keep the *page*
  // awake: a WebView whose screen went off is frozen, and a frozen page never
  // asks for the next sentence nor hands over the next chapter. A device log
  // from 2026-11-17 shows what that looks like from the outside — the online
  // voice, screen off at 07:59, fifteen minutes in which the process wrote not
  // one line, and the reading resuming the second the phone was unlocked.
  //
  // Paused is not "listening": a session the reader parked should let the
  // phone sleep, and the media notification's play button still works from a
  // dark screen (the bridge holds the command, the flag only keeps the glass
  // lit).
  const speaking = listen !== null && listen.playing;
  useEffect(() => {
    const want = speaking && keepAwakeEnabled();
    if (want === keepAwakeRef.current) return;
    keepAwakeRef.current = want;
    setKeepAwake(want);
  }, [speaking]);
  // The reader can leave the page mid-sentence (a back press, a chapter route),
  // and a flag left behind would keep the phone lit in the shelf.
  useEffect(
    () => () => {
      if (!keepAwakeRef.current) return;
      keepAwakeRef.current = false;
      setKeepAwake(false);
    },
    [],
  );

  /* ---- 听书: the session ------------------------------------------------ */

  function listenVoiceLabel(): string {
    return edgeVoices?.find((v) => v.name === listenVoice)?.label || '在线音色';
  }

  /** The reader took the page into their own hands. Reading carries on; the
   * page stops chasing the voice until the reader asks for it back. Without
   * this every sentence start re-paged the reader a second after a swipe, so a
   * manual turn looked like it had been ignored.
   *
   * The band is NOT part of that. It is "where the voice is" — true whether or
   * not the page is following — so turning away only repaints it against the
   * page now on screen, which usually means it comes off (the sentence is not
   * there) and, on turning back, that it comes on again. Clearing it for good
   * is why a reader who paged back to the sentence they were hearing found
   * nothing marked on it. */
  function pauseFollow() {
    if (!listenRef.current || !followRef.current) return;
    followRef.current = false;
    setFollowing(false);
    repaintMarks();
    ttsLog('debug', '手动翻页，暂停跟随', `第 ${(listenRef.current.index || 0) + 1} 句`);
  }

  /** Paints the current sentence's band if it is on the page that is showing,
   *  and takes it away otherwise. `paintListen` already filters the sentence's
   *  line boxes to the visible stage, so a sentence in another column produces
   *  no boxes — the page decides, not a flag. */
  function repaintMarks() {
    const L = listenRef.current;
    const span = L ? spansRef.current[L.index] : null;
    if (!span) {
      setListenMarks([]);
      return;
    }
    paintListen(span);
  }

  /** One reading position for the whole book, written by the session while it
   *  reads. Throttled: see PROGRESS_SENTENCES. */
  function progress(cid: string, offset: number, why: string, force = false) {
    const at = Date.now();
    const prev = lastProgressRef.current;
    const n = prev && prev.cid === cid ? prev.n + 1 : 1;
    const due =
      force ||
      !prev ||
      prev.cid !== cid ||
      (offset !== prev.offset &&
        (offset < prev.offset || n >= PROGRESS_SENTENCES || at - prev.at >= PROGRESS_MS));
    if (!due) {
      // Count against the position that was written, not this one: resetting the
      // counter on every sentence would mean the rule never fires.
      lastProgressRef.current = { cid, offset: prev.offset, at: prev.at, n };
      return;
    }
    lastProgressRef.current = { cid, offset, at, n: 0 };
    progressCbRef.current(cid, offset, why);
  }

  /** Back to where the voice is, and follow it again from here. */
  function resumeFollow() {
    followRef.current = true;
    setFollowing(true);
    const L = listenRef.current;
    if (L) showListenSpan(L.index);
  }

  /** The phone froze us (the screen went off) and the page stopped hearing the
   * voice.
   *
   * While the WebView is frozen the engine keeps reading — the queue lives in
   * Java, and it holds the chapter after this one too (see `armNextChapter`) —
   * but every `start` it emits is lost, so `index`, the page and the progress
   * written from the page all stay at the sentence that was sounding when the
   * screen went dark. So on the way back the bridge is the only witness: adopt
   * its sentence, which may be in the chapter after the one on screen, put the
   * page on it, and if there is nothing left say the session has stopped rather
   * than show a play button that reads nothing.
   *
   * Only the phone's engine has a witness. The online voice is driven by JS, so
   * a frozen WebView stops it in its tracks — there is nothing to catch up to. */
  function resumeFromFrozen() {
    const L = listenRef.current;
    if (!L || L.engine !== 'system') return;
    const pos = nativeVoicePosition();
    if (!pos) return;
    if (pos.sid) {
      const id = parseSid(pos.sid);
      if (!id) return;
      const spans = spansByCid.current.get(id.cid);
      if (!spans || id.index >= spans.length) return;
      if (id.cid === chapterIdRef.current) {
        // `paused` matters even with a sentence named: the bridge keeps the id
        // and stops the engine when focus goes away for a call, and a bar that
        // still says "playing" over a silent phone is the one lie this whole
        // reconciler exists to prevent.
        const playing = !pos.paused;
        if (id.index === L.index && L.playing === playing) return;
        const s = { ...L, index: id.index, playing };
        listenRef.current = s;
        setListen(s);
        // Android already has the rest queued; nothing to re-push, only the
        // page and the band to catch up with it. A reader who had turned away
        // keeps their page — following is still theirs.
        if (followRef.current) showListenSpan(id.index);
        progress(id.cid, spans[id.index].start, '回到应用', true);
        ttsLog('info', '回到应用，跟到朗读位置', `第 ${id.index + 1} 句`);
        return;
      }
      // It read on into the chapter after the one on screen while we could not
      // hear it. The book moved on under the reader, and there is no page of
      // the old chapter left to hold: follow it.
      pendingChapterRef.current = { cid: id.cid, index: id.index };
      const s = { ...L, index: id.index, playing: !pos.paused };
      listenRef.current = s;
      setListen(s);
      spansRef.current = spans;
      followRef.current = true;
      setFollowing(true);
      progress(id.cid, spans[id.index].start, '回到应用换章', true);
      ttsLog('info', '黑屏期间已进入下一章', `第 ${id.index + 1} 句`);
      openChapter(id.cid, { type: 'restore', offset: spans[id.index].start });
      return;
    }
    if (pos.speaking) return;
    // Nothing is sounding: the queue drained, or the session was paused (by the
    // notification, or by a call taking the audio). Both mean "not playing" on
    // the bar, and neither means "start talking on the reader's behalf".
    const s = { ...L, playing: false };
    listenRef.current = s;
    setListen(s);
    // `paused` first: a session paused by the notification button (or by a call
    // taking the audio) also stops naming a sentence, and after the grace it
    // also looks inactive — but "读完了" would be a lie about what happened. The
    // reader pressed nothing, or something took the sound; either way it is
    // still here to resume.
    ttsLog(
      'info',
      pos.paused ? '回到应用，已暂停' : '黑屏期间读完，停在这里',
      `第 ${L.index + 1} 句`,
    );
  }

  /** Silences every engine at once. Called before any restart, so a sentence is
   * never read twice by two engines that both think they are in charge. */
  function clearListenEngine() {
    nativeTts()?.clear();
    onlineRef.current?.stop();
    onlineRef.current = null;
    webStop();
    // The queue those counts described is gone.
    pushedByCid.current.clear();
  }

  function pushSpan(cid: string, i: number, L: ListenState) {
    const span = spansByCid.current.get(cid)?.[i];
    if (!span) return;
    const sid = spanSid(cid, i);
    if (L.engine === 'online') {
      // A JS-driven player has no queue that outlives the page, so it only ever
      // holds the chapter on screen.
      if (cid !== chapterIdRef.current) return;
      if (!onlineRef.current) onlineRef.current = new OnlinePlayer(L.voice, L.rate);
      onlineRef.current.push(sid, span.text);
      return;
    }
    const native = nativeTts();
    if (native) {
      native.speak(sid, span.text, L.rate);
      return;
    }
    // Desktop: Web Speech is the engine, and the only one that needs no bridge.
    if (cid !== chapterIdRef.current) return;
    if (!webSpeak(sid, span.text, L.rate)) {
      toast('这台设备没有可用的朗读引擎', 'error');
      stopListen();
    }
  }

  /** Keeps the engine fed, starting at sentence `from`.
   *
   * The window is engine-shaped on purpose. The system engine queues inside
   * Android, where the queue keeps playing with the screen off and JS frozen —
   * so it gets the whole rest of the chapter, and the reading does not stop at
   * the fourth sentence after the phone goes dark. The online voice is fetched
   * per sentence over the network: handing it a whole chapter would mean 40
   * simultaneous requests and no chance to cancel them, so it stays a window. */
  function pumpListen(from: number) {
    const L = listenRef.current;
    if (!L) return;
    const cid = chapterIdRef.current;
    const spans = spansByCid.current.get(cid) ?? [];
    const limit = L.engine === 'system' ? spans.length : from + LISTEN_WINDOW;
    let at = Math.max(pushedByCid.current.get(cid) ?? 0, from);
    while (at < spans.length && at < limit) {
      pushSpan(cid, at, L);
      at += 1;
    }
    pushedByCid.current.set(cid, at);
    armNextChapter();
  }

  /** Puts the chapter AFTER this one into the engine's queue.
   *
   * This is what keeps a screen-off session reading past a chapter boundary.
   * The page hands the engine a whole chapter at a time because that queue is
   * the only part of 听书 that survives a frozen WebView — but a chapter is not
   * a book, and the moment it runs out nobody is left to fetch the next one: JS
   * is frozen and the engine simply drains. Queuing the next chapter too turns
   * "stops a few minutes after the screen goes off" into "stops when the book
   * does".
   *
   * The fetch is one `RenderChapter` per chapter, kept in `spansByCid`, so a
   * rate change or a re-arm does not pay for it twice. */
  function armNextChapter() {
    const L = listenRef.current;
    if (!L || L.engine !== 'system' || !nativeTts()) return;
    const cid = chapterIdRef.current;
    const after = chapterAfter(cid);
    if (!after || after.id === cid) return;
    const cached = spansByCid.current.get(after.id);
    if (cached) {
      pushArmed(after.id, cached, L);
      return;
    }
    if (triedArmRef.current.has(after.id)) return;
    triedArmRef.current.add(after.id);
    void loadSpans(after.id)
      .then((spans) => {
        if (!spans || spans.length === 0) {
          // Nothing to read there (a fixed-page chapter is pictures only).
          // Queueing silence would put a hole in the reading; the awake path
          // skips over it instead (see the html effect), and a screen-off
          // session ends at the boundary.
          ttsLog('debug', '下一章没有可朗读的文字，不预排', after.title || after.id);
          return;
        }
        spansByCid.current.set(after.id, spans);
        const now = listenRef.current;
        // The reader may have walked elsewhere while the fetch was in flight.
        if (!now || now.engine !== 'system' || !nativeTts()) return;
        if (chapterIdRef.current !== cid) return;
        pushArmed(after.id, spans, now);
        ttsLog('debug', '预排下一章', `${after.title} · ${spans.length} 句`);
      })
      .catch(() => {
        // A chapter that did not arrive is not a reason to stop reading this
        // one; the next sentence start tries again.
        triedArmRef.current.delete(after.id);
      });
  }

  /** Hands an already-known chapter to the engine, from wherever the queue left
   *  off. Idempotent: a chapter already fully queued pushes nothing. */
  function pushArmed(cid: string, spans: Span[], L: ListenState) {
    let at = pushedByCid.current.get(cid) ?? 0;
    if (at >= spans.length) return;
    while (at < spans.length) {
      pushSpan(cid, at, L);
      at += 1;
    }
    pushedByCid.current.set(cid, at);
  }

  /** On-screen boxes for one sentence, filtered to what is actually visible:
   * the paged strip holds the whole chapter, so an off-page column has real
   * coordinates that would paint the band somewhere off the paper. */
  function spanRects(span: Span): DOMRect[] {
    const root = contentRef.current;
    if (!root) return [];
    const a = textNodeAt(root, span.start);
    const b = textNodeAt(root, Math.max(span.start, span.end - 1));
    if (!a || !b) return [];
    const range = document.createRange();
    range.setStart(a.node, Math.min(a.offset, (a.node.textContent || '').length));
    range.setEnd(b.node, Math.min(b.offset + 1, (b.node.textContent || '').length));
    const view = stageRef.current?.getBoundingClientRect();
    return Array.from(range.getClientRects()).filter((r) => {
      if (r.width < 2 || r.height < 2) return false;
      if (!view) return true;
      return (
        r.right > view.left && r.left < view.right && r.bottom > view.top && r.top < view.bottom
      );
    });
  }

  function paintListen(span: Span) {
    setListenMarks(
      spanRects(span).map((r) => ({
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
      })),
    );
  }

  /** Scroll mode has no pages: bring the sentence into view when the reading
   * walks past the bottom of the screen, and leave it alone otherwise (a jump
   * every sentence would feel like the page is being dragged). */
  function revealSpan(span: Span) {
    const scroller = mainRef.current;
    if (!scroller) return;
    const rects = spanRects(span);
    if (rects.length === 0) return;
    const box = scroller.getBoundingClientRect();
    const top = rects[0].top;
    const bottom = rects[rects.length - 1].bottom;
    if (top >= box.top + 24 && bottom <= box.bottom - 24) return;
    // Tell the scroll listener this one is ours, so following the voice does
    // not read as the reader scrolling away.
    autoScrollAtRef.current = Date.now();
    scroller.scrollTo({
      top: scroller.scrollTop + (top - box.top) - box.height / 3,
      behavior: 'smooth',
    });
  }

  /** Puts the sentence on screen: turns the page if it lives on another one,
   * then paints the band once the layout has settled. Both frames test that the
   * session is still alive first — a stop that lands inside the two frames would
   * otherwise be followed by a repaint, leaving a band on the page with nothing
   * left to clear it.
   *
   * Does nothing at all once the reader has turned away: their page is theirs
   * until they ask for the voice's again. */
  function showListenSpan(i: number) {
    if (!followRef.current) return;
    const span = spansRef.current[i];
    if (!span) return;
    if (mode === 'paged') {
      const target = pageIndexForOffset(span.start);
      if (target !== pageIndex) setPageIndex(target);
      // Two frames: the first lets the strip move, the second measures it.
      window.requestAnimationFrame(() =>
        window.requestAnimationFrame(() => {
          if (listenRef.current) paintListen(span);
        }),
      );
      return;
    }
    window.requestAnimationFrame(() => {
      if (!listenRef.current) return;
      revealSpan(span);
      paintListen(span);
    });
  }

  /** Starts (or restarts) a session at `fromOffset` — the current page, a
   * selection, or the beginning of a chapter that was just opened. */
  function startListen(fromOffset?: number) {
    const avail = ttsAvailability();
    // The online voice is fetched by the backend and played by an <audio>
    // element, so it needs neither the phone's engine nor Web Speech: only the
    // local engines have to prove they exist.
    if (listenEngine !== 'online' && !avail.system && !avail.web) {
      toast('这台设备没有可用的朗读引擎', 'error');
      return;
    }
    const spans = chapterSpans(html);
    if (spans.length === 0) {
      toast('这一章没有可朗读的文字', 'info');
      return;
    }
    const base =
      fromOffset !== undefined
        ? fromOffset
        : mode === 'paged'
          ? offsetForPage(pageIndex)
          : offsetAtViewportTop();
    const at = spanIndexAt(spans, base);
    clearListenEngine();
    chapterIdRef.current = chapterId;
    spansByCid.current.set(chapterId, spans);
    spansRef.current = spans;
    followRef.current = true;
    setFollowing(true);
    const L: ListenState = {
      playing: true,
      index: at,
      engine: listenEngine,
      rate: listenRate,
      voice: listenVoice,
    };
    listenRef.current = L;
    setListen(L);
    prepareTts(L.engine);
    pumpListen(at);
    showListenSpan(at);
    progress(chapterId, spans[at].start, '开始朗读', true);
    ttsLog(
      'info',
      '开始朗读',
      `${chapterTitle} · 第 ${at + 1}/${spans.length} 句 · ` +
        `引擎 ${L.engine === 'online' ? `在线 ${listenVoiceLabel()}` : '系统'} · 语速 ${L.rate}×`,
    );
  }

  function stopListen() {
    const L = listenRef.current;
    if (L) {
      // Leaving 听书 hands the book back to the page, and the book keeps one
      // position: the sentence the reader was hearing, not the page their eyes
      // wandered to. Written here because this is the last moment the session
      // knows where it was.
      const span = spansRef.current[L.index];
      if (span) progress(chapterIdRef.current, span.start, '退出听书', true);
      ttsLog('info', '退出听书', `停在第 ${L.index + 1} 句`);
    }
    clearListenEngine();
    listenRef.current = null;
    setListen(null);
    setListenMarks([]);
    setListenSheet(false);
    followRef.current = true;
    setFollowing(true);
    lastProgressRef.current = null;
  }

  /** Play / pause. Pausing keeps the position: the bar stays, and pressing play
   * again re-reads the sentence that was interrupted.
   *
   * On the phone the pause is the bridge's, not a local flag: it keeps its own
   * queue and cursor, so pausing does not throw away the rest of the chapter and
   * the notification's play button can pick it up again while the page is
   * frozen. Everywhere else there is no such queue, so the engine is cleared and
   * the sentence is pushed again on resume. */
  function toggleListen() {
    const L = listenRef.current;
    if (!L) {
      startListen();
      return;
    }
    if (L.playing) {
      const native = nativeTts();
      if (L.engine === 'system' && native?.pause) native.pause();
      else clearListenEngine();
      const paused = { ...L, playing: false };
      listenRef.current = paused;
      setListen(paused);
      ttsLog('info', '暂停朗读', `第 ${L.index + 1} 句`);
      return;
    }
    const resumed = { ...L, playing: true };
    listenRef.current = resumed;
    setListen(resumed);
    const native = nativeTts();
    // The bridge answers whether it had a queue to continue: a session that
    // drained while the page was frozen (or after the last chapter) has nothing
    // left in it, and pressing play then has to push the chapter again instead
    // of asking a empty engine to carry on.
    const continued = L.engine === 'system' && native?.resume ? native.resume() !== false : false;
    if (!continued) {
      if (L.engine === 'system') native?.clear();
      pushedByCid.current.clear();
      pumpListen(L.index);
    }
    // Pressing play is a request to listen, not to look at the page the reader
    // left behind: follow the voice again from here.
    followRef.current = true;
    setFollowing(true);
    showListenSpan(L.index);
    ttsLog('info', '继续朗读', `第 ${L.index + 1} 句`);
  }

  function jumpListen(delta: number) {
    const L = listenRef.current;
    if (!L) return;
    const total = spansRef.current.length;
    const at = L.index + delta;
    // Past either end of the chapter, the voice walks into the neighbouring
    // one — the same thing 听书 already does on its own when a chapter runs out.
    // Going back lands on the previous chapter's first sentence rather than its
    // last: the reader asked for "the previous one", and a chapter is the unit
    // they can see.
    if (at < 0 || at >= total) {
      const target = at < 0 ? prev : next;
      if (!target) return;
      ttsLog('info', at < 0 ? '上一章' : '下一章', target.title);
      openChapter(target.id, { type: 'first' });
      return;
    }
    clearListenEngine();
    const s = { ...L, index: at, playing: true };
    listenRef.current = s;
    setListen(s);
    // 上一句/下一句 are explicit moves along the voice's own path, so they take
    // the page back with them.
    followRef.current = true;
    setFollowing(true);
    pumpListen(at);
    showListenSpan(at);
    const span = spansRef.current[at];
    if (span) progress(chapterIdRef.current, span.start, '跳句', true);
    ttsLog('debug', delta > 0 ? '下一句' : '上一句', `第 ${at + 1}/${spansRef.current.length} 句`);
  }

  /** A button on the media notification / lock screen / headset. The host has
   * no idea where the voice is — it only knows which button was pressed — so
   * every one of these is routed into the same handlers the bar uses. */
  function onListenCommand(cmd: ListenCommand) {
    const L = listenRef.current;
    if (cmd === 'toggle') {
      toggleListen();
      return;
    }
    if (cmd === 'stop') {
      if (L) stopListen();
      return;
    }
    // Skipping with no session at all is a request to listen, not a no-op: the
    // widget can outlive a reader that was rebuilt under it.
    if (!L) {
      startListen();
      return;
    }
    jumpListen(cmd === 'next' ? 1 : -1);
  }

  function changeListenRate() {
    const i = LISTEN_RATES.indexOf(listenRate);
    setListenRateTo(LISTEN_RATES[(i + 1) % LISTEN_RATES.length]);
  }

  function setListenRateTo(rate: number) {
    setListenRate(rate);
    localStorage.setItem(LISTEN_RATE_KEY, String(rate));
    const L = listenRef.current;
    if (!L) return;
    ttsLog('info', '调整语速', `${L.rate}× → ${rate}×`);
    // The platform applies the rate per utterance, so the current sentence has
    // to start over for the change to be audible now.
    const s = { ...L, rate };
    listenRef.current = s;
    setListen(s);
    if (!L.playing) return;
    clearListenEngine();
    pumpListen(L.index);
  }

  function switchListenEngine(engine: TtsEngine) {
    setListenEngine(engine);
    localStorage.setItem(LISTEN_ENGINE_KEY, engine);
    const L = listenRef.current;
    if (!L) return;
    ttsLog(
      'info',
      '切换朗读引擎',
      `${L.engine === 'online' ? '在线' : '系统'} → ${engine === 'online' ? '在线' : '系统'}`,
    );
    const s = { ...L, engine };
    listenRef.current = s;
    setListen(s);
    clearListenEngine();
    prepareTts(engine);
    if (L.playing) pumpListen(L.index);
  }

  function switchListenVoice(voice: string) {
    setListenVoice(voice);
    localStorage.setItem(LISTEN_VOICE_KEY, voice);
    const L = listenRef.current;
    if (!L) return;
    ttsLog('info', '切换音色', voice);
    const s = { ...L, voice };
    listenRef.current = s;
    setListen(s);
    clearListenEngine();
    if (L.playing) pumpListen(L.index);
  }

  /** Everything the engines report comes through here. Deliberately does not
   * advance on `done`: the next sentence's `start` is what moves the page, so
   * a paused or cleared queue cannot turn pages behind the reader's back. */
  function onTtsEvent(e: TtsEvent) {
    const L = listenRef.current;
    if (!L) return;
    if (e.type === 'start' && e.sid) {
      const id = parseSid(e.sid);
      if (!id) return;
      const spans = spansByCid.current.get(id.cid);
      if (!spans || id.index >= spans.length) return;
      if (id.cid !== chapterIdRef.current) {
        // The voice walked into the chapter that was queued behind this one.
        // The book moved on under the reader and there is no page of the old
        // chapter left to hold, so follow it: open that chapter on the sentence
        // that just started. (While the screen was off this same catch-up is
        // done by `resumeFromFrozen`, from the bridge's answer.)
        pendingChapterRef.current = { cid: id.cid, index: id.index };
        const s = { ...L, index: id.index, playing: true };
        listenRef.current = s;
        setListen(s);
        spansRef.current = spans;
        followRef.current = true;
        setFollowing(true);
        progress(id.cid, spans[id.index].start, '换章', true);
        ttsLog('info', '朗读进入下一章', `${id.cid} · 第 ${id.index + 1} 句`);
        openChapter(id.cid, { type: 'restore', offset: spans[id.index].start });
        return;
      }
      if (id.index !== L.index || !L.playing) {
        const s = { ...L, index: id.index, playing: true };
        listenRef.current = s;
        setListen(s);
      }
      showListenSpan(id.index);
      pumpListen(id.index);
      progress(id.cid, spans[id.index].start, '朗读');
      return;
    }
    if (e.type === 'idle') {
      if (e.code === 'clear' || e.code === 'shutdown') return;
      if (e.code === 'stop') {
        // 退出听书 from the notification while the page was not looking: the
        // session is over, and the bar has to go with it.
        stopListen();
        return;
      }
      if (e.code === 'pause' || e.code === 'focus_lost') {
        // A call, another player, or the notification's own pause button took
        // the audio: pause rather than talk over it. The bridge keeps the queue,
        // so resuming does not have to re-read the whole chapter.
        const s = { ...L, playing: false };
        listenRef.current = s;
        setListen(s);
        return;
      }
      const here = chapterIdRef.current;
      if ((pushedByCid.current.get(here) ?? 0) < (spansByCid.current.get(here)?.length ?? 0)) {
        pumpListen(L.index);
        return;
      }
      // The chapter is finished: read on into the next one, which is the whole
      // point of 听书 — the reader should not have to turn a page every minute.
      // A chapter boundary is also where following resumes: the book moved on
      // under the reader, and there is no page of the old chapter left to hold.
      if (next) {
        // The queue really is empty here, so dropping it costs nothing and makes
        // the next chapter push from its first sentence.
        clearListenEngine();
        followRef.current = true;
        setFollowing(true);
        ttsLog('info', '本章读完，接着读下一章', next.title);
        openChapter(next.id, { type: 'first' });
        return;
      }
      toast('全书已读完', 'success');
      ttsLog('info', '全书读完', '');
      stopListen();
      return;
    }
    if (e.type === 'error') {
      const code = e.code || '';
      ttsLog('warn', '朗读失败', `${code} · 第 ${L.index + 1} 句`);
      if (code === 'no_zh_voice') {
        toast('手机上没有中文语音，请先在系统设置里安装中文朗读引擎', 'error');
        stopListen();
        return;
      }
      if (code === 'init_failed') {
        toast('朗读引擎启动失败', 'error');
        stopListen();
        return;
      }
      if (code === 'online_failed' || code === 'online_playback') {
        // The player has already given up by the time this arrives, so there is
        // nothing left to fight: pause, drop the engine, and say it once.
        toast('在线音色请求失败，可在听书设置里换回系统引擎', 'error');
        const s = { ...L, playing: false };
        listenRef.current = s;
        setListen(s);
        clearListenEngine();
        return;
      }
      // A single failed sentence is not a reason to stop: ask for the next one.
      pumpListen(pushedByCid.current.get(chapterIdRef.current) ?? L.index);
    }
  }

  /* ---- 听书: wiring ----------------------------------------------------- */

  // The engines call back from outside React; the handler is refreshed every
  // render so it always speaks for the chapter on screen.
  listenHandlerRef.current = onTtsEvent;
  // Same for the notification's buttons.
  listenCmdRef.current = onListenCommand;
  // And for the way back from a frozen WebView: the reconciler reads the page's
  // geometry, so it has to be the one from this render, not from mount.
  frozenRef.current = resumeFromFrozen;

  // The one event a frozen page does get, eventually: it is visible again. This
  // is registered once because the handler it calls is kept fresh in a ref.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') frozenRef.current();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  useEffect(() => {
    setTtsSink((e) => listenHandlerRef.current(e));
    // The media notification's buttons come back through this channel.
    setListenCommandHandler((c) => listenCmdRef.current(c));
    // The engines' own timing goes to the on-device log: after a week of real
    // listening it is the record a tuning decision is made from.
    setTtsLogger((level, msg, detail) => ttsLog(level, msg, detail));
    // The online voice is fetched one sentence at a time and handed back as a
    // data URL: an <audio> element plays it with no CORS and no second server.
    setOnlineFetcher(async (text, voice, rate) => {
      const b64 = await api.ttsEdge(text, voice, rate);
      return `data:audio/mpeg;base64,${b64}`;
    });
    return () => {
      setTtsSink(null);
      setListenCommandHandler(null);
      setTtsLogger(null);
      setOnlineFetcher(null);
      // Closing the book while it is being read aloud: the one position the book
      // keeps is the sentence that was sounding. Written before the engine goes,
      // because it is this hook that knows it.
      const L = listenRef.current;
      const span = L ? spansRef.current[L.index] : null;
      if (L && span) progress(chapterIdRef.current, span.start, '离开阅读器', true);
      clearListenEngine();
      // Leaving the reader ends the session, so the widget goes with it.
      publishNowPlaying(INACTIVE_NOW_PLAYING);
      nowPlayingRef.current = JSON.stringify(INACTIVE_NOW_PLAYING);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // What the phone's media notification shows lives below, next to
  // `currentChapter`: the widget's title *is* the chapter, and a TDZ reference
  // is not worth the shrug.

  // A new chapter means a new span list. Reading continues from its beginning —
  // that is also how an automatic chapter turn hands over to the next chapter
  // without the engine ever going quiet for long.
  //
  // Two things make this more than "reset to zero". The voice may have arrived
  // here on its own while the page was elsewhere (crossed a boundary with the
  // screen off, or the queue was armed ahead), in which case the sentence to
  // land on is the one it is speaking, not the first. And the chapter may
  // already be in the engine's queue — pushing it again would read it twice —
  // so a chapter that arrives without being the armed one first drops the queue
  // that belonged to the chapter just left.
  useEffect(() => {
    const L = listenRef.current;
    if (!L) return;
    chapterIdRef.current = chapterId;
    const spans = chapterSpans(html);
    if (spans.length === 0) {
      // A fixed-page chapter is pictures only: nothing to read, nothing to mark.
      // Walking into it and stopping would end a listening session at a page of
      // scans, so step over it — and if there is nothing after it, say so.
      spansRef.current = [];
      spansByCid.current.set(chapterId, []);
      setListenMarks([]);
      const after = chapterAfter(chapterId);
      if (after && after.id !== chapterId) {
        ttsLog('info', '这一章没有文字，跳过', chapterTitle);
        openChapter(after.id, { type: 'first' });
      } else {
        toast('后面没有可朗读的文字了', 'info');
        stopListen();
      }
      return;
    }
    const pending = pendingChapterRef.current;
    pendingChapterRef.current = null;
    // The queue is only worth keeping when the voice itself walked into this
    // chapter (the `pending` case): then what is queued starts exactly here.
    // Any other way of arriving — the outline, a chapter turn, a back step —
    // leaves the old chapter's remaining sentences in front of this one, and
    // the voice would finish a chapter the reader has already left.
    if (!pending) clearListenEngine();
    spansByCid.current.set(chapterId, spans);
    spansRef.current = spans;
    const start =
      pending && pending.cid === chapterId ? Math.min(pending.index, spans.length - 1) : 0;
    // A new chapter is a new place: the reader's detour, if there was one, is
    // over and the page follows the voice again.
    followRef.current = true;
    setFollowing(true);
    const s = { ...L, index: start };
    listenRef.current = s;
    setListen(s);
    pumpListen(start);
    if (!pending) showListenSpan(start);
    progress(chapterId, spans[start].start, '换章', true);
    ttsLog('debug', '换章朗读', `${spans.length} 句 · 从第 ${start + 1} 句`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, chapterId]);

  // The band is geometry, so it has to be re-measured whenever the page it was
  // measured on changed underneath it — including when the reader turns a page
  // of their own. That is deliberate: the band is "where the voice is", so it
  // comes off a page the sentence is not on and comes back on the one it is.
  // `paintListen` filters the sentence's line boxes to the visible stage, so a
  // sentence in another column simply produces no boxes.
  useEffect(() => {
    const L = listenRef.current;
    if (!L) return;
    const span = spansRef.current[L.index];
    if (!span) return;
    const raf = window.requestAnimationFrame(() => {
      // Re-checked inside the frame: closing the bar between the effect and the
      // frame must not resurrect the band.
      if (listenRef.current) paintListen(span);
    });
    return () => window.cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageIndex, mode, fontSize, fontEpoch, theme]);

  // The online voice list is needed by the settings sheet — and by the bar,
  // which names the voice it is using. Not fetched on a reading session that
  // never listens.
  const needsVoices = listenSheet || listen?.engine === 'online';
  useEffect(() => {
    if (!needsVoices || edgeVoices.length > 0) return;
    api
      .edgeVoices()
      // A backend that answers null (older build, failed call) must not take
      // the reader down with it: the list is a picker, not a dependency.
      .then((list) => setEdgeVoices(Array.isArray(list) ? list : []))
      .catch(() => {});
  }, [needsVoices, edgeVoices.length]);

  /** The reader is about to scroll the text itself (restoring a position,
   *  landing a preview). Without this the follow would read our own jump as the
   *  reader turning away and stop chasing the voice. */
  function noteOwnScroll() {
    autoScrollAtRef.current = Date.now();
  }

  /** True while a scroll of OURS is still fresh — the voice revealing the
   *  sentence, or a position being restored. The reader scrolling is what takes
   *  the page away from the voice; our own reveal is not, and counting it as
   *  such would stop the follow the first time the voice brought a paragraph
   *  into view. Kept as a question rather than the raw timestamp so the caller
   *  does not have to know the window twice. */
  function recentScrollWasOurs(): boolean {
    return Date.now() - autoScrollAtRef.current <= 700;
  }

  return {
    // The session, and everything the surfaces hang off it.
    listen,
    listenMarks,
    listenSheet,
    setListenSheet,
    following,
    edgeVoices,
    listenRate,
    listenEngine,
    listenVoice,
    /** The span list of the chapter being read: the media widget needs its
     *  length to know whether "next" means a sentence or a chapter. */
    spansRef,
    /** Last now-playing record handed to the host, as JSON (dedupe). */
    nowPlayingRef,

    // The bar's actions.
    startListen,
    stopListen,
    toggleListen,
    jumpListen,
    /** The reader took the page: reading goes on, the page stops chasing. */
    pauseFollow,
    resumeFollow,
    /** Asked by scroll mode's listener: was that scroll the voice's own? */
    recentScrollWasOurs,
    /** Told when the reader scrolls the text on the session's behalf. */
    noteOwnScroll,

    // The settings sheet's actions.
    listenVoiceLabel,
    changeListenRate,
    setListenRateTo,
    switchListenEngine,
    switchListenVoice,
  };
}
