package app

import (
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// A CDN that accepts the connection and then stops talking used to keep the
// download pending forever: both download paths went through http.Get, i.e.
// http.DefaultClient, which has no timeout. On screen that is "下载中…" that
// never ends.
func TestASilentServerDoesNotHangTheFontDownload(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(1200 * time.Millisecond)
	}))
	defer srv.Close()

	old := downloadTimeout
	downloadTimeout = 100 * time.Millisecond
	defer func() { downloadTimeout = old }()

	start := time.Now()
	_, err := (&Backend{}).DownloadFont("probe.ttf", srv.URL+"/probe.ttf")
	waited := time.Since(start)

	if err == nil {
		t.Fatal("a silent server was reported as a successful download")
	}
	if waited > time.Second {
		t.Fatalf("waited %v for bytes that never came; the timeout is not applied", waited)
	}
	// The .part staging file must not survive the failure, or ListFonts would
	// offer a half file.
	entries, rerr := os.ReadDir(FontsDir())
	if rerr == nil {
		for _, e := range entries {
			if strings.HasSuffix(e.Name(), ".part") {
				t.Errorf("left a partial download behind: %s", e.Name())
			}
		}
	}
}

func TestTheDownloadBoundIsNotAMetadataTimeout(t *testing.T) {
	// A 20 MB dictionary over a phone network needs minutes, not seconds.
	if downloadTimeout < time.Minute {
		t.Fatalf("download timeout %v is too short for a real file", downloadTimeout)
	}
	if got := downloadHTTPClient().Timeout; got != downloadTimeout {
		t.Errorf("client timeout = %v, want %v", got, downloadTimeout)
	}
}
