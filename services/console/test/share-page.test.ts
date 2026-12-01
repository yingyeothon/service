import { describe, expect, it } from "vitest";
import { SHARE_PAGE_SCRIPT, shareLang } from "../src/share-page.js";

/*
 * The bridge script (docs/decisions.md *Catalog share links* #5) under each
 * user agent it must tell apart, against a minimal DOM: which sections show,
 * where the escape button points and whether the page navigates by itself.
 */

const PAGE = "https://console.yyt.life/i/shr_0123456789abcdef0123456789abcdef";
const UA = {
  kakaoAndroid:
    "Mozilla/5.0 (Linux; Android 14; SM-S918N Build/UP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0 Mobile Safari/537.36 KAKAOTALK 10.8.0",
  kakaoIos:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 KAKAOTALK 10.8.0",
  lineAndroid:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0 Mobile Safari/537.36 Line/14.6.0",
  slackWv:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0 Mobile Safari/537.36",
  chrome:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36",
  safari:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  iosApp:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Slack/24.05",
  desktop:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
};

/** A download link the page renders with `data-name` (the named APK save). */
interface FakeLink {
  href: string;
  textContent: string;
  attrs: Record<string, string>;
  getAttribute: (k: string) => string | null;
  setAttribute: (k: string, v: string) => void;
  removeAttribute: (k: string) => void;
  listener?: (ev: unknown) => void;
  addEventListener: (type: string, fn: (ev: unknown) => void) => void;
}

function fakeLink(href: string, name: string): FakeLink {
  const l: FakeLink = {
    href,
    textContent: "APK 다운로드",
    attrs: { "data-name": name },
    getAttribute: (k) => l.attrs[k] ?? null,
    setAttribute: (k, v) => {
      l.attrs[k] = v;
    },
    removeAttribute: (k) => {
      delete l.attrs[k];
    },
    addEventListener: (_t, fn) => {
      l.listener = fn;
    },
  };
  return l;
}

/** What the script saved through a hidden `<a download>`. */
interface Saved {
  href: string;
  download: string;
}

function run(
  ua: string,
  loc: { search?: string; hash?: string } = {},
  dl: { links?: FakeLink[]; fetch?: (url: string) => Promise<unknown> } = {},
) {
  const ids = [
    "escape",
    "escape-open",
    "escape-ios",
    "android",
    "noapp",
    "via-console",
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
      select: () => void;
    }
  > = {};
  for (const id of ids)
    el[id] = {
      hidden: id !== "desktop" && id !== "copy" && id !== "via-console",
      href: "#",
      textContent: "",
      addEventListener: () => {},
      select: () => {},
    };
  el.d = {
    textContent: JSON.stringify({ pageUrl: PAGE, copied: "ok" }),
  } as never;
  const nav: string[] = [];
  const location = {
    search: loc.search ?? "",
    hash: loc.hash ?? "",
    set href(v: string) {
      nav.push(v);
    },
    replace: (v: string) => nav.push(v),
  };
  const store = new Map<string, string>();
  const saved: Saved[] = [];
  const fetched: string[] = [];
  const doc = {
    getElementById: (i: string) => el[i],
    querySelectorAll: (q: string) =>
      q === "a[data-name]" ? (dl.links ?? []) : [],
    createElement: () => {
      const a = {
        href: "",
        download: "",
        hidden: false,
        click: () => saved.push({ href: a.href, download: a.download }),
        remove: () => {},
      };
      return a;
    },
    body: { appendChild: () => {} },
  };
  // The real URL constructor, with the blob registry the page calls.
  const fakeUrl = class extends URL {
    static override createObjectURL = (b: Blob) => `blob:${b.size}:${b.type}`;
    static override revokeObjectURL = () => {};
  };
  const fetchImpl = (url: string) => {
    fetched.push(url);
    return dl.fetch ? dl.fetch(url) : Promise.reject(new Error("no fetch"));
  };
  // The page runs the script as an inline element; this is that, minus a DOM.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, @typescript-eslint/no-unsafe-call
  new Function(
    "document",
    "navigator",
    "location",
    "sessionStorage",
    "fetch",
    "URL",
    "Blob",
    "setTimeout",
    SHARE_PAGE_SCRIPT,
  )(
    doc,
    { userAgent: ua, maxTouchPoints: ua.includes("iPhone") ? 5 : 0 },
    location,
    {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
    fetchImpl,
    fakeUrl,
    Blob,
    () => 0,
  );
  const shown = ids.filter((i) => !el[i]!.hidden);
  return { el, nav, shown, saved, fetched };
}

describe("share bridge script", () => {
  it("KakaoTalk opens the default browser once, on Android and iOS", () => {
    for (const ua of [UA.kakaoAndroid, UA.kakaoIos]) {
      const r = run(ua);
      const target = `kakaotalk://web/openExternal?url=${encodeURIComponent(PAGE)}`;
      expect(r.el["escape-open"]!.href).toBe(target);
      expect(r.nav).toEqual([target]);
      expect(r.shown).toContain("escape");
    }
  });

  it("LINE reloads with openExternalBrowser=1, but never twice", () => {
    const r = run(UA.lineAndroid);
    expect(r.nav).toEqual([`${PAGE}?openExternalBrowser=1`]);
    expect(
      run(UA.lineAndroid, { search: "?openExternalBrowser=1" }).nav,
    ).toEqual([]);
  });

  it("another Android WebView gets a Chrome intent button, no automatic navigation", () => {
    const r = run(UA.slackWv);
    expect(r.el["escape-open"]!.href).toBe(
      "intent://console.yyt.life/i/shr_0123456789abcdef0123456789abcdef#Intent;scheme=https;package=com.android.chrome;end",
    );
    expect(r.nav).toEqual([]);
    expect(r.shown).toEqual(expect.arrayContaining(["escape", "android"]));
  });

  it("Android Chrome shows the install section and the console-app intent with a fallback", () => {
    const r = run(UA.chrome);
    expect(r.shown).toEqual(["android", "via-console", "copy"]);
    expect(r.el["via-console"]!.href).toBe(
      `intent://console.yyt.life/i/shr_0123456789abcdef0123456789abcdef#Intent;scheme=yytconsole;package=life.yyt.console;S.browser_fallback_url=${encodeURIComponent(`${PAGE}?noapp=1`)};end`,
    );
    expect(run(UA.chrome, { search: "?noapp=1" }).shown).toContain("noapp");
  });

  it("iOS Safari shows the iOS section; another iOS app is told to open Safari", () => {
    expect(run(UA.safari).shown).toEqual(["via-console", "ios", "copy"]);
    const r = run(UA.iosApp);
    expect(r.shown).toEqual(
      expect.arrayContaining(["escape", "escape-ios", "ios"]),
    );
    expect(r.nav).toEqual([]);
  });

  it("a desktop keeps the QR section only", () => {
    expect(run(UA.desktop).shown).toEqual(["via-console", "desktop", "copy"]);
  });

  it("picks English only when the first Accept-Language tag is English", () => {
    expect(shareLang("en-US,en;q=0.9,ko;q=0.8")).toBe("en");
    expect(shareLang("ko-KR,ko;q=0.9,en;q=0.8")).toBe("ko");
    expect(shareLang(undefined)).toBe("ko");
  });
});

describe("named APK download", () => {
  const CDN = "https://d.yyt.life/apps/ca_1/0123/app-arm64-v8a-release.apk";
  const click = (l: FakeLink) => {
    let prevented = false;
    l.listener!({
      button: 0,
      preventDefault: () => {
        prevented = true;
      },
    });
    return prevented;
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const body = (chunks: number[]) => {
    let i = 0;
    return {
      ok: true,
      headers: {
        get: (h: string) =>
          h === "content-length"
            ? String(chunks.reduce((a, b) => a + b, 0))
            : null,
      },
      body: {
        getReader: () => ({
          read: () =>
            Promise.resolve(
              i < chunks.length
                ? { done: false, value: new Uint8Array(chunks[i++]!) }
                : { done: true },
            ),
        }),
      },
    };
  };

  it("saves the CDN file as a blob under the page's name in Android Chrome", async () => {
    const link = fakeLink(CDN, "삼국연대기-1.0.16.apk");
    const r = run(
      UA.chrome,
      {},
      {
        links: [link],
        fetch: () => Promise.resolve(body([3, 5])),
      },
    );
    expect(click(link)).toBe(true);
    expect(link.attrs["aria-busy"]).toBe("true");
    // A second tap while it runs starts nothing.
    expect(click(link)).toBe(true);
    for (let i = 0; i < 10; i++) await flush();
    expect(r.fetched).toEqual([CDN]);
    expect(r.saved).toEqual([
      {
        href: "blob:8:application/vnd.android.package-archive",
        download: "삼국연대기-1.0.16.apk",
      },
    ]);
    expect(r.nav).toEqual([]);
    expect(link.textContent).toBe("APK 다운로드");
    expect(link.attrs["aria-busy"]).toBeUndefined();
  });

  it("falls back to the plain link when the fetch fails", async () => {
    const link = fakeLink(CDN, "a.apk");
    const r = run(
      UA.chrome,
      {},
      {
        links: [link],
        fetch: () => Promise.resolve({ ok: false, status: 403 }),
      },
    );
    expect(click(link)).toBe(true);
    for (let i = 0; i < 10; i++) await flush();
    expect(r.saved).toEqual([]);
    expect(r.nav).toEqual([CDN]);
  });

  it("leaves the link alone in an in-app WebView, which cannot save a blob", () => {
    for (const ua of [UA.slackWv, UA.kakaoAndroid, UA.lineAndroid]) {
      const link = fakeLink(CDN, "a.apk");
      const r = run(
        ua,
        { search: "?openExternalBrowser=1" },
        { links: [link] },
      );
      expect(click(link)).toBe(false);
      expect(r.fetched).toEqual([]);
    }
  });
});

describe("share page image (decision #11)", () => {
  const model = {
    title: "앱",
    summary: null,
    teamName: null,
    expiresAt: null,
    pageUrl: "https://console-dev.yyt.life/i/x",
    android: null,
    ios: null,
    installerUrl: "https://console-dev.yyt.life/ui/installer",
    qrSvg: "<svg></svg>",
  };

  it("adds escaped og/twitter image tags and widens only img-src to the CDN", async () => {
    const { renderSharePage, SHARE_PAGE_CSP } =
      await import("../src/share-page.js");
    const url = 'https://dev-d.yyt.life/apps/a/images/x.png?"><script>';
    const r = renderSharePage(
      { ...model, image: { url, width: 1024, height: 500 } },
      "ko",
    );
    const html = r.body as string;
    expect(html).not.toContain("<script>alert");
    expect(html).toContain(
      'content="https://dev-d.yyt.life/apps/a/images/x.png?&quot;&gt;&lt;script&gt;"',
    );
    expect(html).toContain('<meta property="og:image:alt" content="앱">');
    expect(html).toContain('<meta name="twitter:image"');
    expect(html).toContain('content="summary_large_image"');
    expect(r.headers?.["content-security-policy"]).toBe(
      SHARE_PAGE_CSP.replace(
        "img-src data:",
        "img-src data: https://dev-d.yyt.life",
      ),
    );
    const apk = renderSharePage(
      {
        ...model,
        android: {
          version: "1.0.16",
          url: "https://dev-d.yyt.life/apps/a/b/app-arm64-v8a-release.apk",
          filename: '삼국"연대기.apk',
        },
      },
      "ko",
    );
    expect(apk.body).toContain(
      'download="삼국&quot;연대기.apk" data-name="삼국&quot;연대기.apk"',
    );
    expect(apk.headers?.["content-security-policy"]).toBe(
      SHARE_PAGE_CSP.replace(
        "img-src data:; ",
        "img-src data:; connect-src https://dev-d.yyt.life; ",
      ),
    );
    const plain = renderSharePage(model, "ko");
    expect(plain.headers?.["content-security-policy"]).toBe(SHARE_PAGE_CSP);
    expect(plain.body).not.toContain("og:image");
  });
});
