package app

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"

	"epubmaker-desktop/internal/logx"
	"epubmaker-desktop/internal/netx"
)

// 听书音色: the online "high quality" engine.
//
// The phone's own TTS engine (see TtsBridge.java on the Android side) is free,
// offline and unlimited, but it sounds like 2010. Microsoft's neural voices are
// the ones every Chinese reading app uses for 听书, and the read-aloud endpoint
// behind Edge's 大声朗读 serves them without an API key.
//
// Worth being honest about what this is: an undocumented endpoint, not a public
// API. It can start requiring a new token, or refuse the connection outright,
// with no notice — which is why it is the OPTIONAL second engine and never the
// one the reader depends on. The system engine stays the default.
const (
	edgeTTSToken   = "6A5AA1D4EAFF4E9FB37E23D68491D6F4"
	edgeTTSOrigin  = "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold"
	edgeTTSVersion = "2-143.0.3650.75"
	edgeTTSAgent   = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
		"(KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0"

	// slowSynthMS is where a synthesis becomes worth a log line of its own. A
	// warm sentence on a decent network is 200-500ms; past this the gap between
	// two sentences is long enough to be heard.
	slowSynthMS = 1500
)

// edgeEndpoint is where the voice is dialled. A variable rather than a constant
// of the URL builder because the tests stand their own server in its place: the
// handshake count is the one number that says whether a session reuses its
// connection, and that has to be measured without Microsoft in the loop.
var edgeEndpoint = "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1"

// EdgeVoice is one selectable online voice, as the settings sheet lists it.
type EdgeVoice struct {
	Name  string `json:"name"`
	Label string `json:"label"`
}

// edgeVoices is a curated list, not the full catalogue: the endpoint exposes
// hundreds of locales, and a picker is useful only if it is short.
var edgeVoices = []EdgeVoice{
	{"zh-CN-XiaoxiaoNeural", "晓晓 · 女声，亲和"},
	{"zh-CN-YunxiNeural", "云希 · 男声，年轻"},
	{"zh-CN-YunjianNeural", "云健 · 男声，浑厚"},
	{"zh-CN-XiaoyiNeural", "晓伊 · 女声，活泼"},
	{"zh-CN-YunyangNeural", "云扬 · 男声，播报"},
	{"zh-CN-liaoning-XiaobeiNeural", "晓北 · 女声，东北话"},
	{"zh-CN-shaanxi-XiaoniNeural", "晓妮 · 女声，陕西话"},
}

// EdgeVoices lists the online voices the settings sheet offers.
func (b *Backend) EdgeVoices() []EdgeVoice { return edgeVoices }

// TtsEdge speaks one sentence with an online neural voice and returns the audio
// as base64 mp3.
//
// Base64 rather than a file path or a URL: the caller plays it through an
// <audio> element, and a data URL keeps the whole thing inside the existing
// binding surface — no second asset server, no cache directory to clean up.
// Sentences are ~60 characters, so the payload is a few tens of KB.
//
// `rate` is a multiplier (1.0 = normal), the same unit the system engine takes.
//
// Every request lands in the on-device log: a failure logs its stage and the
// real error (the toast can only say 请求失败), and a slow one logs how long it
// took. The frontend adds the reader-side numbers — silence between sentences,
// cache hits — so a week of real listening is enough to decide what to tune.
func (b *Backend) TtsEdge(text, voice string, rate float64) (out string, err error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return "", fmt.Errorf("没有要朗读的文字")
	}
	if voice == "" {
		voice = edgeVoices[0].Name
	}
	if rate <= 0 || rate > 3 {
		rate = 1
	}

	start := time.Now()
	defer func() {
		ms := time.Since(start).Milliseconds()
		chars := strconv.Itoa(utf8.RuneCountInString(text))
		if err != nil {
			logx.Event(logx.LevelWarn, "tts", "edge failed",
				"chars", chars, "voice", voice,
				"ms", strconv.FormatInt(ms, 10), "err", err.Error())
			return
		}
		if ms >= slowSynthMS {
			logx.Event(logx.LevelDebug, "tts", "edge slow",
				"chars", chars, "voice", voice,
				"ms", strconv.FormatInt(ms, 10),
				"kb", strconv.Itoa(len(out)*3/4/1024))
		}
	}()

	// 20s: the hard ceiling on one sentence, cold dial and transfer included. It
	// is not the thing that notices a turn nobody is answering — edgeFirstFrame
	// does that — so it can stay generous.
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	conn, err := edgeLease(ctx)
	if err != nil {
		return "", fmt.Errorf("连接语音服务失败: %w", err)
	}
	out, err = edgeSynth(ctx, conn, voice, rate, text)
	if err == nil {
		edgeReturn(conn)
		return out, nil
	}
	conn.close()
	// A kept connection is warm but not guaranteed alive — the endpoint recycles
	// idle ones — so a failure on the lease gets one fresh dial. One, not a loop:
	// a network that is really gone must be reported, not retried in circles.
	fresh, dialErr := edgeDial(ctx)
	if dialErr != nil {
		return "", fmt.Errorf("%w（重拨也失败: %v）", err, dialErr)
	}
	out, err = edgeSynth(ctx, fresh, voice, rate, text)
	if err != nil {
		fresh.close()
		return "", err
	}
	edgeReturn(fresh)
	return out, nil
}

// edgeLease takes an idle connection, or dials a new one when there is none.
func edgeLease(ctx context.Context) (*edgeConn, error) {
	select {
	case e := <-edgeIdle:
		if time.Since(e.opened) < edgeConnMaxAge {
			return e, nil
		}
		e.close()
	default:
	}
	return edgeDial(ctx)
}

// edgeReturn puts a connection back for the next sentence, or closes it when it
// is too old to trust or the pool is full.
func edgeReturn(e *edgeConn) {
	if e == nil {
		return
	}
	if time.Since(e.opened) >= edgeConnMaxAge {
		e.close()
		return
	}
	select {
	case edgeIdle <- e:
	default:
		e.close()
	}
}

func edgeDial(ctx context.Context) (*edgeConn, error) {
	conn, _, err := websocket.Dial(ctx, edgeURL(), &websocket.DialOptions{
		HTTPHeader: edgeHeaders(),
		HTTPClient: &http.Client{Transport: netx.Transport(false)},
	})
	if err != nil {
		return nil, err
	}
	conn.SetReadLimit(8 << 20)
	return &edgeConn{c: conn, opened: time.Now()}, nil
}

// edgeSynth is one turn on an open connection: the speech.config frame, the
// ssml frame, then audio until turn.end.
//
// The request id is matched on the way in as well as out: a connection that
// served the previous sentence can still deliver a late frame of it, and on a
// shared connection that frame would be read as this sentence's audio.
func edgeSynth(ctx context.Context, e *edgeConn, voice string, rate float64, text string) (string, error) {
	conn := e.c
	reqID := randHex(16)
	if err := writeEdgeText(ctx, conn, "X-Timestamp:"+edgeStamp()+"\r\n"+
		"Content-Type:application/json; charset=utf-8\r\n"+
		"Path:speech.config\r\n\r\n"+
		`{"context":{"synthesis":{"audio":{"metadataoptions":`+
		`{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},`+
		`"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}`); err != nil {
		return "", fmt.Errorf("语音服务握手失败: %w", err)
	}

	ssml := buildSSML(voice, rate, text)
	if err := writeEdgeText(ctx, conn, "X-RequestId:"+reqID+"\r\n"+
		"Content-Type:application/ssml+xml\r\n"+
		"X-Timestamp:"+edgeStamp()+"\r\n"+
		"Path:ssml\r\n\r\n"+ssml); err != nil {
		return "", fmt.Errorf("语音服务请求失败: %w", err)
	}

	var audio []byte
	// The first frame is what proves this turn is being served. A socket can be
	// open, have swallowed the request, and never speak: an idle connection the
	// endpoint has quietly dropped, a half-open TCP the phone's radio lost while
	// it slept. Nothing on that socket returns a read error by itself, so waiting
	// on the sentence's whole budget is how a dead turn turns into silence you
	// can hear — 8174ms and then 45033ms in the 2026-11-16 log, which together
	// held the prefetch window for over a minute.
	readCtx, firstFrame := context.WithTimeout(ctx, edgeFirstFrame)
	defer firstFrame()
	waiting := true
	for {
		typ, data, err := conn.Read(readCtx)
		if err != nil {
			if len(audio) > 0 {
				// The stream can be cut after the last audio frame; what was
				// received is still a playable mp3.
				break
			}
			if waiting {
				return "", fmt.Errorf("语音服务没有回音: %w", err)
			}
			return "", fmt.Errorf("语音服务无响应: %w", err)
		}
		if waiting {
			// Anything at all — turn.start, the first audio frame — means the
			// connection is alive, so the rest of the turn gets the full budget.
			waiting = false
			readCtx = ctx
			firstFrame()
		}
		if typ == websocket.MessageBinary {
			if chunk, header, ok := edgeAudioChunk(data); ok {
				// A frame that names another turn is a leftover of the sentence
				// this connection served before; frames that name no turn at
				// all are accepted, since the header set is the endpoint's call,
				// not ours.
				if !strings.Contains(header, "X-RequestId:") || strings.Contains(header, reqID) {
					audio = append(audio, chunk...)
				}
			}
			continue
		}
		if bytesHasPath(data, "Path:turn.end") {
			break
		}
	}
	if len(audio) == 0 {
		return "", fmt.Errorf("语音服务未返回音频")
	}
	return base64.StdEncoding.EncodeToString(audio), nil
}

/* -------------------------------- protocol -------------------------------- */

func edgeURL() string {
	return fmt.Sprintf("%s?TrustedClientToken=%s&ConnectionId=%s&Sec-MS-GEC=%s&Sec-MS-GEC-Version=%s",
		edgeEndpoint, edgeTTSToken, randHex(16), edgeTokenV2(time.Now().Unix(), edgeTTSToken), edgeTTSVersion)
}

/* ----------------------------- connection reuse -----------------------------
   A sentence used to cost a whole connection: DNS, TCP, TLS and the WebSocket
   upgrade, per sentence, for the length of a listening session. On a warm
   network that is the 1.5s floor every "edge slow" line shows; with the screen
   off it is 9-14s, because the radio has to wake for each of the four dials the
   prefetch window fires at once. The endpoint keeps serving requests on an open
   connection (one ssml frame in, one turn's audio out, repeat), so the dial is
   paid once and the rest of the chapter rides on it.

   A tiny pool, not a single connection: the player prefetches several sentences
   concurrently, and two writers on one WebSocket interleave their frames — each
   caller would read the other's audio. A connection is leased to one caller at
   a time and put back afterwards. */

const (
	// edgePoolMax is how many connections may sit idle. The player's window is
	// four sentences, so three is enough to cover a burst and small enough that
	// walking away leaves nothing to clean up.
	edgePoolMax = 3
	// edgeConnMaxAge retires a connection before the handshake token behind its
	// URL (Sec-MS-GEC, bucketed per five minutes) can age out. Unknown endpoint:
	// a connection that lived too long is more likely to be refused than
	// reused, and re-dialling once every few minutes costs nothing.
	edgeConnMaxAge = 4 * time.Minute
	// edgeFirstFrame is how long a turn may go without answering at all. A warm
	// sentence starts streaming well inside a second (the slowest in the
	// 2026-11-16 log is 1002ms end to end), so this is a connection question,
	// not a speed one: past it the turn is assumed to be on a socket that will
	// never speak, and one redial is far cheaper than the silence.
	edgeFirstFrame = 2500 * time.Millisecond
)

type edgeConn struct {
	c      *websocket.Conn
	opened time.Time
}

func (e *edgeConn) close() {
	if e != nil && e.c != nil {
		e.c.CloseNow()
	}
}

var edgeIdle = make(chan *edgeConn, edgePoolMax)

// resetEdgePool drops every idle connection. Tests move the endpoint between
// cases; a warm connection to the previous server would be inherited.
func resetEdgePool() {
	for {
		select {
		case e := <-edgeIdle:
			e.close()
		default:
			return
		}
	}
}

func edgeHeaders() http.Header {
	h := http.Header{}
	h.Set("Origin", edgeTTSOrigin)
	h.Set("User-Agent", edgeTTSAgent)
	h.Set("Pragma", "no-cache")
	h.Set("Cache-Control", "no-cache")
	h.Set("Accept-Encoding", "gzip, deflate, br")
	h.Set("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
	return h
}

// edgeStamp is the Date header the endpoint expects, in the one format it
// accepts.
func edgeStamp() string {
	return time.Now().UTC().Format("Mon Jan 02 2006 15:04:05 GMT+0000 (Coordinated Universal Time)")
}

func writeEdgeText(ctx context.Context, conn *websocket.Conn, msg string) error {
	return conn.Write(ctx, websocket.MessageText, []byte(msg))
}

// edgeAudioChunk pulls the mp3 bytes out of a binary frame: a 2-byte big-endian
// header length, the ASCII headers, then the audio. The headers come back too,
// because they name the turn the audio belongs to — see edgeSynth.
func edgeAudioChunk(data []byte) (audio []byte, header string, ok bool) {
	if len(data) < 2 {
		return nil, "", false
	}
	hlen := int(binary.BigEndian.Uint16(data[:2]))
	if hlen <= 0 || 2+hlen > len(data) {
		return nil, "", false
	}
	h := string(data[2 : 2+hlen])
	if !strings.Contains(h, "Path:audio") {
		return nil, "", false
	}
	return data[2+hlen:], h, true
}

func bytesHasPath(data []byte, path string) bool {
	// Text frames are headers + "\r\n\r\n" + body; the path marker is in the
	// headers, and the body may be large, so only the head is inspected.
	head := data
	if len(head) > 2048 {
		head = head[:2048]
	}
	return strings.Contains(string(head), path)
}

func buildSSML(voice string, rate float64, text string) string {
	pct := int(math.Round((rate - 1) * 100))
	sign := "+"
	if pct < 0 {
		sign = ""
	}
	return fmt.Sprintf(
		"<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>"+
			"<voice name='%s'><prosody rate='%s%d%%' pitch='+0Hz'>%s</prosody></voice></speak>",
		voice, sign, pct, xmlEscape(text))
}

func xmlEscape(s string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&apos;")
	return r.Replace(s)
}

func randHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
}
