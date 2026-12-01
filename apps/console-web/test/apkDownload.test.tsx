import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApkAnchor } from "../src/components/ApkAnchor";
import { canSaveAsBlob, saveApk } from "../src/lib/apkDownload";
import { MantineProvider } from "@mantine/core";

/*
 * Named APK downloads (lib/apkDownload.ts): the CDN's shared
 * `app-arm64-v8a-release.apk` name is replaced by the app's own, through a
 * same-origin blob, and every failure falls back to the plain link.
 */

const CDN = "https://d.yyt.life/apps/ca_1/u1/app-arm64-v8a-release.apk";

function streamResponse(chunks: number[]): Response {
  const total = chunks.reduce((a, b) => a + b, 0);
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const n of chunks) c.enqueue(new Uint8Array(n));
      c.close();
    },
  });
  return new Response(body, { headers: { "content-length": String(total) } });
}

/** Captures the hidden `<a download>` click instead of navigating. */
function captureSaves() {
  const saves: { href: string; download: string }[] = [];
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(function (this: HTMLAnchorElement) {
      saves.push({ href: this.href, download: this.download });
    });
  return { saves, click };
}

/**
 * jsdom has no blob URL registry: add one for a test, and take it away after
 * it so `canSaveAsBlob` sees the jsdom default again.
 */
function stubBlobUrls(objectUrl: string) {
  Object.assign(URL, {
    createObjectURL: vi.fn(() => objectUrl),
    revokeObjectURL: vi.fn(),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  const u = URL as unknown as Record<string, unknown>;
  delete u.createObjectURL;
  delete u.revokeObjectURL;
});

describe("saveApk", () => {
  it("streams the file, reports progress and saves it under the given name", async () => {
    stubBlobUrls("blob:x");
    const { saves } = captureSaves();
    const progress: (number | null)[] = [];
    await saveApk(CDN, "삼국연대기-1.0.16.apk", {
      fetchImpl: vi.fn(async () => streamResponse([2, 2])),
      onProgress: (p) => progress.push(p),
    });
    expect(progress).toEqual([0.5, 1]);
    expect(saves).toEqual([
      { href: "blob:x", download: "삼국연대기-1.0.16.apk" },
    ]);
  });

  it("refuses a failed response", async () => {
    await expect(
      saveApk(CDN, "a.apk", {
        fetchImpl: vi.fn(async () => new Response("no", { status: 403 })),
      }),
    ).rejects.toThrow("403");
  });

  it("is off in an in-app browser and on in Chrome", () => {
    stubBlobUrls("blob:w");
    expect(
      canSaveAsBlob("Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) Chrome/124"),
    ).toBe(false);
    expect(canSaveAsBlob("Mozilla/5.0 (iPhone) Mobile KAKAOTALK 10.8.0")).toBe(
      false,
    );
    expect(
      canSaveAsBlob("Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/124"),
    ).toBe(true);
  });
});

describe("ApkAnchor", () => {
  const renderLink = (href: string) =>
    render(
      <MantineProvider>
        <ApkAnchor href={href} filename="삼국연대기-1.0.16.apk">
          android 1.0.16
        </ApkAnchor>
      </MantineProvider>,
    );

  it("saves an APK under its name instead of following the link", async () => {
    stubBlobUrls("blob:y");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => streamResponse([4])),
    );
    const { saves } = captureSaves();
    renderLink(CDN);
    const link = screen.getByRole("link", { name: /android 1.0.16/ });
    expect(link.getAttribute("href")).toBe(CDN);
    await act(async () => {
      fireEvent.click(link);
    });
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]!.download).toBe("삼국연대기-1.0.16.apk");
    expect(fetch).toHaveBeenCalledWith(CDN, expect.anything());
  });

  it("follows the plain link when the download fails", async () => {
    stubBlobUrls("blob:v");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new Error("csp"))),
    );
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    renderLink(CDN);
    await act(async () => {
      fireEvent.click(screen.getByRole("link"));
    });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(CDN));
  });

  it("leaves a modified click and a second tap alone", async () => {
    stubBlobUrls("blob:z");
    let release: (r: Response) => void = () => {};
    const fetchSpy = vi.fn(() => new Promise<Response>((r) => (release = r)));
    vi.stubGlobal("fetch", fetchSpy);
    const { saves } = captureSaves();
    renderLink(CDN);
    const link = screen.getByRole("link");
    fireEvent.click(link, { ctrlKey: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(link);
      fireEvent.click(link);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(link.textContent).toContain("(…)");
    await act(async () => release(streamResponse([1])));
    await vi.waitFor(() => expect(saves).toHaveLength(1));
  });

  it("leaves a non-APK link alone", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    renderLink("https://d.yyt.life/apps/ca_1/u1/app.aab");
    const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
    screen.getByRole("link").dispatchEvent(ev);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
