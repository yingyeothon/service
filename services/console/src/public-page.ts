import { createHash } from "node:crypto";
import type { HttpResult } from "@yyt/http";
import QRCode from "qrcode";

/*
 * What every server-rendered public catalog page shares (docs/decisions.md
 * *Catalog share links and install bridge* #5, #14): the install bridge
 * `/i/{ref}` and the store link page `/s/{appId}`. One shell (Open Graph and
 * Twitter-card tags, `noindex`), one style, the language rule, the headers,
 * and the script's two shared halves — the in-app-browser escapes up front,
 * the copy-link button at the end — around each page's own part.
 *
 * A page carries no inline handler and no `style` attribute: one script and
 * one style element, both pinned by hash in the page's own CSP (the console
 * distribution's API behavior adds none).
 */

export type ShareLang = "ko" | "en";

/** `en` when the first `Accept-Language` tag is English; Korean otherwise. */
export function shareLang(acceptLanguage: string | undefined): ShareLang {
  const first = (acceptLanguage ?? "").split(",")[0]?.trim().toLowerCase();
  return first?.startsWith("en") ? "en" : "ko";
}

export function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
}

/** JSON inside `<script type="application/json">`: no `<` can end the element. */
function scriptJson(v: unknown): string {
  return JSON.stringify(v)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export const PAGE_STYLE = `:root{color-scheme:light dark;--fg:#1d1d1f;--mut:#6b6b70;--bg:#fff;--box:#f4f4f6;--acc:#2f6fed}
@media (prefers-color-scheme:dark){:root{--fg:#ececf0;--mut:#a0a0a8;--bg:#121214;--box:#1e1e22;--acc:#3567d6}}
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Apple SD Gothic Neo","Noto Sans KR",sans-serif;color:var(--fg);background:var(--bg)}
main{max-width:34rem;margin:0 auto;padding:1.5rem 1rem 3rem}h1{font-size:1.5rem;margin:0 0 .25rem;overflow-wrap:anywhere}
.meta{color:var(--mut);font-size:.875rem;margin:0 0 1rem}.sum{white-space:pre-line;margin:0 0 1rem;overflow-wrap:anywhere}
section{background:var(--box);border-radius:12px;padding:1rem;margin:0 0 1rem}section p{margin:.25rem 0 .75rem}
.btn{display:block;width:100%;text-align:center;padding:.8rem 1rem;border-radius:10px;border:0;font:inherit;font-weight:600;text-decoration:none;cursor:pointer;margin:.5rem 0;background:var(--acc);color:#fff}
.btn.alt{background:transparent;color:var(--acc);border:1px solid var(--acc)}.hint{color:var(--mut);font-size:.875rem}
a{color:var(--acc)}ol{padding-left:1.25rem;margin:.5rem 0}li{margin:.25rem 0}details summary{cursor:pointer;color:var(--acc)}
.qr{display:flex;justify-content:center;margin:.5rem 0}.qr svg{width:200px;height:200px;background:#fff;padding:8px;border-radius:8px}
input{width:100%;font:inherit;padding:.5rem;border-radius:8px;border:1px solid var(--mut);background:var(--bg);color:var(--fg)}
.icon{display:block;width:96px;height:96px;border-radius:22%;margin:0 auto 1rem}
[hidden]{display:none!important}.hero{display:block;max-width:100%;max-height:40vh;width:auto;height:auto;object-fit:contain;border-radius:12px;margin:0 auto 1rem;background:var(--box)}`;

/**
 * The script's first half. Runs once on load: reads the page data (`d`),
 * classifies the user agent and steers a messenger's in-app browser out —
 * KakaoTalk once through `openExternal`, LINE through `openExternalBrowser`,
 * another Android WebView with a Chrome-intent button, an iOS in-app browser
 * with Safari guidance — and hides the desktop section on a phone. Every
 * target URL is built from the page data, never from `location`, so a
 * crafted query cannot steer it.
 */
const SCRIPT_HEAD = `(function(){var d=JSON.parse(document.getElementById("d").textContent);
var ua=navigator.userAgent||"";var $=function(i){return document.getElementById(i)};
var show=function(i){var e=$(i);if(e)e.hidden=false};
var android=/Android/i.test(ua);
var ios=/iPhone|iPad|iPod/.test(ua)||(/Macintosh/.test(ua)&&navigator.maxTouchPoints>1);
var kakao=/KAKAOTALK/i.test(ua);var line=/ Line\\//.test(ua);
var wv=android&&/; wv\\)/.test(ua);
var iosApp=ios&&(kakao||line||!/Safari\\//.test(ua)||/CriOS|FxiOS|EdgiOS/.test(ua));
var u=new URL(d.pageUrl);var hostPath=u.host+u.pathname;
var esc=$("escape-open");
if(kakao){esc.href="kakaotalk://web/openExternal?url="+encodeURIComponent(d.pageUrl);show("escape");show("escape-open");
 try{if(!sessionStorage.getItem("yyt-esc")){sessionStorage.setItem("yyt-esc","1");location.href=esc.href}}catch(e){}}
else if(line){var lu=d.pageUrl+(d.pageUrl.indexOf("?")<0?"?":"&")+"openExternalBrowser=1";esc.href=lu;show("escape");show("escape-open");
 if(location.search.indexOf("openExternalBrowser")<0)location.replace(lu)}
else if(wv){esc.href="intent://"+hostPath+"#Intent;scheme=https;package=com.android.chrome;end";show("escape");show("escape-open")}
if(iosApp){show("escape");show("escape-ios")}
if(android||ios)$("desktop").hidden=true;
`;
/** The script's last half: the copy-link button. */
const SCRIPT_TAIL = `var cp=$("copy");cp.addEventListener("click",function(){var done=function(){cp.textContent=d.copied};
 if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(d.pageUrl).then(done,function(){show("link");$("link").select()})}
 else{show("link");$("link").select()}});
})();`;

/** A page's whole script: the shared escapes, its own part, copy-link. */
export const pageScript = (own: string) => SCRIPT_HEAD + own + SCRIPT_TAIL;

const sha = (s: string) =>
  `'sha256-${createHash("sha256").update(s).digest("base64")}'`;

/**
 * A page's CSP: its script and the shared style by hash; an image adds its
 * CDN origin (only that origin) to `img-src`, a fetched download its origin
 * to `connect-src`.
 */
export function pageCsp(
  script: string | null,
  imageOrigin?: string,
  connectOrigin?: string,
): string {
  return [
    "default-src 'none'",
    `script-src ${script === null ? "'none'" : sha(script)}`,
    `style-src ${sha(PAGE_STYLE)}`,
    `img-src data:${imageOrigin ? ` ${imageOrigin}` : ""}`,
    ...(connectOrigin ? [`connect-src ${connectOrigin}`] : []),
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Every public page's headers but its CSP. */
export const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex",
};

/** The strings every page's shared parts use. */
export const PAGE_TEXT = {
  ko: {
    by: "팀",
    escapeOpen: "외부 브라우저로 열기",
    escapeIos:
      "Safari에서 열어 주세요: 화면의 공유(또는 ⋯) 메뉴에서 “Safari로 열기”를 누르거나, 링크를 복사해 Safari에 붙여 넣으세요.",
    copy: "링크 복사",
    copied: "복사했습니다",
  },
  en: {
    by: "Team",
    escapeOpen: "Open in browser",
    escapeIos:
      "Open this page in Safari: use the share (or ⋯) menu and choose “Open in Safari”, or copy the link into Safari.",
    copy: "Copy link",
    copied: "Copied",
  },
} as const;

/** The in-app-browser escape the script's first half fills in; `lead` says why. */
export const escapeSection = (lang: ShareLang, lead: string) =>
  `<section id="escape" hidden><p>${lead}</p><a id="escape-open" class="btn" href="#" hidden>${PAGE_TEXT[lang].escapeOpen}</a><p id="escape-ios" class="hint" hidden>${PAGE_TEXT[lang].escapeIos}</p></section>`;

/** The copy-link button the script's last half wires up. */
export const copyControls = (lang: ShareLang, pageUrl: string) =>
  `<button id="copy" class="btn alt" type="button" aria-live="polite">${PAGE_TEXT[lang].copy}</button><input id="link" readonly value="${escapeHtml(pageUrl)}" hidden>`;

/** The page as a QR code (inline SVG), for a desktop visitor. */
export const pageQrSvg = (url: string): Promise<string> =>
  QRCode.toString(url, { type: "svg", margin: 1, errorCorrectionLevel: "M" });

export interface PageImage {
  url: string;
  width: number;
  height: number;
}

/** The page itself; `run.script` runs with `run.data` as its `d`. */
export function pageShell(
  lang: ShareLang,
  head: {
    title: string;
    description: string;
    url: string | null;
    image?: PageImage | null;
  },
  body: string,
  run?: { script: string; data: unknown },
): string {
  const og = [
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="yyt">`,
    `<meta property="og:title" content="${escapeHtml(head.title)}">`,
    `<meta property="og:description" content="${escapeHtml(head.description)}">`,
    head.url
      ? `<meta property="og:url" content="${escapeHtml(head.url)}">`
      : "",
    ...(head.image
      ? [
          `<meta property="og:image" content="${escapeHtml(head.image.url)}">`,
          `<meta property="og:image:width" content="${head.image.width}">`,
          `<meta property="og:image:height" content="${head.image.height}">`,
          `<meta property="og:image:alt" content="${escapeHtml(head.title)}">`,
          `<meta name="twitter:image" content="${escapeHtml(head.image.url)}">`,
        ]
      : []),
    // A wide image (a store feature graphic) gets the large card.
    `<meta name="twitter:card" content="${
      head.image && head.image.width > head.image.height
        ? "summary_large_image"
        : "summary"
    }">`,
    `<meta name="twitter:title" content="${escapeHtml(head.title)}">`,
    `<meta name="twitter:description" content="${escapeHtml(head.description)}">`,
  ].join("");
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>${escapeHtml(head.title)}</title><meta name="description" content="${escapeHtml(head.description)}">${og}<style>${PAGE_STYLE}</style></head><body><main>${body}</main>${
    run
      ? `<script type="application/json" id="d">${scriptJson(run.data)}</script><script>${run.script}</script>`
      : ""
  }</body></html>`;
}

const UNAVAILABLE_CSP = pageCsp(null);

const UNAVAILABLE = {
  ko: {
    title: "링크를 사용할 수 없습니다",
    body: "만료되었거나 폐기된 링크이거나, 공개되지 않은 앱입니다. 링크를 보낸 사람에게 새 링크를 요청하세요.",
  },
  en: {
    title: "This link is not available",
    body: "The link expired or was revoked, or the app is not public. Ask the sender for a new link.",
  },
} as const;

/**
 * One page for every link that does not resolve, whatever the reason or the
 * page kind, so neither route tells whether an app exists.
 */
export function renderUnavailable(lang: ShareLang): HttpResult {
  const t = UNAVAILABLE[lang];
  const html = pageShell(
    lang,
    { title: t.title, description: t.body, url: null },
    `<h1>${t.title}</h1><p>${t.body}</p>`,
  );
  return {
    statusCode: 404,
    headers: { ...PAGE_HEADERS, "content-security-policy": UNAVAILABLE_CSP },
    body: html,
  };
}
