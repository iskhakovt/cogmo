import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { BootstrapLock } from "../../db/bootstrap-lock.js";
import type { Database, Transactor } from "../../db/index.js";
import type { Dispatcher } from "../../temporal/flow/dispatcher.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { fakeRunInTx } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { type CutoverStore, DrizzleAgentStore } from "../store/index.js";
import { messages, orchestrationCutovers } from "../store/schema.js";
import { rearmIdleTimers } from "./rearm-idle-timers.js";
import { type CutoverBounds, type RearmStep, runCutover } from "./run-cutover.js";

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

/** The bootstrap lock's contract: holders run one at a time, in arrival order. */
function serialLock(): BootstrapLock {
  const queue = { tail: Promise.resolve() };
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.tail.then(fn);
    queue.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

function step(name: string, count: number) {
  const rearm = vi.fn(async (_bounds: CutoverBounds) => ok(count));
  return { name, rearm } satisfies RearmStep;
}

async function cutoverRows() {
  return db.select().from(orchestrationCutovers);
}

describe("runCutover", () => {
  it("on a fresh database inserts the row, runs each step with no stop, and moves the row to done", async () => {
    const first = step("first", 0);
    const second = step("second", 0);

    const outcome = await runCutover(
      { bootstrapLock: serialLock(), runInTx: tx, store },
      { steps: [first, second] },
    );

    expect(outcome).toEqual(
      ok({
        kind: "rearmed",
        rearmed: [
          { step: "first", count: 0 },
          { step: "second", count: 0 },
        ],
      }),
    );
    const [row] = await cutoverRows();
    const cutover = expectDefined(row, "cutover row");
    expect(cutover.status).toBe("done");
    expect(first.rearm).toHaveBeenCalledWith({ stop: null, cutoverAt: cutover.createdAt });
    expect(second.rearm).toHaveBeenCalledWith({ stop: null, cutoverAt: cutover.createdAt });
  });

  it("hands the steps the newest message before the row as the stop", async () => {
    const { conversationId, stamp } = await seedConversation(tx);
    const stop = new Date(Date.now() - 60_000);
    await db.insert(messages).values({
      conversationId,
      role: "assistant",
      content: "reply",
      lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
      outputTokens: 1,
      createdAt: stop,
      ...stamp,
    });
    const only = step("only", 1);

    await runCutover({ bootstrapLock: serialLock(), runInTx: tx, store }, { steps: [only] });

    const [row] = await cutoverRows();
    expect(only.rearm).toHaveBeenCalledWith({
      stop,
      cutoverAt: expectDefined(row, "cutover row").createdAt,
    });
  });

  it("re-arms nothing on a boot that reads done", async () => {
    const lock = serialLock();
    await runCutover({ bootstrapLock: lock, runInTx: tx, store }, { steps: [step("first", 0)] });
    const again = step("first", 0);

    const outcome = await runCutover(
      { bootstrapLock: lock, runInTx: tx, store },
      { steps: [again] },
    );

    expect(outcome).toEqual(ok({ kind: "already_done" }));
    expect(again.rearm).not.toHaveBeenCalled();
    expect(await cutoverRows()).toHaveLength(1);
  });

  it("re-arms once across two concurrent boots: the second waits on the lock and reads done", async () => {
    const lock = serialLock();
    const shared = step("shared", 3);

    const outcomes = await Promise.all([
      runCutover({ bootstrapLock: lock, runInTx: tx, store }, { steps: [shared] }),
      runCutover({ bootstrapLock: lock, runInTx: tx, store }, { steps: [shared] }),
    ]);

    expect(shared.rearm).toHaveBeenCalledTimes(1);
    expect(outcomes).toEqual([
      ok({ kind: "rearmed", rearmed: [{ step: "shared", count: 3 }] }),
      ok({ kind: "already_done" }),
    ]);
  });

  it("leaves the row rearming when a step throws, and the next boot re-arms again", async () => {
    const lock = serialLock();
    const failing = {
      name: "flaky",
      rearm: vi.fn(async (_bounds: CutoverBounds) => {
        throw new Error("temporal unreachable");
      }),
    } satisfies RearmStep;

    await expect(
      runCutover({ bootstrapLock: lock, runInTx: tx, store }, { steps: [failing] }),
    ).rejects.toThrow("temporal unreachable");
    expect((await cutoverRows()).map((row) => row.status)).toEqual(["rearming"]);

    const retry = step("flaky", 2);
    const outcome = await runCutover(
      { bootstrapLock: lock, runInTx: tx, store },
      { steps: [retry] },
    );

    expect(outcome).toEqual(ok({ kind: "rearmed", rearmed: [{ step: "flaky", count: 2 }] }));
    expect((await cutoverRows()).map((row) => row.status)).toEqual(["done"]);
  });

  it("returns a refused re-arm, runs no later step and leaves the row rearming", async () => {
    const error = { kind: "missing_id" as const, event: "response/ready" };
    const refused = {
      name: "refused",
      rearm: vi.fn(async (_bounds: CutoverBounds) => err(error)),
    } satisfies RearmStep;
    const later = step("later", 0);

    const outcome = await runCutover(
      { bootstrapLock: serialLock(), runInTx: tx, store },
      { steps: [refused, later] },
    );

    expect(outcome).toEqual(err({ kind: "rearm_refused", step: "refused", error }));
    expect(later.rearm).not.toHaveBeenCalled();
    expect((await cutoverRows()).map((row) => row.status)).toEqual(["rearming"]);
  });

  it("throws when the row left rearming under the lock", async () => {
    const stale = mock<CutoverStore>();
    stale.insertOrReadCutover.mockResolvedValue({
      id: "cutover-1",
      status: "rearming",
      createdAt: new Date("2026-12-08T12:00:00Z"),
    });
    stale.findCutoverStop.mockResolvedValue(null);
    stale.completeCutover.mockResolvedValue({ kind: "stale", status: "done" });

    await expect(
      runCutover(
        { bootstrapLock: serialLock(), runInTx: fakeRunInTx, store: stale },
        { steps: [step("only", 0)] },
      ),
    ).rejects.toThrow("the cutover row moved to 'done' under the bootstrap lock");
  });

  describe("with the idle-timer re-arm", () => {
    const IDLE_TIMEOUT_MS = 60 * 60 * 1000;

    it("re-arms each conversation's reply younger than the idle timeout at the stop, the bound exclusive, and lands once on a rerun", async () => {
      const seeded = await seedConversation(tx);
      const conversation = async () =>
        (
          await tx((trx) =>
            store.createConversation(trx, {
              userId: seeded.userId,
              profileId: seeded.profileId,
              isPrivate: true,
            }),
          )
        ).id;
      const stop = new Date(Date.now() - 60_000);
      const atBound = new Date(stop.getTime() - IDLE_TIMEOUT_MS);
      const replies = [
        {
          conversationId: seeded.conversationId,
          id: "019d0000-0000-7000-8000-0000000000e1",
          at: stop,
        },
        {
          conversationId: await conversation(),
          id: "019d0000-0000-7000-8000-0000000000e2",
          at: atBound,
        },
        {
          conversationId: await conversation(),
          id: "019d0000-0000-7000-8000-0000000000e3",
          at: new Date(atBound.getTime() + 1),
        },
      ];
      for (const reply of replies) {
        await db.insert(messages).values({
          id: reply.id,
          conversationId: reply.conversationId,
          role: "assistant",
          content: "reply",
          lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
          outputTokens: 1,
          createdAt: reply.at,
          ...seeded.stamp,
        });
      }
      const dispatcher = mock<Pick<Dispatcher, "emit">>();
      dispatcher.emit.mockResolvedValue(ok(undefined));
      const idle: RearmStep = {
        name: "idle-timer",
        rearm: (bounds) =>
          rearmIdleTimers(
            { runInTx: tx, agentStore: store, dispatcher, idleTimeoutMs: IDLE_TIMEOUT_MS },
            bounds,
          ),
      };

      // A boot whose move to `done` never committed, then the next boot.
      await runCutover({ bootstrapLock: serialLock(), runInTx: tx, store }, { steps: [idle] });
      await db.update(orchestrationCutovers).set({ status: "rearming" });
      await runCutover({ bootstrapLock: serialLock(), runInTx: tx, store }, { steps: [idle] });

      const ids = dispatcher.emit.mock.calls.map(([events]) => events.map((event) => event.id));
      const once = [
        ["response-ready-019d0000-0000-7000-8000-0000000000e1"],
        ["response-ready-019d0000-0000-7000-8000-0000000000e3"],
      ];
      expect(ids).toEqual([...once, ...once]);
    });
  });
});
