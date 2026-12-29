import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectPgError } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedReturnedRun } from "../../test/skill-run-fixtures.js";
import { DrizzleSkillRunMessageStore } from "./run-messages.js";
import { skillRunMessages } from "./schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleSkillRunMessageStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

async function setup() {
  const { userId, profileId, conversationId } = await seedConversation(tx);
  const { runId } = await seedReturnedRun(tx, { userId, profileId, output: "EUR 1.09" });
  return { runId, conversationId };
}

describe("DrizzleSkillRunMessageStore", () => {
  it("keeps the first message of a run whatever is inserted after it", async () => {
    const { runId, conversationId } = await setup();
    const sending = { status: "sending", conversationId, text: "EUR 1.09" } as const;

    const first = await tx((trx) => store.insert(trx, runId, sending));
    const again = await tx((trx) =>
      store.insert(trx, runId, { status: "skipped", reason: "not_placed" }),
    );

    expect(again).toEqual(first);
    expect(await db.select().from(skillRunMessages)).toHaveLength(1);
  });

  it("settles a message being sent once", async () => {
    const { runId, conversationId } = await setup();
    await tx((trx) =>
      store.insert(trx, runId, { status: "sending", conversationId, text: "EUR 1.09" }),
    );

    expect(
      await tx((trx) => store.settle(trx, runId, { status: "failed", reason: "post_failed" })),
    ).toMatchObject({ kind: "transitioned", row: { runId, status: "failed" } });
    expect(await tx((trx) => store.settle(trx, runId, { status: "sent" }))).toMatchObject({
      kind: "stale",
      row: { status: "failed" },
    });
    expect(await tx((trx) => store.findByRun(trx, runId))).toMatchObject({
      status: "failed",
      reason: "post_failed",
    });
  });

  it("says a run with no message has none to settle", async () => {
    const { runId } = await setup();
    expect(await tx((trx) => store.settle(trx, runId, { status: "sent" }))).toEqual({
      kind: "not_found",
    });
  });

  it("refuses a row whose data doesn't fit its status", async () => {
    const { runId, conversationId } = await setup();
    const placed = { runId, conversationId, text: "EUR 1.09" };

    for (const [row, constraint] of [
      [{ runId, status: "sent" }, "chk_skill_run_messages_placed"],
      [{ ...placed, status: "skipped", reason: "not_placed" }, "chk_skill_run_messages_placed"],
      [{ ...placed, status: "failed" }, "chk_skill_run_messages_reason"],
    ] as const) {
      const refused = await db
        .insert(skillRunMessages)
        .values(row)
        .then(
          () => null,
          (error: unknown) => error,
        );
      expectPgError(refused, "23514", constraint);
    }
  });
});
