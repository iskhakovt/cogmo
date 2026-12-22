import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { handoverWork } from "../../test/handover-work.js";
import { HANDOVER_ID, handoverAfter, rebuildAt } from "../../test/handovers.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { J } from "../../test/stage-runs.js";
import { failTurn } from "../turn/fail-turn.js";
import { abandonHeldTurns } from "./abandon-held-turns.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let work: ReturnType<typeof handoverWork>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  work = handoverWork(db, tx);
});
afterEach(() => truncateAll(db));
afterAll(() => close());

const deps = () => ({
  runInTx: tx,
  agentStore: work.agentStore,
  failTurn: (args: Parameters<typeof failTurn>[1]) => failTurn(work.h.deps, args),
});
const AFTER = handoverAfter(HANDOVER_ID);

describe("abandonHeldTurns", () => {
  it("abandons an open, a paused and an interrupted-to-be chat turn, arming no cooldown", async () => {
    const conv = await seedConversation(tx);
    const open = await work.heldTurn(conv);
    const pausedIn = await work.sibling(conv);
    const paused = await work.heldTurn(pausedIn);
    await work.underLock(pausedIn, (trx, locked) =>
      work.agentStore.pauseTurn(trx, locked, paused.turnId, {
        generation: 1,
        reason: "provider_unavailable",
      }),
    );
    const askedIn = await work.sibling(conv);
    const asked = await work.heldTurn(askedIn);
    await work.underLock(askedIn, (trx, locked) =>
      work.agentStore.requestInterrupt(trx, locked, asked.turnId, "inbound-ready-1"),
    );
    expect([
      (await work.readTurn(paused.turnId)).status,
      (await work.readTurn(asked.turnId)).interruptWakeId,
    ]).toEqual(["paused", "inbound-ready-1"]);

    expect(await abandonHeldTurns(deps(), AFTER)).toEqual(ok(3));

    for (const { turnId } of [open, paused, asked]) {
      expect(await work.readTurn(turnId)).toMatchObject({
        status: "failed",
        failureKind: "abandoned",
        settlementWake: "owed",
      });
    }
    expect((await work.h.owed()).map(({ id }) => id)).toEqual(
      [open, paused, asked].map(({ turnId }) => `turn-settled-${turnId}`),
    );
    expect(await work.readCooldown(conv)).toBeNull();
    expect(
      await tx((trx) => work.agentStore.listPendingInbound(trx, conv.conversationId)),
    ).toHaveLength(2);
  });

  it("abandons none on a second pass", async () => {
    await work.heldTurn(await seedConversation(tx));
    await abandonHeldTurns(deps(), AFTER);
    const before = await work.h.rows();

    expect(await abandonHeldTurns(deps(), AFTER)).toEqual(ok(0));
    expect(await work.h.rows()).toEqual(before);
  });

  it("leaves a stage's held turn, and a turn admitted since the handover", async () => {
    const run = await work.h.seedRun();
    await work.h.openTurnOf(run, J);
    expect(await abandonHeldTurns(deps(), AFTER)).toEqual(ok(0));
    await truncateAll(db);

    const { turnId } = await work.heldTurn(await seedConversation(tx));
    expect(await abandonHeldTurns(deps(), rebuildAt(new Date(0)))).toEqual(ok(0));
    expect((await work.readTurn(turnId)).status).toBe("open");
  });
});
