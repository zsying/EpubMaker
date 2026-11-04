package ai

import (
	"strings"
	"testing"
)

func TestContextWindowDefaultsAndClamps(t *testing.T) {
	cases := []struct {
		name string
		in   int
		want int
	}{
		{"unset", 0, DefaultContextLength},
		{"negative from a hand-edited file", -7, DefaultContextLength},
		{"below the floor", 500, MinContextLength},
		{"above the ceiling", MaxContextLength + 1, MaxContextLength},
		{"a real 4K model", 4096, 4096},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := (Config{ContextLength: c.in}).ContextWindow(); got != c.want {
				t.Errorf("ContextWindow(%d) = %d, want %d", c.in, got, c.want)
			}
		})
	}
}

// The estimator is deliberately pessimistic: a budget that is too small
// costs a paragraph, one that is too large gets the whole request rejected.
func TestEstimateTokensIsPessimistic(t *testing.T) {
	if got := EstimateTokens(strings.Repeat("a", 400)); got != 100 {
		t.Errorf("400 ASCII chars = %d tokens, want 100", got)
	}
	if got := EstimateTokens(strings.Repeat("字", 100)); got != 200 {
		t.Errorf("100 Han runes = %d tokens, want 200", got)
	}
	mixed := "中文 mixed text"
	if got := EstimateTokens(mixed); got < 4 {
		t.Errorf("mixed text = %d tokens, want at least 2 per Han rune", got)
	}
}

// The answer cap and the input budget must never add up to more than the
// window, at any window. This is the invariant that a 4096 max_tokens on a
// 4096-token Ollama model broke.
func TestTheAnswerAndTheInputShareOneWindow(t *testing.T) {
	for _, window := range []int{1024, 2048, 4096, 8192, 16384, 128000} {
		ans, in := AnswerTokensFor(window), InputBudgetFor(window)
		if ans+in > ClampContextLength(window) {
			t.Errorf("window %d: answer %d + input %d overflows", window, ans, in)
		}
		if ans > DefaultMaxTokens {
			t.Errorf("window %d: answer cap %d exceeds the absolute ceiling", window, ans)
		}
	}
	// A hosted profile that never set the field keeps the old behaviour.
	if got := AnswerTokensFor(DefaultContextLength); got != DefaultMaxTokens {
		t.Errorf("default answer cap = %d, want %d (no cloud regression)", got, DefaultMaxTokens)
	}
	// A 4K local model must not be handed the old 4096-token answer cap.
	if got := AnswerTokensFor(4096); got >= 4096 {
		t.Errorf("4K answer cap = %d, want it well below the window", got)
	}
}

func TestTruncateToTokensAgreesWithTheEstimator(t *testing.T) {
	texts := []string{
		strings.Repeat("a", 5000),
		strings.Repeat("字", 5000),
		strings.Repeat("abc中文\n", 500),
	}
	for _, s := range texts {
		for _, n := range []int{100, 500, 2000} {
			cut, truncated := TruncateToTokens(s, n)
			if !strings.HasPrefix(s, cut) {
				t.Errorf("cut is not a prefix of the original (n=%d)", n)
			}
			if EstimateTokens(s) <= n {
				if truncated || cut != s {
					t.Errorf("a text that fits was cut (n=%d)", n)
				}
				continue
			}
			if !truncated {
				t.Fatalf("a text of %d tokens was not cut at n=%d", EstimateTokens(s), n)
			}
			if got := EstimateTokens(cut); got > n {
				t.Errorf("cut is %d tokens, budget was %d", got, n)
			}
			if len([]rune(cut)) >= len([]rune(s)) {
				t.Errorf("nothing was actually dropped (n=%d)", n)
			}
		}
	}
}

func TestTranscriptTokensChargesFramingPerMessage(t *testing.T) {
	msgs := []Message{{Role: "system", Content: "sys"}, {Role: "user", Content: "hi"}}
	want := EstimateTokens("sys") + MessageOverhead + EstimateTokens("hi") + MessageOverhead
	if got := TranscriptTokens(msgs); got != want {
		t.Errorf("TranscriptTokens = %d, want %d", got, want)
	}
}

// A local model pays for cold start. Detection must cover loopback, LAN
// addresses (the phone reaches Ollama over the LAN, not on localhost) and
// .local names, while a hosted URL keeps the short deadline.
func TestLocalEndpointsGetTheLongerDeadline(t *testing.T) {
	local := []string{
		"http://localhost:11434/v1",
		"http://127.0.0.1:11434/v1",
		"http://192.168.1.9:11434/v1",
		"http://10.0.0.4:11434/v1",
		"http://[::1]:11434/v1",
		"http://ollama.local:11434/v1",
	}
	for _, u := range local {
		if got := timeoutFor(u); got != localRequestTimeout {
			t.Errorf("timeoutFor(%q) = %v, want the local bound", u, got)
		}
	}
	hosted := []string{
		"https://api.openai.com/v1",
		"https://api.deepseek.com/v1",
		"http://8.8.8.8:11434/v1",
		"not a url",
		"",
	}
	for _, u := range hosted {
		if got := timeoutFor(u); got != requestTimeout {
			t.Errorf("timeoutFor(%q) = %v, want the hosted bound", u, got)
		}
	}
	if localRequestTimeout <= requestTimeout {
		t.Errorf("the local bound (%v) must be longer than the hosted one (%v)",
			localRequestTimeout, requestTimeout)
	}
}
