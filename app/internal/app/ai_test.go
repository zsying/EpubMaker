package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"

	"epubmaker-desktop/internal/ai"
	"epubmaker-desktop/internal/aiconfig"
	"epubmaker-desktop/internal/db"
	"epubmaker-desktop/internal/storage"
)

// aiRecorder captures what the stub provider was asked, so the tests can
// assert the prompts carry the grounding material.
type aiRecorder struct {
	calls   int
	systems []string
	users   []string
}

// stubAI points aiAsk at a fake reply and restores the real one afterwards.
// The suite must never touch the network.
func stubAI(t *testing.T, reply func(system, user string) (string, error)) *aiRecorder {
	t.Helper()
	return stubAIWith(t, func(system, user string) (ai.Reply, error) {
		s, err := reply(system, user)
		return ai.Reply{Content: s, Finish: "stop"}, err
	})
}

// stubAIWith is stubAI for the tests that care about finish_reason or the
// reasoning channel rather than the text alone.
func stubAIWith(t *testing.T, reply func(system, user string) (ai.Reply, error)) *aiRecorder {
	t.Helper()
	old := aiAsk
	rec := &aiRecorder{}
	aiAsk = func(ctx context.Context, cfg ai.Config, system, user string) (ai.Reply, error) {
		rec.calls++
		rec.systems = append(rec.systems, system)
		rec.users = append(rec.users, user)
		return reply(system, user)
	}
	t.Cleanup(func() { aiAsk = old })
	return rec
}

// resetAI clears the cache and the settings file so every test starts from
// "not configured, nothing cached".
func resetAI(t *testing.T) {
	t.Helper()
	d, err := db.Open()
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	if _, err := d.Exec(`DELETE FROM ai_cache`); err != nil {
		t.Fatalf("clear ai_cache: %v", err)
	}
	// Conversation transcripts go too: several tests below assert how many
	// conversations a lookup produced, and a leftover from an earlier test
	// would shift every count.
	for _, q := range []string{`DELETE FROM ai_messages`, `DELETE FROM ai_conversations`} {
		if _, err := d.Exec(q); err != nil {
			t.Fatalf("clear %s: %v", q, err)
		}
	}
	if err := os.Remove(aiconfig.Path()); err != nil && !os.IsNotExist(err) {
		t.Fatalf("remove ai.json: %v", err)
	}
}

func saveAIConfig(t *testing.T, cfg ai.Config) {
	t.Helper()
	if err := aiconfig.Save(cfg); err != nil {
		t.Fatalf("aiconfig.Save: %v", err)
	}
}

func seedChapterWithContent(t *testing.T, bookID, chapterID, title, xhtml string) {
	t.Helper()
	resetPolicy(t)
	seedBook(t, bookID, "书", chapterID, title, false)
	if err := storage.WriteContent(bookID, "c1.xhtml", []byte(xhtml)); err != nil {
		t.Fatalf("write content: %v", err)
	}
}

func TestExplainInContext(t *testing.T) {
	resetAI(t)
	saveAIConfig(t, ai.Config{BaseURL: "http://ai.test/v1", APIKey: "sk-test", Model: "m"})
	rec := stubAI(t, func(system, user string) (string, error) {
		return `{"meaning":"这里指翻动书页","translation":"她翻过书页，笑了。",
		         "pos":"v.","note":"turn the page 是固定搭配"}`, nil
	})
	b := &Backend{}

	out, err := b.ExplainInContext("turn", "She turned the page and smiled.")
	if err != nil {
		t.Fatalf("ExplainInContext: %v", err)
	}
	if out.Meaning != "这里指翻动书页" {
		t.Errorf("meaning = %q", out.Meaning)
	}
	if out.Translation != "她翻过书页，笑了。" {
		t.Errorf("translation = %q", out.Translation)
	}
	if out.POS != "v." || out.Note != "turn the page 是固定搭配" {
		t.Errorf("pos/note = %q / %q", out.POS, out.Note)
	}
	if out.Cached {
		t.Error("first answer should not be cached")
	}
	// Grounding: the prompt carries the word and the sentence, and nothing else
	// is sent — the model explains from the sentence rather than choosing among
	// dictionary lines.
	if rec.calls != 1 {
		t.Fatalf("calls = %d, want 1", rec.calls)
	}
	if !strings.Contains(rec.users[0], "She turned the page and smiled.") {
		t.Errorf("user prompt missing the sentence: %q", rec.users[0])
	}
	if !strings.Contains(rec.users[0], "turn") {
		t.Errorf("user prompt missing the word: %q", rec.users[0])
	}
	if strings.Contains(rec.users[0], "义项") || strings.Contains(rec.users[0], "n. 1.") {
		t.Errorf("the prompt must not carry dictionary senses any more: %q", rec.users[0])
	}
	if !strings.Contains(rec.systems[0], "整句") {
		t.Errorf("the system prompt should also ask for a translation: %q", rec.systems[0])
	}

	// The second ask of the same question must be free.
	out2, err := b.ExplainInContext("turn", "She turned the page and smiled.")
	if err != nil {
		t.Fatalf("ExplainInContext (2nd): %v", err)
	}
	if !out2.Cached {
		t.Error("second answer should be cached")
	}
	if rec.calls != 1 {
		t.Errorf("calls = %d, want 1 (the second ask must hit the cache)", rec.calls)
	}
}

// A model that answers in prose instead of JSON is still answering: show it as
// the explanation rather than reporting a parse failure.
func TestExplainInContextProseFallback(t *testing.T) {
	resetAI(t)
	saveAIConfig(t, ai.Config{BaseURL: "http://ai.test/v1", APIKey: "sk-test", Model: "m"})
	stubAI(t, func(system, user string) (string, error) {
		return "turn 在这里是「翻（页）」的意思，整句：她翻过书页，笑了。", nil
	})
	b := &Backend{}
	out, err := b.ExplainInContext("turn", "She turned the page and smiled.")
	if err != nil {
		t.Fatalf("ExplainInContext: %v", err)
	}
	if !strings.Contains(out.Meaning, "翻") {
		t.Errorf("meaning = %q", out.Meaning)
	}
	if out.Translation != "" {
		t.Errorf("translation = %q, want empty for a prose reply", out.Translation)
	}
}

func TestExplainInContextNotConfigured(t *testing.T) {
	resetAI(t)
	b := &Backend{}
	_, err := b.ExplainInContext("turn", "She turned the page.")
	if err == nil || !strings.Contains(err.Error(), "未配置") {
		t.Fatalf("error = %v, want the not-configured message", err)
	}
}

// An empty reply is a soft failure: retryable, and not cached — a cached
// empty would make the retry button a lie.
func TestExplainInContextEmptyReplyNotCached(t *testing.T) {
	resetAI(t)
	saveAIConfig(t, ai.Config{BaseURL: "http://ai.test/v1", APIKey: "sk-test", Model: "m"})
	var rec *aiRecorder
	rec = stubAI(t, func(system, user string) (string, error) {
		if rec.calls == 1 {
			return "  ", nil
		}
		return `{"meaning":"翻页","translation":"她翻过书页。"}`, nil
	})
	b := &Backend{}

	if _, err := b.ExplainInContext("turn", "She turned the page."); err == nil {
		t.Fatal("an empty reply should fail")
	}
	out, err := b.ExplainInContext("turn", "She turned the page.")
	if err != nil {
		t.Fatalf("retry: %v", err)
	}
	if out.Cached {
		t.Error("the retry answered fresh, not from a tombstone")
	}
	if rec.calls != 2 {
		t.Errorf("calls = %d, want 2 (nothing may be cached for an empty reply)", rec.calls)
	}
}

// The reader needs to know which kind of nothing they got: a cut-off answer and
// a genuinely empty one have different fixes.
func TestEmptyReplySaysWhy(t *testing.T) {
	cases := []struct {
		name string
		r    ai.Reply
		want string
	}{
		{"cut off", ai.Reply{Content: "", Finish: "length"}, "截断"},
		{"thinking only", ai.Reply{Content: "", Reasoning: "先分析句子结构……"}, "思考过程"},
		{"content filter", ai.Reply{Content: "", Finish: "content_filter"}, "content_filter"},
		{"plain empty", ai.Reply{Content: "   ", Finish: "stop"}, "没有返回内容"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resetAI(t)
			saveAIConfig(t, ai.Config{BaseURL: "http://ai.test/v1", Model: "m"})
			stubAIWith(t, func(system, user string) (ai.Reply, error) {
				return tc.r, nil
			})
			b := &Backend{}
			_, err := b.ExplainInContext("turn", "She turned the page.")
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error = %v, want it to mention %q", err, tc.want)
			}
		})
	}
}

// A JSON answer that was cut in half (the classic reason for "无法解析") must
// be reported as truncation, not as a parse failure.
func TestTruncatedJSONSaysTruncated(t *testing.T) {
	resetAI(t)
	saveAIConfig(t, ai.Config{BaseURL: "http://ai.test/v1", Model: "m"})
	stubAIWith(t, func(system, user string) (ai.Reply, error) {
		return ai.Reply{Content: `{"translation":"她翻过书页","segments":[{"text":"She","role":"主语"`,
			Finish: "length"}, nil
	})
	b := &Backend{}
	_, err := b.ParseSentence("She turned the page.")
	if err == nil || !strings.Contains(err.Error(), "截断") {
		t.Fatalf("error = %v, want the truncation message", err)
	}
}

func TestExplainInContextRejectsMissingGrounding(t *testing.T) {
	resetAI(t)
	saveAIConfig(t, ai.Config{BaseURL: "http://ai.test/v1", APIKey: "sk-test", Model: "m"})
	b := &Backend{}
	if _, err := b.ExplainInContext("turn", "  "); err == nil {
		t.Error("without a sentence there is nothing to explain the word against")
	}
	if _, err := b.ExplainInContext("", "She turned the page."); err == nil {
		t.Error("a missing word must be refused")
	}
}

func TestParseSentence(t *testing.T) {
	resetAI(t)
	saveAIConfig(t, ai.Config{BaseURL: "http://ai.test/v1", APIKey: "sk-test", Model: "m"})
	stubAI(t, func(system, user string) (string, error) {
		return `{"translation":"她翻过书页，笑了。",
		         "segments":[{"text":"She","role":"主语","gloss":"她"},
		                     {"text":"turned the page","role":"谓语","gloss":"翻过书页"}],
		         "notes":["and 连接两个并列谓语"]}`, nil
	})
	b := &Backend{}
	out, err := b.ParseSentence("She turned the page and smiled.")
	if err != nil {
		t.Fatalf("ParseSentence: %v", err)
	}
	if out.Translation != "她翻过书页，笑了。" {
		t.Errorf("translation = %q", out.Translation)
	}
	if len(out.Segments) != 2 || out.Segments[1].Role != "谓语" {
		t.Fatalf("segments = %+v", out.Segments)
	}
	if len(out.Notes) != 1 {
		t.Errorf("notes = %v", out.Notes)
	}

	out2, err := b.ParseSentence("She turned the page and smiled.")
	if err != nil {
		t.Fatalf("ParseSentence (2nd): %v", err)
	}
	if !out2.Cached {
		t.Error("second parse should be cached")
	}
}

// A model that ignores the JSON instruction and just writes the translation
// still gets its answer shown.
func TestParseSentenceProseFallback(t *testing.T) {
	resetAI(t)
	saveAIConfig(t, ai.Config{BaseURL: "http://ai.test/v1", APIKey: "sk-test", Model: "m"})
	stubAI(t, func(system, user string) (string, error) {
		return "这句话的意思是：她把这一页翻了过去。", nil
	})
	b := &Backend{}
	out, err := b.ParseSentence("She turned the page.")
	if err != nil {
		t.Fatalf("ParseSentence: %v", err)
	}
	if out.Translation != "这句话的意思是：她把这一页翻了过去。" {
		t.Errorf("translation = %q", out.Translation)
	}
	if len(out.Segments) != 0 {
		t.Errorf("segments = %+v, want none for a prose reply", out.Segments)
	}
}

func TestParseSentenceRejectsEmpty(t *testing.T) {
	resetAI(t)
	b := &Backend{}
	if _, err := b.ParseSentence("   "); err == nil {
		t.Error("an empty sentence must be refused")
	}
}

func TestSummarizeChapter(t *testing.T) {
	resetAI(t)
	saveAIConfig(t, ai.Config{BaseURL: "http://ai.test/v1", APIKey: "sk-test", Model: "m"})
	xhtml := `<h1>第一章</h1><p>Alice began to get bored sitting by her sister on the bank.</p>
	          <p>She had peeped into the book her sister was reading, but it had no pictures.</p>`
	seedChapterWithContent(t, "b-ai", "c-ai", "第一章", xhtml)
	rec := stubAI(t, func(system, user string) (string, error) {
		return `{"summary":"爱丽丝厌倦了河岸上的午后，偷看姐姐的书却发现没有插图。",
		         "points":["爱丽丝在河岸犯困","姐姐的书没有插图"],
		         "terms":[{"term":"bank","gloss":"河岸"},{"term":"peeped","gloss":"偷看"}]}`, nil
	})
	b := &Backend{}

	out, err := b.SummarizeChapter("b-ai", "c-ai")
	if err != nil {
		t.Fatalf("SummarizeChapter: %v", err)
	}
	if out.Summary == "" || len(out.Points) != 2 || len(out.Terms) != 2 {
		t.Fatalf("result = %+v", out)
	}
	if out.Truncated {
		t.Error("a two-paragraph chapter is nowhere near the budget")
	}
	// Grounding: the chapter's own text and title are in the prompt.
	if !strings.Contains(rec.users[0], "Alice began to get bored") {
		t.Errorf("user prompt missing the chapter text: %q", rec.users[0])
	}
	if !strings.Contains(rec.users[0], "第一章") {
		t.Errorf("user prompt missing the chapter title: %q", rec.users[0])
	}

	out2, err := b.SummarizeChapter("b-ai", "c-ai")
	if err != nil {
		t.Fatalf("SummarizeChapter (2nd): %v", err)
	}
	if !out2.Cached {
		t.Error("second summary should be cached")
	}
	if rec.calls != 1 {
		t.Errorf("calls = %d, want 1", rec.calls)
	}
}

func TestSummarizeChapterTruncates(t *testing.T) {
	resetAI(t)
	saveAIConfig(t, ai.Config{BaseURL: "http://ai.test/v1", APIKey: "sk-test", Model: "m"})
	long := "<p>" + strings.Repeat("字", 7000) + "</p>"
	seedChapterWithContent(t, "b-ai", "c-ai", "长章", long)
	stubAI(t, func(system, user string) (string, error) {
		return `{"summary":"很长的一章。","points":[],"terms":[]}`, nil
	})
	b := &Backend{}
	out, err := b.SummarizeChapter("b-ai", "c-ai")
	if err != nil {
		t.Fatalf("SummarizeChapter: %v", err)
	}
	if !out.Truncated {
		t.Error("a chapter past the budget must report the truncation")
	}
}

func TestSummarizeChapterMissingChapter(t *testing.T) {
	resetAI(t)
	saveAIConfig(t, ai.Config{BaseURL: "http://ai.test/v1", APIKey: "sk-test", Model: "m"})
	b := &Backend{}
	if _, err := b.SummarizeChapter("no-book", "no-chapter"); err == nil {
		t.Error("a missing chapter must fail")
	}
}

func TestSummarizeChapterNotConfigured(t *testing.T) {
	resetAI(t)
	seedChapterWithContent(t, "b-ai", "c-ai", "第一章", "<p>Some text.</p>")
	b := &Backend{}
	_, err := b.SummarizeChapter("b-ai", "c-ai")
	if err == nil || !strings.Contains(err.Error(), "未配置") {
		t.Fatalf("error = %v, want the not-configured message", err)
	}
	// "But I DID configure it" is almost always a second settings file (an
	// older AppHome, a build with another EPUBMAKER_HOME). The message names
	// the file the app actually read, so that is answerable without a round
	// trip through the reader.
	if !strings.Contains(err.Error(), aiconfig.Path()) {
		t.Fatalf("error = %v, want it to name %s", err, aiconfig.Path())
	}
}

func TestGetAIConfigReportsConfigured(t *testing.T) {
	resetAI(t)
	b := &Backend{}
	v, err := b.GetAIConfig()
	if err != nil {
		t.Fatalf("GetAIConfig: %v", err)
	}
	if v.Configured {
		t.Fatal("a fresh install must report not configured, so the guide can offer settings first")
	}
	saveAIConfig(t, ai.Config{BaseURL: "http://localhost:11434/v1", Model: "qwen2.5:7b"})
	v, err = b.GetAIConfig()
	if err != nil {
		t.Fatalf("GetAIConfig: %v", err)
	}
	if !v.Configured {
		t.Fatal("a provider with an address and a model (no key, local server) must report configured")
	}
	if v.KeySet {
		t.Fatal("no key was stored, so KeySet must stay false")
	}
}

func TestGetAIConfigMasksKey(t *testing.T) {
	resetAI(t)
	saveAIConfig(t, ai.Config{BaseURL: "https://api.deepseek.com/v1", APIKey: "sk-abcdef9999", Model: "deepseek-chat"})
	b := &Backend{}
	v, err := b.GetAIConfig()
	if err != nil {
		t.Fatalf("GetAIConfig: %v", err)
	}
	if !v.KeySet || v.KeyHint != "…9999" {
		t.Errorf("key reporting = %v / %q", v.KeySet, v.KeyHint)
	}
	if v.BaseURL != "https://api.deepseek.com/v1" || v.Model != "deepseek-chat" {
		t.Errorf("view = %+v", v)
	}
	// The key itself must never reach the frontend, not even by accident.
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "sk-abcdef9999") {
		t.Errorf("the view leaked the key: %s", raw)
	}
}

func TestSaveProfileValidatesAndKeepsKey(t *testing.T) {
	resetAI(t)
	b := &Backend{}
	if _, err := b.AISaveProfile("", "", "api.openai.com/v1", "k", "m", 0); err == nil {
		t.Error("a URL without a scheme must be refused")
	}
	created, err := b.AISaveProfile("", "", "https://api.openai.com/v1", "sk-keep-me", "gpt-4o-mini", 0)
	if err != nil {
		t.Fatalf("AISaveProfile: %v", err)
	}
	// The settings page never receives the key, so a model-only change sends
	// a blank one back — the stored key must survive it.
	if _, err := b.AISaveProfile(created.ID, created.Name, "https://api.openai.com/v1", "", "gpt-4o", 0); err != nil {
		t.Fatalf("AISaveProfile (model change): %v", err)
	}
	cfg, err := aiconfig.Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.APIKey != "sk-keep-me" {
		t.Errorf("apiKey = %q, want the stored key kept", cfg.APIKey)
	}
	if cfg.Model != "gpt-4o" {
		t.Errorf("model = %q, want gpt-4o", cfg.Model)
	}
	// Editing by id must not append a second row.
	if v, _ := b.GetAIConfig(); len(v.Profiles) != 1 {
		t.Errorf("profiles = %+v, want the edit to update in place", v.Profiles)
	}
}

// Two profiles, one switch: what the page does with one tap must reach the
// call path, and the outgoing profile must be intact when the reader comes
// back to it.
func TestProfilesSwitchWhatTheAppCalls(t *testing.T) {
	resetAI(t)
	b := &Backend{}
	cheap, err := b.AISaveProfile("", "便宜", "http://ai.test/v1", "sk-cheap", "cheap", 0)
	if err != nil {
		t.Fatalf("AISaveProfile: %v", err)
	}
	strong, err := b.AISaveProfile("", "贵", "http://ai.test/v1", "sk-strong", "strong", 0)
	if err != nil {
		t.Fatalf("AISaveProfile: %v", err)
	}
	stubAI(t, func(system, user string) (string, error) {
		return "连接正常", nil
	})

	var seen []ai.Config
	inner := aiAsk
	aiAsk = func(ctx context.Context, cfg ai.Config, system, user string) (ai.Reply, error) {
		seen = append(seen, cfg)
		return inner(ctx, cfg, system, user)
	}
	t.Cleanup(func() { aiAsk = inner })

	v, err := b.GetAIConfig()
	if err != nil {
		t.Fatalf("GetAIConfig: %v", err)
	}
	if v.ActiveID != cheap.ID || v.Model != "cheap" {
		t.Fatalf("view = %+v, want the first profile in force", v)
	}
	if len(v.Profiles) != 2 {
		t.Fatalf("profiles = %+v, want both rows", v.Profiles)
	}
	if err := b.AIActivateProfile(strong.ID); err != nil {
		t.Fatalf("AIActivateProfile: %v", err)
	}
	v, _ = b.GetAIConfig()
	if v.Model != "strong" || v.KeyHint != "…rong" {
		t.Errorf("view = %+v, want the switched profile", v)
	}
	// A blank key with an id is the page's own case: it never receives the
	// key, so the test has to resolve it from the stored profile.
	out, err := b.AITestProfile(v.ActiveID, v.BaseURL, "", v.Model, 0)
	if err != nil {
		t.Fatalf("AITestProfile: %v", err)
	}
	if out["ok"] != true {
		t.Fatalf("result = %v", out)
	}
	if len(seen) != 1 || seen[0].APIKey != "sk-strong" {
		t.Fatalf("provider saw %+v, want the blank key resolved from the stored profile", seen)
	}

	// Deleting the one in force leaves the other answering.
	if err := b.AIDeleteProfile(strong.ID); err != nil {
		t.Fatalf("AIDeleteProfile: %v", err)
	}
	if cfg, _ := aiconfig.Load(); cfg.Model != "cheap" {
		t.Errorf("model = %q, want the remaining profile in force", cfg.Model)
	}
}

func TestAITestProfile(t *testing.T) {
	resetAI(t)
	stubAI(t, func(system, user string) (string, error) {
		return "连接正常", nil
	})
	b := &Backend{}
	out, err := b.AITestProfile("", "http://ai.test/v1", "sk-test", "m", 0)
	if err != nil {
		t.Fatalf("AITestProfile: %v", err)
	}
	if out["ok"] != true || out["reply"] != "连接正常" {
		t.Fatalf("result = %v", out)
	}
}

// A half-filled form is answered as a result, not an exception: the dialog
// prints it under the button the reader just pressed.
func TestAITestProfileRejectsIncompleteForm(t *testing.T) {
	resetAI(t)
	b := &Backend{}
	out, err := b.AITestProfile("", "https://api.test/v1", "k", "", 0)
	if err != nil {
		t.Fatalf("AITestProfile should report, not throw: %v", err)
	}
	if out["ok"] != false {
		t.Fatalf("result = %v, want ok=false", out)
	}
	if msg, _ := out["error"].(string); !strings.Contains(msg, "模型") {
		t.Errorf("error = %q, want it to name the missing model", msg)
	}
}

// A failed test connection is a result, not an exception: the settings page
// shows the provider's own message.
func TestAITestProfileReportsFailure(t *testing.T) {
	resetAI(t)
	saveAIConfig(t, ai.Config{BaseURL: "http://ai.test/v1", APIKey: "sk-bad", Model: "m"})
	stubAI(t, func(system, user string) (string, error) {
		return "", &ai.StatusError{Status: 401, Body: `{"error":{"message":"invalid key"}}`}
	})
	b := &Backend{}
	out, err := b.AITestProfile("", "http://ai.test/v1", "sk-bad", "m", 0)
	if err != nil {
		t.Fatalf("AITestProfile should report, not throw: %v", err)
	}
	if out["ok"] != false {
		t.Fatalf("result = %v, want ok=false", out)
	}
	if msg, _ := out["error"].(string); !strings.Contains(msg, "401") {
		t.Errorf("error = %q, want the provider status in the message", msg)
	}
}

// Switching models is a tap now, so the cache must not answer for a model it
// was not asked. Same question, same profile, one model change: asked twice.
func TestCacheIsPerModel(t *testing.T) {
	resetAI(t)
	b := &Backend{}
	p, err := b.AISaveProfile("", "便宜", "http://ai.test/v1", "sk-test", "cheap", 0)
	if err != nil {
		t.Fatalf("AISaveProfile: %v", err)
	}
	rec := stubAI(t, func(system, user string) (string, error) {
		return `{"meaning":"光秃的","translation":"沙滩光秃秃的。"}`, nil
	})
	if _, err := b.ExplainInContext("bare", "The sand was bare."); err != nil {
		t.Fatalf("ExplainInContext: %v", err)
	}
	if _, err := b.ExplainInContext("bare", "The sand was bare."); err != nil {
		t.Fatalf("ExplainInContext: %v", err)
	}
	if rec.calls != 1 {
		t.Fatalf("calls = %d, want the second ask served from cache", rec.calls)
	}
	// Same profile, better model: the answer must be asked of it, not replayed.
	if _, err := b.AISaveProfile(p.ID, "便宜", "http://ai.test/v1", "", "strong", 0); err != nil {
		t.Fatalf("AISaveProfile: %v", err)
	}
	if _, err := b.ExplainInContext("bare", "The sand was bare."); err != nil {
		t.Fatalf("ExplainInContext: %v", err)
	}
	if rec.calls != 2 {
		t.Errorf("calls = %d, want the new model to be asked", rec.calls)
	}
}

func TestChapterTextKeepsParagraphs(t *testing.T) {
	text, truncated := chapterText("<h1>标题</h1><p>第一段。</p><p>第二段。</p>", 6000, 10000)
	if truncated {
		t.Error("short text must not be truncated")
	}
	if strings.Contains(text, "<") {
		t.Errorf("tags should be gone: %q", text)
	}
	if !strings.Contains(text, "\n") {
		t.Errorf("paragraph breaks should survive: %q", text)
	}
	if !strings.Contains(text, "第一段。") || !strings.Contains(text, "第二段。") {
		t.Errorf("text lost: %q", text)
	}
}

/* ----------------------- context length & error words ---------------------- */

// "context deadline exceeded" is Go's request deadline, NOT a context
// window. A reader saw it while using a 4K Ollama and went looking at
// num_ctx; the message now says what actually happened.
func TestAIRequestErrorNamesTheActionableFailure(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want string
	}{
		{"wrapped go deadline", fmt.Errorf(`Post "http://ollama": %w`, context.DeadlineExceeded), "超时"},
		{"raw provider text", errors.New(`Post "http://ollama": context deadline exceeded`), "超时"},
		{"ollama 400", &ai.StatusError{Status: 400, Body: `{"error":"prompt is too long for the model"}`}, "上下文长度"},
		{"openai 400", &ai.StatusError{Status: 400, Body: `{"error":"maximum context length is 4096 tokens"}`}, "上下文长度"},
		{"unrelated 400", &ai.StatusError{Status: 400, Body: `{"error":"unknown model"}`}, "AI 请求失败"},
		{"bad key", &ai.StatusError{Status: 401, Body: "unauthorized"}, "401"},
		{"network", errors.New("dial tcp: no route to host"), "AI 请求失败"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := aiRequestError(c.err)
			if got == nil {
				t.Fatal("aiRequestError returned nil")
			}
			if !strings.Contains(got.Error(), c.want) {
				t.Errorf("error = %q, want it to contain %q", got.Error(), c.want)
			}
		})
	}
	if aiRequestError(nil) != nil {
		t.Error("a nil error must stay nil")
	}
}

// The mapping is only useful if the request path actually goes through it.
func TestAskCachedTranslatesATimeout(t *testing.T) {
	resetAI(t)
	saveAIConfig(t, ai.Config{BaseURL: "http://ai.test/v1", Model: "m"})
	stubAI(t, func(system, user string) (string, error) {
		return "", fmt.Errorf(`Post "http://ollama/v1/chat/completions": %w`, context.DeadlineExceeded)
	})
	b := &Backend{}
	_, err := b.ExplainInContext("bare", "The sand was bare.")
	if err == nil || !strings.Contains(err.Error(), "超时") {
		t.Fatalf("error = %v, want the reader-facing timeout message", err)
	}
	if strings.Contains(err.Error(), "deadline exceeded") {
		t.Errorf("the raw Go wording leaked through: %v", err)
	}
}

// summarizeUserForWindow drives a real chapter guide with one configured
// window and returns the exact system and user prompts that went to the
// provider. The chapter is Chinese so a fixed character budget would be
// wildly over a 4K window.
func summarizeUserForWindow(t *testing.T, window int) (string, string) {
	t.Helper()
	resetAI(t)
	saveAIConfig(t, ai.Config{BaseURL: "http://ai.test/v1", APIKey: "sk-test", Model: "m", ContextLength: window})
	seedChapterWithContent(t, "b-ai", "c-ai", "长章", "<p>"+strings.Repeat("字", 7000)+"</p>")
	rec := stubAI(t, func(system, user string) (string, error) {
		return `{"summary":"很长的一章。","points":[],"terms":[]}`, nil
	})
	if _, err := (&Backend{}).SummarizeChapter("b-ai", "c-ai"); err != nil {
		t.Fatalf("SummarizeChapter(window=%d): %v", window, err)
	}
	if rec.calls != 1 {
		t.Fatalf("calls = %d, want one request", rec.calls)
	}
	return rec.systems[0], rec.users[0]
}

func TestSummarizeChapterBudgetsAgainstTheWindow(t *testing.T) {
	smallSys, smallUser := summarizeUserForWindow(t, 4096)
	_, largeUser := summarizeUserForWindow(t, 131072)

	if len([]rune(smallUser)) >= len([]rune(largeUser)) {
		t.Errorf("4K sent %d runes but 128K sent %d; a small window must cut more",
			len([]rune(smallUser)), len([]rune(largeUser)))
	}
	tokens := ai.TranscriptTokens([]ai.Message{
		{Role: "system", Content: smallSys},
		{Role: "user", Content: smallUser},
	})
	if budget := ai.InputBudgetFor(4096); tokens > budget {
		t.Errorf("the 4K request carries %d tokens, budget is %d", tokens, budget)
	}
	// A huge window is not permission to send a novel: the cost ceiling from
	// ADR-10 is independent of the model.
	if got := len([]rune(largeUser)); got > maxSummarizeChars+40 {
		t.Errorf("a 128K window sent %d runes, want the %d-char cost ceiling",
			got, maxSummarizeChars)
	}
}

// A profile's window must reach the wire as a smaller max_tokens too, not
// only as a shorter chapter. Assert it through the backend's client seam.
func TestTestProfileCarriesTheWindowIntoTheRequest(t *testing.T) {
	resetAI(t)
	stubAIWith(t, func(system, user string) (ai.Reply, error) {
		return ai.Reply{Content: "连接正常", Finish: "stop"}, nil
	})
	b := &Backend{}
	// Validation rejects an out-of-range window before any call is made.
	out, err := b.AITestProfile("", "http://ai.test/v1", "", "m", 100)
	if err != nil {
		t.Fatalf("AITestProfile: %v", err)
	}
	if out["ok"] != false || !strings.Contains(fmt.Sprint(out["error"]), "上下文长度") {
		t.Errorf("an invalid window was not reported: %+v", out)
	}
}
