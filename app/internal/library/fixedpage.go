package library

import (
	"regexp"
	"strconv"
	"strings"

	"epubmaker-desktop/internal/html"
	"epubmaker-desktop/internal/mime"
	"epubmaker-desktop/internal/storage"
)

// Fixed-layout pages.
//
// A pre-paginated EPUB (rendition:layout=pre-paginated) does not flow: each
// page is one absolutely positioned box whose picture comes from the book's
// stylesheet —
//
//	#page003 { background-image: url(../images/page003.jpg); width: 870px … }
//
// — with the printed text laid over it as absolutely positioned spans.
//
// None of that survives this reader, and deliberately: the book's CSS is never
// loaded, and ADR-20 forces `position: static` on everything inside
// .reader-content so a book cannot position itself out of the column. What the
// reader got instead was no picture at all and the overlay text stacked in a
// heap — 邓小平时代 (reflowable) read fine, Hermione Granger showed six lines of
// word salad on an empty page.
//
// So a page that is really a picture is rendered as one: a single <img>, which
// the reader already knows how to fit to the column. See ADR-61 for what this
// gives up (no selectable text on such pages: the overlay was a positioned copy
// of what the picture already says).

var (
	// The first element in a chapter body, skipping whitespace and comments.
	firstElementRe = regexp.MustCompile(`(?is)\A\s*(?:<!--.*?-->\s*)*<([a-zA-Z][\w:.-]*)([^>]*)>`)
	idAttrRe       = regexp.MustCompile(`(?is)\sid\s*=\s*["']([^"']+)["']`)
	styleAttrRe    = regexp.MustCompile(`(?is)\sstyle\s*=\s*["']([^"']*)["']`)
	pageBoxRe      = regexp.MustCompile(`(?i)(?:^|;)\s*(?:width|height)\s*:\s*(\d+(?:\.\d+)?)px`)
	absoluteRe     = regexp.MustCompile(`(?i)position\s*:\s*absolute`)
)

// fixedPageHTML returns the <img> a pre-paginated chapter should be shown as,
// or ok=false when the chapter is an ordinary flowing one.
//
// The test is structural rather than metadata-driven on purpose: the OPF is not
// stored, and a book that carries one fixed-layout page among flowing ones
// should have that page drawn and the rest flowed.
func fixedPageHTML(bookID, chapterHref, doc, body string) (string, bool) {
	m := firstElementRe.FindStringSubmatch(body)
	if m == nil || !isPageBox(m[2]) {
		return "", false
	}
	id := ""
	if a := idAttrRe.FindStringSubmatch(m[2]); a != nil {
		id = a[1]
	}
	if id == "" {
		return "", false
	}
	for _, link := range html.StylesheetLinks(doc) {
		cssHref := html.ResolveHref(chapterHref, link)
		css, err := storage.ReadContentText(bookID, cssHref)
		if err != nil {
			continue
		}
		rel := html.RuleBackgroundImage(css, "#"+id)
		if rel == "" {
			continue
		}
		// url() is relative to the stylesheet, not to the chapter.
		target := html.ResolveHref(cssHref, rel)
		if !storage.ContentExists(bookID, target) {
			continue
		}
		buf, err := storage.ReadContent(bookID, target)
		if err != nil {
			continue
		}
		return `<img src="` + DataURL(mime.GuessMediaType(target), buf) + `" alt="` +
			html.EscapeXml(pageText(body)) + `"/>`, true
	}
	return "", false
}

// isPageBox reports whether the attributes describe a full-page box: absolutely
// positioned with both sides pinned in pixels. A page needs a width and a height
// (870×1297 in the books seen so far) — an inline span or a decorative div does
// not have them, which is what keeps this from firing on flowing content.
func isPageBox(attrs string) bool {
	s := styleAttrRe.FindStringSubmatch(attrs)
	if s == nil || !absoluteRe.MatchString(s[1]) {
		return false
	}
	big := 0
	for _, m := range pageBoxRe.FindAllStringSubmatch(s[1], -1) {
		if v, err := strconv.ParseFloat(m[1], 64); err == nil && v >= 200 {
			big++
		}
	}
	return big >= 2
}

// pageText is the page's own words, kept as the image's alt text so a screen
// reader (and anyone reading the log) still knows what the picture says.
func pageText(body string) string {
	flat := strings.Join(strings.Fields(html.StripTags(body)), " ")
	if len([]rune(flat)) <= 300 {
		return flat
	}
	return string([]rune(flat)[:300])
}
