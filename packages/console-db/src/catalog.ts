import { AppError } from "@yyt/core";
import {
  cmpBin,
  cmpCi,
  cmpNum,
  dir,
  enumRank,
  nullable,
  resourceKeys,
  resourceOrderBy,
  RESOURCE_SORT_KEYS,
  sortRows,
  type ListOrder,
  type ResourceSortKey,
} from "./list.js";
import { num, nul, run, type PrismaClient } from "./prisma.js";
import { Prisma } from "./generated/prisma/client.js";

export const CATALOG_PLATFORMS = [
  "android",
  "ios",
  "bin",
  "server",
  "win32",
  "osx",
  "linux",
] as const;
export type CatalogPlatform = (typeof CATALOG_PLATFORMS)[number];

export const APP_SORT_KEYS = RESOURCE_SORT_KEYS;
export type AppSortKey = ResourceSortKey;
/** `version` is the `version` tag inside `tags_json`, so it orders after the fetch. */
export const ARTIFACT_SORT_KEYS = [
  "version",
  "platform",
  "size",
  "createdAt",
] as const;
export type ArtifactSortKey = (typeof ARTIFACT_SORT_KEYS)[number];

const byId = (a: { id: string }, b: { id: string }) => cmpBin(a.id, b.id);
const ARTIFACT_KEYS = {
  version: (a: CatalogArtifactRow, b: CatalogArtifactRow) =>
    nullable(cmpBin)(a.tags.version ?? null, b.tags.version ?? null),
  platform: (a: CatalogArtifactRow, b: CatalogArtifactRow) =>
    enumRank(CATALOG_PLATFORMS)(a.platform, b.platform),
  size: (a: CatalogArtifactRow, b: CatalogArtifactRow) =>
    nullable(cmpNum)(a.size, b.size),
  createdAt: (a: CatalogArtifactRow, b: CatalogArtifactRow) =>
    cmpNum(a.createdAt, b.createdAt),
};
const artifactsNewestFirst = (a: CatalogArtifactRow, b: CatalogArtifactRow) =>
  b.createdAt - a.createdAt || b.id.localeCompare(a.id);

export const CATALOG_UPLOAD_STATUSES = [
  "pending",
  "completed",
  "failed",
] as const;
export type CatalogUploadStatus = (typeof CATALOG_UPLOAD_STATUSES)[number];

/*
 * The catalog's own permission model (groups, per-app/per-group grants,
 * pending logins, owner transfer, `debug_only`) was withdrawn on 2026-08-26
 * (docs/decisions.md *Teams and projects*): an app belongs to a
 * project and team membership is the only permission. The tables and columns
 * were dropped by `m0008_team_project_contract`.
 */

export interface CatalogAppRow {
  id: string;
  /** Unique within the team (case-insensitive). */
  name: string;
  /** Artifact key prefix under the distribution bucket. */
  path: string;
  description: string | null;
  /** Creator, kept for display; authorization is team membership (`teamId`). */
  ownerId: string | null;
  /** Null only for rows created before migration `6_org_project` was mapped. */
  teamId: string | null;
  projectId: string | null;
  slackHookUrl: string | null;
  slackChannel: string | null;
  messageTemplate: string | null;
  keepRecentVersions: number;
  createdAt: number;
  updatedAt: number;
  /** The public preview image (decision *Catalog share links* #11), or none. */
  image: CatalogAppImage | null;
  /** The square app icon (decision #14), or none. */
  icon: CatalogAppImage | null;
  /** The store link's values (decision #14); each key `null` when unset. */
  storeLinks: CatalogAppStoreLinks;
}

/** Decision #14: the store pages `/s/{appId}` sends a visitor to, and its text. */
export interface CatalogAppStoreLinks {
  android: string | null;
  ios: string | null;
  title: string | null;
  summary: string | null;
}

export const STORE_LINK_KEYS = ["android", "ios", "title", "summary"] as const;

export interface CatalogAppImage {
  /** CDN object key, `apps/{appId}/images/{sha256}.png`. */
  key: string;
  sha256: string;
  width: number;
  height: number;
}

export interface CatalogAppInput {
  id: string;
  name: string;
  path: string;
  description?: string | null;
  ownerId?: string | null;
  /** The project must belong to the team; the writer asserts it. */
  teamId: string;
  projectId: string;
  createdAt: number;
}

export interface CatalogAppPatch {
  name?: string;
  path?: string;
  description?: string | null;
  slackHookUrl?: string | null;
  slackChannel?: string | null;
  messageTemplate?: string | null;
  keepRecentVersions?: number;
  /** `null` clears the image. */
  image?: CatalogAppImage | null;
  /** `null` clears the icon. */
  icon?: CatalogAppImage | null;
  /** Per key: absent keeps, `null` clears. */
  storeLinks?: Partial<CatalogAppStoreLinks>;
}

export interface CatalogArtifactRow {
  id: string;
  appId: string;
  platform: CatalogPlatform;
  /** Public CDN URL (docs/decisions.md: direct links stay valid). */
  url: string;
  objectKey: string | null;
  size: number | null;
  hash: string | null;
  /** Free-form metadata (version, abi, buildType, …). */
  tags: Record<string, string>;
  createdAt: number;
}

export interface CatalogArtifactSummary {
  appId: string;
  latest: CatalogArtifactRow;
  /** Distinct `application_id` tags, ordered by their newest artifact. */
  applicationIds: string[];
  /** Distinct `bundle_id` tags of iOS artifacts, ordered the same way. */
  bundleIds: string[];
}

export interface CatalogArtifactInput {
  id: string;
  appId: string;
  platform: CatalogPlatform;
  url: string;
  objectKey?: string | null;
  size?: number | null;
  hash?: string | null;
  tags: Record<string, string>;
  createdAt: number;
}

export interface CatalogPendingUploadRow {
  id: string;
  appId: string;
  platform: CatalogPlatform;
  tags: Record<string, string> | null;
  filename: string;
  status: CatalogUploadStatus;
  objectKey: string | null;
  etag: string | null;
  artifactId: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface CatalogPendingUploadInput {
  id: string;
  appId: string;
  platform: CatalogPlatform;
  tags?: Record<string, string> | null;
  filename: string;
  createdAt: number;
  expiresAt: number;
}

export interface CatalogPendingUploadPatch {
  status?: CatalogUploadStatus;
  objectKey?: string | null;
  etag?: string | null;
  artifactId?: string | null;
}

/**
 * Binary catalog tables (migration v3, team-scoped since `6_org_project`).
 * Console is the only reader/writer. Deletes are hard: artifact rows mirror
 * S3 objects (the route deletes the object first), app deletion cascades
 * artifacts and uploads.
 */
export interface CatalogDb {
  insertApp(a: CatalogAppInput): Promise<void>;
  findApp(id: string): Promise<CatalogAppRow | undefined>;
  /** Case-insensitive name lookup within one team (`catalog_apps_team_name`). */
  findAppByName(
    teamId: string,
    name: string,
  ): Promise<CatalogAppRow | undefined>;
  /** Name ascending; `teamId`/`teamIds`/`projectId` narrow. */
  listApps(
    filter?: {
      teamId?: string;
      teamIds?: string[];
      projectId?: string;
    } & ListOrder<AppSortKey>,
  ): Promise<CatalogAppRow[]>;
  /**
   * Rows for a page of ids, in one query, by id ascending; unknown ids are
   * simply absent. A show entry page resolves up to `ENTRY_PAGE_MAX` targets
   * and the pool has one connection, so a per-entry `find` would be that many
   * serial round trips (`rules/data.md`). The caller indexes the result by id,
   * so the order is only here to make the contract deterministic.
   */
  listAppsByIds(ids: readonly string[]): Promise<CatalogAppRow[]>;
  updateApp(id: string, patch: CatalogAppPatch, at: number): Promise<boolean>;
  deleteApp(id: string): Promise<boolean>;

  insertArtifact(a: CatalogArtifactInput): Promise<void>;
  findArtifact(id: string): Promise<CatalogArtifactRow | undefined>;
  /**
   * Rows for a page of ids, in one query, by id ascending; unknown ids are
   * simply absent. A show entry page resolves up to `ENTRY_PAGE_MAX` targets
   * and the pool has one connection, so a per-entry `find` would be that many
   * serial round trips (`rules/data.md`). The caller indexes the result by id,
   * so the order is only here to make the contract deterministic.
   */
  listArtifactsByIds(ids: readonly string[]): Promise<CatalogArtifactRow[]>;
  /** Newest first; `platform` narrows. */
  /**
   * Newest first; `version` orders by the artifact's `version` tag (byte order, missing first).
   * `take` bounds the default newest-first read; the unauthenticated share page uses it.
   */
  listArtifacts(
    appId: string,
    filter?: {
      platform?: CatalogPlatform;
      take?: number;
    } & ListOrder<ArtifactSortKey>,
  ): Promise<CatalogArtifactRow[]>;
  /**
   * Per app (only apps that have at least one matching artifact): the newest
   * artifact and the distinct `application_id` tags, newest first. Lets a
   * list view embed per-app summaries without one round trip per app, and
   * without reading every artifact of the team into the Lambda: the MySQL
   * repository answers with a window function plus a grouped query.
   */
  summarizeArtifacts(
    appIds: string[],
    filter?: { platform?: CatalogPlatform },
  ): Promise<CatalogArtifactSummary[]>;
  /**
   * The newest artifact of every `(app, platform)` pair among `appIds`,
   * plus the newest one a device installs (`isDeviceInstallableArtifact`)
   * when a newer build is not — an App Store IPA or an AAB uploaded later
   * must not hide the ad-hoc IPA or the APK. At most two rows per pair,
   * newest first — what a listing publishes (docs/decisions.md *Catalog
   * listings* #1). One query, like `summarizeArtifacts`.
   */
  newestArtifactsPerPlatform(
    appIds: readonly string[],
    filter?: { platform?: CatalogPlatform },
  ): Promise<CatalogArtifactRow[]>;
  /** The app's newest artifact — the build a show entry pins (decision 5). */
  findNewestArtifact(appId: string): Promise<CatalogArtifactRow | undefined>;
  deleteArtifact(id: string): Promise<boolean>;

  /**
   * Presigned uploads use the object key `uploads/{id}/{filename}` so the
   * staging sweep can parse the pending-upload id back out of the key.
   */
  insertPendingUpload(u: CatalogPendingUploadInput): Promise<void>;
  findPendingUpload(id: string): Promise<CatalogPendingUploadRow | undefined>;
  updatePendingUpload(
    id: string,
    patch: CatalogPendingUploadPatch,
  ): Promise<boolean>;
  /** Hard-deletes rows whose `expires_at` passed and are not completed. */
  deleteExpiredUploads(now: number): Promise<number>;
}

/**
 * Whether the artifact is one a reader installs from its link: an Android
 * `.apk` that is not a debug build (debug builds are the owner's own and
 * never published, docs/decisions.md *Debug builds are the owner's own*),
 * or an iOS ad-hoc build (the one `artifactView` gives OTA links). The SQL
 * twin is `INSTALLABLE_SQL`; the console app's twin is
 * `ArtifactInfo.isInstallableOn`.
 */
export function isDeviceInstallableArtifact(
  a: Pick<CatalogArtifactRow, "platform" | "url" | "tags">,
): boolean {
  if (a.platform === "android")
    return /\.apk$/i.test(a.url) && a.tags.build_type !== "debug";
  if (a.platform === "ios") return a.tags.distribution_method === "ad-hoc";
  return false;
}

/** `isDeviceInstallableArtifact` over `catalog_artifacts` columns. */
const INSTALLABLE_SQL = Prisma.sql`case
  when platform = 'android' and lower(url) like '%.apk'
    and coalesce(json_unquote(json_extract(tags_json, '$.build_type')), '')
      <> 'debug'
    then 1
  when platform = 'ios'
    and json_unquote(json_extract(tags_json, '$.distribution_method')) = 'ad-hoc'
    then 1
  else 0 end`;

function parseTags(json: string): Record<string, string> {
  try {
    const v: unknown = JSON.parse(json);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const out: Record<string, string> = {};
      for (const [k, val] of Object.entries(v)) out[k] = String(val);
      return out;
    }
  } catch {
    /* tolerate legacy rows */
  }
  return {};
}

/** All four columns or none: a commit writes them together. */
export function imageOf(
  key: string | null,
  sha256: string | null,
  width: number | null,
  height: number | null,
): CatalogAppImage | null {
  return key && sha256 && width && height
    ? { key, sha256, width, height }
    : null;
}

export function createCatalogDb(prisma: PrismaClient): CatalogDb {
  const toApp = (r: {
    id: string;
    name: string;
    path: string;
    description: string | null;
    owner_id: string | null;
    team_id: string | null;
    project_id: string | null;
    slack_hook_url: string | null;
    slack_channel: string | null;
    message_template: string | null;
    keep_recent_versions: number;
    created_at: bigint | number;
    updated_at: bigint | number;
    image_key: string | null;
    image_sha256: string | null;
    image_width: number | null;
    image_height: number | null;
    store_android_url: string | null;
    store_ios_url: string | null;
    store_title: string | null;
    store_summary: string | null;
    icon_key: string | null;
    icon_sha256: string | null;
    icon_width: number | null;
    icon_height: number | null;
  }): CatalogAppRow => ({
    id: r.id,
    name: r.name,
    path: r.path,
    description: r.description,
    ownerId: r.owner_id,
    teamId: r.team_id,
    projectId: r.project_id,
    slackHookUrl: r.slack_hook_url,
    slackChannel: r.slack_channel,
    messageTemplate: r.message_template,
    keepRecentVersions: num(r.keep_recent_versions),
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
    // All four or none: the commit writes them together.
    image: imageOf(r.image_key, r.image_sha256, r.image_width, r.image_height),
    icon: imageOf(r.icon_key, r.icon_sha256, r.icon_width, r.icon_height),
    storeLinks: {
      android: r.store_android_url,
      ios: r.store_ios_url,
      title: r.store_title,
      summary: r.store_summary,
    },
  });
  const toArtifact = (r: {
    id: string;
    app_id: string;
    platform: string;
    url: string;
    object_key: string | null;
    size: bigint | number | null;
    hash: string | null;
    tags_json: string;
    created_at: bigint | number;
  }): CatalogArtifactRow => ({
    id: r.id,
    appId: r.app_id,
    platform: r.platform as CatalogPlatform,
    url: r.url,
    objectKey: r.object_key,
    size: nul(r.size),
    hash: r.hash,
    tags: parseTags(r.tags_json),
    createdAt: num(r.created_at),
  });
  const toUpload = (r: {
    id: string;
    app_id: string;
    platform: string;
    tags_json: string | null;
    filename: string;
    status: string;
    object_key: string | null;
    etag: string | null;
    artifact_id: string | null;
    created_at: bigint | number;
    expires_at: bigint | number;
  }): CatalogPendingUploadRow => ({
    id: r.id,
    appId: r.app_id,
    platform: r.platform as CatalogPlatform,
    tags: r.tags_json === null ? null : parseTags(r.tags_json),
    filename: r.filename,
    status: r.status as CatalogUploadStatus,
    objectKey: r.object_key,
    etag: r.etag,
    artifactId: r.artifact_id,
    createdAt: num(r.created_at),
    expiresAt: num(r.expires_at),
  });

  return {
    insertApp: (a) =>
      run(async () => {
        await prisma.catalog_apps.create({
          data: {
            id: a.id,
            name: a.name,
            path: a.path,
            description: a.description ?? null,
            owner_id: a.ownerId ?? null,
            team_id: a.teamId,
            project_id: a.projectId,
            keep_recent_versions: 3,
            created_at: a.createdAt,
            updated_at: a.createdAt,
          },
        });
      }),
    findApp: (id) =>
      run(async () => {
        const r = await prisma.catalog_apps.findUnique({ where: { id } });
        return r ? toApp(r) : undefined;
      }),
    findAppByName: (teamId, name) =>
      run(async () => {
        // `name` is `utf8mb4_unicode_ci`, so equality is already case-insensitive.
        const r = await prisma.catalog_apps.findFirst({
          where: { team_id: teamId, name },
        });
        return r ? toApp(r) : undefined;
      }),
    listApps: (filter = {}) =>
      run(async () =>
        (
          await prisma.catalog_apps.findMany({
            where: {
              ...(filter.teamId ? { team_id: filter.teamId } : {}),
              ...(filter.teamIds ? { team_id: { in: filter.teamIds } } : {}),
              ...(filter.projectId ? { project_id: filter.projectId } : {}),
            },
            orderBy: resourceOrderBy(filter),
          })
        ).map(toApp),
      ),
    listAppsByIds: (ids) =>
      run(async () =>
        ids.length === 0
          ? []
          : (
              await prisma.catalog_apps.findMany({
                where: { id: { in: [...ids] } },
                orderBy: { id: "asc" },
              })
            ).map(toApp),
      ),
    updateApp: (id, patch, at) =>
      run(async () => {
        const data: Record<string, string | number | boolean | null> = {
          updated_at: at,
        };
        if (patch.name !== undefined) data.name = patch.name;
        if (patch.path !== undefined) data.path = patch.path;
        if (patch.description !== undefined)
          data.description = patch.description;
        if (patch.slackHookUrl !== undefined)
          data.slack_hook_url = patch.slackHookUrl;
        if (patch.slackChannel !== undefined)
          data.slack_channel = patch.slackChannel;
        if (patch.messageTemplate !== undefined)
          data.message_template = patch.messageTemplate;
        if (patch.keepRecentVersions !== undefined)
          data.keep_recent_versions = patch.keepRecentVersions;
        for (const slot of ["image", "icon"] as const) {
          const v = patch[slot];
          if (v === undefined) continue;
          data[`${slot}_key`] = v?.key ?? null;
          data[`${slot}_sha256`] = v?.sha256 ?? null;
          data[`${slot}_width`] = v?.width ?? null;
          data[`${slot}_height`] = v?.height ?? null;
        }
        const links = patch.storeLinks ?? {};
        if (links.android !== undefined) data.store_android_url = links.android;
        if (links.ios !== undefined) data.store_ios_url = links.ios;
        if (links.title !== undefined) data.store_title = links.title;
        if (links.summary !== undefined) data.store_summary = links.summary;
        const r = await prisma.catalog_apps.updateMany({ where: { id }, data });
        return r.count > 0;
      }),
    deleteApp: (id) =>
      run(async () => {
        const r = await prisma.catalog_apps.deleteMany({ where: { id } });
        return r.count > 0;
      }),

    insertArtifact: (a) =>
      run(async () => {
        await prisma.catalog_artifacts.create({
          data: {
            id: a.id,
            app_id: a.appId,
            platform: a.platform,
            url: a.url,
            object_key: a.objectKey ?? null,
            size: a.size ?? null,
            hash: a.hash ?? null,
            tags_json: JSON.stringify(a.tags),
            created_at: a.createdAt,
          },
        });
      }),
    findArtifact: (id) =>
      run(async () => {
        const r = await prisma.catalog_artifacts.findUnique({ where: { id } });
        return r ? toArtifact(r) : undefined;
      }),
    listArtifactsByIds: (ids) =>
      run(async () =>
        ids.length === 0
          ? []
          : (
              await prisma.catalog_artifacts.findMany({
                where: { id: { in: [...ids] } },
                orderBy: { id: "asc" },
              })
            ).map(toArtifact),
      ),
    listArtifacts: (appId, filter = {}) =>
      run(async () => {
        const d = dir(filter);
        const rows = (
          await prisma.catalog_artifacts.findMany({
            where: {
              app_id: appId,
              ...(filter.platform ? { platform: filter.platform } : {}),
            },
            orderBy:
              filter.sort === "platform"
                ? [{ platform: d }, { id: d }]
                : filter.sort === "size"
                  ? [{ size: d }, { id: d }]
                  : filter.sort === "createdAt"
                    ? [{ created_at: d }, { id: d }]
                    : [
                        { created_at: "desc" as const },
                        { id: "desc" as const },
                      ],
            ...(filter.take !== undefined && !filter.sort
              ? { take: filter.take }
              : {}),
          })
        ).map(toArtifact);
        // The version tag lives inside `tags_json`, so it orders here.
        return filter.sort === "version"
          ? sortRows(rows, ARTIFACT_KEYS, filter, byId, artifactsNewestFirst)
          : rows;
      }),
    summarizeArtifacts: (appIds, filter = {}) =>
      run(async () => {
        if (appIds.length === 0) return [];
        const where = Prisma.sql`app_id in (${Prisma.join(appIds)})${
          filter.platform
            ? Prisma.sql` and platform = ${filter.platform}`
            : Prisma.empty
        }`;
        // Newest per app: the same (created_at desc, id desc) order
        // `listArtifacts` uses. The derived table carries ids only so the
        // window sort never spools `tags_json` into a temp table; the join
        // then reads the winners by primary key.
        const latest = await prisma.$queryRaw<
          Parameters<typeof toArtifact>[0][]
        >`select a.id, a.app_id, a.platform, a.url, a.object_key, a.size, a.hash,
                 a.tags_json, a.created_at
          from (select id, row_number() over (
                  partition by app_id order by created_at desc, id desc) as rn
                from catalog_artifacts where ${where}) t
          join catalog_artifacts a on a.id = t.id
          where t.rn = 1`;
        // Distinct `application_id` (any platform) and `bundle_id` (iOS
        // rows) per app in one statement, each id represented by its newest
        // artifact and ordered by that artifact — what the fake computes by
        // walking the rows newest first. Partitioning on the bytes keeps ids
        // case-sensitive (Android application ids are; a `char` expression
        // would collate `_ci`); the `char` cast keeps the driver from
        // returning the JSON scalar as a Buffer. A `tags_json` that is not a
        // JSON object yields NULL here (MariaDB warns rather than errors).
        const ids = await prisma.$queryRaw<
          { kind: string; app_id: string; value: string }[]
        >`select kind, app_id, value
          from (select 'a' as kind, app_id, created_at, id,
                  cast(json_unquote(json_extract(tags_json, '$.application_id'))
                       as char character set utf8mb4) as value,
                  row_number() over (
                    partition by app_id,
                      cast(json_unquote(json_extract(tags_json, '$.application_id')) as binary)
                    order by created_at desc, id desc) as rn
                from catalog_artifacts where ${where}
                union all
                select 'b' as kind, app_id, created_at, id,
                  cast(json_unquote(json_extract(tags_json, '$.bundle_id'))
                       as char character set utf8mb4) as value,
                  row_number() over (
                    partition by app_id,
                      cast(json_unquote(json_extract(tags_json, '$.bundle_id')) as binary)
                    order by created_at desc, id desc) as rn
                from catalog_artifacts where ${where} and platform = 'ios') t
          where rn = 1 and value is not null and value <> ''
          order by created_at desc, id desc`;
        const byApp = new Map<string, CatalogArtifactSummary>();
        for (const r of latest)
          byApp.set(r.app_id, {
            appId: r.app_id,
            latest: toArtifact(r),
            applicationIds: [],
            bundleIds: [],
          });
        for (const r of ids) {
          const s = byApp.get(r.app_id);
          if (!s) continue;
          (r.kind === "b" ? s.bundleIds : s.applicationIds).push(r.value);
        }
        return [...byApp.values()];
      }),
    newestArtifactsPerPlatform: (appIds, filter = {}) =>
      run(async () => {
        if (appIds.length === 0) return [];
        const where = Prisma.sql`app_id in (${Prisma.join([...appIds])})${
          filter.platform
            ? Prisma.sql` and platform = ${filter.platform}`
            : Prisma.empty
        }`;
        // Same shape as `summarizeArtifacts`' winner query, ranked twice:
        // per platform (the newest build) and per platform and
        // installability (the newest installable build); the join reads the
        // winners by primary key.
        const rows = await prisma.$queryRaw<
          Parameters<typeof toArtifact>[0][]
        >`select a.id, a.app_id, a.platform, a.url, a.object_key, a.size, a.hash,
                 a.tags_json, a.created_at
          from (select id, inst,
                  row_number() over (
                    partition by app_id, platform
                    order by created_at desc, id desc) as rn,
                  row_number() over (
                    partition by app_id, platform, inst
                    order by created_at desc, id desc) as rn_inst
                from (select id, app_id, platform, created_at,
                        ${INSTALLABLE_SQL} as inst
                      from catalog_artifacts where ${where}) c) t
          join catalog_artifacts a on a.id = t.id
          where t.rn = 1 or (t.inst = 1 and t.rn_inst = 1)
          order by a.created_at desc, a.id desc`;
        return rows.map(toArtifact);
      }),
    findNewestArtifact: (appId) =>
      run(async () => {
        const r = await prisma.catalog_artifacts.findFirst({
          where: { app_id: appId },
          orderBy: [{ created_at: "desc" }, { id: "desc" }],
        });
        return r ? toArtifact(r) : undefined;
      }),
    deleteArtifact: (id) =>
      run(async () => {
        const r = await prisma.catalog_artifacts.deleteMany({ where: { id } });
        return r.count > 0;
      }),

    insertPendingUpload: (u) =>
      run(async () => {
        await prisma.catalog_pending_uploads.create({
          data: {
            id: u.id,
            app_id: u.appId,
            platform: u.platform,
            tags_json: u.tags == null ? null : JSON.stringify(u.tags),
            filename: u.filename,
            status: "pending",
            created_at: u.createdAt,
            expires_at: u.expiresAt,
          },
        });
      }),
    findPendingUpload: (id) =>
      run(async () => {
        const r = await prisma.catalog_pending_uploads.findUnique({
          where: { id },
        });
        return r ? toUpload(r) : undefined;
      }),
    updatePendingUpload: (id, patch) =>
      run(async () => {
        const data: Record<string, string | null> = {};
        if (patch.status !== undefined) data.status = patch.status;
        if (patch.objectKey !== undefined) data.object_key = patch.objectKey;
        if (patch.etag !== undefined) data.etag = patch.etag;
        if (patch.artifactId !== undefined) data.artifact_id = patch.artifactId;
        if (Object.keys(data).length === 0) return false;
        const r = await prisma.catalog_pending_uploads.updateMany({
          where: { id },
          data,
        });
        if (r.count > 0) return true;
        // An identical retry (duplicate commit racing itself) may count as
        // unchanged depending on driver flags; re-check.
        const row = await prisma.catalog_pending_uploads.findUnique({
          where: { id },
          select: { id: true },
        });
        return row !== null;
      }),
    deleteExpiredUploads: (now) =>
      run(async () => {
        const r = await prisma.catalog_pending_uploads.deleteMany({
          where: { expires_at: { lte: now }, status: { not: "completed" } },
        });
        return r.count;
      }),
  };
}

/** In-memory `CatalogDb` with the same contract as the MySQL repository. */
export function createMemoryCatalogDb(
  memberExists: (id: string) => boolean = () => true,
  deps: {
    loginOf?: (id: string) => string;
    /** The `ON DELETE CASCADE` into the listing tables (`createMemoryListingsDb().appDeleted`). */
    appDeleted?: (id: string) => void;
  } = {},
): CatalogDb & {
  apps: Map<string, CatalogAppRow>;
  artifacts: Map<string, CatalogArtifactRow>;
  uploads: Map<string, CatalogPendingUploadRow>;
} {
  const apps = new Map<string, CatalogAppRow>();
  const artifacts = new Map<string, CatalogArtifactRow>();
  const uploads = new Map<string, CatalogPendingUploadRow>();
  const conflict = () => new AppError("conflict", "duplicate key");
  const fk = () => new AppError("unavailable", "database error");
  /** MariaDB utf8mb4 default collation compares case-insensitively. */
  const eqI = (a: string | null, b: string | null) =>
    a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
  const checkOwner = (ownerId: string | null | undefined) => {
    if (ownerId != null && !memberExists(ownerId)) throw fk();
  };
  const byName = <T extends { name: string; id: string }>(a: T, b: T) =>
    cmpCi(a.name, b.name) || cmpBin(a.id, b.id);
  const loginOf = deps.loginOf ?? ((id: string) => id);
  /** Mirrors `catalog_apps_team_name`: unique per team, case-insensitive. */
  const nameTaken = (teamId: string, name: string, exceptId?: string) =>
    [...apps.values()].some(
      (x) => x.id !== exceptId && x.teamId === teamId && eqI(x.name, name),
    );
  return {
    apps,
    artifacts,
    uploads,
    insertApp: async (a) => {
      if (apps.has(a.id) || nameTaken(a.teamId, a.name)) throw conflict();
      checkOwner(a.ownerId);
      apps.set(a.id, {
        id: a.id,
        name: a.name,
        path: a.path,
        description: a.description ?? null,
        ownerId: a.ownerId ?? null,
        teamId: a.teamId,
        projectId: a.projectId,
        slackHookUrl: null,
        slackChannel: null,
        messageTemplate: null,
        keepRecentVersions: 3,
        createdAt: a.createdAt,
        updatedAt: a.createdAt,
        image: null,
        icon: null,
        storeLinks: { android: null, ios: null, title: null, summary: null },
      });
    },
    findApp: async (id) => {
      const a = apps.get(id);
      return a && { ...a };
    },
    findAppByName: async (teamId, name) => {
      const a = [...apps.values()].find(
        (x) => x.teamId === teamId && eqI(x.name, name),
      );
      return a && { ...a };
    },
    listApps: async (filter = {}) =>
      sortRows(
        [...apps.values()]
          .filter(
            (a) =>
              (!filter.teamId || a.teamId === filter.teamId) &&
              (!filter.teamIds ||
                (a.teamId !== null && filter.teamIds.includes(a.teamId))) &&
              (!filter.projectId || a.projectId === filter.projectId),
          )
          .map((a) => ({ ...a })),
        resourceKeys(loginOf),
        filter,
        byId,
        byName,
      ),
    listAppsByIds: async (ids) =>
      [...ids].sort().flatMap((id) => {
        const a = apps.get(id);
        return a ? [{ ...a }] : [];
      }),
    updateApp: async (id, patch, at) => {
      const a = apps.get(id);
      if (!a) return false;
      if (
        patch.name !== undefined &&
        a.teamId !== null &&
        nameTaken(a.teamId, patch.name, id)
      )
        throw conflict();
      const next = { ...a, updatedAt: at };
      for (const k of Object.keys(patch) as Array<keyof CatalogAppPatch>) {
        if (patch[k] !== undefined)
          (next as Record<string, unknown>)[k] = patch[k];
      }
      // A fresh object, as the database gives every reader.
      if (patch.image) next.image = { ...patch.image };
      if (patch.icon) next.icon = { ...patch.icon };
      // Per key, like the columns: an absent key keeps its value.
      next.storeLinks = { ...a.storeLinks };
      for (const k of STORE_LINK_KEYS)
        if (patch.storeLinks?.[k] !== undefined)
          next.storeLinks[k] = patch.storeLinks[k];
      apps.set(id, next);
      return true;
    },
    deleteApp: async (id) => {
      if (!apps.delete(id)) return false;
      for (const [k, a] of artifacts) if (a.appId === id) artifacts.delete(k);
      for (const [k, u] of uploads) if (u.appId === id) uploads.delete(k);
      deps.appDeleted?.(id);
      return true;
    },

    insertArtifact: async (a) => {
      if (artifacts.has(a.id)) throw conflict();
      if (!apps.has(a.appId)) throw fk();
      artifacts.set(a.id, {
        id: a.id,
        appId: a.appId,
        platform: a.platform,
        url: a.url,
        objectKey: a.objectKey ?? null,
        size: a.size ?? null,
        hash: a.hash ?? null,
        tags: { ...a.tags },
        createdAt: a.createdAt,
      });
    },
    findArtifact: async (id) => {
      const a = artifacts.get(id);
      return a && { ...a, tags: { ...a.tags } };
    },
    listArtifactsByIds: async (ids) =>
      [...ids].sort().flatMap((id) => {
        const a = artifacts.get(id);
        return a ? [{ ...a }] : [];
      }),
    listArtifacts: async (appId, filter = {}) =>
      sortRows(
        [...artifacts.values()]
          .filter(
            (a) =>
              a.appId === appId &&
              (!filter.platform || a.platform === filter.platform),
          )
          .map((a) => ({ ...a, tags: { ...a.tags } })),
        ARTIFACT_KEYS,
        filter,
        byId,
        artifactsNewestFirst,
      ).slice(
        0,
        filter.take !== undefined && !filter.sort ? filter.take : undefined,
      ),
    summarizeArtifacts: async (appIds, filter = {}) => {
      const rows = [...artifacts.values()]
        .filter(
          (a) =>
            appIds.includes(a.appId) &&
            (!filter.platform || a.platform === filter.platform),
        )
        .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
      const byApp = new Map<string, CatalogArtifactSummary>();
      for (const a of rows) {
        let s = byApp.get(a.appId);
        if (!s) {
          s = {
            appId: a.appId,
            latest: { ...a, tags: { ...a.tags } },
            applicationIds: [],
            bundleIds: [],
          };
          byApp.set(a.appId, s);
        }
        const id = a.tags.application_id;
        if (id && !s.applicationIds.includes(id)) s.applicationIds.push(id);
        const bundle = a.platform === "ios" ? a.tags.bundle_id : undefined;
        if (bundle && !s.bundleIds.includes(bundle)) s.bundleIds.push(bundle);
      }
      return [...byApp.values()];
    },
    newestArtifactsPerPlatform: async (appIds, filter = {}) => {
      const seen = new Set<string>();
      return [...artifacts.values()]
        .filter(
          (a) =>
            appIds.includes(a.appId) &&
            (!filter.platform || a.platform === filter.platform),
        )
        .sort(artifactsNewestFirst)
        .filter((a) => {
          const k = `${a.appId}/${a.platform}`;
          const ki = `${k}/installable`;
          const newest = !seen.has(k);
          const installable = isDeviceInstallableArtifact(a) && !seen.has(ki);
          seen.add(k);
          if (isDeviceInstallableArtifact(a)) seen.add(ki);
          return newest || installable;
        })
        .map((a) => ({ ...a, tags: { ...a.tags } }));
    },
    findNewestArtifact: async (appId) => {
      const a = [...artifacts.values()]
        .filter((x) => x.appId === appId)
        .sort((x, y) => y.createdAt - x.createdAt || (x.id < y.id ? 1 : -1))[0];
      return a && { ...a };
    },
    deleteArtifact: async (id) => artifacts.delete(id),

    insertPendingUpload: async (u) => {
      if (uploads.has(u.id)) throw conflict();
      if (!apps.has(u.appId)) throw fk();
      uploads.set(u.id, {
        id: u.id,
        appId: u.appId,
        platform: u.platform,
        tags: u.tags == null ? null : { ...u.tags },
        filename: u.filename,
        status: "pending",
        objectKey: null,
        etag: null,
        artifactId: null,
        createdAt: u.createdAt,
        expiresAt: u.expiresAt,
      });
    },
    findPendingUpload: async (id) => {
      const u = uploads.get(id);
      return u && { ...u, tags: u.tags && { ...u.tags } };
    },
    updatePendingUpload: async (id, patch) => {
      const u = uploads.get(id);
      if (!u) return false;
      if (
        patch.status === undefined &&
        patch.objectKey === undefined &&
        patch.etag === undefined &&
        patch.artifactId === undefined
      )
        return false;
      uploads.set(id, {
        ...u,
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.objectKey !== undefined
          ? { objectKey: patch.objectKey }
          : {}),
        ...(patch.etag !== undefined ? { etag: patch.etag } : {}),
        ...(patch.artifactId !== undefined
          ? { artifactId: patch.artifactId }
          : {}),
      });
      return true;
    },
    deleteExpiredUploads: async (now) => {
      let n = 0;
      for (const [k, u] of uploads)
        if (u.expiresAt <= now && u.status !== "completed") {
          uploads.delete(k);
          n++;
        }
      return n;
    },
  };
}
