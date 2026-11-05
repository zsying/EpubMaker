// Package html holds tiny HTML/XML string helpers used across the book,
// chapter, and EPUB-engine logic. They mirror server/src/epub/html.ts.
package html

import (
	"fmt"
	"net/url"
	"path"
	"regexp"
	"strings"
)

var bodyRe = regexp.MustCompile(`(?is)(<body[^>]*>)(.*?)(</body>)`)

var tagRe = regexp.MustCompile(`<[^>]*>`)
var wsRe = regexp.MustCompile(`\s+`)
var urlSchemeRe = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9+.\-]*:`)
var titleRe = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)
var hRe = regexp.MustCompile(`(?is)<h[1-3][^>]*>(.*?)</h[1-3]>`)
var svgHrefRe = regexp.MustCompile(`(?i)xlink:href\s*=\s*["']([^"']+)["']`)
var cssUrlRe = regexp.MustCompile(`(?i)url\(\s*['"]?([^'"()]+?)['"]?\s*\)`)

// urlAttrRe matches the attributes that point at a resource the reader has to
// inline as a data URL: src, poster, and the plain `data` attribute some epub3
// widgets use. `href` is deliberately absent — it is a destination, not a
// resource; see DocLinksToData. RE2 has no backreferences so we capture both
// quotes as separate groups and require them to match (q1 == q2) in the calling
// code before rewriting.
var urlAttrRe = regexp.MustCompile(`(\s(?:src|poster|data)\s*=\s*)(["'])([^"']*?)(["'])`)

// anchorTagRe matches a whole <a …> start tag. Link rewriting is scoped to it
// because `href` also appears on SVG <image>/<use>, where it really is a
// resource reference and must keep being inlined.
var anchorTagRe = regexp.MustCompile(`(?is)<a\b[^>]*>`)

// linkTagRe matches a whole <link …> start tag; relAttrRe the rel attribute
// inside one. A stylesheet link is the only pointer to a pre-paginated book's
// page pictures, so these two are how RenderChapter finds them.
var linkTagRe = regexp.MustCompile(`(?is)<link\b[^>]*>`)
var relAttrRe = regexp.MustCompile(`(?is)\srel\s*=\s*["']([^"']*)["']`)

// hrefAttrRe matches the href attribute inside one <a> tag.
var hrefAttrRe = regexp.MustCompile(`(\shref\s*=\s*)(["'])([^"']*?)(["'])`)

// ExtractBody returns the content of <body>…</body>, or the whole input if no
// body element is present.
func ExtractBody(s string) string {
	m := bodyRe.FindStringSubmatchIndex(s)
	if m == nil {
		return s
	}
	return s[m[4]:m[5]]
}

// ReplaceBody swaps the inner content of <body>, keeping the surrounding
// document. Falls back to wrapping the body in a fresh document.
func ReplaceBody(doc, body string) string {
	m := bodyRe.FindStringSubmatchIndex(doc)
	if m == nil {
		return WrapDocument("", body)
	}
	// FindStringSubmatchIndex: m[2]:m[3] is the opening tag, m[4]:m[5] the
	// content, m[6]:m[7] the closing tag. Slicing at m[2] (the start of the
	// opening tag) instead of m[3] dropped `<body class="…">` from every
	// chapter the editor saved, leaving a document with no body element at all.
	return doc[:m[3]] + body + doc[m[5]:]
}

// WrapDocument builds a minimal XHTML document around a body.
func WrapDocument(title, body string) string {
	if title == "" {
		title = "章节"
	}
	return fmt.Sprintf(`<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><meta charset="utf-8"/><title>%s</title></head>
<body>%s</body>
</html>`, title, body)
}

// EncodeHrefForURL percent-encodes each path segment of an href the same way
// JavaScript's encodeURIComponent does, so the frontend can build asset URLs
// that the server decodes with decodeURIComponent.
func EncodeHrefForURL(href string) string {
	segs := strings.Split(href, "/")
	for i, s := range segs {
		segs[i] = encodeURIComponent(s)
	}
	return strings.Join(segs, "/")
}

// NormalizeHref cleans a forward-slash href: drop fragment/query, decode
// percent-encoding, convert backslashes, collapse "."/"..", strip leading
// slashes and leading "../". Mirrors server/src/epub/html.ts normalizeHref.
func NormalizeHref(href string) string {
	if i := strings.IndexByte(href, '#'); i >= 0 {
		href = href[:i]
	}
	if i := strings.IndexByte(href, '?'); i >= 0 {
		href = href[:i]
	}
	if dec, err := url.PathUnescape(href); err == nil {
		href = dec
	}
	href = strings.ReplaceAll(href, "\\", "/")
	href = path.Clean(href)
	href = strings.TrimPrefix(href, "/")
	for strings.HasPrefix(href, "../") {
		href = href[3:]
	}
	return href
}

// ResolveHref resolves a (possibly relative) href against the file it appears
// in, returning a normalized zip-internal path. Absolute URLs, protocol-
// relative, and fragment-only references are returned unchanged.
func ResolveHref(fromFile, rel string) string {
	if isAbsURL(rel) || strings.HasPrefix(rel, "//") || strings.HasPrefix(rel, "#") {
		return rel
	}
	dir := path.Dir(fromFile)
	if dir == "." || dir == "" {
		return NormalizeHref(rel)
	}
	return NormalizeHref(path.Join(dir, rel))
}

func isAbsURL(s string) bool {
	return urlSchemeRe.MatchString(s)
}

// StripTags removes tags and decodes the common HTML entities, then collapses
// whitespace — matching server/src/epub/html.ts.
func StripTags(s string) string {
	s = tagRe.ReplaceAllString(s, "")
	s = strings.NewReplacer(
		"&nbsp;", " ",
		"&amp;", "&",
		"&lt;", "<",
		"&gt;", ">",
		"&quot;", "\"",
	).Replace(s)
	s = wsRe.ReplaceAllString(s, " ")
	return strings.TrimSpace(s)
}

// ExtractTitle guesses a title from <title> then the first h1-h3.
func ExtractTitle(xhtml string) string {
	if m := titleRe.FindStringSubmatch(xhtml); m != nil {
		if t := StripTags(m[1]); t != "" {
			return t
		}
	}
	if m := hRe.FindStringSubmatch(xhtml); m != nil {
		if t := StripTags(m[1]); t != "" {
			return t
		}
	}
	return ""
}

// EscapeXml escapes the five XML predefined entities.
func EscapeXml(s string) string {
	return strings.NewReplacer(
		"&", "&amp;",
		"<", "&lt;",
		">", "&gt;",
		`"`, "&quot;",
		"'", "&apos;",
	).Replace(s)
}

// RewriteResourceUrls rewrites relative resource URLs in htmlStr to absolute
// (served) URLs via resolver. resolver returns "" to keep the original link
// (e.g. when the target resource is missing). Fragment-only suffixes are
// preserved.
func RewriteResourceUrls(htmlStr, fromFile string, resolver func(string) string) string {
	var b strings.Builder
	last := 0
	for _, idx := range urlAttrRe.FindAllStringSubmatchIndex(htmlStr, -1) {
		full := htmlStr[idx[0]:idx[1]]
		prefix := htmlStr[idx[2]:idx[3]]
		q1 := htmlStr[idx[4]:idx[5]]
		val := htmlStr[idx[6]:idx[7]]
		q2 := htmlStr[idx[8]:idx[9]]
		b.WriteString(htmlStr[last:idx[0]])
		if q1 == q2 && val != "" && !isAbsURL(val) && !strings.HasPrefix(val, "//") && !strings.HasPrefix(val, "#") {
			target := ResolveHref(fromFile, val)
			if mapped := resolver(target); mapped != "" {
				hash := ""
				if i := strings.IndexByte(val, '#'); i >= 0 {
					hash = val[i:]
				}
				b.WriteString(prefix + q1 + mapped + hash + q1)
				last = idx[1]
				continue
			}
		}
		b.WriteString(full)
		last = idx[1]
	}
	b.WriteString(htmlStr[last:])
	return b.String()
}

// RelHref writes target as a path relative to the directory of fromFile — the
// inverse of ResolveHref. It is what makes a chapter body portable: a body
// lifted out of `text/part2/ch2.xhtml` and dropped into `text/ch1.xhtml` needs
// its `../images/x.png` re-expressed as `images/x.png`.
func RelHref(fromFile, target string) string {
	if isAbsURL(target) || strings.HasPrefix(target, "//") || strings.HasPrefix(target, "#") {
		return target
	}
	from := path.Dir(fromFile)
	if from == "." || from == "/" {
		from = ""
	}
	if from == "" {
		return path.Clean(target)
	}
	fromParts := strings.Split(from, "/")
	toParts := strings.Split(path.Clean(target), "/")
	same := 0
	for same < len(fromParts) && same < len(toParts) && fromParts[same] == toParts[same] {
		same++
	}
	out := make([]string, 0, len(fromParts)-same+len(toParts)-same)
	for i := same; i < len(fromParts); i++ {
		out = append(out, "..")
	}
	out = append(out, toParts[same:]...)
	if len(out) == 0 {
		return path.Base(target)
	}
	return strings.Join(out, "/")
}

// RebaseResourceUrls points the resource URLs in a body at the same resources
// they referred to before, from the directory of toFile. Same attributes and
// the same "only if we can resolve it" rule as RewriteResourceUrls.
func RebaseResourceUrls(s, fromFile, toFile string) string {
	out := RewriteResourceUrls(s, fromFile, func(target string) string {
		return RelHref(toFile, target)
	})
	// xlink:href is an SVG resource reference, and urlAttrRe leaves it alone
	// because it is spelled differently from src/data.
	return svgHrefRe.ReplaceAllStringFunc(out, func(m string) string {
		sub := svgHrefRe.FindStringSubmatch(m)
		if sub == nil {
			return m
		}
		val := sub[1]
		if val == "" || isAbsURL(val) || strings.HasPrefix(val, "//") || strings.HasPrefix(val, "#") {
			return m
		}
		return strings.Replace(m, val, RelHref(toFile, ResolveHref(fromFile, val)), 1)
	})
}

// RebaseDocLinks re-points the <a href> destinations in a body that will be
// read from toFile instead of fromFile. Fragment-only links are left alone:
// after a merge they point inside the merged document, which is where the
// reader wants them.
func RebaseDocLinks(s, fromFile, toFile string) string {
	if fromFile == toFile {
		return s
	}
	return anchorTagRe.ReplaceAllStringFunc(s, func(tag string) string {
		var b strings.Builder
		last := 0
		for _, idx := range hrefAttrRe.FindAllStringSubmatchIndex(tag, -1) {
			q1, q2 := tag[idx[4]:idx[5]], tag[idx[8]:idx[9]]
			if q1 != q2 {
				continue
			}
			val := tag[idx[6]:idx[7]]
			if val == "" || isAbsURL(val) || strings.HasPrefix(val, "//") || strings.HasPrefix(val, "#") {
				continue
			}
			target, frag := val, ""
			if i := strings.IndexByte(val, '#'); i >= 0 {
				target, frag = val[:i], val[i:]
			}
			if target == "" {
				continue
			}
			b.WriteString(tag[last:idx[0]])
			b.WriteString(` href=` + q1 + RelHref(toFile, ResolveHref(fromFile, target)) + frag + q1)
			last = idx[1]
		}
		if last == 0 {
			return tag
		}
		b.WriteString(tag[last:])
		return b.String()
	})
}

// anchorIdRe matches a real `id` attribute: whitespace before the name, so
// `data-id` and `xml:id` (preceded by '-' and ':') are left alone. RE2 has no
// backreferences, so the two quotes are captured separately.
var anchorIdRe = regexp.MustCompile(`(\s)id\s*=\s*(["'])([^"']+)(["'])`)

// IDs returns the id attribute values in s, in document order.
func IDs(s string) []string {
	var out []string
	for _, m := range anchorIdRe.FindAllStringSubmatch(s, -1) {
		out = append(out, m[3])
	}
	return out
}

// RenameIds gives s's ids a prefix where they would collide with `taken`, and
// re-points the fragments in s that refer to them. Every id in s — renamed or
// not — is added to `taken`.
//
// Merging chapters puts two documents' footnotes in one body. Both number them
// fn1, so after the merge every reference in the appended half jumped to the
// first half's note, which is a silent wrong answer rather than a missing one.
//
// Only fragment-only references are rewritten: `other.xhtml#fn1` points into a
// different document and must keep saying so.
func RenameIds(s string, taken map[string]bool, prefix string) string {
	renamed := map[string]string{}
	out := anchorIdRe.ReplaceAllStringFunc(s, func(tag string) string {
		m := anchorIdRe.FindStringSubmatch(tag)
		if m == nil {
			return tag
		}
		old := m[3]
		if !taken[old] {
			taken[old] = true
			return tag
		}
		next := prefix + old
		for taken[next] {
			next = "_" + next
		}
		taken[next] = true
		renamed[old] = next
		return m[1] + `id=` + m[2] + next + m[4]
	})
	if len(renamed) == 0 {
		return out
	}
	return anchorTagRe.ReplaceAllStringFunc(out, func(tag string) string {
		return hrefAttrRe.ReplaceAllStringFunc(tag, func(attr string) string {
			m := hrefAttrRe.FindStringSubmatch(attr)
			if m == nil || !strings.HasPrefix(m[3], "#") {
				return attr
			}
			next, ok := renamed[m[3][1:]]
			if !ok {
				return attr
			}
			return m[1] + m[2] + "#" + next + m[4]
		})
	})
}

// IdsToAnchors renames `id="x"` to `data-anc="x"` throughout a chapter body.
//
// The reader purifies chapter HTML with DOMPurify, which forbids `id`: an epub
// is free to ship id="root" or id="app" and hijack the host page's own
// selectors. But those ids are exactly what a table of contents points at
// (`#filepos330338`), so dropping them left every nav entry for a section
// inside a document landing on the top of that document. A data attribute
// carries the same anchor without the collision: DOMPurify keeps data-*
// untouched, and the reader looks anchors up by that name.
func IdsToAnchors(s string) string {
	var b strings.Builder
	last := 0
	for _, idx := range anchorIdRe.FindAllStringSubmatchIndex(s, -1) {
		ws, q1 := s[idx[2]:idx[3]], s[idx[4]:idx[5]]
		val, q2 := s[idx[6]:idx[7]], s[idx[8]:idx[9]]
		if q1 != q2 {
			continue
		}
		b.WriteString(s[last:idx[2]])
		b.WriteString(ws + `data-anc=` + q1 + val + q1)
		last = idx[1]
	}
	b.WriteString(s[last:])
	return b.String()
}

// DocLinksToData turns every <a href> into data-doc-href, resolving the target
// to a path inside the book (fragments kept as-is).
//
// Why not leave href alone: the old resource rewriter treated href like src and
// inlined the whole pointed-at document as a data URL. Nothing can display an
// XHTML data URL, and the reader purifies chapter HTML with DOMPurify, whose
// DATA_URI_TAGS does not include `a` — so the attribute was stripped and every
// footnote and cross-chapter link in every book became plain text. Keeping the
// original relative href would be worse, not better: a tap would navigate the
// WebView away from the app and throw away the React state.
//
// The reader owns navigation, so it gets a destination it can resolve: a path
// relative to the book root, or an absolute URL it will refuse to follow.
func DocLinksToData(s, fromFile string) string {
	return anchorTagRe.ReplaceAllStringFunc(s, func(tag string) string {
		var b strings.Builder
		last := 0
		for _, idx := range hrefAttrRe.FindAllStringSubmatchIndex(tag, -1) {
			q1, q2 := tag[idx[4]:idx[5]], tag[idx[8]:idx[9]]
			if q1 != q2 {
				continue
			}
			val := tag[idx[6]:idx[7]]
			// ResolveHref normalizes away the fragment, but for a document link
			// the fragment *is* the destination ("notes.xhtml#fn3" is a
			// footnote, not page one). Split it off and put it back.
			target, frag := val, ""
			if i := strings.IndexByte(val, '#'); i >= 0 {
				target, frag = val[:i], val[i:]
			}
			if target != "" {
				target = ResolveHref(fromFile, target)
			}
			b.WriteString(tag[last:idx[0]])
			b.WriteString(` data-doc-href=` + q1 + target + frag + q1)
			last = idx[1]
		}
		if last == 0 {
			return tag
		}
		b.WriteString(tag[last:])
		return b.String()
	})
}

// CollectReferences returns the set of internal resource paths referenced by
// src/href/poster/data and xlink:href attributes in htmlStr.
func CollectReferences(htmlStr, fromFile string) []string {
	seen := map[string]bool{}
	add := func(val string) {
		if val == "" || isAbsURL(val) || strings.HasPrefix(val, "//") || strings.HasPrefix(val, "#") {
			return
		}
		seen[ResolveHref(fromFile, val)] = true
	}
	for _, idx := range urlAttrRe.FindAllStringSubmatchIndex(htmlStr, -1) {
		if htmlStr[idx[4]:idx[5]] != htmlStr[idx[8]:idx[9]] {
			continue
		}
		add(htmlStr[idx[6]:idx[7]])
	}
	for _, m := range svgHrefRe.FindAllStringSubmatch(htmlStr, -1) {
		add(m[1])
	}
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	return out
}

// StylesheetLinks returns the hrefs of the document's <link rel="stylesheet">
// elements, in the order they appear and unresolved — the caller knows which
// file they came from.
func StylesheetLinks(doc string) []string {
	var out []string
	for _, tag := range linkTagRe.FindAllString(doc, -1) {
		rel := relAttrRe.FindStringSubmatch(tag)
		if rel == nil || !strings.Contains(strings.ToLower(rel[1]), "stylesheet") {
			continue
		}
		if h := hrefAttrRe.FindStringSubmatch(tag); h != nil && h[3] != "" {
			out = append(out, h[3])
		}
	}
	return out
}

// RuleBackgroundImage returns the url(...) that the stylesheet's rule for
// `selector` (written as it appears, e.g. "#page003") sets as a background.
//
// Pre-paginated EPUBs paint their pages this way — one absolutely positioned
// box per page whose picture is a CSS background — so this is the only place
// the picture is named at all. Grouped selectors (`#a, #b { … }`) are not
// handled: the shape only has to cover the converter output that exists.
func RuleBackgroundImage(css, selector string) string {
	re := regexp.MustCompile(`(?s)` + regexp.QuoteMeta(selector) + `\s*\{([^{}]*)\}`)
	m := re.FindStringSubmatch(css)
	if m == nil || !strings.Contains(strings.ToLower(m[1]), "background") {
		return ""
	}
	if u := cssUrlRe.FindStringSubmatch(m[1]); u != nil {
		return u[1]
	}
	return ""
}

// CollectCssReferences returns the set of internal resources referenced by
// url(...) expressions in a CSS string. `url(#gradient)` points inside the
// document (an SVG paint server), not at a file, so fragments are skipped the
// same way CollectReferences skips them.
func CollectCssReferences(css, fromFile string) []string {
	seen := map[string]bool{}
	for _, m := range cssUrlRe.FindAllStringSubmatch(css, -1) {
		val := m[1]
		if val == "" || isAbsURL(val) || strings.HasPrefix(val, "//") || strings.HasPrefix(val, "#") {
			continue
		}
		seen[ResolveHref(fromFile, val)] = true
	}
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	return out
}

func encodeURIComponent(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '!' || c == '~' || c == '*' || c == '\'' || c == '(' || c == ')' {
			b.WriteByte(c)
		} else {
			b.WriteString(fmt.Sprintf("%%%02X", c))
		}
	}
	return b.String()
}
