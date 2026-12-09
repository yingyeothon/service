import {
  AppError,
  nowSec,
  randomHex,
  sha256Hex,
  ulid,
  type Clock,
} from "@yyt/core";
import {
  SHARE_BUILD_KINDS,
  type CatalogAppRow,
  type CatalogDb,
  type ConsoleDb,
  type ListingsDb,
  type ShareBuildKind,
  type ShareLinkRow,
  type TeamDb,
} from "@yyt/console-db";
import { defineRoute, json, type AnyRoute, type RouteContext } from "@yyt/http";
import { z } from "zod";
import { adminReason, requireSeatlessReason } from "./admin-reason.js";
import { catalogTopicOf } from "./catalog-push.js";
import { appImageView, artifactView } from "./catalog.js";
import type { ConsoleIdentity } from "./identity.js";
import { listingSummary } from "./listings.js";
import { publicTitle } from "./store-links.js";
import { pageQrSvg } from "./public-page.js";
import type { ResourceHistory } from "./resources.js";
import {
  renderSharePage,
  renderShareUnavailable,
  shareLang,
} from "./share-page.js";
import type { ResourceAccess, TeamAccessHelpers } from "./team-access.js";

/*
 * Catalog share links (docs/decisions.md *Catalog share links and install
 * bridge*): `/i/{appId}` for a public listing, `/i/shr_…` for a bearer token
 * a team mints for any of its apps. Both read exactly what a listing reads —
 * the newest artifact per platform and the app's name — and every case that
 * does not resolve answers the same, so the page never tells whether an app
 * exists. The token is a capability by design (rules/security.md): only its
 * SHA-256 is stored, the URL is returned once, and the request log records
 * the route pattern, never the path.
 */

export const SHARE_TOKEN = /^shr_[0-9a-f]{32}$/;
/** Live (unexpired, unrevoked) links per app (decision #2). */
export const SHARE_LINKS_PER_APP = 20;
/**
 * Rows per app, dead ones included: a create-and-revoke loop is bounded by
 * this, not by the write slot (a row stays until 30 days past its expiry).
 */
export const SHARE_LINK_ROWS_PER_APP = 100;
export const SHARE_LINK_DAYS = [1, 7, 30] as const;
/** Rows stay this long past their expiry so the team's list still shows them. */
export const SHARE_LINK_PURGE_SEC = 30 * 86_400;
/** App ids are ULID-based; anything longer is not one and is not looked up. */
const REF_MAX = 64;

const label = z
  .string()
  .trim()
  .max(100)
  .refine((s) => !/\p{Cc}/u.test(s), "no control characters");

export const shareLinkBody = z
  .object({
    expiresInDays: z
      .union([z.literal(1), z.literal(7), z.literal(30)])
      .default(7),
    label: label.optional(),
    // Decision #10: one build kind, and the link's own text for recipients.
    buildKind: z.enum(SHARE_BUILD_KINDS).optional(),
    // Blank reads as unset. Format characters (bidi overrides, zero-width)
    // are refused too: the title reaches messenger previews.
    title: publicTitle.optional(),
    summary: listingSummary.optional(),
    // Decision #12: required from a platform admin with no seat on the team.
    reason: adminReason.optional(),
  })
  .strict();

export interface ShareLinkRoutesOptions {
  listings: ListingsDb;
  catalog: CatalogDb;
  db: Pick<ConsoleDb, "findMembersByIds">;
  team: Pick<TeamDb, "findTeamNamesByIds">;
  access: Pick<TeamAccessHelpers, "projectResource" | "memberTeamIds">;
  history: ResourceHistory;
  writeSlot: (id: ConsoleIdentity) => Promise<void>;
  clock: Clock;
  audit: (
    actorId: string | null,
    action: string,
    target: string | null,
    detail?: unknown,
  ) => Promise<void>;
  stage: string;
  /** The console origin, `https://console-dev.yyt.life`: the share URLs' host. */
  baseUrl: string;
  /** The SPA root, `https://console-dev.yyt.life/ui`. */
  webUrl: string;
  /** The artifact CDN (`https://dev-d.yyt.life`): the app image's host. */
  cdnBaseUrl: string;
}

type PublicArtifact = Omit<ReturnType<typeof artifactView>, "objectKey">;

/** What a link grants, as the JSON twin and the page see it. */
export interface SharedApp {
  kind: "public" | "token";
  appId: string;
  appName: string;
  title: string;
  summary: string | null;
  teamName: string | null;
  expiresAt: number | null;
  topic: string | null;
  /** The one kind a token link grants (decision #10); `null` = newest per platform. */
  buildKind: ShareBuildKind | null;
  /** The app's public preview image (decision #11), or none. */
  image: ReturnType<typeof appImageView>;
  /** The app's square icon (decision #14), or none: the console app's avatar. */
  icon: ReturnType<typeof appImageView>;
  artifacts: PublicArtifact[];
}

const filenameOf = (a: PublicArtifact) =>
  decodeURIComponent(a.url.split("/").pop() ?? "");

/** Keeps letters (Hangul included), marks, digits and `._-`; the rest becomes `_`. */
const fileSegment = (s: string): string =>
  s
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "_")
    .replace(/_+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "");

/** The longest prefix of whole code points within `max` UTF-8 bytes. */
function clipBytes(s: string, max: number): string {
  let out = "";
  let bytes = 0;
  for (const c of s) {
    const n = new TextEncoder().encode(c).length;
    if (bytes + n > max) break;
    out += c;
    bytes += n;
  }
  return out.replace(/[._-]+$/, "");
}

/**
 * The name the bridge page saves an APK under: `<name>-<version>[-<buildType>].apk`
 * (`삼국연대기-1.0.16.apk`). Every Flutter split build is uploaded as
 * `app-arm64-v8a-release.apk`, so the CDN's own name let a phone open one
 * app's old download in place of another's. `buildType` is left out when it
 * is `release`. Mirrored in apps/console-web/src/lib/catalog.ts.
 */
export function apkDownloadName(p: {
  name: string;
  version?: string | null;
  buildType?: string | null;
}): string {
  // Each part is clipped on its own, so a long title never pushes out the
  // version; 150 + 40 + 20 bytes stays under a filesystem's 255.
  const parts = [clipBytes(fileSegment(p.name), 150) || "app"];
  const version = clipBytes(fileSegment(p.version ?? ""), 40);
  if (version) parts.push(version);
  const type = clipBytes(fileSegment(p.buildType ?? ""), 20);
  if (type && type.toLowerCase() !== "release") parts.push(type);
  return `${parts.join("-")}.apk`;
}

/**
 * The newest Android APK among `artifacts` (newest first): a newer AAB must
 * not hide it (`newestArtifactsPerPlatform` keeps both).
 */
export function installableAndroid(artifacts: PublicArtifact[]) {
  return artifacts.find(
    (x) => x.platform === "android" && /\.apk$/i.test(filenameOf(x)),
  );
}

/** The newest iOS build with an ad-hoc install URL; an App Store IPA never hides it. */
export function installableIos(artifacts: PublicArtifact[]) {
  return artifacts.find((x) => x.platform === "ios" && x.ios);
}

/**
 * The newest artifact of `kind` among `artifacts` (newest first), decision
 * #10: an Android kind is the `build_type` tag on an `.apk`; `ios-ad-hoc` is
 * an iOS build that carries an ad-hoc install URL.
 */
export function artifactOfKind(
  kind: ShareBuildKind,
  artifacts: PublicArtifact[],
): PublicArtifact | undefined {
  if (kind === "ios-ad-hoc")
    return artifacts.find((a) => a.platform === "ios" && a.ios);
  const type = kind === "android-debug" ? "debug" : "release";
  return artifacts.find(
    (a) =>
      a.platform === "android" &&
      a.tags.build_type === type &&
      /\.apk$/i.test(filenameOf(a)),
  );
}

/** How many of the platform's newest builds a kind link looks through. */
const KIND_SCAN = 100;

const isShareBuildKind = (k: string | null): k is ShareBuildKind =>
  (SHARE_BUILD_KINDS as readonly (string | null)[]).includes(k);

const publicView = (a: Parameters<typeof artifactView>[0]): PublicArtifact => {
  const { objectKey: _k, ...v } = artifactView(a);
  return v;
};

export function createShareLinkRoutes({
  listings,
  catalog,
  db,
  team,
  access,
  history,
  writeSlot,
  clock,
  audit,
  stage,
  baseUrl,
  webUrl,
  cdnBaseUrl,
}: ShareLinkRoutesOptions): AnyRoute[] {
  const origin = baseUrl.replace(/\/+$/, "");
  const web = webUrl.replace(/\/+$/, "");
  const pageUrl = (ref: string) => `${origin}/i/${ref}`;

  /** The app behind `{app}` plus the caller's standing (404 hides the rest). */
  const appWith = (ctx: RouteContext): Promise<ResourceAccess<"app">> =>
    access.projectResource(ctx, { kind: "app", id: ctx.params.app! }, {});

  const linkHistory = (
    app: CatalogAppRow,
    actorId: string,
    action: "resource.create" | "resource.delete",
    linkId: string,
  ) =>
    history(
      app.teamId,
      actorId,
      action,
      app.id,
      { resource: { kind: "share_link", id: linkId, name: app.name } },
      nowSec(clock),
    );

  /**
   * Resolves a `ref` to what it grants, or `undefined` for every case the
   * page must not tell apart (decision #1).
   */
  async function resolve(ref: string): Promise<SharedApp | undefined> {
    if (ref.length > REF_MAX) return undefined;
    const now = nowSec(clock);
    let appId: string;
    let link: ShareLinkRow | undefined;
    if (ref.startsWith("shr_")) {
      if (!SHARE_TOKEN.test(ref)) return undefined;
      link = await listings.findShareLinkByHash(sha256Hex(ref));
      if (!link || link.revokedAt !== null || link.expiresAt <= now)
        return undefined;
      appId = link.appId;
    } else {
      appId = ref;
    }
    const listing = await listings.findListing(appId);
    if (link) {
      // A takedown hides the app's token links too (decision #2); with no
      // listing row the record is read on its own.
      if (listing ? listing.takedown : await listings.findTakedown(appId))
        return undefined;
    } else if (!listing || listing.audience !== "public" || listing.takedown)
      return undefined;
    const app = await catalog.findApp(appId);
    if (!app?.teamId) return undefined;
    const pub =
      listing?.audience === "public" && !listing.takedown ? listing : undefined;
    const stored = link?.buildKind ?? null;
    // A kind this code does not know (a newer console wrote it) grants
    // nothing, never the wider newest-per-platform default.
    const kind = isShareBuildKind(stored) ? stored : null;
    const [names, artifacts] = await Promise.all([
      team.findTeamNamesByIds([app.teamId]),
      stored !== null && kind === null
        ? Promise.resolve([] as PublicArtifact[])
        : kind
          ? // An Android kind also carries the newest ad-hoc iOS build, for
            // an iPhone visitor (decision #13); an iOS kind only its own.
            Promise.all(
              (kind === "ios-ad-hoc"
                ? [kind]
                : [kind, "ios-ad-hoc" as const]
              ).map((k) => newestOfKind(app.id, k)),
            ).then((found) => found.flatMap((a) => a ?? []))
          : catalog
              .newestArtifactsPerPlatform([app.id])
              .then((rows) => rows.map(publicView)),
    ]);
    return {
      kind: link ? "token" : "public",
      appId: app.id,
      appName: app.name,
      // The link's own text was written for its recipients (decision #10). A
      // public listing's title and summary are publication text for anyone;
      // a `members` listing's are not, and an unlisted app's own description
      // is the team's, so a token link without text shows the app's name.
      title: link?.title ?? pub?.title ?? app.name,
      summary: link?.summary ?? pub?.summary ?? null,
      teamName: names[0]?.name ?? null,
      expiresAt: link ? link.expiresAt : null,
      topic: catalogTopicOf(stage, app.id) ?? null,
      buildKind: kind,
      image: appImageView(cdnBaseUrl, app),
      icon: appImageView(cdnBaseUrl, app, "icon"),
      artifacts,
    };
  }

  /**
   * The newest artifact of `kind`: it is among the platform's newest builds
   * unless the app uploaded more than `KIND_SCAN` other builds since.
   */
  async function newestOfKind(appId: string, kind: ShareBuildKind) {
    const rows = await catalog.listArtifacts(appId, {
      platform: kind === "ios-ad-hoc" ? "ios" : "android",
      take: KIND_SCAN,
    });
    return artifactOfKind(kind, rows.map(publicView));
  }

  async function linkViews(rows: ShareLinkRow[]) {
    const ids = [...new Set(rows.flatMap((r) => r.createdBy ?? []))];
    const members = new Map(
      (ids.length ? await db.findMembersByIds(ids) : []).map((m) => [
        m.id,
        m.githubLogin,
      ]),
    );
    const now = nowSec(clock);
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      buildKind: r.buildKind,
      title: r.title,
      createdBy:
        r.createdBy === null ? null : (members.get(r.createdBy) ?? null),
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      revokedAt: r.revokedAt,
      live: r.revokedAt === null && r.expiresAt > now,
    }));
  }

  return [
    // ---- the team's side ---------------------------------------------------
    defineRoute({
      method: "POST",
      path: "/catalog/apps/{app}/share-links",
      auth: true,
      body: shareLinkBody,
      handler: async (ctx) => {
        const { id, row: app, team } = await appWith(ctx);
        // A bare admin passes the member check; a token link to another
        // team's app is a larger act than reading it (decision #12).
        const seatless = await requireSeatlessReason(
          id,
          team.id,
          ctx.body.reason,
          access.memberTeamIds,
          "share another team's app",
        );
        await writeSlot(id);
        const now = nowSec(clock);
        // Count-then-insert: the write slot serialises one member, and two
        // members racing can overshoot the cap by one, which bounds nothing
        // that matters.
        const rows = await listings.countShareLinks(app.id);
        if (rows >= SHARE_LINK_ROWS_PER_APP)
          throw new AppError(
            "conflict",
            `too many share links kept (max ${SHARE_LINK_ROWS_PER_APP} per app, dead ones included until 30 days past their expiry)`,
            { details: { limit: SHARE_LINK_ROWS_PER_APP, value: rows } },
          );
        const live = await listings.countLiveShareLinks(app.id, now);
        if (live >= SHARE_LINKS_PER_APP)
          throw new AppError(
            "conflict",
            `too many live share links (max ${SHARE_LINKS_PER_APP} per app)`,
            { details: { limit: SHARE_LINKS_PER_APP, value: live } },
          );
        const token = `shr_${randomHex(16)}`;
        const row = {
          id: `shl_${ulid()}`,
          appId: app.id,
          tokenHash: sha256Hex(token),
          label: ctx.body.label || null,
          createdBy: id.subject,
          createdAt: now,
          expiresAt: now + ctx.body.expiresInDays * 86_400,
          buildKind: ctx.body.buildKind ?? null,
          title: ctx.body.title || null,
          summary: ctx.body.summary || null,
        };
        await listings.insertShareLink(row);
        await audit(id.subject, "catalog.share.create", app.id, {
          linkId: row.id,
          expiresInDays: ctx.body.expiresInDays,
          buildKind: row.buildKind,
          ...(seatless ? { reason: ctx.body.reason } : {}),
        });
        await linkHistory(app, id.subject, "resource.create", row.id);
        const [view] = await linkViews([{ ...row, revokedAt: null }]);
        // The only answer that ever carries the token.
        return json(
          { ...view, url: pageUrl(token) },
          { status: 201, noStore: true },
        );
      },
    }),
    {
      method: "GET",
      path: "/catalog/apps/{app}/share-links",
      auth: true,
      handler: async (ctx) => {
        const { row: app } = await appWith(ctx);
        const listing = await listings.findListing(app.id);
        return json(
          {
            links: await linkViews(await listings.listShareLinks(app.id)),
            // The permanent link, while the listing is public and standing.
            publicUrl:
              listing?.audience === "public" && !listing.takedown
                ? pageUrl(app.id)
                : null,
            limit: SHARE_LINKS_PER_APP,
          },
          { noStore: true },
        );
      },
    },
    {
      method: "DELETE",
      path: "/catalog/apps/{app}/share-links/{id}",
      auth: true,
      handler: async (ctx) => {
        const { id, row: app } = await appWith(ctx);
        await writeSlot(id);
        const r = await listings.revokeShareLink(
          app.id,
          ctx.params.id!,
          nowSec(clock),
        );
        if (r === "missing")
          throw new AppError("not_found", "share link not found");
        if (r === "revoked") {
          await audit(id.subject, "catalog.share.revoke", app.id, {
            linkId: ctx.params.id,
          });
          await linkHistory(app, id.subject, "resource.delete", ctx.params.id!);
        }
        return undefined;
      },
    },
    // ---- the recipient's side ----------------------------------------------
    {
      // The JSON twin the console app reads (decision #1).
      method: "GET",
      path: "/catalog/share/{ref}",
      auth: false,
      handler: async (ctx) => {
        const shared = await resolve(ctx.params.ref!);
        if (!shared) throw new AppError("not_found", "link not available");
        return json(shared, {
          noStore: true,
          headers: { "referrer-policy": "no-referrer" },
        });
      },
    },
    {
      // The bridge page (decision #5). Every failure is the same HTML page,
      // never a JSON error: a browser is on the other end.
      method: "GET",
      path: "/i/{ref}",
      auth: false,
      handler: async (ctx) => {
        const lang = shareLang(ctx.headers["accept-language"]);
        const ref = ctx.params.ref!;
        const shared = await resolve(ref);
        if (!shared) return renderShareUnavailable(lang);
        // The canonical form: the database collation would also resolve a
        // case or trailing-space variant of an app id.
        const url = pageUrl(shared.kind === "public" ? shared.appId : ref);
        const android = installableAndroid(shared.artifacts);
        const ios = installableIos(shared.artifacts);
        return renderSharePage(
          {
            title: shared.title,
            summary: shared.summary,
            buildKind: shared.buildKind,
            image: shared.image,
            teamName: shared.teamName,
            expiresAt: shared.expiresAt,
            pageUrl: url,
            android: android
              ? {
                  version: android.tags.version ?? null,
                  url: android.url,
                  filename: apkDownloadName({
                    name: shared.title,
                    version: android.tags.version,
                    buildType: android.tags.build_type,
                  }),
                }
              : null,
            ios: ios?.ios
              ? { version: ios.tags.version ?? null, url: ios.ios.installUrl }
              : null,
            installerUrl: `${web}/installer`,
            qrSvg: await pageQrSvg(url),
          },
          lang,
        );
      },
    },
  ];
}

/** Daily: drops links 30 days past their expiry (a revoked link included). */
export async function runShareLinkSweep({
  listings,
  clock,
  logger,
}: {
  listings: Pick<ListingsDb, "purgeShareLinks">;
  clock: Clock;
  logger: { info(msg: string, data?: Record<string, unknown>): void };
}): Promise<number> {
  const purged = await listings.purgeShareLinks(
    nowSec(clock) - SHARE_LINK_PURGE_SEC,
  );
  logger.info("share link sweep", { purged });
  return purged;
}
