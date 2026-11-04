package html

import "testing"

// RelHref is the inverse of ResolveHref, and the whole point is that the pair
// round-trips: a body lifted out of one document and dropped into another has
// to keep pointing at the same files.
func TestRelHref(t *testing.T) {
	cases := []struct{ name, from, target, want string }{
		{"same directory", "text/ch1.xhtml", "text/images/x.png", "images/x.png"},
		{"up to the book root", "text/ch1.xhtml", "images/x.png", "../images/x.png"},
		{"root document needs no prefix", "ch1.xhtml", "images/x.png", "images/x.png"},
		{"two levels up", "text/part2/ch2.xhtml", "images/x.png", "../../images/x.png"},
		{"the target is the document itself", "text/ch1.xhtml", "text/ch1.xhtml", "ch1.xhtml"},
		{"a sibling document", "text/ch1.xhtml", "text/notes.xhtml", "notes.xhtml"},
		{"a fragment stays a fragment", "text/ch1.xhtml", "#fn1", "#fn1"},
		{"an external URL is not ours to rewrite", "text/ch1.xhtml", "https://example.com/x", "https://example.com/x"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := RelHref(c.from, c.target); got != c.want {
				t.Errorf("RelHref(%q, %q) = %q, want %q", c.from, c.target, got, c.want)
			}
		})
	}
}

// The property behind the table: whatever RelHref writes must resolve back to
// the path we started from, for any pair of documents.
func TestRelHrefRoundTrips(t *testing.T) {
	docs := []string{"ch1.xhtml", "text/ch1.xhtml", "text/part2/ch2.xhtml", "OEBPS/Text/part3/a/b.xhtml"}
	targets := []string{"images/x.png", "text/notes.xhtml", "OEBPS/Text/nav.xhtml", "a.png"}
	for _, from := range docs {
		for _, target := range targets {
			rel := RelHref(from, target)
			if got := ResolveHref(from, rel); got != target {
				t.Errorf("from %q: %q → %q → %q, want %q", from, target, rel, got, target)
			}
			// And the same relative href must also be short: no leading "./".
			if len(rel) > 1 && rel[0] == '.' && rel[1] == '/' {
				t.Errorf("from %q: %q starts with ./", from, rel)
			}
		}
	}
}

func TestRebaseResourceUrls(t *testing.T) {
	in := `<p><img src="../../images/x.png"/>` +
		`<video poster="../p.jpg"></video>` +
		`<object data="d.svg"></object>` +
		`<svg><image xlink:href="../../images/i.png"/></svg>` +
		`<a href="../other.xhtml">别的章</a></p>`
	want := `<p><img src="../images/x.png"/>` +
		`<video poster="p.jpg"></video>` +
		`<object data="part2/d.svg"></object>` +
		`<svg><image xlink:href="../images/i.png"/></svg>` +
		`<a href="../other.xhtml">别的章</a></p>`
	if got := RebaseResourceUrls(in, "text/part2/ch2.xhtml", "text/ch1.xhtml"); got != want {
		t.Errorf("got  %q\nwant %q", got, want)
	}
}

func TestRebaseDocLinks(t *testing.T) {
	// The source lives one directory deeper than the target it is merged into.
	cases := []struct{ name, in, want string }{
		{
			"a cross-chapter link follows the new location",
			`<a href="../notes.xhtml#n1">注</a>`,
			`<a href="notes.xhtml#n1">注</a>`,
		},
		{
			"a fragment-only link is already local to the merged document",
			`<a href="#n1">注</a>`,
			`<a href="#n1">注</a>`,
		},
		{
			"external links are left alone",
			`<a href="https://example.com">x</a>`,
			`<a href="https://example.com">x</a>`,
		},
		{
			"single quotes survive",
			`<a href='../notes.xhtml'>注</a>`,
			`<a href='notes.xhtml'>注</a>`,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := RebaseDocLinks(c.in, "text/part2/ch2.xhtml", "text/ch1.xhtml"); got != c.want {
				t.Errorf("got  %q\nwant %q", got, c.want)
			}
		})
	}
}

// Two chapters of one book both number their footnotes fn1. After a merge the
// second half's link must land on the second half's note.
func TestRenameIds(t *testing.T) {
	taken := map[string]bool{"fn1": true}
	in := `<p id="fn1">源的注</p><p><a href="#fn1">1</a> <a href="notes.xhtml#fn1">2</a></p>`
	got := RenameIds(in, taken, "m1_")
	want := `<p id="m1_fn1">源的注</p><p><a href="#m1_fn1">1</a> <a href="notes.xhtml#fn1">2</a></p>`
	if got != want {
		t.Errorf("got  %q\nwant %q", got, want)
	}
	if !taken["m1_fn1"] {
		t.Error("the new id was not recorded, so the next source can collide with it")
	}

	// A second source with the same footnote gets a prefix of its own rather
	// than a mangled id.
	second := RenameIds(`<p id="fn1">又一注</p>`, taken, "m2_")
	if second != `<p id="m2_fn1">又一注</p>` {
		t.Errorf("second source: %q", second)
	}
}

// Ids feeds the `taken` set; duplicates in one document are kept, because the
// caller has to see that they collide.
func TestIDs(t *testing.T) {
	doc := `<p id="a">x</p><p id='b'>y</p><p data-id="c">z</p><p xml:id="d">w</p><p id="a">v</p>`
	got := IDs(doc)
	want := []string{"a", "b", "a"}
	if len(got) != len(want) {
		t.Fatalf("IDs = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("IDs = %v, want %v", got, want)
		}
	}
}
