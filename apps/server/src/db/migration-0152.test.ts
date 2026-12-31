/**
 * The `0152_schedules` migration moves when a scheduled task fires to a
 * `schedules` row of its own. Runs the committed files over the tables release
 * 4.0.1 leaves, with a row in each state they hold.
 */

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DrizzleAgentStore } from "../agent/store/index.js";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";
import { transactor } from "./index.js";
import * as schema from "./schemas.js";

const RELEASED = migrationIndex("0149_observation_rejected") + 1;
const AFTER = migrationIndex("0152_schedules") + 1;

const DAILY = "01900000-0000-7000-8000-000000000001";
const SENT = "01900000-0000-7000-8000-000000000002";
const SLOT = new Date("2026-06-02T08:00:00Z");

let client: PGlite;

beforeEach(async () => {
  client = new PGlite();
  await applyFirstMigrations(client, RELEASED);
  await client.exec(`
    WITH u AS (INSERT INTO users DEFAULT VALUES RETURNING id),
    p AS (
      INSERT INTO profiles (name, base_prompt, model, tool_set)
      VALUES ('main', '', 'm', '{}') RETURNING id
    )
    INSERT INTO scheduled_tasks
      (id, user_id, profile_id, origin, kind, cron, timezone, prompt, next_run_at, last_run_at,
       last_dispatched_for, enabled, lateness, source, idempotency_key, created_at)
    SELECT r.id::uuid, u.id, p.id, r.origin, r.kind::schedule_kind, r.cron, r.timezone, r.prompt,
      r.next_run_at::timestamptz, r.last_run_at::timestamptz, r.last_dispatched_for::timestamptz,
      r.enabled, r.lateness::jsonb, 'agent', r.key, '2026-05-01T00:00:00Z'
    FROM u, p, (VALUES
      ('${DAILY}', 'origin:unclassed', 'recurring', '0 9 * * *', 'Europe/London', 'stretch',
       '2026-06-03T08:00:00Z', '2026-06-02T08:00:00Z', '2026-06-01T08:00:00Z', true,
       '{"kind":"grace","seconds":600}', NULL),
      ('${SENT}', NULL, 'one_off', NULL, 'UTC', 'call',
       '2026-05-20T08:00:00Z', '2026-05-20T08:00:00Z', '2026-05-20T08:00:00Z', false,
       '{"kind":"none"}', 'call:1')
    ) AS r (id, origin, kind, cron, timezone, prompt, next_run_at, last_run_at,
      last_dispatched_for, enabled, lateness, key);
    INSERT INTO scheduled_task_fires
      (task_id, scheduled_for, missed_slots, status, expires_at, skip_reason, resolved_at)
    VALUES
      ('${DAILY}', '2026-06-02T08:00:00Z', 3, 'owed', '2026-06-02T08:10:00Z', NULL, NULL),
      ('${DAILY}', '2026-06-01T08:00:00Z', 0, 'dispatched', NULL, NULL, '2026-06-01T08:01:00Z'),
      ('${DAILY}', '2026-05-31T08:00:00Z', 0, 'skipped', NULL, 'superseded', '2026-06-01T08:02:00Z'),
      ('${SENT}', '2026-05-20T08:00:00Z', 0, 'dispatched', NULL, NULL, '2026-05-20T08:01:00Z');
  `);
}, 60_000);

afterEach(async () => {
  await client.close();
});

const rows = async (query: string) => (await client.query(query)).rows;

it("keeps every task, its schedule and its fires", async () => {
  const tasks = await rows("SELECT * FROM scheduled_tasks ORDER BY id");
  const fires = await rows("SELECT * FROM scheduled_task_fires ORDER BY id");
  expect(tasks).toHaveLength(2);

  await applyFirstMigrations(client, AFTER);

  expect(
    await rows(`
      SELECT t.id, t.user_id, t.profile_id, t.origin, t.prompt, t.source, t.idempotency_key,
        t.created_at, s.kind, s.cron, s.timezone, s.next_run_at, s.last_run_at,
        s.last_dispatched_for, s.enabled, s.lateness
      FROM scheduled_tasks t JOIN schedules s ON s.id = t.schedule_id ORDER BY t.id`),
  ).toEqual(tasks);
  expect(
    await rows(`
      SELECT f.id, t.id AS task_id, f.scheduled_for, f.missed_slots, f.status, f.expires_at,
        f.skip_reason, f.resolved_at, f.created_at
      FROM schedule_fires f JOIN scheduled_tasks t ON t.schedule_id = f.schedule_id ORDER BY f.id`),
  ).toEqual(fires);
}, 30_000);

it("leaves the owed fire to its task's admission, and the task to the tick", async () => {
  await applyFirstMigrations(client, AFTER);
  const runInTx = transactor(drizzle({ client, schema }));
  const store = new DrizzleAgentStore();

  const { fire, due } = await runInTx(async (tx) => {
    const task = await store.lockScheduledTask(tx, DAILY);
    return {
      fire: await store.findFire(tx, task?.scheduleId ?? "", SLOT),
      due: await store.lockDueScheduledTasks(tx, {
        now: new Date("2026-06-03T08:00:00Z"),
        limit: 10,
      }),
    };
  });

  expect(fire).toMatchObject({ status: "owed", missedSlots: 3 });
  expect(due.map((task) => task.id)).toEqual([DAILY]);
}, 30_000);
