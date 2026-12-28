package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"

	"github.com/yingyeothon/service/gateway/internal/authn"
	"github.com/yingyeothon/service/gateway/internal/console"
	"github.com/yingyeothon/service/gateway/internal/redisx"
)

const tok = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func jwt(sub string) string {
	h := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256"}`))
	p := base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf(`{"sub":%q,"exp":%d}`, sub, time.Now().Unix()+600)))
	return h + "." + p + ".sig"
}

var jwtUA, jwtUB, jwtBad = jwt("ua"), jwt("ub"), jwt("bad")

type fixture struct {
	srv    *httptest.Server
	mr     *miniredis.Miniredis
	rdb    *redis.Client
	server *Server
	gone   atomic.Bool
	// authRelease parks every verify of the `ch_slow` auth channel until
	// closed; authParked counts how many are waiting.
	authRelease chan struct{}
	authParked  atomic.Int32
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{authRelease: make(chan struct{})}
	auth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/c/ch_down/verify"):
			w.WriteHeader(500)
			return
		case strings.HasSuffix(r.URL.Path, "/c/ch_slow/verify"):
			f.authParked.Add(1)
			<-f.authRelease
			w.WriteHeader(401)
			return
		}
		if !strings.HasSuffix(r.URL.Path, "/c/ch_auth/verify") {
			w.WriteHeader(404)
			return
		}
		switch r.Header.Get("Authorization") {
		case "Bearer " + jwtUA:
			fmt.Fprintf(w, `{"userId":"ua","exp":%d,"channelId":"ch_auth"}`, time.Now().Unix()+600)
		case "Bearer " + jwtUB:
			fmt.Fprintf(w, `{"userId":"ub","exp":%d,"channelId":"ch_auth"}`, time.Now().Unix()+600)
		default:
			w.WriteHeader(401)
		}
	}))
	t.Cleanup(auth.Close)
	cons := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/gw/health" {
			_, _ = w.Write([]byte(`{"service":"yyt-console","gateway":true,"configured":true}`))
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+tok {
			w.WriteHeader(401)
			return
		}
		verify := auth.URL + "/c/ch_auth/verify"
		switch r.URL.Path {
		case "/gw/channels/lobby_0123456789abcdef":
			if f.gone.Load() {
				w.WriteHeader(410)
				return
			}
			fmt.Fprintf(w, `{"id":"lobby_0123456789abcdef","kind":"lobby","name":"l","expiresAt":9999999999,
			"config":{"authChannelId":"ch_auth","capabilities":{"pos":true,"say":["zone","user"],"party":true,"event":true,"debug":false},
			"flushIntervalMs":50,"maxMoveDelta":3,"rateLimit":50,"partySizeMax":4,"defaultZone":"Zone001","mapUrl":"https://d.example.com/m.json"},
			"authVerifyUrl":%q}`, verify)
		case "/gw/channels/q_0123456789abcdef":
			fmt.Fprintf(w, `{"id":"q_0123456789abcdef","kind":"q","name":"q","expiresAt":9999999999,"config":{"authChannelId":"ch_auth"},"authVerifyUrl":%q,
			"redis":{"eventKeyPrefix":"game:test:ch_q:event:","queueKeyPrefix":"game:test:ch_q:queue:","lockKeyPrefix":"game:test:ch_q:lock:","awaiterKeyPrefix":"game:test:ch_q:awaiter:","channelPrefix":"game:out:test:ch_q:"}}`, verify)
		case "/gw/channels/lobby_00000000000000c1":
			fmt.Fprintf(w, `{"id":"lobby_00000000000000c1","kind":"lobby","name":"l","expiresAt":9999999999,
			"config":{"authChannelId":"ch_auth","capabilities":{"party":true},"maxConnections":1},"authVerifyUrl":%q}`, verify)
		case "/gw/channels/q_00000000000000c1":
			fmt.Fprintf(w, `{"id":"q_00000000000000c1","kind":"q","name":"q","expiresAt":9999999999,"config":{"authChannelId":"ch_auth","maxConnections":1},"authVerifyUrl":%q,
			"redis":{"eventKeyPrefix":"game:test:ch_c:event:","queueKeyPrefix":"game:test:ch_c:queue:","lockKeyPrefix":"game:test:ch_c:lock:","awaiterKeyPrefix":"game:test:ch_c:awaiter:","channelPrefix":"game:out:test:ch_c:"}}`, verify)
		// Upstream trouble, one channel id per console answer.
		case "/gw/channels/lobby_00000000000000a0":
			w.WriteHeader(410)
		case "/gw/channels/lobby_00000000000000a1":
			w.WriteHeader(503)
			_, _ = w.Write([]byte(`{"details":{"reason":"gateway_not_configured"}}`))
		case "/gw/channels/lobby_00000000000000a2":
			w.WriteHeader(401)
		case "/gw/channels/lobby_00000000000000a3":
			w.WriteHeader(500)
		case "/gw/channels/lobby_00000000000000a4", "/gw/channels/lobby_00000000000000a5":
			// Auth unreachable (a4) or over budget (a5): the lobby config is
			// fine, only its auth channel differs.
			authCh := map[string]string{"lobby_00000000000000a4": "ch_down", "lobby_00000000000000a5": "ch_slow"}[strings.TrimPrefix(r.URL.Path, "/gw/channels/")]
			fmt.Fprintf(w, `{"id":%q,"kind":"lobby","name":"l","expiresAt":9999999999,
			"config":{"authChannelId":%q,"capabilities":{"pos":true},"flushIntervalMs":50,"maxMoveDelta":3,"rateLimit":50,"partySizeMax":4,"defaultZone":"Zone001","mapUrl":"https://d.example.com/m.json"},
			"authVerifyUrl":%q}`, strings.TrimPrefix(r.URL.Path, "/gw/channels/"), authCh, auth.URL+"/c/"+authCh+"/verify")
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(cons.Close)
	f.mr = miniredis.RunT(t)
	f.rdb = redis.NewClient(&redis.Options{Addr: f.mr.Addr()})
	t.Cleanup(func() { _ = f.rdb.Close() })
	f.server = New(Options{Stage: "test",
		Console:  console.New(console.Options{BaseURL: cons.URL, Token: tok, TTL: time.Minute}),
		Verifier: authn.New(authn.Options{}),
		Redis:    redisx.Wrap(f.rdb, "test"), ConfigTTL: time.Hour, OperatorToken: tok})
	f.srv = httptest.NewServer(f.server.Handler())
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fixture) dial(t *testing.T, query string, protocols ...string) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	d := websocket.Dialer{Subprotocols: protocols, HandshakeTimeout: 5 * time.Second}
	c, res, err := d.Dial("ws"+strings.TrimPrefix(f.srv.URL, "http")+"/"+query, nil)
	if c != nil {
		t.Cleanup(func() { _ = c.Close() })
	}
	return c, res, err
}

func read(t *testing.T, c *websocket.Conn) map[string]any {
	t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, b, err := c.ReadMessage()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("not json: %s", b)
	}
	return m
}

func readUntil(t *testing.T, c *websocket.Conn, typ string) map[string]any {
	t.Helper()
	for i := 0; i < 20; i++ {
		m := read(t, c)
		if m["type"] == typ {
			return m
		}
	}
	t.Fatalf("no %s frame", typ)
	return nil
}

func TestHandshakeRejections(t *testing.T) {
	f := newFixture(t)
	cases := []struct {
		name   string
		query  string
		protos []string
		status int
	}{
		{"no channel", "", []string{"bearer", jwtUA}, 400},
		{"unknown channel", "?channel=nope_0123456789abcdef", []string{"bearer", jwtUA}, 404},
		{"malformed channel", "?channel=../etc", []string{"bearer", jwtUA}, 404},
		{"no token", "?channel=lobby_0123456789abcdef", nil, 401},
		{"bad token", "?channel=lobby_0123456789abcdef", []string{"bearer", jwtBad}, 401},
		{"q without game", "?channel=q_0123456789abcdef", []string{"bearer", jwtUA}, 403},
		{"q not a member", "?channel=q_0123456789abcdef&gameId=g1", []string{"bearer", jwtUB}, 403},
	}
	f.mr.Set("game:test:ch_q:event:g1", `{"gameId":"g1","members":[{"memberId":"ua","name":"A","email":"a@example.com"}]}`)
	for _, tc := range cases {
		_, res, err := f.dial(t, tc.query, tc.protos...)
		if err == nil || res == nil || res.StatusCode != tc.status {
			code := 0
			if res != nil {
				code = res.StatusCode
			}
			t.Errorf("%s: status %d err %v", tc.name, code, err)
		}
	}
	res, _ := http.Get(f.srv.URL + "/?channel=lobby_0123456789abcdef")
	if res.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("plain GET: %d", res.StatusCode)
	}
	if f.server.reg.Counters.ConnectionsRejected.Load() < int64(len(cases)) || f.server.reg.Counters.Rejected401.Load() != 2 {
		t.Fatal("rejections not counted by status")
	}
	// Handshake limiter: the burst is per address.
	for i := 0; i < handshakeBurst+5; i++ {
		_, res, _ = f.dial(t, "?channel=nope_0123456789abcdef", "bearer", jwtUA)
		if res != nil && res.StatusCode == 429 {
			return
		}
	}
	t.Fatal("handshake flood never limited")
}

func TestLobbyRoundTrip(t *testing.T) {
	f := newFixture(t)
	a, res, err := f.dial(t, "?channel=lobby_0123456789abcdef", "bearer", jwtUA)
	if err != nil {
		t.Fatal(err)
	}
	if res.Header.Get("Sec-WebSocket-Protocol") != "bearer" {
		t.Fatalf("subprotocol not echoed: %q", res.Header.Get("Sec-WebSocket-Protocol"))
	}
	hello := read(t, a)
	if hello["type"] != "hello" || hello["userId"] != "ua" || hello["tick"].(float64) != 50 {
		t.Fatalf("hello: %v", hello)
	}
	connID := hello["connectionId"].(string)
	if !strings.HasPrefix(connID, f.server.Instance()+":") {
		t.Fatalf("connection id shape: %s", connID)
	}
	_ = a.WriteJSON(map[string]any{"type": "pos", "zone": "Zone001", "x": 1, "y": 1})
	readUntil(t, a, "snapshot")
	b, _, err := f.dial(t, "?channel=lobby_0123456789abcdef", "bearer", jwtUB)
	if err != nil {
		t.Fatal(err)
	}
	read(t, b)
	_ = b.WriteJSON(map[string]any{"type": "pos", "zone": "Zone001", "x": 2, "y": 2})
	if snap := readUntil(t, b, "snapshot"); len(snap["peers"].([]any)) != 1 {
		t.Fatalf("snapshot: %v", snap)
	}
	if e := readUntil(t, a, "enter"); e["userId"] != "ub" {
		t.Fatalf("enter: %v", e)
	}
	_ = b.WriteJSON(map[string]any{"type": "pos", "zone": "Zone001", "x": 3, "y": 2})
	if p := readUntil(t, a, "pos"); len(p["peers"].([]any)) == 0 {
		t.Fatalf("pos batch: %v", p)
	}
	_ = a.WriteJSON(map[string]any{"type": "say", "scope": "user", "to": "ub", "text": "hi"})
	if s := readUntil(t, b, "say"); s["text"] != "hi" || s["from"] != "ua" {
		t.Fatalf("say: %v", s)
	}
	// A second socket for ua replaces the first with 4000.
	a2, _, err := f.dial(t, "?channel=lobby_0123456789abcdef", "bearer", jwtUA)
	if err != nil {
		t.Fatal(err)
	}
	read(t, a2)
	// `hello` precedes the restore; the `snapshot` says a2 is in the zone.
	readUntil(t, a2, "snapshot")
	_ = a.SetReadDeadline(time.Now().Add(3 * time.Second))
	for {
		_, _, err := a.ReadMessage()
		if err != nil {
			ce, ok := err.(*websocket.CloseError)
			if !ok || ce.Code != 4000 {
				t.Fatalf("replace close: %v", err)
			}
			break
		}
	}
	_ = b.Close()
	if l := readUntil(t, a2, "leave"); l["userId"] != "ub" {
		t.Fatalf("leave: %v", l)
	}
	// Channel gone on refresh → 4004.
	f.gone.Store(true)
	f.server.Refresh(context.Background())
	_ = a2.SetReadDeadline(time.Now().Add(3 * time.Second))
	for {
		_, _, err := a2.ReadMessage()
		if err != nil {
			ce, ok := err.(*websocket.CloseError)
			if !ok || ce.Code != 4004 {
				t.Fatalf("gone close: %v", err)
			}
			break
		}
	}
	deadline := time.Now().Add(2 * time.Second)
	for f.server.reg.Gauges.Connections.Load() != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if f.server.reg.Gauges.Connections.Load() != 0 {
		t.Fatal("connection gauge not back to zero")
	}
}

func TestQRoundTripAndShutdown(t *testing.T) {
	f := newFixture(t)
	f.mr.Set("game:test:ch_q:event:g1", `{"gameId":"g1","members":[{"memberId":"ua","name":"A","email":"a@example.com"}]}`)
	a, _, err := f.dial(t, "?channel=q_0123456789abcdef&gameId=g1", "bearer", jwtUA)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if items, _ := f.mr.List("game:test:ch_q:queue:g1"); len(items) == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	items, _ := f.mr.List("game:test:ch_q:queue:g1")
	if len(items) != 1 || !strings.Contains(items[0], `"type":"enter"`) {
		t.Fatalf("enter not pushed: %v", items)
	}
	var env struct {
		Item struct {
			ConnectionID string `json:"connectionId"`
		} `json:"item"`
	}
	_ = json.Unmarshal([]byte(items[0]), &env)
	_ = a.WriteJSON(map[string]any{"type": "move", "dir": "n"})
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if items, _ = f.mr.List("game:test:ch_q:queue:g1"); len(items) == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if len(items) != 2 || !strings.Contains(items[1], `"connectionId":"`+env.Item.ConnectionID+`"`) {
		t.Fatalf("move not pushed: %v", items)
	}
	ctx := context.Background()
	for f.rdb.PubSubNumSub(ctx, "game:out:test:ch_q:g1").Val()["game:out:test:ch_q:g1"] == 0 {
		time.Sleep(10 * time.Millisecond)
	}
	f.rdb.Publish(ctx, "game:out:test:ch_q:g1", `{"op":"send","connectionId":"`+env.Item.ConnectionID+`","message":{"type":"snapshot","hp":3}}`)
	if m := read(t, a); m["type"] != "snapshot" || m["hp"].(float64) != 3 {
		t.Fatalf("snapshot: %v", m)
	}
	// Shutdown: 1001 to the client, `leave` pushed, subscription gone.
	sctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if err := f.server.Shutdown(sctx); err != nil {
		t.Fatalf("shutdown: %v", err)
	}
	_ = a.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, _, err = a.ReadMessage()
	if ce, ok := err.(*websocket.CloseError); !ok || ce.Code != 1001 {
		t.Fatalf("shutdown close: %v", err)
	}
	items, _ = f.mr.List("game:test:ch_q:queue:g1")
	if len(items) != 3 || !strings.Contains(items[2], `"type":"leave"`) {
		t.Fatalf("leave not pushed: %v", items)
	}
	if f.rdb.PubSubNumSub(ctx, "game:out:test:ch_q:g1").Val()["game:out:test:ch_q:g1"] != 0 {
		t.Fatal("subscription leaked")
	}
	_, res, _ := f.dial(t, "?channel=q_0123456789abcdef&gameId=g1", "bearer", jwtUA)
	if res == nil || res.StatusCode != 503 {
		t.Fatal("accepting after shutdown")
	}
	hres, _ := http.Get(f.srv.URL + "/healthz")
	if hres.StatusCode != 503 {
		t.Fatalf("healthz during shutdown: %d", hres.StatusCode)
	}
}

func TestHealthAndMetrics(t *testing.T) {
	f := newFixture(t)
	res, err := http.Get(f.srv.URL + "/healthz")
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("healthz: %v %v", res, err)
	}
	var h map[string]any
	_ = json.NewDecoder(res.Body).Decode(&h)
	if h["redis"] != "ok" || h["console"] != "ok" || h["service"] != "yyt-gateway" {
		t.Fatalf("health body: %v", h)
	}
	res, _ = http.Get(f.srv.URL + "/metrics")
	var m map[string]any
	_ = json.NewDecoder(res.Body).Decode(&m)
	if _, ok := m["counters"]; !ok || m["channels"] != nil {
		t.Fatalf("public metrics: %v", m)
	}
	req, _ := http.NewRequest(http.MethodGet, f.srv.URL+"/metrics", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	res, _ = http.DefaultClient.Do(req)
	_ = json.NewDecoder(res.Body).Decode(&m)
	if _, ok := m["channels"]; !ok {
		t.Fatalf("operator metrics lack channels: %v", m)
	}
	res, _ = http.Get(f.srv.URL + "/livez")
	if res.StatusCode != 200 {
		t.Fatal("livez")
	}
	f.mr.Close()
	res, _ = http.Get(f.srv.URL + "/healthz")
	if res.StatusCode != 503 {
		t.Fatal("redis down not reported")
	}
	res, _ = http.Get(f.srv.URL + "/livez")
	if res.StatusCode != 200 {
		t.Fatal("livez must not depend on redis")
	}
}

func TestPartyRoute(t *testing.T) {
	f := newFixture(t)
	get := func(path, bearer string) (int, map[string]any) {
		t.Helper()
		req, _ := http.NewRequest("GET", f.srv.URL+path, nil)
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var m map[string]any
		_ = json.NewDecoder(res.Body).Decode(&m)
		return res.StatusCode, m
	}
	lobbyQ := "?channel=lobby_0123456789abcdef"
	if st, _ := get("/parties/pty_0123456789abcdef", ""); st != 400 {
		t.Fatalf("no channel: %d", st)
	}
	if st, _ := get("/parties/pty_0123456789abcdef"+lobbyQ, ""); st != 401 {
		t.Fatalf("no bearer with channel: %d", st)
	}
	if st, _ := get("/parties/pty_0123456789abcdef"+lobbyQ, jwtBad); st != 401 {
		t.Fatalf("bad token: %d", st)
	}
	if st, _ := get("/parties/pty_0123456789abcdef?channel=q_0123456789abcdef", jwtUA); st != 404 {
		t.Fatalf("q channel: %d", st)
	}
	if st, _ := get("/parties/pty_0123456789abcdef"+lobbyQ, jwtUA); st != 404 {
		t.Fatalf("unknown party: %d", st)
	}
	// Form a party over the socket, then read it back over HTTP.
	a, _, err := f.dial(t, lobbyQ, "bearer", jwtUA)
	if err != nil {
		t.Fatal(err)
	}
	read(t, a)
	_ = a.WriteJSON(map[string]any{"type": "party.create"})
	roster := readUntil(t, a, "party")
	pid := roster["partyId"].(string)
	b, _, err := f.dial(t, lobbyQ, "bearer", jwtUB)
	if err != nil {
		t.Fatal(err)
	}
	read(t, b)
	// ub is not a member yet: same 404 as an unknown party.
	if st, _ := get("/parties/"+pid+lobbyQ, jwtUB); st != 404 {
		t.Fatalf("non-member: %d", st)
	}
	_ = a.WriteJSON(map[string]any{"type": "party.invite", "userId": "ub"})
	readUntil(t, b, "party.invite")
	_ = b.WriteJSON(map[string]any{"type": "party.accept", "partyId": pid})
	readUntil(t, b, "party")
	st, m := get("/parties/"+pid+lobbyQ, jwtUB)
	if st != 200 || m["partyId"] != pid || m["leaderId"] != "ua" {
		t.Fatalf("roster: %d %v", st, m)
	}
	members := m["members"].([]any)
	if len(members) != 2 || members[0].(map[string]any)["online"] != true {
		t.Fatalf("members: %v", members)
	}
	if _, ok := m["invited"]; ok {
		t.Fatalf("invited must not be exposed: %v", m)
	}
	_ = b.Close()
	time.Sleep(100 * time.Millisecond)
	_, m = get("/parties/"+pid+lobbyQ, jwtUA)
	for _, mm := range m["members"].([]any) {
		e := mm.(map[string]any)
		if e["userId"] == "ub" && e["online"] != false {
			t.Fatalf("ub should be offline: %v", m)
		}
	}
	if c := &f.server.reg.Counters; c.PartyReads.Load() != 2 || c.PartyRejected.Load() != 6 {
		t.Fatalf("party counters: reads=%d rejected=%d", c.PartyReads.Load(), c.PartyRejected.Load())
	}
}

// upstreamCases are the refusals the shared gauntlet (`channelFor`,
// `identityFor`) derives from console and auth trouble; both entry points
// must answer them with the same status.
var upstreamCases = []struct {
	name    string
	channel string
	status  int
	message string
}{
	{"channel gone", "lobby_00000000000000a0", 410, "channel is expired or disabled"},
	{"console not configured", "lobby_00000000000000a1", 503, "gateway is not configured"},
	{"console refuses gateway token", "lobby_00000000000000a2", 503, "gateway is not configured"},
	{"console down", "lobby_00000000000000a3", 502, "cannot read channel configuration"},
	{"auth down", "lobby_00000000000000a4", 502, "cannot verify token"},
}

func TestHandshakeUpstreamRefusals(t *testing.T) {
	f := newFixture(t)
	for _, tc := range upstreamCases {
		_, res, err := f.dial(t, "?channel="+tc.channel, "bearer", jwtUA)
		if err == nil || res == nil || res.StatusCode != tc.status {
			t.Errorf("%s: res %v err %v", tc.name, res, err)
			continue
		}
		var m map[string]any
		_ = json.NewDecoder(res.Body).Decode(&m)
		if m["message"] != tc.message {
			t.Errorf("%s: message %v", tc.name, m["message"])
		}
	}
	if c := &f.server.reg.Counters; c.ConnectionsRejected.Load() != int64(len(upstreamCases)) {
		t.Fatalf("rejections counted: %d", c.ConnectionsRejected.Load())
	}
}

func TestPartyRouteUpstreamRefusals(t *testing.T) {
	f := newFixture(t)
	for _, tc := range upstreamCases {
		req, _ := http.NewRequest("GET", f.srv.URL+"/parties/pty_0123456789abcdef?channel="+tc.channel, nil)
		req.Header.Set("Authorization", "Bearer "+jwtUA)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]any
		_ = json.NewDecoder(res.Body).Decode(&m)
		res.Body.Close()
		if res.StatusCode != tc.status || m["message"] != tc.message {
			t.Errorf("%s: %d %v", tc.name, res.StatusCode, m)
		}
	}
	if c := &f.server.reg.Counters; c.PartyRejected.Load() != int64(len(upstreamCases)) {
		t.Fatalf("party rejections counted: %d", c.PartyRejected.Load())
	}
}

// Over the verify budget the handshake fails fast with 503 instead of
// queueing behind auth; the party route shares the verifier, so it does too.
func TestHandshakeAuthBudget(t *testing.T) {
	f := newFixture(t)
	slow := "?channel=lobby_00000000000000a5"
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ { // authn.maxInflight
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, _, _ = f.dial(t, slow, "bearer", jwt(fmt.Sprintf("s%d", i)))
		}(i)
	}
	for deadline := time.Now().Add(3 * time.Second); f.authParked.Load() < 8; {
		if time.Now().After(deadline) {
			t.Fatalf("only %d verifies parked", f.authParked.Load())
		}
		time.Sleep(5 * time.Millisecond)
	}
	_, res, _ := f.dial(t, slow, "bearer", jwt("extra"))
	if res == nil || res.StatusCode != 503 {
		t.Fatalf("over budget: %v", res)
	}
	var m map[string]any
	_ = json.NewDecoder(res.Body).Decode(&m)
	if m["message"] != "too many verifications in flight" {
		t.Fatalf("message: %v", m)
	}
	req, _ := http.NewRequest("GET", f.srv.URL+"/parties/pty_0123456789abcdef"+slow, nil)
	req.Header.Set("Authorization", "Bearer "+jwt("party"))
	pres, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	pres.Body.Close()
	if pres.StatusCode != 503 {
		t.Fatalf("party over budget: %d", pres.StatusCode)
	}
	close(f.authRelease)
	wg.Wait()
}

// TestPresenceRoute covers `GET /presence`: the answer and what it means. The
// session keys are written straight into Redis rather than by dialling
// sockets -- that is exactly what the route reads, and it keeps the test
// honest about the fact that "online" is a key with a TTL, not a live
// connection (`docs/decisions.md` *Serverless clients* #10).
//
// The refusals live in their own test because the per-address handshake bucket
// is shared by every request of one fixture, and a dozen refusals in a row
// would run it dry and turn the last of them into a 429.
func TestPresenceRoute(t *testing.T) {
	f := newFixture(t)
	const lobby = "lobby_0123456789abcdef"
	online := strings.Repeat("a", 32)
	offline := strings.Repeat("b", 32)
	f.mr.Set("gateway:test:session:lobby:"+lobby+":"+online, "conn-1")

	st, m := f.presence(t, "?channel="+lobby+"&users="+online+","+offline, jwtUA)
	if st != 200 || m["type"] != "presence" {
		t.Fatalf("presence: %d %v", st, m)
	}
	users := m["users"].([]any)
	if len(users) != 2 {
		t.Fatalf("users: %v", users)
	}
	first := users[0].(map[string]any)
	second := users[1].(map[string]any)
	if first["userId"] != online || first["online"] != true {
		t.Fatalf("online: %v", first)
	}
	// "offline" and "no such player" are deliberately the same answer: the
	// route confirms ids the caller already holds, it never discovers one.
	if second["userId"] != offline || second["online"] != false {
		t.Fatalf("offline: %v", second)
	}
	// Duplicates collapse, and the order is the caller's.
	_, m = f.presence(t, "?channel="+lobby+"&users="+online+","+online, jwtUA)
	if len(m["users"].([]any)) != 1 {
		t.Fatalf("dedupe: %v", m)
	}
	if f.server.reg.Counters.PresenceReads.Load() != 2 {
		t.Fatalf("reads: %d", f.server.reg.Counters.PresenceReads.Load())
	}
}

func TestPresenceRefusals(t *testing.T) {
	f := newFixture(t)
	const lobby = "lobby_0123456789abcdef"
	user := strings.Repeat("a", 32)
	many := make([]string, presenceMax+1)
	for i := range many {
		many[i] = fmt.Sprintf("%032x", i)
	}
	for _, c := range []struct {
		name   string
		query  string
		bearer string
		want   int
	}{
		{"no channel", "?users=" + user, jwtUA, 400},
		{"no users", "?channel=" + lobby, jwtUA, 400},
		// A malformed id is a 400, not a silent "offline": the shape is the
		// caller's own id shape, and a key segment carrying `:` would address
		// another subtree entirely.
		{"short id", "?channel=" + lobby + "&users=ua", jwtUA, 400},
		{"key injection", "?channel=" + lobby + "&users=lobby:x", jwtUA, 400},
		{"upper case", "?channel=" + lobby + "&users=" + strings.ToUpper(user), jwtUA, 400},
		{"over the cap", "?channel=" + lobby + "&users=" + strings.Join(many, ","), jwtUA, 400},
		{"no bearer", "?channel=" + lobby + "&users=" + user, "", 401},
		{"bad token", "?channel=" + lobby + "&users=" + user, jwtBad, 401},
		// A `q` channel keeps its sessions under another subtree; answering
		// for one would report every player of it offline.
		{"q channel", "?channel=q_0123456789abcdef&users=" + user, jwtUA, 404},
	} {
		if st, _ := f.presence(t, c.query, c.bearer); st != c.want {
			t.Fatalf("%s: %d", c.name, st)
		}
	}
	if f.server.reg.Counters.PresenceRejected.Load() != 9 {
		t.Fatalf("rejections: %d", f.server.reg.Counters.PresenceRejected.Load())
	}
	if f.server.reg.Counters.PresenceReads.Load() != 0 {
		t.Fatalf("nothing should have been read")
	}
}

func (f *fixture) presence(t *testing.T, query, bearer string) (int, map[string]any) {
	t.Helper()
	req, _ := http.NewRequest("GET", f.srv.URL+"/presence"+query, nil)
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var m map[string]any
	_ = json.NewDecoder(res.Body).Decode(&m)
	return res.StatusCode, m
}
