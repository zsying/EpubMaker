package com.wails.app;

import android.content.Intent;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.Locale;
import java.util.Set;

/**
 * 听书: speaks chapter text with the phone's own TTS engine.
 *
 * Why this exists at all: the Android WebView exposes the SpeechSynthesis API
 * but ships no voices, so the browser-side path that works on desktop is
 * silent here (see web/src/speech.ts). The only free, offline, unlimited
 * speech this device has is the system engine — 讯飞 / 华为 AI TTS on a
 * stock Chinese ROM — and reaching it means reaching it from Java.
 *
 * Shape of the contract with JS: the reader hands over ONE SENTENCE at a time
 * and keeps a lookahead window filled, so it stays in charge of paging and
 * highlighting. Progress comes back from the engine's own
 * UtteranceProgressListener, never from a JS timer — timers are throttled as
 * soon as the screen goes off, which is exactly when 听书 has to keep going.
 *
 * window.__epubTts({type, sid?, ...}) is the only event channel:
 *   ready  — the engine finished initialising, voices are now usable
 *   start  — sentence `sid` began speaking
 *   done   — sentence `sid` finished
 *   error  — sentence `sid` failed (code says why); `sid` is "" for init errors
 *   idle   — the engine ran out of queued speech (nothing left to read)
 */
public class TtsBridge {
    private static final String TAG = "EpubMakerTts";

    /** Utterance ids double as sentence ids, so the JS side can map a callback
     * back to an index without a second lookup table. */
    private final MainActivity activity;
    private final WebView webView;
    private final Handler main = new Handler(Looper.getMainLooper());

    /** Sentences parked while the engine is still initialising (~300ms).
     *
     * Bounded by characters, not by count: the reader hands the engine a whole
     * chapter at once, because the engine's queue is the only part of 听书 that
     * survives the screen going off (JS is throttled there). A 32-entry cap
     * silently dropped everything after the 32nd sentence, so the first listen
     * of a session read four minutes and then jumped to the next chapter. Half
     * a megabyte is a very long chapter of Chinese text, and nothing worth
     * worrying about in a 27 MB app. */
    private final ArrayDeque<String[]> pending = new ArrayDeque<>();
    private int pendingChars;
    private static final int PENDING_CHARS_MAX = 512 * 1024;

    /** One sentence handed to the engine. The text is kept because the queue can
     *  have to be rebuilt: skipping a sentence, or recovering from an engine that
     *  went quiet, means stopping the platform queue and re-submitting what is
     *  still to be read — and `TextToSpeech` cannot hand text back. */
    private static final class Item {
        final String id;
        final String text;

        Item(String id, String text) {
            this.id = id;
            this.text = text;
        }
    }

    /** Everything submitted to the engine, in order, for the chapter(s) the page
     *  queued. Small: a chapter of Chinese text is a few hundred kilobytes, and
     *  the page only ever queues this chapter plus the next. */
    private final java.util.concurrent.CopyOnWriteArrayList<Item> submitted =
            new java.util.concurrent.CopyOnWriteArrayList<>();
    /** Index in {@link #submitted} of the sentence speaking now (-1 = none yet).
     *  This is the cursor the media buttons act on, and the reason the buttons
     *  work with the screen off: nothing here depends on the page being alive. */
    private volatile int cursor = -1;
    /** The reader paused. The queue is kept, so resuming picks up the sentence
     *  that was interrupted instead of re-reading the chapter. */
    private volatile boolean paused;
    /** A call or another player took the audio; the run resumes when it comes
     *  back. Only a permanent loss ends the session. */
    private boolean resumeOnFocus;
    /** Last time the engine reported anything. The watchdog compares against it
     *  to notice an engine process that died without telling us. */
    private volatile long lastProgressAt;
    private boolean watchdogOn;
    /** An engine that says nothing for this long is treated as dead. A sentence
     *  of Chinese at 1x never runs a minute; the longest single utterance the
     *  page produces is ~110 characters, about 30 seconds. */
    private static final long STALL_MS = 60_000;

    private TextToSpeech tts;
    private boolean starting;
    private volatile boolean ready;
    /** Empty when the engine is fine; otherwise a stable code JS can explain. */
    private volatile String error = "";
    /** The sentence the engine is speaking right now.
     *
     * Why the bridge has to remember this: when the screen goes off the WebView
     * is frozen, so `start` / `done` events emitted during that time never reach
     * JS — but the engine keeps reading, because the queue lives here. Without
     * this field, a reader that comes back has no way to ask "where is the voice
     * now", and the page (and the progress written from it) stays at the last
     * sentence JS heard: the pre-black position. Read by `status()`. */
    private volatile String speakingSid = "";
    /** Utterances handed to the engine and not yet reported done/error. */
    private volatile int inflight;
    private float rate = 1f;
    private String voiceName = "";
    private boolean focusHeld;
    private AudioManager audioManager;
    private AudioFocusRequest focusRequest;
    /** The foreground service (and its notification) is up. */
    private boolean speakingSession;
    /** The reader still wants a session. It outlives a drained queue: between
     * the last sentence of one chapter and the first of the next the reader has
     * to fetch and render, and that gap must not be a window in which the app
     * drops focus and the service — which is exactly when the system would
     * decide the app is idle and freeze it. Only `clear()` (pause, exit, engine
     * switch) ends a session deliberately. */
    private volatile boolean sessionActive;
    private PowerManager.WakeLock wakeLock;
    /** How long a session survives an empty queue before it is wound down on
     * its own, so a reader that died mid-chapter cannot strand a notification
     * and a wake lock. Long enough for a slow chapter fetch on a bad network. */
    private static final long DRAIN_GRACE_MS = 90_000;
    private final Runnable drainGrace = () -> {
        if (!sessionActive) return;
        sessionActive = false;
        abandonFocus();
        endSession();
    };
    /** Notices an engine that died without saying so. A method reference, not a
     *  lambda: the tick re-posts itself, and naming the field it initialises from
     *  inside its own initialiser is a compile error ("self-reference in
     *  initializer") — a lambda body still counts. Declared here, after every
     *  field it reads, for the same reason about forward references. */
    private final Runnable watchdog = this::watchdogTick;
    /** The instance a notification button should reach. */
    private static volatile TtsBridge current;
    private final AudioManager.OnAudioFocusChangeListener focusListener = change -> {
        // Three outcomes, not two. Losing the audio for good (another player
        // started) ends the session. Losing it for a moment — a call, a
        // navigation prompt — used to end it as well, which meant a phone call
        // during 听书 silently finished the book for the evening. A transient
        // loss now pauses, and the run comes back when the focus does.
        if (change == AudioManager.AUDIOFOCUS_LOSS) {
            resumeOnFocus = false;
            stopInternal("focus_lost");
        } else if (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            if (inflight > 0) {
                resumeOnFocus = true;
                pauseInternal();
            }
        } else if (change == AudioManager.AUDIOFOCUS_GAIN) {
            if (resumeOnFocus) {
                resumeOnFocus = false;
                resumeInternal();
            }
        }
    };

    public TtsBridge(MainActivity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;
        this.audioManager = (AudioManager) activity.getSystemService(android.content.Context.AUDIO_SERVICE);
        current = this;
    }

    /** A control on the media notification / lock screen / headset was pressed.
     *
     * It used to be forwarded to the page unconditionally, which made the widget
     * useless exactly when it matters: with the screen off the WebView is frozen,
     * and a press went into a JS engine that was not running. The queue lives
     * here, so the buttons are answered here whenever there is a queue to move
     * through; the page is only asked when there is not (the online voice, whose
     * audio belongs to an <audio> element and knows nothing about this class). */
    static void dispatchCommand(String command) {
        TtsBridge self = current;
        if (self == null) return;
        self.main.post(() -> {
            if (!self.handleCommand(command)) self.forwardToJs(command);
        });
    }

    /** True when this class could act on the button itself. */
    private boolean handleCommand(String command) {
        if (submitted.isEmpty()) return false;
        switch (command) {
            case "toggle":
                if (paused) resumeInternal();
                else pauseInternal();
                return true;
            case "next":
                skip(1);
                return true;
            case "prev":
                skip(-1);
                return true;
            case "stop":
                stopInternal("stop");
                return true;
            default:
                return false;
        }
    }

    private void forwardToJs(String command) {
        WebView view = webView;
        if (view == null) return;
        try {
            view.evaluateJavascript(
                    "window.__epubListen&&window.__epubListen(" + JSONObject.quote(command) + ");",
                    null);
        } catch (Exception e) {
            Log.w(TAG, "dispatch " + command + " failed", e);
        }
    }

    /** Engine state as JSON. Safe to call before init: reports what is known.
     *
     * `sid` / `speaking` are what a reader that just came back from a frozen
     * WebView needs; `active` / `paused` tell it whether the session is still
     * there, which is the difference between "keep the bar" and "put it away".
     * `index` / `total` are the cursor, for the log. */
    @JavascriptInterface
    public String status() {
        JSONObject o = new JSONObject();
        try {
            o.put("ready", ready);
            o.put("error", error);
            o.put("rate", rate);
            o.put("voice", voiceName);
            o.put("sid", speakingSid);
            o.put("speaking", inflight > 0);
            o.put("active", sessionActive);
            o.put("paused", paused);
            o.put("index", cursor);
            o.put("total", submitted.size());
        } catch (Exception ignored) {
        }
        return o.toString();
    }

    /** Starts the engine ahead of the first sentence, so the delay is not
     * charged to the reader's first tap. Safe to call repeatedly. */
    @JavascriptInterface
    public void prepare() {
        main.post(this::ensureEngine);
    }

    /**
     * Queues one sentence. `rate` is applied to the whole engine (the platform
     * has no per-utterance rate), which is fine because JS speaks at one rate.
     */
    @JavascriptInterface
    public void speak(final String sid, final String text, final float rate) {
        if (text == null || text.trim().isEmpty()) return;
        final String id = sid == null || sid.isEmpty() ? "u" + System.nanoTime() : sid;
        main.post(() -> {
            this.rate = rate > 0 ? rate : 1f;
            // Asking for speech is also asking for a session: it cancels a
            // grace that was running out between two chapters.
            sessionActive = true;
            main.removeCallbacks(drainGrace);
            if (!ready) {
                if (pendingChars + text.length() <= PENDING_CHARS_MAX) {
                    pending.add(new String[] { id, text });
                    pendingChars += text.length();
                }
                ensureEngine();
                return;
            }
            speakNow(id, text);
        });
    }

    /** What the media notification should show: `{active, playing, title,
     * artist, canPrev, canNext}`.
     *
     * This is also what owns the session, which is why it does more than paint
     * a notification. The phone's own engine and the online voice reach audio
     * by completely different roads — the first queues inside Android, the
     * second plays an <audio> element in the WebView — and only one of them
     * passes through this class. A session that existed only because `speak()`
     * had been called therefore did not exist at all for the online voice:
     * no foreground service, no wake lock, no media session, and with the
     * screen off that reader was an ordinary background app, which is exactly
     * the one thing a phone is allowed to freeze. The reader says "a session is
     * running" and both engines now get the same protection. */
    @JavascriptInterface
    public void setNowPlaying(final String json) {
        main.post(() -> {
            boolean active = true;
            try {
                active = new JSONObject(json).optBoolean("active", true);
            } catch (Exception ignored) {
            }
            main.removeCallbacks(drainGrace);
            sessionActive = active;
            if (active) {
                startSession();
            } else {
                // The page says the session is over. Whatever it left here — a
                // paused queue included — goes with it, so a button pressed
                // afterwards cannot start reading a book nobody is listening to.
                paused = false;
                resumeOnFocus = false;
                endSession();
            }
            WailsForegroundService.postNowPlaying(activity, json);
        });
    }

    /** Stops everything and drops what is queued. Called on pause/exit. */
    @JavascriptInterface
    public void clear() {
        main.post(() -> stopInternal("clear"));
    }

    /** Pauses without throwing the queue away. The sentence that was interrupted
     *  is the one `resume()` reads again — the platform has no "continue from
     *  the middle of this utterance", and re-reading one sentence is what a
     *  paused podcast does too. */
    @JavascriptInterface
    public void pause() {
        main.post(this::pauseInternal);
    }

    /** Continues the queue, or reports that there is nothing to continue: a
     *  session can drain while the page is frozen, and the page has no way to
     *  know that until it asks. A `false` answer is the instruction to push the
     *  chapter again, which is what the old clear-and-repush pause did. */
    @JavascriptInterface
    public boolean resume() {
        if (submitted.isEmpty()) return false;
        main.post(this::resumeInternal);
        return true;
    }

    /* ------------------------------ the queue ------------------------------ */

    private void pauseInternal() {
        if (!sessionActive) return;
        paused = true;
        if (tts != null) {
            try {
                tts.stop();
            } catch (Exception e) {
                Log.w(TAG, "pause stop failed", e);
            }
        }
        inflight = 0;
        speakingSid = "";
        // A session left paused is still a notification and a wake lock. Give it
        // the same grace an empty queue gets, so walking away from a paused book
        // does not leave the widget in the shade for ever.
        main.removeCallbacks(drainGrace);
        main.postDelayed(drainGrace, DRAIN_GRACE_MS);
        emit("idle", "", "pause", null);
    }

    private void resumeInternal() {
        if (submitted.isEmpty()) return;
        // A session that was paused long enough for the drain grace to wind it
        // down still has its queue; pressing play is a request to read, so the
        // session comes back rather than lying about being paused.
        if (!sessionActive) {
            sessionActive = true;
            startSession();
        }
        paused = false;
        main.removeCallbacks(drainGrace);
        int from = cursor >= 0 ? Math.min(cursor, submitted.size() - 1) : 0;
        emit("resume", submitted.get(from).id, null, null);
        submitFrom(from);
    }

    /** Moves the cursor `delta` sentences and rebuilds the queue from there.
     *  Rebuilding is the only way: `TextToSpeech` offers no way to remove what is
     *  already queued, so the platform queue is dropped and the rest submitted
     *  again from the mirror. */
    private void skip(int delta) {
        if (submitted.isEmpty()) return;
        int from = cursor >= 0 ? cursor : 0;
        int target = Math.max(0, Math.min(submitted.size() - 1, from + delta));
        if (tts != null) {
            try {
                tts.stop();
            } catch (Exception e) {
                Log.w(TAG, "skip stop failed", e);
            }
        }
        inflight = 0;
        cursor = target;
        // Reported before the engine confirms it, so a page that comes back
        // mid-skip is told where the voice went, not where it was.
        speakingSid = submitted.get(target).id;
        lastProgressAt = System.currentTimeMillis();
        // Paused: the cursor moved but nothing speaks, and no `start` may be
        // reported — a start event means "now talking", which would put the bar
        // back into playing.
        if (!paused) submitFrom(target);
    }

    /** Recovers a run whose engine stopped reporting but never said so. */
    private void restartCurrent() {
        if (submitted.isEmpty()) {
            emit("idle", "", "drained", null);
            return;
        }
        if (tts != null) {
            try {
                tts.stop();
            } catch (Exception e) {
                Log.w(TAG, "restart stop failed", e);
            }
        }
        inflight = 0;
        submitFrom(cursor >= 0 ? cursor : 0);
    }

    private void submitFrom(int from) {
        if (tts == null) return;
        acquireFocus();
        startSession();
        tts.setSpeechRate(rate);
        for (int i = from; i < submitted.size(); i++) {
            Item it = submitted.get(i);
            Bundle params = new Bundle();
            int rc = tts.speak(it.text, TextToSpeech.QUEUE_ADD, params, it.id);
            if (rc == TextToSpeech.ERROR) {
                emit("error", it.id, "speak_failed", null);
                continue;
            }
            inflight++;
        }
        lastProgressAt = System.currentTimeMillis();
    }

    /** Voices the engine exposes, for a 音色 picker. Empty until initialised. */
    @JavascriptInterface
    public String voices() {
        JSONArray out = new JSONArray();
        if (!ready || tts == null) return out.toString();
        try {
            Set<Voice> vs = tts.getVoices();
            if (vs == null) return out.toString();
            for (Voice v : vs) {
                // Only Chinese voices: this reader speaks Chinese books, and the
                // list is otherwise dozens of unusable English/other locales.
                String tag = v.getLocale() == null ? "" : v.getLocale().toLanguageTag();
                if (!tag.toLowerCase(Locale.ROOT).startsWith("zh")) continue;
                JSONObject o = new JSONObject();
                o.put("name", v.getName());
                o.put("label", v.getName());
                o.put("locale", tag);
                o.put("quality", v.getQuality());
                o.put("latency", v.getLatency());
                out.put(o);
            }
        } catch (Exception e) {
            Log.w(TAG, "voices failed", e);
        }
        return out.toString();
    }

    /** Picks a voice by name ('' restores the engine default for zh-CN). */
    @JavascriptInterface
    public void setVoice(String name) {
        main.post(() -> {
            voiceName = name == null ? "" : name;
            if (!ready || tts == null) return;
            applyVoice();
        });
    }

    /** Releases the engine. The activity is going away. */
    @JavascriptInterface
    public void shutdown() {
        main.post(() -> {
            stopInternal("shutdown");
            if (tts != null) {
                tts.shutdown();
                tts = null;
            }
            ready = false;
            // A dead bridge must not answer a notification button.
            if (current == this) current = null;
        });
    }

    /* ------------------------------ internals ------------------------------ */

    private void ensureEngine() {
        if (ready || starting) return;
        starting = true;
        try {
            tts = new TextToSpeech(activity.getApplicationContext(), status -> main.post(() -> {
                starting = false;
                if (status != TextToSpeech.SUCCESS) {
                    error = "init_failed";
                    emit("error", "", error, null);
                    return;
                }
                int lang = tts.setLanguage(Locale.SIMPLIFIED_CHINESE);
                if (lang == TextToSpeech.LANG_MISSING_DATA
                        || lang == TextToSpeech.LANG_NOT_SUPPORTED) {
                    // Some engines only offer the device locale; try that before
                    // concluding the phone cannot read Chinese at all.
                    lang = tts.setLanguage(Locale.getDefault());
                }
                if (lang == TextToSpeech.LANG_MISSING_DATA
                        || lang == TextToSpeech.LANG_NOT_SUPPORTED) {
                    // Some ROMs ship the engine but no zh-CN data pack; say so
                    // instead of playing silence.
                    error = "no_zh_voice";
                    emit("error", "", error, null);
                    return;
                }
                tts.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build());
                tts.setOnUtteranceProgressListener(listener);
                if (!voiceName.isEmpty()) applyVoice();
                tts.setSpeechRate(rate);
                ready = true;
                error = "";
                emit("ready", "", null, null);
                drainPending();
            }));
        } catch (Exception e) {
            starting = false;
            error = "init_failed";
            Log.e(TAG, "TextToSpeech init failed", e);
            emit("error", "", error, null);
        }
    }

    private void applyVoice() {
        try {
            for (Voice v : tts.getVoices()) {
                if (v.getName().equals(voiceName)) {
                    tts.setVoice(v);
                    return;
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "setVoice failed", e);
        }
    }

    private void drainPending() {
        while (ready && !pending.isEmpty()) {
            String[] item = pending.poll();
            pendingChars -= item[1].length();
            speakNow(item[0], item[1]);
        }
        if (pendingChars < 0) pendingChars = 0;
    }

    private void speakNow(String id, String text) {
        if (tts == null) return;
        acquireFocus();
        startSession();
        tts.setSpeechRate(rate);
        // Remembered before it is spoken, because everything that comes later —
        // skipping, resuming, recovering — needs the text to rebuild the queue.
        submitted.add(new Item(id, text));
        if (paused) paused = false;
        if (cursor < 0) cursor = submitted.size() - 1;
        Bundle params = new Bundle();
        int rc = tts.speak(text, TextToSpeech.QUEUE_ADD, params, id);
        if (rc == TextToSpeech.ERROR) {
            submitted.remove(submitted.size() - 1);
            emit("error", id, "speak_failed", null);
            return;
        }
        inflight++;
        lastProgressAt = System.currentTimeMillis();
    }

    private void stopInternal(String reason) {
        pending.clear();
        pendingChars = 0;
        inflight = 0;
        speakingSid = "";
        sessionActive = false;
        paused = false;
        resumeOnFocus = false;
        submitted.clear();
        cursor = -1;
        main.removeCallbacks(drainGrace);
        if (tts != null) {
            try {
                tts.stop();
            } catch (Exception e) {
                Log.w(TAG, "stop failed", e);
            }
        }
        abandonFocus();
        endSession();
        emit("idle", "", reason, null);
    }

    private final UtteranceProgressListener listener = new UtteranceProgressListener() {
        @Override
        public void onStart(String utteranceId) {
            // Every sentence refreshes the wake lock: it is held with a timeout
            // so a session that dies without a `clear` cannot strand it, and a
            // sentence starting is the one moment that proves we still need it.
            holdWakeLock();
            // The truth JS cannot get while it is frozen (see speakingSid).
            speakingSid = utteranceId == null ? "" : utteranceId;
            // Where the media buttons act, and the reset the watchdog needs.
            cursor = indexOf(utteranceId, cursor >= 0 ? cursor : 0);
            lastProgressAt = System.currentTimeMillis();
            emit("start", utteranceId, null, null);
        }

        @Override
        public void onDone(String utteranceId) {
            finished(utteranceId, null);
        }

        @Override
        public void onError(String utteranceId) {
            finished(utteranceId, "engine_error");
        }

        // API 26+. The strongest evidence that the engine is alive: a sentence
        // can run thirty seconds, and the watchdog must not mistake "reading a
        // long paragraph" for "the engine died".
        @Override
        public void onRangeStart(String utteranceId, int start, int end, int frame) {
            lastProgressAt = System.currentTimeMillis();
        }

        // API 23+: also fires for a stop(), so `finished` must tolerate the
        // duplicate report an onDone + onStop pair can produce.
        @Override
        public void onStop(String utteranceId, boolean interrupted) {
            if (interrupted) return;
        }
    };

    /** Position of `id` in the mirror, searching forward from `from` and then
     *  from the top: a skip rebuilds the list in the same order, but a repeated
     *  id (a chapter read twice) must not send the cursor backwards. */
    private int indexOf(String id, int from) {
        if (id == null) return cursor;
        for (int i = Math.max(0, from); i < submitted.size(); i++) {
            if (submitted.get(i).id.equals(id)) return i;
        }
        for (int i = 0; i < submitted.size(); i++) {
            if (submitted.get(i).id.equals(id)) return i;
        }
        return cursor;
    }

    private void finished(String utteranceId, String err) {
        if (err != null) {
            emit("error", utteranceId, err, null);
        } else {
            emit("done", utteranceId, null, null);
        }
        lastProgressAt = System.currentTimeMillis();
        if (inflight > 0) inflight--;
        if (inflight == 0 && pending.isEmpty()) {
            // Nothing is sounding and nothing is queued: whatever JS does next,
            // there is no sentence to point at.
            speakingSid = "";
            if (!paused) {
                // The queue is spent, so the mirror is too. Keeping it would let
                // a "next" after the book ended jump back into text the reader
                // has already heard.
                submitted.clear();
                cursor = -1;
            }
            // The queue ran dry, but the reader has not asked to stop: what
            // comes next is a chapter fetch and a re-render, and the process has
            // to stay awake and foreground through it. Dropping focus and the
            // service here (the old behaviour) meant the system could freeze us
            // in exactly the gap the next chapter had to be loaded in.
            if (sessionActive) main.postDelayed(drainGrace, DRAIN_GRACE_MS);
            emit("idle", "", "drained", null);
        }
    }

    /* --------------------------- audio focus / FGS -------------------------- */

    private void acquireFocus() {
        if (focusHeld || audioManager == null) return;
        int r;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (focusRequest == null) {
                focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                        .setAudioAttributes(new AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_MEDIA)
                                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                                .build())
                        .setOnAudioFocusChangeListener(focusListener)
                        .build();
            }
            r = audioManager.requestAudioFocus(focusRequest);
        } else {
            r = audioManager.requestAudioFocus(focusListener,
                    AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN);
        }
        focusHeld = r == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
    }

    private void abandonFocus() {
        if (!focusHeld || audioManager == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && focusRequest != null) {
            audioManager.abandonAudioFocusRequest(focusRequest);
        } else {
            audioManager.abandonAudioFocus(focusListener);
        }
        focusHeld = false;
    }

    /** The watchdog's body: a sentence that has been "in flight" for a minute
     *  without a single range callback means the engine stopped talking without
     *  telling us — a killed process, a lost audio route. Restart the current
     *  sentence instead of letting the page sit forever on a silent engine. */
    private void watchdogTick() {
        if (!watchdogOn) return;
        // The lock carries a timeout (a crash must not leave it behind), so
        // something has to keep refreshing it for as long as there is a
        // session. Only `speak()` and `startSession()` did — which is every
        // sentence for the phone's engine and exactly once for the online
        // voice, since that one plays an <audio> element and never speaks
        // through here. Ten minutes into a screen-off session the lock lapsed,
        // the CPU was free to suspend, and the whole app stopped writing
        // anything until the phone was picked up again.
        if (sessionActive && !paused) holdWakeLock();
        if (sessionActive && !paused && inflight > 0
                && System.currentTimeMillis() - lastProgressAt > STALL_MS) {
            Log.w(TAG, "engine silent for " + (System.currentTimeMillis() - lastProgressAt)
                    + "ms, restarting the sentence");
            emit("error", "", "engine_stalled", null);
            restartCurrent();
        }
        main.postDelayed(watchdog, 10_000);
    }

    /** Keeps the process alive (and the notification honest) while reading
     * continues with the screen off. Reused WailsForegroundService, which now
     * also carries the media session and the notification's buttons. */
    private void startSession() {
        holdWakeLock();
        if (!watchdogOn) {
            watchdogOn = true;
            main.postDelayed(watchdog, 10_000);
        }
        if (speakingSession) return;
        speakingSession = true;
        askForNotificationPermission();
        try {
            Intent i = new Intent(activity, WailsForegroundService.class);
            i.setAction(WailsForegroundService.ACTION_START);
            i.putExtra("title", "听书");
            i.putExtra("text", "正在朗读，返回应用可继续");
            i.putExtra("fgType", "media");
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                activity.startForegroundService(i);
            } else {
                activity.startService(i);
            }
        } catch (Exception e) {
            Log.w(TAG, "start FGS failed", e);
        }
    }

    /**
     * Holds the CPU awake for the session.
     *
     * The engine's own playback keeps the device from deep sleep while a
     * sentence is sounding, but 听书 also has to survive the silences — between
     * sentences while the next chapter is fetched, and across a chapter
     * boundary, which is a zip read, an HTML render and a re-measure. Those are
     * exactly the moments a suspended CPU turns "reading" into "stopped".
     *
     * Timeout, not an open-ended acquire: it is refreshed on every sentence
     * start, so a session that ends without a clean `clear` (a ROM killing the
     * page, a crash) cannot leave a wake lock behind.
     */
    private void holdWakeLock() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) activity.getSystemService(android.content.Context.POWER_SERVICE);
                if (pm == null) return;
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "epubmaker:listen");
                wakeLock.setReferenceCounted(false);
            }
            // Refreshing an already-held lock is cheap and extends the timeout.
            wakeLock.acquire(10 * 60 * 1000L);
        } catch (Exception e) {
            Log.w(TAG, "wake lock failed", e);
        }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Exception e) {
            Log.w(TAG, "wake lock release failed", e);
        }
    }

    /** Android 13+: without it the media notification may never be shown, and
     * an invisible foreground service is one a ROM is free to trim. */
    private void askForNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return;
        try {
            if (activity.checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                    != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                activity.requestPermissions(
                        new String[] { "android.permission.POST_NOTIFICATIONS" }, 7020);
            }
        } catch (Exception e) {
            Log.w(TAG, "notification permission request failed", e);
        }
    }

    private void endSession() {
        main.removeCallbacks(drainGrace);
        watchdogOn = false;
        main.removeCallbacks(watchdog);
        releaseWakeLock();
        if (!speakingSession) return;
        speakingSession = false;
        try {
            activity.stopService(new Intent(activity, WailsForegroundService.class));
        } catch (Exception e) {
            Log.w(TAG, "stop FGS failed", e);
        }
    }

    /* --------------------------------- events -------------------------------- */

    private void emit(String type, String sid, String code, JSONObject extra) {
        if (webView == null) return;
        try {
            JSONObject o = new JSONObject();
            o.put("type", type);
            if (sid != null) o.put("sid", sid);
            if (code != null) o.put("code", code);
            if (extra != null) o.put("extra", extra);
            final String js = "window.__epubTts&&window.__epubTts(" + o + ");";
            main.post(() -> {
                try {
                    webView.evaluateJavascript(js, null);
                } catch (Exception ignored) {
                }
            });
        } catch (Exception e) {
            Log.w(TAG, "emit failed", e);
        }
    }
}
