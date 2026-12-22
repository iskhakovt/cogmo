/**
 * The `0124_serve_instance_id` migration gives each existing sandbox instance
 * a `serve_instances` row of its own. Runs the committed file over rows in the
 * shape before it.
 */

import { PGlite } from "@electric-sql/pglite";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cogmoInstances } from "../sandbox/store/schema.js";
import { serveInstances } from "../serve/store/schema.js";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";
import type { Database } from "./index.js";
import { findPgErrorByCode } from "./pg-errors.js";
import * as schema from "./schemas.js";

const BEFORE = migrationIndex("0124_serve_instance_id");
const LISTENER = "019d0000-0000-7000-8000-000000000001";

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

const migrate = () => applyFirstMigrations(client, BEFORE + 1);

describe("migration 0124", { timeout: 30_000 }, () => {
  it("points each instance at a process of its own, created when it was", async () => {
    await db.execute(sql`
      INSERT INTO cogmo_instances (host, pid, created_at, stopped_at) VALUES
        ('h', 1, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z'),
        ('h', 2, '2026-02-01T00:00:00Z', NULL),
        ('h', 3, '2026-02-01T00:00:00Z', NULL)`);
    // A container's row, whose foreign key the rewritten instance rows are behind.
    await db.execute(sql`
      INSERT INTO containers
        (docker_id, instance_id, root_task_id, depth, image, runtime, labels, resource_limits, status, ttl_expires_at)
      SELECT 'c1', id, uuidv7(), 0, 'img', 'runc', '{}', '{}', 'running', now()
      FROM cogmo_instances WHERE pid = 2`);
    // A process that has a row already, and no instance.
    await db.execute(sql`INSERT INTO serve_instances (id) VALUES (${LISTENER})`);

    await migrate();

    const rows = await db
      .select({
        pid: cogmoInstances.pid,
        stoppedAt: cogmoInstances.stoppedAt,
        createdAt: cogmoInstances.createdAt,
        serveInstanceId: cogmoInstances.serveInstanceId,
        processCreatedAt: serveInstances.createdAt,
      })
      .from(cogmoInstances)
      .innerJoin(serveInstances, eq(serveInstances.id, cogmoInstances.serveInstanceId))
      .orderBy(asc(cogmoInstances.pid));
    expect(rows.map(({ pid, stoppedAt }) => [pid, stoppedAt?.toISOString() ?? null])).toEqual([
      [1, "2026-01-02T00:00:00.000Z"],
      [2, null],
      [3, null],
    ]);
    expect(rows.map((row) => row.processCreatedAt)).toEqual(rows.map((row) => row.createdAt));
    const owned = rows.map((row) => row.serveInstanceId);
    expect(new Set(owned).size).toBe(3);
    const processes = await db.select({ id: serveInstances.id }).from(serveInstances);
    expect(processes.map((row) => row.id).toSorted()).toEqual([LISTENER, ...owned].toSorted());
  });

  it("applies to a database with no instances, and then requires a process", async () => {
    await migrate();

    expect(await db.select().from(serveInstances)).toEqual([]);
    const refused = await db
      .execute(sql`INSERT INTO cogmo_instances (host, pid) VALUES ('h', 1)`)
      .then(
        () => expect.fail("the database accepted it"),
        (e: unknown) => e,
      );
    expect(findPgErrorByCode(refused, ["23502"])).not.toBeNull();
  });
});
