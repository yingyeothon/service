package cmd

import (
	"strings"
	"testing"
)

// `--guest` switches anonymous sign-in on an auth channel
// (`docs/decisions.md` *Guest sign-in*).
func TestChannelsGuestFlag(t *testing.T) {
	var sent map[string]any
	routes := func(kind string) map[string]func(recorded) (int, any) {
		ch := map[string]any{}
		for k, v := range sampleChannel {
			ch[k] = v
		}
		ch["kind"] = kind
		return map[string]func(recorded) (int, any){
			"GET /channels/auth_0123": func(recorded) (int, any) { return 200, ch },
			"PATCH /channels/auth_0123": func(r recorded) (int, any) {
				sent = r.Body
				return 200, ch
			},
		}
	}
	for _, tc := range []struct {
		flag string
		want any
	}{{"--guest", true}, {"--guest=false", false}} {
		if _, _, err := run(t, newFake(t, routes("auth")), "channels", "update", "auth_0123", tc.flag); err != nil {
			t.Fatalf("%s: %v", tc.flag, err)
		}
		cfg, _ := sent["config"].(map[string]any)
		if len(cfg) != 1 || cfg["guest"] != tc.want {
			t.Fatalf("%s sent %v", tc.flag, sent)
		}
	}
	// An edit that does not name it says nothing about it: the server keeps it.
	if _, _, err := run(t, newFake(t, routes("auth")), "channels", "update", "auth_0123", "--token-ttl", "60"); err != nil {
		t.Fatal(err)
	}
	if cfg, _ := sent["config"].(map[string]any); len(cfg) != 1 {
		t.Fatalf("sent %v", sent)
	}
	if _, _, err := run(t, newFake(t, routes("lobby")), "channels", "update", "auth_0123", "--guest"); err == nil ||
		!strings.Contains(err.Error(), "--guest does not apply") {
		t.Fatalf("err = %v", err)
	}
}
