import { AppError } from "@yyt/core";
import type { CatalogDb, ListingsDb, TeamDb } from "@yyt/console-db";
import { json, type AnyRoute, type HttpResult } from "@yyt/http";
import { appImageView } from "./catalog.js";
import {
  PAGE_HEADERS,
  PAGE_TEXT,
  copyControls,
  escapeHtml,
  escapeSection,
  pageCsp,
  pageQrSvg,
  pageScript,
  pageShell,
  renderUnavailable,
  shareLang,
  type PageImage,
  type ShareLang,
} from "./public-page.js";
import { storePageUrl } from "./store-links.js";

/*
 * The store link page (docs/decisions.md *Catalog share links and install
 * bridge* #14): `GET /s/{appId}` shows an app's card (title, summary, icon)
 * and sends a phone to its own platform's store page; `GET /catalog/store/
 * {appId}` is the JSON twin. It opens for any app with at least one store
 * address that is not taken down, whatever its listing; every other case is
 * the bridge's one "link unavailable" 404.
 */

/** App ids are short; anything longer is not one and is not looked up. */
const REF_MAX = 64;

const T = {
  ko: {
    ...PAGE_TEXT.ko,
    fallback: "스토어에서 앱 보기",
    escapeLead:
      "메신저 안의 브라우저에서는 스토어 앱이 열리지 않을 수 있습니다. 기본 브라우저로 열어 주세요.",
    android: "Google Play에서 보기",
    ios: "App Store에서 보기",
    none: "이 기기용 스토어 페이지는 아직 없습니다.",
    desktop:
      "휴대폰 카메라로 QR 코드를 찍으면 휴대폰에 맞는 스토어로 이동합니다.",
  },
  en: {
    ...PAGE_TEXT.en,
    fallback: "View the app in its store",
    escapeLead:
      "The browser inside this messenger may not open the store app. Open the page in your default browser.",
    android: "View on Google Play",
    ios: "View on the App Store",
    none: "There is no store page for this device yet.",
    desktop:
      "Scan the QR code with your phone to open the store page for that phone.",
  },
} as const;

/** What the page and the JSON twin show. */
export interface StoreView {
  appId: string;
  title: string;
  summary: string | null;
  teamName: string | null;
  /** The page's canonical URL, `https://console…/s/{appId}`. */
  url: string;
  android: string | null;
  ios: string | null;
  icon: ReturnType<typeof appImageView>;
  image: ReturnType<typeof appImageView>;
}

export interface StorePageModel extends StoreView {
  qrSvg: string;
}

// The page's own part: show this phone's section, then go to its store —
// except inside KakaoTalk, LINE or another Android WebView, which the first
// half is escaping from (a Play page inside a WebView cannot open the Play
// Store app; the store button stays for a tap).
// The target is the page data's, never `location`'s.
const SCRIPT = pageScript(`var t=android?d.android:ios?d.ios:null;
if(android)show("android");else if(ios)show("ios");
if(t&&!kakao&&!line&&!wv)location.replace(t);
`);

export function renderStorePage(
  m: StorePageModel,
  lang: ShareLang,
): HttpResult {
  const t = T[lang];
  // The icon is the card's picture (#14); without one, the preview image.
  const card: PageImage | null = m.icon ?? m.image;
  const description =
    [...(m.summary?.split("\n")[0] ?? "")].slice(0, 200).join("") || t.fallback;
  const button = (href: string | null, label: string) =>
    href ? `<a class="btn" href="${escapeHtml(href)}">${label}</a>` : "";
  const section = (id: "android" | "ios") =>
    `<section id="${id}" hidden>${
      m[id] ? button(m[id], t[id]) : `<p>${t.none}</p>`
    }</section>`;
  const body = `${
    card
      ? `<img class="${m.icon ? "icon" : "hero"}" src="${escapeHtml(card.url)}" width="${card.width}" height="${card.height}" alt="">`
      : ""
  }<h1>${escapeHtml(m.title)}</h1>${
    m.teamName ? `<p class="meta">${t.by} ${escapeHtml(m.teamName)}</p>` : ""
  }${m.summary ? `<p class="sum">${escapeHtml(m.summary)}</p>` : ""}
${escapeSection(lang, t.escapeLead)}
${section("android")}
${section("ios")}
<section id="desktop"><p>${t.desktop}</p><div class="qr" role="img" aria-label="QR">${m.qrSvg}</div>${button(m.android, t.android)}${button(m.ios, t.ios)}</section>
${copyControls(lang, m.url)}`;
  const html = pageShell(
    lang,
    { title: m.title, description, url: m.url, image: card },
    body,
    {
      script: SCRIPT,
      data: {
        pageUrl: m.url,
        copied: t.copied,
        android: m.android,
        ios: m.ios,
      },
    },
  );
  return {
    statusCode: 200,
    headers: {
      ...PAGE_HEADERS,
      "content-security-policy": pageCsp(
        SCRIPT,
        card ? new URL(card.url).origin : undefined,
      ),
    },
    body: html,
  };
}

export interface StorePageRoutesOptions {
  catalog: Pick<CatalogDb, "findApp">;
  listings: Pick<ListingsDb, "findListing" | "findTakedown">;
  team: Pick<TeamDb, "findTeamNamesByIds">;
  /** The console origin: the page's host. */
  baseUrl: string;
  /** The artifact CDN: the icon's and the image's host. */
  cdnBaseUrl: string;
}

export function createStorePageRoutes({
  catalog,
  listings,
  team,
  baseUrl,
  cdnBaseUrl,
}: StorePageRoutesOptions): AnyRoute[] {
  /** What `ref` shows, or `undefined` for every case the page must not tell apart. */
  async function resolve(ref: string): Promise<StoreView | undefined> {
    if (ref.length > REF_MAX) return undefined;
    const app = await catalog.findApp(ref);
    if (!app?.teamId) return undefined;
    const { android, ios, title, summary } = app.storeLinks;
    const url = storePageUrl(baseUrl, app);
    if (!url) return undefined;
    const listing = await listings.findListing(app.id);
    if (listing ? listing.takedown : await listings.findTakedown(app.id))
      return undefined;
    // A public listing's text is publication text; an unlisted app's own
    // description is the team's and is never shown (#5, #14).
    const pub =
      listing?.audience === "public" && !listing.takedown ? listing : undefined;
    const names = await team.findTeamNamesByIds([app.teamId]);
    return {
      appId: app.id,
      title: title ?? pub?.title ?? app.name,
      summary: summary ?? pub?.summary ?? null,
      teamName: names[0]?.name ?? null,
      url,
      android,
      ios,
      icon: appImageView(cdnBaseUrl, app, "icon"),
      image: appImageView(cdnBaseUrl, app),
    };
  }

  return [
    {
      // The JSON twin (decision #14).
      method: "GET",
      path: "/catalog/store/{ref}",
      auth: false,
      handler: async (ctx) => {
        const view = await resolve(ctx.params.ref!);
        if (!view) throw new AppError("not_found", "link not available");
        return json(view, {
          noStore: true,
          headers: {
            "referrer-policy": "no-referrer",
            "x-robots-tag": "noindex",
          },
        });
      },
    },
    {
      // The page. Every failure is the bridge's one HTML page.
      method: "GET",
      path: "/s/{ref}",
      auth: false,
      handler: async (ctx) => {
        const lang = shareLang(ctx.headers["accept-language"]);
        const view = await resolve(ctx.params.ref!);
        if (!view) return renderUnavailable(lang);
        return renderStorePage(
          { ...view, qrSvg: await pageQrSvg(view.url) },
          lang,
        );
      },
    },
  ];
}

/** The page script, exported for the user-agent tests. */
export const STORE_PAGE_SCRIPT = SCRIPT;
