package storage

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"epubmaker-desktop/internal/config"
)

// isolate points the package at a throwaway home. config.Get() is a process
// singleton, so the cached copy has to be reloaded after the environment
// changes and again on the way out — otherwise later tests keep writing here.
func isolate(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	old, had := os.LookupEnv("EPUBMAKER_HOME")
	t.Setenv("EPUBMAKER_HOME", dir)
	if _, err := config.Load(true); err != nil {
		t.Fatalf("config.Load: %v", err)
	}
	t.Cleanup(func() {
		if had {
			os.Setenv("EPUBMAKER_HOME", old)
		} else {
			os.Unsetenv("EPUBMAKER_HOME")
		}
		if _, err := config.Load(true); err != nil {
			t.Fatalf("config.Load (restore): %v", err)
		}
	})
	return dir
}

// ContentPath is the only thing standing between an href in a book and the rest
// of the disk. The href arrives from an EPUB (i.e. from whoever made the book)
// and is served straight back to the WebView, so the invariant this pins is
// containment: whatever comes in, the answer is inside <books>/<id>/content.
func TestContentPathStaysInsideTheContentDir(t *testing.T) {
	isolate(t)
	base := ContentDir("bk")

	hostile := []string{
		"../../etc/passwd",
		"..\\..\\Windows\\win.ini",
		"%2e%2e%2f%2e%2e%2fetc%2fpasswd",
		"a/../../b",
		"a/../../../../../../etc/hosts",
		"/etc/passwd",
		"C:/Windows/win.ini",
		"C:\\Windows\\win.ini",
		"....//....//etc/passwd",
		"text/./ch1.xhtml",
		"images/x.png#frag",
		"images/x.png?v=1",
		"",
	}
	for _, href := range hostile {
		got, err := ContentPath("bk", href)
		if err != nil {
			continue // refusing is always acceptable
		}
		rel, rerr := filepath.Rel(base, got)
		if rerr != nil {
			t.Errorf("%q: not a path under the content dir: %v", href, rerr)
			continue
		}
		if rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
			t.Errorf("%q escaped the content dir: %s", href, got)
		}
	}
}

// The traversal probe above is rejected, not sanitised: an href that leaves the
// book is a broken link in a downloaded book, and pretending it meant
// "images/x.png" would hide that. What matters is that nothing lands outside.
func TestContentPathRefusesAnEscapingHref(t *testing.T) {
	isolate(t)
	for _, href := range []string{"../../../images/x.png", "../../escape.txt", "..\\..\\escape.txt"} {
		if got, err := ContentPath("bk", href); err == nil {
			t.Errorf("%q was accepted as %q", href, got)
		}
	}
	if got, err := ContentPath("bk", "images/x.png"); err != nil {
		t.Fatalf("a normal href was refused: %v", err)
	} else if want := filepath.Join(ContentDir("bk"), "images", "x.png"); got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

// Chapter bodies are rewritten in place by editing, merging and splitting, so
// the new bytes are renamed over the old file rather than written through it.
// A hard link is the witness: it keeps pointing at the bytes that were there
// before the save, which a truncating write would have destroyed.
func TestWriteContentReplacesInsteadOfWritingThrough(t *testing.T) {
	isolate(t)
	const href = "text/ch1.xhtml"
	oldBody := strings.Repeat("旧正文", 1000)
	if err := WriteContent("bk", href, []byte(oldBody)); err != nil {
		t.Fatalf("first write: %v", err)
	}
	p, err := ContentPath("bk", href)
	if err != nil {
		t.Fatal(err)
	}
	alias := p + ".old"
	if err := os.Link(p, alias); err != nil {
		t.Skipf("hard links are not available here: %v", err)
	}
	defer os.Remove(alias)

	if err := WriteContent("bk", href, []byte("新正文")); err != nil {
		t.Fatalf("overwrite: %v", err)
	}

	before, err := os.ReadFile(alias)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != oldBody {
		t.Errorf("the old file was written through: %d bytes, want the original %d", len(before), len(oldBody))
	}
	now, err := ReadContentText("bk", href)
	if err != nil {
		t.Fatal(err)
	}
	if now != "新正文" {
		t.Errorf("the file did not change: %q", now)
	}

	// No temp files left next to it: every path removes its own.
	entries, err := os.ReadDir(filepath.Dir(p))
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Errorf("left a temp file behind: %s", e.Name())
		}
	}
}

// On Windows a file another handle has open cannot be replaced, and a chapter
// that refuses to save because the reader still holds it is worse than a save
// that is not atomic. The write must still land.
func TestWriteContentStillSavesWhileAReaderHoldsTheFile(t *testing.T) {
	isolate(t)
	const href = "text/ch2.xhtml"
	if err := WriteContent("bk", href, []byte("旧")); err != nil {
		t.Fatalf("first write: %v", err)
	}
	p, err := ContentPath("bk", href)
	if err != nil {
		t.Fatal(err)
	}
	held, err := os.Open(p)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer held.Close()

	if err := WriteContent("bk", href, []byte("新")); err != nil {
		t.Fatalf("a reader blocked the save: %v", err)
	}
	if got, _ := ReadContentText("bk", href); got != "新" {
		t.Errorf("the save did not land: %q", got)
	}
}

func TestWriteContentRefusesAnEscapingHref(t *testing.T) {
	isolate(t)
	if err := WriteContent("bk", "../../escape.txt", []byte("x")); err == nil {
		t.Fatal("WriteContent accepted a path outside the book")
	}
	if _, err := os.Stat(filepath.Join(ContentDir("bk"), "..", "..", "escape.txt")); err == nil {
		t.Error("a file was created outside the book directory")
	}
}

func TestSanitizeFileName(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"path separators cannot survive", `a/b\c`, "a_b_c"},
		{"windows reserved characters", `a:b*c?d"e<f>g|h`, "a_b_c_d_e_f_g_h"},
		{"control characters", "a\x00b\x1fc", "a_b_c"},
		// A newline is a control character before it is whitespace: it becomes
		// an underscore, and the spaces around it are then collapsed.
		{"whitespace collapses and trims", "  a \n b  ", "a _ b"},
		{"spaces only", "  a   b  ", "a b"},
		{"empty becomes a name", "", "book"},
		{"only bad characters still leaves a name", "///", "___"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := SanitizeFileName(c.in); got != c.want {
				t.Errorf("got %q, want %q", got, c.want)
			}
		})
	}

	long := strings.Repeat("书", 200)
	if got := []rune(SanitizeFileName(long)); len(got) != 120 {
		t.Errorf("a long title was cut to %d runes, want 120", len(got))
	}
}

// Deleting a book moves its directory into the trash under <id>-<timestamp>,
// and the lookup has to find it again even though the name no longer matches
// the id exactly.
func TestTrashRoundTrip(t *testing.T) {
	isolate(t)
	const id = "9f8e7d6c-5b4a-4938-8271-6f5e4d3c2b1a"
	if err := WriteContent(id, "text/ch1.xhtml", []byte("x")); err != nil {
		t.Fatal(err)
	}
	if !MoveBookDirToTrash(id) {
		t.Fatal("MoveBookDirToTrash reported failure")
	}
	if _, err := os.Stat(BookDir(id)); !os.IsNotExist(err) {
		t.Error("the live directory is still there")
	}
	found := FindTrashDir(id)
	if found == "" {
		t.Fatal("FindTrashDir could not find the trashed book")
	}
	if !strings.HasPrefix(filepath.Base(found), id) {
		t.Errorf("found %q, want a directory named after %q", found, id)
	}
	if FindTrashDir("00000000-0000-4000-8000-000000000000") != "" {
		t.Error("FindTrashDir matched a book that is not in the trash")
	}
}
