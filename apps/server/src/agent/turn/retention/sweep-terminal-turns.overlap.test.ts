/**
 * The terminal path over the real store, for what a mocked one can't show:
 * two sweeps at once on one turn, and a tool row its schema refuses.
 */

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../../db/index.js";
import { seedConversation } from "../../../test/agent-store-fixtures.js";
import { expectDefined } from "../../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../../test/pglite.js";
import type { AttachmentStore } from "../../../transport/attachment-store.js";
import { DrizzleTurnRetentionStore } from "../../store/index.js";
import { turnIterations, turns, turnToolResults } from "../../store/schema.js";
import { sweepTerminalTurns } from "./sweep-terminal-turns.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

/** Abandoned turns, each with one settled `generate_image` call naming its object. */
async function imageTurns(count: number): Promise<Array<{ id: string; path: string }>> {
  const { conversationId } = await seedConversation(tx);
  const seeded: Array<{ id: string; path: string }> = [];
  for (let i = 0; i < count; i++) {
    const [row] = await db
      .insert(turns)
      .values({
        executionKey: `handle-message:${randomUUID()}`,
        conversationId,
        status: "failed",
        batchSource: "user",
        failureKind: "abandoned",
        inboundIds: [randomUUID()],
        deferredIds: [],
        settlementWake: "owed",
        probedCooldownEpoch: null,
        pauses: 0,
      })
      .returning({ id: turns.id });
    const { id } = expectDefined(row, "the turn");
    const path = `generated/${id}/1/0/1.png`;
    await db
      .insert(turnIterations)
      .values({ turnId: id, iteration: 1, lease: 1, status: "failed" });
    await db.insert(turnToolResults).values({
      turnId: id,
      iteration: 1,
      position: 0,
      lease: 1,
      toolUseId: "toolu_0",
      toolName: "generate_image",
      status: "settled",
      outcome: { kind: "ok", content: JSON.stringify({ path }) },
    });
    seeded.push({ id, path });
  }
  return seeded;
}

/** A sweep over `bucket`, waiting in `beforeList` ahead of each listing. */
function sweep(bucket: Set<string>, beforeList: (prefix: string) => Promise<void>) {
  const attachments = mock<AttachmentStore>();
  attachments.list.mockImplementation(async (prefix) => {
    await beforeList(prefix);
    return ok([...bucket].filter((path) => path.startsWith(prefix)));
  });
  attachments.delete.mockImplementation(async (path) => {
    bucket.delete(path);
  });
  return sweepTerminalTurns(
    {
      runInTx: tx,
      turnRetentionStore: new DrizzleTurnRetentionStore(),
      attachments,
      now: () => new Date(),
      random: () => 0,
    },
    {
      createdBefore: new Date(0),
      toolRowsBefore: new Date("2100-01-01T00:00:00.000Z"),
      batchSize: 10,
      maxBatches: 1,
      signal: new AbortController().signal,
      objectsDeadline: new Date(Date.now() + 60_000),
      turnObjectsMs: 15_000,
    },
  );
}

describe("sweepTerminalTurns over the real store", () => {
  it("deletes no settled object of a turn another sweep finished after this one read its page", async () => {
    const seeded = await imageTurns(2);
    const bucket = new Set(seeded.map(({ path }) => path));
    const overlap = Promise.withResolvers<unknown>();
    let overlapped = false;

    // Held at its first turn's listing, both turns read, while another sweep runs whole.
    const held = await sweep(bucket, async () => {
      if (overlapped) return;
      overlapped = true;
      overlap.resolve(await sweep(bucket, async () => {}));
    });

    expect(await overlap.promise).toMatchObject({ turns: 2, objects: 0 });
    expect([...bucket].sort()).toEqual(seeded.map(({ path }) => path).sort());
    expect(held).toMatchObject({ turns: 0, objects: 0, objectTurnsFailed: 0 });
  });

  it("keeps a turn whose tool row its schema refuses, as a failure, and sweeps the others", async () => {
    const [bad, good] = await imageTurns(2);
    const badId = expectDefined(bad, "the bad turn").id;
    await db.execute(
      sql`UPDATE turn_tool_results SET outcome = '{"kind":"ok"}'::jsonb WHERE turn_id = ${badId}`,
    );
    const bucket = new Set([bad, good].map((turn) => expectDefined(turn, "a turn").path));

    expect(await sweep(bucket, async () => {})).toMatchObject({ turns: 1, objectTurnsFailed: 1 });

    expect(bucket.size).toBe(2);
    const left = await db
      .select({ turnId: turnToolResults.turnId })
      .from(turnToolResults)
      .where(eq(turnToolResults.turnId, badId));
    expect(left).toHaveLength(1);
  });
});
