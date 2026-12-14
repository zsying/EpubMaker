package epub

import (
	"archive/zip"
	"bytes"
	"errors"
	"strings"
	"testing"
)

// shrinkLimits lowers the archive limits far enough that a toy fixture hits
// them, and restores them afterwards. They are variables rather than constants
// for exactly this: the alternative is building a gigabyte zip in a unit test.
func shrinkLimits(t *testing.T, entries int, entryBytes, totalBytes int64) {
	t.Helper()
	oldEntries, oldEntry, oldTotal := MaxEntries, MaxEntryBytes, MaxTotalBytes
	MaxEntries, MaxEntryBytes, MaxTotalBytes = entries, entryBytes, totalBytes
	t.Cleanup(func() { MaxEntries, MaxEntryBytes, MaxTotalBytes = oldEntries, oldEntry, oldTotal })
}

// rawZip builds an ordinary zip out of the given files. It is not an EPUB —
// these checks run on the archive before anything is parsed, which is the
// point: a bomb must be refused without being read.
func rawZip(t *testing.T, files [][2]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, f := range files {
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

func TestParseEpubRejectsTooManyEntries(t *testing.T) {
	shrinkLimits(t, 4, 1<<20, 1<<20)
	files := make([][2]string, 5)
	for i := range files {
		files[i] = [2]string{"f" + string(rune('a'+i)), "x"}
	}
	_, err := ParseEpub(rawZip(t, files))
	if !errors.Is(err, ErrArchiveTooBig) {
		t.Fatalf("want ErrArchiveTooBig, got %v", err)
	}
	if !strings.Contains(err.Error(), "个文件") {
		t.Errorf("error should name the entry count, got %v", err)
	}
}

func TestParseEpubRejectsOneOversizedEntry(t *testing.T) {
	shrinkLimits(t, 100, 16, 1<<20)
	_, err := ParseEpub(rawZip(t, [][2]string{{"big.bin", strings.Repeat("a", 17)}}))
	if !errors.Is(err, ErrArchiveTooBig) {
		t.Fatalf("want ErrArchiveTooBig, got %v", err)
	}
	if !strings.Contains(err.Error(), "big.bin") {
		t.Errorf("error should name the entry, got %v", err)
	}
}

// A bomb can stay under the per-entry limit and still expand past the total:
// sixteen 200-byte files are individually fine, together they are not.
func TestParseEpubRejectsExpandedTotalOverBudget(t *testing.T) {
	shrinkLimits(t, 1000, 1<<20, 500)
	files := make([][2]string, 3)
	for i := range files {
		files[i] = [2]string{"p" + string(rune('a'+i)), strings.Repeat("b", 200)}
	}
	_, err := ParseEpub(rawZip(t, files))
	if !errors.Is(err, ErrArchiveTooBig) {
		t.Fatalf("want ErrArchiveTooBig, got %v", err)
	}
	if !strings.Contains(err.Error(), "总量") {
		t.Errorf("error should name the total, got %v", err)
	}
}

// ReadEntry is the second line: the archive-level check trusts declared sizes,
// so the read itself must also be bounded. Here the declared size is honest and
// over the limit — one check would be enough for this case.
func TestReadEntryRefusesAnEntryOverTheLimit(t *testing.T) {
	shrinkLimits(t, 100, 16, 1<<20)
	data := rawZip(t, [][2]string{{"ch1.xhtml", strings.Repeat("c", 40)}})
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}
	if _, err := ReadEntry(zr.File[0]); !errors.Is(err, ErrArchiveTooBig) {
		t.Fatalf("want ErrArchiveTooBig, got %v", err)
	}
}

// The limits must not be so tight that an ordinary book trips them.
func TestSampleEpubStaysInsideTheLimits(t *testing.T) {
	parsed, err := ParseEpub(buildSampleEpub(t))
	if err != nil {
		t.Fatalf("a one-chapter book with one image must import: %v", err)
	}
	if len(parsed.Spine) != 1 {
		t.Fatalf("spine=%d, want 1", len(parsed.Spine))
	}
}
