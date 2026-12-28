import { AppError, randomHex, type ChannelKind } from "@yyt/core";
import {
  channelStatus,
  PUSH_BUNDLE_ID,
  PUSH_BUNDLE_ID_MAX,
  PUSH_PACKAGE_NAME,
  PUSH_PACKAGE_NAME_MAX,
  PUSH_SENDERS,
  type AuthChannelConfig,
  type AuthChannelSecret,
  type ChannelRow,
  MATCH_NOTIFY_BODY_MAX,
  MATCH_NOTIFY_STATES,
  MATCH_NOTIFY_TITLE_MAX,
  type MatchChannelConfig,
  type MatchNotificationText,
  type PushChannelConfig,
  type PushChannelSecret,
} from "@yyt/console-db";
import {
  parseServiceAccount,
  SERVICE_ACCOUNT_MAX_CHARS,
  ServiceAccountError,
} from "@yyt/push";
import { z } from "zod";
import { pushTopicOf } from "./push-send.js";

/** Public base URLs of the sibling stacks, used to render callback/ws URLs. */
export interface ServiceUrls {
  auth: string;
  topic: string;
  /**
   * Base of the state service (`https://doc…`), which serves the **doc**
   * storage shape. Empty until that stack is deployed on this stage — the auth
   * channel view then omits `docUrl` rather than handing out a host that does
   * not resolve, exactly as `gatewayWs` does below.
   */
  doc: string;
  /** WebSocket host of the topic stack (`wss://topic-ws…`); API Gateway cannot share one domain between HTTP and WebSocket APIs. */
  topicWs: string;
  match: string;
  /**
   * HTTP base of the match stack (`https://match-api…`), which serves the
   * deferred mode's tickets; API Gateway cannot share the WebSocket host.
   * Empty/absent = a deferred channel's view omits `apiBase`.
   */
  matchApi?: string;
  /**
   * WebSocket base of the self-hosted realtime gateway (`wss://gw…`), which
   * serves `lobby` and `q`. **Empty until the gateway is actually deployed** —
   * `channelView` then omits `wsUrl` entirely rather than handing out a
   * copyable URL for a host that does not resolve.
   */
  gatewayWs: string;
}

export const CHANNEL_TTL_SEC = 7 * 86400;
export const CHANNEL_EXTEND_SEC = 7 * 86400;
export const CHANNEL_MAX_AHEAD_SEC = 28 * 86400;
export const CHANNEL_DELETE_GRACE_SEC = 30 * 86400;
/** Soft-deleted rows are purged (and their names freed) this long after deletion. */
export const CHANNEL_PURGE_SEC = 30 * 86400;

const ID = /^[a-z0-9_-]{3,40}$/;
/**
 * Free text, but never id-shaped: channel names are unique within the team and
 * the CLI resolves a `{prefix}_…` argument as an id, so a name in that shape
 * could never be addressed (`docs/decisions.md` *Teams and projects*).
 *
 * Kept in step with `team.ts`'s copy and `cli/internal/cmd/context.go`'s
 * `idLike` — this one was missing `st|sd`, so a channel could be named
 * `st_foo` and the CLI would then read that name as a site id. The event and
 * show prefixes are absent from all three on purpose: those are addressed by
 * id only, and adding them would retroactively forbid existing names.
 *
 * `lb` (2026-09-10) is the one addition that **was** retroactive: it forbids a
 * name already stored as `lb_…` on any resource, which is why it went in as
 * its own commit after both stages were checked for such names
 * (`local/owner-checklist.md`). A stored name is not re-validated, so an
 * existing one would keep working everywhere except `yyt`, which would read it
 * as a board id.
 *
 * `push` (2026-10-06) went in the same way, with the `push` channel kind:
 * both stages were checked that day and no stored name starts with `push_`.
 *
 * `trc` (2026-11-08, tracer resources) the same way: prod had no `trc_` name;
 * dev's only ones were soft-deleted tracer rows, renamed to their id.
 */
const ID_LIKE =
  /^(team|prj|ver|iss|dsc|cmt|lnk|ca|ab|art|af|st|sd|kv|lb|auth|topic|match|lobby|q|push|m|tok|dbg|up|trc)_/i;
const name = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((s) => !ID_LIKE.test(s), "channel name must not look like an id");
const oauthApp = z
  .object({
    clientId: z.string().min(1).max(200),
    clientSecret: z.string().min(1).max(500),
  })
  .strict();
const oauthAppPatch = z
  .object({
    clientId: z.string().min(1).max(200),
    /** Omitted on PATCH = keep the stored secret. */
    clientSecret: z.string().min(1).max(500).optional(),
  })
  .strict();

/**
 * An allowlist entry is an absolute https URL (http only for localhost) without
 * fragment or credentials; stored normalized so auth's origin+path-boundary
 * comparison has a clean value.
 */
export function normalizeAllowlistEntry(entry: string): string {
  // eslint-disable-next-line no-control-regex -- rejecting control chars is the point
  if (/[\x00-\x20\x7f]/.test(entry))
    throw new AppError("bad_request", "redirectAllowlist: control characters");
  let u: URL;
  try {
    u = new URL(entry);
  } catch {
    throw new AppError("bad_request", "redirectAllowlist: not an absolute URL");
  }
  const localhost =
    u.hostname === "localhost" ||
    u.hostname === "127.0.0.1" ||
    u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && localhost))
    throw new AppError("bad_request", "redirectAllowlist: must use https");
  if (u.hash || u.username || u.password)
    throw new AppError(
      "bad_request",
      "redirectAllowlist: no fragment or credentials",
    );
  return u.href;
}

const authConfigIn = z
  .object({
    audience: z.string().min(1).max(200),
    tokenTtlSec: z
      .number()
      .int()
      .positive()
      .max(30 * 86400)
      .default(86400),
    redirectAllowlist: z.array(z.string().max(2048)).max(20).default([]),
    providers: z
      .object({ github: oauthApp.optional(), google: oauthApp.optional() })
      .strict()
      .default({}),
    guest: z.boolean().default(false),
  })
  .strict();
const authConfigPatch = z
  .object({
    audience: z.string().min(1).max(200).optional(),
    tokenTtlSec: z
      .number()
      .int()
      .positive()
      .max(30 * 86400)
      .optional(),
    redirectAllowlist: z.array(z.string().max(2048)).max(20).optional(),
    providers: z
      .object({
        /** `null` removes the provider. */
        github: oauthAppPatch.nullable().optional(),
        google: oauthAppPatch.nullable().optional(),
      })
      .strict()
      .optional(),
    /** Omitted on PATCH = keep the stored value. */
    guest: z.boolean().optional(),
  })
  .strict();

/** The scheme `services/match/src/dispatch.ts` will actually fetch. */
function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

export const MATCH_MODES = ["live", "deferred"] as const;
export type MatchMode = (typeof MATCH_MODES)[number];
/**
 * `[min, max, default]` per mode. Live keeps its 5–600 s wait. Deferred
 * (`docs/decisions.md` *Match: deferred mode*): wait 10 minutes by default and
 * 2 hours at most, accept window 30–600 s; its lower wait bound and the
 * `resultTtlSec` range are implementation choices (the 1-minute schedule makes
 * anything under a minute meaningless; an hour bounds what a result holds in
 * Redis).
 */
export const MATCH_BOUNDS = {
  live: { waitTimeoutSec: [5, 600, 60] },
  deferred: {
    waitTimeoutSec: [30, 7200, 600],
    acceptTimeoutSec: [30, 600, 120],
    resultTtlSec: [60, 3600, 600],
  },
} as const;
const DEFERRED_ONLY = [
  "acceptTimeoutSec",
  "resultTtlSec",
  "pushChannelId",
  "notification",
] as const;

/**
 * Notification text of one deferred state (`docs/decisions.md` *Push
 * notifications* #11h): a title, and a body that may be left out. Trimmed;
 * control characters are refused, since the text reaches a lock screen.
 */
const notifyLine = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    // Control, format (bidi overrides, zero-width) and line/paragraph
    // separators: nothing a lock screen should show unseen.
    .refine(
      (v) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v),
      "no control or invisible characters",
    );
const notifyText = z
  .object({
    title: notifyLine(MATCH_NOTIFY_TITLE_MAX).pipe(z.string().min(1)),
    body: notifyLine(MATCH_NOTIFY_BODY_MAX)
      .optional()
      .transform((v) => (v === "" ? undefined : v)),
  })
  .strict();
/** `null` or `{}` clears it, as `pushChannelId` and `callbackUrl` do. */
const matchNotification = z.preprocess(
  (v) =>
    v === null ||
    (typeof v === "object" && v !== null && Object.keys(v).length === 0)
      ? undefined
      : v,
  z
    .object({
      proposed: notifyText.optional(),
      confirmed: notifyText.optional(),
      expired: notifyText.optional(),
    })
    .strict()
    .optional(),
);

const authChannelId = z
  .string()
  .regex(ID, "authChannelId must match [a-z0-9_-]{3,40}");
const topicConfig = z.object({ authChannelId }).strict();
const matchConfigIn = z
  .object({
    authChannelId,
    partySize: z.number().int().min(2).max(16),
    /** Absent on create = `live`; absent on PATCH = the stored mode. */
    mode: z.enum(MATCH_MODES).optional(),
    // Ranged per mode in `finishMatchConfig`: the two modes share the field
    // and not its bounds.
    waitTimeoutSec: z.number().int().optional(),
    onTimeout: z.enum(["partial", "fail"]).default("fail"),
    acceptTimeoutSec: z.number().int().optional(),
    resultTtlSec: z.number().int().optional(),
    /** `null` and a blank string clear it, as `callbackUrl` below. */
    pushChannelId: z.preprocess(
      (v) =>
        v === null || (typeof v === "string" && v.trim() === "")
          ? undefined
          : v,
      z
        .string()
        .regex(ID, "pushChannelId must match [a-z0-9_-]{3,40}")
        .optional(),
    ),
    notification: matchNotification,
    /**
     * Optional (`docs/decisions.md` *Serverless clients* #8). Absent = the
     * callback-less mode: the party is announced to its own sockets and posted
     * nowhere.
     *
     * Three spellings of "no callback" are accepted, because three surfaces
     * send three different things and disagreeing on which one works would be
     * the bug: an absent key (the SPA and the CLI), a blank string (a cleared
     * form field), and `null` (this API's own idiom for removing an optional
     * value, `providers.github: null` above). `JSON.stringify` drops the
     * resulting `undefined`, so a stored config either has a URL or has no key
     * — never `""` and never `null`.
     */
    callbackUrl: z.preprocess(
      (v) =>
        v === null || (typeof v === "string" && v.trim() === "")
          ? undefined
          : v,
      z
        .string()
        .url()
        .max(2048)
        // `z.url()` admits any scheme, and the dispatcher then refuses
        // everything but http(s) at match time -- so a `ftp:` or `javascript:`
        // value used to be storable and could only ever fail as
        // `failed:callback`. The rule was always http(s) only
        // (`rules/security.md`); this is where it belongs.
        .refine(isHttpUrl, "callbackUrl must be an http or https URL")
        .optional(),
    ),
  })
  .strict();

/**
 * Applies the per-mode rules a flat schema cannot state
 * (`docs/decisions.md` *Match: deferred mode*). `stored` is the mode of the
 * row being patched: it is fixed at creation, and a PATCH that omits `mode`
 * keeps it -- every client that predates the field sends a full config
 * without one.
 *
 * A live channel is stored exactly as before the field existed (no `mode`
 * key), so "absent" and `live` stay one shape.
 */
function finishMatchConfig(
  c: z.infer<typeof matchConfigIn>,
  stored?: MatchMode,
): MatchChannelConfig {
  const mode = c.mode ?? stored ?? "live";
  if (stored !== undefined && mode !== stored)
    throw new AppError("bad_request", "mode cannot be changed after creation", {
      details: { reason: "mode_fixed" },
    });
  const issues: Array<{ path: string; message: string }> = [];
  const ranged = (
    path: "waitTimeoutSec" | "acceptTimeoutSec" | "resultTtlSec",
    [min, max, fallback]: readonly [number, number, number],
  ): number => {
    const v = c[path] ?? fallback;
    if (v < min || v > max)
      issues.push({
        path,
        message: `${path} must be ${min}..${max} on a ${mode} channel`,
      });
    return v;
  };
  const base = {
    authChannelId: c.authChannelId,
    partySize: c.partySize,
    waitTimeoutSec: ranged("waitTimeoutSec", MATCH_BOUNDS[mode].waitTimeoutSec),
    onTimeout: c.onTimeout,
    ...(c.callbackUrl === undefined ? {} : { callbackUrl: c.callbackUrl }),
  };
  let config: MatchChannelConfig = base;
  if (mode === "deferred") {
    const d = MATCH_BOUNDS.deferred;
    config = {
      ...base,
      mode,
      acceptTimeoutSec: ranged("acceptTimeoutSec", d.acceptTimeoutSec),
      resultTtlSec: ranged("resultTtlSec", d.resultTtlSec),
      ...(c.pushChannelId === undefined
        ? {}
        : { pushChannelId: c.pushChannelId }),
      ...(c.notification === undefined
        ? {}
        : { notification: dropEmpty(c.notification) }),
    };
  } else
    for (const path of DEFERRED_ONLY)
      if (c[path] !== undefined)
        issues.push({
          path,
          message: `${path} belongs to a deferred channel`,
        });
  if (issues.length > 0)
    throw new AppError("bad_request", "invalid config", { details: issues });
  return config;
}

/** Leaves out the states given no text, so the stored shape stays minimal. */
function dropEmpty(n: MatchNotificationText): MatchNotificationText {
  const out: MatchNotificationText = {};
  for (const k of MATCH_NOTIFY_STATES) {
    const t = n[k];
    if (t !== undefined) out[k] = t.body === undefined ? { title: t.title } : t;
  }
  return out;
}

const parseMatchConfig = (
  input: unknown,
  stored?: MatchMode,
): MatchChannelConfig => finishMatchConfig(parse(matchConfigIn, input), stored);

/**
 * An absolute https URL with no fragment or credentials, **pinned to
 * `allowedOrigin`**. `mapUrl` is announced to every client in `hello` and is
 * also fetched server-side by the game Lambda (`docs/decisions.md` *Storage
 * shapes*), which makes an unpinned value an SSRF primitive and a way to point
 * every player's browser at an attacker-chosen origin — the same reasoning
 * `rules/security.md` already applies to stored webhook URLs. Assets live on
 * the platform CDN by design, so the pin costs nothing.
 */
export function normalizeHttpsUrl(
  field: string,
  value: string,
  allowedOrigin?: string,
): string {
  // eslint-disable-next-line no-control-regex -- rejecting control chars is the point
  if (/[\x00-\x20\x7f]/.test(value))
    throw new AppError("bad_request", `${field}: control characters`);
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new AppError("bad_request", `${field}: not an absolute URL`);
  }
  if (u.protocol !== "https:")
    throw new AppError("bad_request", `${field}: must use https`);
  if (u.hash || value.includes("#") || u.username || u.password)
    throw new AppError("bad_request", `${field}: no fragment or credentials`);
  if (allowedOrigin !== undefined && u.origin !== allowedOrigin)
    throw new AppError(
      "bad_request",
      `${field}: must start with ${allowedOrigin}`,
    );
  return u.href;
}

const SAY_SCOPES = ["zone", "party", "user"] as const;
const capabilities = z
  .object({
    pos: z.boolean().default(true),
    say: z
      .array(z.enum(SAY_SCOPES))
      .max(SAY_SCOPES.length * 2)
      .default(["zone"]),
    party: z.boolean().default(true),
    event: z.boolean().default(true),
    debug: z.boolean().default(false),
  })
  .strict()
  .prefault({});

const ZONE = /^[a-z0-9_-]{1,64}$/;
/**
 * Live sockets one gateway channel may hold, so that it cannot take the whole
 * process's share (`docs/decisions.md` *Realtime gateway*). 0 = no cap of its
 * own. On a PATCH an absent field keeps the stored cap (`withMaxConnections`).
 */
const maxConnections = z.number().int().min(0).max(256).optional();
const lobbyConfig = z
  .object({
    authChannelId,
    maxConnections,
    capabilities,
    /** Also the `tick` the gateway announces in `hello`; 200 ms matches the dungeon. */
    flushIntervalMs: z.number().int().min(50).max(2000).default(200),
    maxMoveDelta: z.number().int().min(1).max(64).default(4),
    rateLimit: z.number().int().min(1).max(200).default(30),
    partySizeMax: z.number().int().min(2).max(16).default(4),
    defaultZone: z
      .string()
      .trim()
      .regex(ZONE, "defaultZone must match [a-z0-9_-]{1,64}")
      .default("lobby"),
    /** Empty = this channel has no map. */
    mapUrl: z.string().max(2048).default(""),
    /**
     * View cap (`docs/decisions.md` *Realtime gateway*): every client sees at
     * most the nearest `maxPeers` peers of its zone (or of its `aoi` box), so
     * a snapshot or a pos batch never outgrows the gateway's outbound frame
     * cap. Always applied; a zone within the cap behaves as if uncapped.
     */
    maxPeers: z.number().int().min(1).max(256).optional(),
    /**
     * Optional area-of-interest box: a peer is in view when both |dx| and
     * |dy| are within `range` tiles. Absent = the whole zone is in range.
     * `aoi.maxPeers` is accepted from older clients and folded into the
     * top-level field.
     */
    aoi: z
      .object({
        range: z.number().int().min(1).max(256),
        maxPeers: z.number().int().min(1).max(256).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.aoi && !c.capabilities.pos)
      ctx.addIssue({
        code: "custom",
        path: ["aoi"],
        message: "aoi requires capabilities.pos (no pos, no view)",
      });
    // Both combinations below are configuration errors the gateway could only
    // report at connect time, one confusing frame at a time (`todo/14` §2.3).
    if (c.capabilities.say.includes("party") && !c.capabilities.party)
      ctx.addIssue({
        code: "custom",
        path: ["capabilities", "say"],
        message: 'say scope "party" requires capabilities.party',
      });
    if (c.capabilities.say.includes("zone") && !c.capabilities.pos)
      ctx.addIssue({
        code: "custom",
        path: ["capabilities", "say"],
        message:
          'say scope "zone" requires capabilities.pos (no pos, no zones)',
      });
  })
  .transform((c) => {
    // Explicit top-level wins; a body from before the cap moved to the
    // top level carries it in `aoi`; otherwise the default.
    const maxPeers = c.maxPeers ?? c.aoi?.maxPeers ?? 64;
    return {
      ...c,
      maxPeers,
      ...(c.aoi ? { aoi: { range: c.aoi.range } } : {}),
      capabilities: {
        ...c.capabilities,
        // Canonical order, duplicates collapsed: the stored config is compared
        // and displayed as-is, so `["user","zone","zone"]` must not survive.
        say: SAY_SCOPES.filter((sc) => c.capabilities.say.includes(sc)),
      },
    };
  });
// `mapUrl` is normalized in `buildChannel`/`patchChannel`, not here: the origin
// it must be pinned to is deployment configuration, which a zod schema has no
// access to.

/**
 * A `q` channel stores only its auth link. The three Redis prefixes the
 * participant needs are **derived** from the channel id (`gatewayRedis`), never
 * typed in: they must match on three sides at once and a mismatch is a silent
 * no-op, so there is exactly one place that computes them.
 */
const qConfig = z.object({ authChannelId, maxConnections }).strict();

/**
 * The stored form of `maxConnections`: 0 drops it, and on a PATCH an absent
 * one keeps what the row has. The rest of a gateway config is a full replace,
 * but a client older than this field (the console app sends every field it
 * knows) would remove the cap without anyone having asked for it.
 */
function withMaxConnections<T extends { maxConnections?: number | undefined }>(
  { maxConnections: asked, ...rest }: T,
  storedJson?: string,
): Omit<T, "maxConnections"> & { maxConnections?: number } {
  const cap =
    asked ??
    (storedJson === undefined
      ? undefined
      : (JSON.parse(storedJson) as { maxConnections?: number }).maxConnections);
  return { ...rest, ...(cap ? { maxConnections: cap } : {}) };
}

/**
 * A Firebase service-account key as a client sends it: the downloaded file's
 * text, or the same JSON inlined as an object.
 */
export const serviceAccountIn = z.union([
  z.string().min(1).max(SERVICE_ACCOUNT_MAX_CHARS),
  z.record(z.string(), z.unknown()),
]);

/**
 * Validates a team's service-account key and returns the text to store and
 * the project it belongs to. The refusal names the field that failed and
 * nothing of the key (`parseServiceAccount`); `token_uri` is pinned to
 * Google's endpoint there, so a stored key cannot aim a signed assertion at
 * another host.
 */
export function readServiceAccount(input: z.infer<typeof serviceAccountIn>): {
  json: string;
  projectId: string;
} {
  const json = typeof input === "string" ? input : JSON.stringify(input);
  try {
    return { json, projectId: parseServiceAccount(json).projectId };
  } catch (e) {
    const reason = e instanceof ServiceAccountError ? e.reason : "not_json";
    throw new AppError("bad_request", `invalid service account: ${reason}`, {
      details: { reason: "service_account", field: reason },
    });
  }
}

const packageName = z
  .string()
  .max(PUSH_PACKAGE_NAME_MAX)
  .regex(
    PUSH_PACKAGE_NAME,
    "packageName must be an Android application id such as com.example.game",
  );
/**
 * A push channel (`docs/decisions.md` *Push notifications (Android, FCM)*
 * #3). `teamServiceAccount` is accepted with `sender: "team"` only and goes
 * to `secret_json`; a platform channel gains a team key through
 * `PUT /channels/{id}/sender-key`.
 */
/** An iOS bundle id (decisions *Console app and push on iOS* #8; hyphens allowed). */
const iosBundleId = z
  .string()
  .max(PUSH_BUNDLE_ID_MAX)
  .regex(
    PUSH_BUNDLE_ID,
    "iosBundleId must be an iOS bundle id such as com.example.game",
  );
const pushConfig = z
  .object({
    authChannelId,
    packageName,
    sender: z.enum(PUSH_SENDERS).default("platform"),
    teamServiceAccount: serviceAccountIn.optional(),
    iosBundleId: iosBundleId.optional(),
  })
  .strict();
/**
 * `packageName` and `sender` are fixed at creation: the registration and
 * every stored token are bound to them. Both are accepted on a PATCH so a
 * client may send back what it read, and refused when they differ.
 */
const pushConfigPatch = z
  .object({
    authChannelId,
    packageName: z.string().max(PUSH_PACKAGE_NAME_MAX).optional(),
    sender: z.string().max(16).optional(),
    iosBundleId: z.string().max(PUSH_BUNDLE_ID_MAX).optional(),
  })
  .strict();

/** Adds the iOS app to a push channel (`PUT /channels/{id}/push/ios`). */
export const pushIosBody = z.object({ iosBundleId }).strict();

/** Channel kinds served by the self-hosted gateway; neither carries a secret. */
export const GATEWAY_KINDS = ["lobby", "q"] as const;
export type GatewayKind = (typeof GATEWAY_KINDS)[number];
export function isGatewayKind(kind: ChannelKind): kind is GatewayKind {
  return (GATEWAY_KINDS as readonly string[]).includes(kind);
}

export interface GatewayRedis {
  /** tslib `eventKeyPrefix`: the start event lives at `{prefix}{gameId}`. */
  eventKeyPrefix: string;
  /** tslib `queueKeyPrefix`: the inbound list lives at `{prefix}{gameId}`. */
  queueKeyPrefix: string;
  /** tslib `lockKeyPrefix`: the actor lock. Required by `handleActor`. */
  lockKeyPrefix: string;
  /** tslib `awaiterKeyPrefix`: the actor's wake-up key. Required by `handleActor`. */
  awaiterKeyPrefix: string;
  /** tslib `channelPrefix`: outbound pub/sub is `{prefix}{gameId}`. */
  channelPrefix: string;
  /** ACL patterns for the participant's scoped Redis user; a wrong prefix fails `NOPERM`. */
  aclKeyPattern: string;
  aclChannelPattern: string;
  /**
   * The Redis username issued for this channel. Derived like the prefixes and
   * for the same reason — it is the name `POST /channels/{id}/redis-user`
   * upserts and `DELETE` removes, so a stored copy could disagree with the
   * account that actually exists on the host.
   */
  aclUsername: string;
}

/**
 * Single source for the Redis names a `q` channel uses. Key and pub/sub
 * namespaces are separate because Redis ACLs scope them separately, and both
 * are channel-scoped so one participant's credential cannot touch another's.
 *
 * The `{stage}` segment is not decoration: dev and prod share one Redis
 * instance, so without it the dev gateway's ACL user (`~game:dev:*`) would also
 * match every prod game key — the same reason every platform key carries
 * `{service}:{stage}:` (`rules/data.md`).
 *
 * All **four** key prefixes tslib's `handleActor` requires are derived here
 * (event, queue, lock, awaiter). Deriving three and leaving the participant to
 * invent the fourth would put it outside `aclKeyPattern`, so the actor would
 * fail `NOPERM` at start — the failure this whole scheme exists to prevent.
 */
export function gatewayRedis(channelId: string, stage: string): GatewayRedis {
  const key = `game:${stage}:${channelId}:`;
  return {
    eventKeyPrefix: `${key}event:`,
    queueKeyPrefix: `${key}queue:`,
    lockKeyPrefix: `${key}lock:`,
    awaiterKeyPrefix: `${key}awaiter:`,
    channelPrefix: `game:out:${stage}:${channelId}:`,
    aclKeyPattern: `~${key}*`,
    aclChannelPattern: `&game:out:${stage}:${channelId}:*`,
    // The `game_` prefix is load-bearing: `createRedisAclAdmin` refuses every
    // name outside it, so a miscomputed id cannot upsert one of the platform's
    // own service accounts and lock a whole service out of Redis.
    aclUsername: `game_${stage}_${channelId}`,
  };
}

export const createBody = z
  .object({
    kind: z.enum(["auth", "topic", "match", "lobby", "q", "push"]),
    name,
    config: z.unknown(),
  })
  .strict();
export const patchBody = z
  .object({ name: name.optional(), config: z.unknown().optional() })
  .strict();

export type TopicConfig = z.infer<typeof topicConfig>;
export type MatchConfig = MatchChannelConfig;
export type LobbyConfig = z.infer<typeof lobbyConfig>;
export type QConfig = z.infer<typeof qConfig>;
export type PushConfigIn = z.infer<typeof pushConfig>;
export interface ApiKeySecret {
  apiKey: string;
}

export interface Split {
  config: unknown;
  secret: unknown;
}

/** Deployment configuration the kind-specific validators need. */
export interface ChannelOptions {
  /** Origin every `mapUrl` must sit on, e.g. `https://dev-d.yyt.life`. */
  assetOrigin: string;
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input ?? {});
  if (r.success) return r.data;
  throw new AppError("bad_request", "invalid config", {
    details: r.error.issues.map((i) => ({
      path: i.path.join("."),
      message: i.message,
    })),
  });
}

/** Validates a create payload and splits it into `config_json` / `secret_json`. */
export function buildChannel(
  kind: ChannelKind,
  input: unknown,
  opts: ChannelOptions,
): Split {
  if (kind === "auth") {
    const c = parse(authConfigIn, input);
    const config: AuthChannelConfig = {
      audience: c.audience,
      tokenTtlSec: c.tokenTtlSec,
      redirectAllowlist: c.redirectAllowlist.map(normalizeAllowlistEntry),
      providers: {
        ...(c.providers.github
          ? { github: { clientId: c.providers.github.clientId } }
          : {}),
        ...(c.providers.google
          ? { google: { clientId: c.providers.google.clientId } }
          : {}),
      },
      ...(c.guest ? { guest: true } : {}),
    };
    const secret: AuthChannelSecret = {
      secret: randomHex(32),
      // Every auth channel created from here on has one; `patchChannel` keeps
      // it by spreading the stored secret first, the same line that keeps the
      // doc apiKey alive through a config PATCH. 32 bytes like its two
      // neighbours: it is the only value in this blob that can never be
      // rotated, so it should not also be the shortest.
      userSalt: randomHex(32),
      providers: {
        ...(c.providers.github
          ? { github: { clientSecret: c.providers.github.clientSecret } }
          : {}),
        ...(c.providers.google
          ? { google: { clientSecret: c.providers.google.clientSecret } }
          : {}),
      },
    };
    return { config, secret };
  }
  if (isGatewayKind(kind)) {
    // No apiKey: the gateway verifies tokens by calling auth and neither kind
    // has a server-to-server caller, so there is nothing to authenticate with
    // and nothing that `rules/data.md` would forbid caching.
    const config =
      kind === "lobby"
        ? withMapUrl(withMaxConnections(parse(lobbyConfig, input)), opts)
        : withMaxConnections(parse(qConfig, input));
    return { config, secret: {} };
  }
  if (kind === "push") {
    const c = parse(pushConfig, input);
    const base = {
      authChannelId: c.authChannelId,
      packageName: c.packageName,
      sender: c.sender,
      // Registered with the Android app; the APNs state follows.
      ...(c.iosBundleId === undefined ? {} : { iosBundleId: c.iosBundleId }),
    } satisfies PushChannelConfig;
    const apiKey = randomHex(32);
    if (c.sender === "platform") {
      if (c.teamServiceAccount !== undefined)
        throw new AppError(
          "bad_request",
          'teamServiceAccount belongs to sender "team"; a platform channel takes a team key through PUT /channels/{id}/sender-key',
        );
      // `slot` and `firebaseAppId` are written once the registration succeeded.
      return { config: base, secret: { apiKey } satisfies PushChannelSecret };
    }
    if (c.teamServiceAccount === undefined)
      throw new AppError(
        "bad_request",
        'teamServiceAccount is required for sender "team"',
      );
    const account = readServiceAccount(c.teamServiceAccount);
    return {
      config: {
        ...base,
        teamProject: account.projectId,
      } satisfies PushChannelConfig,
      secret: {
        apiKey,
        teamServiceAccount: account.json,
      } satisfies PushChannelSecret,
    };
  }
  const config =
    kind === "topic" ? parse(topicConfig, input) : parseMatchConfig(input);
  return { config, secret: { apiKey: randomHex(32) } satisfies ApiKeySecret };
}

/** Applies a PATCH to stored JSON; auth provider secrets are kept unless replaced or nulled. */
export function patchChannel(
  row: ChannelRow,
  input: unknown,
  opts: ChannelOptions,
): Split {
  const storedSecret = JSON.parse(row.secretJson) as unknown;
  if (row.kind === "auth") {
    const cur = JSON.parse(row.configJson) as AuthChannelConfig;
    const sec = storedSecret as AuthChannelSecret;
    const p = parse(authConfigPatch, input);
    const providers = { ...cur.providers };
    const secrets = { ...sec.providers };
    for (const prov of ["github", "google"] as const) {
      if (!p.providers || !(prov in p.providers)) continue;
      const v = p.providers[prov];
      if (v === null || v === undefined) {
        delete providers[prov];
        delete secrets[prov];
        continue;
      }
      providers[prov] = { clientId: v.clientId };
      const clientSecret = v.clientSecret ?? secrets[prov]?.clientSecret;
      if (!clientSecret)
        throw new AppError(
          "bad_request",
          `providers.${prov}.clientSecret is required`,
        );
      secrets[prov] = { clientSecret };
    }
    const config: AuthChannelConfig = {
      audience: p.audience ?? cur.audience,
      tokenTtlSec: p.tokenTtlSec ?? cur.tokenTtlSec,
      redirectAllowlist: p.redirectAllowlist
        ? p.redirectAllowlist.map(normalizeAllowlistEntry)
        : cur.redirectAllowlist,
      providers,
      ...((p.guest ?? cur.guest) ? { guest: true } : {}),
    };
    // `sec` first, so anything on the row this function does not model
    // survives — the doc apiKey (`docs/decisions.md` *state service*) is
    // stored here beside the signing secret and is not part of a config patch.
    // Rebuilding the object from its known fields would silently drop it, and
    // the owner's only symptom would be their game server going 401.
    return {
      config,
      secret: { ...sec, secret: sec.secret, providers: secrets },
    };
  }
  // Full replace for every non-auth kind: the shapes are small and defaulted,
  // so a partial patch would silently reset the fields it omits either way.
  if (row.kind === "lobby")
    return {
      config: withMapUrl(
        withMaxConnections(parse(lobbyConfig, input), row.configJson),
        opts,
      ),
      secret: storedSecret,
    };
  if (row.kind === "q")
    return {
      config: withMaxConnections(parse(qConfig, input), row.configJson),
      secret: storedSecret,
    };
  if (row.kind === "push") {
    // Merged over the stored config: `slot`, `firebaseAppId` and
    // `teamProject` are the platform's own and no request body sets them.
    const cur = JSON.parse(row.configJson) as PushChannelConfig;
    const p = parse(pushConfigPatch, input);
    for (const field of ["packageName", "sender"] as const)
      if (p[field] !== undefined && p[field] !== cur[field])
        throw new AppError(
          "bad_request",
          `${field} cannot be changed after creation`,
        );
    if (
      p.iosBundleId !== undefined &&
      p.iosBundleId.toLowerCase() !== cur.iosBundleId?.toLowerCase()
    )
      throw new AppError(
        "bad_request",
        cur.iosBundleId === undefined
          ? "add the iOS app with PUT /channels/{id}/push/ios"
          : "iosBundleId cannot be changed once set",
      );
    return {
      config: {
        ...cur,
        authChannelId: p.authChannelId,
      } satisfies PushChannelConfig,
      secret: storedSecret,
    };
  }
  if (row.kind === "match") {
    const cur = JSON.parse(row.configJson) as MatchChannelConfig;
    return {
      config: parseMatchConfig(input, cur.mode ?? "live"),
      secret: storedSecret,
    };
  }
  return { config: parse(topicConfig, input), secret: storedSecret };
}

/** Applies the origin pin an in-schema transform cannot reach. */
function withMapUrl<T extends { mapUrl: string }>(
  config: T,
  { assetOrigin }: ChannelOptions,
): T {
  if (config.mapUrl === "") return config;
  return {
    ...config,
    mapUrl: normalizeHttpsUrl("mapUrl", config.mapUrl, assetOrigin),
  };
}

/** New secret material for `rotate-secret`; `shown` is the part the response reveals once. */
export function rotateSecret(row: ChannelRow): {
  secret: unknown;
  shown: Record<string, string>;
} {
  if (row.kind === "auth") {
    const sec = JSON.parse(row.secretJson) as AuthChannelSecret;
    const secret = randomHex(32);
    // `...sec` first, and it is load-bearing rather than tidy: it carries the
    // doc apiKey and the `userSalt` through. Rebuilding this object from its
    // known fields would rotate every player's id along with the signing key,
    // which is the one thing this secret must never do.
    return { secret: { ...sec, secret }, shown: { secret } };
  }
  if (isGatewayKind(row.kind))
    throw new AppError(
      "bad_request",
      `a ${row.kind} channel has no secret to rotate`,
    );
  const apiKey = randomHex(32);
  // A push channel's blob also holds the team's sender key, which a rotation
  // of the apiKey must not drop.
  if (row.kind === "push")
    return {
      secret: {
        ...(JSON.parse(row.secretJson) as PushChannelSecret),
        apiKey,
      },
      shown: { apiKey },
    };
  return { secret: { apiKey }, shown: { apiKey } };
}

/** Lives in `@yyt/console-db` since the channel list sorts by it; re-exported for the callers here. */
export { channelStatus };

/** Drops trailing slashes so `{base}/path` never doubles up. */
export function trim(u: string): string {
  return u.replace(/\/+$/, "");
}

/** What list/get return: never `secret_json`, plus the URLs the owner needs. */
export function channelView(
  row: ChannelRow,
  urls: ServiceUrls,
  nowSec: number,
  stage: string,
): Record<string, unknown> {
  const config = JSON.parse(row.configJson) as Record<string, unknown>;
  const id = encodeURIComponent(row.id);
  const base = {
    id: row.id,
    kind: row.kind,
    name: row.name,
    teamId: row.teamId,
    projectId: row.projectId,
    config,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    disabledAt: row.disabledAt,
    status: channelStatus(row, nowSec),
  };
  if (row.kind === "auth") {
    const c = config as unknown as AuthChannelConfig;
    // Whether this channel's player ids are salted, and nothing about the salt
    // itself (`docs/decisions.md` *Player ids are salted per auth channel*).
    // A team cannot act on the answer without it: the only remedy for an
    // unsalted channel is a new channel, and "is mine one?" is otherwise
    // unanswerable from outside the database. It also gives a dropped salt a
    // symptom other than orphaned data.
    const saltedIds =
      typeof (JSON.parse(row.secretJson) as AuthChannelSecret).userSalt ===
      "string";
    const configured = (["github", "google"] as const).filter(
      (p) => c.providers?.[p]?.clientId,
    );
    const doc = trim(urls.doc ?? "");
    return {
      ...base,
      issuer: `yyt-auth/${row.id}`,
      saltedIds,
      // The document namespace hangs off the auth channel, because `ownerId`
      // only means anything inside it (`docs/decisions.md` *state service*).
      ...(doc === "" ? {} : { docUrl: doc }),
      startUrl: `${trim(urls.auth)}/c/${id}/start`,
      callbackUrls: Object.fromEntries(
        configured.map((p) => [p, `${trim(urls.auth)}/c/${id}/${p}/callback`]),
      ),
    };
  }
  if (row.kind === "topic") {
    return {
      ...base,
      apiBase: trim(urls.topic),
      wsUrl: `${trim(urls.topicWs)}/`,
    };
  }
  if (row.kind === "lobby" || row.kind === "q") {
    // No `wsUrl` until the gateway exists: a copyable URL for a host that does
    // not resolve reads as "configured" and costs an hour on contest day.
    const gw = trim(urls.gatewayWs);
    const wsUrl = gw === "" ? {} : { wsUrl: `${gw}/?channel=${id}` };
    if (row.kind === "lobby") return { ...base, ...wsUrl };
    // `q` sockets also carry the game: `…&gameId={gameId}`, allocated by the
    // game's own entry API. The prefixes are derived, never stored, so they are
    // rendered here rather than read back out of `config`.
    return { ...base, ...wsUrl, redis: gatewayRedis(row.id, stage) };
  }
  if (row.kind === "push") {
    const c = config as unknown as PushChannelConfig;
    const topic = pushTopicOf(row.id);
    // The state stack serves `/push/*`; no base until it exists on the stage.
    const api = trim(urls.doc ?? "");
    return {
      ...base,
      // Not the stored config: the slot and the Firebase app id are the
      // platform's bookkeeping, and the client reads the Firebase project
      // from the `google-services.json` it embeds.
      config: {
        authChannelId: c.authChannelId,
        packageName: c.packageName,
        sender: c.sender,
        ...(c.iosBundleId === undefined ? {} : { iosBundleId: c.iosBundleId }),
      },
      // The platform registration exists, so its config can be downloaded.
      registered: typeof c.firebaseAppId === "string",
      // The same for the iOS app's `GoogleService-Info.plist`.
      iosRegistered: typeof c.iosFirebaseAppId === "string",
      // `team`, `pending` (the owner has yet to upload the team's APNs
      // certificate) or `ready`; absent without an iOS app.
      ...(c.apnsState === undefined ? {} : { apnsState: c.apnsState }),
      // The FCM topic a broadcast goes to; the app subscribes to it once its
      // token is registered (`docs/push.md` *Broadcast*).
      ...(topic === undefined ? {} : { topic }),
      // The team's own project, once a team key is registered; never the key.
      ...(typeof c.teamProject === "string"
        ? { teamProject: c.teamProject }
        : {}),
      ...(api === "" ? {} : { apiBase: api }),
    };
  }
  if ((config as unknown as MatchChannelConfig).mode === "deferred") {
    // A deferred channel has no socket: its tickets are an HTTP resource on
    // the match stack's HTTP host. No base until that host is configured.
    const api = trim(urls.matchApi ?? "");
    return {
      ...base,
      ...(api === ""
        ? {}
        : { apiBase: api, ticketUrl: `${api}/m/${id}/ticket` }),
    };
  }
  const ws = trim(urls.match).replace(/^http/, "ws");
  return { ...base, wsUrl: `${ws}/?channel=${id}` };
}

/** `{kind}_{random}` — lowercase so it fits the `[a-z0-9_-]{3,40}` id regex every service accepts. */
export function newChannelId(kind: ChannelKind): string {
  return `${kind}_${randomHex(8)}`;
}
