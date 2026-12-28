import type { Clock, Logger } from "@yyt/core";
import { deriveUserId, signChannelToken } from "@yyt/jwt";
import type { Kv } from "@yyt/redis";
import type { AuthChannel } from "./channels.js";
import type { ProviderName } from "./providers/index.js";

/** The `provider` part of a guest's `sub`; never an entry of `config.providers`. */
export const GUEST_PROVIDER = "guest";

export interface IssuedToken {
  jwt: string;
  userId: string;
  exp: number;
}

export type Issue = (
  ch: AuthChannel,
  provider: ProviderName | typeof GUEST_PROVIDER,
  providerUserId: string,
) => Promise<IssuedToken>;

/** Signs the channel JWT for an identity the caller has already proven. */
export function createIssuer({
  kv,
  clock,
  logger,
}: {
  kv: Kv;
  clock: Clock;
  logger: Logger;
}): Issue {
  /** Best-effort daily counter; never fails the request. */
  async function countIssued(channelId: string): Promise<void> {
    const day = new Date(clock.now())
      .toISOString()
      .slice(0, 10)
      .replace(/-/g, "");
    const key = `issued:${channelId}:${day}`;
    try {
      if ((await kv.incr(key)) === 1) await kv.expire(key, 40 * 86400);
    } catch (e) {
      logger.warn("issued counter failed", {
        channelId,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  return async (ch, provider, providerUserId) => {
    // `?? ""` is a channel with no stored salt — one created before this
    // shipped to the stage — whose ids must not move (`docs/decisions.md`
    // *Player ids are salted per auth channel*).
    const userId = deriveUserId(
      ch.secret.userSalt ?? "",
      ch.id,
      provider,
      providerUserId,
    );
    const { token, exp } = await signChannelToken({
      secret: ch.secret.secret,
      channelId: ch.id,
      audience: ch.config.audience,
      userId,
      ttlSec: ch.config.tokenTtlSec,
      guest: provider === GUEST_PROVIDER,
      clock,
    });
    await countIssued(ch.id);
    logger.info("token issued", { channelId: ch.id, provider, userId });
    return { jwt: token, userId, exp };
  };
}
