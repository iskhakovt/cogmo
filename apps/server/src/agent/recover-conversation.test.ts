import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../db/index.js";
import { seedConversation } from "../test/agent-store-fixtures.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { createRecoverConversationActivities } from "./recover-conversation.js";
import { DrizzleAgentStore } from "./store/index.js";
import { conversations } from "./store/schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const agentStore = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

function write(conversationId: string, runId: string, errorClass: string) {
  const { writeConversationCooldown } = createRecoverConversationActivities({
    runInTx: tx,
    agentStore,
    attemptDeadline: () => Date.now() + 60_000,
  });
  return writeConversationCooldown({
    conversationId,
    runId,
    writeKey: `errored-${runId}`,
    errorClass,
  });
}

describe("writeConversationCooldown", () => {
  it("returns conversation_not_found as an outcome the workflow branches on", async () => {
    expect(await write(crypto.randomUUID(), "run-1", "NonRetriableError")).toEqual({
      ok: false,
      error: { kind: "conversation_not_found" },
    });
  });

  it("arms a streak's first cooldown at 60 s and classes the failure", async () => {
    const { conversationId } = await seedConversation(tx);

    const written = await write(conversationId, "run-1", "NonRetriableError");

    expect(written).toMatchObject({
      ok: true,
      value: {
        kind: "armed",
        failedTurn: false,
        causeClass: "B",
        state: { cooldownSeconds: 60, consecutiveFailures: 1, writeKey: "errored-run-1" },
      },
    });
  });

  it("doubles the cooldown for the next failure of the streak", async () => {
    const { conversationId } = await seedConversation(tx);
    await write(conversationId, "run-1", "NonRetriableError");

    const written = await write(conversationId, "run-2", "WorkerDeath");

    expect(written).toMatchObject({
      ok: true,
      value: {
        kind: "armed",
        causeClass: "A",
        state: { cooldownSeconds: 120, consecutiveFailures: 2 },
      },
    });
  });

  it("replays a committed write with its recorded epoch and count", async () => {
    const { conversationId } = await seedConversation(tx);
    const first = await write(conversationId, "run-1", "TypeError");

    const replayed = await write(conversationId, "run-1", "TypeError");

    expect(replayed).toEqual(first);
    expect(replayed).toMatchObject({ value: { causeClass: "bug" } });
  });

  it("fails a write past its attempt's fence as a retryable attempt_expired", async () => {
    const { conversationId } = await seedConversation(tx);
    const { writeConversationCooldown } = createRecoverConversationActivities({
      runInTx: tx,
      agentStore,
      attemptDeadline: () => Date.now() - 1,
    });

    await expect(
      writeConversationCooldown({
        conversationId,
        runId: "run-1",
        writeKey: "errored-run-1",
        errorClass: "NonRetriableError",
      }),
    ).rejects.toMatchObject({ type: "attempt_expired", nonRetryable: false });
    const [row] = await db
      .select({ cooldownState: conversations.cooldownState })
      .from(conversations)
      .where(eq(conversations.id, conversationId));
    expect(row?.cooldownState).toBeNull();
  });
});
