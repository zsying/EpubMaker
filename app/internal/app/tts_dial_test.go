package app

import (
	"context"
	"io"
	"net"
	"testing"
	"time"
)

// The read-aloud handshake has to reach Microsoft over IPv4 when the device has
// one. A China Telecom mobile route to `speech.platform.bing.com` over IPv6
// accepts the TCP connection and then resets it during the TLS hello (~200ms) —
// the 2026-11-09 log line:
//
//	read tcp [240e:46d:...]:53174->[2620:1ec:33:1::10]:443: read: connection reset by peer
//
// Go will not retry that on IPv4: Happy Eyeballs only falls back while the
// connection is being *made*, and this one was made. So the preference has to be
// expressed in the dial. These two tests pin both halves of it without touching
// the network: a listener on loopback v4 must be reached over v4, and a listener
// that only exists on v6 must still be reached.

func TestEdgeDialUsesIPv4(t *testing.T) {
	ln := listenOn(t, "tcp4", "127.0.0.1:0")
	defer ln.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := edgeDialContext(ctx, "tcp", ln.Addr().String())
	if err != nil {
		t.Fatalf("dial %s: %v", ln.Addr(), err)
	}
	defer conn.Close()
	if ip := conn.RemoteAddr().(*net.TCPAddr).IP; ip.To4() == nil {
		t.Fatalf("dialled %s, want an IPv4 address", conn.RemoteAddr())
	}
}

// v6-only is the case the fallback exists for: an IPv4-first dial must not turn
// an IPv6-only network into "no online voice at all".
func TestEdgeDialFallsBackToIPv6(t *testing.T) {
	ln := listenOn(t, "tcp6", "[::1]:0")
	defer ln.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := edgeDialContext(ctx, "tcp", ln.Addr().String())
	if err != nil {
		t.Fatalf("dial %s: %v", ln.Addr(), err)
	}
	defer conn.Close()
	if ip := conn.RemoteAddr().(*net.TCPAddr).IP; ip.To4() != nil {
		t.Fatalf("dialled %s, want the IPv6 address", conn.RemoteAddr())
	}
}

// listenOn opens a listener and swallows the connections the dials above leave
// behind, so the tests do not depend on the backlog size.
func listenOn(t *testing.T, network, addr string) net.Listener {
	t.Helper()
	ln, err := net.Listen(network, addr)
	if err != nil {
		t.Skipf("this machine cannot listen on %s %s: %v", network, addr, err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			io.Copy(io.Discard, c)
			c.Close()
		}
	}()
	return ln
}
