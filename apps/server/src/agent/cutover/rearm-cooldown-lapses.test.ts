import { eq } from "drizzle-orm";
import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { handoverWork } from "../../test/handover-work.js";
import { HANDOVER_ID, handoverAfter } from "../../test/handovers.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { captureLogLines } from "../../test/telegram/harness.js";
import { inboundMessages } from "../../transport/store/schema.js";
import type { CooldownState } from "../store/schema.js";
import { rearmCooldownLapses } from "./rearm-cooldown-lapses.js";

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
  owedBatch: 100,
});
const AFTER = handoverAfter(HANDOVER_ID);
const secondsBefore = (seconds: number) =>
  new Date(AFTER.createdAt.getTime() - seconds * 1000).toISOString();
const DAY_S = 24 * 60 * 60;

const armed = (lastErroredAt: string): CooldownState => ({
  lastErroredAt,
  cooldownSeconds: 60,
  consecutiveFailures: 1,
  writeKey: "turn-failed:w-1",
});

describe("rearmCooldownLapses", () => {
  it.each([
    ["ahead", secondsBefore(1)],
    ["past", secondsBefore(DAY_S - 1)],
  ])("owes the lapse of a cooldown whose deadline is %s, under its write's id", async (_d, at) => {
    const conv = await seedConversation(tx);
    await work.waitingRow(conv);
    await work.writeCooldown(conv, armed(at));

    expect(await rearmCooldownLapses(deps(), AFTER)).toEqual(ok(1));
    expect(await rearmCooldownLapses(deps(), AFTER)).toEqual(ok(1));

    expect(await work.h.owed()).toEqual([
      {
        name: "conversation/cooldown/lapse-armed",
        id: "cooldown-lapse-armed-turn-failed:w-1",
        data: {
          conversationId: conv.conversationId,
          writeKey: "turn-failed:w-1",
          cooldownSeconds: 60,
          maxChecks: 5,
          minRecheckMs: 1_000,
        },
      },
    ]);
  });

  const recent = armed(secondsBefore(60));
  const { writeKey: _key, ...keyless } = recent;
  it.each<[string, CooldownState]>([
    ["of two failures", { ...recent, consecutiveFailures: 2 }],
    ["armed under no write key", keyless],
    ["armed a day before the handover", armed(secondsBefore(DAY_S))],
  ])("owes nothing for a cooldown %s", async (_name, state) => {
    const conv = await seedConversation(tx);
    await work.waitingRow(conv);
    await work.writeCooldown(conv, state);

    expect(await rearmCooldownLapses(deps(), AFTER)).toEqual(ok(0));
    expect(await work.h.owed()).toEqual([]);
  });

  it("owes nothing where no row waits", async () => {
    const conv = await seedConversation(tx);
    const settled = await work.waitingRow(conv);
    await db
      .update(inboundMessages)
      .set({ batchStatus: "legacy" })
      .where(eq(inboundMessages.id, settled));
    await work.writeCooldown(conv, recent);
    expect(await rearmCooldownLapses(deps(), AFTER)).toEqual(ok(0));
  });

  /** The lapse recorded by an earlier build, with caps of its own. */
  async function recordedWithOtherCaps(refused: boolean) {
    const conv = await seedConversation(tx);
    await work.waitingRow(conv);
    await work.writeCooldown(conv, recent);
    await db.insert(owedEvents).values({
      eventId: "cooldown-lapse-armed-turn-failed:w-1",
      event: {
        name: "conversation/cooldown/lapse-armed",
        data: {
          conversationId: conv.conversationId,
          writeKey: "turn-failed:w-1",
          cooldownSeconds: 60,
          maxChecks: 9,
          minRecheckMs: 9,
        },
      },
      ...(refused
        ? { status: "refused", refusalReason: "invalid_event", refusalIssues: "planted" }
        : { status: "pending" }),
    });
  }

  it("keeps the event an earlier build recorded, whatever caps it carries", async () => {
    await recordedWithOtherCaps(false);

    expect(await rearmCooldownLapses(deps(), AFTER)).toEqual(ok(1));
    expect(await work.h.owed()).toMatchObject([{ data: { maxChecks: 9 } }]);
  });

  it("counts out a refused event and logs its id", async () => {
    await recordedWithOtherCaps(true);
    const lines = captureLogLines();

    expect(await rearmCooldownLapses(deps(), AFTER)).toEqual(ok(0));
    expect(lines.join("")).toContain("cooldown-lapse-armed-turn-failed:w-1");
  });
});
