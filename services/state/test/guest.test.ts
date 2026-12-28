import type { AnyRoute } from "@yyt/http";
import { describe, expect, it } from "vitest";
import { createKvStoreRoutes } from "../src/kvstore.js";
import { createLeaderboardRoutes } from "../src/leaderboard.js";
import { createPushRoutes } from "../src/push.js";
import { createSocialRoutes } from "../src/social.js";
import {
  API_KEY,
  bodyOf,
  build,
  call,
  jwt,
  OWNER,
  type Harness,
} from "./helpers.js";

/** Every route the stack serves with a credential, as `[method, path]`. */
function everyRoute(h: Harness): { method: string; path: string }[] {
  const families: AnyRoute[] = [
    ...createKvStoreRoutes({ kvstore: h.kvstore, crypto: h.crypto }),
    ...createLeaderboardRoutes({ leaderboards: h.leaderboards }),
    ...createSocialRoutes({ social: h.social }),
    ...createPushRoutes({ push: h.push, channels: h.db, pool: h.fcm.pool }),
  ];
  return [
    { method: "GET", path: "/s/{ownerId}" },
    { method: "PUT", path: "/s/{ownerId}" },
    { method: "DELETE", path: "/s/{ownerId}" },
    ...families.map(({ method, path }) => ({ method, path })),
  ].map(({ method, path }) => ({
    method,
    path: path.replace(/\{(\w+)\}/g, (_, k: string) =>
      k === "ownerId" ? OWNER : "x1",
    ),
  }));
}

const reasonOf = (body: unknown) =>
  (body as { error?: { details?: { reason?: string } } } | undefined)?.error
    ?.details?.reason;

describe("a guest reads and never writes", () => {
  it("refuses every route that is not a GET, and only for a guest", async () => {
    const h = await build();
    const guest = await jwt(OWNER, { guest: true });
    const player = await jwt(OWNER);
    const routes = everyRoute(h);
    const writes = routes.filter((r) => r.method !== "GET");
    // A guard on the guard: the table really holds all five families.
    for (const head of ["/s/", "/kv/", "/lb/", "/social/", "/push/"])
      expect(
        writes.some((r) => r.path.startsWith(head)),
        head,
      ).toBe(true);
    for (const r of writes) {
      const at = `${r.method} ${r.path}`;
      const refused = await call(h, { ...r, bearer: guest, body: {} });
      expect(refused.statusCode, at).toBe(403);
      expect(reasonOf(bodyOf(refused)), at).toBe("guest_read_only");
      for (const bearer of [player, API_KEY])
        expect(
          reasonOf(bodyOf(await call(h, { ...r, bearer, body: {} }))),
          at,
        ).not.toBe("guest_read_only");
    }
    for (const r of routes.filter((x) => x.method === "GET"))
      expect(
        reasonOf(bodyOf(await call(h, { ...r, bearer: guest }))),
        r.path,
      ).not.toBe("guest_read_only");
  });

  it("a guest reads its own document, and nobody else's", async () => {
    const h = await build();
    const guest = await jwt(OWNER, { guest: true });
    const get = (owner: string) =>
      call(h, { method: "GET", path: `/s/${owner}`, bearer: guest });
    expect((await get(OWNER)).statusCode).toBe(404);
    await call(h, {
      method: "PUT",
      path: `/s/${OWNER}`,
      bearer: API_KEY,
      ifMatch: "0",
      body: { hp: 1 },
    });
    const r = await get(OWNER);
    expect(r.statusCode).toBe(200);
    expect(bodyOf(r)).toEqual({ hp: 1 });
    expect((await get("f".repeat(32))).statusCode).toBe(403);
  });
});
