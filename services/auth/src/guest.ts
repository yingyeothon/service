import { isIPv6 } from "node:net";
import {
  AppError,
  nullLogger,
  sha256Hex,
  systemClock,
  type Clock,
  type Logger,
} from "@yyt/core";
import {
  createHttpHandler,
  defineRoute,
  type HttpEvent,
  type HttpResult,
} from "@yyt/http";
import { incrEx, type Kv } from "@yyt/redis";
import { z } from "zod";
import { requireActiveChannel, type ChannelStore } from "./channels.js";
import { createIssuer, GUEST_PROVIDER } from "./issue.js";

/** Requests one address may send per window (an event venue is one address). */
export const GUEST_IP_LIMIT = 60;
export const GUEST_IP_WINDOW_SEC = 600;

/** The /64 of an IPv6 address: one client owns all of it. IPv4 is kept as is. */
function addressBlock(ip: string): string {
  if (!isIPv6(ip)) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const left = head === "" ? [] : head.split(":");
  const right = !tail ? [] : tail.split(":");
  const groups =
    tail === undefined
      ? left
      : [
          ...left,
          ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill(
            "0",
          ),
          ...right,
        ];
  return groups
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(":");
}

/**
 * The counter of one address in one fixed window. The window is part of the
 * key because `incrEx` re-arms the TTL: with one key, a client that keeps
 * retrying would never be let in again. The address is hashed because key
 * names are readable by every account of the shared Redis.
 */
export function addressKey(ip: string, nowMs: number): string {
  const window = Math.floor(nowMs / 1000 / GUEST_IP_WINDOW_SEC);
  return `guestip:${window}:${sha256Hex(addressBlock(ip))}`;
}

const guestBody = z
  .object({
    /** 32 random bytes as unpadded base64url. A credential: never log it. */
    guestSecret: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/, "must be 43 base64url characters"),
  })
  .strict();

export interface GuestAppOptions {
  channels: ChannelStore;
  kv: Kv;
  clock?: Clock;
  logger?: Logger;
}

/**
 * Guest sign-in (`docs/decisions.md` *Guest sign-in*), the only route of the
 * `guest` function. The `api` app must not serve it: a path variant that
 * misses the explicit API Gateway route (a trailing slash) reaches `api`,
 * past the route throttle and into the containers `/verify` needs.
 */
export function createGuestApp({
  channels,
  kv,
  clock = systemClock,
  logger = nullLogger,
}: GuestAppOptions): (event: HttpEvent) => Promise<HttpResult> {
  const issue = createIssuer({ kv, clock, logger });

  /** Redis down is a 503: no token is issued uncounted. */
  async function countAddress(event: HttpEvent): Promise<void> {
    // API Gateway's own view of the peer; a client's headers prove nothing.
    const key = addressKey(event.requestContext.http.sourceIp, clock.now());
    let n: number;
    try {
      n = await incrEx(kv, key, GUEST_IP_WINDOW_SEC);
    } catch (e) {
      throw new AppError("unavailable", "guest sign-in is unavailable", {
        cause: e,
      });
    }
    if (n > GUEST_IP_LIMIT)
      throw new AppError(
        "rate_limited",
        "too many guest sign-ins from this address; try again later",
      );
  }

  return createHttpHandler({
    routes: [
      defineRoute({
        method: "POST",
        path: "/c/{ch}/guest",
        body: guestBody,
        handler: async ({ event, params, body }) => {
          // Before the channel `SELECT`: a flood must not reach MariaDB.
          await countAddress(event);
          const ch = await requireActiveChannel(channels, params.ch!, clock);
          if (ch.config.guest !== true)
            throw new AppError(
              "forbidden",
              "guest sign-in is not enabled on this channel",
              { details: { reason: "guest_disabled" } },
            );
          return issue(ch, GUEST_PROVIDER, sha256Hex(body.guestSecret));
        },
      }),
    ],
    logger,
    // The secret is a body field, never a cookie: the `api` app's policy.
    cors: { origins: ["*"] },
  });
}
