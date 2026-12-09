import { APP_SORT_KEYS, ARTIFACT_SORT_KEYS } from "@yyt/console-db";
import {
  AppError,
  nowSec,
  randomHex,
  sha256Hex,
  type Clock,
  type Logger,
} from "@yyt/core";
import {
  CATALOG_PLATFORMS,
  type CatalogAppRow,
  type CatalogArtifactRow,
  type CatalogDb,
  type CatalogPendingUploadRow,
  type CatalogPlatform,
  type ListingRow,
  type ListingsDb,
  type TeamDb,
} from "@yyt/console-db";
import { defineRoute, type AnyRoute, type RouteContext } from "@yyt/http";
import { z } from "zod";
import { listParams, listQuery } from "./list-query.js";
import {
  ARTIFACT_MAX_BYTES,
  ARTIFACT_UPLOAD_URL_TTL_SEC,
  type ArtifactStore,
  uploadGrant,
} from "./artifact-store.js";
import {
  APP_IMAGE_CACHE_CONTROL,
  APP_IMAGE_MAX_BYTES,
  APP_IMAGE_TYPE,
  appImageBody,
  appImageCommitBody,
  appImageKey,
  appImagePrefix,
  appImageStagingKey,
  appImageUploadId,
  APP_IMAGE_SLOTS,
  type AppImageSlot,
  pngDimensions,
} from "./app-image.js";
import {
  storeLinksBody,
  storeLinksPatch,
  storeLinksView,
  storePageUrl,
} from "./store-links.js";
import { buildPreview, planDeletions } from "./catalog-cleanup.js";
import { requireRole } from "./identity.js";
import {
  IOS_AD_HOC,
  installUrl,
  manifestKey,
  manifestPlist,
  manifestUrlForPackageUrl,
} from "./ios-dist.js";
import { INSTALLER_APP_SETTING, resourceName } from "./team.js";
import type { TeamAccessHelpers, ResourceAccess } from "./team-access.js";
import {
  APPS_PER_PROJECT,
  type CrumbResolver,
  type ResourceHistory,
  asUploadOwner,
} from "./resources.js";
import type { PushPool } from "@yyt/push";
import type { Kv } from "@yyt/redis";
import {
  catalogTopicOf,
  queueCatalogPush,
  type CatalogPushSchedule,
} from "./catalog-push.js";
import { notifyNewArtifact } from "./slack.js";
import { createVersionLinker } from "./version-link.js";

/**
 * Legacy object keys start with the app *name*, so these would collide with
 * prefixes another owner already governs: `uploads` with the catalog staging
 * prefix (the sweep would delete its committed objects), `assets`/
 * `asset-uploads` with the game-asset resource, whose objects no retention
 * policy may touch, and `apps` with the id-based layout every new artifact
 * uses. Kept until the last `{name}/…` object is gone.
 */
const FORBIDDEN_APP_NAMES = new Set([
  "uploads",
  "assets",
  "asset-uploads",
  "apps",
]);

// ---- validation ------------------------------------------------------------

/** App names: the team-unique resource grammar (never id-shaped). */
const name = resourceName;
const description = z.string().max(2000);
const appPath = z.string().trim().min(1).max(200);
const keepRecent = z.number().int().min(1).max(100);

export const appCreateBody = z
  .object({ name, path: appPath, description: description.optional() })
  .strict();
export const appPatchBody = z
  .object({
    name: name.optional(),
    path: appPath.optional(),
    description: description.nullable().optional(),
    // Decision #14: the store link page's addresses and text.
    storeLinks: storeLinksBody.optional(),
  })
  .strict();
export const appSettingsBody = z
  .object({
    // Host-pinned: a free-form URL would let any member aim a blind
    // server-side POST (SSRF) at internal hosts via the commit notifier.
    slackHookUrl: z
      .string()
      .url()
      .startsWith("https://hooks.slack.com/")
      .max(500)
      .nullable()
      .optional(),
    slackChannel: z.string().max(100).nullable().optional(),
    messageTemplate: z.string().max(500).nullable().optional(),
    keepRecentVersions: keepRecent.optional(),
  })
  .strict();

const FILENAME = /^[a-zA-Z0-9][a-zA-Z0-9 ._+-]{0,127}$/;
const tagKey = /^[a-z0-9_]{1,50}$/;
export const uploadBody = z
  .object({
    platform: z.enum(CATALOG_PLATFORMS),
    filename: z.string().regex(FILENAME, "plain filename (max 128)"),
    size: z.number().int().positive().max(ARTIFACT_MAX_BYTES),
    tags: z
      .record(z.string().regex(tagKey), z.string().trim().min(1).max(500))
      .default({}),
  })
  .strict();
const artifactsQuery = listQuery(ARTIFACT_SORT_KEYS)
  .extend({
    platform: z.enum(CATALOG_PLATFORMS).optional(),
    limit: z.coerce.number().int().positive().max(1000).optional(),
  })
  .passthrough();
const appsQuery = listQuery(APP_SORT_KEYS).passthrough();
/** The cross-project app lists: sortable, and `artifacts=summary` embeds the newest artifact. */
const appListQuery = listQuery(APP_SORT_KEYS)
  .extend({
    artifacts: z.enum(["summary"]).optional(),
    platform: z.enum(CATALOG_PLATFORMS).optional(),
  })
  .passthrough();
const cleanupQuery = z
  .object({ dryRun: z.enum(["true", "false"]).optional() })
  .passthrough();

const COMMON_TAGS = new Set([
  "version",
  "stage",
  "build",
  "commit",
  "changelog",
  "package_type",
  "title",
]);
const PLATFORM_TAGS: Record<CatalogPlatform, readonly string[]> = {
  android: [
    "application_id",
    "build_type",
    "min_sdk",
    "target_sdk",
    "abi",
    "version_code",
  ],
  ios: [
    "bundle_id",
    "build_number",
    "distribution_method",
    "minimum_os_version",
    "url_scheme",
  ],
  bin: ["content_type", "sha256", "filename"],
  server: ["content_type", "sha256", "filename", "entrypoint", "type"],
  win32: ["arch", "sha256", "filename", "entrypoint"],
  osx: ["arch", "sha256", "filename", "entrypoint"],
  linux: ["arch", "sha256", "filename", "entrypoint"],
};
/** `url_scheme`: what the console app opens an installed iOS app with. */
const URL_SCHEME = /^[a-z][a-z0-9+.-]{1,31}$/;
/** Schemes iOS or the console app own: opening one would not reach the app. */
const URL_SCHEME_DENYLIST = new Set([
  "http",
  "https",
  "itms",
  "itms-services",
  "itms-apps",
  "itms-appss",
  "yytconsole",
  "tel",
  "telprompt",
  "sms",
  "mailto",
  "facetime",
  "facetime-audio",
  "maps",
  "shortcuts",
  "prefs",
  "app-settings",
  "file",
  "data",
  "javascript",
]);
const EXTENSIONS: Partial<Record<CatalogPlatform, readonly string[]>> = {
  android: [".apk", ".aab"],
  ios: [".ipa"],
};

/** Ported from the legacy catalog's upload-metadata validation. */
export function validateUploadMetadata(
  platform: CatalogPlatform,
  filename: string,
  tags: Record<string, string>,
): void {
  const bad = (m: string) => new AppError("bad_request", m);
  const exts = EXTENSIONS[platform];
  if (exts) {
    const dot = filename.lastIndexOf(".");
    const ext = dot >= 0 ? filename.slice(dot).toLowerCase() : "";
    if (!exts.includes(ext))
      throw bad(`${platform} artifacts must use ${exts.join(" or ")}`);
  }
  const allowed = new Set([...COMMON_TAGS, ...PLATFORM_TAGS[platform]]);
  for (const k of Object.keys(tags))
    if (!allowed.has(k))
      throw bad(`tag "${k}" is not allowed for platform ${platform}`);
  if (!tags.version?.trim()) throw bad('missing required tag "version"');
  if (tags.sha256 !== undefined && !/^[a-fA-F0-9]{64}$/.test(tags.sha256))
    throw bad('tag "sha256" must be a 64-character hex string');
  if (
    tags.build_type !== undefined &&
    !["debug", "release", "appbundle"].includes(tags.build_type)
  )
    throw bad('tag "build_type" must be one of: debug, release, appbundle');
  // The packaged Android versionCode (1..2100000000), as a decimal string.
  if (
    tags.version_code !== undefined &&
    !(
      /^[1-9][0-9]{0,9}$/.test(tags.version_code) &&
      Number(tags.version_code) <= 2_100_000_000
    )
  )
    throw bad('tag "version_code" must be an integer from 1 to 2100000000');
  if (tags.url_scheme !== undefined) {
    if (!URL_SCHEME.test(tags.url_scheme))
      throw bad(
        'tag "url_scheme" must be 2-32 chars of a-z, 0-9, "+", ".", "-", starting with a letter',
      );
    if (URL_SCHEME_DENYLIST.has(tags.url_scheme))
      throw bad(
        `tag "url_scheme" may not be the reserved "${tags.url_scheme}"`,
      );
  }
  if (platform === "ios" && tags.distribution_method !== undefined) {
    if (
      !["ad-hoc", "app-store", "development"].includes(tags.distribution_method)
    )
      throw bad(
        'tag "distribution_method" must be one of: ad-hoc, app-store, development',
      );
    if (tags.distribution_method === IOS_AD_HOC)
      for (const k of ["bundle_id", "build_number"])
        if (!tags[k]?.trim())
          throw bad(`missing required tag "${k}" for iOS ad-hoc artifacts`);
  }
}

// ---- helpers ---------------------------------------------------------------

export const APK_CONTENT_TYPE = "application/vnd.android.package-archive";

/** A picture as views show it: its CDN URL and what og:image needs. */
export function appImageView(
  cdnBaseUrl: string,
  a: Partial<Pick<CatalogAppRow, AppImageSlot>>,
  slot: AppImageSlot = "image",
) {
  const pic = a[slot];
  return pic
    ? {
        url: artifactUrl(cdnBaseUrl, pic.key),
        sha256: pic.sha256,
        width: pic.width,
        height: pic.height,
      }
    : null;
}

export function artifactUrl(cdnBaseUrl: string, objectKey: string): string {
  const base = cdnBaseUrl.replace(/\/+$/, "");
  const key = objectKey.replace(/^\/+|\/+$/g, "");
  return `${base}/${key.split("/").filter(Boolean).map(encodeURIComponent).join("/")}`;
}

function uploadObjectKey(uploadId: string, filename: string): string {
  return `uploads/${uploadId}/${filename}`;
}

/**
 * `apps/{appId}/{uploadId}/{filename}`: id-based, so renaming an app leaves
 * every stored URL valid, and the **whole** upload id, so two uploads can
 * never share a key (an 8-hex slice collided often enough to matter).
 * Rows from before 2026-08-26 keep their `{name}/{short}/{filename}` keys.
 */
export function finalObjectKey(
  app: Pick<CatalogAppRow, "id">,
  uploadId: string,
  filename: string,
): string {
  return `apps/${app.id}/${uploadId}/${filename}`;
}

/** The artifact as every route shows it; iOS ad-hoc rows carry their OTA links. */
export function artifactView(a: CatalogArtifactRow) {
  let ios;
  if (
    a.platform === "ios" &&
    a.tags.distribution_method === IOS_AD_HOC &&
    a.url
  ) {
    try {
      const manifestUrl = manifestUrlForPackageUrl(a.url);
      ios = { manifestUrl, installUrl: installUrl(manifestUrl) };
    } catch {
      ios = undefined; // legacy row with a non-https URL
    }
  }
  return {
    id: a.id,
    appId: a.appId,
    platform: a.platform,
    url: a.url,
    objectKey: a.objectKey,
    size: a.size,
    hash: a.hash,
    tags: a.tags,
    createdAt: a.createdAt,
    ...(ios ? { ios } : {}),
  };
}

export interface CatalogRoutesOptions {
  catalog: CatalogDb;
  /** The `members` listings naming the caller join the flattened summary list. */
  listings: ListingsDb;
  team: TeamDb;
  access: Pick<
    TeamAccessHelpers,
    "teamAccess" | "projectAccess" | "projectResource" | "memberSeats"
  >;
  crumbs: CrumbResolver;
  history: ResourceHistory;
  /** `undefined` = artifact storage not configured (upload routes answer 503). */
  artifacts?: ArtifactStore;
  /** `https://dev-d.yyt.life` — public CDN in front of the artifact bucket. */
  cdnBaseUrl: string;
  /** The console origin: the store link page's host (`storeUrl`). */
  baseUrl: string;
  clock: Clock;
  logger: Logger;
  audit: (
    actorId: string | null,
    action: string,
    target: string | null,
    detail?: unknown,
  ) => Promise<void>;
  /** Injectable for tests; Slack webhooks only. */
  fetchFn?: typeof fetch;
  /** Names the per-app FCM topic (`catalog-push.ts`). */
  stage: string;
  /** Omit on a stage without push: a commit then announces nothing. */
  pushPool?: PushPool;
  /** Holds each app's burst of uploads until its notice goes out. */
  kv: Kv;
  /**
   * Schedules a `catalogPush` run for one app's burst; omit = every
   * commit is announced on its own, right away.
   */
  catalogPushSchedule?: CatalogPushSchedule;
}

export function createCatalogRoutes({
  catalog,
  listings,
  team,
  access,
  crumbs,
  history,
  artifacts,
  cdnBaseUrl,
  baseUrl,
  clock,
  logger,
  audit,
  fetchFn,
  stage,
  pushPool,
  kv,
  catalogPushSchedule,
}: CatalogRoutesOptions): AnyRoute[] {
  const { teamAccess, projectAccess, projectResource, memberSeats } = access;
  const versions = createVersionLinker({ team, clock, logger });

  /** Deletes the app's `slot` objects except `keep`; failures are logged, not thrown. */
  async function pruneAppImages(
    appId: string,
    slot: AppImageSlot,
    keep: (string | undefined)[],
  ): Promise<void> {
    try {
      const store = requireStore();
      const stale = (await store.list(appImagePrefix(appId, slot)))
        .map((o) => o.key)
        .filter((k) => !keep.includes(k));
      if (stale.length > 0) {
        const { failed } = await store.deleteMany(stale);
        for (const f of failed)
          logger.warn("app image delete failed", { key: f.key, code: f.code });
      }
    } catch (e) {
      logger.warn("app image prune failed", { appId, slot, error: String(e) });
    }
  }

  function requireStore(): ArtifactStore {
    if (!artifacts)
      throw new AppError("unavailable", "artifact storage is not configured");
    return artifacts;
  }

  /**
   * The app behind `{app}` plus the caller's standing; 404 hides everything
   * else. **An id, and only an id** (`todo/17` P10, 2026-09-10).
   *
   * It used to fall back to a *name*, resolved across the caller's teams when
   * exactly one app matched, because the installed installer addressed
   * artifacts by name. That was the compatibility surface, and it is the one
   * `rules/security.md` flagged: a cross-team lookup on the read path of every
   * artifact route, where ambiguity had to be answered 404 rather than guessed.
   * Nothing else needed it — the SPA has only ever sent ids, and the CLI
   * resolves a name into an id itself through `GET /teams/{team}/catalog/apps`
   * before it calls (`cli/internal/cmd/context.go`, `app`).
   */
  async function appWith(
    ctx: RouteContext,
    write: boolean,
  ): Promise<ResourceAccess<"app">> {
    return projectResource(
      ctx,
      { kind: "app", id: ctx.params.app! },
      write ? { secret: true } : {},
    );
  }

  /** The app an upload belongs to; 404 rather than 403 so ids are not probeable. */
  async function uploadWith(
    ctx: RouteContext,
  ): Promise<ResourceAccess<"app"> & { upload: CatalogPendingUploadRow }> {
    const upload = await catalog.findPendingUpload(ctx.params.id!);
    if (!upload) throw new AppError("not_found", "upload not found");
    const a = await asUploadOwner(() =>
      projectResource(ctx, { kind: "app", id: upload.appId }, { secret: true }),
    );
    return { ...a, upload };
  }

  /** Names are unique within the team (`docs/decisions.md`). */
  async function requireFreeName(
    teamId: string,
    appName: string,
    exceptId?: string,
  ): Promise<void> {
    if (FORBIDDEN_APP_NAMES.has(appName.toLowerCase()))
      throw new AppError("bad_request", `app name "${appName}" is reserved`);
    const hit = await catalog.findAppByName(teamId, appName);
    if (hit && hit.id !== exceptId)
      throw new AppError(
        "conflict",
        `an app named "${appName}" already exists in this team`,
      );
  }

  const appHistory = (
    app: CatalogAppRow,
    actorId: string,
    action: "resource.create" | "resource.update" | "resource.delete",
    fields?: string[],
  ) =>
    history(
      app.teamId,
      actorId,
      action,
      app.id,
      {
        resource: { kind: "app", id: app.id, name: app.name },
        ...(fields ? { fields } : {}),
      },
      nowSec(clock),
    );

  /** Update → audit (field names only) → team history → the row as re-read. */
  async function applyAppPatch(
    app: CatalogAppRow,
    patch: Parameters<CatalogDb["updateApp"]>[1],
    actorId: string,
    action:
      | "catalog.app.update"
      | "catalog.app.settings"
      | `catalog.app.${AppImageSlot}`
      | `catalog.app.${AppImageSlot}.delete`,
  ): Promise<CatalogAppRow> {
    await catalog.updateApp(app.id, patch, nowSec(clock));
    await audit(actorId, action, app.id, { fields: Object.keys(patch) });
    await appHistory(app, actorId, "resource.update", Object.keys(patch));
    return (await catalog.findApp(app.id)) ?? app;
  }

  // ---- views ---------------------------------------------------------------

  /**
   * The FCM topic a new Android artifact is announced on. Every reader of an
   * app view gets it, so the console app never builds the name.
   */
  const topicOf = (appId: string) => catalogTopicOf(stage, appId);

  async function appViews(rows: CatalogAppRow[]) {
    const crumb = await crumbs(rows);
    return rows.map((a) => ({
      id: a.id,
      name: a.name,
      path: a.path,
      description: a.description,
      ...crumb(a),
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
      topic: topicOf(a.id),
      // The public preview image (decision *Catalog share links* #11).
      image: appImageView(cdnBaseUrl, a),
      // The store link page (#14): its icon, values and URL.
      icon: appImageView(cdnBaseUrl, a, "icon"),
      storeLinks: storeLinksView(a.storeLinks),
      storeUrl: storePageUrl(baseUrl, a),
      // Slack settings and retention stay behind /settings (members only).
    }));
  }
  const appView = async (a: CatalogAppRow) => (await appViews([a]))[0]!;

  // The hook URL is a bearer credential: always answered with no-store.
  const settingsResult = (a: CatalogAppRow) => ({
    statusCode: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
    body: JSON.stringify({
      slackHookUrl: a.slackHookUrl,
      slackChannel: a.slackChannel,
      messageTemplate: a.messageTemplate,
      keepRecentVersions: a.keepRecentVersions,
    }),
  });

  /**
   * `artifacts=summary`: what a list screen needs per app, in one query
   * instead of one `/artifacts` round trip per app — the newest artifact
   * (`platform` narrows), every distinct `application_id` and every distinct
   * iOS `bundle_id`. Build variants install under different ids, so an
   * installer must probe every id the app ever shipped. `artifacts` is the
   * newest build per platform plus the newest installable one
   * (`newestArtifactsPerPlatform`): `latestArtifact` alone is one build of
   * any platform under no filter, and a newer App Store IPA or AAB hides the
   * build a device installs (docs/decisions.md *Console app and push on
   * iOS* #2).
   */
  async function withSummary<V extends { id: string }>(
    apps: V[],
    platform: CatalogPlatform | undefined,
  ) {
    const filter = platform ? { platform } : {};
    const ids = apps.map((a) => a.id);
    const per = new Map<string, ReturnType<typeof artifactView>[]>();
    for (const a of await catalog.newestArtifactsPerPlatform(ids, filter)) {
      const list = per.get(a.appId) ?? [];
      list.push(artifactView(a));
      per.set(a.appId, list);
    }
    const summary = new Map(
      (await catalog.summarizeArtifacts(ids, filter)).map((s) => [
        s.appId,
        {
          latestArtifact: artifactView(s.latest),
          applicationIds: s.applicationIds,
          bundleIds: s.bundleIds,
        },
      ]),
    );
    return apps.map((app) => ({
      ...app,
      ...(summary.get(app.id) ?? {
        latestArtifact: null,
        applicationIds: [],
        bundleIds: [],
      }),
      artifacts: per.get(app.id) ?? [],
    }));
  }

  const uploadView = (u: CatalogPendingUploadRow) => ({
    id: u.id,
    appId: u.appId,
    platform: u.platform,
    filename: u.filename,
    status: u.status,
    artifactId: u.artifactId,
    createdAt: u.createdAt,
    expiresAt: u.expiresAt,
  });

  // ---- routes --------------------------------------------------------------

  /**
   * Upload, commit and delete for one picture slot (decisions #11, #14).
   * Presign straight to an app-scoped staging key, read it back at commit,
   * copy it to its hash-named CDN key, keep the one just replaced.
   */
  function pictureRoutes(slot: AppImageSlot): AnyRoute[] {
    const path = `/catalog/apps/{app}/${slot}`;
    return [
      defineRoute({
        method: "POST",
        path,
        auth: true,
        body: appImageBody,
        handler: async (ctx) => {
          const { row: app } = await appWith(ctx, true);
          const store = requireStore();
          // Staged under `uploads/` like an artifact: no row names it, so the
          // daily sweep deletes it unless the commit copies it out first.
          const key = appImageStagingKey(app.id, ctx.body.sha256, slot);
          const url = await store.presignPut({
            key,
            contentLength: ctx.body.size,
            contentType: APP_IMAGE_TYPE,
            sha256: ctx.body.sha256,
          });
          return uploadGrant({
            uploadId: appImageUploadId(app.id, ctx.body.sha256, slot),
            key,
            url,
            contentType: APP_IMAGE_TYPE,
            size: ctx.body.size,
            expiresAt: nowSec(clock) + ARTIFACT_UPLOAD_URL_TTL_SEC,
            sha256: ctx.body.sha256,
          });
        },
      }),
      defineRoute({
        method: "POST",
        path: `${path}/commit`,
        auth: true,
        body: appImageCommitBody,
        handler: async (ctx) => {
          const { id, row: app } = await appWith(ctx, true);
          const store = requireStore();
          const staged = appImageStagingKey(app.id, ctx.body.sha256, slot);
          const head = await store.head(staged);
          if (!head) throw new AppError("bad_request", `${slot} not uploaded`);
          const refuse = async (message: string): Promise<never> => {
            await store.delete(staged);
            throw new AppError("bad_request", message);
          };
          if (head.contentLength > APP_IMAGE_MAX_BYTES)
            return refuse(`${slot} is larger than 2 MB`);
          const bytes = await store.readRange(
            staged,
            0,
            head.contentLength - 1,
          );
          if (!bytes || sha256Hex(bytes) !== ctx.body.sha256)
            return refuse(`${slot} does not match its sha256`);
          const dims = pngDimensions(bytes, slot);
          if ("error" in dims) return refuse(dims.error);
          // The served object's headers are set here, not inherited from the
          // staging PUT (rules/security.md, Public CDN assets).
          const key = appImageKey(app.id, ctx.body.sha256, slot);
          await store.copy(staged, key, {
            contentType: APP_IMAGE_TYPE,
            cacheControl: APP_IMAGE_CACHE_CONTROL,
          });
          await store.delete(staged);
          const row = await applyAppPatch(
            app,
            { [slot]: { key, sha256: ctx.body.sha256, ...dims } },
            id.subject,
            `catalog.app.${slot}`,
          );
          // Keep the one just replaced (messenger cards already shared point
          // at it) and drop anything older, so an app holds at most two.
          await pruneAppImages(app.id, slot, [key, app[slot]?.key]);
          return appView(row);
        },
      }),
      {
        method: "DELETE",
        path,
        auth: true,
        handler: async (ctx) => {
          const { id, row: app } = await appWith(ctx, true);
          if (!app[slot]) return undefined;
          await applyAppPatch(
            app,
            { [slot]: null },
            id.subject,
            `catalog.app.${slot}.delete`,
          );
          await pruneAppImages(app.id, slot, []);
          return undefined;
        },
      },
    ];
  }

  return [
    // ---- apps --------------------------------------------------------------
    defineRoute({
      method: "GET",
      path: "/catalog/apps",
      auth: true,
      query: appListQuery,
      handler: async (ctx) => {
        // Every app of every team the caller is seated in: the CLI's
        // no-context listing and, with `artifacts=summary`, the console app's
        // whole list in one request (rules/architecture.md). `teams` is every
        // live seat, apps or not — resource views carry no standing of their
        // own. Permanent.
        const id = requireRole(ctx, "member");
        const seats = await memberSeats(id);
        const teams = seats.map((s) => ({
          id: s.id,
          name: s.name,
          role: s.role,
        }));
        if (ctx.query.artifacts !== "summary") {
          if (seats.length === 0) return { apps: [], teams };
          return {
            apps: await appViews(
              await catalog.listApps({
                ...listParams(ctx.query),
                teamIds: seats.map((s) => s.id),
              }),
            ),
            teams,
          };
        }
        // The summary list is the console app's one request, so it also
        // carries the `members` listings that name the caller (decision #5),
        // after the team's own apps and marked `access: "listing"`. One
        // crumb pass and one artifact summary cover both kinds of row.
        const seatIds = new Set(seats.map((s) => s.id));
        const own =
          seats.length === 0
            ? []
            : await catalog.listApps({
                ...listParams(ctx.query),
                teamIds: [...seatIds],
              });
        const named = await namedListingApps(
          listings,
          id.subject,
          seatIds,
          cdnBaseUrl,
        );
        const crumb = await crumbs([...own, ...named]);
        const rows = [
          ...own.map((a) => ({
            id: a.id,
            name: a.name,
            path: a.path,
            description: a.description,
            ...crumb(a),
            createdAt: a.createdAt,
            updatedAt: a.updatedAt,
            topic: topicOf(a.id),
            // The console app's avatar (#14, app pictures in lists).
            image: appImageView(cdnBaseUrl, a),
            icon: appImageView(cdnBaseUrl, a, "icon"),
            access: "team" as const,
          })),
          ...named.map((a) => ({
            id: a.id,
            name: a.name,
            path: a.path,
            description: a.description,
            ...crumb(a),
            createdAt: a.createdAt,
            updatedAt: a.updatedAt,
            topic: topicOf(a.id),
            image: a.image,
            icon: a.icon,
            access: a.access,
            listing: a.listing,
          })),
        ];
        return {
          apps: await withSummary(rows, ctx.query.platform),
          teams,
        };
      },
    }),
    defineRoute({
      method: "GET",
      path: "/teams/{team}/catalog/apps",
      auth: true,
      query: appListQuery,
      handler: async (ctx) => {
        // Every app of the team across its projects: app names are unique
        // within the team, so this is how the CLI turns a name into an app
        // (and its project) with only a team context. Permanent. Its
        // `artifacts=summary` serves app builds up to 1.5.3; later ones use
        // the flattened route.
        const a = await teamAccess(ctx, ctx.params.team!);
        const apps = await appViews(
          await catalog.listApps({
            ...listParams(ctx.query),
            teamId: a.team.id,
          }),
        );
        if (ctx.query.artifacts !== "summary") return { apps };
        return { apps: await withSummary(apps, ctx.query.platform) };
      },
    }),
    defineRoute({
      method: "GET",
      path: "/projects/{prj}/catalog/apps",
      auth: true,
      query: appsQuery,
      handler: async (ctx) => {
        const a = await projectAccess(ctx, ctx.params.prj!);
        return {
          apps: await appViews(
            await catalog.listApps({
              ...listParams(ctx.query),
              projectId: a.project.id,
            }),
          ),
        };
      },
    }),
    defineRoute({
      method: "POST",
      path: "/projects/{prj}/catalog/apps",
      auth: true,
      body: appCreateBody,
      handler: async (ctx) => {
        const a = await projectAccess(ctx, ctx.params.prj!, { secret: true });
        if (
          (await catalog.listApps({ projectId: a.project.id })).length >=
          APPS_PER_PROJECT
        )
          throw new AppError(
            "conflict",
            `too many apps (max ${APPS_PER_PROJECT} per project)`,
          );
        await requireFreeName(a.team.id, ctx.body.name);
        const appId = `ca_${randomHex(8)}`;
        await catalog.insertApp({
          id: appId,
          name: ctx.body.name,
          path: ctx.body.path,
          description: ctx.body.description ?? null,
          ownerId: a.id.subject,
          teamId: a.team.id,
          projectId: a.project.id,
          createdAt: nowSec(clock),
        });
        await audit(a.id.subject, "catalog.app.create", appId, {
          name: ctx.body.name,
          projectId: a.project.id,
        });
        const app = await catalog.findApp(appId);
        if (!app) throw new AppError("unavailable", "app vanished");
        await appHistory(app, a.id.subject, "resource.create");
        return {
          statusCode: 201,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify(await appView(app)),
        };
      },
    }),
    {
      method: "GET",
      path: "/catalog/apps/{app}",
      auth: true,
      handler: async (ctx) => appView((await appWith(ctx, false)).row),
    },
    defineRoute({
      method: "PATCH",
      path: "/catalog/apps/{app}",
      auth: true,
      body: appPatchBody,
      handler: async (ctx) => {
        const { id, row: app, team: o } = await appWith(ctx, true);
        const patch: Parameters<CatalogDb["updateApp"]>[1] = {};
        if (ctx.body.name !== undefined && ctx.body.name !== app.name) {
          await requireFreeName(o.id, ctx.body.name, app.id);
          patch.name = ctx.body.name;
        }
        if (ctx.body.path !== undefined) patch.path = ctx.body.path;
        if (ctx.body.description !== undefined)
          patch.description = ctx.body.description;
        if (ctx.body.storeLinks !== undefined) {
          const links = storeLinksPatch(app.storeLinks, ctx.body.storeLinks);
          if (links) patch.storeLinks = links;
        }
        // Nothing changes (a sync pushing the same values): no write, no
        // audit, no history (decision #14).
        if (Object.keys(patch).length === 0) return appView(app);
        return appView(
          await applyAppPatch(app, patch, id.subject, "catalog.app.update"),
        );
      },
    }),
    {
      method: "DELETE",
      path: "/catalog/apps/{app}",
      auth: true,
      handler: async (ctx) => {
        const { id, row: app } = await appWith(ctx, true);
        if ((await catalog.listArtifacts(app.id)).length > 0)
          throw new AppError(
            "conflict",
            "app has artifacts; delete them first",
          );
        await catalog.deleteApp(app.id);
        // The pictures are public on the CDN: they go with their app.
        if (artifacts)
          for (const slot of APP_IMAGE_SLOTS)
            await pruneAppImages(app.id, slot, []);
        await audit(id.subject, "catalog.app.delete", app.id, {
          name: app.name,
        });
        await appHistory(app, id.subject, "resource.delete");
        return undefined;
      },
    },
    // ---- the app's preview image (#11) and icon (#14): one pipeline --------
    ...APP_IMAGE_SLOTS.flatMap((slot) => pictureRoutes(slot)),
    {
      method: "GET",
      path: "/catalog/apps/{app}/settings",
      auth: true,
      handler: async (ctx) => settingsResult((await appWith(ctx, true)).row),
    },
    defineRoute({
      method: "PATCH",
      path: "/catalog/apps/{app}/settings",
      auth: true,
      body: appSettingsBody,
      handler: async (ctx) => {
        const { id, row: app } = await appWith(ctx, true);
        const patch: Parameters<CatalogDb["updateApp"]>[1] = {};
        if (ctx.body.slackHookUrl !== undefined)
          patch.slackHookUrl = ctx.body.slackHookUrl;
        if (ctx.body.slackChannel !== undefined)
          patch.slackChannel = ctx.body.slackChannel;
        if (ctx.body.messageTemplate !== undefined)
          patch.messageTemplate = ctx.body.messageTemplate;
        if (ctx.body.keepRecentVersions !== undefined)
          patch.keepRecentVersions = ctx.body.keepRecentVersions;
        // Never log the hook URL itself; history carries field names only.
        return settingsResult(
          await applyAppPatch(app, patch, id.subject, "catalog.app.settings"),
        );
      },
    }),
    // ---- artifacts ---------------------------------------------------------
    defineRoute({
      method: "GET",
      path: "/catalog/apps/{app}/artifacts",
      auth: true,
      query: artifactsQuery,
      handler: async (ctx) => {
        const { row: app } = await appWith(ctx, false);
        let rows = await catalog.listArtifacts(app.id, {
          ...listParams(ctx.query),
          platform: ctx.query.platform,
        });
        if (ctx.query.limit) rows = rows.slice(0, ctx.query.limit);
        return { artifacts: rows.map(artifactView) };
      },
    }),
    {
      method: "GET",
      path: "/catalog/apps/{app}/artifacts/{id}",
      auth: true,
      handler: async (ctx) => {
        const { row: app } = await appWith(ctx, false);
        const a = await catalog.findArtifact(ctx.params.id!);
        if (!a || a.appId !== app.id)
          throw new AppError("not_found", "artifact not found");
        return artifactView(a);
      },
    },
    defineRoute({
      method: "POST",
      path: "/catalog/apps/{app}/artifacts",
      auth: true,
      body: uploadBody,
      handler: async (ctx) => {
        const { id, row: app } = await appWith(ctx, true);
        const store = requireStore();
        validateUploadMetadata(
          ctx.body.platform,
          ctx.body.filename,
          ctx.body.tags,
        );
        const now = nowSec(clock);
        const uploadId = randomHex(16);
        await catalog.insertPendingUpload({
          id: uploadId,
          appId: app.id,
          platform: ctx.body.platform,
          tags: ctx.body.tags,
          filename: ctx.body.filename,
          createdAt: now,
          expiresAt: now + ARTIFACT_UPLOAD_URL_TTL_SEC,
        });
        const key = uploadObjectKey(uploadId, ctx.body.filename);
        const url = await store.presignPut({
          key,
          contentLength: ctx.body.size,
        });
        await audit(id.subject, "catalog.artifact.upload", app.id, {
          uploadId,
          platform: ctx.body.platform,
        });
        return uploadGrant({
          uploadId,
          key,
          url,
          contentType: "application/octet-stream",
          size: ctx.body.size,
          expiresAt: now + ARTIFACT_UPLOAD_URL_TTL_SEC,
        });
      },
    }),
    {
      method: "GET",
      path: "/catalog/uploads/{id}",
      auth: true,
      handler: async (ctx) => uploadView((await uploadWith(ctx)).upload),
    },
    {
      method: "POST",
      path: "/catalog/uploads/{id}/commit",
      auth: true,
      handler: async (ctx) => {
        const { id, row: app, upload } = await uploadWith(ctx);
        const store = requireStore();
        // A fresh commit ensures + links the version its tag names; a
        // repeated commit only reports what the first one made (an owner's
        // deletion must not be undone by a retry).
        const target = (a: CatalogArtifactRow) => ({
          projectId: app.projectId!,
          appId: app.id,
          tag: a.tags.version,
          artifactId: a.id,
        });
        // Idempotent: a duplicate commit returns the existing artifact.
        if (upload.status === "completed" && upload.artifactId) {
          const existing = await catalog.findArtifact(upload.artifactId);
          if (existing)
            return {
              ...artifactView(existing),
              version: app.projectId
                ? await versions.findArtifactLink(target(existing))
                : null,
            };
        }
        if (upload.status !== "pending")
          throw new AppError("conflict", `upload is ${upload.status}`);
        const now = nowSec(clock);
        if (now > upload.expiresAt)
          throw new AppError("conflict", "upload expired");
        const stagingKey = uploadObjectKey(upload.id, upload.filename);
        const obj = await store.head(stagingKey);
        if (!obj) throw new AppError("bad_request", "file was not uploaded");
        if (obj.contentLength <= 0 || obj.contentLength > ARTIFACT_MAX_BYTES)
          throw new AppError("bad_request", "uploaded file has a bad size");
        const finalKey = finalObjectKey(app, upload.id, upload.filename);
        const url = artifactUrl(cdnBaseUrl, finalKey);
        const tags = upload.tags ?? {};
        // The whole upload id: `art_{uploadId}` is a global primary key, and
        // the key it names carries the same id, so row and object agree.
        const artifactId = `art_${upload.id}`;
        // THE ROW IS THE CLAIM, taken before the object is written (the
        // assets rule, `rules/data.md`): a lost race then cannot overwrite a
        // live object, and the rollback is a row delete, not an orphan.
        try {
          await catalog.insertArtifact({
            id: artifactId,
            appId: app.id,
            platform: upload.platform,
            url,
            objectKey: finalKey,
            size: obj.contentLength,
            hash: obj.etag,
            tags,
            createdAt: now,
          });
        } catch (e) {
          // The id is derived from this upload, so a conflict is our own
          // earlier attempt that died between the claim and the copy: resume
          // it below rather than fail. Anything else is a real error.
          const existing = await catalog.findArtifact(artifactId);
          if (!existing || existing.appId !== app.id) throw e;
        }
        let manifest: string | null = null;
        try {
          // An APK is stored with the Android package type so every
          // Android browser treats the download as one (decisions *Catalog
          // share links* #6); the uploader's presigned type is a generic one.
          await store.copy(
            stagingKey,
            finalKey,
            /\.apk$/i.test(finalKey)
              ? { contentType: APK_CONTENT_TYPE }
              : undefined,
          );
          if (
            upload.platform === "ios" &&
            tags.distribution_method === IOS_AD_HOC
          ) {
            manifest = manifestKey(finalKey);
            await store.put(
              manifest,
              manifestPlist({
                packageUrl: url,
                bundleId: tags.bundle_id ?? "",
                bundleVersion: tags.build_number ?? "",
                title: app.name,
              }),
              "text/xml",
            );
          }
        } catch (e) {
          // A storage error is retryable, so the upload stays `pending` and
          // the same commit can be repeated. The claim is dropped only when
          // the object really is missing: a copy that succeeded before the
          // manifest write failed must keep its row, or the object under
          // `apps/` (which nothing sweeps) would be orphaned.
          const landed = await store.head(finalKey).catch(() => undefined);
          if (!landed)
            await catalog.deleteArtifact(artifactId).catch(() => undefined);
          if (manifest) await store.delete(manifest).catch(() => undefined);
          throw new AppError("unavailable", "artifact storage error", {
            cause: e,
          });
        }
        await catalog.updatePendingUpload(upload.id, {
          status: "completed",
          objectKey: finalKey,
          etag: obj.etag,
          artifactId,
        });
        await store.delete(stagingKey).catch(() => undefined);
        const a = await catalog.findArtifact(artifactId);
        if (!a) throw new AppError("unavailable", "artifact vanished");
        const version = app.projectId
          ? await versions.linkArtifact({ ...target(a), actorId: id.subject })
          : null;
        await audit(id.subject, "catalog.artifact.commit", artifactId, {
          appId: app.id,
          ...(version ? { versionId: version.id } : {}),
        });
        // Both notices are best effort and bounded; together, so the commit
        // waits for the slower one, not for their sum.
        await Promise.all([
          notifyNewArtifact({ app, artifact: a, fetchFn, logger }),
          queueCatalogPush({
            pool: pushPool,
            kv,
            schedule: catalogPushSchedule,
            stage,
            app,
            artifact: a,
            clock,
            logger,
          }),
        ]);
        return { ...artifactView(a), version };
      },
    },
    {
      method: "DELETE",
      path: "/catalog/apps/{app}/artifacts/{id}",
      auth: true,
      handler: async (ctx) => {
        const { id, row: app } = await appWith(ctx, true);
        const store = requireStore();
        const a = await catalog.findArtifact(ctx.params.id!);
        if (!a || a.appId !== app.id)
          throw new AppError("not_found", "artifact not found");
        // S3 first, best effort: the user asked for deletion, so the row goes
        // even when the object cleanup fails (idempotent to retry).
        await deleteArtifactObjects(store, a, logger);
        await catalog.deleteArtifact(a.id);
        await audit(id.subject, "catalog.artifact.delete", a.id, {
          appId: app.id,
        });
        return undefined;
      },
    },
    defineRoute({
      method: "POST",
      path: "/catalog/apps/{app}/artifacts/cleanup",
      auth: true,
      query: cleanupQuery,
      handler: async (ctx) => {
        // Members only, dry-run included: the preview reveals ids/versions.
        const { id, row: app } = await appWith(ctx, true);
        const store = requireStore();
        const rows = await catalog.listArtifacts(app.id);
        const planned = planDeletions(rows, app.keepRecentVersions);
        const preview = buildPreview(rows, app.keepRecentVersions, planned);
        if (ctx.query.dryRun === "true") return { dryRun: true, preview };
        let deleted = 0;
        let s3Failures = 0;
        for (const d of planned) {
          if (!(await deleteArtifactObjects(store, d.artifact, logger)))
            s3Failures++;
          await catalog.deleteArtifact(d.artifact.id);
          deleted++;
        }
        await audit(id.subject, "catalog.artifact.cleanup", app.id, {
          deleted,
          s3Failures,
        });
        return { executed: true, preview, deleted, s3Failures };
      },
    }),
    // ---- installer ---------------------------------------------------------
    {
      method: "GET",
      path: "/catalog/installer/downloads",
      auth: true,
      handler: async (ctx) => {
        requireRole(ctx, "member");
        // Which app is "the installer" is a platform setting, and it is served
        // only while its team is admin-locked: every member of that team can push
        // an APK here, and this route hands it to every device.
        const s = await team.getSetting(INSTALLER_APP_SETTING);
        const appId = typeof s?.value === "string" ? s.value : null;
        const app = appId ? await catalog.findApp(appId) : undefined;
        if (!app) return { downloads: [] };
        const o = app.teamId ? await team.findTeam(app.teamId) : undefined;
        if (!o?.adminLocked)
          throw new AppError(
            "unavailable",
            "the installer app's team is not admin-locked",
            { details: { reason: "installer_untrusted" } },
          );
        // The newest build per platform, newest first: a fresh APK must not
        // push the IPA out of the list (docs/decisions.md *Console app and
        // push on iOS* #5). Fields are additive so old app builds keep working.
        const rows = await catalog.newestArtifactsPerPlatform([app.id]);
        return {
          downloads: rows.map((a) => ({
            url: a.url,
            filename: a.objectKey
              ? (a.objectKey.split("/").pop() ?? a.url)
              : a.url,
            platform: a.platform,
            version: a.tags.version ?? null,
            applicationId: a.tags.application_id ?? null,
            bundleId: a.tags.bundle_id ?? null,
            buildNumber: a.tags.build_number ?? null,
            ios: artifactView(a).ios ?? null,
            createdAt: a.createdAt,
          })),
        };
      },
    },
  ];
}

/** Deletes the artifact object plus its iOS manifest; returns false on failure. */
export async function deleteArtifactObjects(
  store: ArtifactStore,
  a: CatalogArtifactRow,
  logger: Logger,
): Promise<boolean> {
  if (!a.objectKey) return true; // legacy row: object managed out of band
  try {
    await store.delete(a.objectKey);
    if (a.platform === "ios" && a.tags.distribution_method === IOS_AD_HOC)
      await store.delete(manifestKey(a.objectKey));
    return true;
  } catch (e) {
    logger.warn("artifact object delete failed", {
      artifactId: a.id,
      message: e instanceof Error ? e.message : String(e),
    });
    return false;
  }
}

/**
 * The app-list rows a viewer gains (decision #5): every `members` listing
 * naming the caller whose team the caller is not seated in, shaped like an
 * app view with `access: "listing"` so the console app lists it beside the
 * team's own apps — install and update, nothing else. `catalog.ts` merges
 * these into `GET /catalog/apps?artifacts=summary`.
 */
export async function namedListingApps(
  listings: ListingsDb,
  memberId: string,
  seatTeamIds: ReadonlySet<string>,
  cdnBaseUrl: string,
): Promise<
  Array<{
    id: string;
    name: string;
    path: string;
    description: string | null;
    ownerId: null;
    teamId: string;
    projectId: null;
    createdAt: number;
    updatedAt: number;
    access: "listing";
    /** The app's pictures, as app views carry them (#14, app pictures in lists). */
    image: ReturnType<typeof appImageView>;
    icon: ReturnType<typeof appImageView>;
    listing: {
      title: string;
      summary: string | null;
      tags: string[];
      audience: ListingRow["audience"];
    };
  }>
> {
  const rows = await listings.listListings({
    reader: { public: false, memberId },
  });
  return rows
    .filter((r) => !seatTeamIds.has(r.teamId))
    .map((r) => ({
      id: r.appId,
      name: r.appName,
      path: r.appPath,
      description: r.summary,
      ownerId: null,
      teamId: r.teamId,
      projectId: null,
      createdAt: r.publishedAt,
      updatedAt: r.updatedAt,
      access: "listing" as const,
      image: appImageView(cdnBaseUrl, r),
      icon: appImageView(cdnBaseUrl, r, "icon"),
      listing: {
        title: r.title,
        summary: r.summary,
        tags: r.tags,
        audience: r.audience,
      },
    }));
}
