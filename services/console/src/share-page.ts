import type { ShareBuildKind } from "@yyt/console-db";
import type { HttpResult } from "@yyt/http";
import {
  PAGE_HEADERS,
  PAGE_TEXT,
  copyControls,
  escapeHtml,
  escapeSection,
  pageCsp,
  pageScript,
  pageShell,
  renderUnavailable,
  type PageImage,
  type ShareLang,
} from "./public-page.js";

/*
 * The install bridge (docs/decisions.md *Catalog share links and install
 * bridge* #5): one server-rendered page per share link, so a messenger's
 * preview reads per-link Open Graph tags and a tap inside an in-app browser
 * can be steered out to a browser that is allowed to install. Rendering is
 * pure; `share-links.ts` resolves what the link grants. The shell, the style,
 * the escapes and the copy button are `public-page.ts`'s, shared with the
 * store link page.
 */

export { escapeHtml, shareLang, type ShareLang } from "./public-page.js";

export interface SharePageBuild {
  version: string | null;
  /** The CDN URL (Android) or the `itms-services://` URL (iOS). */
  url: string;
  /**
   * Android: the name the page saves the APK under (`apkDownloadName`). The
   * CDN is another origin, so the `download` attribute alone is ignored and
   * the script fetches the file and saves a `blob:` URL under this name.
   */
  filename?: string;
}

export interface SharePageModel {
  title: string;
  /** The link's own summary, else a public listing's; `null` otherwise. */
  summary: string | null;
  /** The build kind a link grants (decision #10; an Android kind also carries the ad-hoc iOS build, #13), shown beside the title. */
  buildKind?: ShareBuildKind | null;
  /** The app's preview image on the artifact CDN (decision #11). */
  image?: PageImage | null;
  teamName: string | null;
  /** Epoch seconds; `null` for a public link. */
  expiresAt: number | null;
  /** The canonical URL of this page, `https://console…/i/{ref}`. */
  pageUrl: string;
  /** The newest Android artifact when it is an `.apk`. */
  android: SharePageBuild | null;
  /** The newest iOS ad-hoc build's install URL. */
  ios: SharePageBuild | null;
  /** The SPA's installer page (the console app itself, for members). */
  installerUrl: string;
  /** The page as a QR code (inline SVG), for a desktop visitor. */
  qrSvg: string;
}

const T = {
  ko: {
    ...PAGE_TEXT.ko,
    install: "설치하기",
    expires: "링크 만료",
    escapeLead:
      "메신저 안의 브라우저에서는 설치가 막힐 수 있습니다. 기본 브라우저로 열어 주세요.",
    apk: "APK 다운로드",
    viaConsole: "잉여톤 콘솔 앱으로 설치",
    viaConsoleHint:
      "콘솔 앱이 설치되어 있으면 앱이 다운로드와 설치를 처리합니다.",
    noConsoleApp:
      "콘솔 앱이 설치되어 있지 않습니다. APK를 직접 받아 설치하세요.",
    stepsTitle: "설치가 안 될 때",
    steps: [
      "다운로드가 끝나면 알림이나 다운로드 목록에서 파일을 엽니다.",
      "“출처를 알 수 없는 앱” 안내가 나오면 설정에서 지금 쓰는 브라우저(Chrome 등)의 “이 출처 허용”을 켜고 돌아옵니다.",
      "Play 프로텍트 경고가 나오면 “세부정보”를 펼쳐 “무시하고 설치”를 누릅니다.",
      "업데이트가 설치되지 않으면(서명이 다른 빌드) 기존 앱을 지운 뒤 다시 설치합니다.",
    ],
    installer: "콘솔 앱 받기(멤버 전용)",
    ios: "iPhone/iPad에 설치",
    iosHint:
      "이 기기가 Ad-hoc 기기로 등록되어 있으면 설치할 수 있습니다(새로 등록한 기기는 그 뒤에 올라온 빌드부터). Safari에서 열어야 합니다.",
    desktop:
      "휴대폰 카메라로 QR 코드를 찍어 휴대폰에서 여세요. 파일을 직접 받을 수도 있습니다.",
    noBuild: "아직 설치할 수 있는 빌드가 없습니다.",
    kind: {
      "android-debug": "Android 디버그 빌드",
      "android-release": "Android 릴리스 빌드",
      "ios-ad-hoc": "iOS Ad-hoc 빌드",
    },
  },
  en: {
    ...PAGE_TEXT.en,
    install: "Install",
    expires: "Link expires",
    escapeLead:
      "The browser inside this messenger may block installs. Open the page in your default browser.",
    apk: "Download APK",
    viaConsole: "Install with the console app",
    viaConsoleHint:
      "If the yyt console app is installed, it downloads and installs the build.",
    noConsoleApp:
      "The console app is not installed. Download the APK directly instead.",
    stepsTitle: "If the install is blocked",
    steps: [
      "When the download finishes, open the file from the notification or the downloads list.",
      "If Android mentions “unknown apps”, allow installs from the browser you are using (Chrome, …) in Settings and come back.",
      "If Play Protect warns you, open “More details” and choose “Install anyway”.",
      "If an update does not install (a build signed differently), uninstall the old app and install again.",
    ],
    installer: "Get the console app (members)",
    ios: "Install on iPhone/iPad",
    iosHint:
      "It installs if this device is registered for ad-hoc builds (a newly registered device, from the next build on). Open this page in Safari.",
    desktop:
      "Scan the QR code with your phone to open this page there, or download the files directly.",
    noBuild: "No installable build yet.",
    kind: {
      "android-debug": "Android debug build",
      "android-release": "Android release build",
      "ios-ad-hoc": "iOS ad-hoc build",
    },
  },
} as const;

// The bridge's own part: the platform sections and the named APK save.
const SCRIPT =
  pageScript(`if(android){show("android");var c=$("via-console");if(c)c.href="intent://"+hostPath+"#Intent;scheme=yytconsole;package=life.yyt.console;S.browser_fallback_url="+encodeURIComponent(d.pageUrl+"?noapp=1")+";end";
 if(/[?&]noapp=1/.test(location.search))show("noapp")}
else if(ios){show("ios")}
var dl=document.querySelectorAll("a[data-name]");
var blobOk=!wv&&!kakao&&!line&&typeof fetch==="function"&&typeof Blob==="function"&&typeof URL.createObjectURL==="function";
Array.prototype.forEach.call(dl,function(el){el.addEventListener("click",function(ev){
 if(!blobOk||ev.button||ev.metaKey||ev.ctrlKey||ev.shiftKey||ev.altKey)return;
 ev.preventDefault();if(el.getAttribute("aria-busy"))return;el.setAttribute("aria-busy","true");
 var label=el.textContent,href=el.href;
 fetch(href,{mode:"cors",credentials:"omit"}).then(function(r){if(!r.ok)throw new Error(r.status);
  var total=+r.headers.get("content-length")||0;if(!r.body||!r.body.getReader)return r.blob();
  var rd=r.body.getReader(),parts=[],got=0;
  var pump=function(){return rd.read().then(function(x){if(x.done)return new Blob(parts);
   parts.push(x.value);got+=x.value.byteLength;el.textContent=label+(total?" ("+Math.min(100,Math.floor(got*100/total))+"%)":" (…)");return pump()})};
  return pump()}).then(function(b){
  var u=URL.createObjectURL(new Blob([b],{type:"application/vnd.android.package-archive"}));
  var t=document.createElement("a");t.href=u;t.download=el.getAttribute("data-name");t.hidden=true;
  document.body.appendChild(t);t.click();t.remove();setTimeout(function(){URL.revokeObjectURL(u)},60000)
 }).catch(function(){location.href=href}).then(function(){el.textContent=label;el.removeAttribute("aria-busy")})})});
`);
const CSP = pageCsp(SCRIPT);

function date(sec: number, lang: ShareLang): string {
  const d = new Date(sec * 1000);
  // Fixed to KST: a Lambda has no viewer time zone, and the audience is Korean.
  return new Intl.DateTimeFormat(lang === "en" ? "en-US" : "ko-KR", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(d);
}

export function renderSharePage(
  m: SharePageModel,
  lang: ShareLang,
): HttpResult {
  const t = T[lang];
  // An Android link's heading names only its Android build: the iOS build
  // it also carries (decision #13) shows its version on its own button.
  const version =
    m.buildKind === "android-debug" || m.buildKind === "android-release"
      ? (m.android?.version ?? null)
      : (m.android?.version ?? m.ios?.version ?? null);
  const heading = version ? `${m.title} ${version}` : m.title;
  const description =
    [...(m.summary?.split("\n")[0] ?? "")].slice(0, 200).join("") || t.install;
  const meta = [
    m.buildKind ? t.kind[m.buildKind] : "",
    m.teamName ? `${t.by} ${escapeHtml(m.teamName)}` : "",
    m.expiresAt !== null
      ? `${t.expires} ${escapeHtml(date(m.expiresAt, lang))}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const a = m.android;
  const i = m.ios;
  const downloads = [
    a
      ? `<a class="btn" href="${escapeHtml(a.url)}" download${
          a.filename
            ? `="${escapeHtml(a.filename)}" data-name="${escapeHtml(a.filename)}"`
            : ""
        }>${t.apk}</a>`
      : "",
  ].join("");
  const image = m.image ?? null;
  const body = `${
    image
      ? `<img class="hero" src="${escapeHtml(image.url)}" width="${image.width}" height="${image.height}" alt="">`
      : ""
  }<h1>${escapeHtml(heading)}</h1>${meta ? `<p class="meta">${meta}</p>` : ""}${
    m.summary ? `<p class="sum">${escapeHtml(m.summary)}</p>` : ""
  }
${escapeSection(lang, t.escapeLead)}
<section id="android" hidden>${
    a
      ? `<p id="noapp" class="hint" hidden>${t.noConsoleApp}</p>${downloads}<a id="via-console" class="btn alt" href="#">${t.viaConsole}</a><p class="hint">${t.viaConsoleHint}</p><details><summary>${t.stepsTitle}</summary><ol>${t.steps
          .map((s) => `<li>${s}</li>`)
          .join("")}</ol></details>`
      : `<p>${t.noBuild}</p>`
  }<p class="hint"><a href="${escapeHtml(m.installerUrl)}">${t.installer}</a></p></section>
<section id="ios" hidden>${
    i
      ? `<a class="btn" href="${escapeHtml(i.url)}">${t.ios}${
          // The heading names the Android build's version on an Android
          // link that also carries the iOS build (decision #13).
          i.version && i.version !== version
            ? ` (${escapeHtml(i.version)})`
            : ""
        }</a><p class="hint">${t.iosHint}</p>`
      : `<p>${t.noBuild}</p>`
  }</section>
<section id="desktop"><p>${t.desktop}</p><div class="qr" role="img" aria-label="QR">${m.qrSvg}</div>${downloads}${
    !a && !i ? `<p>${t.noBuild}</p>` : ""
  }</section>
${copyControls(lang, m.pageUrl)}`;
  // Desktop is visible without JavaScript; the script hides it on a phone.
  const html = pageShell(
    lang,
    { title: heading, description, url: m.pageUrl, image },
    body,
    { script: SCRIPT, data: { pageUrl: m.pageUrl, copied: t.copied } },
  );
  return {
    statusCode: 200,
    headers: {
      ...PAGE_HEADERS,
      "content-security-policy": pageCsp(
        SCRIPT,
        image ? new URL(image.url).origin : undefined,
        a?.filename ? new URL(a.url).origin : undefined,
      ),
    },
    body: html,
  };
}

/** One page for every link that does not resolve, whatever the reason. */
export const renderShareUnavailable = renderUnavailable;

export const SHARE_PAGE_CSP = CSP;
/** The bridge script, exported for the user-agent tests. */
export const SHARE_PAGE_SCRIPT = SCRIPT;
