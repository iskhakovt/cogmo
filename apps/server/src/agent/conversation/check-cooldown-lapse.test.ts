import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { assertKind } from "../../test/assertions.js";
import { fakeRunInTx } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleAgentStore } from "../store/index.js";
import type { CooldownState } from "../store/schema.js";
import { type CheckCooldownLapseDeps, checkCooldownLapse } from "./check-cooldown-lapse.js";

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

/** A conversation whose cooldown was armed `agoMs` before now, for `cooldownSeconds`. */
async function armed(agoMs: number, cooldownSeconds = 60) {
  const { conversationId } = await seedConversation(tx);
  const state: CooldownState = {
    lastErroredAt: new Date(Date.now() - agoMs).toISOString(),
    cooldownSeconds,
    consecutiveFailures: 1,
    writeKey: "errored-run-1",
  };
  await tx((trx) => agentStore.writeCooldownState(trx, conversationId, state));
  return { conversationId, writeKey: "errored-run-1", epoch: state.lastErroredAt };
}

function check(conversationId: string, writeKey: string) {
  return checkCooldownLapse(
    { runInTx: tx, conversationStore: agentStore },
    { conversationId, writeKey },
  );
}

describe("checkCooldownLapse", () => {
  it("waits out an open epoch for its remainder on the database's clock, not the process's", async () => {
    // The database's clock reads 10 s into a 60 s cooldown armed in 2020; the
    // process clock reads it long lapsed.
    const epoch = "2020-01-01T00:00:00.000Z";
    const conversationStore = mock<CheckCooldownLapseDeps["conversationStore"]>();
    conversationStore.readCooldownAt.mockResolvedValue({
      cooldownState: {
        lastErroredAt: epoch,
        cooldownSeconds: 60,
        consecutiveFailures: 1,
        writeKey: "errored-run-1",
      },
      now: new Date("2020-01-01T00:00:10.000Z"),
    });

    const lapse = await checkCooldownLapse(
      { runInTx: fakeRunInTx, conversationStore },
      { conversationId: "conv-1", writeKey: "errored-run-1" },
    );

    expect(lapse).toEqual({ kind: "wait", remainingMs: 50_000 });
  });

  it("waits out an open epoch armed against the database's clock", async () => {
    const { conversationId, writeKey } = await armed(10_000);

    const lapse = await check(conversationId, writeKey);

    assertKind(lapse, "wait");
    expect(lapse.remainingMs).toBeGreaterThan(40_000);
    expect(lapse.remainingMs).toBeLessThanOrEqual(50_000);
  });

  it("reads an elapsed epoch as lapsed", async () => {
    const { conversationId, writeKey } = await armed(61_000);

    expect(await check(conversationId, writeKey)).toEqual({ kind: "lapsed" });
  });

  it("reads a cleared cooldown as lapsed", async () => {
    const { conversationId, writeKey } = await armed(10_000);
    await tx((trx) => agentStore.clearCooldown(trx, conversationId));

    expect(await check(conversationId, writeKey)).toEqual({ kind: "lapsed" });
  });

  it("reads another write's epoch as superseded, open or not", async () => {
    const { conversationId } = await armed(10_000);

    expect(await check(conversationId, "errored-run-0")).toEqual({ kind: "superseded" });
  });

  it("knows its epoch by the arming write, not by a timestamp another epoch can share", async () => {
    const { conversationId, epoch } = await armed(61_000);
    await tx((trx) =>
      agentStore.writeCooldownState(trx, conversationId, {
        lastErroredAt: epoch,
        cooldownSeconds: 60,
        consecutiveFailures: 1,
        writeKey: "errored-run-2",
      }),
    );

    expect(await check(conversationId, "errored-run-1")).toEqual({ kind: "superseded" });
    expect(await check(conversationId, "errored-run-2")).toEqual({ kind: "lapsed" });
  });

  it("reads a missing conversation as superseded", async () => {
    expect(await check(crypto.randomUUID(), "errored-run-1")).toEqual({
      kind: "superseded",
    });
  });
});
