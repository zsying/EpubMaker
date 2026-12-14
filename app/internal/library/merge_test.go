package library

import (
	"os"
	"strings"
	"testing"
	"time"

	"epubmaker-desktop/internal/db"
	"epubmaker-desktop/internal/html"
	"epubmaker-desktop/internal/storage"
)

func setupMergeBook(t *testing.T) {
	t.Helper()
	resetLibraryTables(t)
	insertBookRow(t, "mb", "合并测试")
	insertChapterRow(t, "mb", "tgt", 0)
	insertChapterRow(t, "mb", "s1", 1)
	insertChapterRow(t, "mb", "s2", 2)
	for id, body := range map[string]string{
		"tgt": "<p>目标正文</p>",
		"s1":  "<p>源一正文</p>",
		"s2":  "<p>源二正文</p>",
	} {
		if err := storage.WriteContent("mb", "ch"+id+".xhtml", []byte(html.WrapDocument(id, body))); err != nil {
			t.Fatalf("write %s: %v", id, err)
		}
	}
}

func chapterIDs(list []ChapterDTO) []string {
	out := make([]string, 0, len(list))
	for _, c := range list {
		out = append(out, c.ID)
	}
	return out
}

func TestMergeChaptersJoinsTheSources(t *testing.T) {
	setupMergeBook(t)

	list, err := MergeChapters("mb", "tgt", []string{"s1", "s2"})
	if err != nil {
		t.Fatalf("merge: %v", err)
	}
	if got := chapterIDs(list); len(got) != 1 || got[0] != "tgt" {
		t.Fatalf("chapters after merge = %v, want only tgt", got)
	}

	src, err := GetChapterSource("mb", "tgt")
	if err != nil {
		t.Fatalf("read merged: %v", err)
	}
	for _, want := range []string{"目标正文", "源一正文", "源二正文"} {
		if !strings.Contains(src.HTML, want) {
			t.Errorf("merged body is missing %q: %s", want, src.HTML)
		}
	}
}

// A merge that spans directories used to leave the appended half's images and
// links pointing at paths that do not exist from the target's own location.
// Five of sixty-five books in a real library keep chapters in more than one
// directory, so this is the normal shape of the bug rather than a corner case.
func TestMergeKeepsResourcesResolvableFromTheTarget(t *testing.T) {
	resetLibraryTables(t)
	insertBookRow(t, "mx", "跨目录合并")
	// Target sits in text/, the source one level deeper.
	insertChapterAt(t, "mx", "tgt", 0, "text/ch1.xhtml",
		`<p>目标</p><img src="../images/target.png"/>`)
	insertChapterAt(t, "mx", "s1", 1, "text/part2/ch2.xhtml",
		`<p>源</p><img src="../../images/source.png"/><img src="../shared/x.png"/>`)

	if _, err := MergeChapters("mx", "tgt", []string{"s1"}); err != nil {
		t.Fatalf("merge: %v", err)
	}
	src, err := GetChapterSource("mx", "tgt")
	if err != nil || src == nil {
		t.Fatalf("read merged: %v", err)
	}

	// The same file, expressed from two different directories: `../../images/x`
	// seen from text/part2/ is `../images/x` seen from text/. If the body were
	// pasted verbatim, the first would resolve to a directory that is not there.
	for _, probe := range []struct{ from, to string }{
		{"../../images/source.png", "../images/source.png"},
		{"../shared/x.png", "shared/x.png"},
	} {
		if !strings.Contains(src.HTML, `src="`+probe.to+`"`) {
			t.Errorf("merged body should carry src=%q, got: %s", probe.to, src.HTML)
			continue
		}
		if got, want := html.ResolveHref("text/ch1.xhtml", probe.to),
			html.ResolveHref("text/part2/ch2.xhtml", probe.from); got != want {
			t.Errorf("%q resolves to %q from the target, was %q from the source", probe.to, got, want)
		}
	}
}

// Footnotes are numbered per document, so both halves of a merge ship id="fn1".
// Without renaming, every note in the appended half landed on the first half's.
func TestMergeKeepsDuplicateAnchorsApart(t *testing.T) {
	resetLibraryTables(t)
	insertBookRow(t, "mz", "脚注合并")
	insertChapterAt(t, "mz", "tgt", 0, "text/ch1.xhtml",
		`<p>目标<a href="#fn1">1</a></p><p id="fn1">目标的注</p>`)
	insertChapterAt(t, "mz", "s1", 1, "text/ch2.xhtml",
		`<p>源<a href="#fn1">1</a></p><p id="fn1">源的注</p>`)

	if _, err := MergeChapters("mz", "tgt", []string{"s1"}); err != nil {
		t.Fatalf("merge: %v", err)
	}
	src, err := GetChapterSource("mz", "tgt")
	if err != nil || src == nil {
		t.Fatalf("read merged: %v", err)
	}
	ids := html.IDs(src.HTML)
	seen := map[string]int{}
	for _, id := range ids {
		seen[id]++
	}
	if seen["fn1"] != 1 {
		t.Errorf("id fn1 appears %d times, want once: %s", seen["fn1"], src.HTML)
	}
	if len(ids) != 2 {
		t.Fatalf("both notes should still exist, ids = %v", ids)
	}
	// The link in the appended half must point at the appended half's note,
	// not at the target's — that is a wrong answer the reader cannot notice.
	if !strings.Contains(src.HTML, `<a href="#m1_fn1">`) {
		t.Errorf("the source's footnote link was not re-pointed: %s", src.HTML)
	}
}

func insertChapterAt(t *testing.T, bookID, chapterID string, idx int, href, body string) {
	t.Helper()
	d, err := db.Open()
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	now := time.Now().UTC().Format(time.RFC3339)
	if _, err := d.Exec(
		`INSERT INTO chapters (id, book_id, idx, title, href, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
		chapterID, bookID, idx, "Chapter", href, now, now); err != nil {
		t.Fatalf("insert chapter %s: %v", chapterID, err)
	}
	if err := storage.WriteContent(bookID, href, []byte(html.WrapDocument(chapterID, body))); err != nil {
		t.Fatalf("write %s: %v", chapterID, err)
	}
}

// The body is written to disk before the rows are touched, so a transaction
// that fails must put the original body back — otherwise the merged text is
// there, the sources are still listed, and the same paragraphs appear twice.
func TestMergeRollsBackTheBodyWhenTheTransactionFails(t *testing.T) {
	setupMergeBook(t)
	d, err := db.Open()
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	// A delete that always fails: the only way to make one transaction step
	// fail while everything before it succeeded.
	if _, err := d.Exec(`CREATE TRIGGER merge_fail BEFORE DELETE ON chapters
		WHEN OLD.id = 's1' BEGIN SELECT RAISE(ABORT, 'boom'); END;`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	defer d.Exec(`DROP TRIGGER merge_fail`)

	if _, err := MergeChapters("mb", "tgt", []string{"s1", "s2"}); err == nil {
		t.Fatal("the merge reported success although deleting a source failed")
	}

	src, err := GetChapterSource("mb", "tgt")
	if err != nil || src == nil {
		t.Fatalf("read target: %v", err)
	}
	if !strings.Contains(src.HTML, "目标正文") || strings.Contains(src.HTML, "源一正文") {
		t.Errorf("the target body was not rolled back: %s", src.HTML)
	}
	list, err := ListChapters("mb")
	if err != nil {
		t.Fatal(err)
	}
	if got := chapterIDs(list); len(got) != 3 {
		t.Errorf("chapters = %v, want all three still present", got)
	}
}

// An unreadable source chapter used to be skipped silently: the merged chapter
// was written without it and the source chapter was deleted right afterwards,
// so the text was gone for good. Now the merge must abort with nothing changed.
func TestMergeChaptersAbortsWhenASourceCannotBeRead(t *testing.T) {
	setupMergeBook(t)
	path, err := storage.ContentPath("mb", "chs1.xhtml")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}

	_, err = MergeChapters("mb", "tgt", []string{"s1", "s2"})
	if err == nil {
		t.Fatal("a merge that cannot read every part must not report success")
	}

	// The target chapter is untouched and both sources are still listed.
	src, err := GetChapterSource("mb", "tgt")
	if err != nil {
		t.Fatalf("target became unreadable: %v", err)
	}
	if !strings.Contains(src.HTML, "目标正文") || strings.Contains(src.HTML, "源二正文") {
		t.Errorf("the target was rewritten despite the failure: %s", src.HTML)
	}
	list, err := ListChapters("mb")
	if err != nil {
		t.Fatal(err)
	}
	if got := chapterIDs(list); len(got) != 3 {
		t.Errorf("chapters = %v, want all three still present", got)
	}
}

// The same when the target itself cannot be read: writing an empty body over it
// and deleting the sources turned one unreadable file into three lost chapters.
func TestMergeChaptersAbortsWhenTheTargetCannotBeRead(t *testing.T) {
	setupMergeBook(t)
	path, err := storage.ContentPath("mb", "chtgt.xhtml")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}

	if _, err := MergeChapters("mb", "tgt", []string{"s1", "s2"}); err == nil {
		t.Fatal("a merge with an unreadable target must not report success")
	}

	// Nothing was written in its place: the file is still absent rather than a
	// freshly created empty document, and the sources are still there.
	if storage.ContentExists("mb", "chtgt.xhtml") {
		t.Error("the target was recreated as an empty document")
	}
	list, err := ListChapters("mb")
	if err != nil {
		t.Fatal(err)
	}
	if got := chapterIDs(list); len(got) != 3 {
		t.Errorf("chapters = %v, want all three still present", got)
	}
}
