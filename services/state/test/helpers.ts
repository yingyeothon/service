import {
  createMemoryConsoleDb,
  createMemoryKvStoreDb,
  createMemoryLeaderboardDb,
  createMemoryPushDb,
  createMemorySocialDb,
  createMemoryStateDb,
  type KvStoreDb,
  type LeaderboardDb,
  type PushDb,
  type SocialDb,
  type StateDb,
} from "@yyt/console-db";
import type { Logger } from "@yyt/core";
import type { HttpEvent, HttpResult } from "@yyt/http";
import { createFakeGoogle, createFakePushPool } from "@yyt/push";
import { fakeClock, jwt as jwtOf, NOW_MS, seedAuthChannel } from "@yyt/testing";
import { createStateApp } from "../src/app.js";
import { createChannelStore } from "../src/channels.js";
import { createKvCrypto, type KvCrypto } from "../src/kvstore-crypto.js";

export { fakeClock, NOW_MS, NOW_SEC, SECRET } from "@yyt/testing";
export const CHANNEL = "auth_a";
export const OTHER_CHANNEL = "auth_b";
export const AUDIENCE = "game-a";
/** Shaped like `newDocKey` output; the fixed random tail keeps failures readable. */
export const API_KEY = `yds.${CHANNEL}.${"a".repeat(64)}`;
export const OTHER_KEY = `yds.${OTHER_CHANNEL}.${"b".repeat(64)}`;
export const OWNER = "0123456789abcdef0123456789abcdef";
export const OTHER_OWNER = "fedcba9876543210fedcba9876543210";
export const PROJECT = "prj_1";
/** A fixed test KEK: 32 bytes of hex, the shape `openssl rand -hex 32` gives. */
export const KEK = "1f".repeat(32);

/** Collects every log line so a test can assert what an operator would see. */
export function recordingLogger(): Logger & {
  lines: { level: string; message: string; meta?: Record<string, unknown> }[];
} {
  const lines: {
    level: string;
    message: string;
    meta?: Record<string, unknown>;
  }[] = [];
  const at =
    (level: string) => (message: string, meta?: Record<string, unknown>) => {
      lines.push({ level, message, meta });
    };
  return {
    lines,
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
  };
}

export type Harness = Awaited<ReturnType<typeof build>>;

export async function build(
  over: {
    state?: StateDb;
    kvstore?: KvStoreDb;
    leaderboards?: LeaderboardDb;
    social?: SocialDb;
    push?: PushDb;
    /** Firebase projects in the stage's pool; 0 is a stage without push. */
    pushSlots?: number;
    pushSendBudgetMs?: number;
    pushCleanupBudgetMs?: number;
    keyless?: boolean;
    /** Every auth channel reads back with `projectId: null`, like a row from before `6_org_project`. */
    projectless?: boolean;
    /** `false` builds the app as a stage whose `KV_KEK` never validated. */
    crypto?: KvCrypto | false;
    logger?: Logger;
  } = {},
) {
  const clock = fakeClock();
  const db = createMemoryConsoleDb();
  // Both channels are named by their id here, and carry the doc key.
  await seedAuthChannel(db, {
    id: CHANNEL,
    name: CHANNEL,
    ...(over.keyless ? {} : { apiKey: API_KEY }),
  });
  await seedAuthChannel(db, {
    id: OTHER_CHANNEL,
    name: OTHER_CHANNEL,
    apiKey: OTHER_KEY,
  });
  const state = over.state ?? createMemoryStateDb();
  const kvstore = over.kvstore ?? createMemoryKvStoreDb();
  const leaderboards = over.leaderboards ?? createMemoryLeaderboardDb();
  const social = over.social ?? createMemorySocialDb();
  const push = over.push ?? createMemoryPushDb();
  // One clock for the app and the fake: the pool's retries advance it, which
  // is how a send runs out of budget in a test.
  const fcm = createFakePushPool({
    slots: over.pushSlots ?? 1,
    google: createFakeGoogle({ clock }),
    logger: over.logger,
  });
  const crypto =
    over.crypto === false ? undefined : (over.crypto ?? createKvCrypto(KEK));
  const app = createStateApp({
    state,
    kvstore,
    leaderboards,
    social,
    push: {
      db: push,
      channels: db,
      pool: fcm.pool,
      sendBudgetMs: over.pushSendBudgetMs,
      cleanupBudgetMs: over.pushCleanupBudgetMs,
    },
    channels: createChannelStore({
      db: over.projectless
        ? {
            ...db,
            findAuthChannel: async (id) => {
              const ch = await db.findAuthChannel(id);
              return ch && { ...ch, projectId: null };
            },
          }
        : db,
      clock,
    }),
    crypto,
    clock,
    logger: over.logger,
  });
  return {
    clock,
    db,
    state,
    kvstore,
    leaderboards,
    social,
    push,
    fcm,
    crypto,
    app,
  };
}

export const jwt = (
  userId: string,
  over: {
    channelId?: string;
    secret?: string;
    audience?: string;
    guest?: boolean;
  } = {},
) => jwtOf(userId, over);

export interface Req {
  method: string;
  path: string;
  bearer?: string;
  origin?: string;
  ifMatch?: string;
  ifNoneMatch?: string;
  query?: Record<string, string>;
  body?: unknown;
  /** Raw body, for the malformed-JSON and oversize cases. */
  rawBody?: string;
}

export function event({
  method,
  path,
  bearer,
  origin,
  ifMatch,
  ifNoneMatch,
  query,
  body,
  rawBody,
}: Req): HttpEvent {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: new URLSearchParams(query ?? {}).toString(),
    queryStringParameters: query,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(origin ? { origin } : {}),
      ...(ifMatch !== undefined ? { "If-Match": ifMatch } : {}),
      ...(ifNoneMatch !== undefined ? { "If-None-Match": ifNoneMatch } : {}),
      ...(body !== undefined || rawBody !== undefined
        ? { "content-type": "application/json" }
        : {}),
    },
    requestContext: {
      accountId: "1",
      apiId: "api",
      domainName: "doc-test.yyt.life",
      domainPrefix: "doc-test",
      http: {
        method,
        path,
        protocol: "HTTP/1.1",
        sourceIp: "127.0.0.1",
        userAgent: "test",
      },
      requestId: "r1",
      routeKey: "$default",
      stage: "test",
      time: "now",
      timeEpoch: NOW_MS,
    },
    body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
    isBase64Encoded: false,
  };
}

export const call = (h: Harness, req: Req): Promise<HttpResult> =>
  h.app(event(req));

/** `"3"` → `3`; `undefined` when the response carried no ETag. */
export function version(r: HttpResult): number | undefined {
  const raw = (r.headers?.etag ?? r.headers?.ETag) as string | undefined;
  return raw === undefined ? undefined : Number(raw.replace(/"/g, ""));
}

export const bodyOf = (r: HttpResult): unknown =>
  r.body === undefined || r.body === "" ? undefined : JSON.parse(r.body);
