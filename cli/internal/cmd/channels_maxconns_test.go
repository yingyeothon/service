package cmd

import (
	"strings"
	"testing"
)

// `--max-connections` caps a lobby or q channel's live sockets.
func TestChannelsCreateMaxConnections(t *testing.T) {
	for _, tc := range []struct{ kind, value, want string }{
		{"lobby", "0", "must be positive"},
		{"q", "0", "must be positive"},
		{"topic", "5", "--max-connections does not apply"},
	} {
		_, _, err := run(t, newFake(t, nil), "channels", "create", "--project", "p", "--kind", tc.kind, "--name", "n",
			"--auth-channel", "auth_0123", "--max-connections", tc.value)
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("%s %s: err = %v", tc.kind, tc.value, err)
		}
	}
}

func TestChannelsMaxConnections(t *testing.T) {
	for _, kind := range []string{"lobby", "q"} {
		var sent map[string]any
		ch := map[string]any{}
		for k, v := range sampleChannel {
			ch[k] = v
		}
		ch["kind"] = kind
		ch["config"] = map[string]any{"authChannelId": "auth_1", "maxConnections": 9}
		f := newFake(t, map[string]func(recorded) (int, any){
			"GET /channels/auth_0123": func(recorded) (int, any) { return 200, ch },
			"PATCH /channels/auth_0123": func(r recorded) (int, any) {
				sent = r.Body
				return 200, ch
			},
		})
		// 0 must reach the server: an absent field keeps the stored cap.
		for flag, want := range map[string]float64{"48": 48, "0": 0} {
			if _, _, err := run(t, f, "channels", "update", "auth_0123", "--max-connections", flag); err != nil {
				t.Fatalf("%s %s: %v", kind, flag, err)
			}
			if cfg, _ := sent["config"].(map[string]any); cfg["maxConnections"] != want || cfg["authChannelId"] != "auth_1" {
				t.Fatalf("%s %s sent %v", kind, flag, sent)
			}
		}
		if _, _, err := run(t, f, "channels", "update", "auth_0123", "--max-connections", "-1"); err == nil ||
			!strings.Contains(err.Error(), "must be positive") {
			t.Fatalf("%s: err = %v", kind, err)
		}
	}
}
