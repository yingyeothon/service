package cmd

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func withStore(app map[string]any, extra map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range app {
		out[k] = v
	}
	for k, v := range extra {
		out[k] = v
	}
	return out
}

const testPlay = "https://play.google.com/store/apps/details?id=com.example.game"

func TestCatalogAppUpdateStoreLinks(t *testing.T) {
	withProject(t)
	var patch recorded
	f := newFake(t, ctxRoutes(map[string]func(recorded) (int, any){
		"PATCH /catalog/apps/ca_1": func(r recorded) (int, any) {
			patch = r
			return 200, withStore(sampleApp, map[string]any{
				"storeLinks": map[string]any{"android": testPlay, "ios": nil, "title": "My Game", "summary": "Line"},
				"storeUrl":   "https://console.example/s/ca_1",
			})
		},
	}, nil, []any{sampleApp}, nil))
	md := filepath.Join(t.TempDir(), "s.txt")
	_ = os.WriteFile(md, []byte("Line\n"), 0o644)
	out, _, err := run(t, f, "catalog", "app", "update", "my-game",
		"--store-android", testPlay, "--store-title", " My Game ", "--store-summary", "@"+md, "--store-ios", "")
	if err != nil {
		t.Fatal(err)
	}
	links, _ := patch.Body["storeLinks"].(map[string]any)
	if links["android"] != testPlay || links["title"] != "My Game" || links["summary"] != "Line" {
		t.Fatalf("storeLinks %v", links)
	}
	// An empty value clears: JSON null, present.
	if v, has := links["ios"]; !has || v != nil {
		t.Fatalf("ios must be null: %v", links)
	}
	if _, has := patch.Body["name"]; has {
		t.Fatalf("only the set keys: %v", patch.Body)
	}
	if !strings.Contains(out, "storeUrl") || !strings.Contains(out, "https://console.example/s/ca_1") {
		t.Fatalf("out %q", out)
	}
	// Only one store flag: only that key.
	if _, _, err := run(t, f, "catalog", "app", "update", "ca_1", "--store-title", "T"); err != nil {
		t.Fatal(err)
	}
	if links = patch.Body["storeLinks"].(map[string]any); len(links) != 1 || links["title"] != "T" {
		t.Fatalf("one key %v", links)
	}
}

func TestCatalogStore(t *testing.T) {
	withProject(t)
	app := sampleApp
	f := newFake(t, ctxRoutes(map[string]func(recorded) (int, any){
		"GET /catalog/apps/ca_1": func(recorded) (int, any) { return 200, app },
	}, nil, []any{sampleApp}, nil))
	if _, _, err := run(t, f, "catalog", "store", "my-game"); err == nil || !strings.Contains(err.Error(), "no store address") {
		t.Fatalf("want a no-address error, got %v", err)
	}
	app = withStore(sampleApp, map[string]any{
		"storeLinks": map[string]any{"android": testPlay, "ios": nil, "title": nil, "summary": nil},
		"storeUrl":   "https://console.example/s/ca_1",
		"icon":       nil,
	})
	out, _, err := run(t, f, "catalog", "store", "my-game")
	if err != nil || out != "https://console.example/s/ca_1\n" {
		t.Fatalf("out %q err %v", out, err)
	}
	out, _, err = run(t, f, "catalog", "store", "my-game", "--json")
	if err != nil || !strings.Contains(out, `"storeUrl": "https://console.example/s/ca_1"`) || !strings.Contains(out, testPlay) {
		t.Fatalf("json %q err %v", out, err)
	}
}

func TestCatalogAppIconSetAndRm(t *testing.T) {
	withProject(t)
	png := []byte("\x89PNG\r\n\x1a\nfake")
	sum := sha256.Sum256(png)
	hash := hex.EncodeToString(sum[:])
	var presign, commit recorded
	put := false
	deleted := false
	var f *fakeConsole
	f = newFake(t, ctxRoutes(map[string]func(recorded) (int, any){
		"POST /catalog/apps/ca_1/icon": func(r recorded) (int, any) {
			presign = r
			return 201, map[string]any{
				"uploadId": "icon-ca_1-" + hash, "key": "uploads/icon-ca_1-" + hash + "/icon.png",
				"url": f.srv.URL + "/s3put", "method": "PUT",
				"headers":   map[string]string{"content-type": "image/png"},
				"expiresAt": 1756003600,
			}
		},
		"PUT /s3put": func(recorded) (int, any) { put = true; return 200, nil },
		"POST /catalog/apps/ca_1/icon/commit": func(r recorded) (int, any) {
			commit = r
			return 200, withStore(sampleApp, map[string]any{
				"icon": map[string]any{"url": "https://dev-d.yyt.life/apps/ca_1/icons/" + hash + ".png", "sha256": hash, "width": 512, "height": 512},
			})
		},
		"DELETE /catalog/apps/ca_1/icon": func(recorded) (int, any) { deleted = true; return 204, nil },
	}, nil, []any{sampleApp}, nil))
	file := filepath.Join(t.TempDir(), "icon.png")
	_ = os.WriteFile(file, png, 0o644)
	out, _, err := run(t, f, "catalog", "app", "icon", "set", "my-game", file)
	if err != nil {
		t.Fatal(err)
	}
	if presign.Body["sha256"] != hash || presign.Body["size"] != float64(len(png)) || !put || commit.Body["sha256"] != hash {
		t.Fatalf("presign %v put %v commit %v", presign.Body, put, commit.Body)
	}
	if !strings.Contains(out, "/icons/"+hash+".png") {
		t.Fatalf("out %q", out)
	}
	if out, _, err = run(t, f, "catalog", "app", "icon", "rm", "ca_1"); err != nil || out != "deleted\n" || !deleted {
		t.Fatalf("rm out %q err %v", out, err)
	}
	// Too large is refused before any request.
	big := filepath.Join(t.TempDir(), "big.png")
	_ = os.WriteFile(big, make([]byte, pictureMaxBytes+1), 0o644)
	presign = recorded{}
	if _, _, err := run(t, f, "catalog", "app", "icon", "set", "ca_1", big); err == nil || presign.Path != "" {
		t.Fatalf("big: err %v presign %v", err, presign)
	}
}
