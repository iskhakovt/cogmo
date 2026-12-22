/**
 * Migrations 0104–0106 give `inbound_messages` its batching and add `turns`:
 * 0104 adds the table and the nullable columns, 0105 fills `batch_status`
 * from the cursor, 0106 sets it NOT NULL and installs the CHECKs and the
 * pending index (design/turn-batching.md → Backfill). Runs the raw SQL
 * against PGlite over rows as a build before them wrote them.
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { DrizzleConversationStore } from "../agent/store/conversations.js";
import { seedConversation, TEST_MODEL } from "../test/agent-store-fixtures.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import type { Database, Transactor } from "./index.js";
import { constraintNameOf, findPgErrorByCode } from "./pg-errors.js";

async function migration(name: string): Promise<string> {
  return readFile(fileURLToPath(new URL(`../../migrations/${name}`, import.meta.url)), "utf8");
}
const COLUMNS_SQL = await migration("0104_turn_batching_columns.sql");
const FILL_SQL = await migration("0105_turn_batching_backfill.sql");
const FINAL_SQL = await migration("0106_turn_batching.sql");

const StatusRowsSchema = z.object({
  rows: z.array(z.object({ id: z.string(), batch_status: z.string() })),
});

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

beforeEach(async () => {
  await truncateAll(db);
  // The tables as 0104 found them.
  await db.execute(sql`
    ALTER TABLE inbound_messages
      DROP CONSTRAINT IF EXISTS chk_inbound_batch_exempt,
      DROP CONSTRAINT IF EXISTS chk_inbound_turn,
      DROP COLUMN IF EXISTS batch_status,
      DROP COLUMN IF EXISTS turn_id
  `);
  // The turn's child tables, from 0110, and a run's starting turn, from 0120,
  // reference `turns`.
  await db.execute(sql`ALTER TABLE pipeline_runs DROP COLUMN IF EXISTS origin_turn_id`);
  await db.execute(sql`DROP TABLE IF EXISTS turn_tool_results, turn_iterations, turn_inputs`);
  await db.execute(sql`DROP TABLE IF EXISTS turns`);
  await db.execute(sql`
    DROP TYPE IF EXISTS inbound_batch_status, turn_status, turn_failure_kind,
      turn_batch_source, turn_settlement_wake
  `);
});

afterAll(async () => {
  await close();
});

/** Apply a file as `migratePerFile` does: one transaction. */
async function apply(file: string): Promise<void> {
  const statements = file
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  await db.transaction(async (trx) => {
    for (const stmt of statements) {
      await trx.execute(sql.raw(stmt));
    }
  });
}

/** An inbound id, ordered by `n`: every inbound allocates before every message. */
function inboundId(n: number): string {
  return `0190f000-0000-7000-8000-${String(n).padStart(12, "0")}`;
}

/** A message id, ordered by `n`. */
function messageId(n: number): string {
  return `0190f001-0000-7000-8000-${String(n).padStart(12, "0")}`;
}

async function insertInbound(
  conversationId: string,
  n: number,
  source: "scheduled" | "pipeline",
): Promise<string> {
  const id = inboundId(n);
  await db.execute(sql`
    INSERT INTO inbound_messages (id, conversation_id, content, platform_ts, source, idempotency_key)
    VALUES (${id}, ${conversationId}, '"x"'::jsonb, now(), ${source}::inbound_message_source,
      ${`${source}:${id}`})
  `);
  return id;
}

/** A user inbound on a session of its own: `source = 'user'` carries a session and no key. */
async function insertUserInbound(conversationId: string, n: number): Promise<string> {
  const id = inboundId(n);
  await db.execute(sql`
    INSERT INTO channels (type, credentials, identity_mode) VALUES ('web', '{}', 'fixed')
    ON CONFLICT DO NOTHING
  `);
  await db.execute(sql`
    WITH s AS (
      INSERT INTO channel_sessions (channel_id, platform_address, conversation_id, status, receive)
      SELECT id, ${`addr-${n}`}, ${conversationId}, 'active', 'routed' FROM channels
      RETURNING id
    )
    INSERT INTO inbound_messages (id, conversation_id, channel_session_id, content, platform_ts, source)
    SELECT ${id}, ${conversationId}, s.id, '"x"'::jsonb, now(), 'user'::inbound_message_source FROM s
  `);
  return id;
}

async function insertMessage(
  conv: { conversationId: string; profileId: string },
  row: { n: number; role: "user" | "assistant"; cursor: string },
): Promise<void> {
  await db.execute(sql`
    INSERT INTO messages (id, conversation_id, role, content, profile_id, model,
      last_inbound_message_id, output_tokens)
    VALUES (${messageId(row.n)}, ${conv.conversationId}, ${row.role}::message_role, '"x"'::jsonb,
      ${conv.profileId}, ${TEST_MODEL}, ${row.cursor}, -1)
  `);
}

async function statuses(): Promise<Record<string, string>> {
  const { rows } = StatusRowsSchema.parse(
    await db.execute(sql`SELECT id, batch_status FROM inbound_messages ORDER BY id`),
  );
  return Object.fromEntries(rows.map((r) => [r.id, r.batch_status]));
}

async function migrate(): Promise<void> {
  await apply(COLUMNS_SQL);
  await apply(FILL_SQL);
  await apply(FINAL_SQL);
}

describe("migrations 0104–0106", () => {
  it("classify each inbound against the greatest cursor of its conversation's chat replies", async () => {
    const conv = await seedConversation(tx);
    // A pipeline stage's prompt and its reply: exempt, and its cursor counts for nothing.
    const stage = await insertInbound(conv.conversationId, 1, "pipeline");
    // A turn on [2, 4] whose reply committed: legacy.
    const a = await insertInbound(conv.conversationId, 2, "scheduled");
    const b = await insertInbound(conv.conversationId, 4, "scheduled");
    await insertMessage(conv, { n: 1, role: "user", cursor: b });
    await insertMessage(conv, { n: 2, role: "assistant", cursor: b });
    // A hole: allocated inside the answered range, committed after the turn
    // loaded. Ranges can't tell it from a batched row.
    const hole = await insertInbound(conv.conversationId, 3, "scheduled");
    // A turn whose reply never committed (the stop): pending.
    const unanswered = await insertInbound(conv.conversationId, 5, "scheduled");
    await insertMessage(conv, { n: 3, role: "user", cursor: unanswered });
    // A stage reply above it: no chat reply, so no cover.
    const laterStage = await insertInbound(conv.conversationId, 6, "pipeline");
    await insertMessage(conv, { n: 4, role: "assistant", cursor: laterStage });
    const after = await insertInbound(conv.conversationId, 7, "scheduled");

    await migrate();

    expect(await statuses()).toEqual({
      [stage]: "exempt",
      [a]: "legacy",
      [hole]: "legacy",
      [b]: "legacy",
      [unanswered]: "pending",
      [laterStage]: "exempt",
      [after]: "pending",
    });
  });

  it("read the greatest cursor, not the newest reply's", async () => {
    const conv = await seedConversation(tx);
    const low = await insertInbound(conv.conversationId, 1, "scheduled");
    const mid = await insertInbound(conv.conversationId, 2, "scheduled");
    const high = await insertInbound(conv.conversationId, 3, "scheduled");
    const above = await insertInbound(conv.conversationId, 4, "scheduled");
    // An overlap: the older reply answered `high`, the newest one `low`.
    await insertMessage(conv, { n: 1, role: "assistant", cursor: high });
    await insertMessage(conv, { n: 2, role: "assistant", cursor: low });

    await migrate();

    expect(await statuses()).toEqual({
      [low]: "legacy",
      [mid]: "legacy",
      [high]: "legacy",
      [above]: "pending",
    });
  });

  it("leave a conversation with no chat reply pending, and every conversation on its own cursor", async () => {
    const answered = await seedConversation(tx);
    const quiet = {
      ...answered,
      conversationId: (
        await tx((trx) =>
          new DrizzleConversationStore().createConversation(trx, {
            userId: answered.userId,
            profileId: answered.profileId,
            isPrivate: true,
          }),
        )
      ).id,
    };
    const waiting = await insertInbound(quiet.conversationId, 5, "scheduled");
    const old = await insertInbound(answered.conversationId, 1, "scheduled");
    await insertMessage(answered, { n: 1, role: "assistant", cursor: inboundId(9) });

    await migrate();

    expect(await statuses()).toEqual({ [waiting]: "pending", [old]: "legacy" });
  });

  it("classify user rows as scheduled ones, over several conversations at once", async () => {
    const first = await seedConversation(tx);
    const second = {
      ...first,
      conversationId: (
        await tx((trx) =>
          new DrizzleConversationStore().createConversation(trx, {
            userId: first.userId,
            profileId: first.profileId,
            isPrivate: true,
          }),
        )
      ).id,
    };
    // Interleaved ids: each conversation reads its own greatest cursor.
    const a1 = await insertUserInbound(first.conversationId, 1);
    const b1 = await insertUserInbound(second.conversationId, 2);
    const a2 = await insertInbound(first.conversationId, 3, "scheduled");
    const b2 = await insertUserInbound(second.conversationId, 4);
    const a3 = await insertUserInbound(first.conversationId, 5);
    const b3 = await insertInbound(second.conversationId, 6, "pipeline");
    const b4 = await insertUserInbound(second.conversationId, 7);
    await insertMessage(first, { n: 1, role: "assistant", cursor: a2 });
    await insertMessage(second, { n: 2, role: "assistant", cursor: b2 });
    // A stage reply in the second conversation, above everything: no cover.
    await insertMessage(second, { n: 3, role: "assistant", cursor: b3 });

    await migrate();

    expect(await statuses()).toEqual({
      [a1]: "legacy",
      [b1]: "legacy",
      [a2]: "legacy",
      [b2]: "legacy",
      [a3]: "pending",
      [b3]: "exempt",
      [b4]: "pending",
    });
  });

  it("then refuse a missing status, a pipeline row that isn't exempt, and a claim with no turn", async () => {
    const conv = await seedConversation(tx);
    await migrate();

    const failure = async (source: string, status: string | null) => {
      const error = await db
        .execute(sql`
          INSERT INTO inbound_messages (conversation_id, content, platform_ts, source,
            idempotency_key, batch_status)
          VALUES (${conv.conversationId}, '"x"'::jsonb, now(), ${source}::inbound_message_source,
            gen_random_uuid()::text, ${status}::inbound_batch_status)
        `)
        .then(
          () => null,
          (e: unknown) => e,
        );
      const pg = error === null ? null : findPgErrorByCode(error, ["23502", "23514"]);
      return pg === null ? error : { code: pg.code, constraint: constraintNameOf(pg) };
    };

    expect(await failure("scheduled", null)).toMatchObject({ code: "23502" });
    expect(await failure("pipeline", "pending")).toEqual({
      code: "23514",
      constraint: "chk_inbound_batch_exempt",
    });
    expect(await failure("scheduled", "exempt")).toEqual({
      code: "23514",
      constraint: "chk_inbound_batch_exempt",
    });
    expect(await failure("scheduled", "claimed")).toEqual({
      code: "23514",
      constraint: "chk_inbound_turn",
    });
    expect(await failure("scheduled", "pending")).toBeNull();
    expect(await failure("pipeline", "exempt")).toBeNull();
  });
});
