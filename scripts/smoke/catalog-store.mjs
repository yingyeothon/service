#!/usr/bin/env node
// Smoke test for catalog store links on dev (docs/decisions.md *Catalog share
// links and install bridge* #14, todo/92): app → host checks (400s) → store
// addresses → the public `/s/{appId}` page and its JSON twin → a square icon
// (and a refused non-square one) as the card image → an unchanged PATCH
// writes nothing → a takedown closes the page → cleared addresses close it
// → cleanup. Usage: scripts/smoke/catalog-store.mjs <baseUrl> <debugKey>
// Needs the console stack deployed with `--param debugHooks=1`. Never prints
// cookies or presigned URLs.
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { ensureTeam } from "./_team.mjs";
import {
  asUser,
  createChecker,
  debugLogin,
  exitOnCrash,
  jsonClient,
} from "./_lib.mjs";

const [base, debugKey] = process.argv.slice(2);
if (!base || !debugKey) {
  console.error("usage: catalog-store.mjs <baseUrl> <debugKey>");
  process.exit(2);
}
exitOnCrash();
const { check, finish } = createChecker();
const call = jsonClient({ base, writeSlotMs: 550, redirect: "manual" });
const login = debugLogin(call, base, debugKey, check);
const as = asUser(base);

const owner = await login("smoke-sto-owner", "member", -2301);
const stranger = await login("smoke-sto-stranger", "member", -2302);
const boss = await login("smoke-sto-admin", "admin", -2303);
const team = await ensureTeam(call, base, as(owner), "smoke-store", check);

const PLAY = "https://play.google.com/store/apps/details?id=com.example.smoke";
const APPLE = "https://apps.apple.com/app/example/id1000000000";

/** A real, minimal PNG (grey, w × h): the commit reads IHDR. */
function png(w, h) {
  const crc = (buf) => {
    let c = ~0;
    for (const b of buf) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return ~c >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const rows = Buffer.alloc((w + 1) * h, 0x80);
  for (let y = 0; y < h; y++) rows[y * (w + 1)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function upload(appId, slot, bytes) {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const g = await call(`/catalog/apps/${appId}/${slot}`, {
    method: "POST",
    headers: as(owner),
    body: { size: bytes.length, sha256 },
  });
  if (g.status !== 201) return g;
  const put = await fetch(g.body.url, {
    method: "PUT",
    headers: g.body.headers,
    body: bytes,
  });
  check(`PUT ${slot} to presigned URL`, put.ok, String(put.status));
  return call(`/catalog/apps/${appId}/${slot}/commit`, {
    method: "POST",
    headers: as(owner),
    body: { sha256 },
  });
}

const suffix = Date.now().toString(36);
const appName = `smoke-sto-${suffix}`;
const app = await call(`/projects/${team.prjId}/catalog/apps`, {
  method: "POST",
  headers: as(owner),
  body: {
    name: appName,
    path: `com.example.${suffix}`,
    description: "team-only text",
  },
});
check("create app", app.status === 201, app.text.slice(0, 160));
const appId = app.body?.id;
try {
  check(
    "a new app has no store link",
    app.body?.storeLinks === null &&
      app.body?.storeUrl === null &&
      app.body?.icon === null,
  );
  const page = () => call(`/s/${appId}`);
  const twin = () => call(`/catalog/store/${appId}`);
  const none = await page();
  check("no address: 404 page", none.status === 404, String(none.status));
  check("no address: twin 404", (await twin()).status === 404);

  const patch = (storeLinks, who = owner) =>
    call(`/catalog/apps/${appId}`, {
      method: "PATCH",
      headers: as(who),
      body: { storeLinks },
    });
  for (const [label, bad] of [
    ["swapped platform", { android: APPLE }],
    ["http", { android: "http://play.google.com/store" }],
    ["look-alike host", { ios: "https://apps.apple.com.evil.example/x" }],
    ["userinfo", { android: "https://play.google.com@evil.example/x" }],
    ["two-line title", { title: "a\nb" }],
  ]) {
    const r = await patch(bad);
    check(`refuses ${label} (400)`, r.status === 400, String(r.status));
  }
  check(
    "a stranger cannot write (404)",
    (await patch({ android: PLAY }, stranger)).status === 404,
  );

  const set = await patch({
    android: PLAY,
    title: "Smoke Store",
    summary: "First line\nSecond",
  });
  check(
    "records the store link",
    set.status === 200 && set.body?.storeLinks?.android === PLAY,
    set.text.slice(0, 200),
  );
  check(
    "storeUrl is the console's /s/",
    set.body?.storeUrl === `${base}/s/${appId}`,
    String(set.body?.storeUrl),
  );

  const p = await page();
  const html = p.text;
  check("page 200", p.status === 200, String(p.status));
  check("page is no-store", (p.cache ?? "").includes("no-store"));
  check("page has noindex", p.headers.get("x-robots-tag") === "noindex");
  check(
    "page og:title",
    html.includes('<meta property="og:title" content="Smoke Store">'),
  );
  check("page og:description", html.includes('content="First line"'));
  check("page hides the description", !html.includes("team-only text"));
  check("page links Google Play", html.includes(`href="${PLAY}"`));
  const t = await twin();
  check(
    "twin",
    t.status === 200 && t.body?.android === PLAY && t.body?.ios === null,
    t.text.slice(0, 200),
  );

  // The icon: a non-square PNG is refused, a square one becomes the card image.
  const wide = await upload(appId, "icon", png(300, 200));
  check(
    "non-square icon refused (400)",
    wide.status === 400,
    String(wide.status),
  );
  const icon = await upload(appId, "icon", png(256, 256));
  check(
    "square icon committed",
    icon.status === 200 && icon.body?.icon?.width === 256,
    icon.text.slice(0, 200),
  );
  if (icon.body?.icon?.url) {
    const head = await fetch(icon.body.icon.url, { method: "HEAD" });
    check(
      "CDN serves the icon as PNG",
      head.ok && head.headers.get("content-type") === "image/png",
      `${head.status} ${head.headers.get("content-type")}`,
    );
    const withIcon = await page();
    check(
      "page og:image is the icon",
      withIcon.text.includes(
        `<meta property="og:image" content="${icon.body.icon.url}">`,
      ),
    );
    check(
      "square icon → summary card",
      withIcon.text.includes('twitter:card" content="summary"'),
    );
  }

  // An unchanged PATCH (a sync pass) writes nothing.
  const again = await patch({
    android: PLAY,
    title: "Smoke Store",
    summary: "First line\nSecond",
  });
  check(
    "unchanged PATCH keeps updatedAt",
    again.status === 200 &&
      again.body?.updatedAt === (icon.body ?? set.body)?.updatedAt,
    `${again.body?.updatedAt} vs ${(icon.body ?? set.body)?.updatedAt}`,
  );

  // A takedown (no listing row) closes the page; restore reopens it.
  const down = await call(`/admin/catalog/listings/${appId}/takedown`, {
    method: "POST",
    headers: as(boss),
    body: {},
  });
  check(
    "takedown",
    down.status === 200 || down.status === 204,
    String(down.status),
  );
  const hidden = await page();
  check(
    "takedown: same 404 page",
    hidden.status === 404 && hidden.text === none.text,
  );
  check(
    "restore",
    (
      await call(`/admin/catalog/listings/${appId}/takedown`, {
        method: "DELETE",
        headers: as(boss),
      })
    ).status === 204,
  );
  check("restored: 200", (await page()).status === 200);

  // The share page keeps its own image rule and is unaffected (unlisted: 404).
  check("/i/ unaffected", (await call(`/i/${appId}`)).status === 404);

  // Clearing both addresses closes it again.
  const cleared = await patch(null);
  check("clear all", cleared.status === 200 && cleared.body?.storeUrl === null);
  check("cleared: 404", (await page()).status === 404);
} finally {
  // Runs on a failed check too: no takedown or app is left behind.
  if (appId) {
    await call(`/admin/catalog/listings/${appId}/takedown`, {
      method: "DELETE",
      headers: as(boss),
    });
    const delApp = await call(`/catalog/apps/${appId}`, {
      method: "DELETE",
      headers: as(owner),
    });
    check(
      "delete app (its icons go with it)",
      delApp.status === 204,
      String(delApp.status),
    );
  }
}

finish("\nALL OK", (n) => `\n${n} FAILED`);
