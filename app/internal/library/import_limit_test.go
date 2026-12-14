package library

import (
	"archive/zip"
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"epubmaker-desktop/internal/config"
	"epubmaker-desktop/internal/db"
	"epubmaker-desktop/internal/epub"
	"epubmaker-desktop/internal/storage"
)

// setMaxUploadSizeMb rewrites the process config for one test and puts it back.
// config.Get() is a singleton, so the value has to be restored or every later
// test in the package inherits it.
func setMaxUploadSizeMb(t *testing.T, mb int) {
	t.Helper()
	old := config.Get().MaxUploadSizeMb
	t.Cleanup(func() {
		cfg := config.Get()
		cfg.MaxUploadSizeMb = old
	})
	config.Get().MaxUploadSizeMb = mb
}

// booksRoot lists what is on disk under <books>, so a failed import can be
// checked for leftovers without knowing the id it would have used.
func booksRoot(t *testing.T) []string {
	t.Helper()
	root := config.Get().Paths.Books
	ents, err := os.ReadDir(root)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		t.Fatalf("read books root: %v", err)
	}
	names := make([]string, 0, len(ents))
	for _, e := range ents {
		names = append(names, e.Name())
	}
	return names
}

// maxUploadSizeMb is a config knob that used to be read by nobody. Importing a
// file over the limit must fail on the SIZE, before the bytes are read into
// memory: reading a 4 GB file and then complaining is the bug, not the fix.
func TestImportRefusesAFileOverMaxUploadSize(t *testing.T) {
	resetLibraryTables(t)
	setMaxUploadSizeMb(t, 1)

	path := filepath.Join(t.TempDir(), "big.epub")
	if err := os.WriteFile(path, bytes.Repeat([]byte{0x41}, 2<<20), 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}

	_, err := ImportEpub(path, "big.epub", DefaultShelfID)
	if err == nil {
		t.Fatal("a 2 MB file must not pass a 1 MB limit")
	}
	if !strings.Contains(err.Error(), "上限") {
		t.Fatalf("the size limit must be what refuses it, got: %v", err)
	}
	// And it must be refused for the size, not for being a non-EPUB: the point
	// is that the check runs before the file is parsed (or read).
	if strings.Contains(err.Error(), "不是有效的 EPUB") {
		t.Fatalf("the file was parsed before the size was checked: %v", err)
	}
}

// The archive-wide budget is enforced while parsing, so the import never gets
// as far as writing: what this pins is that the limit reaches the caller as a
// refusal (not a half-imported book) and that nothing is registered.
//
// The cleanup of a *partly written* import is covered by the missing-chapter
// case below, which fails after the resources are on disk.
func TestImportRefusesAnArchiveThatExpandsTooFar(t *testing.T) {
	resetLibraryTables(t)
	oldTotal := epub.MaxTotalBytes
	epub.MaxTotalBytes = 200
	t.Cleanup(func() { epub.MaxTotalBytes = oldTotal })

	path := buildEpubFile(t, "Too Much Text", "urn:uuid:expansion-1")
	before := booksRoot(t)

	_, err := ImportEpub(path, filepath.Base(path), DefaultShelfID)
	if !errors.Is(err, epub.ErrArchiveTooBig) {
		t.Fatalf("want ErrArchiveTooBig, got %v", err)
	}
	if after := booksRoot(t); len(after) != len(before) {
		t.Fatalf("a refused import left a directory behind: before=%d after=%d", len(before), len(after))
	}
	if n := countBooks(t); n != 0 {
		t.Fatalf("a refused import must not register a book, shelf has %d", n)
	}
}

// A spine entry the archive cannot produce is a chapter that renders empty, so
// the import fails — and the resources already written for it go with it.
func TestImportRefusesABookWithAMissingChapter(t *testing.T) {
	resetLibraryTables(t)
	data := missingChapterEpub(t)
	path := filepath.Join(t.TempDir(), "missing.epub")
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	before := booksRoot(t)

	_, err := ImportEpub(path, "missing.epub", DefaultShelfID)
	if err == nil || !strings.Contains(err.Error(), "ch2.xhtml") {
		t.Fatalf("want an error naming the missing chapter, got %v", err)
	}
	if after := booksRoot(t); len(after) != len(before) {
		t.Fatalf("a failed import left a directory behind: before=%d after=%d", len(before), len(after))
	}
	if n := countBooks(t); n != 0 {
		t.Fatalf("a failed import must not register a book, shelf has %d", n)
	}
}

// The cleanup must not be overeager: a book that commits keeps its directory
// (this is the control for the test above, and it is what makes "resources are
// written before the row" safe at all).
func TestSuccessfulImportKeepsItsDirectory(t *testing.T) {
	resetLibraryTables(t)
	path := buildEpubFile(t, "Keeps Its Files", "urn:uuid:keeps-1")

	book, err := ImportEpub(path, filepath.Base(path), DefaultShelfID)
	if err != nil {
		t.Fatalf("import: %v", err)
	}
	if _, err := os.Stat(storage.ContentDir(book.ID)); err != nil {
		t.Fatalf("the book's content directory is gone: %v", err)
	}
	if n := countBooks(t); n != 1 {
		t.Fatalf("shelf should hold 1 book, got %d", n)
	}
}

func countBooks(t *testing.T) int {
	t.Helper()
	d, err := db.Open()
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	var n int
	if err := d.QueryRow(`SELECT COUNT(*) FROM books`).Scan(&n); err != nil {
		t.Fatalf("count books: %v", err)
	}
	return n
}

// missingChapterEpub hand-builds a book whose spine names two documents while
// the archive carries only the first. BuildEpub cannot produce that state — it
// writes a chapter for every spine entry — and that is the point of the fixture.
func missingChapterEpub(t *testing.T) []byte {
	t.Helper()
	const container = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
	const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>缺章书</dc:title>
    <dc:identifier id="uid">urn:uuid:missing-chapter-1</dc:identifier>
    <dc:language>zh</dc:language>
  </metadata>
  <manifest>
    <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="c1"/>
    <itemref idref="c2"/>
  </spine>
</package>`
	const ch1 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第一章</title></head><body><p>正文</p></body></html>`

	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, f := range [][2]string{
		{"mimetype", "application/epub+zip"},
		{"META-INF/container.xml", container},
		{"OEBPS/content.opf", opf},
		{"OEBPS/ch1.xhtml", ch1},
	} {
		fw, err := w.Create(f[0])
		if err != nil {
			t.Fatalf("create %s: %v", f[0], err)
		}
		if _, err := fw.Write([]byte(f[1])); err != nil {
			t.Fatalf("write %s: %v", f[0], err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
	return buf.Bytes()
}
