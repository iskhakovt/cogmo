/**
 * Migration 0107 adds `direct_clients` and `direct_reply_cursors` and lets a
 * `user` inbound carry an idempotency key, a Direct client's
 * (design/transport/direct-ingress.md → Decisions). Runs the raw SQL against
 * PGlite over rows as a build before it wrote them, then checks the new
 * `chk_inbound_source_session` case by case.
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { seedConversation } from "../test/agent-store-fixtures.js";
import { expectDefined } from "../test/assertions.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import type { Database, Transactor } from "./index.js";
import { constraintNameOf, findPgErrorByCode } from "./pg-errors.js";

const MIGRATION_SQL = await readFile(
  fileURLToPath(new URL("../../migrations/0107_direct_clients.sql", import.meta.url)),
  "utf8",
);

const OLD_CHECK = sql`
  ALTER TABLE inbound_messages ADD CONSTRAINT chk_inbound_source_session CHECK (
    (source = 'user' AND channel_session_id IS NOT NULL AND idempotency_key IS NULL)
    OR (source <> 'user' AND channel_session_id IS NULL AND idempotency_key IS NOT NULL))`;

const IdRowsSchema = z.object({ rows: z.array(z.object({ id: z.string() })) });

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let conversationId: string;
let sessionId: string;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

beforeEach(async () => {
  await truncateAll(db);
  // The schema as 0107 found it.
  await db.execute(sql`DROP TABLE IF EXISTS direct_replies`);
  await db.execute(sql`DROP TYPE IF EXISTS direct_reply_kind`);
  await db.execute(sql`DROP TABLE IF EXISTS direct_reply_cursors, direct_clients`);
  await db.execute(sql`DROP TYPE IF EXISTS direct_client_status`);
  await db.execute(
    sql`ALTER TABLE inbound_messages DROP CONSTRAINT IF EXISTS chk_inbound_source_session`,
  );
  await db.execute(OLD_CHECK);

  ({ conversationId } = await seedConversation(tx));
  const channel = expectDefined(
    IdRowsSchema.parse(
      await db.execute(sql`
      INSERT INTO channels (type, credentials, identity_mode)
      VALUES ('direct', '{}', 'fixed') RETURNING id`),
    ).rows[0],
    "channel",
  );
  sessionId = expectDefined(
    IdRowsSchema.parse(
      await db.execute(sql`
      INSERT INTO channel_sessions (channel_id, platform_address, conversation_id, status, receive)
      VALUES (${channel.id}, 'console-0', ${conversationId}, 'active', 'routed') RETURNING id`),
    ).rows[0],
    "session",
  ).id;
});

afterAll(async () => {
  await close();
});

/** Apply the file as `migratePerFile` does: one transaction. */
async function apply(): Promise<void> {
  const statements = MIGRATION_SQL.split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  await db.transaction(async (trx) => {
    for (const stmt of statements) {
      await trx.execute(sql.raw(stmt));
    }
  });
}

function insertInbound(row: {
  source: "user" | "scheduled";
  sessionId: string | null;
  key: string | null;
}) {
  return db.execute(sql`
    INSERT INTO inbound_messages
      (channel_session_id, conversation_id, content, platform_ts, source, idempotency_key, batch_status)
    VALUES (${row.sessionId}, ${conversationId}, '"hi"', now(), ${row.source}, ${row.key}, 'pending')
    RETURNING id`);
}

async function rejection(statement: Promise<unknown>): Promise<string | null> {
  try {
    await statement;
    return null;
  } catch (error) {
    const pg = findPgErrorByCode(error, ["23514"]);
    return pg === null ? `unexpected: ${String(error)}` : constraintNameOf(pg);
  }
}

describe("migration 0107", () => {
  it("refuses a keyed user row before it runs", async () => {
    expect(await rejection(insertInbound({ source: "user", sessionId, key: "k" }))).toBe(
      "chk_inbound_source_session",
    );
  });

  it("keeps the rows a build before it wrote", async () => {
    await insertInbound({ source: "user", sessionId, key: null });
    await insertInbound({ source: "scheduled", sessionId: null, key: "task:1" });

    await apply();

    const rows = await db.execute(sql`SELECT count(*)::int AS n FROM inbound_messages`);
    expect(rows).toMatchObject({ rows: [{ n: 2 }] });
  });

  it("creates the client tables, with the cursor's foreign key to its client", async () => {
    await apply();

    const client = IdRowsSchema.parse(
      await db.execute(sql`
        INSERT INTO direct_clients (name, status, token_hash)
        VALUES ('console', 'active', 'h1') RETURNING id`),
    ).rows[0];
    await db.execute(sql`
      INSERT INTO direct_reply_cursors (client_id, next_position) VALUES (${client?.id}, 0)`);
    await expect(
      db.execute(sql`
        INSERT INTO direct_reply_cursors (client_id, next_position)
        VALUES ('0190f000-0000-7000-8000-000000000000', 0)`),
    ).rejects.toThrow();
  });

  describe("chk_inbound_source_session after it", () => {
    beforeEach(apply);

    it.each([
      ["a user row with a session and no key", { source: "user", key: null }],
      ["a user row with a session and a key", { source: "user", key: "direct:c:k" }],
    ] as const)("admits %s", async (_label, row) => {
      expect(await rejection(insertInbound({ ...row, sessionId }))).toBeNull();
    });

    it.each([
      ["a user row without a session", { source: "user", withSession: false, key: "k" }],
      ["a scheduled row with a session", { source: "scheduled", withSession: true, key: "k" }],
      ["a scheduled row without a key", { source: "scheduled", withSession: false, key: null }],
    ] as const)("refuses %s", async (_label, row) => {
      expect(
        await rejection(
          insertInbound({
            source: row.source,
            sessionId: row.withSession ? sessionId : null,
            key: row.key,
          }),
        ),
      ).toBe("chk_inbound_source_session");
    });
  });
});
