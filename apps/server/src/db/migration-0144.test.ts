/**
 * The `0144_observer_backlog` migration dates each steering rule by the last
 * thing its row records of it. Runs the committed file over rows in the shape
 * before it.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { steeringRules } from "../agent/store/schema.js";
import { expectDefined } from "../test/assertions.js";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";
import type { Database } from "./index.js";
import * as schema from "./schemas.js";

const BEFORE = migrationIndex("0144_observer_backlog");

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

describe("migration 0144", { timeout: 30_000 }, () => {
  it("dates a rule by the turn that contradicted it, else its retirement, else its creation, and one reinforced since a contradiction by the migration", async () => {
    await db.execute(sql`
      WITH u AS (INSERT INTO users DEFAULT VALUES RETURNING id),
      p AS (
        INSERT INTO profiles (name, base_prompt, model, tool_set)
        VALUES ('main', '', 'm', '{}') RETURNING id
      ),
      c AS (
        INSERT INTO conversations (user_id, profile_id, is_private)
        SELECT u.id, p.id, true FROM u, p RETURNING id
      ),
      o AS (
        INSERT INTO turn_observations
          (conversation_id, turn_cursor, turn_kind, phase, status, attempts, updated_at)
        SELECT c.id, uuidv7(), 'chat', 'corrections', 'applied', 0, '2026-02-02T00:00:00Z' FROM c
        RETURNING id, conversation_id, turn_cursor
      ),
      m AS (
        INSERT INTO messages
          (conversation_id, role, content, profile_id, model, last_inbound_message_id,
           output_tokens, created_at)
        SELECT o.conversation_id, 'user', '"no"', p.id, 'm', o.turn_cursor, -1,
          '2026-01-15T00:00:00Z'
        FROM o, p
      ),
      failed_attempt AS (
        INSERT INTO messages
          (conversation_id, role, content, profile_id, model, last_inbound_message_id,
           output_tokens, created_at)
        SELECT o.conversation_id, 'user', '"no"', p.id, 'm', o.turn_cursor, -1,
          '2026-01-10T00:00:00Z'
        FROM o, p RETURNING id, conversation_id, last_inbound_message_id
      ),
      t AS (
        INSERT INTO turns
          (execution_key, conversation_id, status, failure_kind, batch_source, inbound_ids,
           deferred_ids, settlement_wake, user_message_id, pauses)
        SELECT 'k', conversation_id, 'failed', 'internal', 'user',
          ARRAY[last_inbound_message_id], '{}', 'none', id, 0
        FROM failed_attempt
      )
      INSERT INTO steering_rules
        (rule, category, status, source, priority, observation_count, created_at,
         contradicted_in_turn_id, retracted_at, retired_reason)
      SELECT r.rule, 'style', r.status::steering_rule_status, 'correction', 100, r.count,
        '2026-01-01T00:00:00Z',
        CASE WHEN r.contradicted THEN o.id END,
        CASE WHEN r.status = 'retired' THEN '2026-03-03T00:00:00Z'::timestamptz END,
        CASE WHEN r.contradicted AND r.status = 'retired' THEN 'contradicted'::steering_rule_retired_reason
          WHEN r.status = 'retired' THEN 'removed_by_user'::steering_rule_retired_reason END
      FROM o, (VALUES
        ('plain', 'live', false, 2),
        ('contradicted', 'learning', true, 0),
        ('contradicted, then reinforced', 'learning', true, 1),
        ('contradicted twice', 'retired', true, 1),
        ('removed', 'retired', false, 2)
      ) AS r (rule, status, contradicted, count)`);
    const before = Date.now();

    await applyFirstMigrations(client, BEFORE + 1);

    const rows = await db
      .select({ rule: steeringRules.rule, statedAt: steeringRules.statedAt })
      .from(steeringRules);
    const { "contradicted, then reinforced": reinforced, ...dated } = Object.fromEntries(
      rows.map((r) => [r.rule, r.statedAt.toISOString()]),
    );
    expect(Date.parse(expectDefined(reinforced, "reinforced"))).toBeGreaterThanOrEqual(before);
    expect(dated).toEqual({
      plain: "2026-01-01T00:00:00.000Z",
      contradicted: "2026-01-15T00:00:00.000Z",
      "contradicted twice": "2026-01-15T00:00:00.000Z",
      removed: "2026-03-03T00:00:00.000Z",
    });
  });
});
