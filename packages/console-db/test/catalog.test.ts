import { describe, expect, it } from "vitest";
import { createMemoryCatalogDb, type CatalogDb } from "../src/index.js";

const app = (id: string, at = 1) => ({
  id,
  name: `a-${id}`,
  path: `apps/${id}`,
  ownerId: "m1",
  teamId: "team_1",
  projectId: "prj_1",
  createdAt: at,
});
const art = (id: string, appId: string, at = 1) => ({
  id,
  appId,
  platform: "android" as const,
  url: `https://cdn.example/${id}.apk`,
  objectKey: `apps/x/${id}.apk`,
  size: 10,
  hash: "h",
  tags: { version: "1.0.0" },
  createdAt: at,
});

/** Behaviour shared by the fake and the real Prisma repository (`team_1`/`prj_1` seeded). */
export function catalogContract(
  make: () => CatalogDb | Promise<CatalogDb>,
  seed: { login: (id: string, login: string) => Promise<void> } = {
    login: async () => undefined,
  },
) {
  describe("order", () => {
    const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
    it("apps: name, a NULL description, a NULL owner, updatedAt", async () => {
      const db = await make();
      await seed.login("m1", "Zorro");
      await seed.login("m2", "amy");
      await seed.login("m3", "Amy");
      const mk = (
        id: string,
        name: string,
        description: string | null,
        ownerId: string | null,
        at: number,
      ) => db.insertApp({ ...app(id, at), name, description, ownerId });
      await mk("a_b", "beta", null, "m1", 10);
      await mk("a_a", "Alpha", "Zed", "m2", 20);
      await mk("a_c", "alpha2", "100%", "m3", 30);
      await mk("a_d", "ALPHA10", "apple", null, 30);
      const list = (o: Parameters<CatalogDb["listApps"]>[0]) =>
        db.listApps(o).then(ids);
      expect(await list(undefined)).toEqual(["a_a", "a_d", "a_c", "a_b"]);
      expect(await list({ sort: "name", order: "desc" })).toEqual([
        "a_b",
        "a_c",
        "a_d",
        "a_a",
      ]);
      expect(await list({ sort: "description" })).toEqual([
        "a_b",
        "a_c",
        "a_d",
        "a_a",
      ]);
      expect(await list({ sort: "description", order: "desc" })).toEqual([
        "a_a",
        "a_d",
        "a_c",
        "a_b",
      ]);
      expect(await list({ sort: "createdBy" })).toEqual([
        "a_d",
        "a_a",
        "a_c",
        "a_b",
      ]);
      expect(await list({ sort: "createdBy", order: "desc" })).toEqual([
        "a_b",
        "a_c",
        "a_a",
        "a_d",
      ]);
      expect(await list({ sort: "updatedAt", order: "desc" })).toEqual([
        "a_d",
        "a_c",
        "a_a",
        "a_b",
      ]);
      expect(await list({ projectId: "prj_1", sort: "updatedAt" })).toEqual([
        "a_b",
        "a_a",
        "a_c",
        "a_d",
      ]);
    });
    it("artifacts: the version tag (byte order, missing first), platform, size, createdAt, default", async () => {
      const db = await make();
      await db.insertApp(app("a_1"));
      const mk = (
        id: string,
        platform: "android" | "ios" | "bin",
        size: number | null,
        version: string | undefined,
        at: number,
      ) =>
        db.insertArtifact({
          ...art(id, "a_1", at),
          platform,
          size,
          tags: version === undefined ? {} : { version },
        });
      await mk("art_1", "android", 10, "1.0.0", 10);
      await mk("art_2", "ios", null, undefined, 20);
      await mk("art_3", "bin", 5, "1.0.10", 30);
      await mk("art_4", "android", 10, "1.0.2", 30);
      const list = (o: Parameters<CatalogDb["listArtifacts"]>[1]) =>
        db.listArtifacts("a_1", o).then(ids);
      expect(await list(undefined)).toEqual([
        "art_4",
        "art_3",
        "art_2",
        "art_1",
      ]);
      expect(await list({ sort: "version" })).toEqual([
        "art_2",
        "art_1",
        "art_3",
        "art_4",
      ]);
      expect(await list({ sort: "version", order: "desc" })).toEqual([
        "art_4",
        "art_3",
        "art_1",
        "art_2",
      ]);
      expect(await list({ sort: "platform" })).toEqual([
        "art_1",
        "art_4",
        "art_2",
        "art_3",
      ]);
      expect(await list({ sort: "size" })).toEqual([
        "art_2",
        "art_3",
        "art_1",
        "art_4",
      ]);
      expect(await list({ sort: "size", order: "desc" })).toEqual([
        "art_4",
        "art_1",
        "art_3",
        "art_2",
      ]);
      expect(await list({ sort: "createdAt" })).toEqual([
        "art_1",
        "art_2",
        "art_3",
        "art_4",
      ]);
      expect(
        await list({ platform: "android", sort: "version", order: "desc" }),
      ).toEqual(["art_4", "art_1"]);
    });
  });

  it("apps: defaults, team/project narrow, team-scoped ci name, settings, delete cascades", async () => {
    const db = await make();
    await db.insertApp(app("a1"));
    await db.insertApp(app("a2"));
    await expect(db.insertApp(app("a1"))).rejects.toMatchObject({
      code: "conflict",
    });
    // Names compare case-insensitively (utf8mb4 default collation).
    await expect(
      db.insertApp({ ...app("a9"), name: "A-A1" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await db.findApp("a1")).toMatchObject({
      keepRecentVersions: 3,
      slackHookUrl: null,
      ownerId: "m1",
      teamId: "team_1",
      projectId: "prj_1",
    });
    expect(await db.findAppByName("team_1", "A-A1")).toMatchObject({
      id: "a1",
    });
    expect(await db.findAppByName("team_other", "a-a1")).toBeUndefined();
    expect((await db.listApps()).map((a) => a.id)).toEqual(["a1", "a2"]);
    expect((await db.listApps({ teamId: "team_1" })).map((a) => a.id)).toEqual([
      "a1",
      "a2",
    ]);
    expect(await db.listApps({ teamIds: ["team_x"] })).toEqual([]);
    expect(
      (await db.listApps({ teamIds: ["team_1", "team_x"], projectId: "prj_1" }))
        .length,
    ).toBe(2);
    expect(await db.listApps({ projectId: "prj_other" })).toEqual([]);
    expect(
      await db.updateApp(
        "a1",
        {
          slackHookUrl: "https://hooks.example/x",
          keepRecentVersions: 5,
          description: "d",
        },
        7,
      ),
    ).toBe(true);
    expect(await db.findApp("a1")).toMatchObject({
      slackHookUrl: "https://hooks.example/x",
      keepRecentVersions: 5,
      updatedAt: 7,
    });
    await expect(db.updateApp("a1", { name: "a-a2" }, 8)).rejects.toMatchObject(
      { code: "conflict" },
    );
    expect(await db.updateApp("a1", { name: "a-a1" }, 8)).toBe(true);
    expect(await db.updateApp("nope", { name: "q" }, 8)).toBe(false);
    // The preview image: all four columns together, and `null` clears them.
    expect(await db.findApp("a1")).toMatchObject({ image: null });
    const image = {
      key: "apps/a1/images/" + "a".repeat(64) + ".png",
      sha256: "a".repeat(64),
      width: 1024,
      height: 500,
    };
    expect(await db.updateApp("a1", { image }, 9)).toBe(true);
    expect((await db.findApp("a1"))?.image).toEqual(image);
    expect(await db.updateApp("a1", { image: null }, 10)).toBe(true);
    expect((await db.findApp("a1"))?.image).toBeNull();
    // The icon (decision #14): its own four columns, the image untouched.
    expect(
      await db.updateApp(
        "a1",
        { icon: { ...image, width: 512, height: 512 }, image },
        11,
      ),
    ).toBe(true);
    expect(await db.findApp("a1")).toMatchObject({
      icon: { ...image, width: 512, height: 512 },
      image,
    });
    expect(await db.updateApp("a1", { icon: null }, 12)).toBe(true);
    expect(await db.findApp("a1")).toMatchObject({ icon: null, image });
    // Store links: per key, absent keeps, null clears.
    expect((await db.findApp("a1"))?.storeLinks).toEqual({
      android: null,
      ios: null,
      title: null,
      summary: null,
    });
    const play = "https://play.google.com/store/apps/details?id=x.y";
    await db.updateApp(
      "a1",
      { storeLinks: { android: play, title: "T", summary: "S\nS" } },
      13,
    );
    await db.updateApp(
      "a1",
      { storeLinks: { ios: "https://apps.apple.com/app/id1", title: null } },
      14,
    );
    expect((await db.findApp("a1"))?.storeLinks).toEqual({
      android: play,
      ios: "https://apps.apple.com/app/id1",
      title: null,
      summary: "S\nS",
    });
    await db.insertArtifact(art("f1", "a1"));
    expect(await db.deleteApp("a1")).toBe(true);
    expect(await db.deleteApp("a1")).toBe(false);
    expect(await db.findArtifact("f1")).toBeUndefined();
  });

  it("apps and artifacts come back for a page of ids in one call", async () => {
    const db = await make();
    await db.insertApp(app("ca_1"));
    await db.insertApp(app("ca_2"));
    // By id, with unknown ids simply absent — a show entry page resolves its
    // targets this way and one of them may have been deleted.
    expect(
      (await db.listAppsByIds(["ca_2", "zz", "ca_1"])).map((a) => a.id),
    ).toEqual(["ca_1", "ca_2"]);
    expect(await db.listAppsByIds([])).toEqual([]);
    await db.insertArtifact(art("art_1", "ca_1"));
    expect(
      (await db.listArtifactsByIds(["art_1", "zz"])).map((a) => a.id),
    ).toEqual(["art_1"]);
    expect(await db.listArtifactsByIds([])).toEqual([]);
  });

  it("artifacts: newest first, platform narrow, tags roundtrip", async () => {
    const db = await make();
    await db.insertApp(app("a1"));
    await db.insertArtifact(art("f1", "a1", 1));
    await db.insertArtifact({
      ...art("f2", "a1", 2),
      platform: "ios",
      tags: { version: "1.1.0", buildType: "release" },
    });
    await expect(db.insertArtifact(art("f1", "a1"))).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(db.insertArtifact(art("f9", "ghost"))).rejects.toMatchObject({
      code: "unavailable",
    });
    expect((await db.listArtifacts("a1")).map((a) => a.id)).toEqual([
      "f2",
      "f1",
    ]);
    expect(
      (await db.listArtifacts("a1", { platform: "ios" })).map((a) => a.id),
    ).toEqual(["f2"]);
    // `take` keeps the newest rows of the default order.
    expect(
      (await db.listArtifacts("a1", { take: 1 })).map((a) => a.id),
    ).toEqual(["f2"]);
    expect(await db.findArtifact("f2")).toMatchObject({
      tags: { version: "1.1.0", buildType: "release" },
      size: 10,
    });
    expect(await db.deleteArtifact("f1")).toBe(true);
    expect(await db.deleteArtifact("f1")).toBe(false);
  });

  it("finds an app's newest artifact in one query", async () => {
    const db = await make();
    await db.insertApp(app("ca_1"));
    expect(await db.findNewestArtifact("ca_1")).toBeUndefined();
    await db.insertArtifact(art("art_1", "ca_1", 10));
    await db.insertArtifact(art("art_2", "ca_1", 20));
    expect((await db.findNewestArtifact("ca_1"))?.id).toBe("art_2");
  });

  it("summarizeArtifacts: newest per app, distinct application and bundle ids, platform narrow", async () => {
    const db = await make();
    await db.insertApp(app("s1"));
    await db.insertApp(app("s2"));
    await db.insertApp(app("s3"));
    await db.insertArtifact({
      ...art("g1", "s1", 1),
      tags: { version: "1", application_id: "id.debug" },
    });
    await db.insertArtifact({
      ...art("g2", "s1", 2),
      tags: { version: "2", application_id: "id.release" },
    });
    await db.insertArtifact({ ...art("g3", "s1", 2), tags: { version: "2" } }); // same second, higher id
    await db.insertArtifact({
      ...art("g4", "s1", 3),
      platform: "ios",
      tags: { version: "3", application_id: "id.ios" },
    });
    await db.insertArtifact({ ...art("g5", "s2", 1), tags: {} });
    // Same second as g2/g3: ties break on the artifact id, ids are
    // case-sensitive, and an empty id is not an id.
    await db.insertArtifact({
      ...art("g0", "s1", 2),
      tags: { version: "2", application_id: "ID.RELEASE" },
    });
    await db.insertArtifact({
      ...art("g6", "s2", 2),
      tags: { version: "2", application_id: "" },
    });
    // A same-second tie breaks on the id of each application id's *newest*
    // artifact: `id.debug` newest is g1b (t=2, sorts below g2) although it
    // also shipped as g9 (older, greatest id) — so it lands after `id.release`.
    await db.insertArtifact({
      ...art("g9", "s1", 1),
      tags: { version: "1", application_id: "id.debug" },
    });
    await db.insertArtifact({
      ...art("g1b", "s1", 2),
      tags: { version: "2", application_id: "id.debug" },
    });
    // Bundle ids come from iOS rows only, distinct and case-sensitive,
    // ordered by each id's newest artifact (g4 at t=3 leads).
    await db.insertArtifact({
      ...art("b1", "s1", 1),
      platform: "ios",
      tags: { version: "1", bundle_id: "life.yyt.old" },
    });
    await db.insertArtifact({
      ...art("b2", "s1", 2),
      platform: "ios",
      tags: { version: "2", bundle_id: "life.yyt.app" },
    });
    await db.insertArtifact({
      ...art("b3", "s1", 1),
      platform: "ios",
      tags: { version: "1", bundle_id: "life.yyt.app" },
    });
    await db.insertArtifact({
      ...art("b4", "s1", 1),
      platform: "ios",
      tags: { version: "1", bundle_id: "LIFE.YYT.APP" },
    });
    await db.insertArtifact({
      ...art("b5", "s2", 0),
      tags: { version: "0", bundle_id: "android.stray" },
    });
    const byApp = async (filter?: { platform?: "android" | "ios" }) =>
      new Map(
        (await db.summarizeArtifacts(["s1", "s2", "s3"], filter)).map((s) => [
          s.appId,
          s,
        ]),
      );
    const all = await byApp();
    expect([...all.keys()].sort()).toEqual(["s1", "s2"]);
    expect(all.get("s1")?.latest.id).toBe("g4");
    expect(all.get("s1")?.applicationIds).toEqual([
      "id.ios",
      "id.release",
      "id.debug",
      "ID.RELEASE",
    ]);
    expect(all.get("s1")?.bundleIds).toEqual([
      "life.yyt.app",
      "LIFE.YYT.APP",
      "life.yyt.old",
    ]);
    expect(all.get("s2")).toMatchObject({
      latest: { id: "g6" },
      applicationIds: [],
      bundleIds: [],
    });
    const android = await byApp({ platform: "android" });
    expect(android.get("s1")?.latest.id).toBe("g3");
    expect(android.get("s1")?.applicationIds).toEqual([
      "id.release",
      "id.debug",
      "ID.RELEASE",
    ]);
    expect(android.get("s1")?.bundleIds).toEqual([]);
    const ios = await byApp({ platform: "ios" });
    expect(ios.get("s1")?.bundleIds).toEqual([
      "life.yyt.app",
      "LIFE.YYT.APP",
      "life.yyt.old",
    ]);
    expect(await db.summarizeArtifacts([])).toEqual([]);
  });

  it("newestArtifactsPerPlatform: one winner per (app, platform), newest first, platform narrow", async () => {
    const db = await make();
    await db.insertApp(app("p1"));
    await db.insertApp(app("p2"));
    await db.insertApp(app("p3"));
    await db.insertArtifact(art("q1", "p1", 1));
    await db.insertArtifact(art("q3", "p1", 3));
    await db.insertArtifact({ ...art("q2", "p1", 2), platform: "ios" });
    await db.insertArtifact({ ...art("q5", "p2", 5), platform: "ios" });
    // Same second as q3: the higher id wins, like `listArtifacts`.
    await db.insertArtifact(art("q4", "p1", 3));
    const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
    expect(
      ids(await db.newestArtifactsPerPlatform(["p1", "p2", "p3"])),
    ).toEqual(["q5", "q4", "q2"]);
    expect(
      ids(
        await db.newestArtifactsPerPlatform(["p1", "p2"], {
          platform: "android",
        }),
      ),
    ).toEqual(["q4"]);
    expect(await db.newestArtifactsPerPlatform([])).toEqual([]);
    expect(await db.newestArtifactsPerPlatform(["p3"])).toEqual([]);
  });

  it("newestArtifactsPerPlatform: a newer uninstallable build keeps the installable one", async () => {
    const db = await make();
    await db.insertApp(app("s1"));
    await db.insertApp(app("o1"));
    const ipa = (
      id: string,
      appId: string,
      at: number,
      distribution_method: string,
    ) => ({
      ...art(id, appId, at),
      platform: "ios" as const,
      url: `https://cdn.example/${id}.ipa`,
      tags: { version: "1.0.0", distribution_method },
    });
    const aab = (id: string, appId: string, at: number) => ({
      ...art(id, appId, at),
      url: `https://cdn.example/${id}.AAB`,
    });
    // An app whose IPA came after its APK: both platforms' winners.
    await db.insertArtifact(art("s-apk", "s1", 10));
    await db.insertArtifact(ipa("s-adhoc", "s1", 20, "ad-hoc"));
    // The App Store IPA after the ad-hoc one, an AAB after the APK.
    await db.insertArtifact(art("o-apk-old", "o1", 1));
    await db.insertArtifact(art("o-apk", "o1", 2));
    // A debug APK is never the published installable build.
    await db.insertArtifact({
      ...art("o-debug", "o1", 2),
      tags: { version: "1.0.0", build_type: "debug" },
    });
    await db.insertArtifact(aab("o-aab", "o1", 3));
    await db.insertArtifact(ipa("o-adhoc", "o1", 4, "ad-hoc"));
    await db.insertArtifact(ipa("o-store", "o1", 5, "app-store"));
    const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
    expect(ids(await db.newestArtifactsPerPlatform(["s1"]))).toEqual([
      "s-adhoc",
      "s-apk",
    ]);
    expect(ids(await db.newestArtifactsPerPlatform(["o1"]))).toEqual([
      "o-store",
      "o-adhoc",
      "o-aab",
      "o-apk",
    ]);
    expect(
      ids(
        await db.newestArtifactsPerPlatform(["o1", "s1"], {
          platform: "ios",
        }),
      ),
    ).toEqual(["s-adhoc", "o-store", "o-adhoc"]);
  });

  it("pending uploads: lifecycle and expiry sweep", async () => {
    const db = await make();
    await db.insertApp(app("a1"));
    await db.insertPendingUpload({
      id: "u1",
      appId: "a1",
      platform: "android",
      tags: { version: "1.0.0" },
      filename: "app.apk",
      createdAt: 1,
      expiresAt: 100,
    });
    await db.insertPendingUpload({
      id: "u2",
      appId: "a1",
      platform: "ios",
      filename: "app.ipa",
      createdAt: 1,
      expiresAt: 50,
    });
    await expect(
      db.insertPendingUpload({
        id: "u1",
        appId: "a1",
        platform: "android",
        filename: "x",
        createdAt: 1,
        expiresAt: 2,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await db.findPendingUpload("u1")).toMatchObject({
      status: "pending",
      tags: { version: "1.0.0" },
      objectKey: null,
    });
    expect(await db.findPendingUpload("u2")).toMatchObject({ tags: null });
    expect(await db.updatePendingUpload("u1", {})).toBe(false);
    expect(
      await db.updatePendingUpload("u1", {
        status: "completed",
        objectKey: "k",
        etag: "e",
        artifactId: "f1",
      }),
    ).toBe(true);
    expect(await db.findPendingUpload("u1")).toMatchObject({
      status: "completed",
      objectKey: "k",
      etag: "e",
      artifactId: "f1",
    });
    // boundary: expires_at <= now (u2 expires at exactly 50)
    expect(await db.deleteExpiredUploads(49)).toBe(0);
    expect(await db.deleteExpiredUploads(50)).toBe(1);
    expect(await db.findPendingUpload("u2")).toBeUndefined();
    // u1 is completed → kept even past expiry
    expect(await db.deleteExpiredUploads(200)).toBe(0);
    expect(await db.findPendingUpload("u1")).toBeDefined();
  });
}

describe("memory catalog db", () => {
  const logins = new Map<string, string>();
  catalogContract(
    () => {
      logins.clear();
      return createMemoryCatalogDb(undefined, {
        loginOf: (id) => logins.get(id) ?? `login-${id}`,
      });
    },
    {
      login: async (id, login) => {
        logins.set(id, login);
      },
    },
  );
  it("scopes the unique name to the team (`catalog_apps_team_name`)", async () => {
    const db = createMemoryCatalogDb();
    await db.insertApp(app("a1"));
    await db.insertApp({
      ...app("a2"),
      name: "A-A1",
      teamId: "team_2",
      projectId: "prj_2",
    });
    await expect(
      db.updateApp("a2", { name: "x" }, 2).then(() =>
        db.insertApp({
          ...app("a3"),
          name: "x",
          teamId: "team_2",
          projectId: "prj_2",
        }),
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await db.findAppByName("team_2", "x")).toMatchObject({ id: "a2" });
  });
  it("rejects an unknown member like a foreign key would", async () => {
    const db = createMemoryCatalogDb((id) => id === "m1");
    await expect(
      db.insertApp({ ...app("a1"), ownerId: "ghost" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    await db.insertApp(app("a1"));
    await expect(db.insertArtifact(art("f1", "ghost"))).rejects.toMatchObject({
      code: "unavailable",
    });
  });
});
