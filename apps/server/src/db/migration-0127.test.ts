/**
 * The `0127_skill_register_sessions` migration gives `skill_egress` a second
 * subject. Runs the committed file over the rows a proxy wrote before it.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { skillEgress } from "../skills/store/schema.js";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";
import type { Database } from "./index.js";
import * as schema from "./schemas.js";

const BEFORE = migrationIndex("0127_skill_register_sessions");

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

describe("migration 0127", { timeout: 30_000 }, () => {
  it("keeps each run's requests under their run", async () => {
    await db.execute(sql`
      INSERT INTO skills (name, tier, risk_tier, effects, git_sha, inputs)
      VALUES ('weather', 'container', 'notify', '{}', 'sha', '{}')`);
    await db.execute(sql`
      INSERT INTO skill_runs (skill_id, trigger, status, inputs, recovery_point, shadow)
      SELECT id, 'cron', 'running', '{}', 'started', false FROM skills`);
    await db.execute(sql`
      INSERT INTO skill_egress
        (run_id, credential_class, method, origin, path, request_bytes, outcome)
      SELECT r.id, c.class::skill_egress_class, 'GET', 'https://pypi.org', '/', 0, 'pending'
      FROM skill_runs r, (VALUES ('run'), ('populate')) AS c (class)`);

    await applyFirstMigrations(client, BEFORE + 1);

    // Named columns: the table at this migration lacks the ones later files add.
    const kept = await db
      .select({
        runId: skillEgress.runId,
        registerSessionId: skillEgress.registerSessionId,
        credentialClass: skillEgress.credentialClass,
      })
      .from(skillEgress);
    expect(kept.map((row) => row.credentialClass).toSorted()).toEqual(["populate", "run"]);
    for (const row of kept) {
      expect(row.runId).not.toBeNull();
      expect(row.registerSessionId).toBeNull();
    }
  });
});
