import { decodeJwt } from "jose";
import { describe, expect, it } from "vitest";
import { createJsonLogger, sha256Hex } from "@yyt/core";
import type { HttpEvent } from "@yyt/http";
import { deriveUserId, verifyChannelToken } from "@yyt/jwt";
import { createMemoryKv } from "@yyt/redis";
import {
  addressKey,
  createGuestApp,
  GUEST_IP_LIMIT,
  GUEST_IP_WINDOW_SEC,
} from "../src/guest.js";
import type { ChannelStore } from "../src/channels.js";
import {
  channel,
  ev,
  fakeClock,
  harness,
  memoryStore,
  NOW_SEC,
  parse,
  SECRET,
} from "./helpers.js";

const CH = "ch_test";
const SALT = "5a".repeat(32);
/** 32 bytes as base64url; any 43 characters of the alphabet are accepted. */
const GUEST = "Q".repeat(42) + "A";
const OTHER_GUEST = "R".repeat(42) + "A";

const open = (over: Parameters<typeof channel>[0] = {}) =>
  channel({
    ...over,
    config: { guest: true, ...over.config },
    secret: { secret: SECRET, userSalt: SALT, providers: {} },
  });

function setup(
  channels = [open()],
  kvOver?: ReturnType<typeof createMemoryKv>,
) {
  const clock = fakeClock();
  const kv = kvOver ?? createMemoryKv({ clock });
  const inner = memoryStore(...channels);
  let selects = 0;
  const store: ChannelStore = {
    get: (id) => {
      selects += 1;
      return inner.get(id);
    },
  };
  const lines: string[] = [];
  const push = (l: string) => void lines.push(l);
  const app = createGuestApp({
    channels: store,
    kv,
    clock,
    logger: createJsonLogger({
      debug: push,
      info: push,
      warn: push,
      error: push,
      log: push,
    } as never),
  });
  return { app, kv, clock, lines, selects: () => selects };
}

const signIn = (
  body: unknown = { guestSecret: GUEST },
  o: { ch?: string; ip?: string; headers?: Record<string, string> } = {},
): HttpEvent => {
  const e = ev("POST", `/c/${o.ch ?? CH}/guest`, { body, headers: o.headers });
  if (o.ip) e.requestContext.http.sourceIp = o.ip;
  return e;
};

describe("POST /c/{ch}/guest", () => {
  it("issues a guest token that verifies like any channel token", async () => {
    const h = setup();
    const r = await h.app(signIn());
    expect(r.statusCode, r.body).toBe(200);
    const body = parse<{ jwt: string; userId: string; exp: number }>(r);
    expect(Object.keys(body).sort()).toEqual(["exp", "jwt", "userId"]);
    expect(body.exp).toBe(NOW_SEC + 3600);
    expect(body.userId).toBe(deriveUserId(SALT, CH, "guest", sha256Hex(GUEST)));
    expect(decodeJwt(body.jwt)).toMatchObject({
      sub: body.userId,
      guest: true,
    });
    expect(
      await verifyChannelToken(body.jwt, {
        secret: SECRET,
        channelId: CH,
        audience: "game-a",
        clock: h.clock,
      }),
    ).toMatchObject({ userId: body.userId, guest: true });
  });

  it("the same secret is the same player for ever, another secret or channel is not", async () => {
    const h = setup([open(), open({ id: "ch_two" })]);
    const id = async (secret: string, ch = CH) =>
      parse<{ userId: string }>(
        await h.app(signIn({ guestSecret: secret }, { ch })),
      ).userId;
    const first = await id(GUEST);
    h.clock.tick(40 * 86400_000);
    // The channels expired meanwhile; the id is what matters, so use fresh rows.
    const later = setup([open(), open({ id: "ch_two" })]);
    expect(parse<{ userId: string }>(await later.app(signIn())).userId).toBe(
      first,
    );
    const h2 = setup([open(), open({ id: "ch_two" })]);
    const id2 = async (secret: string, ch = CH) =>
      parse<{ userId: string }>(
        await h2.app(signIn({ guestSecret: secret }, { ch })),
      ).userId;
    expect(await id2(OTHER_GUEST)).not.toBe(first);
    expect(await id2(GUEST, "ch_two")).not.toBe(first);
  });

  it("refuses a channel that did not opt in", async () => {
    for (const guest of [undefined, false]) {
      const h = setup([channel({ config: { guest } })]);
      const r = await h.app(signIn());
      expect(r.statusCode).toBe(403);
      expect(parse(r).error).toMatchObject({
        code: "forbidden",
        details: { reason: "guest_disabled" },
      });
    }
  });

  it("404 for an unknown channel, 410 for an expired or disabled one", async () => {
    const h = setup([
      open({ id: "ch_old", expiresAt: NOW_SEC - 1 }),
      open({ id: "ch_off", disabledAt: NOW_SEC - 5 }),
    ]);
    const status = async (ch: string) =>
      (await h.app(signIn(undefined, { ch }))).statusCode;
    expect(await status("ch_none")).toBe(404);
    expect(await status("ch_old")).toBe(410);
    expect(await status("ch_off")).toBe(410);
  });

  it("refuses a malformed secret before counting or reading anything", async () => {
    const h = setup();
    for (const body of [
      {},
      { guestSecret: "" },
      { guestSecret: GUEST.slice(1) },
      { guestSecret: `${GUEST}A` },
      { guestSecret: `${GUEST.slice(1)}=` },
      { guestSecret: `${GUEST.slice(1)}+` },
      { guestSecret: `${GUEST}\n` },
      { guestSecret: 43 },
      { guestSecret: GUEST, provider: "github" },
    ]) {
      const r = await h.app(signIn(body));
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
      expect(parse<{ error: { code: string } }>(r).error.code).toBe(
        "bad_request",
      );
    }
    expect(h.selects()).toBe(0);
    expect(await h.kv.ttl(addressKey("127.0.0.1", h.clock.now()))).toBe(-2);
  });

  it("never writes the secret or the address to a log, an error or a key", async () => {
    const h = setup([channel()]);
    const ok = setup();
    const refused = await h.app(signIn());
    const malformed = await h.app(signIn({ guestSecret: `${GUEST}!` }));
    await ok.app(signIn());
    for (let i = 0; i <= GUEST_IP_LIMIT; i++) await ok.app(signIn());
    const text = [
      ...h.lines,
      ...ok.lines,
      refused.body,
      malformed.body,
      addressKey("203.0.113.7", 0),
    ].join("\n");
    expect(ok.lines.join("\n")).toContain("token issued");
    for (const s of [GUEST, sha256Hex(GUEST), "127.0.0.1", "203.0.113.7"])
      expect(text).not.toContain(s);
  });
});

describe("address limit", () => {
  const spend = async (
    h: ReturnType<typeof setup>,
    n: number,
    o: Parameters<typeof signIn>[1] = {},
  ) => {
    let last = 0;
    for (let i = 0; i < n; i++)
      last = (await h.app(signIn(undefined, o))).statusCode!;
    return last;
  };

  it("answers 429 past the limit without a SELECT, whatever headers say", async () => {
    const h = setup();
    expect(await spend(h, GUEST_IP_LIMIT)).toBe(200);
    const before = h.selects();
    const r = await h.app(
      signIn(undefined, {
        headers: {
          "x-forwarded-for": "9.9.9.9",
          "x-real-ip": "9.9.9.9",
          forwarded: "for=9.9.9.9",
          origin: "https://game.example",
        },
      }),
    );
    expect(r.statusCode).toBe(429);
    expect(parse(r).error).toMatchObject({ code: "rate_limited" });
    // Our own refusal is readable by a browser build.
    expect(r.headers!["access-control-allow-origin"]).toBe(
      "https://game.example",
    );
    expect(h.selects()).toBe(before);
    // Another address is unaffected, and a new channel does not reset it.
    expect(await spend(h, 1, { ip: "198.51.100.1" })).toBe(200);
    expect(await spend(h, 1, { ch: "ch_other" })).toBe(429);
  });

  it("a client that keeps retrying is let in at the next window", async () => {
    const h = setup();
    await spend(h, GUEST_IP_LIMIT);
    // Retrying must not push the end of the window away.
    for (let i = 0; i < 9; i++) {
      h.clock.tick((GUEST_IP_WINDOW_SEC / 10) * 1000);
      await spend(h, 1);
    }
    h.clock.tick((GUEST_IP_WINDOW_SEC / 10) * 1000);
    expect(await spend(h, 1)).toBe(200);
  });

  it("the counter expires", async () => {
    const h = setup();
    await spend(h, 1);
    const ttl = await h.kv.ttl(addressKey("127.0.0.1", h.clock.now()));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(GUEST_IP_WINDOW_SEC);
  });

  it("counts an IPv6 client by its /64", () => {
    const k = (ip: string) => addressKey(ip, 0);
    expect(k("2001:db8:1:2::1")).toBe(k("2001:0db8:1:2:ffff:ffff:ffff:ffff"));
    expect(k("2001:db8:1:2::1")).not.toBe(k("2001:db8:1:3::1"));
    expect(k("2001:db8::1")).toBe(k("2001:db8:0:0:9::1"));
    expect(k("::1")).toBe(k("::2"));
    expect(k("::ffff:203.0.113.7")).toBe(k("203.0.113.7"));
    expect(k("203.0.113.7")).not.toBe(k("203.0.113.8"));
  });

  it("issues nothing while Redis is down", async () => {
    const down = {
      ...createMemoryKv(),
      eval: () => Promise.reject(new Error("ECONNREFUSED")),
    };
    const h = setup([open()], down);
    const r = await h.app(signIn());
    expect(r.statusCode).toBe(503);
    expect(h.selects()).toBe(0);
  });
});

describe("the api function beside it", () => {
  it("does not serve the route: only the throttled function may", async () => {
    const h = await harness({}, [open()]);
    for (const path of [`/c/${CH}/guest`, `/c/${CH}/guest/`])
      expect(
        (await h.app(ev("POST", path, { body: { guestSecret: GUEST } })))
          .statusCode,
      ).toBe(404);
    // The preflight reaches `api`: the explicit route is POST only.
    const pre = await h.app(
      ev("OPTIONS", `/c/${CH}/guest`, {
        headers: { origin: "https://game.example" },
      }),
    );
    expect(pre.statusCode).toBe(204);
    expect(pre.headers!["access-control-allow-origin"]).toBe(
      "https://game.example",
    );
    expect(pre.headers!["access-control-allow-headers"]).toContain(
      "content-type",
    );
  });

  it("the guest function serves nothing else", async () => {
    const h = setup();
    for (const [m, p] of [
      ["GET", `/c/${CH}/verify`],
      ["GET", `/c/${CH}/.well-known/config`],
      ["POST", `/c/${CH}/token`],
    ] as const)
      expect((await h.app(ev(m, p, { body: {} }))).statusCode).toBe(404);
  });

  it("announces guest beside providers, never inside", async () => {
    const h = await harness({}, [open(), channel({ id: "ch_off" })]);
    const cfg = async (ch: string) =>
      parse<{ guest: boolean; providers: string[] }>(
        await h.app(ev("GET", `/c/${ch}/.well-known/config`)),
      );
    expect(await cfg(CH)).toMatchObject({
      guest: true,
      providers: ["github", "google"],
    });
    expect((await cfg("ch_off")).guest).toBe(false);
  });

  it("verify says whose token it is", async () => {
    const api = await harness({}, [open()]);
    const g = parse<{ jwt: string; userId: string; exp: number }>(
      await setup().app(signIn()),
    );
    const r = await api.app(
      ev("GET", `/c/${CH}/verify`, {
        headers: { authorization: `Bearer ${g.jwt}` },
      }),
    );
    expect(parse(r)).toEqual({
      userId: g.userId,
      exp: g.exp,
      channelId: CH,
      guest: true,
    });
  });
});
