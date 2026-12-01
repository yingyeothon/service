import { describe, expect, it } from "vitest";
import {
  apkDownloadName,
  artifactLabel,
  artifactLabels,
  artifactTagRows,
  artifactVersion,
  fmtSize,
  groupArtifactsByVersion,
  isApkUrl,
  isIosUserAgent,
} from "../src/lib/catalog";
import type { CatalogArtifact } from "../src/types";

const mk = (
  id: string,
  version: string | undefined,
  createdAt: number,
): CatalogArtifact => ({
  id,
  appId: "a1",
  platform: "android",
  url: `https://d/x/${id}`,
  objectKey: `x/${id}`,
  size: 1,
  hash: null,
  tags: version === undefined ? {} : { version },
  createdAt,
});

describe("groupArtifactsByVersion", () => {
  it("groups by version tag, newest group and artifact first", () => {
    const groups = groupArtifactsByVersion([
      mk("a", "1.0", 100),
      mk("b", "2.0", 200),
      mk("c", "2.0", 250),
      mk("d", undefined, 300),
    ]);
    expect(groups.map((g) => g.version)).toEqual(["unknown", "2.0", "1.0"]);
    expect(groups[1]!.artifacts.map((a) => a.id)).toEqual(["c", "b"]);
    expect(artifactVersion(mk("x", "  ", 0))).toBe("unknown");
  });
});

describe("fmtSize", () => {
  it("formats bytes", () => {
    expect(fmtSize(null)).toBe("—");
    expect(fmtSize(512)).toBe("512 B");
    expect(fmtSize(2048)).toBe("2.0 KB");
    expect(fmtSize(66_824_152)).toBe("64 MB");
  });
});

describe("isIosUserAgent", () => {
  it("detects iPhones/iPads only", () => {
    expect(
      isIosUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)"),
    ).toBe(true);
    expect(isIosUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X)")).toBe(
      false,
    );
  });

  it.each([
    ["Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)", 5, true],
    ["Mozilla/5.0 (iPod; CPU iPhone OS 17_0 like Mac OS X)", 0, true],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X)", 5, true],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X)", 0, false],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X)", 1, false],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", 10, false],
    ["Mozilla/5.0 (Linux; Android 14)", 5, false],
  ])("detects device %s with %i touch points", (ua, touchPoints, expected) => {
    expect(isIosUserAgent(ua, touchPoints)).toBe(expected);
  });
});

describe("artifactTagRows", () => {
  it("orders the known tags and appends unknown ones alphabetically", () => {
    const a = mk("a", "1.0", 0);
    a.tags = {
      sha256: "ff",
      commit: "abc1234",
      build_type: "release",
      version: "1.0",
      zeta: "z",
      alpha: "a",
    };
    expect(artifactTagRows(a).map((t) => t.key)).toEqual([
      "version",
      "build_type",
      "commit",
      "sha256",
      "alpha",
      "zeta",
    ]);
  });

  it("is empty when the upload sent no tags", () => {
    expect(artifactTagRows(mk("a", undefined, 0))).toEqual([]);
  });
});

describe("artifactLabel", () => {
  it("tells per-ABI rows of one version apart", () => {
    const a = mk("a", "1.0", 0);
    a.tags = { version: "1.0", abi: "arm64-v8a" };
    expect(artifactLabel(a, "1.0")).toBe("1.0 android arm64-v8a");
    const b = mk("b", "1.0", 0);
    b.objectKey = "apps/ca_1/1.0/app.apk";
    expect(artifactLabel(b, "1.0")).toBe("1.0 android app.apk");
    const c = mk("c", "1.0", 0);
    c.objectKey = null;
    expect(artifactLabel(c, "1.0")).toBe("1.0 android");
  });
});

describe("artifactLabels", () => {
  it("appends the id only where a label repeats", () => {
    const one = { ...mk("a", "1.0", 0), version: "1.0" };
    const two = {
      ...mk("b", "1.0", 0),
      objectKey: "p/x/a.apk",
      version: "1.0",
    };
    const three = {
      ...mk("c", "1.0", 0),
      objectKey: "p/y/a.apk",
      version: "1.0",
    };
    const labels = artifactLabels([one, two, three]);
    expect(labels.get("a")).toBe("1.0 android a");
    expect(labels.get("b")).toBe("1.0 android a.apk b");
    expect(labels.get("c")).toBe("1.0 android a.apk c");
  });
});

describe("apkDownloadName", () => {
  it("names the file after the app, version and a non-release build type", () => {
    expect(apkDownloadName({ name: "삼국연대기", version: "1.0.16" })).toBe(
      "삼국연대기-1.0.16.apk",
    );
    expect(
      apkDownloadName({
        name: "농지대장",
        version: "2.1.3+12",
        buildType: "debug",
      }),
    ).toBe("농지대장-2.1.3_12-debug.apk");
    expect(
      apkDownloadName({ name: "a", version: "1", buildType: "release" }),
    ).toBe("a-1.apk");
  });
  it("strips path and control characters and never starts with a dot", () => {
    expect(apkDownloadName({ name: "../x/y\u0000 z" })).toBe("x_y_z.apk");
    expect(apkDownloadName({ name: "///" })).toBe("app.apk");
    expect(apkDownloadName({ name: ".hidden" })).toBe("hidden.apk");
  });
  it("caps the name by bytes and keeps the version and marks", () => {
    const n = apkDownloadName({ name: "가".repeat(200), version: "1.0.0" });
    expect(n).toBe(`${"가".repeat(50)}-1.0.0.apk`);
    const wide = apkDownloadName({
      name: "\u{1D401}".repeat(100),
      version: "2",
    });
    expect(new TextEncoder().encode(wide).length).toBeLessThanOrEqual(255);
    expect(wide.endsWith("-2.apk")).toBe(true);
    expect(apkDownloadName({ name: "हिन्दी" })).toBe("हिन्दी.apk");
  });
  it("only treats an .apk path as an APK", () => {
    expect(
      isApkUrl("https://d.yyt.life/apps/a/b/app-arm64-v8a-release.apk"),
    ).toBe(true);
    expect(isApkUrl("https://d.yyt.life/apps/a/b/app.aab")).toBe(false);
    expect(
      isApkUrl("itms-services://?action=download-manifest&url=x.apk"),
    ).toBe(false);
    expect(isApkUrl("not a url")).toBe(false);
  });
});
