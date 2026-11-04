package html

import (
	"sort"
	"strings"
	"testing"
)

// These are the functions the reading and editing paths are built on: a chapter
// is stored as a whole document, shown as its <body>, edited as its <body> and
// written back into the document. Both halves of that round trip were at 0%
// coverage, which is exactly where "the text disappeared" comes from.

func TestExtractBody(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"body content only", "<html><body><p>x</p></body></html>", "<p>x</p>"},
		{"attributes on body are not content", `<html><body class="c"><p>x</p></body></html>`, "<p>x</p>"},
		{"uppercase and newlines", "<HTML><BODY>\n<p>x</p>\n</BODY></HTML>", "\n<p>x</p>\n"},
		{"no body element: the input is the body", "<p>bare</p>", "<p>bare</p>"},
		{"empty body", "<html><body></body></html>", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := ExtractBody(c.in); got != c.want {
				t.Errorf("got %q, want %q", got, c.want)
			}
		})
	}
}

func TestReplaceBody(t *testing.T) {
	doc := `<?xml version="1.0"?><html><head><title>t</title></head><body class="x"><p>old</p></body></html>`
	got := ReplaceBody(doc, "<p>new</p>")
	want := `<?xml version="1.0"?><html><head><title>t</title></head><body class="x"><p>new</p></body></html>`
	if got != want {
		t.Errorf("got  %q\nwant %q", got, want)
	}

	// A document with no <body> is not a wrapper we can trust: it gets a fresh
	// one, losing whatever it had. That is the fallback the editor relies on
	// when a chapter was stored as a fragment.
	wrapped := ReplaceBody("<p>fragment</p>", "<p>new</p>")
	if !strings.Contains(wrapped, "<body><p>new</p></body>") {
		t.Errorf("a bodyless document was not wrapped: %q", wrapped)
	}
}

// The property that matters for editing: whatever the editor sends back has to
// come out of the document unchanged. If this breaks, an edit silently writes a
// different body than the one on screen.
func TestBodyRoundTrip(t *testing.T) {
	bodies := []string{"<p>x</p>", `<p class="a">多行<br/>文本</p>`, ""}
	for _, body := range bodies {
		doc := WrapDocument("标题", body)
		if got := ExtractBody(doc); got != body {
			t.Errorf("WrapDocument → ExtractBody: got %q, want %q", got, body)
		}
		// And replacing with itself is a no-op.
		if got := ReplaceBody(doc, body); got != doc {
			t.Errorf("ReplaceBody(doc, same) changed the document")
		}
	}
	// Metadata of the document survives a body edit.
	doc := WrapDocument("原标题", "a")
	if got := ReplaceBody(doc, "b"); !strings.Contains(got, "<title>原标题</title>") {
		t.Errorf("the title was lost: %q", got)
	}
}

func TestWrapDocument(t *testing.T) {
	doc := WrapDocument("书名", "<p>x</p>")
	for _, want := range []string{
		`<?xml version="1.0" encoding="utf-8"?>`,
		`<html xmlns="http://www.w3.org/1999/xhtml">`,
		`<title>书名</title>`,
		`<body><p>x</p></body>`,
	} {
		if !strings.Contains(doc, want) {
			t.Errorf("document is missing %q: %s", want, doc)
		}
	}
	if !strings.Contains(WrapDocument("", "x"), "<title>章节</title>") {
		t.Error("an empty title should fall back to 章节")
	}
}

func TestExtractTitle(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"title wins", "<head><title>书名</title></head><h1>章名</h1>", "书名"},
		{"falls back to the first heading", "<h1>章名</h1><h2>节名</h2>", "章名"},
		{"entities are decoded", "<title>A &amp; B</title>", "A & B"},
		{"whitespace is collapsed", "<title>  a\n  b </title>", "a b"},
		{"empty title does not win", "<title> </title><h1>章名</h1>", "章名"},
		{"nothing to guess", "<p>正文</p>", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := ExtractTitle(c.in); got != c.want {
				t.Errorf("got %q, want %q", got, c.want)
			}
		})
	}
}

func TestStripTags(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"tags are removed", "<p>a<b>b</b></p>", "ab"},
		{"entities are decoded", "a&nbsp;b &lt;c&gt; &quot;d&quot;", "a b <c> \"d\""},
		{"whitespace collapses", "a \n\t  b", "a b"},
		{"a lone ampersand survives", "AT&T", "AT&T"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := StripTags(c.in); got != c.want {
				t.Errorf("got %q, want %q", got, c.want)
			}
		})
	}
}

// Everything written into an EPUB's XML goes through this, so a plain `&` must
// become `&amp;` exactly once — not `&amp;amp;`.
func TestEscapeXml(t *testing.T) {
	got := EscapeXml(`a & b < c > d "e" 'f'`)
	want := `a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;`
	if got != want {
		t.Errorf("got  %q\nwant %q", got, want)
	}
	if strings.Contains(EscapeXml("&"), "&amp;amp;") {
		t.Error("the ampersand was escaped twice")
	}
}

func TestEncodeHrefForURL(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"slashes separate segments", "text/ch1.xhtml", "text/ch1.xhtml"},
		{"spaces and unicode are percent-encoded per byte", "text/第一章 x.xhtml", "text/%E7%AC%AC%E4%B8%80%E7%AB%A0%20x.xhtml"},
		{"reserved characters stay reserved", "a.png?v=1#x", "a.png%3Fv%3D1%23x"},
		{"unreserved characters are left alone", "a-b_c.d!e~f", "a-b_c.d!e~f"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := EncodeHrefForURL(c.in); got != c.want {
				t.Errorf("got %q, want %q", got, c.want)
			}
		})
	}
}

func sorted(in []string) []string {
	out := append([]string(nil), in...)
	sort.Strings(out)
	return out
}

// CollectReferences is what the exporter uses to decide which files travel with
// a book. A relative src must be resolved against the document, and the same
// file referenced twice must appear once.
func TestCollectReferences(t *testing.T) {
	in := `<p><img src="../images/a.png"/></p><img src="../images/a.png"/>` +
		`<video poster="b.jpg"></video><object data="c.svg"></object>` +
		`<svg><image xlink:href="../images/d.png"/></svg>` +
		`<img src="https://example.com/e.png"/><img src="#frag"/>`
	got := sorted(CollectReferences(in, "text/ch1.xhtml"))
	want := []string{"images/a.png", "images/d.png", "text/b.jpg", "text/c.svg"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("got  %v\nwant %v", got, want)
	}
}

func TestCollectCssReferences(t *testing.T) {
	css := `@font-face{src:url("../fonts/x.woff2")} body{background:url('bg.png')}` +
		`a{background:url(https://example.com/y.png)} b{background:url(#gradient)}`
	got := sorted(CollectCssReferences(css, "styles/main.css"))
	want := []string{"fonts/x.woff2", "styles/bg.png"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("got  %v\nwant %v", got, want)
	}
}
