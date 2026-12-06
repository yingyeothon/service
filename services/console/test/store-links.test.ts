import { sha256Hex } from "@yyt/core";
import { describe, expect, it } from "vitest";
import { appImageKey, appImagePrefix } from "../src/app-image.js";
import { storeUrl } from "../src/store-links.js";
import { STORE_PAGE_SCRIPT } from "../src/store-page.js";
import { BASE, CDN, ev, harness, parse, type Team } from "./helpers.js";

/*
 * Store links and the app icon (docs/decisions.md *Catalog share links and
 * install bridge* #14, todo/92): host-checked addresses on the app, a no-op
 * for an unchanged sync, the public `/s/{appId}` page and its JSON twin, and
 * the icon as a second picture slot.
 */

type H = ReturnType<typeof harness>;
type AppView = {
  id: string;
  updatedAt: number;
  storeLinks: Record<string, string | null> | null;
  storeUrl: string | null;
  icon: { url: string; width: number } | null;
  image: { url: string } | null;
};

const PLAY = "https://play.google.com/store/apps/details?id=com.example.game";
const APPLE = "https://apps.apple.com/kr/app/example/id1234567890";

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const png = (w: number, h: number) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    u32(13),
    Buffer.from("IHDR", "latin1"),
    u32(w),
    u32(h),
    Buffer.alloc(64, 7),
  ]);

async function makeApp(h: H, u: Team, name = "storeapp") {
  h.clock.tick(1);
  const r = await h.app(
    ev("POST", `/projects/${u.prjId}/catalog/apps`, {
      body: { name, path: `com.example.${name}`, description: "team-only" },
      headers: u.cookie,
    }),
  );
  expect(r.statusCode, r.body).toBe(201);
  return parse<AppView>(r);
}

const patch = (h: H, u: Team, appId: string, storeLinks: unknown) => {
  h.clock.tick(1);
  return h.app(
    ev("PATCH", `/catalog/apps/${appId}`, {
      body: { storeLinks },
      headers: u.cookie,
    }),
  );
};

async function upload(
  h: H,
  u: Team,
  appId: string,
  slot: "image" | "icon",
  bytes: Buffer,
) {
  const sha256 = sha256Hex(bytes);
  h.clock.tick(1);
  const grant = await h.app(
    ev("POST", `/catalog/apps/${appId}/${slot}`, {
      body: { size: bytes.length, sha256 },
      headers: u.cookie,
    }),
  );
  expect(grant.statusCode, grant.body).toBe(201);
  const g = parse<{ key: string }>(grant);
  h.artifacts.putObject(g.key, { contentLength: bytes.length, bytes });
  h.clock.tick(1);
  return h.app(
    ev("POST", `/catalog/apps/${appId}/${slot}/commit`, {
      body: { sha256 },
      headers: u.cookie,
    }),
  );
}

describe("store URL check", () => {
  it("accepts only https on the exact store host, and returns what it checked", () => {
    expect(storeUrl("android", PLAY)).toEqual({ url: PLAY });
    expect(storeUrl("ios", APPLE)).toEqual({ url: APPLE });
    // Normalised: the stored value is the parsed one.
    expect(
      storeUrl("android", "https://PLAY.google.com/store/apps/details?id=x"),
    ).toEqual({ url: "https://play.google.com/store/apps/details?id=x" });
    expect(storeUrl("ios", "https://apps.apple.com/app/id1")).toEqual({
      url: "https://apps.apple.com/app/id1",
    });
    for (const [platform, raw] of [
      ["android", APPLE], // the other platform's store
      ["ios", PLAY],
      ["android", "http://play.google.com/store"],
      [
        "android",
        "https://play.google.com.evil.example/store/apps/details?id=x",
      ],
      [
        "android",
        "https://play.google.com@evil.example/store/apps/details?id=x",
      ],
      [
        "android",
        "https://evil.example@play.google.com/store/apps/details?id=x",
      ],
      ["android", "https://play.google.com:8443/store/apps/details?id=x"],
      ["android", "https://play.google.com./store/apps/details?id=x"],
      ["ios", "javascript:alert(1)//apps.apple.com"],
      ["ios", "//apps.apple.com/x"],
      ["ios", "not a url"],
      ["android", "https://play.google.com/store\tapps"],
      ["android", "https://play.google.com/store/apps/developer?id=x"],
      ["android", "https://play.google.com/redirect?url=x"],
      ["ios", "https://apps.apple.com/kr/developer/x/id1"],
      ["ios", `https://apps.apple.com/${"a".repeat(600)}`],
    ] as const)
      expect("error" in storeUrl(platform, raw), raw).toBe(true);
  });
});

describe("store links", () => {
  it("records per key, refuses foreign hosts, and an unchanged PATCH writes nothing", async () => {
    const h = harness();
    const owner = await h.team("owner", "member", 9501);
    const app = await makeApp(h, owner);
    expect(app).toMatchObject({ storeLinks: null, storeUrl: null, icon: null });

    for (const bad of [
      { android: APPLE },
      { ios: PLAY },
      { android: "http://play.google.com/x" },
      {
        android: "https://play.google.com.evil.example/store/apps/details?id=x",
      },
      { title: "two\nlines" },
      { title: "x".repeat(101) },
      { title: "bidi‮override" },
      { summary: "cr\rhere" },
      { summary: "x".repeat(2001) },
      { other: "key" },
    ]) {
      const r = await patch(h, owner, app.id, bad);
      expect(r.statusCode, JSON.stringify(bad)).toBe(400);
    }

    const set = await patch(h, owner, app.id, {
      android: `  ${PLAY}  `,
      title: " Example Game ",
      summary: "Line one\nLine two",
    });
    expect(set.statusCode, set.body).toBe(200);
    const v = parse<AppView>(set);
    expect(v.storeLinks).toEqual({
      android: PLAY,
      ios: null,
      title: "Example Game",
      summary: "Line one\nLine two",
    });
    expect(v.storeUrl).toBe(`${BASE}/s/${app.id}`);
    const audits = () =>
      h.db.audits.filter((x) => x.action === "catalog.app.update");
    expect(audits()).toHaveLength(1);
    expect(audits()[0]!.detail).toEqual({ fields: ["storeLinks"] });
    expect(JSON.stringify(audits()[0])).not.toContain("play.google.com");
    const histories = () => [...h.teamDb.history.values()].length;
    const before = { audits: audits().length, history: histories() };

    // The same values again (a sync pass): no write, no audit, no history.
    const same = await patch(h, owner, app.id, {
      android: PLAY,
      title: "Example Game",
      summary: "Line one\nLine two",
    });
    expect(same.statusCode).toBe(200);
    expect(parse<AppView>(same).updatedAt).toBe(v.updatedAt);
    expect({ audits: audits().length, history: histories() }).toEqual(before);

    // Per key: ios added, the rest kept; blank clears.
    const more = parse<AppView>(
      await patch(h, owner, app.id, { ios: APPLE, title: "" }),
    );
    expect(more.storeLinks).toEqual({
      android: PLAY,
      ios: APPLE,
      title: null,
      summary: "Line one\nLine two",
    });
    // null clears everything; clearing again is a no-op.
    const cleared = parse<AppView>(await patch(h, owner, app.id, null));
    expect(cleared).toMatchObject({ storeLinks: null, storeUrl: null });
    const n = audits().length;
    await patch(h, owner, app.id, null);
    await patch(h, owner, app.id, { android: null, title: "" });
    expect(audits()).toHaveLength(n);

    // Outsiders cannot write.
    const other = await h.team("other", "member", 9502);
    expect((await patch(h, other, app.id, { android: PLAY })).statusCode).toBe(
      404,
    );
  });
});

describe("store link page", () => {
  it("opens with a store address, shows the store text and icon, hides the description, 404s otherwise", async () => {
    const h = harness();
    const owner = await h.team("owner", "member", 9511);
    const app = await makeApp(h, owner);
    const page = (ref = app.id, headers?: Record<string, string>) =>
      h.app(ev("GET", `/s/${ref}`, { headers }));
    const twin = (ref = app.id) => h.app(ev("GET", `/catalog/store/${ref}`));

    // No address yet: the bridge's unavailable page, same bytes as a miss.
    const none = await page();
    expect(none.statusCode).toBe(404);
    const miss = await page("ca_00000000");
    expect(miss.body).toBe(none.body);
    expect((await page("x".repeat(200))).body).toBe(none.body);
    expect((await twin()).statusCode).toBe(404);
    // An i/ link for the same unlisted app is unaffected.
    expect((await h.app(ev("GET", `/i/${app.id}`))).body).toBe(none.body);

    await patch(h, owner, app.id, { android: PLAY });
    const p = await page();
    expect(p.statusCode).toBe(200);
    expect(p.headers).toMatchObject({
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "noindex",
    });
    let html = p.body as string;
    // The app's name, never its team-only description.
    expect(html).toContain('<meta property="og:title" content="storeapp">');
    expect(html).not.toContain("team-only");
    expect(html).toContain(
      `<meta property="og:url" content="${BASE}/s/${app.id}">`,
    );
    expect(html).toContain(`href="${PLAY.replace(/&/g, "&amp;")}"`);
    expect(html).not.toContain("apps.apple.com");

    // A public listing's text, then the store link's own text over it.
    h.clock.tick(1);
    await h.app(
      ev("PUT", `/catalog/apps/${app.id}/listing`, {
        headers: owner.cookie,
        body: {
          title: "Listed",
          summary: "From the listing",
          audience: "public",
        },
      }),
    );
    html = (await page()).body as string;
    expect(html).toContain('og:title" content="Listed"');
    expect(html).toContain('og:description" content="From the listing"');
    await patch(h, owner, app.id, {
      title: 'My <b>"Game"</b>',
      summary: "First\nsecond </script><script>alert(1)</script>",
    });
    html = (await page()).body as string;
    expect(html).toContain("My &lt;b&gt;&quot;Game&quot;&lt;/b&gt;");
    expect(html).toContain('og:description" content="First"');
    expect(html).not.toContain("<script>alert(1)");

    // The card: the preview image alone, then the icon over it.
    expect(
      (await upload(h, owner, app.id, "image", png(1024, 500))).statusCode,
    ).toBe(200);
    html = (await page()).body as string;
    expect(html).toContain('twitter:card" content="summary_large_image"');
    const icon = png(512, 512);
    expect((await upload(h, owner, app.id, "icon", icon)).statusCode).toBe(200);
    const withIcon = await page();
    html = withIcon.body as string;
    const iconUrl = `${CDN}/${appImageKey(app.id, sha256Hex(icon), "icon")}`;
    expect(html).toContain(`<meta property="og:image" content="${iconUrl}">`);
    expect(html).toContain('twitter:card" content="summary"');
    expect(html).toContain(`<img class="icon" src="${iconUrl}"`);
    expect(withIcon.headers?.["content-security-policy"]).toContain(
      `img-src data: ${CDN};`,
    );
    // The share page keeps the preview image.
    const listed = (await h.app(ev("GET", `/i/${app.id}`))).body as string;
    expect(listed).not.toContain(iconUrl);
    expect(listed).toContain("/images/");

    const t = parse<Record<string, unknown>>(await twin());
    expect(t).toMatchObject({
      appId: app.id,
      title: 'My <b>"Game"</b>',
      url: `${BASE}/s/${app.id}`,
      android: PLAY,
      ios: null,
      icon: { url: iconUrl, width: 512, height: 512 },
    });
    expect(JSON.stringify(t)).not.toContain("team-only");
    // The working name stays private once the store link has its own title.
    expect(t).not.toHaveProperty("appName");

    // A takedown closes it, as does clearing the addresses.
    const admin = await h.login("Boss", "admin", 9512);
    h.clock.tick(1);
    await h.app(
      ev("POST", `/admin/catalog/listings/${app.id}/takedown`, {
        headers: admin.cookie,
        body: {},
      }),
    );
    expect((await page()).body).toBe(none.body);
    expect((await twin()).statusCode).toBe(404);
  });

  it("closes when the last address is cleared", async () => {
    const h = harness();
    const owner = await h.team("owner", "member", 9521);
    const app = await makeApp(h, owner);
    await patch(h, owner, app.id, { ios: APPLE });
    expect((await h.app(ev("GET", `/s/${app.id}`))).statusCode).toBe(200);
    await patch(h, owner, app.id, { ios: null });
    expect((await h.app(ev("GET", `/s/${app.id}`))).statusCode).toBe(404);
  });
});

describe("app icon", () => {
  it("accepts a square PNG only and lives beside the image", async () => {
    const h = harness();
    const owner = await h.team("owner", "member", 9531);
    const app = await makeApp(h, owner);
    for (const bad of [png(512, 500), png(128, 128), png(5000, 5000)]) {
      const r = await upload(h, owner, app.id, "icon", bad);
      expect(r.statusCode, r.body).toBe(400);
    }
    expect(
      (await upload(h, owner, app.id, "icon", png(192, 192))).statusCode,
    ).toBe(200);
    const image = png(1024, 500);
    expect((await upload(h, owner, app.id, "image", image)).statusCode).toBe(
      200,
    );
    const icon = png(1024, 1024);
    const r = await upload(h, owner, app.id, "icon", icon);
    expect(r.statusCode).toBe(200);
    const v = parse<AppView>(r);
    expect(v.icon).toMatchObject({ width: 1024 });
    expect(v.image).not.toBeNull();
    expect(
      h.db.audits.filter((x) => x.action === "catalog.app.icon"),
    ).toHaveLength(2);

    // Deleting the image leaves the icon, and the reverse.
    h.clock.tick(1);
    await h.app(
      ev("DELETE", `/catalog/apps/${app.id}/image`, { headers: owner.cookie }),
    );
    const iconKey = appImageKey(app.id, sha256Hex(icon), "icon");
    expect(h.artifacts.objects.has(iconKey)).toBe(true);
    const after = parse<AppView>(
      await h.app(
        ev("GET", `/catalog/apps/${app.id}`, { headers: owner.cookie }),
      ),
    );
    expect(after.icon).not.toBeNull();
    expect(after.image).toBeNull();

    // Deleting the app deletes both prefixes.
    await upload(h, owner, app.id, "image", image);
    h.clock.tick(1);
    const del = await h.app(
      ev("DELETE", `/catalog/apps/${app.id}`, { headers: owner.cookie }),
    );
    expect(del.statusCode).toBe(204);
    const left = [...h.artifacts.objects.keys()].filter(
      (k) =>
        k.startsWith(appImagePrefix(app.id)) ||
        k.startsWith(appImagePrefix(app.id, "icon")),
    );
    expect(left).toEqual([]);
    expect(
      h.db.audits.filter((x) => x.action === "catalog.app.icon.delete"),
    ).toHaveLength(0);
  });
});

/* ---- the page script under each user agent ---------------------------- */

const PAGE = "https://console.yyt.life/s/ca_0123456789abcdef";
const UA = {
  kakaoAndroid:
    "Mozilla/5.0 (Linux; Android 14; SM-S918N Build/UP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0 Mobile Safari/537.36 KAKAOTALK 10.8.0",
  kakaoIos:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 KAKAOTALK 10.8.0",
  slackWv:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0 Mobile Safari/537.36",
  lineAndroid:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0 Mobile Safari/537.36 Line/14.6.0",
  chrome:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36",
  safari:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  desktop:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
};

function run(
  ua: string,
  data: { android: string | null; ios: string | null },
  search = "",
) {
  const ids = [
    "escape",
    "escape-open",
    "escape-ios",
    "android",
    "ios",
    "desktop",
    "copy",
    "link",
  ];
  const el: Record<
    string,
    {
      hidden: boolean;
      href: string;
      textContent: string;
      addEventListener: () => void;
    }
  > = {};
  for (const id of ids)
    el[id] = {
      hidden: id !== "desktop" && id !== "copy",
      href: "#",
      textContent: "",
      addEventListener: () => {},
    };
  el.d = {
    textContent: JSON.stringify({ pageUrl: PAGE, copied: "ok", ...data }),
  } as never;
  const nav: string[] = [];
  const location = {
    search,
    set href(v: string) {
      nav.push(v);
    },
    replace: (v: string) => nav.push(v),
  };
  // The page runs the script as an inline element; this is that, minus a DOM.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, @typescript-eslint/no-unsafe-call
  new Function(
    "document",
    "navigator",
    "location",
    "sessionStorage",
    "URL",
    STORE_PAGE_SCRIPT,
  )(
    { getElementById: (i: string) => el[i] },
    { userAgent: ua, maxTouchPoints: ua.includes("iPhone") ? 5 : 0 },
    location,
    { getItem: () => null, setItem: () => {} },
    URL,
  );
  return { nav, shown: ids.filter((i) => !el[i]!.hidden) };
}

describe("store page script", () => {
  const both = { android: PLAY, ios: APPLE };
  it("sends a phone browser to its own platform's store", () => {
    const r = run(UA.chrome, both);
    expect(r.nav).toEqual([PLAY]);
    expect(r.shown).toContain("android");
    expect(run(UA.safari, both).nav).toEqual([APPLE]);
  });
  it("stays on a desktop, with both buttons and the QR", () => {
    const r = run(UA.desktop, both);
    expect(r.nav).toEqual([]);
    expect(r.shown).toEqual(["desktop", "copy"]);
  });
  it("shows 'no store page yet' and stays when the platform has none", () => {
    const r = run(UA.safari, { android: PLAY, ios: null });
    expect(r.nav).toEqual([]);
    expect(r.shown).toContain("ios");
    expect(r.shown).not.toContain("desktop");
  });
  it("offers the Chrome escape in another Android WebView instead of redirecting", () => {
    const r = run(UA.slackWv, both);
    expect(r.nav).toEqual([]);
    expect(r.shown).toEqual(expect.arrayContaining(["escape", "android"]));
  });
  it("escapes KakaoTalk and LINE first instead of redirecting inside them", () => {
    for (const ua of [UA.kakaoAndroid, UA.kakaoIos]) {
      const r = run(ua, both);
      expect(r.nav).toEqual([
        `kakaotalk://web/openExternal?url=${encodeURIComponent(PAGE)}`,
      ]);
      expect(r.shown).toContain("escape");
    }
    expect(run(UA.lineAndroid, both).nav).toEqual([
      `${PAGE}?openExternalBrowser=1`,
    ]);
    expect(run(UA.lineAndroid, both, "?openExternalBrowser=1").nav).toEqual([]);
  });
});
