import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { admitScheduledTurn } from "../../test/turn-preparation.js";
import { DrizzleAgentStore } from "../store/index.js";
import { turns } from "../store/schema.js";
import { loadTurnFlags } from "./load-turn-flags.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

describe("loadTurnFlags", () => {
  it("reads the turn's status and its pause generation", async () => {
    const { conversationId } = await seedConversation(tx);
    const turnId = await admitScheduledTurn(db, tx, conversationId, "question");
    const deps = { runInTx: tx, agentStore: store };

    expect(await loadTurnFlags(deps, { turnId })).toEqual({ status: "open", generation: 0 });

    await db.update(turns).set({ pauses: 3 }).where(eq(turns.id, turnId));
    await tx(async (trx) => {
      const turn = expectDefined(await store.getTurn(trx, turnId), "turn");
      const locked = expectDefined(
        await store.lockConversationForTurn(trx, conversationId),
        "lock",
      );
      await store.failTurn(trx, locked, turn.executionKey, "internal");
    });
    expect(await loadTurnFlags(deps, { turnId })).toEqual({ status: "failed", generation: 3 });
  });

  it("throws for a turn that doesn't exist", async () => {
    await expect(
      loadTurnFlags({ runInTx: tx, agentStore: store }, { turnId: crypto.randomUUID() }),
    ).rejects.toThrow("no turn");
  });
});
