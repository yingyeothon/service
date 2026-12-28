import {
  AppError,
  nowSec,
  nullLogger,
  systemClock,
  type Clock,
  type Logger,
} from "@yyt/core";
import {
  checkDocBody,
  MAX_DOC_BODY_BYTES,
  type ConsoleDb,
  type KvStoreDb,
  type LeaderboardDb,
  type PushDb,
  type SocialDb,
  type StateDb,
  type StateDocRow,
} from "@yyt/console-db";
import {
  createHttpHandler,
  defineRoute,
  json,
  type AnyRoute,
  type HttpEvent,
  type HttpResult,
  type Identity,
  type RouteContext,
} from "@yyt/http";
import type { PushPool } from "@yyt/push";
import {
  callerFromIdentity,
  type Caller,
  type ChannelStore,
} from "./channels.js";
import { NO_STORE, checkOwnerId, etag, parseIfMatch, rawBody } from "./http.js";
import { createKvStoreRoutes } from "./kvstore.js";
import { createLeaderboardRoutes } from "./leaderboard.js";
import { createPushRoutes } from "./push.js";
import { createSocialRoutes } from "./social.js";
import type { KvCrypto } from "./kvstore-crypto.js";

/**
 * How many owners may hold a document in one channel. A hackathon channel with
 * more than this has either been handed to the world or is being filled by a
 * loop, and both want the same answer.
 */
export const MAX_DOCS_PER_CHANNEL = 10_000;

/**
 * A coarse outer guard so an absurd body is dropped before it is parsed. The
 * limit that matters is {@link MAX_DOC_BODY_BYTES} on the document itself,
 * checked after — it names the *document*, which is the number the caller can
 * act on, and it is measured on the bytes as sent, because those are the bytes
 * that get stored.
 */
const MAX_REQUEST_BYTES = MAX_DOC_BODY_BYTES * 2;

export interface StateAppOptions {
  state: StateDb;
  /** The kv collections served under `/kv/*` beside the doc routes. */
  kvstore: KvStoreDb;
  /** The leaderboards served under `/lb/*`, beside both. */
  leaderboards: LeaderboardDb;
  /** The profiles and relations served under `/social/*`, beside the other three. */
  social: SocialDb;
  /**
   * Device tokens and the targeted send under `/push/*`. The three travel
   * together: the token table, the push channel rows and the stage's pool of
   * Firebase projects (empty on a stage that has none: 503 on those routes).
   */
  push: {
    db: PushDb;
    channels: Pick<ConsoleDb, "findPushChannel">;
    pool: PushPool;
    /** Test seam; default `PUSH_SEND_BUDGET_MS`. */
    sendBudgetMs?: number;
    /** Test seam; default `PUSH_CLEANUP_BUDGET_MS`. */
    cleanupBudgetMs?: number;
  };
  channels: ChannelStore;
  /** `undefined` when the stage has no usable `KV_KEK`; only `/kv/*` suffers. */
  crypto?: KvCrypto;
  clock?: Clock;
  logger?: Logger;
  extraRoutes?: AnyRoute[];
}

/** Every document response is uncacheable: it is per-player state behind a bearer token. */
const DOC_HEADERS = NO_STORE;

/** The one path with no identity; the resolver skips it, so keep them in step. */
const TIME_PATH = "/time";

function docResult(row: StateDocRow): HttpResult {
  return {
    statusCode: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      etag: etag(row.version),
      ...DOC_HEADERS,
    },
    // The stored text verbatim: the platform never parses a document, and
    // re-encoding one would be interpreting it.
    body: row.body,
  };
}

/**
 * 409 carries the version that is actually stored, so a caller can re-read,
 * merge and retry without a second round trip to find out what it lost to.
 */
function conflictResult(current: StateDocRow | undefined): HttpResult {
  return json(
    {
      error: {
        code: "conflict",
        message: "version mismatch",
        details:
          current === undefined
            ? { current: null }
            : { current: current.version },
      },
    },
    {
      status: 409,
      headers: {
        ...DOC_HEADERS,
        ...(current ? { etag: etag(current.version) } : {}),
      },
    },
  );
}

export function createStateApp({
  state,
  kvstore,
  leaderboards,
  social,
  push,
  channels,
  crypto,
  clock = systemClock,
  logger = nullLogger,
  extraRoutes = [],
}: StateAppOptions): (event: HttpEvent) => Promise<HttpResult> {
  /** The resolved caller; `auth: true` has already refused a request without one. */
  function caller(ctx: Pick<RouteContext, "requireIdentity">): Caller {
    return callerFromIdentity(ctx.requireIdentity());
  }

  const ownerParam = (ctx: Pick<RouteContext, "params">): string =>
    checkOwnerId(ctx.params.ownerId ?? "");

  /** Writes are the server's alone; a player's token is never a writer. */
  function requireServer(c: Caller): void {
    if (c.kind !== "server")
      throw new AppError("forbidden", "a channel apiKey is required to write");
  }

  function requireIfMatch(ctx: Pick<RouteContext, "headers">): number {
    const raw = ctx.headers["if-match"];
    if (raw === undefined)
      // 428, not 400: the request is well-formed and the fix is a header, which
      // is exactly what "Precondition Required" says. There is no unconditional
      // write here — that is the failure this shape exists to prevent.
      throw new AppError("bad_request", "If-Match is required", {
        status: 428,
      });
    const version = parseIfMatch(raw);
    if (version === undefined)
      throw new AppError(
        "bad_request",
        raw.trim() === "*"
          ? "If-Match: * is not accepted; send the version you read"
          : "If-Match must be a version",
      );
    return version;
  }

  const routes: AnyRoute[] = [
    defineRoute({
      method: "GET",
      path: TIME_PATH,
      // No `auth`: the platform clock is the one thing here that belongs to
      // nobody. It reads no channel, touches no database and needs no KEK, so
      // it answers on a stage whose kv is 503 -- and clients should call it
      // *without* a token (see the identity resolver below).
      handler: () => {
        const at = clock.now();
        return json(
          { now: new Date(at).toISOString(), epochMs: at },
          { headers: NO_STORE },
        );
      },
    }),
    defineRoute({
      method: "GET",
      path: "/s/{ownerId}",
      auth: true,
      handler: async (ctx) => {
        const c = caller(ctx);
        const owner = ownerParam(ctx);
        // A player reads its own row and nothing else. 403 rather than 404 on
        // purpose: the caller is authenticated and the rule is worth stating,
        // and it reveals nothing — they already know their own id.
        if (c.kind === "owner" && c.ownerId !== owner)
          throw new AppError("forbidden", "not your document");
        const row = await state.findDoc(c.channelId, owner);
        if (!row) throw new AppError("not_found", "document not found");
        return docResult(row);
      },
    }),
    defineRoute({
      method: "PUT",
      path: "/s/{ownerId}",
      auth: true,
      handler: async (ctx) => {
        const c = caller(ctx);
        requireServer(c);
        const owner = ownerParam(ctx);
        const ifVersion = requireIfMatch(ctx);
        if (ctx.body === undefined)
          throw new AppError("bad_request", "a JSON document body is required");
        // The bytes as sent. `ctx.body` proves the request is JSON and nothing
        // more: re-encoding it would be *interpreting* the document, and
        // `JSON.stringify(JSON.parse(x))` is lossy — an integer past 2^53
        // (a snowflake id, a microsecond timestamp) comes back a different
        // number, duplicate keys collapse and integer-like keys reorder. The
        // platform promises to carry a game's schema opaquely, so it stores
        // exactly what it was given.
        const body = rawBody(ctx.event);
        checkDocBody(body);
        if (ifVersion === 0) {
          // Counted only on create; an update cannot grow the channel. The race
          // between count and insert can overshoot by the number of concurrent
          // creates, which is the right trade for not taking a lock on the hot
          // path of a shared 60-connection database.
          const docs = await state.countDocs(c.channelId);
          // At the cap, tell the two 409s apart before answering: an owner who
          // already *has* a document is looking at a version conflict, and
          // "this channel is full" would send them to the wrong fix. The extra
          // read only ever happens at the cap.
          if (docs >= MAX_DOCS_PER_CHANNEL) {
            const existing = await state.findDoc(c.channelId, owner);
            if (existing) return conflictResult(existing);
            throw new AppError(
              "conflict",
              `channel already holds ${MAX_DOCS_PER_CHANNEL} documents`,
            );
          }
        }
        const r = await state.putDoc({
          channelId: c.channelId,
          ownerId: owner,
          body,
          ifVersion,
          at: nowSec(clock),
        });
        if (!r.ok) return conflictResult(r.current);
        return {
          // 201 when the row is new, 204 when it moved: the body is what the
          // caller just sent, so echoing it back would only cost bandwidth.
          statusCode: ifVersion === 0 ? 201 : 204,
          headers: { etag: etag(r.version), ...DOC_HEADERS },
          body: "",
        };
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/s/{ownerId}",
      auth: true,
      handler: async (ctx) => {
        const c = caller(ctx);
        requireServer(c);
        const owner = ownerParam(ctx);
        const raw = ctx.headers["if-match"];
        // Optional here, unlike `PUT`: a delete does not merge with a
        // concurrent write, it ends the row, and an operator clearing a
        // corrupted document has no version worth quoting.
        const ifVersion = raw === undefined ? undefined : requireIfMatch(ctx);
        const r = await state.deleteDoc(c.channelId, owner, ifVersion);
        if (r === "missing")
          throw new AppError("not_found", "document not found");
        if (r === "conflict")
          return conflictResult(await state.findDoc(c.channelId, owner));
        return { statusCode: 204, headers: DOC_HEADERS, body: "" };
      },
    }),
  ];

  return createHttpHandler({
    routes: [
      ...routes,
      ...createKvStoreRoutes({ kvstore, crypto, clock, logger }),
      ...createLeaderboardRoutes({ leaderboards, clock, logger }),
      ...createSocialRoutes({ social, clock, logger }),
      ...createPushRoutes({
        push: push.db,
        channels: push.channels,
        pool: push.pool,
        sendBudgetMs: push.sendBudgetMs,
        cleanupBudgetMs: push.cleanupBudgetMs,
        clock,
        logger,
      }),
      ...extraRoutes,
    ],
    maxBodyBytes: MAX_REQUEST_BYTES,
    // A game client is a browser on the participant's own origin, so there is
    // no list of origins to allow — and none is needed: the credential is an
    // explicit `Authorization` header, never an ambient cookie, so `*` grants
    // nothing a caller could not already do with `curl`. `if-match` has to be
    // allowed or no browser can write, and **`etag` has to be exposed** or no
    // browser can read the version it is then required to send back.
    cors: {
      origins: ["*"],
      headers: [
        "content-type",
        "authorization",
        "if-match",
        // A kv create-only write is `If-None-Match: *`, and a browser cannot
        // send a header the preflight did not allow.
        "if-none-match",
      ],
      // `x-kv-expires-at` for the same reason as `etag`: a client that cannot
      // read when its entry dies has to guess.
      // `x-kv-from`/`x-kv-at` are the mail stamp (`docs/decisions.md` #6);
      // unexposed, a browser client could not read who sent it what.
      exposeHeaders: ["etag", "x-kv-expires-at", "x-kv-from", "x-kv-at"],
    },
    identity: async ({ bearer, event }): Promise<Identity | undefined> => {
      if (!bearer) return undefined;
      // The clock is the one route with nothing to authorize, and the resolver
      // runs before a route's `auth` is consulted -- so without this line a
      // client that attaches its bearer to every request would pay a MySQL
      // SELECT per `GET /time`, on a host whose connection budget is the
      // reason this stack exists at all (`rules/data.md`).
      // `compilePath` matches a trailing slash too (`^/time/?$`), so the skip
      // has to normalise the same way or `GET /time/` -- what a client library
      // that joins a base URL produces -- pays the SELECT this exists to save.
      if (event.rawPath.replace(/\/+$/, "") === TIME_PATH) return undefined;
      const c = await channels.resolve(bearer);
      if (!c) return undefined;
      // The channel is the tenant and it lives only in the bearer — never in
      // the path — so without this line "team X cannot save" is unanswerable
      // from the logs. The owner is deliberately not logged: it is per-player.
      logger.debug("caller", { channelId: c.channelId, kind: c.kind });
      // Here and not in the routes, so a route added later is covered: a guest
      // id costs nothing to make, and what a write leaves is durable.
      if (c.guest === true && event.requestContext.http.method !== "GET")
        throw new AppError("forbidden", "a guest may only read", {
          details: { reason: "guest_read_only" },
        });
      // `subject` is the channel, not the person: every route is scoped by it,
      // and a player's identity is the separate `ownerId` below.
      return {
        kind: c.kind,
        subject: c.channelId,
        ownerId: c.ownerId,
        guest: c.guest,
        // Carried through `Identity` because `caller()` rebuilds the `Caller`
        // from it; a second `SELECT` for the project would double the cost of
        // every kv request.
        projectId: c.projectId,
      };
    },
    logger,
  });
}
