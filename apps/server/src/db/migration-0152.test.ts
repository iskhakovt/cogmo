/**
 * The `0152_sandbox_objects` migration moves the `networks` and `volumes` rows
 * into one table. Runs the committed file over rows in the shape before it.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { DrizzleSandboxStore } from "../sandbox/store/index.js";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";
import { executeRowsSchema } from "./helpers.js";
import type { Database } from "./index.js";
import * as schema from "./schemas.js";
import { transactor } from "./transactor.js";

const BEFORE = migrationIndex("0152_sandbox_objects");
const TASK_ID = "019d0000-0000-7000-8000-000000000001";
const IdRows = executeRowsSchema(z.object({ id: z.string() }));

let client: PGlite;
let db: Database;

beforeEach(async () => {
  client = new PGlite();
  await applyFirstMigrations(client, BEFORE);
  db = drizzle({ client, schema });
}, 60_000);

afterEach(async () => {
  await client.close();
});

async function insertedId(query: ReturnType<typeof sql>): Promise<string> {
  const [row] = IdRows.parse(await db.execute(query));
  if (row === undefined) throw new Error("nothing inserted");
  return row.id;
}

/** A task's container, and in each table a live row, a reaped one, and a name both hold. */
async function seed() {
  const serve = await insertedId(sql`INSERT INTO serve_instances DEFAULT VALUES RETURNING id`);
  const instance = await insertedId(sql`
    INSERT INTO cogmo_instances (host, pid, serve_instance_id)
    VALUES ('h', 1, ${serve}) RETURNING id
  `);
  const container = await insertedId(sql`
    INSERT INTO containers
      (docker_id, root_task_id, depth, image, runtime, labels, resource_limits, status,
       ttl_expires_at, instance_id)
    VALUES ('c', ${TASK_ID}, 0, 'devbase', 'runc', '{}',
      '{"cpus":1,"memory_bytes":1073741824,"pids":64}', 'running', now(), ${instance})
    RETURNING id
  `);
  for (const table of [sql`networks`, sql`volumes`]) {
    await db.execute(sql`
      INSERT INTO ${table}
        (docker_id, parent_id, root_task_id, depth, labels, status, reaped_reason,
         ttl_expires_at, instance_id, created_at)
      VALUES
        ('live', ${container}, ${TASK_ID}, 1, '{"cogmo.managed":"true"}', 'created', NULL,
         '2026-12-01T00:00:00Z', ${instance}, '2026-11-01T00:00:00Z'),
        ('gone', ${container}, ${TASK_ID}, 1, '{}', 'reaped', 'cascade',
         '2026-12-02T00:00:00Z', ${instance}, '2026-11-02T00:00:00Z')
    `);
  }
  // A volume's name, used again after its first volume went.
  await db.execute(sql`
    INSERT INTO volumes
      (docker_id, root_task_id, depth, labels, status, reaped_reason, ttl_expires_at, instance_id)
    VALUES ('live', ${TASK_ID}, 1, '{}', 'reaped', 'superseded', now(), ${instance})
  `);
  return { instance };
}

async function rows(from: string): Promise<unknown[]> {
  return (await client.query(`SELECT to_jsonb(r) AS row FROM ${from} r ORDER BY id`)).rows;
}

describe("the sandbox_objects migration", { timeout: 30_000 }, () => {
  it("keeps every row with its id, lineage, status and reason", async () => {
    const { instance } = await seed();
    const networks = await rows("networks");
    const volumes = await rows("volumes");

    await applyFirstMigrations(client, BEFORE + 1);

    const moved = (kind: string) =>
      rows(
        `(SELECT id, docker_id, parent_id, root_task_id, depth, labels, status, reaped_reason,
           ttl_expires_at, instance_id, created_at FROM sandbox_objects WHERE kind = '${kind}')`,
      );
    expect(await moved("network")).toEqual(networks);
    expect(await moved("volume")).toEqual(volumes);

    const store = new DrizzleSandboxStore();
    await transactor(db)(async (tx) => {
      expect((await store.listNetworksForInstance(tx, instance)).length).toBe(2);
      expect((await store.listVolumesForInstance(tx, instance)).length).toBe(3);
      const live = await store.getVolumeByDockerId(tx, "live");
      expect(live).toMatchObject({ status: "created", reapedReason: null });
    });
  });

  it("still refuses a network id ever used, and a volume name in use", async () => {
    const { instance } = await seed();

    await applyFirstMigrations(client, BEFORE + 1);

    const insert = (kind: string, dockerId: string) =>
      db.execute(sql`
        INSERT INTO sandbox_objects
          (kind, docker_id, root_task_id, depth, labels, status, ttl_expires_at, instance_id)
        VALUES (${kind}, ${dockerId}, ${TASK_ID}, 1, '{}', 'created', now(), ${instance})
      `);
    await expect(insert("network", "gone")).rejects.toMatchObject({ cause: { code: "23505" } });
    await expect(insert("volume", "live")).rejects.toMatchObject({ cause: { code: "23505" } });
    await insert("volume", "gone");
  });
});
