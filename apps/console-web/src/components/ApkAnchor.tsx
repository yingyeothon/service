import { Anchor, type AnchorProps } from "@mantine/core";
import type { ReactNode } from "react";
import { progressSuffix, useApkDownload } from "../lib/apkDownload";

/**
 * A CDN download link that saves an APK as `filename` (lib/apkDownload.ts);
 * any other file follows the link as before.
 */
export function ApkAnchor({
  href,
  filename,
  children,
  ...props
}: AnchorProps & {
  href: string;
  filename: string;
  children: ReactNode;
  target?: string;
  rel?: string;
}) {
  const dl = useApkDownload(href, filename);
  return (
    <Anchor
      {...props}
      href={href}
      onClick={dl.onClick}
      aria-busy={dl.progress !== undefined || undefined}
    >
      {children}
      {progressSuffix(dl.progress)}
    </Anchor>
  );
}
