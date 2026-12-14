package epub

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"errors"
	"io"
	"math/rand"
	"testing"
)

// bigChapter is deliberately larger than flate's 32 KiB window and made of
// incompressible bytes (base64 of a fixed pseudo-random stream). A small
// chapter leaves everything buffered until Close, so the whole archive reaches
// the writer in one Write and "fail on the last byte" cannot target the central
// directory specifically. A big one forces several writes, with the central
// directory in the final one.
func bigChapter() []byte {
	raw := make([]byte, 64*1024)
	rand.New(rand.NewSource(1)).Read(raw)

	var b bytes.Buffer
	b.WriteString(`<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第一章</title></head><body><h1>第一章</h1><p>`)
	b.WriteString(base64.StdEncoding.EncodeToString(raw))
	b.WriteString(`</p></body></html>`)
	return b.Bytes()
}

// countingWriter just totals the bytes so a later run knows exactly how long
// a complete archive is.
type countingWriter int

func (c *countingWriter) Write(p []byte) (int, error) {
	*c += countingWriter(len(p))
	return len(p), nil
}

// failPast accepts the first limit bytes and then refuses everything. Setting
// the limit one byte short of a complete archive makes the final write — the
// zip central directory — the one that fails.
type failPast struct {
	limit int
	n     int
}

func (f *failPast) Write(p []byte) (int, error) {
	if f.n+len(p) > f.limit {
		return 0, errors.New("disk full")
	}
	f.n += len(p)
	return len(p), nil
}

// trackedReader is an asset source that counts how often it is closed.
type trackedReader struct {
	r      io.Reader
	closed *int
}

func (t *trackedReader) Read(p []byte) (int, error) { return t.r.Read(p) }
func (t *trackedReader) Close() error {
	*t.closed++
	return nil
}

func sampleInput() BuildInput {
	return BuildInput{
		Title:      "测试书",
		Author:     "作者A",
		Language:   "zh",
		Identifier: "urn:uuid:00000000-0000-4000-8000-000000000000",
		Chapters: []BuildChapter{
			{
				Title:   "第一章",
				Href:    "OEBPS/ch1.xhtml",
				Content: bigChapter(),
			},
		},
		Assets: []BuildAsset{
			{
				Href:      "images/cover.png",
				MediaType: "image/png",
				Open:      func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(minimalPNG)), nil },
			},
		},
	}
}

// zip.Writer.Close writes the central directory. Its error used to be dropped by
// a bare `defer zw.Close()`, so a full disk produced a truncated archive that
// the app reported as a successful export. The file opened fine in some
// readers and was simply missing chapters in others — the worst kind of
// failure, because it looks like data loss after the fact.
func TestBuildEpubReportsACentralDirectoryFailure(t *testing.T) {
	var full countingWriter
	if err := BuildEpub(sampleInput(), &full); err != nil {
		t.Fatalf("baseline build: %v", err)
	}

	w := &failPast{limit: int(full) - 1}
	err := BuildEpub(sampleInput(), w)
	if err == nil {
		t.Fatal("a truncated archive must not be reported as success")
	}
	if w.n == 0 {
		t.Fatal("the test writer never received anything; the case is not exercising Close")
	}
}

// trackedAsset is one asset whose open/close counts are visible to the test.
type trackedAsset struct {
	href     string
	opens    int
	closes   int
	data     []byte
	openErr  error
	readFail bool
}

func (t *trackedAsset) build() BuildAsset {
	return BuildAsset{
		Href:      t.href,
		MediaType: "image/png",
		Open: func() (io.ReadCloser, error) {
			t.opens++
			if t.openErr != nil {
				return nil, t.openErr
			}
			var r io.Reader = bytes.NewReader(t.data)
			if t.readFail {
				r = iotestFail{}
			}
			return &trackedReader{r: r, closed: &t.closes}, nil
		},
	}
}

// The caller no longer opens the files, so the builder owns every handle it
// takes: each one is closed, on the happy path and on a failure alike. A leaked
// *os.File keeps the book directory locked on Windows until the process exits.
func TestBuildEpubClosesWhatItOpens(t *testing.T) {
	a, b := &trackedAsset{href: "images/a.png", data: minimalPNG}, &trackedAsset{href: "images/b.png", data: minimalPNG}
	in := sampleInput()
	in.Assets = []BuildAsset{a.build(), b.build()}

	if err := BuildEpub(in, io.Discard); err != nil {
		t.Fatalf("build: %v", err)
	}
	for _, asset := range []*trackedAsset{a, b} {
		if asset.opens != 1 || asset.closes != 1 {
			t.Errorf("%s: opened %d, closed %d, want 1 and 1", asset.href, asset.opens, asset.closes)
		}
	}
}

// One at a time is the point: a book with hundreds of images used to hold every
// handle at once. When a copy fails, the asset that failed is closed and the
// ones after it are never opened at all.
func TestBuildEpubStreamsOneAssetAtATime(t *testing.T) {
	a := &trackedAsset{href: "images/a.png", data: minimalPNG}
	b := &trackedAsset{href: "images/b.png", readFail: true}
	c := &trackedAsset{href: "images/c.png", data: minimalPNG}
	in := sampleInput()
	in.Assets = []BuildAsset{a.build(), b.build(), c.build()}

	if err := BuildEpub(in, io.Discard); err == nil {
		t.Fatal("a failing read should surface as an export error")
	}
	if a.closes != 1 || b.closes != 1 {
		t.Errorf("a closed %d, b closed %d; the handles taken so far must be released", a.closes, b.closes)
	}
	if c.opens != 0 {
		t.Errorf("the asset after the failure was opened %d times", c.opens)
	}
}

// A file that cannot be opened is skipped, not fatal: the reader shows a book
// with one missing image far more readily than it shows an export that refuses
// to run. Nothing was written for it, so the archive is still well-formed.
func TestBuildEpubSkipsAnAssetItCannotOpen(t *testing.T) {
	a := &trackedAsset{href: "images/a.png", data: minimalPNG}
	gone := &trackedAsset{href: "images/gone.png", openErr: errors.New("no such file")}
	c := &trackedAsset{href: "images/c.png", data: minimalPNG}
	in := sampleInput()
	in.Assets = []BuildAsset{a.build(), gone.build(), c.build()}

	var buf bytes.Buffer
	if err := BuildEpub(in, &buf); err != nil {
		t.Fatalf("an unopenable asset failed the whole export: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("the archive is not readable: %v", err)
	}
	names := map[string]bool{}
	for _, f := range zr.File {
		names[f.Name] = true
	}
	if names["images/gone.png"] {
		t.Error("an entry was written for the asset that could not be opened")
	}
	if !names["images/a.png"] || !names["images/c.png"] {
		t.Errorf("the other assets are missing: %v", names)
	}
}

type iotestFail struct{}

func (iotestFail) Read([]byte) (int, error) { return 0, errors.New("read error") }
