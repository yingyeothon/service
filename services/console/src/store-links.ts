import {
  STORE_LINK_KEYS,
  type CatalogAppPatch,
  type CatalogAppStoreLinks,
} from "@yyt/console-db";
import { z } from "zod";

/*
 * An app's store links (docs/decisions.md *Catalog share links and install
 * bridge* #14): the Google Play and App Store pages `GET /s/{appId}` sends a
 * phone to, and the card text that page shows. Pure helpers shared by the
 * write path (`catalog.ts`) and the page (`store-page.ts`).
 */

/** Where each platform's address must point: the page redirects there. */
export const STORE_HOSTS = {
  android: "play.google.com",
  ios: "apps.apple.com",
} as const;

/**
 * The store page paths each host serves an app listing under (rules/
 * security.md: an allowlist compares origin and path prefix): Google Play's
 * `/store/apps/details`, the App Store's `/app/…` with an optional storefront.
 */
const STORE_PATHS = {
  android: /^\/store\/apps\/details$/,
  ios: /^\/(?:[a-z]{2}\/)?app\//,
} as const;

export const STORE_URL_MAX = 512;

/**
 * A store address, or why it is refused. The page sends its visitor to this
 * URL, so anything but `https:` on the exact host (no port, no credentials)
 * would make the console an open redirect. Returns the parsed `href`: the
 * value stored, compared and served is the one that was checked.
 */
export function storeUrl(
  platform: keyof typeof STORE_HOSTS,
  raw: string,
): { url: string } | { error: string } {
  // `URL` silently strips tabs and newlines; refuse them instead, so the
  // stored address is the one the team typed.
  if (/\p{Cc}/u.test(raw)) return { error: "no control characters" };
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { error: "not a URL" };
  }
  if (
    u.protocol !== "https:" ||
    u.hostname !== STORE_HOSTS[platform] ||
    u.port !== "" ||
    u.username !== "" ||
    u.password !== "" ||
    !STORE_PATHS[platform].test(u.pathname)
  )
    return {
      error:
        platform === "android"
          ? "must be an https://play.google.com/store/apps/details?id=… address"
          : "must be an https://apps.apple.com/[cc/]app/… address",
    };
  if (u.href.length > STORE_URL_MAX)
    return { error: `must be at most ${STORE_URL_MAX} characters` };
  return { url: u.href };
}

/** Blank reads as "clear": a sync that has no value sends `""` or `null`. */
const blankToNull = (s: string | null) => (s === null || s === "" ? null : s);

const address = (platform: keyof typeof STORE_HOSTS) =>
  z
    .string()
    .trim()
    .max(STORE_URL_MAX * 2)
    .nullable()
    .transform((s, ctx) => {
      const v = blankToNull(s);
      if (v === null) return null;
      const r = storeUrl(platform, v);
      if ("error" in r) {
        ctx.addIssue({ code: "custom", message: r.error });
        return z.NEVER;
      }
      return r.url;
    });

/**
 * One line a recipient reads (decision #10's title rule): no control or
 * format characters (bidi overrides, zero-width), at most 100 characters.
 */
export const publicTitle = z
  .string()
  .trim()
  .max(100)
  .refine((s) => !/[\p{Cc}\p{Cf}]/u.test(s), "no control or format characters");

/** A listing summary's rule: newlines and tabs only, at most 2000. */
export const publicSummary = z
  .string()
  .trim()
  .max(2000)
  .refine((s) => !/[^\P{Cc}\n\t]/u.test(s), "no control characters");

/** `PATCH /catalog/apps/{app}`'s `storeLinks`: per key, `null` or blank clears. */
export const storeLinksBody = z
  .object({
    android: address("android").optional(),
    ios: address("ios").optional(),
    title: publicTitle.nullable().transform(blankToNull).optional(),
    summary: publicSummary.nullable().transform(blankToNull).optional(),
  })
  .strict()
  .nullable();

export type StoreLinksInput = z.output<typeof storeLinksBody>;

/**
 * The keys whose value changes, or `undefined` when none does: a sync worker
 * pushes the same values periodically, and an unchanged PATCH must write
 * nothing (no audit row, no history row).
 */
export function storeLinksPatch(
  stored: CatalogAppStoreLinks,
  input: StoreLinksInput,
): CatalogAppPatch["storeLinks"] {
  const next: Partial<CatalogAppStoreLinks> = {};
  for (const k of STORE_LINK_KEYS) {
    const v = input === null ? null : input[k];
    if (v !== undefined && v !== stored[k]) next[k] = v;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/** What app views show: `null` while all four are empty. */
export function storeLinksView(s: CatalogAppStoreLinks) {
  return STORE_LINK_KEYS.some((k) => s[k] !== null) ? { ...s } : null;
}

/** The public page's URL, or `null` while the app has no store address. */
export function storePageUrl(
  baseUrl: string,
  app: { id: string; storeLinks: CatalogAppStoreLinks },
): string | null {
  return app.storeLinks.android || app.storeLinks.ios
    ? `${baseUrl.replace(/\/+$/, "")}/s/${encodeURIComponent(app.id)}`
    : null;
}
