import { Anchor, Button, Card, Group, Table, Text } from "@mantine/core";
import { IconDownload } from "@tabler/icons-react";
import { Link, useSearchParams } from "react-router";
import { api, ApiError } from "../api";
import { ApkAnchor } from "../components/ApkAnchor";
import { DataTable } from "../components/DataTable";
import { EmptyState } from "../components/EmptyState";
import { PageHeader } from "../components/PageHeader";
import { OpenAppButton } from "../components/OpenAppButton";
import { Notice } from "../components/ui";
import { progressSuffix, useApkDownload } from "../lib/apkDownload";
import { apkDownloadName, isIosUserAgent } from "../lib/catalog";
import { fmtTime } from "../lib/format";
import { useApiQuery } from "../lib/query";
import type { InstallerDownload } from "../types";

export interface InstallerList {
  downloads: InstallerDownload[];
  /** Set when the route answered 503 `installer_untrusted`: nothing to offer. */
  untrusted: boolean;
}

const isUntrusted = (e: unknown): boolean =>
  e instanceof ApiError &&
  e.status === 503 &&
  typeof e.details === "object" &&
  e.details !== null &&
  (e.details as { reason?: unknown }).reason === "installer_untrusted";

/**
 * Latest installer builds, newest first. Only the `installer_untrusted` 503
 * (the installer app's team is not admin-locked) is folded into an empty
 * list; any other failure surfaces as an error.
 */
export function useInstallerDownloads() {
  return useApiQuery<InstallerList>(["catalog", "installer"], async () => {
    try {
      return { downloads: await api.installerDownloads(), untrusted: false };
    } catch (e) {
      if (isUntrusted(e)) return { downloads: [], untrusted: true };
      throw e;
    }
  });
}

const onIosDevice = (): boolean =>
  isIosUserAgent(navigator.userAgent, navigator.maxTouchPoints);

/**
 * The build this device should take (the route lists the newest build per
 * platform, newest first): an iPhone/iPad gets the ad-hoc iOS build it can
 * install over the air, or nothing (an APK is no use there); anything else
 * the newest APK (a newer AAB installs nowhere), then the newest build that
 * is not iOS, falling back to the newest of all.
 */
export const latestDownload = (
  list: InstallerList | undefined,
  ios = false,
): InstallerDownload | undefined => {
  const d = list?.downloads;
  if (ios) return d?.find((x) => x.ios);
  return (
    d?.find((x) => x.platform === "android" && /\.apk$/i.test(x.filename)) ??
    d?.find((x) => x.platform !== "ios") ??
    d?.[0]
  );
};

/**
 * The iOS build is ad-hoc (docs/decisions.md, _Console app and push on iOS_
 * #1): iOS installs it only on a device in its provisioning profile, and a
 * newly added device needs a re-exported build, so only a later upload
 * installs on it. `itms-services` links work from Safari, not from in-app
 * browsers.
 */
function AdHocHint() {
  return (
    <Text size="xs" c="dimmed" mt={4}>
      The iOS app is an ad-hoc build: it installs only on a device added to its
      provisioning profile. If this device is registered, open this page in
      Safari and tap <strong>Install app</strong>. If not, send the platform
      owner this device&apos;s UDID; the next build after it is added installs.
    </Text>
  );
}

/** The console app's own name on the device, for the saved APK. */
const installerFile = (d: InstallerDownload): string =>
  apkDownloadName({ name: "잉여톤", version: d.version });

const platformLabel = (p: InstallerDownload["platform"]): string =>
  p === "android" ? "Android" : p === "ios" ? "iOS" : p;

/** The card's button; an APK is saved as `잉여톤-<version>.apk`. */
function InstallerButton({
  href,
  filename,
  label,
}: {
  href: string;
  filename: string;
  label: string;
}) {
  const dl = useApkDownload(href, filename);
  return (
    <Button
      component="a"
      href={href}
      onClick={dl.onClick}
      aria-busy={dl.progress !== undefined || undefined}
      variant="default"
      leftSection={<IconDownload size={16} aria-hidden="true" />}
    >
      {label}
      {progressSuffix(dl.progress)}
    </Button>
  );
}

/**
 * Download button for the latest installer build. Renders nothing while the
 * list loads, is empty, or the route is unavailable: the callers all have a
 * layout that works without it. An iPhone/iPad facing builds of which none
 * is ad-hoc gets a card that says so instead of an APK.
 */
export function InstallerDownloadCard({ compact }: { compact?: boolean }) {
  const list = useInstallerDownloads();
  const ios = onIosDevice();
  const latest = latestDownload(list.data, ios);
  if (!latest) {
    if (!ios || !list.data?.downloads.length) return null;
    return (
      <Card padding="md" mb="md">
        <Text fw={500}>잉여톤 app</Text>
        <Text size="sm" c="dimmed">
          No iOS build of the 잉여톤 app can be installed over the air yet: the
          newest iOS build, if any, is not an ad-hoc build.
          {compact && (
            <>
              {" "}
              <Anchor component={Link} to="/installer" size="sm">
                All builds
              </Anchor>
            </>
          )}
        </Text>
      </Card>
    );
  }
  const installUrl = ios ? latest.ios?.installUrl : undefined;
  const href = installUrl ?? latest.url;
  return (
    <Card padding="md" mb="md">
      <Group justify="space-between" align="center" wrap="wrap">
        <div>
          <Text fw={500}>잉여톤 app</Text>
          <Text size="sm" c="dimmed">
            Installs the catalog apps on your device, keeps them updated, and
            tracks project issues. Latest: <strong>{latest.filename}</strong>
            {latest.version ? ` (v${latest.version})` : ""} ·{" "}
            {platformLabel(latest.platform)} · {fmtTime(latest.createdAt)}
          </Text>
          {installUrl && <AdHocHint />}
        </div>
        <Group gap="sm">
          <InstallerButton
            href={href}
            filename={installerFile(latest)}
            label={`${installUrl ? "Install app" : "Download installer"}${
              latest.version ? ` v${latest.version}` : ""
            }`}
          />
          <OpenAppButton />
          {compact && (
            <Anchor component={Link} to="/installer" size="sm">
              All builds
            </Anchor>
          )}
        </Group>
      </Group>
    </Card>
  );
}

export function InstallerPage() {
  const list = useInstallerDownloads();
  const downloads = list.data?.downloads;
  const ios = onIosDevice();
  const [params] = useSearchParams();
  // Where "Open app" lands on a phone without the app (lib/appHandoff.ts).
  const appMissing = params.get("app") === "missing";
  return (
    <>
      <PageHeader
        title="Installer"
        description="The newest build of the device installer per platform."
      />
      {appMissing && !ios && (
        <Notice kind="warn">
          This phone has no 잉여톤 app that can take a sign-in from the web
          (none installed, or older than 1.6.1). Install or update from the APK
          below, then tap <strong>Open app</strong> again.
        </Notice>
      )}
      {appMissing && ios && (
        <Notice kind="warn">
          Safari opened the sign-in link instead of the 잉여톤 app, so the link
          is spent. Either the app is not installed (install it from this page
          once an ad-hoc build is listed), or iOS stopped opening the app from
          links after <strong>Open in Safari</strong> was chosen once. To turn
          that back on, tap <strong>Open app</strong>, long-press the link and
          choose <strong>Open in 잉여톤</strong> (that attempt may fail), then
          tap <strong>Open app</strong> again for a fresh link. In an in-app
          browser (KakaoTalk and the like), open this page in Safari.
        </Notice>
      )}
      {list.error && <Notice kind="error">{list.error}</Notice>}
      {list.data?.untrusted && (
        <Notice kind="warn">
          The installer app&apos;s team is not admin-locked, so its builds are
          not served. An admin fixes this under Members → Installer app.
        </Notice>
      )}
      {list.data &&
        !list.data.untrusted &&
        list.data.downloads.length === 0 && (
          <EmptyState
            title="No installer build is published yet."
            hint="An admin picks the installer app under Members → Installer app; builds are listed here as soon as one is uploaded."
          />
        )}
      {/* Mounted only with data: a second observer while the query is in
          error state would refetch (staleTime 0), flip the page back to the
          skeleton, unmount itself, and loop. */}
      {list.data && <InstallerDownloadCard />}
      {downloads?.some((d) => d.platform === "android") && (
        <Text size="sm" c="dimmed" mb="md">
          Android: open the APK on the device and allow installs from this
          source when asked. The installer then signs in with the same GitHub
          account and updates itself from this list.
        </Text>
      )}
      {/* On iOS the card itself explains the ad-hoc build. */}
      {!ios && downloads?.some((d) => d.ios) && (
        <Text size="sm" c="dimmed" mb="md">
          iOS: the build is ad-hoc, so it installs only on an iPhone or iPad
          added to its provisioning profile. Open this page in Safari on that
          device and tap <strong>Install app</strong>.
        </Text>
      )}
      {(list.loading || (downloads && downloads.length > 0)) && (
        <DataTable
          columns={[
            { key: "file", label: "File" },
            { key: "version", label: "Version" },
            { key: "platform", label: "Platform" },
            { key: "published", label: "Published" },
          ]}
          rows={downloads}
          loading={list.loading && !list.data}
          rowKey={(d) => d.url}
          minWidth={560}
          empty={{ title: "No installer build is published yet." }}
          render={(d) => (
            <>
              <Table.Td>
                <ApkAnchor
                  href={d.url}
                  filename={installerFile(d)}
                  size="sm"
                  fw={500}
                >
                  {d.filename}
                </ApkAnchor>
                {ios && d.ios && (
                  <Button
                    component="a"
                    href={d.ios.installUrl}
                    size="compact-sm"
                    variant="default"
                    ml="sm"
                  >
                    Install on this device
                  </Button>
                )}
              </Table.Td>
              <Table.Td>
                {d.version ?? "—"}
                {d.buildNumber ? ` (${d.buildNumber})` : ""}
              </Table.Td>
              <Table.Td>{platformLabel(d.platform)}</Table.Td>
              <Table.Td>{fmtTime(d.createdAt)}</Table.Td>
            </>
          )}
        />
      )}
    </>
  );
}
