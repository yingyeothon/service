package server

import (
	"net/http"
	"testing"
	"time"
)

// A channel's own cap refuses another player, lets the same player reconnect,
// frees the slot on close and leaves other channels alone.
func TestChannelConnectionCap(t *testing.T) {
	f := newFixture(t)
	const capped = "?channel=lobby_00000000000000c1"
	first, _, err := f.dial(t, capped, "bearer", jwtUA)
	if err != nil {
		t.Fatal(err)
	}
	readUntil(t, first, "hello")
	refused := func() bool {
		c, res, err := f.dial(t, capped, "bearer", jwtUB)
		if err == nil {
			_ = c.Close()
			return false
		}
		if res == nil || res.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("refusal: %v %v", res, err)
		}
		return true
	}
	if !refused() {
		t.Fatal("a second player got past a cap of 1")
	}
	other, _, err := f.dial(t, "?channel=lobby_0123456789abcdef", "bearer", jwtUB)
	if err != nil {
		t.Fatalf("another channel: %v", err)
	}
	readUntil(t, other, "hello")
	again, _, err := f.dial(t, capped, "bearer", jwtUA)
	if err != nil {
		t.Fatalf("reconnect while full: %v", err)
	}
	readUntil(t, again, "hello")
	// The replaced socket gives its slot back while the new one lives.
	waitSockets(t, f, "lobby_00000000000000c1", 1)
	if !refused() {
		t.Fatal("the reconnect left the cap open")
	}
	_ = again.Close()
	waitSockets(t, f, "lobby_00000000000000c1", 0)
	c := &f.server.reg.Counters
	if c.RejectedChannelFull.Load() != 2 || c.Rejected5xx.Load() != 0 || c.ConnectionsRejected.Load() != 2 {
		t.Fatalf("counters: full %d, 5xx %d", c.RejectedChannelFull.Load(), c.Rejected5xx.Load())
	}
	if refused() {
		t.Fatal("the slot was not freed")
	}
}

// On a q channel a new socket replaces the old one only within its game, so a
// second game is a second slot, not a reconnect.
func TestQChannelConnectionCap(t *testing.T) {
	f := newFixture(t)
	for _, g := range []string{"g1", "g2"} {
		f.mr.Set("game:test:ch_c:event:"+g, `{"gameId":"`+g+`","members":[{"memberId":"ua","name":"A","email":"a@example.com"}]}`)
	}
	const capped = "?channel=q_00000000000000c1&gameId="
	if _, _, err := f.dial(t, capped+"g1", "bearer", jwtUA); err != nil {
		t.Fatal(err)
	}
	if _, res, err := f.dial(t, capped+"g2", "bearer", jwtUA); err == nil || res == nil || res.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("a second game got past a cap of 1: %v %v", res, err)
	}
	if _, _, err := f.dial(t, capped+"g1", "bearer", jwtUA); err != nil {
		t.Fatalf("reconnect to the same game: %v", err)
	}
	waitSockets(t, f, "q_00000000000000c1", 1)
}

func waitSockets(t *testing.T, f *fixture, channelID string, want int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		got := 0
		f.server.mu.Lock()
		if c := f.server.live[channelID]; c != nil {
			got = c.total
		}
		f.server.mu.Unlock()
		if got == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s holds %d sockets, want %d", channelID, got, want)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestAdmit(t *testing.T) {
	s := &Server{live: map[string]*channelSockets{}}
	if !s.admit("c", "a", 2) || !s.admit("c", "b", 2) || s.admit("c", "x", 2) {
		t.Fatal("cap of 2")
	}
	// One extra socket per reconnecting user, never a third.
	if !s.admit("c", "a", 2) || s.admit("c", "a", 2) {
		t.Fatal("reconnect allowance")
	}
	if !s.admit("c", "x", 0) || !s.admit("d", "x", 1) {
		t.Fatal("0 is no cap; channels are separate")
	}
	for _, u := range []string{"a", "a", "b", "x"} {
		s.release("c", u)
	}
	s.release("d", "x")
	if len(s.live) != 0 {
		t.Fatalf("left over: %v", s.live)
	}
}
