package webdav

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// A server that accepts the connection and then says nothing used to hang the
// caller forever: both the PROPFIND and the download path used
// http.DefaultClient, which has no timeout. The reader saw a spinner and had no
// way to cancel, because the promise never settled.
func TestASilentServerIsCutOff(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(1500 * time.Millisecond)
	}))
	defer srv.Close()

	old := propfindTimeout
	propfindTimeout = 100 * time.Millisecond
	defer func() { propfindTimeout = old }()

	start := time.Now()
	_, err := TestWebDav(Connection{BaseURL: srv.URL + "/"})
	waited := time.Since(start)

	if err == nil {
		t.Fatal("a silent server was reported as connected")
	}
	if waited > time.Second {
		t.Fatalf("waited %v for an answer that never came; the timeout is not applied", waited)
	}
}

// The download path needs its own, much longer bound: the same client is used
// for a 200 MB book, so a 30 s metadata timeout would cut real downloads short.
func TestDownloadGetsALongerBound(t *testing.T) {
	if downloadTimeout <= propfindTimeout {
		t.Fatalf("download timeout %v is not longer than the metadata one %v", downloadTimeout, propfindTimeout)
	}
	if got := httpClient(Connection{}, downloadTimeout).Timeout; got != downloadTimeout {
		t.Errorf("client timeout = %v, want %v", got, downloadTimeout)
	}
	// Insecure connections still work, and still get the bound.
	if got := httpClient(Connection{Insecure: true}, propfindTimeout).Timeout; got != propfindTimeout {
		t.Errorf("insecure client timeout = %v, want %v", got, propfindTimeout)
	}
}

// One transport per mode, not one per request: the insecure branch used to
// build a Transport each time, so every file paid for a fresh TLS handshake.
func TestTheTransportIsShared(t *testing.T) {
	a := httpClient(Connection{}, time.Second)
	b := httpClient(Connection{}, time.Second)
	if a.Transport != b.Transport {
		t.Error("each call builds its own transport; connections cannot be reused")
	}
	c := httpClient(Connection{Insecure: true}, time.Second)
	if c.Transport == a.Transport {
		t.Error("the insecure client shares the verifying transport")
	}
}
