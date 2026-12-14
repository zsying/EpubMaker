package netx

import (
	"context"
	"io"
	"net"
	"testing"
	"time"
)

// The dial prefers IPv4 because of a failure that is not a slow network: on a
// China Telecom mobile route the IPv6 connection to speech.platform.bing.com is
// accepted and then reset during the TLS hello (~200ms in):
//
//	read tcp [240e:46d:…]:53174->[2620:1ec:33:1::10]:443: read: connection reset by peer
//
// Go will not retry that on IPv4 — Happy Eyeballs only falls back while the
// connection is being *made*, and this one was made. So the preference has to be
// expressed in the dial. These two tests pin both halves of it without touching
// the network: a listener on loopback v4 must be reached over v4, and a listener
// that only exists on v6 must still be reached.

func TestDialUsesIPv4(t *testing.T) {
	ln := listenOn(t, "tcp4", "127.0.0.1:0")
	defer ln.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := DialContext(ctx, "tcp", ln.Addr().String())
	if err != nil {
		t.Fatalf("dial %s: %v", ln.Addr(), err)
	}
	defer conn.Close()
	if ip := conn.RemoteAddr().(*net.TCPAddr).IP; ip.To4() == nil {
		t.Fatalf("dialled %s, want an IPv4 address", conn.RemoteAddr())
	}
}

// v6-only is the case the fallback exists for: an IPv4-first dial must not turn
// an IPv6-only network into "no network at all".
func TestDialFallsBackToIPv6(t *testing.T) {
	ln := listenOn(t, "tcp6", "[::1]:0")
	defer ln.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := DialContext(ctx, "tcp", ln.Addr().String())
	if err != nil {
		t.Fatalf("dial %s: %v", ln.Addr(), err)
	}
	defer conn.Close()
	if ip := conn.RemoteAddr().(*net.TCPAddr).IP; ip.To4() != nil {
		t.Fatalf("dialled %s, want the IPv6 address", conn.RemoteAddr())
	}
}

// A cancelled context must not spend a second dial timeout on a family the
// caller never asked for: the first attempt is allowed to fail on its own, but
// the retry is what a cancelled request cannot afford.
func TestDialStopsWhenCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	start := time.Now()
	if _, err := DialContext(ctx, "tcp", "127.0.0.1:1"); err == nil {
		t.Fatal("dial with a cancelled context succeeded")
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("cancelled dial took %s", took)
	}
}

// Transport is shared, not built per call: webdav used to build the insecure one
// per request, which cost a TLS handshake per file.
func TestTransportIsShared(t *testing.T) {
	if Transport(false) != Transport(false) {
		t.Fatal("plain transport is rebuilt per call")
	}
	if Transport(true) != Transport(true) {
		t.Fatal("insecure transport is rebuilt per call")
	}
	if Transport(false) == Transport(true) {
		t.Fatal("insecure transport is the same object as the plain one")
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
