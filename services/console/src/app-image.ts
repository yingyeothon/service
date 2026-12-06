import { z } from "zod";

/*
 * An app's public pictures on the artifact CDN, keyed by their hash: the
 * preview image (docs/decisions.md *Catalog share links and install bridge*
 * #11) and the square icon (#14). One pipeline, two slots that differ only in
 * where they live and which shapes they accept. Pure helpers; the routes live
 * with the other app writes in `catalog.ts`.
 */

export const APP_IMAGE_SLOTS = ["image", "icon"] as const;
export type AppImageSlot = (typeof APP_IMAGE_SLOTS)[number];

interface SlotSpec {
  /** The CDN folder under `apps/{appId}/`. */
  dir: string;
  /** The staging upload id's prefix. */
  upload: string;
  /** The staged object's file name. */
  file: string;
  minSide: number;
  /** An icon must be square: stores and messengers crop it otherwise. */
  square: boolean;
}

const SLOTS: Record<AppImageSlot, SlotSpec> = {
  image: {
    dir: "images",
    upload: "img",
    file: "image.png",
    minSide: 200,
    square: false,
  },
  icon: {
    dir: "icons",
    upload: "icon",
    file: "icon.png",
    minSide: 192,
    square: true,
  },
};

export const APP_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const APP_IMAGE_MIN_SIDE = SLOTS.image.minSide;
export const APP_ICON_MIN_SIDE = SLOTS.icon.minSide;
export const APP_IMAGE_MAX_SIDE = 4096;
export const APP_IMAGE_TYPE = "image/png";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/, "lowercase hex SHA-256");
export const appImageBody = z
  .object({
    size: z.number().int().min(1).max(APP_IMAGE_MAX_BYTES),
    sha256,
  })
  .strict();
export const appImageCommitBody = z.object({ sha256 }).strict();

/** Served images: `immutable`, since a new image is a new key. */
export const APP_IMAGE_CACHE_CONTROL = "public, max-age=31536000, immutable";

/** Where an app's pictures of `slot` live on the CDN. */
export const appImagePrefix = (appId: string, slot: AppImageSlot = "image") =>
  `apps/${appId}/${SLOTS[slot].dir}/`;
/** The CDN key: under the app's own prefix, named by the content. */
export const appImageKey = (
  appId: string,
  hash: string,
  slot: AppImageSlot = "image",
) => `${appImagePrefix(appId, slot)}${hash}.png`;
/**
 * The staging "upload id": no pending-upload row carries it, so the daily
 * `uploads/` sweep removes a picture that was never committed.
 */
export const appImageUploadId = (
  appId: string,
  hash: string,
  slot: AppImageSlot = "image",
) => `${SLOTS[slot].upload}-${appId}-${hash}`;
/** Scoped to the app: another app's upload of the same bytes is its own object. */
export const appImageStagingKey = (
  appId: string,
  hash: string,
  slot: AppImageSlot = "image",
) => `uploads/${appImageUploadId(appId, hash, slot)}/${SLOTS[slot].file}`;

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/**
 * The dimensions a PNG declares, or why it is refused for `slot`: the 8-byte
 * signature, then the first chunk must be `IHDR` (width and height at bytes
 * 16–23).
 */
export function pngDimensions(
  bytes: Buffer,
  slot: AppImageSlot = "image",
): { width: number; height: number } | { error: string } {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE))
    return { error: "not a PNG" };
  if (bytes.toString("latin1", 12, 16) !== "IHDR")
    return { error: "PNG without an IHDR header" };
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const { minSide, square } = SLOTS[slot];
  if (square && width !== height)
    return { error: `${slot} is ${width}×${height}; it must be square` };
  if (
    Math.min(width, height) < minSide ||
    Math.max(width, height) > APP_IMAGE_MAX_SIDE
  )
    return {
      error: `${slot} is ${width}×${height}; each side must be ${minSide}–${APP_IMAGE_MAX_SIDE} px`,
    };
  return { width, height };
}
