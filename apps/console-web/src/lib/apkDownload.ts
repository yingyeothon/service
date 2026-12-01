import { useCallback, useRef, useState, type MouseEvent } from "react";
import { isApkUrl } from "./catalog";

/*
 * Saving an APK under a per-app name. The CDN (`d.yyt.life`) is another
 * origin, so `<a download="name">` is ignored there and the browser keeps the
 * URL's own name — `app-arm64-v8a-release.apk` for every Flutter split build,
 * which let a phone open one app's old download in place of another's. The
 * CDN answers `Access-Control-Allow-Origin: *`, so the page fetches the file
 * and saves a same-origin `blob:` URL, where `download` is honoured. Any
 * failure falls back to following the plain link.
 */

const APK_TYPE = "application/vnd.android.package-archive";

/** How long a saved blob URL stays valid: the browser has copied it by then. */
const REVOKE_AFTER_MS = 60_000;

/**
 * An in-app WebView hands a `blob:` download to nothing; follow the link
 * there (the share page's own checks: `; wv)`, KakaoTalk, LINE).
 */
export function canSaveAsBlob(ua: string = navigator.userAgent): boolean {
  return (
    !/; wv\)| Line\//.test(ua) &&
    !/KAKAOTALK/i.test(ua) &&
    typeof URL.createObjectURL === "function"
  );
}

/** Downloads `url` and saves it as `filename`; `onProgress` gets 0..1 when the size is known. */
export async function saveApk(
  url: string,
  filename: string,
  {
    onProgress,
    fetchImpl = fetch,
  }: {
    onProgress?: (fraction: number | null) => void;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<void> {
  const res = await fetchImpl(url, { mode: "cors", credentials: "omit" });
  if (!res.ok) throw new Error(`download failed: ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;
  let blob: Blob;
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    let reported = -1;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
      // One report per whole percent: a 100 MB file arrives in ~1,500 chunks.
      const pct =
        total > 0 ? Math.min(Math.floor((received * 100) / total), 100) : 0;
      if (pct !== reported) {
        reported = pct;
        onProgress?.(total > 0 ? pct / 100 : null);
      }
    }
    blob = new Blob(chunks as BlobPart[], { type: APK_TYPE });
  } else {
    blob = new Blob([await res.blob()], { type: APK_TYPE });
  }
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = filename;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), REVOKE_AFTER_MS);
}

export interface ApkDownload {
  /** Attach to the link; leaves non-APK links, modified clicks and WebViews alone. */
  onClick: (e: MouseEvent<HTMLElement>) => void;
  /** `undefined` when idle; `null` while the size is unknown; else 0..1. */
  progress: number | null | undefined;
}

/** Click handler + progress for one download link (see the file comment). */
export function useApkDownload(href: string, filename: string): ApkDownload {
  const [progress, setProgress] = useState<number | null | undefined>();
  const running = useRef(false);
  const onClick = useCallback(
    (e: MouseEvent<HTMLElement>) => {
      if (
        e.defaultPrevented ||
        e.button !== 0 ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        e.altKey ||
        !isApkUrl(href) ||
        !canSaveAsBlob()
      )
        return;
      e.preventDefault();
      if (running.current) return;
      running.current = true;
      setProgress(null);
      saveApk(href, filename, { onProgress: setProgress })
        .catch(() => {
          // CORS, CSP, network or memory: the plain link still downloads.
          window.location.assign(href);
        })
        .finally(() => {
          running.current = false;
          setProgress(undefined);
        });
    },
    [href, filename],
  );
  return { onClick, progress };
}

/** ` (42%)` / ` (…)` while a download runs, empty otherwise. */
export function progressSuffix(progress: number | null | undefined): string {
  if (progress === undefined) return "";
  return progress === null ? " (…)" : ` (${Math.round(progress * 100)}%)`;
}
