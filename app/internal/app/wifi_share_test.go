package app

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"epubmaker-desktop/internal/epub"
)

// sampleEpub builds a minimal valid EPUB through the real builder, so the
// upload endpoint exercises the real import path rather than a stub.
func sampleEpub(t *testing.T, title string) []byte {
	t.Helper()
	var buf bytes.Buffer
	in := epub.BuildInput{
		Title:    title,
		Author:   "作者A",
		Language: "zh",
		Chapters: []epub.BuildChapter{{
			Title:   "第一章",
			Href:    "OEBPS/ch1.xhtml",
			Content: []byte(`<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第一章</title></head><body><h1>第一章</h1><p>正文</p></body></html>`),
		}},
	}
	if err := epub.BuildEpub(in, &buf); err != nil {
		t.Fatalf("build sample epub: %v", err)
	}
	return buf.Bytes()
}

func wifiUploadRequest(t *testing.T, files []struct {
	name string
	data []byte
}) (int, map[string]any) {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	for _, f := range files {
		w, err := mw.CreateFormFile("files", f.name)
		if err != nil {
			t.Fatalf("create form file: %v", err)
		}
		if _, err := io.Copy(w, bytes.NewReader(f.data)); err != nil {
			t.Fatalf("write form file: %v", err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/upload", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	rec := httptest.NewRecorder()
	wifiShareUpload(rec, req)
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("response is not JSON: %q", rec.Body.String())
	}
	return rec.Code, out
}

// The upload page has to say, per file, what happened: imported, duplicate,
// skipped or failed. Aggregate string arrays forced the page to guess by
// filename prefix, which silently turned failures and duplicates into
// "imported". The endpoint must report a structured status for every file.
func TestWifiShareUploadReturnsPerFileStatus(t *testing.T) {
	resetPolicy(t)
	wifiShare.mu.Lock()
	wifiShare.imports, wifiShare.dups, wifiShare.fails = 0, 0, nil
	wifiShare.mu.Unlock()

	good := sampleEpub(t, "测试书")
	code, out := wifiUploadRequest(t, []struct {
		name string
		data []byte
	}{
		{"good.epub", good},
		{"copy-of-good.epub", good},
		{"broken.epub", []byte("not a zip")},
		{"notes.txt", []byte("plain text")},
	})
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200", code)
	}

	raw, _ := json.Marshal(out["results"])
	var results []struct {
		Name    string `json:"name"`
		Status  string `json:"status"`
		Title   string `json:"title"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(raw, &results); err != nil {
		t.Fatalf("results is not a structured list: %s", raw)
	}
	if len(results) != 4 {
		t.Fatalf("results = %d, want 4 (%s)", len(results), raw)
	}

	if results[0].Name != "good.epub" || results[0].Status != "imported" || results[0].Title != "测试书" {
		t.Errorf("imported = %+v", results[0])
	}
	if results[1].Name != "copy-of-good.epub" || results[1].Status != "duplicate" || results[1].Title != "测试书" {
		t.Errorf("duplicate = %+v", results[1])
	}
	if !strings.Contains(results[1].Message, "测试书") {
		t.Errorf("duplicate message should name the shelf copy: %+v", results[1])
	}
	if results[2].Name != "broken.epub" || results[2].Status != "error" || results[2].Message == "" {
		t.Errorf("error = %+v", results[2])
	}
	if results[3].Name != "notes.txt" || results[3].Status != "skipped" || results[3].Message == "" {
		t.Errorf("skipped = %+v", results[3])
	}
}
