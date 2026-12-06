import type {
  ListParams,
  ApiToken,
  AuditDetail,
  AuditFilter,
  AuditRow,
  ShotGrant,
  ShotUpload,
  ShowAcl,
  ShowDetail,
  ShowEntry,
  ShowEntryDetail,
  ShowGrant,
  ShowSubmittable,
  ShowSummary,
  ShowTargetKind,
  AdminLimitRequestPage,
  AssetBundle,
  AssetBundleDetail,
  AssetBundleKey,
  Tracer,
  TracerDetail,
  TracerDrop,
  TracerEventDetail,
  TracerEventQuery,
  TracerEventRow,
  TracerIssue,
  TracerIssueQuery,
  TracerLog,
  TracerLogQuery,
  TracerPage,
  TracerReadTicket,
  TracerTimeline,
  TracerUsageRow,
  AssetBundleMode,
  AssetDeleteProgress,
  AssetFileDeleteResult,
  AssetFilePage,
  AssetLiveFilePage,
  AssetVersionPage,
  CursorPage,
  Site,
  SiteDeploy,
  SiteDeployGrant,
  SiteDetail,
  SiteNameRecord,
  AssetFile,
  AssetUploadGrant,
  CatalogApp,
  CatalogPictureSlot,
  StoreLinks,
  CatalogArtifact,
  CatalogArtifactCommit,
  CatalogCleanupResult,
  CatalogPlatform,
  CatalogSettings,
  CatalogUploadGrant,
  Channel,
  ChannelKind,
  ChannelDocKey,
  ChannelRedisUser,
  Comment,
  Discussion,
  DiscussionDetail,
  EventDetail,
  EventInput,
  EventPoster,
  EventRevision,
  EventSummary,
  HistoryPage,
  InstallerAppSetting,
  InstallerDownload,
  Issue,
  IssueDetail,
  IssueStatus,
  KvCollection,
  KvCollectionDetail,
  KvCollectionWrite,
  KvEntry,
  KvEntryPage,
  KvEntryPutInput,
  KvEntryPutResult,
  KvEntryQuery,
  KitConfig,
  KvScope,
  LbOrder,
  LbPeriod,
  LbRule,
  LbOwnerScore,
  LbScorePage,
  LbScoreQuery,
  LbSubmit,
  Leaderboard,
  LeaderboardDetail,
  LeaderboardWrite,
  LimitOverrideResult,
  LimitRequest,
  LimitRequestInput,
  LimitRequestPage,
  LimitRequestQuery,
  LimitRequestStatus,
  LimitScopeKind,
  LimitValue,
  LimitsView,
  Me,
  Member,
  PosterUpload,
  Project,
  ProjectDetail,
  PushBroadcastInput,
  PushChannelStats,
  PushJob,
  PushJobInput,
  PushJobPage,
  PushJobSubmitResult,
  PushPoolView,
  PushReportLink,
  PushSweepView,
  PushTemplate,
  PushTemplateInput,
  PushTemplateList,
  PushUploadGrant,
  PushUploadPage,
  RemoveMemberResult,
  Team,
  TeamDetail,
  TeamMember,
  Version,
  VersionDetail,
  VersionLink,
  VersionLinkInput,
  AdminCatalogListing,
  CatalogListing,
  CatalogListingTakedown,
  CatalogListingViewer,
  CreatedShareLink,
  ListingAudience,
  ShareLinkDays,
  ShareBuildKind,
  ShareLinkList,
  ListingListParams,
  PublicListing,
} from "./types";
import { fileSha256 } from "./lib/pushCampaign";

/** How many 202 rounds a bundle or version delete repeats before giving up. */
export const ASSET_DELETE_ROUNDS = 20;

/** Error body shape of `@yyt/http`: `{ error: { code, message, details? } }`. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ApiClientOptions {
  /** `""` = same origin; the session cookie is `__Host-`, so the API must be same-origin (the dev server proxies it). */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Called on any 401 outside `me()`: the session expired mid-use. */
  onUnauthorized?: () => void;
  /** Milliseconds; the read-ticket clock (tests). */
  now?: () => number;
}

/** A read ticket is renewed this long before it expires. */
export const TRACER_TICKET_EARLY_MS = 60_000;

async function parseError(res: Response): Promise<ApiError> {
  let code = "http_error";
  let message = `${res.status} ${res.statusText}`.trim();
  let details: unknown;
  try {
    const body = (await res.json()) as {
      error?: { code?: string; message?: string; details?: unknown };
    };
    if (body.error) {
      code = body.error.code ?? code;
      message = body.error.message ?? message;
      details = body.error.details;
    }
  } catch {
    // non-JSON body (gateway HTML etc.)
  }
  return new ApiError(res.status, code, message, details);
}

export function createApiClient({
  baseUrl = "",
  fetch: fetchImpl = (...a) => fetch(...a),
  onUnauthorized,
  now = () => Date.now(),
}: ApiClientOptions = {}) {
  const base = baseUrl.replace(/\/+$/, "");
  let handler = onUnauthorized;

  async function call<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      credentials: "same-origin",
      headers: {
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const err = await parseError(res);
      if (err.status === 401 && path !== "/me") {
        // The session is gone, and every ticket it minted with it.
        clearTickets();
        handler?.();
      }
      throw err;
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  /**
   * An authenticated GET of a file the API serves as an attachment. The body
   * comes back as a blob and the name from `content-disposition`; errors are
   * the same `ApiError` as every other call.
   */
  async function download(
    path: string,
    fallbackName: string,
  ): Promise<{ blob: Blob; filename: string }> {
    const res = await fetchImpl(`${base}${path}`, {
      method: "GET",
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
    if (!res.ok) {
      const err = await parseError(res);
      if (err.status === 401) handler?.();
      throw err;
    }
    const named = /filename="([^"\\/]+)"/.exec(
      res.headers.get("content-disposition") ?? "",
    );
    return { blob: await res.blob(), filename: named?.[1] ?? fallbackName };
  }

  const get = <T>(path: string) => call<T>("GET", path);
  const post = <T>(path: string, body?: unknown) =>
    call<T>("POST", path, body ?? {});
  const patch = <T>(path: string, body: unknown) =>
    call<T>("PATCH", path, body);
  const put = <T>(path: string, body?: unknown) =>
    call<T>("PUT", path, body ?? {});
  // Some deletes carry a moderation `reason`; `call` sends a body only when
  // one is given, so a plain delete is unchanged.
  const del = <T = void>(path: string, body?: unknown) =>
    call<T>("DELETE", path, body);
  const enc = encodeURIComponent;
  // Any plain object of scalars (`ListParams` has no index signature, hence
  // `object`); `undefined` and empty strings are dropped, so an idle search
  // box or an unset sort adds nothing to the URL.
  const qs = (params: object) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params) as [string, unknown][])
      if ((typeof v === "string" && v !== "") || typeof v === "number")
        q.set(k, String(v));
    const s = q.toString();
    return s ? `?${s}` : "";
  };

  /** presign → browser PUT to S3. The signed headers go up verbatim. */
  async function putToGrant(
    grant: { url: string; method: string; headers: Record<string, string> },
    file: File,
    what: string,
  ): Promise<void> {
    const res = await fetchImpl(grant.url, {
      method: grant.method,
      // The signed `content-type` must go up verbatim; the browser would
      // otherwise send the File's own type and the PUT would 403.
      headers: grant.headers,
      body: file,
    });
    if (!res.ok)
      throw new ApiError(
        res.status,
        "upload_failed",
        `${what} upload failed (${res.status})`,
      );
  }

  /**
   * A bundle or version delete runs a time budget per request and answers
   * 202 `{done: false, deleted}` when it ran out: the rows it removed are
   * gone, so the same delete resumes. Repeats until the 204, a bounded
   * number of times (each round is up to ~15 s of `DeleteObjects`).
   */
  async function drainDelete(
    path: string,
    onProgress?: (deleted: number) => void,
    rounds = ASSET_DELETE_ROUNDS,
  ): Promise<void> {
    let deleted = 0;
    for (let i = 0; i < rounds; i++) {
      const r = await del<AssetDeleteProgress | undefined>(path);
      if (!r || r.done !== false) return;
      deleted += r.deleted;
      onProgress?.(deleted);
    }
    throw new ApiError(
      503,
      "unavailable",
      `still deleting after ${rounds} rounds (${deleted} files so far); delete again to continue`,
    );
  }

  /*
   * tracer reads (decisions tracer #12, docs/tracer.md _Read tickets_): the
   * SPA asks the console for a short-lived `trr_` ticket per resource and
   * sends it straight to tracer as a bearer. Tickets live in memory only
   * (never storage or a URL), are renewed ahead of expiry, and one mint per
   * resource runs at a time. A tracer 401 renews once and retries once,
   * serially: every refused bearer spends the address's failure budget at
   * tracer, which other readers behind the same address share.
   */
  const tickets = new Map<string, TracerReadTicket>();
  const minting = new Map<string, Promise<TracerReadTicket>>();
  /** Bumped on sign-out: a mint still in flight then stores nothing. */
  let ticketEra = 0;
  function clearTickets() {
    ticketEra++;
    tickets.clear();
    minting.clear();
  }
  function readTicket(id: string, stale?: string): Promise<TracerReadTicket> {
    const have = tickets.get(id);
    if (
      have &&
      have.token !== stale &&
      have.expiresAt * 1000 - now() > TRACER_TICKET_EARLY_MS
    )
      return Promise.resolve(have);
    const running = minting.get(id);
    if (running) return running;
    const era = ticketEra;
    const p = post<TracerReadTicket>(`/tracers/${enc(id)}/read-ticket`)
      .then((t) => {
        if (era === ticketEra) tickets.set(id, t);
        return t;
      })
      .finally(() => {
        if (minting.get(id) === p) minting.delete(id);
      });
    minting.set(id, p);
    return p;
  }

  async function tracerFetch(
    id: string,
    path: string,
    accept: string,
  ): Promise<Response> {
    let t = await readTicket(id);
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(
        `${t.readUrl.replace(/\/+$/, "")}/v1/${enc(id)}${path}`,
        {
          method: "GET",
          // A bearer, not a cookie: tracer's CORS allows no credentials, and
          // only `Authorization` beside the safelisted headers.
          credentials: "omit",
          headers: { accept, authorization: `Bearer ${t.token}` },
        },
      );
      if (res.ok) return res;
      if (res.status === 401 && attempt === 0) {
        t = await readTicket(id, t.token);
        continue;
      }
      // Never `handler`: a tracer 401 is not the console session ending.
      const err = await parseError(res);
      const retryAfter = Number(res.headers.get("retry-after"));
      if (!(retryAfter > 0)) throw err;
      const details =
        err.details &&
        typeof err.details === "object" &&
        !Array.isArray(err.details)
          ? { ...err.details, retryAfter }
          : { retryAfter };
      throw new ApiError(err.status, err.code, err.message, details);
    }
  }
  const tracerGet = async <T>(id: string, path: string): Promise<T> =>
    (await (await tracerFetch(id, path, "application/json")).json()) as T;
  const pageOf = <T>(rows: T[] | undefined, next?: string): TracerPage<T> => ({
    rows: rows ?? [],
    next: next ?? null,
  });

  const teamPath = (team: string) => `/teams/${enc(team)}`;
  const projectPath = (prj: string) => `/projects/${enc(prj)}`;
  const issuePath = (prj: string, n: number) =>
    `${projectPath(prj)}/issues/${enc(String(n))}`;
  const discussionPath = (team: string, id: string) =>
    `${teamPath(team)}/discussions/${enc(id)}`;

  return {
    /** Lets the auth provider react to a session that expired mid-use. */
    setUnauthorizedHandler(h: (() => void) | undefined) {
      handler = h;
    },
    /** `null` when not logged in. */
    async me(): Promise<Me | null> {
      try {
        return await get<Me>("/me");
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
    logout: () => {
      clearTickets();
      return post<void>("/logout");
    },
    loginUrl: (next: string) => `${base}/auth/github/start?next=${enc(next)}`,

    members: (p: ListParams = {}) =>
      get<{ members: Member[] }>(`/members${qs(p)}`).then((r) => r.members),
    memberAction: (id: string, action: "approve" | "promote" | "demote") =>
      post<Pick<Member, "id" | "login" | "role">>(
        `/members/${enc(id)}/${action}`,
      ),

    tokens: (p: ListParams = {}) =>
      get<{ tokens: ApiToken[] }>(`/tokens${qs(p)}`).then((r) => r.tokens),
    createToken: (name: string) =>
      post<ApiToken & { token: string }>("/tokens", { name }),
    revokeToken: (id: string) => del(`/tokens/${enc(id)}`),
    /**
     * A 120 s single-use code the 잉여톤 app exchanges for a token (todo/49);
     * `linkHost` is the stage's iOS link host, absent when it has none (todo/76).
     */
    createAppHandoff: () =>
      post<{ code: string; expiresInSec: number; linkHost?: string }>(
        "/auth/app-handoff",
      ),

    // ---- teams -------------------------------------------------------------
    teams: (scope?: "mine" | "all", p: ListParams = {}) =>
      get<{ teams: Team[] }>(`/teams${qs({ scope, ...p })}`).then(
        (r) => r.teams,
      ),
    createTeam: (body: { name: string; description?: string | null }) =>
      post<Team>("/teams", body),
    /** 202 with the name-only view; 404 hides unknown and not-allowed alike. */
    joinTeam: (name: string) => post<Team>("/teams/join", { name }),
    team: (team: string) => get<TeamDetail>(teamPath(team)),
    updateTeam: (
      team: string,
      body: { name?: string; description?: string | null },
    ) => patch<Team>(teamPath(team), body),
    deleteTeam: (team: string) => del(teamPath(team)),
    setTeamAdminLock: (team: string, locked: boolean) =>
      put<Team>(`${teamPath(team)}/admin-lock`, { locked }),
    teamMembers: (team: string, p: ListParams = {}) =>
      get<{ members: TeamMember[] }>(`${teamPath(team)}/members${qs(p)}`).then(
        (r) => r.members,
      ),
    addTeamMember: (team: string, login: string, role: "owner" | "member") =>
      post<TeamMember>(`${teamPath(team)}/members`, { login, role }),
    /** Approves a pending request, promotes or demotes, or (admin) appoints an owner. */
    setTeamMemberRole: (team: string, mid: string, role: "owner" | "member") =>
      patch<TeamMember>(`${teamPath(team)}/members/${enc(mid)}`, { role }),
    /** Kick (owner) or leave (self). `undefined` when a pending request was declined/withdrawn. */
    removeTeamMember: (team: string, mid: string) =>
      del<RemoveMemberResult | undefined>(
        `${teamPath(team)}/members/${enc(mid)}`,
      ),
    teamHistory: (team: string, cursor?: string, limit?: number) =>
      get<HistoryPage>(
        `${teamPath(team)}/history${qs({ cursor, limit: limit ? String(limit) : undefined })}`,
      ),

    discussions: (team: string, p: ListParams = {}) =>
      get<{ discussions: Discussion[] }>(
        `${teamPath(team)}/discussions${qs(p)}`,
      ).then((r) => r.discussions),
    createDiscussion: (team: string, body: { title: string; bodyMd: string }) =>
      post<Discussion>(`${teamPath(team)}/discussions`, body),
    discussion: (team: string, id: string) =>
      get<DiscussionDetail>(discussionPath(team, id)),
    updateDiscussion: (
      team: string,
      id: string,
      body: { title?: string; bodyMd?: string },
    ) => patch<Discussion>(discussionPath(team, id), body),
    deleteDiscussion: (team: string, id: string) =>
      del(discussionPath(team, id)),
    addDiscussionComment: (team: string, id: string, bodyMd: string) =>
      post<Comment>(`${discussionPath(team, id)}/comments`, { bodyMd }),
    updateDiscussionComment: (
      team: string,
      id: string,
      cid: string,
      bodyMd: string,
    ) =>
      patch<Comment>(`${discussionPath(team, id)}/comments/${enc(cid)}`, {
        bodyMd,
      }),
    deleteDiscussionComment: (team: string, id: string, cid: string) =>
      del(`${discussionPath(team, id)}/comments/${enc(cid)}`),

    // ---- projects ----------------------------------------------------------
    projects: (team: string, p: ListParams = {}) =>
      get<{ projects: Project[] }>(`${teamPath(team)}/projects${qs(p)}`).then(
        (r) => r.projects,
      ),
    createProject: (
      team: string,
      body: { name: string; description?: string | null },
    ) => post<Project>(`${teamPath(team)}/projects`, body),
    project: (prj: string) => get<ProjectDetail>(projectPath(prj)),
    updateProject: (
      prj: string,
      body: { name?: string; description?: string | null },
    ) => patch<Project>(projectPath(prj), body),
    deleteProject: (prj: string) => del(projectPath(prj)),

    versions: (prj: string, p: ListParams = {}) =>
      get<{ versions: Version[] }>(`${projectPath(prj)}/versions${qs(p)}`).then(
        (r) => r.versions,
      ),
    createVersion: (
      prj: string,
      body: { name: string; note?: string | null },
    ) => post<Version>(`${projectPath(prj)}/versions`, body),
    bumpVersion: (prj: string, part: "patch" | "minor" | "major") =>
      post<Version>(`${projectPath(prj)}/versions/bump`, { part }),
    version: (prj: string, ver: string) =>
      get<VersionDetail>(`${projectPath(prj)}/versions/${enc(ver)}`),
    updateVersion: (prj: string, ver: string, note: string | null) =>
      patch<Version>(`${projectPath(prj)}/versions/${enc(ver)}`, { note }),
    deleteVersion: (prj: string, ver: string) =>
      del(`${projectPath(prj)}/versions/${enc(ver)}`),
    addVersionLink: (prj: string, ver: string, body: VersionLinkInput) =>
      post<VersionLink>(`${projectPath(prj)}/versions/${enc(ver)}/links`, body),
    removeVersionLink: (prj: string, ver: string, id: string) =>
      del(`${projectPath(prj)}/versions/${enc(ver)}/links/${enc(id)}`),

    teamIssues: (
      team: string,
      q: { status?: IssueStatus; limit?: number } & ListParams = {},
    ) =>
      get<{ issues: Issue[] }>(
        `${teamPath(team)}/issues${qs({ ...q, limit: q.limit === undefined ? undefined : String(q.limit) })}`,
      ).then((r) => r.issues),
    issues: (
      prj: string,
      status?: IssueStatus,
      p: ListParams & { versionId?: string } = {},
    ) =>
      get<{ issues: Issue[] }>(
        `${projectPath(prj)}/issues${qs({ status, ...p })}`,
      ).then((r) => r.issues),
    createIssue: (
      prj: string,
      body: { title: string; bodyMd?: string; versionId?: string | null },
    ) => post<Issue>(`${projectPath(prj)}/issues`, body),
    issue: (prj: string, n: number) => get<IssueDetail>(issuePath(prj, n)),
    updateIssue: (
      prj: string,
      n: number,
      body: { title?: string; bodyMd?: string; versionId?: string | null },
    ) => patch<Issue>(issuePath(prj, n), body),
    setIssueStatus: (prj: string, n: number, to: "close" | "reopen") =>
      post<Issue>(`${issuePath(prj, n)}/${to}`),
    addIssueComment: (prj: string, n: number, bodyMd: string) =>
      post<Comment>(`${issuePath(prj, n)}/comments`, { bodyMd }),
    updateIssueComment: (prj: string, n: number, cid: string, bodyMd: string) =>
      patch<Comment>(`${issuePath(prj, n)}/comments/${enc(cid)}`, { bodyMd }),
    deleteIssueComment: (prj: string, n: number, cid: string) =>
      del(`${issuePath(prj, n)}/comments/${enc(cid)}`),

    // ---- admin settings ----------------------------------------------------
    installerApp: () =>
      get<InstallerAppSetting>("/admin/settings/installer-app"),
    setInstallerApp: (appId: string | null) =>
      put<InstallerAppSetting>("/admin/settings/installer-app", { appId }),

    // ---- channels ----------------------------------------------------------
    /** Every channel of every team the caller sits in; `scope: "all"` is admin only. */
    channels: (
      opts: { kind?: ChannelKind; scope?: "mine" | "all" } & ListParams = {},
    ) =>
      get<{ channels: Channel[] }>(`/channels${qs(opts)}`).then(
        (r) => r.channels,
      ),
    projectChannels: (prj: string, kind?: ChannelKind, p: ListParams = {}) =>
      get<{ channels: Channel[] }>(
        `${projectPath(prj)}/channels${qs({ kind, ...p })}`,
      ).then((r) => r.channels),
    channel: (id: string) => get<Channel>(`/channels/${enc(id)}`),
    createChannel: (
      prj: string,
      body: { kind: ChannelKind; name: string; config: unknown },
    ) => post<Channel>(`${projectPath(prj)}/channels`, body),
    updateChannel: (id: string, body: { name?: string; config?: unknown }) =>
      patch<Channel>(`/channels/${enc(id)}`, body),
    extendChannel: (id: string) => post<Channel>(`/channels/${enc(id)}/extend`),
    rotateChannelSecret: (id: string) =>
      post<Channel>(`/channels/${enc(id)}/rotate-secret`),
    deleteChannel: (id: string) => del(`/channels/${enc(id)}`),
    // ---- push channels (docs/decisions.md *Push notifications*) ------------
    /**
     * Registers or rotates the team's sender key. `serviceAccount` is the
     * key file's text; the answer is the channel view, never the key.
     */
    setChannelSenderKey: (id: string, serviceAccount: string) =>
      put<Channel>(`/channels/${enc(id)}/sender-key`, { serviceAccount }),
    /** 409 on a team-sender channel: the key is its only sender. */
    removeChannelSenderKey: (id: string) =>
      del<{ removed: boolean }>(`/channels/${enc(id)}/sender-key`),
    /** The platform registration's client config; 409 while not registered. */
    channelGoogleServices: (id: string) =>
      download(
        `/channels/${enc(id)}/google-services.json`,
        "google-services.json",
      ),
    /** The platform iOS app's client config; 409 `not_registered` without one. */
    channelGoogleServiceInfo: (id: string) =>
      download(
        `/channels/${enc(id)}/GoogleService-Info.plist`,
        "GoogleService-Info.plist",
      ),
    /** Adds the channel's iOS app; the same bundle id again is a no-op. */
    addChannelIos: (id: string, iosBundleId: string) =>
      put<Channel>(`/channels/${enc(id)}/push/ios`, { iosBundleId }),
    // ---- push campaigns (docs/push.md *Campaigns*) -------------------------
    pushTemplates: (id: string) =>
      get<PushTemplateList>(`/channels/${enc(id)}/push/templates`),
    createPushTemplate: (id: string, body: PushTemplateInput) =>
      post<PushTemplate>(`/channels/${enc(id)}/push/templates`, body),
    /** The message is checked as a whole; only the keys given change. */
    updatePushTemplate: (
      id: string,
      templateId: string,
      body: Partial<PushTemplateInput>,
    ) =>
      patch<PushTemplate>(
        `/channels/${enc(id)}/push/templates/${enc(templateId)}`,
        body,
      ),
    deletePushTemplate: (id: string, templateId: string) =>
      del(`/channels/${enc(id)}/push/templates/${enc(templateId)}`),
    /** Where a recipient CSV of exactly `size` bytes is PUT. */
    /** `sha256` (hex) is signed into the PUT; the grant's headers carry it. */
    createPushUpload: (id: string, size: number, sha256?: string) =>
      post<PushUploadGrant>(`/channels/${enc(id)}/push/uploads`, {
        size,
        ...(sha256 ? { sha256 } : {}),
      }),
    /** 204; 404 when it is gone, 409 `upload_in_use` while an unfinished job reads it. */
    pushUploads: (id: string, cursor?: string) =>
      get<PushUploadPage>(`/channels/${enc(id)}/push/uploads${qs({ cursor })}`),
    pushStats: (id: string, days?: number) =>
      get<PushChannelStats>(`/channels/${enc(id)}/push/stats${qs({ days })}`),
    deletePushUpload: (id: string, uploadId: string) =>
      del(`/channels/${enc(id)}/push/uploads/${enc(uploadId)}`),
    /** The browser PUT of the CSV; every signed header goes up verbatim. */
    putPushUpload: (grant: PushUploadGrant, file: File) =>
      putToGrant(grant, file, "recipient CSV"),
    /** 202 for a new job, 200 `created: false` for a replayed key. */
    submitPushJob: (id: string, body: PushJobInput) =>
      post<PushJobSubmitResult>(`/channels/${enc(id)}/push/jobs`, body),
    pushBroadcast: (id: string, body: PushBroadcastInput) =>
      post<PushJobSubmitResult>(`/channels/${enc(id)}/push/broadcast`, body),
    pushJobs: (id: string, cursor?: string) =>
      get<PushJobPage>(`/channels/${enc(id)}/push/jobs${qs({ cursor })}`),
    pushJob: (id: string, jobId: string) =>
      get<{ job: PushJob }>(
        `/channels/${enc(id)}/push/jobs/${enc(jobId)}`,
      ).then((r) => r.job),
    cancelPushJob: (id: string, jobId: string) =>
      post<{ job: PushJob }>(
        `/channels/${enc(id)}/push/jobs/${enc(jobId)}/cancel`,
      ).then((r) => r.job),
    pushJobReport: (id: string, jobId: string) =>
      get<PushReportLink>(
        `/channels/${enc(id)}/push/jobs/${enc(jobId)}/report`,
      ),
    /** Platform admin: the stage's pool of Firebase projects, by slot label. */
    pushPool: () => get<PushPoolView>("/admin/push/pool"),
    pushSweep: () => get<PushSweepView>("/admin/push/sweep"),
    /** Platform admin: `changed` is `false` when the slot already was. */
    setPushSlotClosed: (slot: string, closed: boolean) =>
      post<{ slot: string; closed: boolean; changed: boolean }>(
        `/admin/push/pool/${enc(slot)}/${closed ? "close" : "open"}`,
      ),
    /** Platform admin: the owner uploaded (or withdrew) the app's APNs certificate. */
    setPushApnsState: (channelId: string, state: "pending" | "ready") =>
      post<{ channelId: string; apnsState: "pending" | "ready" }>(
        `/admin/push/channels/${enc(channelId)}/apns`,
        { state },
      ),
    channelRedisUser: (id: string) =>
      get<ChannelRedisUser>(`/channels/${enc(id)}/redis-user`),
    issueChannelRedisUser: (id: string) =>
      post<ChannelRedisUser>(`/channels/${enc(id)}/redis-user`),
    revokeChannelRedisUser: (id: string) =>
      del<{ revoked: boolean }>(`/channels/${enc(id)}/redis-user`),
    channelDocKey: (id: string) =>
      get<ChannelDocKey>(`/channels/${enc(id)}/doc-key`),
    issueChannelDocKey: (id: string) =>
      post<ChannelDocKey>(`/channels/${enc(id)}/doc-key`),
    revokeChannelDocKey: (id: string) =>
      del<{ revoked: boolean }>(`/channels/${enc(id)}/doc-key`),

    // ---- events ------------------------------------------------------------
    events: (p: ListParams = {}) =>
      get<{ events: EventSummary[] }>(`/events${qs(p)}`).then((r) => r.events),
    event: (id: string) => get<EventDetail>(`/events/${enc(id)}`),
    createEvent: (body: EventInput) => post<EventDetail>("/events", body),
    updateEvent: (id: string, body: Partial<EventInput>) =>
      patch<EventDetail>(`/events/${enc(id)}`, body),
    publishEvent: (id: string) =>
      post<EventDetail>(`/events/${enc(id)}/publish`),
    cancelEvent: (id: string) => post<EventDetail>(`/events/${enc(id)}/cancel`),
    deleteEvent: (id: string) => del(`/events/${enc(id)}`),
    vote: (id: string, optionIds: string[]) =>
      put<{ eventId: string; optionIds: string[] }>(`/events/${enc(id)}/vote`, {
        optionIds,
      }),
    unvote: (id: string) => del(`/events/${enc(id)}/vote`),
    /** Platform admin: ends the vote now. `optionId` overrides the tally. */
    closeEventVote: (id: string, reason: string, optionId?: string) =>
      post<EventDetail>(`/events/${enc(id)}/close-vote`, {
        reason,
        ...(optionId !== undefined ? { optionId } : {}),
      }),
    eventRevisions: (id: string) =>
      get<{ revisions: EventRevision[] }>(`/events/${enc(id)}/revisions`).then(
        (r) => r.revisions,
      ),
    eventRevision: (id: string, n: number) =>
      get<Required<EventRevision>>(`/events/${enc(id)}/revisions/${n}`),
    eventPosters: (id: string) =>
      get<{ posters: EventPoster[] }>(`/events/${enc(id)}/posters`).then(
        (r) => r.posters,
      ),
    addEventComment: (id: string, bodyMd: string) =>
      post<Comment>(`/events/${enc(id)}/comments`, { bodyMd }),
    updateEventComment: (id: string, cid: string, bodyMd: string) =>
      patch<Comment>(`/events/${enc(id)}/comments/${enc(cid)}`, { bodyMd }),
    deleteEventComment: (id: string, cid: string) =>
      del(`/events/${enc(id)}/comments/${enc(cid)}`),

    /** presign → browser PUT to S3 → commit. Returns the refreshed event. */
    async uploadPoster(id: string, file: File): Promise<EventDetail> {
      const grant = await post<PosterUpload>(`/events/${enc(id)}/poster`, {
        contentType: file.type,
        size: file.size,
      });
      await putToGrant(grant, file, "poster");
      return post<EventDetail>(`/events/${enc(id)}/poster/commit`, {
        key: grant.key,
      });
    },
    deletePoster: (id: string) => del(`/events/${enc(id)}/poster`),

    // ---- shows (the gallery; platform-global, so no team in the path) ------
    /** `q` only: the list is cursor-paged, so the order is the server's; re-send `q` with `cursor`. */
    shows: (
      q: { state?: "open" | "closed"; cursor?: string; q?: string } = {},
    ) => get<{ shows: ShowSummary[]; next: string | null }>(`/shows${qs(q)}`),
    show: (id: string) => get<ShowDetail>(`/shows/${enc(id)}`),
    createShow: (body: { title: string; bodyMd?: string; acl?: ShowAcl }) =>
      post<{ id: string }>("/shows", body),
    updateShow: (
      id: string,
      body: { title?: string; bodyMd?: string; acl?: ShowAcl; reason?: string },
    ) => patch<void>(`/shows/${enc(id)}`, body),
    closeShow: (id: string, reason?: string) =>
      post<void>(`/shows/${enc(id)}/close`, reason ? { reason } : {}),
    reopenShow: (id: string, reason?: string) =>
      post<void>(`/shows/${enc(id)}/reopen`, reason ? { reason } : {}),
    deleteShow: (id: string, reason: string) =>
      del(`/shows/${enc(id)}`, { reason }),
    openShowForEvent: (eventId: string) =>
      post<{ id: string }>(`/events/${enc(eventId)}/show`, {}),

    showGrants: (id: string, p: ListParams = {}) =>
      get<{ grants: ShowGrant[] }>(`/shows/${enc(id)}/grants${qs(p)}`).then(
        (r) => r.grants,
      ),
    grantShow: (id: string, login: string, reason?: string) =>
      put<void>(
        `/shows/${enc(id)}/grants/${enc(login)}`,
        reason ? { reason } : {},
      ),
    revokeShow: (id: string, login: string, reason?: string) =>
      del(`/shows/${enc(id)}/grants/${enc(login)}`, reason ? { reason } : {}),
    showSubmittable: (id: string) =>
      get<{ targets: ShowSubmittable[] }>(`/shows/${enc(id)}/submittable`).then(
        (r) => r.targets,
      ),

    showEntries: (
      id: string,
      q: { sort?: "new" | "likes"; cursor?: string } = {},
    ) =>
      get<{ entries: ShowEntry[]; next: string | null }>(
        `/shows/${enc(id)}/entries${qs({ sort: q.sort, cursor: q.cursor })}`,
      ),
    showEntry: (id: string, entry: string) =>
      get<ShowEntryDetail>(`/shows/${enc(id)}/entries/${enc(entry)}`),
    submitEntry: (
      id: string,
      body: {
        targetKind: ShowTargetKind;
        targetId: string;
        title: string;
        bodyMd?: string;
        reason?: string;
      },
    ) => post<{ id: string }>(`/shows/${enc(id)}/entries`, body),
    updateEntry: (
      id: string,
      entry: string,
      body: {
        title?: string;
        bodyMd?: string;
        targetRef?: string;
        reason?: string;
      },
    ) => patch<void>(`/shows/${enc(id)}/entries/${enc(entry)}`, body),
    deleteEntry: (id: string, entry: string, reason?: string) =>
      del(`/shows/${enc(id)}/entries/${enc(entry)}`, reason ? { reason } : {}),

    likeEntry: (id: string, entry: string) =>
      put<void>(`/shows/${enc(id)}/entries/${enc(entry)}/like`),
    unlikeEntry: (id: string, entry: string) =>
      del(`/shows/${enc(id)}/entries/${enc(entry)}/like`),
    addEntryComment: (id: string, entry: string, bodyMd: string) =>
      post<{ id: string }>(`/shows/${enc(id)}/entries/${enc(entry)}/comments`, {
        bodyMd,
      }),
    editEntryComment: (
      id: string,
      entry: string,
      cid: string,
      bodyMd: string,
      reason?: string,
    ) =>
      patch<void>(
        `/shows/${enc(id)}/entries/${enc(entry)}/comments/${enc(cid)}`,
        reason ? { bodyMd, reason } : { bodyMd },
      ),
    deleteEntryComment: (
      id: string,
      entry: string,
      cid: string,
      reason?: string,
    ) =>
      del(
        `/shows/${enc(id)}/entries/${enc(entry)}/comments/${enc(cid)}`,
        reason ? { reason } : {},
      ),

    /**
     * One presign for the whole batch, then the PUTs, then one commit that
     * sets the entire list — so a failed upload leaves the entry with exactly
     * the screenshots it already had. `keepIds` are the shots already live
     * that the caller kept; screenshots are addressed by **id**, never by
     * object key (the key is server-minted and never leaves the server).
     */
    async setEntryScreenshots(
      id: string,
      entry: string,
      files: File[],
      keepIds: string[],
    ): Promise<void> {
      const path = `/shows/${enc(id)}/entries/${enc(entry)}/shots`;
      let added: ShotGrant[] = [];
      if (files.length > 0) {
        // One call, not one per file: each presign takes the caller's 500 ms
        // write slot, so three of them in a row would 429.
        const grant = await post<ShotUpload>(path, {
          files: files.map((f) => ({ contentType: f.type, size: f.size })),
        });
        added = grant.grants;
        const results = await Promise.allSettled(
          added.map((g, i) => putToGrant(g, files[i]!, "screenshot")),
        );
        const failed = results.find((r) => r.status === "rejected");
        // Throw *before* the commit: the entry keeps what it had rather than
        // ending up with a half-replaced set.
        if (failed) throw failed.reason;
      }
      await put<void>(path, { ids: [...keepIds, ...added.map((g) => g.id)] });
    },

    // ---- audit log (admin only) --------------------------------------------
    audit: (f: AuditFilter = {}) =>
      get<{ rows: AuditRow[]; next: string | null }>(
        `/admin/audit${qs({ ...f })}`,
      ),
    auditRow: (id: string) => get<AuditDetail>(`/admin/audit/${enc(id)}`),

    // ---- limits (docs/decisions.md *Limit requests*) -----------------------
    /** `scope` is `<kind>:<id>` (`limitScope` in `lib/limits.ts`). */
    limits: (scope: string) => get<LimitsView>(`/limits${qs({ scope })}`),
    /** 201; 403 for a seatless admin, 409 while one is pending, 429 in the cooldown. */
    requestLimit: (body: LimitRequestInput) =>
      post<LimitRequest>("/limit-requests", body),
    /** The team's requests, newest first. */
    limitRequests: (team: string, q: LimitRequestQuery = {}) =>
      get<LimitRequestPage>(`/limit-requests${qs({ team, ...q })}`),
    /** The requester while seated, or a team owner. */
    cancelLimitRequest: (id: string) =>
      post<LimitRequest>(`/limit-requests/${enc(id)}/cancel`),
    /** Platform admin: every team's requests plus the pending count. */
    adminLimitRequests: (
      q: { status?: LimitRequestStatus } & CursorPage = {},
    ) => get<AdminLimitRequestPage>(`/admin/limit-requests${qs(q)}`),
    /** Platform admin: grants the requested value, or `value` (≤ hard). */
    approveLimitRequest: (
      id: string,
      body: { value?: LimitValue; note?: string } = {},
    ) => post<LimitRequest>(`/admin/limit-requests/${enc(id)}/approve`, body),
    /** Platform admin: the note is required. */
    rejectLimitRequest: (id: string, note: string) =>
      post<LimitRequest>(`/admin/limit-requests/${enc(id)}/reject`, { note }),
    /** Platform admin: sets an override without a request. */
    setLimitOverride: (
      kind: LimitScopeKind,
      id: string,
      key: string,
      body: { value: LimitValue; expiresAt?: number; note: string },
    ) =>
      put<LimitOverrideResult>(
        `/admin/limit-overrides/${enc(kind)}/${enc(id)}/${enc(key)}`,
        body,
      ),
    /** Platform admin: 204; stored data stays, new writes meet the soft value. */
    revokeLimitOverride: (
      kind: LimitScopeKind,
      id: string,
      key: string,
      note: string,
    ) =>
      del(`/admin/limit-overrides/${enc(kind)}/${enc(id)}/${enc(key)}`, {
        note,
      }),

    // ---- binary catalog (apps are addressed by id) -------------------------
    projectCatalogApps: (prj: string, p: ListParams = {}) =>
      get<{ apps: CatalogApp[] }>(
        `${projectPath(prj)}/catalog/apps${qs(p)}`,
      ).then((r) => r.apps),
    createCatalogApp: (
      prj: string,
      body: { name: string; path: string; description?: string },
    ) => post<CatalogApp>(`${projectPath(prj)}/catalog/apps`, body),
    catalogApp: (id: string) => get<CatalogApp>(`/catalog/apps/${enc(id)}`),
    updateCatalogApp: (
      id: string,
      body: {
        name?: string;
        path?: string;
        description?: string | null;
        /** Per key; `null` clears one, `storeLinks: null` all four. */
        storeLinks?: Partial<StoreLinks> | null;
      },
    ) => patch<CatalogApp>(`/catalog/apps/${enc(id)}`, body),
    /** presign → browser PUT to S3 → commit; the app as it is after. */
    async uploadCatalogPicture(
      id: string,
      slot: CatalogPictureSlot,
      file: File,
    ): Promise<CatalogApp> {
      const sha256 = await fileSha256(file);
      const grant = await post<CatalogUploadGrant>(
        `/catalog/apps/${enc(id)}/${slot}`,
        { size: file.size, sha256 },
      );
      await putToGrant(grant, file, slot);
      return post<CatalogApp>(`/catalog/apps/${enc(id)}/${slot}/commit`, {
        sha256,
      });
    },
    deleteCatalogPicture: (id: string, slot: CatalogPictureSlot) =>
      del(`/catalog/apps/${enc(id)}/${slot}`),
    deleteCatalogApp: (id: string) => del(`/catalog/apps/${enc(id)}`),
    catalogSettings: (id: string) =>
      get<CatalogSettings>(`/catalog/apps/${enc(id)}/settings`),
    updateCatalogSettings: (id: string, body: Partial<CatalogSettings>) =>
      patch<CatalogSettings>(`/catalog/apps/${enc(id)}/settings`, body),
    catalogArtifacts: (id: string, p: ListParams = {}) =>
      get<{ artifacts: CatalogArtifact[] }>(
        `/catalog/apps/${enc(id)}/artifacts${qs(p)}`,
      ).then((r) => r.artifacts),
    deleteCatalogArtifact: (id: string, artifactId: string) =>
      del(`/catalog/apps/${enc(id)}/artifacts/${enc(artifactId)}`),
    cleanupCatalogArtifacts: (id: string, dryRun: boolean) =>
      post<CatalogCleanupResult>(
        `/catalog/apps/${enc(id)}/artifacts/cleanup${dryRun ? "?dryRun=true" : ""}`,
      ),
    /** presign → browser PUT to S3 → commit. Returns the committed artifact. */
    async uploadCatalogArtifact(
      id: string,
      file: File,
      platform: CatalogPlatform,
      tags: Record<string, string>,
    ): Promise<CatalogArtifactCommit> {
      const grant = await post<CatalogUploadGrant>(
        `/catalog/apps/${enc(id)}/artifacts`,
        { platform, filename: file.name, size: file.size, tags },
      );
      await putToGrant(grant, file, "artifact");
      return post<CatalogArtifactCommit>(
        `/catalog/uploads/${enc(grant.uploadId)}/commit`,
      );
    },
    // ---- catalog listings ----------------------------------------------
    catalogListing: (id: string) =>
      get<CatalogListing>(`/catalog/apps/${enc(id)}/listing`),
    publishCatalogApp: (
      id: string,
      body: {
        title: string;
        summary?: string | null;
        tags?: string[];
        audience: ListingAudience;
      },
    ) => put<CatalogListing>(`/catalog/apps/${enc(id)}/listing`, body),
    unpublishCatalogApp: (id: string) =>
      del(`/catalog/apps/${enc(id)}/listing`),
    catalogListingViewers: (id: string) =>
      get<{ viewers: CatalogListingViewer[] }>(
        `/catalog/apps/${enc(id)}/listing/viewers`,
      ).then((r) => r.viewers),
    addCatalogListingViewer: (id: string, login: string) =>
      post<{ login: string; added: boolean }>(
        `/catalog/apps/${enc(id)}/listing/viewers`,
        { login },
      ),
    removeCatalogListingViewer: (id: string, login: string) =>
      del(`/catalog/apps/${enc(id)}/listing/viewers/${enc(login)}`),
    // ---- catalog share links (the URL comes back once, from create) ------
    createShareLink: (
      id: string,
      body: {
        expiresInDays: ShareLinkDays;
        label?: string;
        buildKind?: ShareBuildKind;
        title?: string;
        summary?: string;
        /** Required from a platform admin with no seat on the team (#12). */
        reason?: string;
      },
    ) => post<CreatedShareLink>(`/catalog/apps/${enc(id)}/share-links`, body),
    shareLinks: (id: string) =>
      get<ShareLinkList>(`/catalog/apps/${enc(id)}/share-links`),
    /** 204; revoking twice is a no-op. */
    revokeShareLink: (id: string, linkId: string) =>
      del(`/catalog/apps/${enc(id)}/share-links/${enc(linkId)}`),
    /** Anonymous-friendly: public listings plus, signed in, the named and seated ones. */
    catalogListings: (p: ListingListParams = {}) =>
      get<{ listings: PublicListing[] }>(`/catalog/listings${qs(p)}`).then(
        (r) => r.listings,
      ),
    /** Admin only: every listing, taken-down ones with the detail, same filters as the browse. */
    adminCatalogListings: (p: ListingListParams = {}) =>
      get<{ listings: AdminCatalogListing[] }>(
        `/admin/catalog/listings${qs(p)}`,
      ).then((r) => r.listings),
    takedownCatalogListing: (id: string, reason?: string) =>
      post<{
        appId: string;
        takedown: CatalogListingTakedown;
        listing: AdminCatalogListing | null;
      }>(`/admin/catalog/listings/${enc(id)}/takedown`, {
        ...(reason ? { reason } : {}),
      }),
    restoreCatalogListing: (id: string) =>
      del(`/admin/catalog/listings/${enc(id)}/takedown`),
    installerDownloads: () =>
      get<{ downloads: InstallerDownload[] }>(
        "/catalog/installer/downloads",
      ).then((r) => r.downloads),

    // ---- assets (bundles are addressed by id) ------------------------------
    projectAssetBundles: (prj: string, p: ListParams = {}) =>
      get<{ bundles: AssetBundle[] }>(
        `${projectPath(prj)}/assets/bundles${qs(p)}`,
      ).then((r) => r.bundles),
    createAssetBundle: (
      prj: string,
      body: {
        name: string;
        description?: string;
        mode?: AssetBundleMode;
        encrypted?: boolean;
      },
    ) => post<AssetBundle>(`${projectPath(prj)}/assets/bundles`, body),
    assetBundle: (id: string) =>
      get<AssetBundleDetail>(`/assets/bundles/${enc(id)}`),
    /** A POST: every read is audited and the response is `no-store`. */
    assetBundleKey: (id: string) =>
      post<AssetBundleKey>(`/assets/bundles/${enc(id)}/key`),
    updateAssetBundle: (
      id: string,
      body: { name?: string; description?: string | null },
    ) => patch<AssetBundle>(`/assets/bundles/${enc(id)}`, body),
    /** Repeats the delete while it answers 202 (see `drainDelete`). */
    deleteAssetBundle: (id: string, onProgress?: (deleted: number) => void) =>
      drainDelete(`/assets/bundles/${enc(id)}`, onProgress),
    /** One page of a version's files (`path` order); 404 for an unknown version. */
    assetVersion: (id: string, version: string, page: CursorPage = {}) =>
      get<AssetVersionPage>(
        `/assets/bundles/${enc(id)}/versions/${enc(version)}${qs(page)}`,
      ),
    /** The same page by query; an unknown version is an empty page. */
    assetFiles: (id: string, version: string, page: CursorPage = {}) =>
      get<AssetFilePage>(
        `/assets/bundles/${enc(id)}/files${qs({ version, ...page })}`,
      ),
    /** One page of a live bundle's files (`path` order); it has no versions. */
    assetLiveFiles: (id: string, page: CursorPage = {}) =>
      get<AssetLiveFilePage>(`/assets/bundles/${enc(id)}/files${qs(page)}`),
    /** Live bundles only; an immutable path keeps a 400-day tombstone. */
    deleteAssetFiles: (id: string, paths: string[]) =>
      del<AssetFileDeleteResult>(`/assets/bundles/${enc(id)}/files`, {
        paths,
      }),
    deleteAssetVersion: (
      id: string,
      version: string,
      onProgress?: (deleted: number) => void,
    ) =>
      drainDelete(
        `/assets/bundles/${enc(id)}/versions/${enc(version)}`,
        onProgress,
      ),
    /**
     * presign → browser PUT to S3 → commit, once per file. `path` is where the
     * file sits *inside* the bundle, which is what a map JSON's relative
     * references resolve against.
     */
    async uploadAssetFile(
      id: string,
      version: string,
      path: string,
      file: File,
    ): Promise<AssetFile> {
      const grant = await post<AssetUploadGrant>(
        `/assets/bundles/${enc(id)}/files`,
        { version, path, size: file.size },
      );
      if (grant.multipart)
        throw new ApiError(
          413,
          "multipart_upload",
          `${path} is over 64 MiB; upload files that size with \`yyt asset sync\``,
        );
      await putToGrant(grant, file, "asset");
      return post<AssetFile>(`/assets/uploads/${enc(grant.uploadId)}/commit`);
    },
    // ---- static sites (addressed by id) -------------------------------------
    projectSites: (prj: string, p: ListParams = {}) =>
      get<{ sites: Site[] }>(`${projectPath(prj)}/sites${qs(p)}`).then(
        (r) => r.sites,
      ),
    createSite: (prj: string, body: { name: string; description?: string }) =>
      post<Site & { warning: string }>(`${projectPath(prj)}/sites`, body),
    site: (id: string) => get<SiteDetail>(`/sites/${enc(id)}`),
    /**
     * 200 = saved (an empty site is renamed at once); 202 = a move is queued:
     * the view carries `movingTo` and `busy`, poll `site` until not busy.
     * `domain: null` moves a named site back to a random slug.
     */
    updateSite: (
      id: string,
      body: {
        name?: string;
        description?: string | null;
        domain?: string | null;
        /** Platform admin claiming a reserved word (`help`): required then, audited. */
        reservedNote?: string;
      },
    ) => patch<Site>(`/sites/${enc(id)}`, body),
    siteAuth: (
      id: string,
      body:
        | { mode: "public" }
        | { mode: "basic"; username: string; password: string },
    ) => put<Site>(`/sites/${enc(id)}/auth`, body),
    siteSuspension: (id: string, suspended: boolean, reason: string) =>
      put<Site>(`/admin/sites/${enc(id)}/suspension`, { suspended, reason }),
    siteAccessSync: (id: string) =>
      post<Site>(`/sites/${enc(id)}/access-sync`, {}),
    deleteSite: (id: string) => del(`/sites/${enc(id)}`),
    siteDeploys: (id: string, p: ListParams = {}) =>
      get<{ deploys: SiteDeploy[] }>(`/sites/${enc(id)}/deploys${qs(p)}`).then(
        (r) => r.deploys,
      ),
    siteDeploy: (id: string, deployId: string) =>
      get<SiteDeploy>(`/sites/${enc(id)}/deploys/${enc(deployId)}`),
    /**
     * presign → browser PUT of the zip → commit (202). The console extracts
     * asynchronously; poll `siteDeploy` until `live` or `failed`.
     */
    async deploySite(id: string, zip: File): Promise<SiteDeploy> {
      const grant = await post<SiteDeployGrant>(`/sites/${enc(id)}/deploys`, {
        size: zip.size,
      });
      await putToGrant(grant, zip, "site zip");
      return post<SiteDeploy>(
        `/sites/${enc(id)}/deploys/${enc(grant.deployId)}/commit`,
      );
    },
    /** Platform admin: the ledger row behind a site name (404 when unknown). */
    siteName: (name: string) =>
      get<SiteNameRecord>(`/admin/site-names/${enc(name)}`),
    /** Platform admin: frees a kept name (204); 409 while a site uses it. */
    releaseSiteName: (name: string, reason: string) =>
      post<void>(`/admin/site-names/${enc(name)}/release`, { reason }),
    // ---- key-value collections (addressed by id) ----------------------------
    projectKv: (prj: string, p: ListParams = {}) =>
      get<{ collections: KvCollection[] }>(
        `${projectPath(prj)}/kv${qs(p)}`,
      ).then((r) => r.collections),
    createKv: (
      prj: string,
      body: {
        name: string;
        description?: string;
        readScope: KvScope;
        writeScope: KvScope;
        encrypted?: boolean;
        maxEntries?: number;
        maxEntriesPerOwner?: number;
      },
    ) => post<KvCollectionWrite>(`${projectPath(prj)}/kv`, body),
    kv: (id: string) => get<KvCollectionDetail>(`/kv/${enc(id)}`),
    /** Scopes and encryption are fixed at creation; the route refuses them. */
    updateKv: (
      id: string,
      body: {
        name?: string;
        description?: string | null;
        maxEntries?: number;
        maxEntriesPerOwner?: number;
      },
    ) => patch<KvCollectionWrite>(`/kv/${enc(id)}`, body),
    deleteKv: (id: string) => del(`/kv/${enc(id)}`),
    /** Cursor-paged; re-send the filters with `cursor`. Encrypted: no `valueText`. */
    kvEntries: (id: string, q: KvEntryQuery = {}) =>
      get<KvEntryPage>(`/kv/${enc(id)}/entries${qs(q)}`),
    kvEntry: (id: string, key: string, owner?: string) =>
      get<KvEntry>(`/kv/${enc(id)}/entries/${enc(key)}${qs({ owner })}`),
    putKvEntry: (id: string, key: string, body: KvEntryPutInput) =>
      put<KvEntryPutResult>(`/kv/${enc(id)}/entries/${enc(key)}`, body),
    deleteKvEntry: (id: string, key: string, owner?: string) =>
      del(`/kv/${enc(id)}/entries/${enc(key)}${qs({ owner })}`),
    /**
     * Every entry of one owner; `truncated` means call again. An empty owner
     * is refused here: without `?owner=` the route clears a shared
     * collection's whole namespace, which no "clear owner" caller means.
     */
    deleteKvOwner: (id: string, owner: string) => {
      if (owner === "") throw new Error("deleteKvOwner needs an owner");
      return del<{ deleted: number; truncated: boolean }>(
        `/kv/${enc(id)}/entries${qs({ owner })}`,
      );
    },
    // ---- tracer resources (docs/tracer.md, addressed by id) ----------------
    projectTracers: (prj: string, p: ListParams = {}) =>
      get<{ tracers: Tracer[] }>(`${projectPath(prj)}/tracers${qs(p)}`).then(
        (r) => r.tracers,
      ),
    createTracer: (prj: string, body: { name: string; description?: string }) =>
      post<TracerDetail>(`${projectPath(prj)}/tracers`, body),
    /** Refused (403) to a platform admin without a seat: it carries the key. */
    tracer: (id: string) => get<TracerDetail>(`/tracers/${enc(id)}`),
    updateTracer: (
      id: string,
      body: { name?: string; description?: string | null },
    ) => patch<TracerDetail>(`/tracers/${enc(id)}`, body),
    /** The old key stops working once tracer's 60 s config cache turns over. */
    rotateTracerKey: (id: string) =>
      post<TracerDetail>(`/tracers/${enc(id)}/rotate-key`),
    deleteTracer: (id: string) => del(`/tracers/${enc(id)}`),
    /** The ticket itself; the read methods below fetch and renew it. */
    tracerReadTicket: (id: string) => readTicket(id),
    tracerIssues: (id: string, q: TracerIssueQuery = {}) =>
      tracerGet<{ issues?: TracerIssue[] }>(id, `/issues${qs(q)}`).then(
        (r) => r.issues ?? [],
      ),
    tracerEvents: (id: string, q: TracerEventQuery = {}) =>
      tracerGet<{ events?: TracerEventRow[]; next?: string }>(
        id,
        `/events${qs(q)}`,
      ).then((r) => pageOf(r.events, r.next)),
    tracerEvent: (id: string, eventId: string) =>
      tracerGet<TracerEventDetail>(id, `/events/${enc(eventId)}`),
    /** `window` is a duration up to `30m`. */
    tracerTimeline: (id: string, eventId: string, window = "2m") =>
      tracerGet<TracerTimeline>(
        id,
        `/events/${enc(eventId)}/timeline${qs({ window })}`,
      ),
    tracerLogs: (id: string, q: TracerLogQuery = {}) =>
      tracerGet<{ logs?: TracerLog[]; next?: string }>(
        id,
        `/logs${qs(q)}`,
      ).then((r) => pageOf(r.logs, r.next)),
    tracerDrops: (id: string, days = 7) =>
      tracerGet<{ drops?: TracerDrop[] }>(id, `/drops${qs({ days })}`).then(
        (r) => r.drops ?? [],
      ),
    tracerUsage: (id: string, days = 7) =>
      tracerGet<{ usage?: TracerUsageRow[] }>(id, `/usage${qs({ days })}`).then(
        (r) => r.usage ?? [],
      ),
    /** Raw bytes; the caller decides what they may become (`lib/tracer.ts`). */
    tracerAttachment: async (id: string, attachmentId: string) =>
      new Uint8Array(
        await (
          await tracerFetch(
            id,
            `/attachments/${enc(attachmentId)}`,
            "application/octet-stream",
          )
        ).arrayBuffer(),
      ),
    /** The game kit block; `?auth=`/`?lobby=`/`?match=`/`?push=` disambiguate. */
    kitConfig: (prj: string, p: Record<string, string> = {}) =>
      get<KitConfig>(`${projectPath(prj)}/kit-config${qs(p)}`),
    // ---- leaderboards (addressed by id) -----------------------------------
    projectLeaderboards: (prj: string, p: ListParams = {}) =>
      get<{ leaderboards: Leaderboard[] }>(
        `${projectPath(prj)}/leaderboards${qs(p)}`,
      ).then((r) => r.leaderboards),
    createLeaderboard: (
      prj: string,
      body: {
        name: string;
        description?: string;
        submit: LbSubmit;
        rule: LbRule;
        order: LbOrder;
        periods: LbPeriod[];
        maxEntries?: number;
        retainPeriods?: number;
      },
    ) => post<LeaderboardWrite>(`${projectPath(prj)}/leaderboards`, body),
    leaderboard: (id: string) =>
      get<LeaderboardDetail>(`/leaderboards/${enc(id)}`),
    /** `submit`, `rule`, `order` and `periods` are fixed at creation. */
    updateLeaderboard: (
      id: string,
      body: {
        name?: string;
        description?: string | null;
        maxEntries?: number;
        retainPeriods?: number;
      },
    ) => patch<LeaderboardWrite>(`/leaderboards/${enc(id)}`, body),
    deleteLeaderboard: (id: string) => del(`/leaderboards/${enc(id)}`),
    /** One bucket's page, already ranked; the console never writes a score. */
    lbScores: (id: string, q: LbScoreQuery = {}) =>
      get<LbScorePage>(`/leaderboards/${enc(id)}/scores${qs(q)}`),
    /** One owner in one bucket, with its rank: no paging to find one player. */
    lbScore: (id: string, owner: string, q: LbScoreQuery = {}) =>
      get<LbOwnerScore>(
        `/leaderboards/${enc(id)}/scores/${enc(owner)}${qs(q)}`,
      ),
    /** Every bucket of the board at once, so a removal is a removal. */
    deleteLbScore: (id: string, owner: string) => {
      if (owner === "") throw new Error("deleteLbScore needs an owner");
      return del<{ deleted: number }>(
        `/leaderboards/${enc(id)}/scores/${enc(owner)}`,
      );
    },
    /**
     * One bucket, by period name (`alltime`) or key (`2026-09-10`);
     * `truncated` means call again.
     */
    deleteLbPeriod: (id: string, period: string) =>
      del<{ deleted: number; truncated: boolean }>(
        `/leaderboards/${enc(id)}/periods/${enc(period)}`,
      ),
    /**
     * Poster `<img>` source. The API's `posterUrl` is absolute to the API host;
     * building it from our own base keeps the request same-origin (cookie
     * attached), which matters when the dev server proxies the API.
     */
    posterSrc: (id: string) => `${base}/events/${enc(id)}/poster`,
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

export const api: ApiClient = createApiClient();
