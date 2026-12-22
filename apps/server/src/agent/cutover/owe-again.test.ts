import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { buildTurnSettledEvent } from "../../temporal/events.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { handoverWork } from "../../test/handover-work.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { captureLogLines } from "../../test/telegram/harness.js";
import { oweInBatches } from "./owe-again.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleOwedEventStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  vi.restoreAllMocks();
  await truncateAll(db);
});
afterAll(() => close());

const wake = (n: number) => buildTurnSettledEvent({ conversationId: "c", turnId: `t-${n}` });
const FIVE = [1, 2, 3, 4, 5].map(wake);
const ids = async () =>
  (await db.select({ id: owedEvents.eventId }).from(owedEvents).orderBy(owedEvents.id)).map(
    ({ id }) => id,
  );

describe("oweInBatches", () => {
  it("records every event, at most a batch in one transaction", async () => {
    const record = vi.spyOn(store, "record");

    expect(await oweInBatches({ runInTx: tx, owedEvents: store, owedBatch: 2 }, "s", FIVE)).toBe(5);

    expect(record.mock.calls.map(([, events]) => events.length)).toEqual([2, 2, 1]);
    expect(new Set(record.mock.calls.map(([trx]) => trx)).size).toBe(3);
    expect(await ids()).toEqual(FIVE.map(({ id }) => id));
  });

  it("stops at a transaction the fence refuses, and a next pass owes the rest", async () => {
    const moved = new Error("moved");
    let opened = 0;
    const fenced: Transactor = (cb) => {
      opened++;
      return opened === 2 ? Promise.reject(moved) : tx(cb);
    };
    const deps = { owedEvents: store, owedBatch: 2 };

    await expect(oweInBatches({ ...deps, runInTx: fenced }, "s", FIVE)).rejects.toBe(moved);
    expect(await ids()).toEqual(FIVE.slice(0, 2).map(({ id }) => id));

    expect(await oweInBatches({ ...deps, runInTx: tx }, "s", FIVE)).toBe(5);
    expect(await ids()).toHaveLength(5);
  });

  it("leaves a recorded event as it is, whatever its payload, counting out a refused one", async () => {
    const [pending, refused, fresh] = FIVE;
    if (pending === undefined || refused === undefined || fresh === undefined) throw new Error();
    const event = { name: pending.name, data: { ...pending.data, conversationId: "other" } };
    await db.insert(owedEvents).values({ eventId: pending.id, event, status: "pending" });
    await handoverWork(db, tx).unparseableRefusal(refused.id);
    const before = await db.select().from(owedEvents).orderBy(owedEvents.id);
    const lines = captureLogLines();

    const deps = { runInTx: tx, owedEvents: store, owedBatch: 10 };
    expect(await oweInBatches(deps, "s", [pending, refused, fresh])).toBe(2);

    const after = await db.select().from(owedEvents).orderBy(owedEvents.id);
    expect(after.slice(0, 2)).toEqual(before);
    expect(after).toHaveLength(3);
    expect(lines.join("")).toContain(refused.id);
    expect(lines.join("")).not.toContain("planted");
  });
});
