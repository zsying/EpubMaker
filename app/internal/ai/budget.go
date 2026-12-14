package ai

import (
	"net"
	"net/url"
	"strings"
)

// The context window is the one number every prompt budget is derived from.
// It belongs to the MODEL, not to the app, so it lives on each profile (see
// aiconfig) and travels into this package with the config.
//
// It is a client-side budget only. The OpenAI-compatible chat request has no
// such field, and Ollama's /v1 layer ignores num_ctx even when it is smuggled
// into the body (top-level or under "options"). Sending it would be a lie the
// reader could act on and be wrong about. The server's real window is set
// there — OLLAMA_CONTEXT_LENGTH or a Modelfile's PARAMETER num_ctx — and the
// settings page says so. This file only decides how much WE put in a request
// so that a small window is not overrun.
const (
	// DefaultContextLength is what an unset profile budgets against. 8192 is
	// the smallest window every provider in Presets() offers; picking the
	// smallest plausible value means a profile the reader never configured
	// under-sends rather than over-sends.
	DefaultContextLength = 8192
	MinContextLength     = 1024
	MaxContextLength     = 1_000_000
	// DefaultMaxTokens is the ceiling on one answer. Keep it: a sentence
	// breakdown is a JSON object with a segment per clause, and a reasoning
	// model may spend its whole budget thinking before it answers at all.
	DefaultMaxTokens = 4096
	minAnswerTokens  = 512
	// MessageOverhead covers role markers, separators and the tokens the
	// provider's chat template adds around each message. It is charged per
	// message by TranscriptTokens.
	MessageOverhead = 4
)

// ClampContextLength makes a hand-edited or untrusted value safe. Zero and
// negative mean "not configured" and resolve to the default.
func ClampContextLength(n int) int {
	if n <= 0 {
		return DefaultContextLength
	}
	if n < MinContextLength {
		return MinContextLength
	}
	if n > MaxContextLength {
		return MaxContextLength
	}
	return n
}

// ContextWindow is the window a request built from this config must fit in.
func (c Config) ContextWindow() int { return ClampContextLength(c.ContextLength) }

// AnswerTokensFor bounds one answer without eating the window. Half the
// window, capped at DefaultMaxTokens and floored at minAnswerTokens: at the
// default window that is exactly the old 4096 cap (no regression for hosted
// models), while a 4K local model gets 2048 instead of a cap that left no
// room for the question at all.
func AnswerTokensFor(window int) int {
	w := ClampContextLength(window)
	n := w / 2
	if n < minAnswerTokens {
		n = minAnswerTokens
	}
	if n > DefaultMaxTokens {
		n = DefaultMaxTokens
	}
	return n
}

// InputBudgetFor is how many tokens of messages one request may carry while
// still leaving the answer room to finish. A sixteenth of the window is held
// back on top: token estimates and chat-template overhead are approximations,
// and a request that is one token over is as rejected as one that is a
// thousand over.
func InputBudgetFor(window int) int {
	w := ClampContextLength(window)
	n := w - AnswerTokensFor(w) - w/16
	if n < minAnswerTokens {
		n = minAnswerTokens
	}
	return n
}

// EstimateTokens approximates a provider's tokenizer without shipping one.
// Deliberately pessimistic: one non-ASCII rune counts as 2 tokens (Llama
// tokenisers split uncommon Han characters into byte-level pieces), four
// ASCII characters as 1. Over-estimating costs a paragraph of grounding;
// under-estimating gets the whole request rejected.
func EstimateTokens(s string) int {
	quarters := 0
	for _, r := range s {
		quarters += runeQuarters(r)
	}
	return (quarters + 3) / 4
}

// TranscriptTokens is the estimated cost of a whole message list, including
// the per-message framing a chat template adds.
func TranscriptTokens(msgs []Message) int {
	n := 0
	for _, m := range msgs {
		n += EstimateTokens(m.Content) + MessageOverhead
	}
	return n
}

// TruncateToTokens cuts s at the first rune that would take it past
// maxTokens. It uses the same accumulation as EstimateTokens, so the returned
// prefix is guaranteed to fit the budget it was cut for.
func TruncateToTokens(s string, maxTokens int) (string, bool) {
	if maxTokens <= 0 {
		return s, false
	}
	runes := []rune(s)
	quarters := 0
	for i, r := range runes {
		q := runeQuarters(r)
		if (quarters+q+3)/4 > maxTokens {
			return string(runes[:i]), true
		}
		quarters += q
	}
	return s, false
}

// runeQuarters counts in quarter-token units so EstimateTokens and
// TruncateToTokens can share one opinion about a rune.
func runeQuarters(r rune) int {
	if r < 0x80 {
		return 1
	}
	return 8
}

// IsLocalBaseURL reports whether an endpoint is self-hosted. Local and
// private-network models pay for cold start (loading weights can take a
// minute on CPU), so they get a longer deadline than a hosted API. A hosted
// endpoint could sit on a private address too; the longer bound only costs a
// slower worst case there.
func IsLocalBaseURL(baseURL string) bool {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil {
		return false
	}
	host := u.Hostname()
	if host == "" {
		return false
	}
	if strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".local") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && (ip.IsLoopback() || ip.IsPrivate())
}
