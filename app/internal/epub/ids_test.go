package epub

import (
	"strings"
	"testing"
)

// An XML id has to be an NCName: it may not start with a digit, and inside a
// document there may be only one of each. Both properties were broken for long
// hrefs — the id was cut to its last 60 bytes, which dropped the `id_` prefix
// (so an href ending in a digit produced `2_split_001`) and made two hrefs that
// share a tail collide.
func TestMakeIdsStayValidAndDistinct(t *testing.T) {
	long := strings.Repeat("a-very-long-directory-name/", 6) + "chapter.xhtml"
	short := "text/ch1.xhtml"
	hrefs := []string{
		short,
		long,
		// Same last 60 characters, different beginnings: the old code produced
		// the same base and then fell back to `_1` suffixes.
		"first/" + long,
		"second/" + long,
		// Ends in a digit, so a truncated tail would start with one.
		strings.Repeat("x", 70) + "/2_split_001.xhtml",
	}

	ids := makeIds(hrefs)

	seen := map[string]string{}
	for _, href := range hrefs {
		id, ok := ids[href]
		if !ok {
			t.Fatalf("no id for %q", href)
		}
		if !strings.HasPrefix(id, "id_") {
			t.Errorf("%q → %q, does not keep the id_ prefix", href, id)
		}
		if len([]rune(id)) > 60 {
			t.Errorf("%q → %q, %d runes", href, id, len([]rune(id)))
		}
		// NCName: letter or underscore first, then letters/digits/._- only.
		first := []rune(id)[0]
		if !(first == '_' || (first >= 'a' && first <= 'z') || (first >= 'A' && first <= 'Z')) {
			t.Errorf("%q → %q starts with %q, which is not a legal XML id", href, id, first)
		}
		for _, r := range id {
			ok := r == '_' || r == '-' || r == '.' ||
				(r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')
			if !ok {
				t.Errorf("%q → %q contains %q, which is not legal in an id", href, id, r)
			}
		}
		if prev, dup := seen[id]; dup {
			t.Errorf("%q and %q both became %q", prev, href, id)
		}
		seen[id] = href
	}
}

// Two hrefs that differ only beyond the length cap must still get different ids;
// a shared id in one document makes every anchor point at the first one.
func TestMakeIdsDoNotCollideOnALongSharedSuffix(t *testing.T) {
	tail := strings.Repeat("dir/", 20) + "same-name.xhtml"
	ids := makeIds([]string{"one/" + tail, "two/" + tail})
	a, b := ids["one/"+tail], ids["two/"+tail]
	if a == b {
		t.Fatalf("both long hrefs became %q", a)
	}
}
