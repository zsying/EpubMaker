package app

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// TestTtsEdge talks to the real endpoint, so it is opt-in: the ordinary test
// run must not depend on Microsoft's servers being reachable, or on an
// undocumented protocol still working this month.
//
//	EPUBMAKER_TTS=1 go test ./internal/app -run TestTtsEdge -v
func TestTtsEdge(t *testing.T) {
	if os.Getenv("EPUBMAKER_TTS") == "" {
		t.Skip("set EPUBMAKER_TTS=1 to exercise the online voice")
	}
	b := &Backend{}
	for _, tc := range []struct {
		text string
		rate float64
	}{
		{"他抬起头，看见窗外的梧桐叶落了一地。", 1.0},
		{"第一章 山雨欲来", 1.25},
	} {
		b64, err := b.TtsEdge(tc.text, "zh-CN-XiaoxiaoNeural", tc.rate)
		if err != nil {
			t.Fatalf("TtsEdge(%q): %v", tc.text, err)
		}
		raw, err := base64.StdEncoding.DecodeString(b64)
		if err != nil {
			t.Fatalf("base64: %v", err)
		}
		// An mp3 frame starts with 0xFF (11 sync bits set).
		if len(raw) < 512 || raw[0] != 0xFF {
			t.Fatalf("not mp3: %d bytes, first % x", len(raw), raw[:2])
		}
		t.Logf("%q → %d bytes", tc.text, len(raw))
	}
}

func TestBuildSSML(t *testing.T) {
	got := buildSSML("zh-CN-XiaoxiaoNeural", 1.25, "a<b&c")
	want := "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>" +
		"<voice name='zh-CN-XiaoxiaoNeural'><prosody rate='+25%' pitch='+0Hz'>a&lt;b&amp;c</prosody></voice></speak>"
	if got != want {
		t.Fatalf("ssml:\n got %s\nwant %s", got, want)
	}
	// Slower than normal must not grow a sign the endpoint rejects.
	slow := buildSSML("v", 0.8, "x")
	if !strings.Contains(slow, "rate='-20%'") {
		t.Fatalf("slow rate: %s", slow)
	}
}

/* ------------------------- the connection the voice keeps ------------------------
   A listening session speaks one sentence every few seconds for as long as the
   reader keeps listening, and each of those used to be a fresh DNS lookup, TCP
   connect, TLS handshake and WebSocket upgrade: ~1.5s on a warm phone network,
   and 9-14s in the dark, when the radio is asleep and four of those dials are
   fired at once (see docs/troubleshooting.md, 听书). What is asserted here is
   the shape that removes that floor — one connection reused across sentences,
   re-dialled only when it is gone — measured by counting handshakes at a local
   server, so no assertion depends on Microsoft's endpoint still behaving. */

// fakeEdge stands in for the read-aloud endpoint. Every ssml frame is answered
// with one audio frame whose payload is the request's own SSML body, so a
// caller can prove it got *its* audio back and not a neighbour's.
type fakeEdge struct {
	*httptest.Server
	handshakes atomic.Int32
	turns      atomic.Int32
	// dropAfter turns the connection into a dead one once N turns are answered:
	// the server closes it, the way an idle endpoint does, and the client has to
	// notice on its next use.
	dropAfter int32
}

func newFakeEdge(t *testing.T, dropAfter int32) *fakeEdge {
	t.Helper()
	f := &fakeEdge{dropAfter: dropAfter}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		f.handshakes.Add(1)
		defer c.CloseNow()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		for {
			typ, data, err := c.Read(ctx)
			if err != nil {
				return
			}
			if typ != websocket.MessageText || !strings.Contains(string(data), "Path:ssml") {
				continue
			}
			body := string(data)
			if at := strings.Index(body, "\r\n\r\n"); at >= 0 {
				body = body[at+4:]
			}
			if err := c.Write(ctx, websocket.MessageBinary,
				edgeFrame("X-RequestId:"+edgeRequestID(string(data))+"\r\nPath:audio", []byte(body))); err != nil {
				return
			}
			if err := c.Write(ctx, websocket.MessageText,
				[]byte("X-RequestId:1\r\nPath:turn.end\r\n\r\n")); err != nil {
				return
			}
			n := f.turns.Add(1)
			if f.dropAfter > 0 && n%f.dropAfter == 0 {
				return // deferred CloseNow: the client's warm connection is gone
			}
		}
	}))
	t.Cleanup(f.Close)
	old := edgeEndpoint
	edgeEndpoint = strings.Replace(f.URL, "http://", "ws://", 1)
	t.Cleanup(func() { edgeEndpoint = old })
	// Each test starts with an empty pool: the previous test's server is gone,
	// and a warm connection to it must not be inherited.
	resetEdgePool()
	return f
}

// edgeFrame is the binary layout the endpoint answers with: a 2-byte big-endian
// header length, the ASCII headers, then the payload.
func edgeFrame(headers string, payload []byte) []byte {
	h := []byte(headers + "\r\n\r\n")
	out := make([]byte, 2+len(h)+len(payload))
	binary.BigEndian.PutUint16(out[:2], uint16(len(h)))
	copy(out[2:], h)
	copy(out[2+len(h):], payload)
	return out
}

// newSilentEdge stands in for a connection that goes quiet: the upgrade
// succeeds and the request frames are accepted, but no audio ever comes back.
// From the client's side a sleeping radio looks exactly like this — and the
// device log of 2026-11-16 07:48 has two turns sitting in that state, one for
// 8.2s and one for the full 45s budget, while the listener heard nothing.
func newSilentEdge(t *testing.T) *fakeEdge {
	t.Helper()
	f := &fakeEdge{}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		f.handshakes.Add(1)
		defer c.CloseNow()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		for {
			if _, _, err := c.Read(ctx); err != nil {
				return
			}
			// Deliberately no answer. Reading on keeps the socket open, so the
			// client is waiting on a live connection that never speaks.
		}
	}))
	t.Cleanup(f.Close)
	old := edgeEndpoint
	edgeEndpoint = strings.Replace(f.URL, "http://", "ws://", 1)
	t.Cleanup(func() { edgeEndpoint = old })
	resetEdgePool()
	return f
}

// edgeRequestID is the turn id out of a text frame's headers, so the audio
// frame can name the turn it belongs to — the way the real endpoint does.
func edgeRequestID(text string) string {
	const tag = "X-RequestId:"
	at := strings.Index(text, tag)
	if at < 0 {
		return ""
	}
	rest := text[at+len(tag):]
	if end := strings.IndexAny(rest, "\r\n"); end >= 0 {
		rest = rest[:end]
	}
	return rest
}

// speech is one sentence, decoded back out of the base64 the binding returns.
func speech(t *testing.T, b64 string) string {
	t.Helper()
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		t.Fatalf("base64: %v", err)
	}
	return string(raw)
}

// TestTtsEdgeGivesUpOnASilentTurn: a connection that takes the request and then
// goes quiet has to be abandoned in seconds, not waited on. The 2026-11-16
// device log has two turns in exactly that state — 8174ms and 45033ms — and the
// chapter went silent for over a minute because the prefetch window was sitting
// on them.
//
// The budget it must not spend is the connection's own 45s: that one has to
// cover a cold dial plus a long sentence, so it cannot also be the thing that
// notices a turn nobody is answering.
func TestTtsEdgeGivesUpOnASilentTurn(t *testing.T) {
	f := newSilentEdge(t)
	b := &Backend{}
	start := time.Now()
	_, err := b.TtsEdge("第一句。", "zh-CN-XiaoxiaoNeural", 1)
	took := time.Since(start)
	if err == nil {
		t.Fatal("a silent endpoint returned audio")
	}
	if took > 10*time.Second {
		t.Fatalf("waited %v on a silent turn (want the lease and its one redial to each "+
			"give up on the first frame, in seconds): %v", took, err)
	}
	t.Logf("gave up after %v over %d handshakes: %v", took.Round(time.Millisecond),
		f.handshakes.Load(), err)
}

// TestTtsEdgeReusesConnection: three sentences in a row are one handshake.
func TestTtsEdgeReusesConnection(t *testing.T) {
	f := newFakeEdge(t, 0)
	b := &Backend{}
	texts := []string{"第一句。", "第二句。", "第三句。"}
	for _, text := range texts {
		got, err := b.TtsEdge(text, "zh-CN-XiaoxiaoNeural", 1)
		if err != nil {
			t.Fatalf("TtsEdge(%q): %v", text, err)
		}
		if !strings.Contains(speech(t, got), text) {
			t.Fatalf("TtsEdge(%q) returned someone else's audio: %q", text, speech(t, got))
		}
	}
	if n := f.handshakes.Load(); n != 1 {
		t.Fatalf("%d handshakes for %d sentences, want 1 — the connection is dialled once and kept",
			n, len(texts))
	}
}

// TestTtsEdgeRedialsAfterTheEndpointHungUp: a kept connection can be closed
// while it sits idle (rooms are rebuilt, the edge service recycles). The next
// sentence must redial instead of failing the session.
func TestTtsEdgeRedialsAfterTheEndpointHungUp(t *testing.T) {
	f := newFakeEdge(t, 1) // the server drops the connection after every turn
	b := &Backend{}
	for i, text := range []string{"第一句。", "第二句。", "第三句。"} {
		got, err := b.TtsEdge(text, "zh-CN-XiaoxiaoNeural", 1)
		if err != nil {
			t.Fatalf("sentence %d (%q): %v", i+1, text, err)
		}
		if !strings.Contains(speech(t, got), text) {
			t.Fatalf("sentence %d returned the wrong audio", i+1)
		}
	}
	// Three turns over three connections: the client had to redial after each
	// drop. Not a pool failure — a pool that reused a dead socket would have
	// returned an error on sentence 2 instead.
	if n := f.handshakes.Load(); n != 3 {
		t.Fatalf("%d handshakes, want 3 (one per dropped connection)", n)
	}
}

// TestTtsEdgeConcurrentSentences: the player prefetches several sentences at
// once, so one connection cannot be shared by two callers — the frames would
// interleave and each caller would read the other's audio. Whatever the pool
// does, every caller must get its own sentence back.
func TestTtsEdgeConcurrentSentences(t *testing.T) {
	f := newFakeEdge(t, 0)
	b := &Backend{}
	texts := []string{"甲句。", "乙句。", "丙句。", "丁句。"}
	var wg sync.WaitGroup
	errs := make([]error, len(texts))
	for i, text := range texts {
		wg.Add(1)
		go func(i int, text string) {
			defer wg.Done()
			got, err := b.TtsEdge(text, "zh-CN-XiaoxiaoNeural", 1)
			if err != nil {
				errs[i] = err
				return
			}
			if !strings.Contains(speech(t, got), text) {
				errs[i] = errMismatch(text, speech(t, got))
			}
		}(i, text)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("sentence %q: %v", texts[i], err)
		}
	}
	if n := f.handshakes.Load(); n > int32(len(texts)) {
		t.Fatalf("%d handshakes for %d concurrent sentences — a caller is dialling more than once", n, len(texts))
	}
}

func errMismatch(want, got string) error {
	return &mismatch{want: want, got: got}
}

type mismatch struct{ want, got string }

func (m *mismatch) Error() string { return "wrong audio for " + m.want + ": " + m.got }

// TestEdgeTokenV2 pins the token against values produced by edge-tts 7.3.1
// itself. This is the only way to know the port is faithful: the server answers
// a wrong token with a bare 403, so a broken port looks exactly like a blocked
// network.
func TestEdgeTokenV2(t *testing.T) {
	cases := []struct {
		unix int64
		want string
	}{
		{0, "52BC7A17B50DFEC9-28C4394775C8751CD2F6859C030C06DB1489ACAB3B3A7651831FC26895177ED6"},
		{1735689600, "54404AFE67C9B44A-E72E51D8B4F5F75E9A96B7E20D7877227455BC310433BD30C817CD54A1D9313E"},
		{1761811200, "CDBC8DA8D19264A6-B0EE9C4A551818E636FF177AD6DA9C097422EA96E81BACBF9D24B9631D0AA8EB"},
	}
	for _, c := range cases {
		if got := edgeTokenV2(c.unix, edgeTTSToken); got != c.want {
			t.Errorf("edgeTokenV2(%d):\n got %s\nwant %s", c.unix, got, c.want)
		}
	}
}
