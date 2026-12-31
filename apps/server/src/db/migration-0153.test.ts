/**
 * The `0153_skills_on_schedules` migration moves when a skill fires to a
 * `schedules` row. Runs the committed files over the tables release 4.0.1
 * leaves, with a skill in each state they hold.
 */

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DrizzleAgentStore } from "../agent/store/index.js";
import { claimSkillFire } from "../skills/claim-fire.js";
import { DrizzleSkillStore } from "../skills/store/index.js";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";
import { transactor } from "./index.js";
import * as schema from "./schemas.js";

const RELEASED = migrationIndex("0149_observation_rejected") + 1;
const AFTER = migrationIndex("0153_skills_on_schedules") + 1;

const DAILY = "01900000-0000-7000-8000-000000000001";
const DISABLED = "01900000-0000-7000-8000-000000000002";
const ON_CALL = "01900000-0000-7000-8000-000000000003";
const RAN_OUT = "01900000-0000-7000-8000-000000000004";
const USER = "01900000-0000-7000-8000-0000000000a1";
const PROFILE = "01900000-0000-7000-8000-0000000000b1";

let client: PGlite;

beforeEach(async () => {
  client = new PGlite();
  await applyFirstMigrations(client, RELEASED);
  await client.exec(`
    INSERT INTO users (id) VALUES ('${USER}');
    INSERT INTO profiles (id, name, base_prompt, model, tool_set)
    VALUES ('${PROFILE}', 'main', '', 'm', '{}');
    INSERT INTO skills
      (id, name, tier, risk_tier, effects, git_sha, inputs, disabled, schedule, next_run_at,
       last_fired_at, run_as_user_id, run_as_profile_id, created_at)
    SELECT r.id::uuid, r.name, 'wasm', 'auto', '[]', 'sha', '{"type":"object"}', r.disabled,
      r.schedule, r.next_run_at::timestamptz, r.last_fired_at::timestamptz,
      r.run_as_user_id::uuid, r.run_as_profile_id::uuid, '2026-05-01T00:00:00Z'
    FROM (VALUES
      ('${DAILY}', 'daily', false, '0 9 * * *', '2026-06-03T08:00:00Z', '2026-06-02T08:00:00Z',
       '${USER}', '${PROFILE}'),
      ('${DISABLED}', 'disabled', true, '0 7 * * *', '2026-06-01T07:00:00Z', NULL, NULL, NULL),
      ('${ON_CALL}', 'on-call', false, NULL, NULL, NULL, NULL, NULL),
      ('${RAN_OUT}', 'ran-out', false, '0 0 8 1 6 * 2026', '2026-06-01T08:00:00Z',
       '2026-06-01T08:00:00Z', '${USER}', '${PROFILE}')
    ) AS r (id, name, disabled, schedule, next_run_at, last_fired_at, run_as_user_id,
      run_as_profile_id);
  `);
}, 60_000);

afterEach(async () => {
  await client.close();
});

const rows = async (query: string) => (await client.query(query)).rows;

it("keeps every skill and its schedule", async () => {
  const before = await rows("SELECT * FROM skills ORDER BY id");
  expect(before).toHaveLength(4);

  await applyFirstMigrations(client, AFTER);

  expect(
    await rows(`
      SELECT k.id, k.name, k.tier, k.risk_tier, k.effects, k.git_sha, k.inputs, k.outputs,
        k.lockfile_hash, k.disabled, k.run_as_user_id, k.run_as_profile_id, k.created_at,
        s.cron AS schedule, s.next_run_at, s.last_run_at AS last_fired_at
      FROM skills k LEFT JOIN schedules s ON s.id = k.schedule_id ORDER BY k.id`),
  ).toEqual(before);
}, 30_000);

it("leaves due only the live schedule that goes on", async () => {
  await applyFirstMigrations(client, AFTER);
  const runInTx = transactor(drizzle({ client, schema }));

  const due = await runInTx((tx) =>
    new DrizzleSkillStore().lockDueScheduledSkills(tx, {
      now: new Date("2026-06-03T08:00:00Z"),
      limit: 10,
      except: [],
    }),
  );

  expect(due.map(({ skill }) => skill.id)).toEqual([DAILY]);
}, 30_000);

it("lets a fire owed before the upgrade run", async () => {
  await applyFirstMigrations(client, AFTER);
  const runInTx = transactor(drizzle({ client, schema }));
  const deps = {
    store: new DrizzleSkillStore(),
    agentStore: new DrizzleAgentStore(),
    clock: () => new Date("2026-06-02T08:01:00Z"),
  };

  const claim = await runInTx((tx) =>
    claimSkillFire(
      tx,
      deps,
      { skillId: DAILY, scheduledFor: new Date("2026-06-02T08:00:00Z") },
      { gitSha: "sha", runAs: { userId: USER, profileId: PROFILE } },
    ),
  );

  expect(claim).toEqual({ kind: "claimed" });
  expect(await rows("SELECT status FROM schedule_fires")).toEqual([{ status: "dispatched" }]);
}, 30_000);
