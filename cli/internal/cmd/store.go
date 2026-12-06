package cmd

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"

	"github.com/spf13/cobra"

	"github.com/yingyeothon/service/cli/internal/api"
	"github.com/yingyeothon/service/cli/internal/output"
)

// Store links and the app's pictures (docs/decisions.md *Catalog share links
// and install bridge* #11, #14): the Google Play / App Store addresses the
// public page `/s/{appId}` sends a phone to, the card's own text, and the two
// picture slots — the preview image on share cards and the square icon on the
// store link card. The console checks every value; the CLI only shapes the
// request.

type storeLinks struct {
	Android *string `json:"android"`
	IOS     *string `json:"ios"`
	Title   *string `json:"title"`
	Summary *string `json:"summary"`
}

type appPicture struct {
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

// pictureMaxBytes is the console's APP_IMAGE_MAX_BYTES.
const pictureMaxBytes = 2 * 1024 * 1024

// storeLinkFlags are `catalog app update`'s store flags: flag → body key.
var storeLinkFlags = []struct{ flag, key, usage string }{
	{"store-android", "android", "Google Play page (https://play.google.com/store/apps/details?id=…; empty clears)"},
	{"store-ios", "ios", "App Store page (https://apps.apple.com/[cc/]app/…; empty clears)"},
	{"store-title", "title", "store link card title, one line, max 100 chars (empty clears)"},
	{"store-summary", "summary", "store link card summary, max 2000 chars, or @file (empty clears)"},
}

// storeLinksBody is the `storeLinks` object for the flags the user set, or
// nil when none was: an empty value clears its key (JSON null).
func storeLinksBody(cmd *cobra.Command, vals map[string]*string) (map[string]any, error) {
	out := map[string]any{}
	for _, f := range storeLinkFlags {
		if !cmd.Flags().Changed(f.flag) {
			continue
		}
		v := *vals[f.flag]
		if f.key == "summary" {
			b, err := readBody(v)
			if err != nil {
				return nil, err
			}
			v = b
		}
		out[f.key] = nullable(strings.TrimSpace(v))
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

// uploadPicture runs presign → PUT → commit for one picture slot.
func uploadPicture(cmd *cobra.Command, cl *api.Client, appID, slot, file string) (*catalogApp, error) {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	if len(b) > pictureMaxBytes {
		return nil, fmt.Errorf("%s is %d bytes; the %s must be a PNG of at most 2 MB", file, len(b), slot)
	}
	sum := sha256.Sum256(b)
	hash := hex.EncodeToString(sum[:])
	base := "/catalog/apps/" + api.PathID(appID) + "/" + slot
	var grant uploadGrant
	if err := cl.Do(cmd.Context(), http.MethodPost, base, map[string]any{"size": len(b), "sha256": hash}, &grant); err != nil {
		return nil, err
	}
	if err := putPresigned(cmd.Context(), cl, grant, bytes.NewReader(b), int64(len(b))); err != nil {
		return nil, err
	}
	var v catalogApp
	if err := cl.Do(cmd.Context(), http.MethodPost, base+"/commit", map[string]any{"sha256": hash}, &v); err != nil {
		return nil, err
	}
	return &v, nil
}

// newCatalogPictureCommand is `catalog app icon|image set|rm`.
func newCatalogPictureCommand(a *App, appID appResolver, slot, short, rule string, printApp func(catalogApp) error) *cobra.Command {
	g := &cobra.Command{Use: slot, Short: short}
	g.AddCommand(&cobra.Command{
		Use:   "set <app> <file.png>",
		Short: "Upload the app's " + slot + " (" + rule + ")",
		Example: "  yyt catalog app " + slot + " set my-game " + slot + ".png\n" +
			"  yyt catalog app " + slot + " set ca_0123abcd " + slot + ".png --json",
		Annotations: map[string]string{
			OutputAnnotation: "the updated app as key/value lines (" + slot + " included); --json: the app {…," + slot + ":{url,sha256,width,height}}",
		},
		Args: cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			cc, id, err := appID(cmd, args[0], true)
			if err != nil {
				return err
			}
			v, err := uploadPicture(cmd, cc.cl, id, slot, args[1])
			if err != nil {
				return err
			}
			return printApp(*v)
		},
	})
	g.AddCommand(&cobra.Command{
		Use:     "rm <app>",
		Aliases: []string{"delete"},
		Short:   "Remove the app's " + slot,
		Example: "  yyt catalog app " + slot + " rm my-game",
		Annotations: map[string]string{
			OutputAnnotation: "\"deleted\" (same with --json)",
		},
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			cc, id, err := appID(cmd, args[0], true)
			if err != nil {
				return err
			}
			if err := cc.cl.Do(cmd.Context(), http.MethodDelete, "/catalog/apps/"+api.PathID(id)+"/"+slot, nil, nil); err != nil {
				return err
			}
			fmt.Fprintln(a.Out, "deleted")
			return nil
		},
	})
	return g
}

// newCatalogStoreCommand is `catalog store <app>`: the store link page's URL.
func newCatalogStoreCommand(a *App, appID appResolver) *cobra.Command {
	return &cobra.Command{
		Use:   "store <app>",
		Short: "Print the app's public store link page URL (/s/{appId})",
		Long: "Print the app's store link page: a public page that shows the app's card and sends a\n" +
			"phone to its Google Play or App Store page. It exists once the app has a store address\n" +
			"(`yyt catalog app update <app> --store-android URL --store-ios URL`).",
		Example: "  yyt catalog store my-game\n" +
			"  yyt catalog store ca_0123abcd --json",
		Annotations: map[string]string{
			OutputAnnotation: "the URL; --json: {storeUrl,storeLinks:{android,ios,title,summary},icon}; no store address is an error (exit 1) in both modes",
		},
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			cc, id, err := appID(cmd, args[0], false)
			if err != nil {
				return err
			}
			var v catalogApp
			if err := cc.cl.Do(cmd.Context(), http.MethodGet, "/catalog/apps/"+api.PathID(id), nil, &v); err != nil {
				return err
			}
			// No page is an error in both modes, so a script can rely on the exit code.
			if v.StoreURL == nil {
				return errors.New("the app has no store address yet: yyt catalog app update " + args[0] + " --store-android URL --store-ios URL")
			}
			if a.jsonOut {
				return a.printer().JSONValue(map[string]any{
					"storeUrl": v.StoreURL, "storeLinks": v.StoreLinks, "icon": v.Icon,
				})
			}
			fmt.Fprintln(a.Out, output.Clean(*v.StoreURL))
			return nil
		},
	}
}
