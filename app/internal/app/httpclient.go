package app

import (
	"net/http"
	"time"

	"epubmaker-desktop/internal/netx"
)

// One client for the two one-shot downloads the reader can trigger from the Me
// page: a dictionary CSV and a font file.
//
// Both used http.Get, i.e. http.DefaultClient, which has no timeout at all. A
// CDN that accepts the connection and then stops talking left the call pending
// forever — the "下载中…" state stayed on screen with nothing to press, and the
// only way out was to kill the app. The bound is deliberately long: these are
// real files over phone networks, not a metadata probe.
//
// It is a variable so a test can shrink it. Nothing writes it at runtime.
var downloadTimeout = 10 * time.Minute

func downloadHTTPClient() *http.Client {
	// A fresh client per download: each one is a single request, and a client
	// carries its Timeout, which a shared one could not vary per call. The
	// transport underneath is shared, and prefers IPv4 (see internal/netx).
	return &http.Client{Timeout: downloadTimeout, Transport: netx.Transport(false)}
}
