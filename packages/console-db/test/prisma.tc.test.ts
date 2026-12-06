import { createSiteEdgeDb } from "../src/site-edge.js";
import { siteEdgeContract } from "./siteEdge.test.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppError } from "@yyt/core";
import {
  createAssetsDb,
  createCatalogDb,
  createConsoleDb,
  createEventsDb,
  createTeamDb,
  createShowsDb,
  createSitesDb,
  createKvStoreDb,
  createLeaderboardDb,
  createTracerDb,
  createStateDb,
  createSocialDb,
  createPushDb,
  createPushJobsDb,
  createLimitsDb,
  createListingsDb,
  contractPreflight,
  toLobbyChannel,
  toQChannel,
  type ConsoleDb,
} from "../src/index.js";
import {
  assetLiveContract,
  assetsContract,
  assetUsageContract,
} from "./assets.test.js";
import { catalogContract } from "./catalog.test.js";
import { listingsContract } from "./listings.test.js";
import { sitesContract } from "./sites.test.js";
import { eventsContract } from "./events.test.js";
import { showsContract } from "./shows.test.js";
import {
  auditReadContract,
  listOrderContract,
  memberLookupContract,
} from "./consoleDbExt.test.js";
import { teamContract } from "./team.test.js";
import { kvstoreContract } from "./kvstore.test.js";
import { leaderboardContract } from "./leaderboard.test.js";
import { tracerContract } from "./tracer.test.js";
import { stateContract } from "./state.test.js";
import { socialContract } from "./social.test.js";
import {
  pushContract,
  pushStatsContract,
  type PushHarness,
} from "./push.test.js";
import { pushTokenHash } from "../src/push.js";
import { pushJobsContract, type PushJobsHarness } from "./pushJobs.test.js";
import type { PrismaClient } from "../src/prisma.js";
import { KV_COLLECTION, SITE, TRACER, limitsContract } from "./limits.test.js";
import {
  dockerAvailable,
  resetTestDb,
  seedTeamProject,
  startTestDb,
  type TestDb,
} from "./testDb.js";

/**
 * The same behavioural contracts the in-memory fakes pass, run against the
 * real Prisma repositories on a MariaDB testcontainer with the deployed
 * migration SQL. Skipped when Docker is unavailable (`YYT_TC=0` forces skip).
 */
describe.skipIf(!dockerAvailable())(
  "prisma repositories (testcontainers)",
  () => {
    let db: TestDb;
    beforeAll(async () => {
      db = await startTestDb();
    }, 180_000);
    afterAll(async () => {
      await db?.stop();
    });

    const login = async (id: string, login: string) => {
      await db.client.members.update({
        where: { id },
        data: { github_login: login },
      });
    };

    describe("events contract", () => {
      eventsContract(
        async () => {
          await resetTestDb(db.client);
          return createEventsDb(db.client);
        },
        { login },
      );
    });

    describe("shows contract", () => {
      showsContract(async () => {
        await resetTestDb(db.client);
        const events = createEventsDb(db.client);
        return {
          db: createShowsDb(db.client),
          login,
          // Seeded through the real repository so both sides of the contract
          // see the same row (the fake mirrors it with a set).
          seedEvent: async (id: string) => {
            await events.insertEvent({
              id,
              title: `ev-${id}`,
              bodyMd: "",
              posterKey: null,
              place: "Seoul",
              placeUrl: null,
              durationHours: 8,
              createdBy: "m1",
              createdAt: 1,
              voteUntil: 100,
              options: [],
            });
          },
          dropEvent: async (id: string) => {
            await events.deleteEvent(id);
          },
        };
      });
    });

    describe("catalog contract", () => {
      catalogContract(
        async () => {
          await resetTestDb(db.client);
          await seedTeamProject(db.client);
          return createCatalogDb(db.client);
        },
        { login },
      );
    });

    describe("listings contract", () => {
      listingsContract(async () => {
        await resetTestDb(db.client);
        await seedTeamProject(db.client);
        const catalog = createCatalogDb(db.client);
        return {
          db: createListingsDb(db.client),
          seedApp: async (id, teamId = "team_1") => {
            if (teamId !== "team_1") {
              await db.client.teams.upsert({
                where: { id: teamId },
                update: {},
                create: {
                  id: teamId,
                  name: teamId,
                  created_by: "m1",
                  created_at: 1,
                  updated_at: 1,
                },
              });
              await db.client.projects.upsert({
                where: { id: `prj_${teamId}` },
                update: {},
                create: {
                  id: `prj_${teamId}`,
                  team_id: teamId,
                  name: "game",
                  created_by: "m1",
                  created_at: 1,
                  updated_at: 1,
                },
              });
            }
            await catalog.insertApp({
              id,
              name: `app-${id}`,
              path: `apps/${id}`,
              teamId,
              projectId: teamId === "team_1" ? "prj_1" : `prj_${teamId}`,
              createdAt: 1,
            });
          },
          deleteApp: async (id) => {
            await catalog.deleteApp(id);
          },
          setIcon: async (id, icon) => {
            await catalog.updateApp(id, { icon }, 2);
          },
        };
      });
    });

    describe("assets contract", () => {
      assetsContract(
        async () => {
          await resetTestDb(db.client);
          await seedTeamProject(db.client);
          return createAssetsDb(db.client);
        },
        { login },
      );
    });

    describe("asset usage contract", () => {
      assetUsageContract(async () => {
        await resetTestDb(db.client);
        await seedTeamProject(db.client);
        return createAssetsDb(db.client);
      });
    });

    describe("asset live contract", () => {
      assetLiveContract(async () => {
        await resetTestDb(db.client);
        await seedTeamProject(db.client);
        return createAssetsDb(db.client);
      });
    });

    describe("sites contract", () => {
      sitesContract(
        async () => {
          await resetTestDb(db.client);
          await seedTeamProject(db.client);
          return createSitesDb(db.client);
        },
        {
          login,
          team: async (id) => {
            await db.client.teams.create({
              data: {
                id,
                name: `team-${id}`,
                created_by: "m2",
                created_at: 1,
                updated_at: 1,
              },
            });
          },
          dropTeam: async (id) => {
            await db.client.teams.delete({ where: { id } });
          },
        },
      );
    });

    describe("site edge policy persistence", () => {
      describe("contract", () => {
        siteEdgeContract(async () => {
          await resetTestDb(db.client);
          await db.client.site_edge_control.create({
            data: { id: 1, month: "", used: 0 },
          });
          return createSiteEdgeDb(db.client);
        });
      });

      it("stores legacy prefixes without truncation and refuses oversized keys", async () => {
        await resetTestDb(db.client);
        await db.client.site_edge_control.create({
          data: { id: 1, month: "", used: 0 },
        });
        const edge = createSiteEdgeDb(db.client),
          prefix = "a".repeat(64);
        await edge.queue([{ prefix, payload: '{"mode":"public"}' }]);
        expect(await edge.pending(prefix)).toBe(true);
        expect(
          (
            await db.client.site_edge_policies.findUniqueOrThrow({
              where: { prefix },
            })
          ).prefix,
        ).toBe(prefix);
        await expect(
          edge.queue([{ prefix: prefix + "a", payload: '{"mode":"public"}' }]),
        ).rejects.toThrow("invalid site edge policy");
      });

      it("retains reservations after network failure, rejects stale sources and backward months", async () => {
        await resetTestDb(db.client);
        await seedTeamProject(db.client);
        await db.client.site_edge_policies.deleteMany();
        await db.client.site_edge_control.upsert({
          where: { id: 1 },
          create: { id: 1, month: "", used: 0 },
          update: { month: "", used: 0 },
        });
        const sites = createSitesDb(db.client),
          edge = createSiteEdgeDb(db.client);
        await sites.insertSite(SITE);
        const old = (await sites.findSite(SITE.id))!;
        await edge.queue(
          [{ prefix: old.slug, payload: '{"mode":"public"}' }],
          old,
        );
        await expect(
          edge.flush("2026-10", 90, async () => {
            throw new Error("lost reply");
          }),
        ).rejects.toThrow();
        expect(
          (
            await db.client.site_edge_control.findUniqueOrThrow({
              where: { id: 1 },
            })
          ).used,
        ).toBe(2);
        expect(await edge.pending(old.slug)).toBe(true);
        await sites.updateSite(
          SITE.id,
          { accessJson: '{"mode":"public","suspended":true}' },
          10,
        );
        await expect(
          edge.queue([{ prefix: old.slug, payload: '{"mode":"public"}' }], old),
        ).rejects.toThrow("site access changed");
        await edge.flush("2026-11", 90, async () => {});
        await edge.queue([{ prefix: old.slug, payload: '{"mode":"blocked"}' }]);
        await expect(edge.flush("2026-10", 90, async () => {})).rejects.toThrow(
          "stale management budget month",
        );
        expect(
          (
            await db.client.site_edge_control.findUniqueOrThrow({
              where: { id: 1 },
            })
          ).used,
        ).toBe(2);
      });
    });

    describe("state contract", () => {
      stateContract(async () => {
        await resetTestDb(db.client);
        // `state_docs.channel_id` is a foreign key, so the contract's channels
        // have to exist before any document can.
        await seedTeamProject(db.client);
        for (const id of ["c1", "c2"])
          await db.client.channels.create({
            data: {
              id,
              kind: "q",
              owner_id: "m1",
              team_id: "team_1",
              project_id: "prj_1",
              name: id,
              config_json: "{}",
              secret_json: "{}",
              created_at: 1,
              expires_at: 10_000,
            },
          });
        return createStateDb(db.client);
      });
    });

    describe("kvstore contract", () => {
      kvstoreContract(
        async () => {
          await resetTestDb(db.client);
          // `kv_collections` has both parent foreign keys, so the team and the
          // project have to exist before any collection can.
          await seedTeamProject(db.client);
          return createKvStoreDb(db.client);
        },
        { login },
      );
    });

    describe("leaderboard contract", () => {
      leaderboardContract(
        async () => {
          await resetTestDb(db.client);
          // `leaderboards` has both parent foreign keys, so the team and the
          // project have to exist before any board can.
          await seedTeamProject(db.client);
          return createLeaderboardDb(db.client);
        },
        { login },
      );
    });

    describe("tracer contract", () => {
      tracerContract(
        async () => {
          await resetTestDb(db.client);
          // `tracer_resources` has both parent foreign keys.
          await seedTeamProject(db.client);
          return createTracerDb(db.client);
        },
        { login },
      );

      it("cancels and drops the resource's limit rows on soft delete, cascades on purge (m0038)", async () => {
        await resetTestDb(db.client);
        await seedTeamProject(db.client);
        const tracers = createTracerDb(db.client);
        for (const id of ["trc_1", "trc_2"])
          await tracers.insert({
            id,
            teamId: "team_1",
            projectId: "prj_1",
            name: id === "trc_1" ? "one" : "two",
            description: null,
            writeKey: "a".repeat(32),
            ownerId: "m1",
            at: 1,
          });
        const request = (id: string, trc: string, status = "pending") =>
          db.client.limit_requests.create({
            data: {
              id,
              team_id: "team_1",
              tracer_resource_id: trc,
              limit_key: "tracer.dailyBytes",
              requested_value: 100,
              reason: "r",
              status: status as "pending",
              created_by: "m1",
              created_at: 1,
            },
          });
        const override = (id: string, trc: string) =>
          db.client.limit_overrides.create({
            data: {
              id,
              team_id: "team_1",
              tracer_resource_id: trc,
              limit_key: "tracer.dailyBytes",
              value: 100,
              note: "n",
              granted_by: "m1",
              granted_at: 1,
            },
          });
        await request("lr_1", "trc_1");
        await request("lr_1_done", "trc_1", "approved");
        await request("lr_2", "trc_2");
        await override("lo_1", "trc_1");
        await override("lo_2", "trc_2");
        // One override per resource and key: the unique index.
        await expect(override("lo_1_dup", "trc_1")).rejects.toThrow();

        expect(await tracers.softDelete("trc_1", 50)).toBe(true);
        const req = (id: string) =>
          db.client.limit_requests.findUnique({ where: { id } });
        expect(await req("lr_1")).toMatchObject({
          status: "cancelled",
          decided_at: 50n,
        });
        expect(await req("lr_1_done")).toMatchObject({ status: "approved" });
        expect(await req("lr_2")).toMatchObject({ status: "pending" });
        expect(
          (await db.client.limit_overrides.findMany()).map((o) => o.id),
        ).toEqual(["lo_2"]);

        // The purge drops the row and the FK cascades its remaining rows.
        expect(await tracers.deleteRow("trc_1")).toBe(true);
        expect(await req("lr_1")).toBeNull();
        expect(await req("lr_1_done")).toBeNull();
        expect(await req("lr_2")).not.toBeNull();
      });
    });

    describe("limits contract", () => {
      limitsContract(async () => {
        await resetTestDb(db.client);
        await seedTeamProject(db.client);
        await createAssetsDb(db.client).insertBundle({
          id: "ab_1",
          name: "maps",
          teamId: "team_1",
          projectId: "prj_1",
          createdAt: 1,
        });
        await createKvStoreDb(db.client).insertCollection(KV_COLLECTION);
        await createSitesDb(db.client).insertSite(SITE);
        await createTracerDb(db.client).insert(TRACER);
        for (const id of ["ch_1", "ch_2"])
          await db.client.channels.create({
            data: {
              id,
              kind: "lobby",
              owner_id: "m1",
              name: id,
              config_json: "{}",
              secret_json: "{}",
              created_at: 1,
              expires_at: 1000,
              team_id: "team_1",
              project_id: "prj_1",
            },
          });
        const repo = createConsoleDb(db.client);
        return {
          limits: createLimitsDb(db.client),
          deleteChannel: (id, at) => repo.deleteChannel(id, at),
          extendIf: (id, expiresAt, expect) =>
            repo.updateChannel(id, { expiresAt }, { expiresAt: expect }),
          expireChannels: async (now, grace) =>
            (await repo.expireChannels(now, grace)).deleted.map((d) => d.id),
          disableChannel: async (id, at) => {
            await db.client.channels.update({
              where: { id },
              data: { disabled_at: at },
            });
          },
          channel: async (id) => {
            const c = await db.client.channels.findUnique({ where: { id } });
            if (!c) return undefined;
            return {
              expiresAt: Number(c.expires_at),
              disabledAt: c.disabled_at === null ? null : Number(c.disabled_at),
              deletedAt: c.deleted_at === null ? null : Number(c.deleted_at),
            };
          },
          config: async (id) => {
            const c = await db.client.channels.findUnique({ where: { id } });
            return c
              ? (JSON.parse(c.config_json) as Record<string, unknown>)
              : undefined;
          },
          setConfig: async (id, config) => {
            await db.client.channels.update({
              where: { id },
              data: { config_json: JSON.stringify(config) },
            });
          },
          deleteBundle: async (id) => {
            await createAssetsDb(db.client).deleteBundle(id);
          },
          deleteCollection: (id, at) =>
            createKvStoreDb(db.client).softDeleteCollection(id, at),
          deleteSite: (id, at) =>
            createSitesDb(db.client).deleteSite(id, at, false),
          deleteTracer: (id, at) =>
            createTracerDb(db.client).softDelete(id, at),
          purgeTracer: (id) => createTracerDb(db.client).deleteRow(id),
        };
      });

      it("a row names exactly one scope (CHECK constraint)", async () => {
        await resetTestDb(db.client);
        await seedTeamProject(db.client);
        await db.client.channels.create({
          data: {
            id: "ch_1",
            kind: "lobby",
            owner_id: "m1",
            name: "ch_1",
            config_json: "{}",
            secret_json: "{}",
            created_at: 1,
            expires_at: 1000,
            team_id: "team_1",
            project_id: "prj_1",
          },
        });
        const row = (over: Record<string, string | null>) =>
          db.client.limit_requests.create({
            data: {
              id: `lr_${Object.keys(over).join("_")}`,
              team_id: "team_1",
              project_id: null,
              bundle_id: null,
              channel_id: null,
              scope_team_id: null,
              limit_key: "channel.lifetime",
              reason: "r",
              created_by: "m1",
              created_at: 1,
              ...over,
            },
          });
        await expect(row({})).rejects.toThrow();
        await expect(
          row({ project_id: "prj_1", channel_id: "ch_1" }),
        ).rejects.toThrow();
        await expect(
          row({ project_id: "prj_1", scope_team_id: "team_1" }),
        ).rejects.toThrow();
        await createSitesDb(db.client).insertSite(SITE);
        await expect(
          row({ site_id: "st_1", channel_id: "ch_1" }),
        ).rejects.toThrow();
        await expect(row({ site_id: "st_1" })).resolves.toBeDefined();
        await createTracerDb(db.client).insert({
          id: "trc_1",
          teamId: "team_1",
          projectId: "prj_1",
          name: "dbg",
          description: null,
          writeKey: "a".repeat(32),
          ownerId: null,
          at: 1,
        });
        await expect(
          row({ tracer_resource_id: "trc_1", site_id: "st_1" }),
        ).rejects.toThrow();
        await expect(
          row({ tracer_resource_id: "trc_1" }),
        ).resolves.toBeDefined();
        await expect(row({ channel_id: "ch_1" })).resolves.toBeDefined();
        await expect(row({ scope_team_id: "team_1" })).resolves.toBeDefined();
      });

      it("deleting a team cascades to the rows scoped to it (m0026)", async () => {
        await resetTestDb(db.client);
        await seedTeamProject(db.client);
        await db.client.teams.create({
          data: {
            id: "team_2",
            name: "t2",
            created_by: "m1",
            created_at: 1,
            updated_at: 1,
          },
        });
        const limits = createLimitsDb(db.client);
        const scope = { kind: "team", id: "team_2" } as const;
        await limits.createRequest(
          {
            id: "lr_team2",
            teamId: "team_2",
            scope,
            key: "team.projects",
            requestedValue: 25,
            reason: "r",
            createdBy: "m1",
            createdAt: 1,
          },
          { cooldownSec: 1, maxPendingPerTeam: 3 },
        );
        await limits.setOverride({
          id: "lo_team2",
          teamId: "team_2",
          scope,
          key: "team.projects",
          value: 25,
          note: "n",
          grantedBy: "m1",
          grantedAt: 1,
        });
        // Second override for the same team and key: the unique index.
        await expect(
          db.client.limit_overrides.create({
            data: {
              id: "lo_team2_dup",
              team_id: "team_2",
              scope_team_id: "team_2",
              limit_key: "team.projects",
              value: 30,
              note: "n",
              granted_by: "m1",
              granted_at: 1,
            },
          }),
        ).rejects.toThrow();
        await db.client.teams.delete({ where: { id: "team_2" } });
        expect(await limits.findRequest("lr_team2")).toBeUndefined();
        expect(await limits.listOverrides([scope], 0)).toEqual([]);
      });

      it("per-version and per-project totals read the covering index at 200,000 rows", async () => {
        await resetTestDb(db.client);
        await seedTeamProject(db.client);
        // 20 bundles × 10,000 files: the soft-limit ceiling of one project
        // (docs/decisions.md *Limit requests* #1), plus 10,000 rows elsewhere.
        await db.client.$executeRawUnsafe(
          `insert into asset_bundles (id, name, team_id, project_id, created_at, updated_at)
           select concat('ab_', seq), concat('b', seq), 'team_1',
                  if(seq <= 20, 'prj_1', 'prj_2'), 1, 1 from seq_1_to_21`,
        );
        await db.client.$executeRawUnsafe(
          `insert into asset_files (id, bundle_id, version, path, object_key, url, content_type, size, created_at)
           select concat('af_', seq), concat('ab_', 1 + (seq mod 20)),
                  concat('v', 1 + ((seq div 20) mod 50)), concat('p/', seq, '.json'),
                  concat('assets/x/', seq), concat('https://x/', seq),
                  'application/json', 100 + seq mod 1000, seq
           from seq_1_to_200000`,
        );
        await db.client.$executeRawUnsafe(
          `insert into asset_files (id, bundle_id, version, path, object_key, url, content_type, size, created_at)
           select concat('bf_', seq), 'ab_21', 'v1', concat('p/', seq, '.json'),
                  concat('assets/y/', seq), concat('https://y/', seq),
                  'application/json', 10, seq from seq_1_to_10000`,
        );
        await db.client.$executeRawUnsafe(
          "analyze table asset_files, asset_bundles",
        );
        const plan = async (sql: string) =>
          (
            await db.client.$queryRawUnsafe<
              { table: string; key: string | null; Extra: string | null }[]
            >(`explain ${sql}`)
          ).map((r) => ({ table: r.table, key: r.key, extra: r.Extra ?? "" }));
        // The statement `versionSummaries` sends through Prisma's groupBy.
        const perVersion = await plan(
          `select version, count(*), sum(size), max(size), min(created_at)
           from asset_files where bundle_id = 'ab_3' group by version order by version`,
        );
        expect(perVersion).toHaveLength(1);
        expect(perVersion[0]!.key).toBe("asset_files_version");
        expect(perVersion[0]!.extra).toContain("Using index");
        expect(perVersion[0]!.extra).not.toContain("filesort");
        // `projectAssetUsage`'s join, verbatim.
        const perProject = await plan(
          `select count(*) as files, cast(coalesce(sum(f.size), 0) as signed) as bytes
           from asset_bundles b join asset_files f on f.bundle_id = b.id
           where b.project_id = 'prj_1'`,
        );
        const files = perProject.find((r) => r.table === "f");
        expect(files?.key).toBe("asset_files_version");
        expect(files?.extra).toContain("Using index");

        const assets = createAssetsDb(db.client);
        try {
          const v = await assets.versionSummaries("ab_3");
          expect(v).toHaveLength(50);
          expect(v.reduce((n, x) => n + x.files, 0)).toBe(10_000);
          expect(await assets.projectAssetUsage("prj_1", 0)).toMatchObject({
            bundles: 20,
            files: 200_000,
            inFlightBytes: 0,
          });
        } finally {
          // Inside this test's own timeout: left behind, the next contract's
          // `resetTestDb` deletes 210,000 rows one by one and times out on a
          // slow runner (CI 2026-09-28). Nothing references `asset_files`.
          await db.client.$executeRawUnsafe("truncate table asset_files");
        }
      }, 120_000);
    });

    describe("social contract", () => {
      socialContract(async () => {
        await resetTestDb(db.client);
        // No parent rows to seed: `social_profiles` and `social_relations`
        // carry no foreign key, deliberately (`m0019_social`).
        return createSocialDb(db.client);
      });
    });

    describe("push jobs contract", () => {
      let peer: PrismaClient | undefined;
      const harness = async (): Promise<PushJobsHarness> => {
        await resetTestDb(db.client);
        await seedTeamProject(db.client);
        peer ??= db.connect();
        const repo = createConsoleDb(db.client);
        return {
          db: createPushJobsDb(db.client),
          peer: createPushJobsDb(peer),
          seedChannel: async (id, kind = "push") => {
            await repo.insertChannel({
              id,
              kind,
              ownerId: "m1",
              teamId: "team_1",
              projectId: "prj_1",
              name: id,
              config: {},
              secret: {},
              createdAt: 1,
              expiresAt: 2_000_000,
            });
          },
          deleteChannel: async (id) => {
            await repo.deleteChannel(id, 1_000_000);
          },
          purgeChannel: async (id) => {
            await db.client.channels.delete({ where: { id } });
          },
        };
      };
      pushJobsContract(harness);

      const insertJob = (o: {
        kind?: string;
        status?: string;
        uploadId?: string | null;
      }) =>
        db.client.$executeRaw`
          INSERT INTO push_jobs
            (id, channel_id, kind, dry_run, idempotency_key, params_hash,
             title, body, data_json, options_json, upload_id, day, status,
             cancel_requested, cursor_row, resolved, sent, no_token,
             unregistered, failed, duplicates, missing, invalid, attempts,
             lease_until, author, created_at, updated_at)
          VALUES ('pj_x', 'push_1', ${o.kind ?? "campaign"}, 0, 'k', 'h',
             't', '', '{}', '{}',
             ${o.uploadId === undefined ? "pu_1" : o.uploadId}, 1,
             ${o.status ?? "queued"}, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
             'm1', 1, 1)`;

      it("holds `kind`, `status` and the upload rule with CHECK constraints", async () => {
        await harness();
        await expect(insertJob({ kind: "other" })).rejects.toThrow();
        await expect(insertJob({ status: "canceled" })).rejects.toThrow();
        // A campaign without an upload, and a broadcast with one.
        await expect(insertJob({ uploadId: null })).rejects.toThrow();
        await expect(insertJob({ kind: "broadcast" })).rejects.toThrow();
        // No foreign key: the row needs no channel, upload or template.
        expect(await insertJob({})).toBe(1);
        await db.client.push_jobs.deleteMany({});
        expect(await insertJob({ kind: "broadcast", uploadId: null })).toBe(1);
      });

      it("keeps every text column of the three tables on the default collation", async () => {
        const cols = await db.client.$queryRaw<
          { name: string; collation: string }[]
        >`
          select concat(table_name, '.', column_name) as name,
                 collation_name as collation
          from information_schema.columns
          where table_schema = database()
            and table_name in ('push_templates', 'push_uploads', 'push_jobs')
            and collation_name is not null`;
        expect(cols.length).toBeGreaterThan(10);
        expect(
          cols.filter((c) => c.collation !== "utf8mb4_unicode_ci"),
        ).toEqual([]);
      });

      it("reads the queue, the daily count and the sweeps through their indexes at 40,000 rows", async () => {
        await resetTestDb(db.client);
        // 40 channels x 1,000 jobs over 50 days; one in ten unfinished.
        await db.client.$executeRawUnsafe(
          `insert into push_jobs
             (id, channel_id, kind, dry_run, idempotency_key, params_hash,
              title, body, data_json, options_json, upload_id, day, status,
              cancel_requested, cursor_row, resolved, sent, no_token,
              unregistered, failed, duplicates, missing, invalid, attempts,
              lease_until, author, created_at, finished_at, updated_at)
           select concat('pj_', seq), concat('push_', seq mod 40), 'campaign',
                  seq mod 7 = 0, concat('k', seq), 'h', 't', '', '{}', '{}',
                  concat('pu_', seq), seq mod 50,
                  if(seq mod 10 = 0, 'queued', 'done'),
                  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                  if(seq mod 20 = 0, 5000000, 0), 'm1', seq,
                  if(seq mod 10 = 0, null, seq), seq
           from seq_0_to_39999`,
        );
        await db.client.$executeRawUnsafe("analyze table push_jobs");
        const plan = async (sql: string) =>
          (
            await db.client.$queryRawUnsafe<
              {
                type: string;
                key: string | null;
                rows: bigint | number | null;
              }[]
            >(`explain ${sql}`)
          ).map((r) => ({
            type: r.type,
            key: r.key,
            rows: Number(r.rows ?? 0),
          }));
        const list = await plan(
          `select id from push_jobs where channel_id = 'push_3'
           order by created_at desc, id desc limit 21`,
        );
        expect(list[0]!.key).toBe("push_jobs_channel");
        const count = await plan(
          `select count(*) from push_jobs
           where day = 7 and channel_id = 'push_3' and dry_run = 0`,
        );
        expect(count[0]!.key).toBe("push_jobs_day");
        expect(count[0]!.type).toBe("ref");
        expect(count[0]!.rows).toBeLessThan(500);
        const queue = await plan(
          `select id from push_jobs
           where status in ('queued', 'running') and lease_until <= 100
           order by lease_until, created_at, id limit 1`,
        );
        expect(queue[0]!.key).toBe("push_jobs_runnable");
        expect(queue[0]!.type).toBe("range");
        const retention = await plan(
          "delete from push_jobs where finished_at < 100 limit 500",
        );
        expect(retention[0]!.key).toBe("push_jobs_finished");
        const key = await plan(
          `select id from push_jobs
           where channel_id = 'push_3' and idempotency_key = 'k3'`,
        );
        expect(key[0]!.key).toBe("push_jobs_idem");
        const busy = await plan(
          `select upload_id from push_jobs
           where upload_id in ('pu_1', 'pu_2') and status in ('queued', 'running')`,
        );
        expect(busy[0]!.key).toBe("push_jobs_upload");
        // The repository agrees with the plans it was written for.
        const repo = createPushJobsDb(db.client);
        expect(await repo.countJobsOfDay("push_7", 7)).toBe(
          // seq = 7 mod 40 and 7 mod 50 -> seq = 7 mod 200; dry runs out.
          Array.from({ length: 200 }, (_, i) => 7 + 200 * i).filter(
            (seq) => seq % 7 !== 0,
          ).length,
        );
        const claim = await repo.claimJob({
          owner: "w",
          now: 100,
          leaseSec: 60,
        });
        // Runnable: `queued` with `lease_until` 0, i.e. seq mod 20 = 10.
        expect(claim?.job.id).toBe("pj_10");
      });
    });

    describe("push contract", () => {
      // The races need two transactions open at once, and `db.client` holds
      // one connection: the peer repository runs on a second one.
      let peer: PrismaClient | undefined;
      const harness = async (): Promise<PushHarness> => {
        await resetTestDb(db.client);
        await seedTeamProject(db.client);
        peer ??= db.connect();
        const repo = createConsoleDb(db.client);
        return {
          db: createPushDb(db.client),
          peer: createPushDb(peer),
          seedChannel: async (id, teamId = "team_1", kind = "push") => {
            const projectId = teamId === "team_1" ? "prj_1" : `prj_${teamId}`;
            if (teamId !== "team_1") {
              await db.client.teams.upsert({
                where: { id: teamId },
                update: {},
                create: {
                  id: teamId,
                  name: teamId,
                  created_by: "m1",
                  created_at: 1,
                  updated_at: 1,
                },
              });
              await db.client.projects.upsert({
                where: { id: projectId },
                update: {},
                create: {
                  id: projectId,
                  team_id: teamId,
                  name: "game",
                  created_by: "m1",
                  created_at: 1,
                  updated_at: 1,
                },
              });
            }
            await repo.insertChannel({
              id,
              kind,
              ownerId: "m1",
              teamId,
              projectId,
              name: id,
              config: {},
              secret: {},
              createdAt: 1,
              expiresAt: 2_000_000,
            });
          },
          deleteChannel: async (id) => {
            await repo.deleteChannel(id, 1_000_000);
          },
          purgeChannel: async (id) => {
            await db.client.channels.delete({ where: { id } });
          },
        };
      };
      pushContract(harness);
      pushStatsContract(harness);

      it("ties `platform_package` to the sender (CHECK constraint)", async () => {
        const h = await harness();
        await h.seedChannel("push_1");
        const insert = (sender: string, name: string | null) =>
          db.client.$executeRaw`
            INSERT INTO push_apps
              (channel_id, team_id, package_name, platform_package, sender, slot, created_at)
            VALUES ('push_1', 'team_1', 'com.example.game', ${name}, ${sender},
                    ${sender === "platform" ? "p1" : null}, 1)`;
        // A platform row without the name would escape the unique index; a
        // team row with it would squat the name; another name is neither.
        await expect(insert("platform", null)).rejects.toThrow();
        await expect(insert("platform", "com.example.other")).rejects.toThrow();
        await expect(insert("team", "com.example.game")).rejects.toThrow();
        await expect(insert("platform", "com.example.game")).resolves.toBe(1);
      });

      it("survives a token registration racing a delete by hash and the stale sweep", async () => {
        // The deadlock a review reproduced (2026-10-06): the registration
        // locked the user's rows through `push_tokens_user` and then the
        // primary key, a delete by hash the other way round. Every statement
        // now starts at the primary key, and a victim is retried once.
        const h = await harness();
        const third = createPushDb(db.connect());
        const user = "0".repeat(31) + "1";
        const tok = (i: number) => `tok-${i}:APA91b-zz`;
        const put = (i: number) =>
          h.db.putToken({
            channelId: "push_1",
            userId: user,
            token: tok(i),
            firebaseProject: "p",
            platform: "android",
            at: 100 + i,
          });
        let n = 0;
        for (let i = 0; i < 5; i++) await put(n++);
        const failures: string[] = [];
        for (let round = 0; round < 150; round++) {
          const victim = tok(n - 3);
          const settled = await Promise.allSettled([
            put(n++),
            h.peer.deleteTokenByHash("push_1", pushTokenHash(victim)),
            third.sweepStaleTokens(100 + n - 3, 1000),
          ]);
          for (const r of settled)
            if (r.status === "rejected")
              failures.push(String((r.reason as Error).message));
          await put(n++);
          await put(n++);
        }
        expect(failures).toEqual([]);
        expect(
          (await h.db.listTokensForUsers("push_1", [user])).length,
        ).toBeLessThanOrEqual(5);
      }, 120_000);

      it("ties a slot to the platform sender (CHECK constraint)", async () => {
        const h = await harness();
        await h.seedChannel("push_1");
        // Prisma does not model CHECK, so only a raw insert notices it gone.
        const insert = (sender: string, slot: string | null) =>
          db.client.$executeRaw`
            INSERT INTO push_apps
              (channel_id, team_id, package_name, sender, slot, created_at)
            VALUES ('push_1', 'team_1', 'com.example.game', ${sender}, ${slot}, 1)`;
        await expect(insert("platform", null)).rejects.toThrow();
        await expect(insert("team", "p1")).rejects.toThrow();
        await expect(insert("team", null)).resolves.toBe(1);
      });

      it("keeps `user_id` binary and every other text column on the default", async () => {
        const cols = await db.client.$queryRaw<
          { name: string; collation: string }[]
        >`
          select concat(table_name, '.', column_name) as name,
                 collation_name as collation
          from information_schema.columns
          where table_schema = database()
            and table_name in
              ('push_apps', 'push_pool', 'push_tokens', 'push_send_stats')
            and collation_name is not null`;
        const odd = cols
          .filter((c) => c.collation !== "utf8mb4_unicode_ci")
          .map((c) => `${c.name} ${c.collation}`);
        expect(odd).toEqual(["push_tokens.user_id utf8mb4_bin"]);
      });

      it("reads a send's tokens and the sweep through their indexes at 60,000 rows", async () => {
        await resetTestDb(db.client);
        // 4 channels x 3,000 users x 5 tokens, half of them stale.
        await db.client.$executeRawUnsafe(
          `insert into push_tokens
             (token_hash, channel_id, user_id, token, firebase_project, platform, created_at, updated_at)
           select sha2(seq, 256), concat('push_', seq mod 4),
                  lower(lpad(hex(seq div 20), 32, '0')), concat('fcm-token-', seq),
                  'example-project', 'android', seq, seq
           from seq_0_to_59999`,
        );
        await db.client.$executeRawUnsafe("analyze table push_tokens");
        const plan = async (sql: string) =>
          (
            await db.client.$queryRawUnsafe<
              {
                type: string;
                key: string | null;
                rows: bigint | number | null;
                Extra: string | null;
              }[]
            >(`explain ${sql}`)
          ).map((r) => ({
            type: r.type,
            key: r.key,
            rows: Number(r.rows ?? 0),
            extra: r.Extra ?? "",
          }));
        const users = Array.from({ length: 500 }, (_, i) =>
          i.toString(16).padStart(32, "0"),
        );
        const repo = createPushDb(db.client);
        try {
          // The statement `listTokensForUsers` sends through `findMany`.
          const send = await plan(
            `select token_hash, user_id, token, firebase_project, updated_at
             from push_tokens where channel_id = 'push_1'
               and user_id in (${users.map((u) => `'${u}'`).join(", ")})`,
          );
          expect(send).toHaveLength(1);
          expect(send[0]!.key).toBe("push_tokens_user");
          expect(send[0]!.type).toBe("range");
          expect(send[0]!.rows).toBeLessThan(10_000);
          // One user's rows: the cap's read.
          const one = await plan(
            `select token_hash, updated_at from push_tokens
             where channel_id = 'push_1' and user_id = '${users[3]}'`,
          );
          expect(one[0]!.key).toBe("push_tokens_user");
          expect(one[0]!.type).toBe("ref");
          // The full channel's per-user check, bounded like the eviction.
          const full = await plan(
            `select count(*) from (select 1 from push_tokens
             where channel_id = 'push_1' and user_id = '${users[3]}'
             limit 5) as t`,
          );
          expect(
            full.some((r) => r.key === "push_tokens_user" && r.type === "ref"),
          ).toBe(true);
          const sweep = await plan(
            "delete from push_tokens where updated_at < 100 limit 1000",
          );
          expect(sweep[0]!.key).toBe("push_tokens_stale");
          expect(sweep[0]!.type).toBe("range");
          const purge = await plan(
            "delete from push_tokens where channel_id = 'push_1' limit 1000",
          );
          // `channel_id` leads the primary key too; either is a range.
          expect(["PRIMARY", "push_tokens_user"]).toContain(purge[0]!.key);
          expect(purge[0]!.type).not.toBe("ALL");
          // A delete by hash is a primary-key lookup.
          const byHash = await plan(
            `delete from push_tokens
             where channel_id = 'push_1' and token_hash = '${"0".repeat(64)}'`,
          );
          expect(byHash[0]!.key).toBe("PRIMARY");

          const got = await repo.listTokensForUsers("push_1", users);
          // `seq mod 4 = 1` and `seq div 20 < 500`: 5 of each user's 20 rows.
          expect(got).toHaveLength(2_500);
          expect(new Set(got.map((t) => t.userId)).size).toBe(500);
          expect(await repo.sweepStaleTokens(30_000, 1_000)).toBe(1_000);
          expect(await repo.deleteChannelTokens("push_1", 2_000)).toBe(2_000);
          expect((await repo.topPushChannels(1))[0]).toEqual({
            channelId: "push_0",
            tokens: 14_750,
          });
        } finally {
          // Inside this test's own timeout (the `asset_files` lesson).
          await db.client.$executeRawUnsafe("truncate table push_tokens");
        }
      }, 120_000);
    });

    describe("push send stats plans", () => {
      it("reads a day's failures and the retention through `push_send_stats_day`", async () => {
        await resetTestDb(db.client);
        // 400 channels x 30 days, one in ten rows with failures.
        await db.client.$executeRawUnsafe(
          `insert into push_send_stats
             (channel_id, day, calls, sent, no_token, failed, unregistered, updated_at)
           select concat('push_', seq div 30), 20000 + (seq mod 30), 1, 1, 0,
                  if(seq mod 10 = 0, seq mod 7 + 1, 0), 0, 1
           from seq_0_to_11999`,
        );
        await db.client.$executeRawUnsafe("analyze table push_send_stats");
        const plan = async (sql: string) =>
          (
            await db.client.$queryRawUnsafe<
              { type: string; key: string | null }[]
            >(`explain ${sql}`)
          )[0]!;
        try {
          const top = await plan(
            `select channel_id, day, calls, sent, no_token, failed, unregistered
             from push_send_stats where day = 20010 and failed > 0
             order by failed desc, channel_id asc limit 5`,
          );
          expect(top.key).toBe("push_send_stats_day");
          expect(top.type).toBe("range");
          const old = await plan(
            "delete from push_send_stats where day < 20003 limit 1000",
          );
          expect(old.key).toBe("push_send_stats_day");
          expect(old.type).toBe("range");
          const purge = await plan(
            "delete from push_send_stats where channel_id = 'push_7' limit 1000",
          );
          expect(purge.key).toBe("PRIMARY");
          const repo = createPushDb(db.client);
          expect(await repo.topSendFailures(20_010, 5)).toHaveLength(5);
          expect(await repo.sweepSendStats(20_003, 1_000)).toBe(1_000);
          // 30 days less the two (or, by index order, three) just swept.
          const own = await repo.deleteChannelSendStats("push_7", 1_000);
          expect([27, 28]).toContain(own);
        } finally {
          await db.client.$executeRawUnsafe("truncate table push_send_stats");
        }
      }, 120_000);
    });

    describe("team contract", () => {
      let seq = 0;
      teamContract(
        async () => {
          await resetTestDb(db.client);
          seq = 0;
          return createTeamDb(db.client, {
            newHistoryId: () => `h_${String(++seq).padStart(8, "0")}`,
          });
        },
        {
          bundle: async (id) => {
            // The contract seeds `team_1`/`prj_1` itself before asking for a bundle.
            await createAssetsDb(db.client).insertBundle({
              id,
              name: id,
              teamId: "team_1",
              projectId: "prj_1",
              createdAt: 1,
            });
          },
          artifact: async (id) => {
            const catalog = createCatalogDb(db.client);
            if (!(await catalog.findApp("ca_contract")))
              await catalog.insertApp({
                id: "ca_contract",
                name: "contract",
                path: "contract",
                teamId: "team_1",
                projectId: "prj_1",
                createdAt: 1,
              });
            await catalog.insertArtifact({
              id,
              appId: "ca_contract",
              platform: "android",
              url: "https://example.com/c.apk",
              tags: {},
              createdAt: 2,
            });
          },
          deleteArtifact: async (id) => {
            await createCatalogDb(db.client).deleteArtifact(id);
          },
          login,
        },
      );
    });

    describe("contract preflight", () => {
      it("is clean on the contract schema, which admits no violation", async () => {
        await resetTestDb(db.client);
        await seedTeamProject(db.client);
        expect(await contractPreflight(db.client)).toEqual([]);
      });

      // The violations the pre-flight exists for can only be stored by the
      // pre-contract schema, so this suite runs on a database migrated
      // through `7_team_rename` only.
      describe("on the expand schema", () => {
        let pre: TestDb;
        beforeAll(async () => {
          pre = await startTestDb({ through: "7_team_rename" });
        }, 180_000);
        afterAll(async () => {
          await pre?.stop();
        });

        it("passes on a mapped stage and lists every violation otherwise", async () => {
          await resetTestDb(pre.client);
          await seedTeamProject(pre.client);
          expect(await contractPreflight(pre.client)).toEqual([]);
          // Raw inserts: the generated client models the contract schema.
          const run = (sql: string) => pre.client.$executeRawUnsafe(sql);
          const channel = (
            id: string,
            name: string,
            deleted: number | null,
            mapped = true,
          ) =>
            run(
              `insert into channels (id, kind, owner_id, team_id, project_id, name, config_json, secret_json, created_at, expires_at, deleted_at)
               values ('${id}', 'auth', 'm1', ${mapped ? "'team_1', 'prj_1'" : "null, null"}, '${name}', '{}', '{}', 1, 10000, ${deleted ?? "null"})`,
            );
          const app = (id: string, name: string, mapped: boolean) =>
            run(
              `insert into catalog_apps (id, name, path, created_at, updated_at, team_id, project_id)
               values ('${id}', '${name}', '${name}', 1, 1, ${mapped ? "'team_1', 'prj_1'" : "null, null"})`,
            );
          const bundle = (id: string, name: string, project: string | null) =>
            run(
              `insert into asset_bundles (id, name, team_id, project_id, created_at, updated_at)
               values ('${id}', '${name}', 'team_1', ${project ? `'${project}'` : "null"}, 1, 1)`,
            );
          // Mapped resources with distinct names across tables, one of them
          // soft-deleted: still clean.
          await channel("auth_1", "dup", null);
          await channel("auth_9", "gone", 5);
          await app("app_0", "fine", true);
          expect(await contractPreflight(pre.client)).toEqual([]);
          // A soft-deleted twin still counts: the unique index ignores
          // deleted_at. Names collide across tables (channel + app + bundle).
          await channel("auth_2", "dup", 5);
          await app("app_2", "dup", true);
          await bundle("b_1", "dup", "prj_1");
          // Reserved name on a fully mapped app; unmapped rows in each table,
          // including a half-mapped one (team without project).
          await app("app_1", "apps", true);
          await app("app_3", "loose", false);
          await bundle("b_2", "half", null);
          await channel("auth_3", "orphan", null, false);
          const problems = await contractPreflight(pre.client);
          expect(problems).toEqual([
            "catalog_apps: 1 row(s) without team/project",
            "asset_bundles: 1 row(s) without team/project",
            "channels: 1 row(s) without team/project",
            'team team_1: name "dup" used by 4 resources',
            'catalog_apps: 1 app(s) named "apps" (reserved)',
          ]);
        });
      });
    });

    describe("catalog web platform removal (m0011)", () => {
      // The rows the pre-flight refuses can only exist before the ENUM
      // narrowed, so this runs on a database migrated through `m0010_sites`.
      let pre: TestDb;
      beforeAll(async () => {
        pre = await startTestDb({ through: "m0010_sites" });
      }, 180_000);
      afterAll(async () => {
        await pre?.stop();
      });

      it("lists artifact and pending-upload rows that still say web", async () => {
        await resetTestDb(pre.client);
        await seedTeamProject(pre.client);
        const run = (sql: string) => pre.client.$executeRawUnsafe(sql);
        await run(
          `insert into catalog_apps (id, name, path, created_at, updated_at, team_id, project_id)
           values ('ca_w', 'w', 'w', 1, 1, 'team_1', 'prj_1')`,
        );
        expect(await contractPreflight(pre.client)).toEqual([]);
        await run(
          `insert into catalog_artifacts (id, app_id, platform, url, tags_json, created_at)
           values ('art_w', 'ca_w', 'web', 'https://example.com/w.zip', '{}', 2)`,
        );
        await run(
          `insert into catalog_pending_uploads (id, app_id, platform, filename, tags_json, created_at, expires_at)
           values ('up_w', 'ca_w', 'web', 'w.zip', '{}', 2, 99)`,
        );
        expect(await contractPreflight(pre.client)).toEqual([
          'catalog_artifacts: 1 row(s) with platform "web" (removed)',
          'catalog_pending_uploads: 1 row(s) with platform "web" (removed)',
        ]);
      });
    });

    describe("team / project columns on resources (migration 6)", () => {
      it("channels, apps and bundles carry their parents and the FKs hold", async () => {
        await resetTestDb(db.client);
        const team = createTeamDb(db.client, {
          newHistoryId: (at) => `h_${at}`,
        });
        const console = createConsoleDb(db.client);
        const catalog = createCatalogDb(db.client);
        const assets = createAssetsDb(db.client);
        await team.createTeam(
          { id: "team_1", name: "Acme", createdBy: "m1", createdAt: 1 },
          1,
        );
        await team.createProject(
          { id: "prj_1", teamId: "team_1", name: "g" },
          { actorId: "m1", at: 2 },
        );
        await console.insertChannel({
          id: "auth_1",
          kind: "auth",
          ownerId: "m1",
          teamId: "team_1",
          projectId: "prj_1",
          name: "a",
          config: {},
          secret: {},
          createdAt: 3,
          expiresAt: 1000,
        });
        await catalog.insertApp({
          id: "ca_1",
          name: "app",
          path: "app",
          teamId: "team_1",
          projectId: "prj_1",
          createdAt: 3,
        });
        await assets.insertBundle({
          id: "ab_1",
          name: "maps",
          teamId: "team_1",
          projectId: "prj_1",
          createdAt: 3,
        });
        expect(await console.findChannelRow("auth_1")).toMatchObject({
          teamId: "team_1",
          projectId: "prj_1",
        });
        expect(
          (await console.listChannels({ projectId: "prj_1" })).map((c) => c.id),
        ).toEqual(["auth_1"]);
        expect(await console.listChannels({ teamId: "team_other" })).toEqual(
          [],
        );
        expect(
          (await catalog.listApps({ teamId: "team_1" })).map(
            (a) => a.projectId,
          ),
        ).toEqual(["prj_1"]);
        expect(
          (await assets.listBundles({ projectId: "prj_1" })).map(
            (b) => b.teamId,
          ),
        ).toEqual(["team_1"]);
        await createSitesDb(db.client).insertSite({
          id: "st_1",
          name: "web",
          slug: "abcdefghi",
          teamId: "team_1",
          projectId: "prj_1",
          createdAt: 3,
        });
        expect(await team.countProjectResources("prj_1")).toEqual({
          channels: 1,
          apps: 1,
          bundles: 1,
          sites: 1,
          kv: 0,
          lb: 0,
          trc: 0,
        });
        await createSitesDb(db.client).deleteSite("st_1", 4, false);
        // A parent that does not exist is a foreign-key failure, not a silent null.
        await expect(
          console.insertChannel({
            id: "auth_2",
            kind: "auth",
            ownerId: "m1",
            teamId: "team_1",
            projectId: "prj_ghost",
            name: "b",
            config: {},
            secret: {},
            createdAt: 3,
            expiresAt: 1000,
          }),
        ).rejects.toMatchObject({ code: "unavailable" });
        // The project cannot go while resources point at it — repository guard
        // and, underneath it, the RESTRICT foreign key.
        await expect(
          team.deleteProject("prj_1", { actorId: "m1", at: 4 }),
        ).rejects.toMatchObject({
          code: "conflict",
        });
        // The contract schema: no row without both parents, and names are
        // unique per team — a soft-deleted channel still holds its name,
        // while the same name is free in another team.
        await expect(
          db.client.$executeRawUnsafe(
            `insert into channels (id, kind, owner_id, name, config_json, secret_json, created_at, expires_at)
             values ('auth_3', 'auth', 'm1', 'legacy', '{}', '{}', 3, 1000)`,
          ),
        ).rejects.toThrow();
        expect(await console.updateChannel("auth_1", { deletedAt: 5 })).toBe(
          true,
        );
        const twin = (id: string, name: string) =>
          console.insertChannel({
            id,
            kind: "auth",
            ownerId: "m1",
            teamId: "team_1",
            projectId: "prj_1",
            name,
            config: {},
            secret: {},
            createdAt: 6,
            expiresAt: 1000,
          });
        await expect(twin("auth_4", "A")).rejects.toMatchObject({
          code: "conflict",
        });
        await twin("auth_5", "c");
        await team.createTeam(
          { id: "team_2", name: "Other", createdBy: "m2", createdAt: 70 },
          70,
        );
        await team.createProject(
          { id: "prj_2", teamId: "team_2", name: "g" },
          { actorId: "m2", at: 80 },
        );
        await catalog.insertApp({
          id: "ca_2",
          name: "APP",
          path: "app2",
          teamId: "team_2",
          projectId: "prj_2",
          createdAt: 9,
        });
        await expect(
          catalog.insertApp({
            id: "ca_3",
            name: "APP",
            path: "app3",
            teamId: "team_1",
            projectId: "prj_1",
            createdAt: 9,
          }),
        ).rejects.toMatchObject({ code: "conflict" });
        await assets.insertBundle({
          id: "ab_2",
          name: "MAPS",
          teamId: "team_2",
          projectId: "prj_2",
          createdAt: 9,
        });
        await expect(
          assets.insertBundle({
            id: "ab_3",
            name: "MAPS",
            teamId: "team_1",
            projectId: "prj_1",
            createdAt: 9,
          }),
        ).rejects.toMatchObject({ code: "conflict" });
        expect(
          (await console.listChannels({ teamIds: ["team_1"] })).map(
            (c) => c.id,
          ),
        ).toEqual(["auth_5"]);
        // Artifact links cascade with the artifact; bundle links with the bundle.
        await catalog.insertArtifact({
          id: "art_1",
          appId: "ca_1",
          platform: "android",
          url: "https://example.com/a.apk",
          objectKey: "apps/ca_1/x/a.apk",
          size: 1,
          hash: null,
          tags: {},
          createdAt: 5,
        });
        await team.createVersion(
          { id: "ver_1", projectId: "prj_1", name: "1.0.0" },
          { actorId: "m1", at: 6 },
        );
        await team.addVersionLink(
          {
            id: "lnk_1",
            versionId: "ver_1",
            kind: "artifact",
            artifactId: "art_1",
          },
          { actorId: "m1", at: 7 },
        );
        await team.addVersionLink(
          {
            id: "lnk_2",
            versionId: "ver_1",
            kind: "asset_version",
            bundleId: "ab_1",
            assetVersion: "v1",
          },
          { actorId: "m1", at: 8 },
        );
        await expect(
          team.addVersionLink(
            {
              id: "lnk_3",
              versionId: "ver_1",
              kind: "artifact",
              artifactId: "art_ghost",
            },
            { actorId: "m1", at: 9 },
          ),
        ).rejects.toMatchObject({ code: "unavailable" });
        expect((await team.listVersionLinks("ver_1")).map((l) => l.id)).toEqual(
          ["lnk_1", "lnk_2"],
        );
        const counts = async () => {
          const [v] = await team.listVersions("prj_1");
          return [v?.artifactCount, v?.assetCount];
        };
        expect(await counts()).toEqual([1, 1]);
        await catalog.deleteArtifact("art_1");
        expect((await team.listVersionLinks("ver_1")).map((l) => l.id)).toEqual(
          ["lnk_2"],
        );
        expect(await counts()).toEqual([0, 1]);
        expect(await team.findVersion("ver_1")).toMatchObject({
          artifactCount: 0,
          assetCount: 1,
        });
        await assets.deleteBundle("ab_1");
        expect(await team.listVersionLinks("ver_1")).toEqual([]);
        expect(await counts()).toEqual([0, 0]);
      });
    });

    describe("audit read contract", () => {
      auditReadContract(async () => {
        await resetTestDb(db.client);
        return createConsoleDb(db.client);
      });
    });

    describe("list order contract", () => {
      listOrderContract(
        async () => {
          await resetTestDb(db.client);
          await seedTeamProject(db.client);
          return createConsoleDb(db.client);
        },
        {
          project: async (id, name) => {
            await db.client.projects.upsert({
              where: { id },
              update: { name },
              create: {
                id,
                team_id: "team_1",
                name,
                created_by: "m1",
                created_at: 1,
                updated_at: 1,
              },
            });
          },
        },
      );
    });

    describe("member lookup contract", () => {
      memberLookupContract(async () => {
        await resetTestDb(db.client);
        return createConsoleDb(db.client);
      });
    });

    describe("console repository", () => {
      const channel = (
        id: string,
        over: Partial<{ expiresAt: number; name: string }> = {},
      ) => ({
        id,
        kind: "topic" as const,
        ownerId: "m1",
        teamId: "team_1",
        projectId: "prj_1",
        name: over.name ?? id,
        config: { authChannelId: "a" },
        secret: { apiKey: "k0-secret-zz" },
        createdAt: 1,
        expiresAt: over.expiresAt ?? 100,
      });
      const fresh = async (): Promise<ConsoleDb> => {
        await resetTestDb(db.client);
        await seedTeamProject(db.client);
        return createConsoleDb(db.client);
      };

      it("upsertMember: existing github_id wins the id and refreshes the login", async () => {
        const repo = await fresh();
        const id = await repo.upsertMember({
          id: "mA",
          githubId: 42,
          githubLogin: "old",
          role: "pending",
          createdAt: 1,
        });
        expect(id).toBe("mA");
        // Same github_id under a new id → the existing row wins, login refreshed.
        expect(
          await repo.upsertMember({
            id: "mB",
            githubId: 42,
            githubLogin: "new",
            role: "pending",
            createdAt: 2,
          }),
        ).toBe("mA");
        expect((await repo.findMember("mA"))?.githubLogin).toBe("new");
        expect(await repo.findMember("mB")).toBeUndefined();
        // Existing id bound to a different github_id → conflict.
        await expect(
          repo.upsertMember({
            id: "mA",
            githubId: 43,
            githubLogin: "x",
            role: "pending",
            createdAt: 3,
          }),
        ).rejects.toMatchObject({ code: "conflict" });
      });

      it("member roles, tokens, and audit round-trip", async () => {
        const repo = await fresh();
        expect(
          await repo.setMemberRole("m1", "admin", { at: 5, by: "m2" }),
        ).toBe(true);
        expect(await repo.findMember("m1")).toMatchObject({
          role: "admin",
          approvedAt: 5,
          approvedBy: "m2",
        });
        expect(await repo.setMemberRole("nope", "admin")).toBe(false);
        expect((await repo.listMembers()).map((m) => m.id)).toEqual([
          "m1",
          "m2",
          "m3",
          "m9",
        ]);

        await repo.insertApiToken({
          id: "t1",
          memberId: "m1",
          tokenHash: "h".repeat(64),
          name: "n",
          createdAt: 1,
        });
        await expect(
          repo.insertApiToken({
            id: "t2",
            memberId: "m1",
            tokenHash: "h".repeat(64),
            name: "dup-hash",
            createdAt: 2,
          }),
        ).rejects.toMatchObject({ code: "conflict" });
        expect(
          (await repo.findTokenIdentity("h".repeat(64)))?.token,
        ).toMatchObject({
          id: "t1",
        });
        await repo.touchApiToken("t1", 9);
        expect((await repo.listApiTokens("m1"))[0]?.lastUsedAt).toBe(9);
        expect(await repo.revokeApiToken("t1", "m2", 10)).toBe(false);
        expect(await repo.revokeApiToken("t1", "m1", 10)).toBe(true);
        expect(await repo.findTokenIdentity("h".repeat(64))).toBeUndefined();

        await repo.insertAudit({
          id: "a1",
          actorId: "m1",
          action: "x",
          target: null,
          at: 1,
          detail: { k: "v" },
        });
        await expect(
          repo.insertAudit({
            id: "a1",
            actorId: null,
            action: "y",
            target: null,
            at: 2,
          }),
        ).rejects.toMatchObject({ code: "conflict" });
      });

      it("channel CRUD, filters, and kind parsing", async () => {
        const repo = await fresh();
        await repo.insertChannel(channel("t1"));
        await expect(repo.insertChannel(channel("t1"))).rejects.toMatchObject({
          code: "conflict",
        });
        await expect(
          repo.insertChannel({ ...channel("t9"), ownerId: "ghost" }),
        ).rejects.toMatchObject({ code: "unavailable" });
        const t = await repo.findTopicChannel("t1");
        expect(t?.config.authChannelId).toBe("a");
        expect(t?.secret.apiKey).toBe("k0-secret-zz");
        expect(await repo.findAuthChannel("t1")).toBeUndefined();
        expect(await repo.findMatchChannel("t1")).toBeUndefined();
        expect(
          (await repo.listChannels({ kind: "topic", teamId: "team_1" })).map(
            (c) => c.id,
          ),
        ).toEqual(["t1"]);
        expect(await repo.listChannels({ kind: "match" })).toEqual([]);
        expect(await repo.updateChannel("t1", { name: "renamed" })).toBe(true);
        expect(await repo.updateChannel("t1", {})).toBe(true);
        expect(await repo.updateChannel("nope", { name: "x" })).toBe(false);
        expect((await repo.findChannelRow("t1"))?.name).toBe("renamed");
      });

      it("editChannel merges under the row lock, so two writers both land", async () => {
        const repo = createConsoleDb(db.client);
        const other = createConsoleDb(db.connect());
        await repo.insertChannel({
          ...channel("push_e"),
          kind: "push",
          config: { packageName: "com.example.game" },
          secret: { apiKey: "k0" },
        });
        // Each adds one field to the blob it reads; with a plain update the
        // later writer would erase the earlier one's.
        const add = (r: typeof repo, field: string) =>
          r.editChannel("push_e", (row) => ({
            config: {
              ...(JSON.parse(row.configJson) as Record<string, unknown>),
              [field]: 1,
            },
          }));
        await Promise.all([
          add(repo, "a"),
          add(other, "b"),
          add(repo, "c"),
          add(other, "d"),
        ]);
        const after = await repo.findChannelRow("push_e");
        expect(JSON.parse(after!.configJson)).toEqual({
          packageName: "com.example.game",
          a: 1,
          b: 1,
          c: 1,
          d: 1,
        });
        expect(JSON.parse(after!.secretJson)).toEqual({ apiKey: "k0" });
        // `undefined` changes nothing and still answers the row; a throw
        // rolls back; a missing or deleted channel is `undefined`.
        expect((await repo.editChannel("push_e", () => undefined))?.id).toBe(
          "push_e",
        );
        await expect(
          repo.editChannel("push_e", () => {
            throw new AppError("conflict", "no");
          }),
        ).rejects.toMatchObject({ code: "conflict" });
        expect(
          (await repo.editChannel("push_e", () => ({ name: "renamed-e" })))
            ?.name,
        ).toBe("renamed-e");
        expect(await repo.editChannel("nope", () => ({}))).toBeUndefined();
        await repo.deleteChannel("push_e", 9);
        expect(
          await repo.editChannel("push_e", () => ({ name: "x" })),
        ).toBeUndefined();
      });

      it("stores the gateway kinds the enum migration added", async () => {
        const repo = await fresh();
        // The ENUM is the only thing that can reject these, and it lives in
        // migration 2 — an unmigrated database fails right here.
        await repo.insertChannel({
          ...channel("l1"),
          kind: "lobby",
          config: { authChannelId: "a", capabilities: { pos: true } },
          secret: {},
        });
        await repo.insertChannel({
          ...channel("q1"),
          kind: "q",
          config: { authChannelId: "a" },
          secret: {},
        });
        const lobby = await repo.findChannelRow("l1");
        expect(lobby?.kind).toBe("lobby");
        expect(toLobbyChannel(lobby!)?.config.capabilities.pos).toBe(true);
        expect(toQChannel(lobby!)).toBeUndefined();
        const q = await repo.findChannelRow("q1");
        expect(toQChannel(q!)?.config.authChannelId).toBe("a");
        expect(toLobbyChannel(q!)).toBeUndefined();
        // `push` is the value `m0028_push` appended.
        await repo.insertChannel({
          ...channel("p1"),
          kind: "push",
          config: {
            authChannelId: "a",
            packageName: "com.example.game",
            sender: "platform",
          },
          secret: { apiKey: "k0-secret-zz" },
        });
        const push = await repo.findPushChannel("p1");
        expect(push?.config.packageName).toBe("com.example.game");
        expect(push?.secret.apiKey).toBe("k0-secret-zz");
        expect(push?.teamId).toBe("team_1");
        expect(await repo.findPushChannel("l1")).toBeUndefined();
        expect(await repo.findMatchChannel("p1")).toBeUndefined();
        expect(
          (await repo.listChannels({ kind: "push" })).map((c) => c.id),
        ).toEqual(["p1"]);
        // They are not topic/match/auth channels, whichever way you ask.
        expect(await repo.findTopicChannel("l1")).toBeUndefined();
        expect(await repo.findMatchChannel("q1")).toBeUndefined();
        expect(
          (await repo.listChannels({ kind: "lobby" })).map((c) => c.id),
        ).toEqual(["l1"]);
      });

      it("expireChannels disables, then deletes with secrets wiped", async () => {
        const repo = await fresh();
        await repo.insertChannel(channel("c1", { expiresAt: 10 }));
        await repo.insertChannel(channel("c2", { expiresAt: 1000 }));
        const first = await repo.expireChannels(20, 30);
        expect(first).toEqual({ disabled: ["c1"], deleted: [] });
        const second = await repo.expireChannels(60, 30);
        expect(second).toEqual({
          disabled: [],
          deleted: [
            {
              id: "c1",
              kind: "topic",
              name: "c1",
              teamId: "team_1",
              projectId: "prj_1",
            },
          ],
        });
        expect(await repo.findChannelRow("c1")).toBeUndefined();
        expect(await repo.findTopicChannel("c2")).toBeDefined();
        // Deleted rows have their secrets wiped, not just hidden.
        const raw = await db.client.channels.findUnique({
          where: { id: "c1" },
        });
        expect(raw?.secret_json).toBe("{}");
        expect(raw?.secret_json).not.toContain("k0-secret-zz");
        // The deleted row still holds `(team_id, name)`; the purge frees it.
        await expect(
          repo.insertChannel(channel("c3", { name: "C1" })),
        ).rejects.toMatchObject({ code: "conflict" });
        expect(await repo.purgeChannels(90, 30)).toEqual([]);
        expect(await repo.purgeChannels(91, 30)).toEqual([
          { id: "c1", projectId: "prj_1" },
        ]);
        expect(
          await db.client.channels.findUnique({ where: { id: "c1" } }),
        ).toBeNull();
        await repo.insertChannel(channel("c3", { name: "C1" }));
      });

      it("removeChannel hard-deletes a live row and cascades its push claim", async () => {
        const repo = await fresh();
        const push = createPushDb(db.client);
        await repo.insertChannel({ ...channel("push_r"), kind: "push" });
        expect(
          await push.claimApp({
            channelId: "push_r",
            packageName: "com.example.rollback",
            sender: "team",
            at: 5,
          }),
        ).toEqual({ ok: true, slot: null });
        expect(await repo.removeChannel("push_r")).toBe(true);
        expect(
          await db.client.channels.findUnique({ where: { id: "push_r" } }),
        ).toBeNull();
        expect(await push.findApp("push_r")).toBeUndefined();
        // The name and the package are free at once.
        await repo.insertChannel({ ...channel("push_r"), kind: "push" });
        expect(await repo.removeChannel("nope")).toBe(false);
        // A soft-deleted row is the purge's, not this method's.
        await repo.deleteChannel("push_r", 9);
        expect(await repo.removeChannel("push_r")).toBe(false);
        expect(
          await db.client.channels.findUnique({ where: { id: "push_r" } }),
        ).not.toBeNull();
      });
    });
  },
);
