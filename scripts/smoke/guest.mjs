#!/usr/bin/env node
// Smoke test for guest sign-in on dev (`docs/decisions.md` *Guest sign-in*):
// issue, same secret = same player, refusals and CORS, a guest and a
// non-guest in one gateway party, state reads but no writes, then a flood of
// sign-ins that must leave `/verify` alone and end in the address limit.
// Usage: scripts/smoke/guest.mjs <authBase> <debugKey> <consoleBase> <stateBase> <gatewayWsUrl> <matchApiUrl>
// auth and console must be deployed on dev with `--param debugHooks=1`.
// The last part spends this address's 10-minute budget: a rerun has to wait
// for the next window. Never prints tokens or secrets.
import { randomBytes } from "node:crypto";
import { ensureTeam } from "./_team.mjs";
import {
  consoleLogin,
  createChecker,
  exitOnCrash,
  jsonClient,
  mintToken,
  sleep,
  wsConnector,
} from "./_lib.mjs";

const [authBase, debugKey, consoleBase, stateBase, gwArg, matchBase] =
  process.argv.slice(2);
if (
  !authBase ||
  !debugKey ||
  !consoleBase ||
  !stateBase ||
  !gwArg ||
  !matchBase
) {
  console.error(
    "usage: guest.mjs <authBase> <debugKey> <consoleBase> <stateBase> <gatewayWsUrl> <matchApiUrl>",
  );
  process.exit(2);
}
exitOnCrash();
const gwBase = gwArg.replace(/\/+$/, "");
const { check, finish } = createChecker();
const json = jsonClient({ timeoutMs: 15_000 });
const dbg = { "x-debug-key": debugKey };
const origin = "https://game.example";
const newSecret = () => randomBytes(32).toString("base64url");
const guest = (ch, guestSecret, headers = {}) =>
  json(`${authBase}/c/${ch}/guest`, {
    method: "POST",
    headers: { origin, ...headers },
    body: { guestSecret },
  });
const verify = (ch, jwt) =>
  json(`${authBase}/c/${ch}/verify`, {
    headers: { authorization: `Bearer ${jwt}` },
  });
const reason = (r) => r.body?.error?.details?.reason;
const code = (r) => r.body?.error?.code;
/** API Gateway's own answers have `message` at the top and no `error`. */
const fromGateway = (r) =>
  r.body?.error === undefined && typeof r.body?.message === "string";
const acao = (r) => r.headers.get("access-control-allow-origin");

// 1. a team, an open channel, a closed one and one that expires at once
const cookie = await consoleLogin(
  json,
  consoleBase,
  debugKey,
  { login: "smoke-guest-admin", githubId: -1093, role: "admin" },
  check,
);
const team = await ensureTeam(json, consoleBase, cookie, "smoke-guest", check);
const seed = async (over) =>
  (
    await json(`${authBase}/debug/channels`, {
      method: "POST",
      headers: dbg,
      // An hour, not the hook's week: a guest channel must not linger.
      body: {
        audience: "guest-smoke",
        projectId: team.prjId,
        ttlSec: 3600,
        ...over,
      },
    })
  ).body?.channelId;
const open = await seed({ guest: true });
const closed = await seed({});
const expired = await seed({ guest: true, ttlSec: 1 });
const expiredAt = Date.now();
check("seed channels", !!open && !!closed && !!expired);

// 2. issue
const secret = newSecret();
const first = await guest(open, secret);
if (code(first) === "rate_limited") {
  console.log("this address has no sign-ins left: rerun in up to 10 minutes");
  process.exit(1);
}
check("open channel issues", first.status === 200, String(first.status));
check(
  "answer is {jwt, userId, exp}",
  Object.keys(first.body ?? {})
    .sort()
    .join() === "exp,jwt,userId" && /^[0-9a-f]{32}$/.test(first.body.userId),
);
check("a browser may read it", acao(first) === origin);
const again = await guest(open, secret);
check("same secret = same player", again.body?.userId === first.body?.userId);
const other = await guest(open, newSecret());
check(
  "another secret = another player",
  other.status === 200 && other.body.userId !== first.body?.userId,
);
const v = await verify(open, first.body?.jwt);
check(
  "verify says guest",
  v.status === 200 &&
    v.body.guest === true &&
    v.body.userId === first.body?.userId,
);
const mint = mintToken(json, authBase, debugKey, open);
const player = await mint("smoke-player");
const vp = await verify(open, player);
check("verify says a player is not", vp.body?.guest === false);

// 3. refusals
const off = await guest(closed, secret);
check(
  "closed channel → 403 guest_disabled, readable",
  off.status === 403 &&
    reason(off) === "guest_disabled" &&
    acao(off) === origin,
  String(off.status),
);
const bad = await guest(open, "short");
check(
  "malformed secret → 400 without echo",
  bad.status === 400 &&
    code(bad) === "bad_request" &&
    !bad.text.includes("short"),
);
const missing = await guest("ch_nope", secret);
check("unknown channel → 404", missing.status === 404);
await sleep(Math.max(0, 2500 - (Date.now() - expiredAt)));
const gone = await guest(expired, secret);
check("expired channel → 410", gone.status === 410, String(gone.status));
const slash = await json(`${authBase}/c/${open}/guest/`, {
  method: "POST",
  body: { guestSecret: secret },
});
check(
  "a trailing slash is not a way round the throttle",
  slash.status === 404,
  String(slash.status),
);
const pre = await json(`${authBase}/c/${open}/guest`, {
  method: "OPTIONS",
  headers: {
    origin,
    "access-control-request-method": "POST",
    "access-control-request-headers": "content-type",
  },
});
check(
  "preflight",
  pre.status === 204 &&
    acao(pre) === origin &&
    pre.headers.get("access-control-allow-headers")?.includes("content-type") &&
    pre.headers.get("access-control-allow-credentials") === null,
);
const cfg = async (ch) =>
  (await json(`${authBase}/c/${ch}/.well-known/config`)).body;
const [cfgOpen, cfgClosed] = [await cfg(open), await cfg(closed)];
check(
  "well-known announces guest outside providers",
  cfgOpen?.guest === true &&
    cfgClosed?.guest === false &&
    cfgOpen.providers.length === 0,
);

// 4. the address counted is this machine's, not a header's
const seen = (
  await json(`${authBase}/debug/source-ip`, {
    headers: { ...dbg, "x-forwarded-for": "9.9.9.9" },
  })
).body?.sourceIp;
const mine = (
  await (await fetch("https://checkip.amazonaws.com")).text()
).trim();
check("sourceIp is the real client", !!seen && seen === mine);

// 5. console: the switch, and an edit that does not name it
const chUrl = `${consoleBase}/channels/${closed}`;
const patch = async (config) => {
  await sleep(550);
  return json(chUrl, { method: "PATCH", headers: cookie, body: { config } });
};
const on = await patch({ guest: true });
check(
  "console turns it on",
  on.body?.config?.guest === true,
  on.text.slice(0, 80),
);
const edited = await patch({ tokenTtlSec: 600 });
check("another edit keeps it", edited.body?.config?.guest === true);
check("and it works", (await guest(closed, secret)).status === 200);
await patch({ guest: false });
check(
  "console turns it off",
  reason(await guest(closed, secret)) === "guest_disabled",
);

// 6. state: reads, no writes
const auth = { authorization: `Bearer ${first.body?.jwt}` };
const doc = `${stateBase}/s/${first.body?.userId}`;
const read = await json(doc, { headers: auth });
check(
  "state read is allowed",
  read.status === 404 && code(read) === "not_found",
);
const social = await json(`${stateBase}/social/friends`, { headers: auth });
check("social read is allowed", social.status === 200, String(social.status));
for (const [method, url] of [
  ["PUT", doc],
  ["DELETE", doc],
  ["PUT", `${stateBase}/kv/kv_x/entries/k`],
  ["PUT", `${stateBase}/lb/lb_x/scores/${first.body?.userId}`],
  ["PUT", `${stateBase}/social/me/profile`],
  ["PUT", `${stateBase}/push/push_x/token`],
]) {
  const w = await json(url, { method, headers: auth, body: {} });
  check(
    `guest ${method} ${new URL(url).pathname.split("/")[1]} → 403`,
    w.status === 403 && reason(w) === "guest_read_only",
    String(w.status),
  );
}

// 7. gateway: a guest and a non-guest in one party
const lobby = await json(`${consoleBase}/projects/${team.prjId}/channels`, {
  method: "POST",
  headers: cookie,
  body: {
    kind: "lobby",
    name: `guest-${Date.now().toString(36)}`,
    config: { authChannelId: open, partySizeMax: 2, maxConnections: 2 },
  },
});
check("create lobby", lobby.status === 201, String(lobby.status));
try {
  const connect = wsConnector({ nextMs: 5000, handshakeMs: 8000 });
  const url = `${gwBase}/?channel=${lobby.body?.id}`;
  const g = await connect(url, first.body?.jwt);
  const p = await connect(url, player);
  const helloG = await g.next();
  const helloP = await p.next();
  check(
    "both are in the lobby",
    helloG?.userId === first.body?.userId && helloP?.userId === "smoke-player",
  );
  g.send({ type: "party.create" });
  await g.until("party");
  g.send({ type: "party.invite", userId: "smoke-player" });
  const invite = await p.until("party.invite");
  p.send({ type: "party.accept", partyId: invite?.partyId });
  const joined = await p.until("party");
  check("one party of two", joined?.members?.length === 2);
  // The channel's own cap (2) is reached: a third player is refused, a player
  // of the two may still reconnect.
  const third = await connect(url, other.body?.jwt).catch(() => null);
  check("a third connection is over the channel's cap", third === null);
  third?.close();
  const back = await connect(url, first.body?.jwt).catch(() => null);
  check(
    "a player reconnects to a full channel",
    (await back?.next())?.userId === first.body?.userId,
  );
  back?.close();
  g.close();
  p.close();
} finally {
  await sleep(550);
  await json(`${consoleBase}/channels/${lobby.body?.id}`, {
    method: "DELETE",
    headers: cookie,
  });
}

// 7b. match: a deferred channel refuses a guest, not a player
const match = await json(`${consoleBase}/projects/${team.prjId}/channels`, {
  method: "POST",
  headers: cookie,
  body: {
    kind: "match",
    name: `guest-m-${Date.now().toString(36)}`,
    config: { authChannelId: open, partySize: 2, mode: "deferred" },
  },
});
check("create deferred match", match.status === 201, String(match.status));
const ticket = (method, token) =>
  json(`${matchBase}/m/${match.body?.id}/ticket`, {
    method,
    headers: { authorization: `Bearer ${token}` },
  });
const queued = await ticket("POST", first.body?.jwt);
check(
  "deferred match refuses a guest",
  queued.status === 403 && reason(queued) === "guest_refused",
  String(queued.status),
);
check("and takes a player", (await ticket("POST", player)).status === 200);
await ticket("DELETE", player);
await sleep(550);
await json(`${consoleBase}/channels/${match.body?.id}`, {
  method: "DELETE",
  headers: cookie,
});

// 8. flood: the route throttle answers, `/verify` does not notice
// `api` is warmed first: a cold start takes 2 s and would be read as the
// flood's doing. Twenty every 200 ms is ten times the throttle, and few enough
// that this process is not what slows the calls it measures.
for (let i = 0; i < 6; i++)
  await Promise.all(Array.from({ length: 8 }, () => verify(open, player)));
const flood = (async () => {
  const all = [];
  for (let i = 0; i < 30; i++) {
    for (let k = 0; k < 20; k++) all.push(guest(open, newSecret()));
    await sleep(200);
  }
  return Promise.all(all);
})();
let flooding = true;
void flood.then(() => (flooding = false));
const verifies = [];
let slowest = 0;
while (flooding) {
  // Eight at once is the gateway's own verify budget (`authn.maxInflight`).
  const at = Date.now();
  const batch = await Promise.all(
    Array.from({ length: 8 }, () => verify(open, player)),
  );
  slowest = Math.max(slowest, Date.now() - at);
  verifies.push(...batch);
}
const answers = await flood;
const tally = {};
for (const r of answers) {
  const k = `${r.status}${fromGateway(r) ? " (API Gateway)" : ""}`;
  tally[k] = (tally[k] ?? 0) + 1;
}
console.log("     flood", JSON.stringify(tally));
check(
  "route throttle answers 429",
  answers.some((r) => r.status === 429 && fromGateway(r)),
);
check(
  "its 429 carries no CORS header (documented)",
  answers.filter(fromGateway).every((r) => acao(r) === null),
);
const refused = verifies.filter((r) => r.status !== 200);
check(
  "verify stays 200 throughout",
  refused.length === 0,
  `${verifies.length} calls beside ${answers.length} sign-ins, slowest batch ${slowest} ms, refused ${refused.map((r) => r.status).join()}`,
);
check("enough verifies overlapped the flood", verifies.length >= 40);

// 9. address limit, paced under the route throttle. API Gateway may still
// answer for a moment after the flood; such an answer was never counted.
const counted = async (headers) => {
  const deadline = Date.now() + 10_000;
  for (;;) {
    await sleep(120);
    const r = await guest(open, newSecret(), headers);
    if (!fromGateway(r) || Date.now() > deadline) return r;
  }
};
let limited = null;
for (let i = 0; i < 61 && !limited; i++) {
  const r = await counted();
  if (code(r) === "rate_limited") limited = r;
}
check(
  "address limit → 429 rate_limited, readable",
  limited?.status === 429 && acao(limited) === origin,
);
const spoofed = await counted({
  "x-forwarded-for": "9.9.9.9",
  "x-real-ip": "9.9.9.9",
  forwarded: "for=9.9.9.9",
});
check(
  "a forged address header changes nothing",
  code(spoofed) === "rate_limited",
);
check("verify still works", (await verify(open, player)).status === 200);

finish("\nALL OK", (n) => `\n${n} FAILED`);
