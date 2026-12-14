// Package netx is the one place outbound HTTP connections are dialled.
//
// Every request this app makes leaves through a Transport from here, because
// there is a network failure that only the dial can avoid: on a China Telecom
// mobile route the IPv6 connection to some hosts is *accepted* and then reset
// during the TLS hello, a couple of hundred milliseconds in. The reader never
// sees a status code — just a sentence that does not arrive, a dictionary that
// spins, a sync that fails with "connection reset by peer":
//
//	read tcp [240e:46d:…]:53174->[2620:1ec:33:1::10]:443: read: connection reset by peer
//
// Go cannot fall back on its own. Happy Eyeballs only races the two families
// while the connection is being *made*; once it is made there is no retry on the
// other one. So the preference lives in DialContext below.
package netx

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"sync"
	"time"
)

// dialTimeout bounds one family's attempt. A family that has no route fails at
// once, so IPv6-only devices do not pay this twice; a family that accepts and
// then stalls does, which is the whole point of the bound.
const dialTimeout = 10 * time.Second

// DialContext connects over IPv4 first, and falls back to whatever the caller
// asked for.
//
// IPv4 when the host publishes an A record, the caller's network otherwise (an
// IPv6-only device, or a host with only AAAA). Do not "simplify" this back to a
// plain transport: the failure it prevents cannot be reproduced on a desktop
// with no IPv6 route, so no local run would ever notice it coming back.
func DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	d := &net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}
	conn, err := d.DialContext(ctx, "tcp4", addr)
	if err == nil {
		return conn, nil
	}
	// A cancelled context is not a reason to spend a second timeout on a family
	// that was not asked for; an IPv6-only path is the whole reason to try.
	if ctx.Err() != nil {
		return nil, err
	}
	return d.DialContext(ctx, network, addr)
}

// Transports are shared so connections are reused: the webdav insecure one used
// to be built per request, which was one TLS handshake per file.
var (
	plainOnce    sync.Once
	plainT       *http.Transport
	insecureOnce sync.Once
	insecureT    *http.Transport
)

// Transport returns the shared transport for outbound requests.
//
// `insecure` skips certificate verification, for the self-signed servers the
// webdav and opds settings sheets let the reader opt into. ProxyFromEnvironment
// so a desktop behind a proxy works; a phone has none set and connects directly.
func Transport(insecure bool) *http.Transport {
	if insecure {
		insecureOnce.Do(func() {
			insecureT = newTransport(&tls.Config{InsecureSkipVerify: true})
		})
		return insecureT
	}
	plainOnce.Do(func() { plainT = newTransport(nil) })
	return plainT
}

func newTransport(tlsCfg *tls.Config) *http.Transport {
	return &http.Transport{
		Proxy:           http.ProxyFromEnvironment,
		DialContext:     DialContext,
		TLSClientConfig: tlsCfg,
		// With a custom dial or TLS config the transport stops attempting HTTP/2
		// unless told otherwise; keep it, these are ordinary GETs and PUTs.
		ForceAttemptHTTP2: true,
	}
}
