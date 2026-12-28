import { Anchor, Button, Code, Group, Text } from "@mantine/core";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { api } from "../api";
import {
  ChannelForm,
  type ChannelFieldErrors,
} from "../components/ChannelForm";
import { Crumbs } from "../components/Crumbs";
import { LimitsSection, useLimits } from "../components/Limits";
import { Loading, PageSkeleton } from "../components/Loading";
import { PageHeader, type HeaderAction } from "../components/PageHeader";
import { PushCampaigns } from "../components/PushCampaigns";
import {
  PushDetails,
  PushIosSection,
  PushSenderKeyCard,
  PushStatsSection,
} from "../components/PushChannel";
import { ReadOnlyBanner } from "../components/ReadOnlyBanner";
import { ResourceDrawer } from "../components/ResourceDrawer";
import { Section } from "../components/Section";
import {
  Badge,
  CopyBlock,
  CopyField,
  CopyText,
  Notice,
  SecretOnce,
} from "../components/ui";
import {
  buildConfig,
  emptyForm,
  formFromChannel,
  matchProblems,
  matchRefusal,
} from "../lib/channelForm";
import { useConfirm } from "../lib/confirm";
import { errorMessage, fmtRelative, fmtTime, isNoExpiry } from "../lib/format";
import { notify } from "../lib/notify";
import { channelDeleteNote, pushProblem } from "../lib/push";
import { useAction, useApiQuery } from "../lib/query";
import { projectUrl, useTeamStanding } from "../lib/team";
import { GATEWAY_KINDS } from "../types";
import type {
  AuthConfig,
  Channel,
  LobbyConfig,
  MatchConfig,
  QConfig,
  TopicConfig,
} from "../types";

const CHANNELS_CRUMB = [{ label: "Channels", to: "/channels" }];

export function ChannelDetailPage() {
  const { id = "" } = useParams();
  const nav = useNavigate();
  const loc = useLocation();
  const ch = useApiQuery(["channel", id], () => api.channel(id));
  const projectId = ch.data?.projectId ?? null;
  // Sibling auth channels for the edit form: same project only.
  const auths = useApiQuery(
    ["project", projectId, "channels", "auth"],
    () => api.projectChannels(projectId ?? "", "auth"),
    { enabled: projectId !== null },
  );
  // Sibling push channels: what a deferred match channel may link, and the
  // name of the one it does.
  const pushes = useApiQuery(
    ["project", projectId, "channels", "push"],
    () => api.projectChannels(projectId ?? "", "push"),
    { enabled: projectId !== null && ch.data?.kind === "match" },
  );
  const standing = useTeamStanding(ch.data?.teamId);
  const limits = useLimits("channel", id);
  const act = useAction();
  const confirm = useConfirm();
  const [shown, setShown] = useState<string | null>(
    (loc.state as { shown?: string } | null)?.shown ?? null,
  );
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [localError, setLocalError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<ChannelFieldErrors>({});

  useEffect(() => {
    // Drop the once-shown secret from history state so back/forward never re-shows it.
    if ((loc.state as { shown?: string } | null)?.shown)
      void nav(loc.pathname, { replace: true, state: null });
  }, [loc.state, loc.pathname, nav]);

  if (ch.error)
    return (
      <>
        <Crumbs trail={CHANNELS_CRUMB} />
        <PageHeader />
        <Notice kind="error">{ch.error}</Notice>
      </>
    );
  if (!ch.data)
    return (
      <>
        <Crumbs trail={CHANNELS_CRUMB} />
        <PageHeader />
        <PageSkeleton />
      </>
    );
  const c = ch.data;
  // Members of the team write (secrets included); a platform admin without a
  // seat, or anyone on a legacy row with no team, only reads.
  const owner = standing.canWrite;
  // lobby/q hold no secret: the gateway verifies tokens by calling auth and
  // neither kind has a server-to-server caller, so there is nothing to rotate.
  const hasSecret = !(GATEWAY_KINDS as readonly string[]).includes(c.kind);
  // Granted no expiry (docs/decisions.md *Limit requests* #7): extend is 409.
  const noExpiry = isNoExpiry(c.expiresAt);
  const secretLabel = c.kind === "auth" ? "Channel secret" : "API key";

  const startEdit = () => {
    setForm(formFromChannel(c));
    setLocalError(null);
    setFieldErrors({});
    act.clear();
    setEditing(true);
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setFieldErrors({});
    if (c.kind === "match") {
      const errors = matchProblems(form);
      if (Object.keys(errors).length > 0) {
        setLocalError(null);
        act.clear();
        setFieldErrors(errors);
        return;
      }
    }
    let config: unknown;
    try {
      config = buildConfig(c.kind, form, "patch", c);
      setLocalError(null);
    } catch (err) {
      setLocalError(errorMessage(err));
      return;
    }
    const r = await act.run(async () => {
      try {
        return await api.updateChannel(c.id, {
          name: form.name.trim(),
          config,
        });
      } catch (err) {
        if (c.kind === "match") {
          const fields = matchRefusal(err);
          if (!fields) throw err;
          setFieldErrors(fields);
          return undefined;
        }
        if (c.kind !== "push") throw err;
        // A registration still under way and the write slot get their own
        // sentence; anything else keeps the server's.
        const p = pushProblem(err, "update");
        throw p.at === "platform" ? new Error(p.message) : err;
      }
    });
    if (r) {
      ch.set(r);
      setEditing(false);
      notify.saved("channel");
    }
  };
  const extend = async () => {
    const r = await act.run(() => api.extendChannel(c.id));
    if (r) {
      ch.set(r);
      notify.done(`Extended to ${fmtTime(r.expiresAt)}`);
    }
  };
  const rotate = async () => {
    const ok = await confirm({
      title: `Rotate the ${secretLabel.toLowerCase()}?`,
      message:
        "The current one stops working at once; every caller must be given the new value.",
      confirmLabel: `Rotate ${secretLabel.toLowerCase()}`,
      danger: true,
    });
    if (!ok.ok) return;
    const r = await act.run(() => api.rotateChannelSecret(c.id));
    if (r) {
      setShown(r.secret ?? r.apiKey ?? null);
      ch.set(r);
      notify.done(`${secretLabel} rotated`);
    }
  };
  const remove = async () => {
    const ok = await act.run(async () => {
      await api.deleteChannel(c.id);
      return true;
    });
    if (!ok) return;
    notify.deleted("channel");
    void nav(
      c.teamId && c.projectId
        ? projectUrl(c.teamId, c.projectId, "channels")
        : "/channels",
    );
  };
  const removeFromMenu = async () => {
    const ok = await confirm({
      title: `Delete ${c.name}?`,
      message: channelDeleteNote(c.kind),
      confirmLabel: "Delete channel",
      danger: true,
    });
    if (ok.ok) await remove();
  };

  const actions: HeaderAction[] = [];
  if (owner) actions.push({ label: "Edit", onClick: startEdit });
  if (!noExpiry)
    actions.push({
      label: "Extend +7 days",
      onClick: extend,
      disabled: act.busy,
    });
  if (owner && hasSecret)
    actions.push({
      label: `Rotate ${secretLabel.toLowerCase()}`,
      menu: true,
      onClick: rotate,
      disabled: act.busy,
    });
  // Owners delete from the drawer's danger zone; a seatless admin has no
  // drawer, so the verb sits in the overflow menu for them.
  if (!owner)
    actions.push({
      label: "Delete channel",
      danger: true,
      onClick: removeFromMenu,
      disabled: act.busy,
    });

  return (
    <>
      <Crumbs
        crumbs={c}
        current={c.name}
        fallback={{ label: "Channels", to: "/channels" }}
      />
      <PageHeader
        title={c.name}
        badges={
          <>
            <Badge>{c.kind}</Badge>
            {c.kind === "match" && <Badge>{matchMode(c)}</Badge>}
            <Badge
              tone={
                c.status === "active"
                  ? "ok"
                  : c.status === "expired"
                    ? "warn"
                    : "danger"
              }
            >
              {c.status}
            </Badge>
          </>
        }
        meta={
          <>
            Created by {c.createdBy ?? "—"} · {fmtTime(c.createdAt)} ·{" "}
            {noExpiry ? (
              "No expiry"
            ) : (
              <>
                Expires {fmtTime(c.expiresAt)} ({fmtRelative(c.expiresAt)})
              </>
            )}
            {c.disabledAt !== null && <> · Disabled {fmtTime(c.disabledAt)}</>}{" "}
            · id <Code>{c.id}</Code>
          </>
        }
        actions={actions}
      />
      {!owner && !standing.loading && (
        <ReadOnlyBanner detail="Platform admins can extend or delete, but never edit, rotate or issue credentials." />
      )}
      {act.error && !editing && <Notice kind="error">{act.error}</Notice>}
      {shown && (
        <SecretOnce
          label={secretLabel}
          value={shown}
          onDismiss={() => setShown(null)}
        />
      )}

      <Section title="Endpoints">
        <CopyField label="Channel id" value={c.id} />
        {c.kind === "auth" && <AuthDetails c={c} />}
        {c.kind === "topic" && <TopicDetails c={c} />}
        {c.kind === "match" && (
          <MatchDetails c={c} pushChannels={pushes.data} />
        )}
        {c.kind === "lobby" && <LobbyDetails c={c} />}
        {c.kind === "q" && <QDetails c={c} />}
        {c.kind === "push" && <PushDetails c={c} />}
      </Section>

      {c.kind === "push" && (
        <PushIosSection channel={c} owner={owner} onChanged={ch.set} />
      )}
      {c.kind === "push" && (
        <PushSenderKeyCard
          channel={c}
          owner={owner}
          onChanged={ch.set}
          onReload={ch.reload}
        />
      )}
      {c.kind === "push" && <PushStatsSection channelId={c.id} />}
      {c.kind === "push" && (
        <PushCampaigns
          channel={c}
          owner={owner}
          onCounted={() => void limits.reload()}
        />
      )}
      {c.kind === "q" && <QRedisUserCard channel={c} owner={owner} />}
      {c.kind === "auth" && c.docUrl && (
        <AuthDocKeyCard channel={c} owner={owner} />
      )}
      {c.teamId !== null && (
        <LimitsSection
          limits={limits}
          standing={standing.standing}
          onChanged={ch.reload}
          description={
            c.kind === "push"
              ? "Extend keeps a channel alive up to 28 days ahead. A team member may ask a platform admin for no expiry, more device tokens, more recipients per job or more jobs per day (a broadcast counts as one, a dry run does not; the count resets at 00:00 UTC)."
              : "Extend keeps a channel alive up to 28 days ahead. A team member may ask a platform admin for no expiry."
          }
        />
      )}

      <ResourceDrawer
        opened={editing}
        onClose={() => setEditing(false)}
        title="Edit channel"
        submitLabel="Save"
        onSubmit={save}
        busy={act.busy}
        error={editing ? (localError ?? act.error) : null}
        size="lg"
        danger={
          owner
            ? {
                label: "Delete channel",
                description: channelDeleteNote(c.kind),
                onConfirm: remove,
                disabled: act.busy,
              }
            : undefined
        }
      >
        <ChannelForm
          kind={c.kind}
          form={form}
          onChange={setForm}
          authChannels={auths.data ?? []}
          pushChannels={pushes.data}
          errors={fieldErrors}
          editing
        />
      </ResourceDrawer>
    </>
  );
}

function AuthDetails({ c }: { c: Channel }) {
  const cfg = c.config as AuthConfig;
  const providers = Object.keys(cfg.providers);
  return (
    <>
      <CopyField label="Issuer" value={c.issuer ?? ""} />
      <CopyField label="Audience" value={cfg.audience} />
      <CopyField label="Start URL" value={c.startUrl ?? ""} />
      {Object.entries(c.callbackUrls ?? {}).map(([p, url]) => (
        <CopyField key={p} label={`${p} callback`} value={url} />
      ))}
      {c.saltedIds === false && (
        <Text size="sm" c="dimmed">
          Player ids on this channel are not salted, so a listed id can be
          traced back to the provider account it came from. Channels created
          from now on are salted; to get unlinkable ids, create a new one.
        </Text>
      )}
      <Text size="sm" c="dimmed">
        Token TTL {cfg.tokenTtlSec}s · Providers:{" "}
        {providers.length
          ? providers.join(", ")
          : cfg.guest
            ? "none"
            : "none (set one to enable login)"}{" "}
        · Guest sign-in: {cfg.guest ? "on" : "off"}
      </Text>
      <Text size="sm" c="dimmed">
        Redirect allowlist:{" "}
        {cfg.redirectAllowlist.length ? (
          cfg.redirectAllowlist.map((u) => (
            <Code key={u} mr={6}>
              {u}
            </Code>
          ))
        ) : (
          <em>empty — logins cannot redirect anywhere</em>
        )}
      </Text>
      <Text size="sm" c="dimmed">
        Register the callback URL{providers.length > 1 ? "s" : ""} above in the
        OAuth app{providers.length > 1 ? "s" : ""}. Games verify JWTs with
        issuer <Code>{c.issuer}</Code> and audience <Code>{cfg.audience}</Code>.
      </Text>
    </>
  );
}

function TopicDetails({ c }: { c: Channel }) {
  const cfg = c.config as TopicConfig;
  return (
    <>
      <CopyField label="API base" value={c.apiBase ?? ""} />
      <CopyField label="WebSocket URL" value={c.wsUrl ?? ""} />
      <CopyField label="Auth channel" value={cfg.authChannelId} />
      <Text size="sm" c="dimmed">
        Create topics with <Code>POST {c.apiBase}/t</Code> using the API key as
        Bearer; clients subscribe over the WebSocket with a player JWT.
      </Text>
    </>
  );
}

function LobbyDetails({ c }: { c: Channel }) {
  const cfg = c.config as LobbyConfig;
  const caps = [
    cfg.capabilities.pos && "positions",
    cfg.capabilities.say.length && `chat (${cfg.capabilities.say.join(", ")})`,
    cfg.capabilities.party && "party",
    cfg.capabilities.event && "events",
    cfg.capabilities.debug && "debug",
  ].filter(Boolean) as string[];
  return (
    <>
      <CopyField label="WebSocket URL" value={c.wsUrl ?? ""} />
      <CopyField label="Auth channel" value={cfg.authChannelId} />
      {cfg.mapUrl !== "" && <CopyField label="Map URL" value={cfg.mapUrl} />}
      <Text size="sm" c="dimmed">
        Features: {caps.length ? caps.join(" · ") : <em>none enabled</em>}
      </Text>
      <Text size="sm" c="dimmed">
        Starting zone <Code>{cfg.defaultZone}</Code> · relay every{" "}
        {cfg.flushIntervalMs}ms · up to {cfg.rateLimit} msg/s per player · move
        delta ≤ {cfg.maxMoveDelta} · party ≤ {cfg.partySizeMax}
        {cfg.maxConnections ? ` · connections ≤ ${cfg.maxConnections}` : ""}
      </Text>
      <Text size="sm" c="dimmed">
        Clients connect with a player JWT from the auth channel and are told the
        map URL and the enabled features in the first frame. Publishing a new
        map is an edit to the map URL here — nothing is cached against it.
      </Text>
    </>
  );
}

/**
 * The scoped Redis account a `q` channel's game Lambda logs in with. Separate
 * from the channel's own card because it is **not** a channel secret: `q`
 * stores none, `rotate-secret` refuses it, and this credential lives in Redis'
 * ACL rather than in the channel row.
 */
function QRedisUserCard({
  channel,
  owner,
}: {
  channel: Channel;
  owner: boolean;
}) {
  const q = useApiQuery(["channel", channel.id, "redis-user"], () =>
    api.channelRedisUser(channel.id),
  );
  const act = useAction();
  const [password, setPassword] = useState<string | null>(null);
  const [notPersisted, setNotPersisted] = useState(false);

  const issue = async () => {
    // Clear first: a failed re-issue must not leave the *previous* password on
    // screen next to a card that now describes a different account.
    setPassword(null);
    setNotPersisted(false);
    const r = await act.run(() => api.issueChannelRedisUser(channel.id));
    if (r) {
      setPassword(r.password ?? null);
      setNotPersisted(r.persisted === false);
      q.set({ ...r, password: undefined, issued: true, configured: true });
    }
  };
  const revoke = async () => {
    const r = await act.run(() => api.revokeChannelRedisUser(channel.id));
    if (r && q.data) {
      // The password on screen belongs to an account that no longer exists.
      setPassword(null);
      setNotPersisted(false);
      q.set({ ...q.data, issued: false });
    }
  };

  return (
    <Section title="Redis account">
      {q.error ? (
        <Notice kind="error">{q.error}</Notice>
      ) : !q.data ? (
        <Loading />
      ) : (
        <>
          {act.error && <Notice kind="error">{act.error}</Notice>}
          {password && (
            <SecretOnce
              label="Redis password"
              value={password}
              onDismiss={() => setPassword(null)}
            />
          )}
          {/*
            One block, the shape `yyt channels redis-user show` prints
            (`todo/34`, owner decision 2026-09-10). Field by field, a
            participant retypes a prefix and the account — scoped to exactly
            these — answers NOPERM, or worse, differs from the gateway's by one
            character and silently relays nothing. The password is not in here:
            it exists for one render and has its own surface above.
          */}
          <CopyBlock
            label="Redis account (copy as one block)"
            lines={[
              ["channel", q.data.channelId],
              ["host", q.data.host],
              ["port", String(q.data.port)],
              ["username", q.data.username],
              ["eventKeyPrefix", q.data.eventKeyPrefix],
              ["queueKeyPrefix", q.data.queueKeyPrefix],
              ["lockKeyPrefix", q.data.lockKeyPrefix],
              ["awaiterKeyPrefix", q.data.awaiterKeyPrefix],
              ["channelPrefix", q.data.channelPrefix],
            ]}
          />
          {notPersisted && (
            <Notice kind="warn">
              The account was created but could not be written to Redis&apos;
              ACL file, so it will disappear the next time Redis restarts. Copy
              the password to keep going now, and issue again once the host is
              healthy.
            </Notice>
          )}
          <Text size="sm" c="dimmed" my="xs">
            {q.data.configured === false
              ? "This stage has no credential issuer configured, so accounts cannot be issued here yet. The prefixes above are still the ones your Lambda must use."
              : q.data.issued
                ? "Issued. The password exists only in Redis' hashed form — if it is lost, issue again (the old one stops working)."
                : "Not issued yet. Your game Lambda cannot log in until you issue one."}{" "}
            The account is scoped to this channel&apos;s prefixes above, so a
            wrong prefix fails <Code>NOPERM</Code> instead of reaching another
            game&apos;s queue.
          </Text>
          {owner && (
            <CredentialActions
              state={q.data}
              busy={act.busy}
              onIssue={issue}
              onRevoke={revoke}
              what="Redis account"
            />
          )}
        </>
      )}
    </Section>
  );
}

/**
 * Issue / re-issue / revoke for a per-channel credential card. Hidden while
 * the stage has no issuer (`configured === false`): the card still explains
 * the credential, but nothing can be minted there yet.
 */
function CredentialActions({
  state,
  busy,
  onIssue,
  onRevoke,
  what,
}: {
  state: { configured?: boolean; issued?: boolean };
  busy: boolean;
  onIssue: () => Promise<void>;
  onRevoke: () => Promise<void>;
  /** Names the credential in the confirm: "Revoke the Redis account?". */
  what: string;
}) {
  const confirm = useConfirm();
  if (state.configured === false) return null;
  const revoke = async () => {
    const r = await confirm({
      title: `Revoke the ${what}?`,
      message: "Whatever holds it stops working at once.",
      confirmLabel: `Revoke ${what}`,
      danger: true,
    });
    if (r.ok) await onRevoke();
  };
  return (
    <Group mt="sm">
      <Button variant="default" disabled={busy} onClick={() => void onIssue()}>
        {state.issued ? "Re-issue" : "Issue"}
      </Button>
      {state.issued && (
        <Button variant="default" disabled={busy} onClick={() => void revoke()}>
          Revoke
        </Button>
      )}
    </Group>
  );
}

/**
 * The server credential for the state service, on the auth channel that owns
 * the document namespace. A separate card from the channel's own secret
 * because the two have different holders: the signing secret never leaves the
 * platform, this one is pasted into a participant's game server — and rotating
 * either must leave the other alone.
 */
function AuthDocKeyCard({
  channel,
  owner,
}: {
  channel: Channel;
  owner: boolean;
}) {
  const q = useApiQuery(["channel", channel.id, "doc-key"], () =>
    api.channelDocKey(channel.id),
  );
  const act = useAction();
  const [apiKey, setApiKey] = useState<string | null>(null);

  const issue = async () => {
    // Cleared first: a failed re-issue must not leave the previous key on
    // screen beside a card that now describes a different one.
    setApiKey(null);
    const r = await act.run(() => api.issueChannelDocKey(channel.id));
    if (r) {
      setApiKey(r.apiKey ?? null);
      // Neither count is on the issue response; keeping the previous ones
      // beats making them vanish from the card until the next refetch.
      q.set({
        ...r,
        apiKey: undefined,
        issued: true,
        documents: r.documents ?? q.data?.documents,
        profiles: r.profiles ?? q.data?.profiles,
      });
    }
  };
  const revoke = async () => {
    const r = await act.run(() => api.revokeChannelDocKey(channel.id));
    if (r && q.data) {
      setApiKey(null);
      q.set({ ...q.data, issued: false });
    }
  };

  return (
    <Section title="Document storage">
      {q.error ? (
        <Notice kind="error">{q.error}</Notice>
      ) : !q.data ? (
        <Loading />
      ) : (
        <>
          {act.error && <Notice kind="error">{act.error}</Notice>}
          {apiKey && (
            <SecretOnce
              label="Document API key"
              value={apiKey}
              onDismiss={() => setApiKey(null)}
            />
          )}
          <CopyField label="Base URL" value={q.data.docUrl} />
          <CopyField label="Path" value={q.data.writePath} />
          <CopyField label="KV path" value={q.data.kvPath} />
          <Text size="sm" c="dimmed" my="xs">
            {q.data.configured === false
              ? "This stage has no document service deployed, so a key cannot be issued here yet."
              : q.data.issued
                ? "Issued. The key is shown once — if it is lost, issue again (the old one stops working)."
                : "Not issued yet. Your game server cannot write documents until you issue one."}
            {q.data.documents !== undefined && (
              <>
                {" "}
                {q.data.documents} document
                {q.data.documents === 1 ? "" : "s"} stored.
              </>
            )}
            {q.data.profiles !== undefined && q.data.profiles > 0 && (
              <>
                {" "}
                {q.data.profiles} social profile
                {q.data.profiles === 1 ? "" : "s"}; deleting this channel takes
                the friend graph with it.
              </>
            )}
          </Text>
          <Text size="sm" c="dimmed" my="xs">
            Your server writes with <Code>Authorization: Bearer</Code> and{" "}
            <Code>If-Match</Code> set to the version it read (<Code>0</Code> to
            create). A stale version is answered <Code>409</Code> with the
            version that won, so two results landing on one inventory cannot
            silently overwrite each other. Players read only their own document,
            with the channel JWT they already hold. The same key is the server
            credential for every kv collection of this project (the KV path,
            with the collection id); revoking it cuts kv access too.
          </Text>
          {owner && (
            <CredentialActions
              state={q.data}
              busy={act.busy}
              onIssue={issue}
              onRevoke={revoke}
              what="document API key"
            />
          )}
        </>
      )}
    </Section>
  );
}

function QDetails({ c }: { c: Channel }) {
  const cfg = c.config as QConfig;
  const r = c.redis;
  return (
    <>
      <CopyField label="WebSocket URL" value={c.wsUrl ?? ""} />
      <CopyField label="Auth channel" value={cfg.authChannelId} />
      {cfg.maxConnections && (
        <Text size="sm" c="dimmed">
          Connections ≤ {cfg.maxConnections}
        </Text>
      )}
      {r && (
        <>
          <CopyBlock
            label="tslib prefixes (copy as one block)"
            lines={[
              ["eventKeyPrefix", r.eventKeyPrefix],
              ["queueKeyPrefix", r.queueKeyPrefix],
              ["lockKeyPrefix", r.lockKeyPrefix],
              ["awaiterKeyPrefix", r.awaiterKeyPrefix],
              ["channelPrefix", r.channelPrefix],
            ]}
          />
          <CopyField label="Redis ACL key pattern" value={r.aclKeyPattern} />
          <CopyField
            label="Redis ACL channel pattern"
            value={r.aclChannelPattern}
          />
          <CopyField label="Redis username" value={r.aclUsername} />
        </>
      )}
      <Text size="sm" c="dimmed">
        Your entry API allocates the game id and writes the start event; player
        sockets then connect with <Code>&amp;gameId=…</Code> appended to the
        WebSocket URL. Copy the <strong>prefix block above</strong> and set each
        tslib prefix option from it unchanged: the Redis account issued for this
        channel is scoped to <Code>{r?.aclKeyPattern}</Code>, so a prefix you
        invent lands outside it, and one that merely differs is a silent no-op
        rather than an error. Pass them to the prefix options directly — a
        helper that appends a segment of its own (a second <Code>queue:</Code>)
        leaves you writing to a key nobody reads.
      </Text>
    </>
  );
}

/** A live channel is stored without the key. */
const matchMode = (c: Channel) => (c.config as MatchConfig).mode ?? "live";

function MatchDetails({
  c,
  pushChannels,
}: {
  c: Channel;
  /** The project's push channels, for the linked one's name. */
  pushChannels: Channel[] | undefined;
}) {
  const cfg = c.config as MatchConfig;
  const deferred = cfg.mode === "deferred";
  const result = cfg.callbackUrl ? "callback" : "members only";
  const callback = cfg.callbackUrl ? (
    <CopyField label="Callback URL" value={cfg.callbackUrl} />
  ) : null;
  if (!deferred)
    return (
      <>
        <CopyField label="WebSocket URL" value={c.wsUrl ?? ""} />
        <CopyField label="Auth channel" value={cfg.authChannelId} />
        {callback}
        <Text size="sm" c="dimmed">
          Mode: live · party size {cfg.partySize} · wait {cfg.waitTimeoutSec}s ·
          on timeout: {cfg.onTimeout} · result: {result}
        </Text>
      </>
    );
  // `…/m/{id}/ticket` → `…/m/{id}`: accept and decline are its siblings.
  const base = c.ticketUrl?.replace(/\/ticket$/, "");
  const push = cfg.pushChannelId;
  return (
    <>
      {c.apiBase && <CopyField label="API base" value={c.apiBase} />}
      <CopyField label="Auth channel" value={cfg.authChannelId} />
      {callback}
      {c.ticketUrl && base ? (
        <>
          <CopyText
            label="Ticket routes"
            value={[
              `POST ${c.ticketUrl}`,
              `GET ${c.ticketUrl}`,
              `DELETE ${c.ticketUrl}`,
              `POST ${base}/accept`,
              `POST ${base}/decline`,
            ].join("\n")}
          />
          <Text size="sm" c="dimmed">
            Every request carries a player JWT of the auth channel as Bearer.{" "}
            <Code>POST</Code> queues the player (again: back of the queue),{" "}
            <Code>GET</Code> reads the ticket — <Code>waiting</Code>,{" "}
            <Code>proposed</Code>, <Code>confirmed</Code>, <Code>expired</Code>,{" "}
            <Code>declined</Code> or <Code>failed</Code> — and{" "}
            <Code>DELETE</Code> cancels it. A proposed match needs every
            member&rsquo;s accept within the accept window; a decline dissolves
            it.
          </Text>
          <Text size="sm" c="dimmed">
            Poll <Code>GET</Code> no faster than every few seconds: the ticket
            API is throttled at 5 requests/s per stage. After a decline or an
            unanswered proposal, <Code>POST …/ticket</Code> can answer 429{" "}
            <Code>cooldown</Code> with <Code>details.retryAfter</Code>.
          </Text>
        </>
      ) : (
        <Text size="sm" c="dimmed">
          The match service has no HTTP host on this stage, so the ticket routes
          do not exist here yet.
        </Text>
      )}
      <Text size="sm" c="dimmed">
        Mode: deferred · party size {cfg.partySize} · wait {cfg.waitTimeoutSec}s
        · accept window {cfg.acceptTimeoutSec}s · result TTL {cfg.resultTtlSec}s
        · on timeout: {cfg.onTimeout} · result: {result}
      </Text>
      <Text size="sm" c="dimmed">
        Push channel:{" "}
        {push ? (
          <>
            <Anchor
              component={Link}
              to={`/channels/${encodeURIComponent(push)}`}
              size="sm"
            >
              {pushChannels?.find((p) => p.id === push)?.name ?? push}
            </Anchor>{" "}
            (<Code>{push}</Code>) — a data-only message{" "}
            <Code>{"{channelId, matchId, state}"}</Code> tells the app to read
            its ticket.
          </>
        ) : (
          "none — clients poll their ticket while the app is open."
        )}
      </Text>
    </>
  );
}
