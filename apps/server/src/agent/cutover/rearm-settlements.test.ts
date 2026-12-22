import { eq } from "drizzle-orm";
import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { handoverWork } from "../../test/handover-work.js";
import { HANDOVER_ID, handoverAfter, rebuildAt } from "../../test/handovers.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { captureLogLines } from "../../test/telegram/harness.js";
import { turns } from "../store/schema.js";
import { failTurn } from "../turn/fail-turn.js";
import { rearmSettlements } from "./rearm-settlements.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let work: ReturnType<typeof handoverWork>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  work = handoverWork(db, tx);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await truncateAll(db);
});
afterAll(() => close());

const deps = () => ({
  runInTx: tx,
  agentStore: work.agentStore,
  owedEvents: work.h.deps.owedEvents,
});
const AFTER = handoverAfter(HANDOVER_ID);

/** A failed turn whose settlement wake reads `wake`, its event published and gone. */
async function settled(wake: "owed" | "redriven" | "consumed") {
  const conv = await seedConversation(tx);
  const { turnId, executionKey } = await work.heldTurn(conv);
  const { conversationId } = conv;
  await failTurn(work.h.deps, {
    conversationId,
    executionKey,
    kind: "terminated",
    writeKey: "w-1",
  });
  await db.update(turns).set({ settlementWake: wake }).where(eq(turns.id, turnId));
  await db.delete(owedEvents);
  return { turnId, conversationId };
}

describe("rearmSettlements", () => {
  it.each(["owed", "redriven"] as const)(
    "owes a turn's %s wake again, leaving its status",
    async (wake) => {
      const { turnId, conversationId } = await settled(wake);

      expect(await rearmSettlements(deps(), AFTER)).toEqual(ok(1));
      expect(await rearmSettlements(deps(), AFTER)).toEqual(ok(1));

      expect(await work.h.owed()).toEqual([
        {
          name: "inbound/ready",
          id: `turn-settled-${turnId}`,
          data: { conversationId, triggerInboundId: null, origin: "settlement", turnId },
        },
      ]);
      expect((await work.readTurn(turnId)).settlementWake).toBe(wake);
    },
  );

  it("owes nothing for a consumed wake, or for a turn since the handover", async () => {
    await settled("consumed");
    expect(await rearmSettlements(deps(), AFTER)).toEqual(ok(0));
    await truncateAll(db);
    await settled("owed");
    expect(await rearmSettlements(deps(), rebuildAt(new Date(0)))).toEqual(ok(0));
    expect(await work.h.owed()).toEqual([]);
  });

  it("counts out a refused event and logs its id for the operator", async () => {
    const { turnId } = await settled("owed");
    await rearmSettlements(deps(), AFTER);
    await db
      .update(owedEvents)
      .set({ status: "refused", refusalReason: "invalid_event", refusalIssues: "planted" });
    const lines = captureLogLines();

    expect(await rearmSettlements(deps(), AFTER)).toEqual(ok(0));

    expect(lines.join("")).toContain(`turn-settled-${turnId}`);
    expect(lines.join("")).not.toContain("planted");
  });
});
