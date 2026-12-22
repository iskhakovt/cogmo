import { err, ok } from "neverthrow";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DefinedEvent, EventPublisher } from "../../inngest/durable.js";
import { buildInboundArrivedEvent } from "../../inngest/events.js";
import { logger } from "../../logger.js";
import { expectDefined } from "../../test/assertions.js";
import { fakeRunInTx } from "../../test/factories.js";
import type { CandidateEvent, Dispatcher } from "../flow/dispatcher.js";
import { PublishRefusedError } from "../publisher.js";
import type { DueRow, OwedEventStore, Refusal } from "../store/index.js";
import { type OwedEventRelay, type RelayBounds, startOwedEventRelay } from "./relay.js";

const BOUNDS: RelayBounds = {
  periodMs: 30_000,
  batchSize: 100,
  passMs: 45_000,
  publishMs: 10_000,
  failedPublishesPerPass: 3,
};

interface FakeRow {
  id: string;
  eventId: string;
  status: "pending" | "refused";
  /** `null` stands for a row the running build can't parse. */
  inboundMessageId: string | null;
  refusal: Refusal | null;
}

/** An in-memory store with the Drizzle store's guards, recording each call. */
function fakeStore(inboundIds: ReadonlyArray<string | null>) {
  const rows: FakeRow[] = inboundIds.map((inboundMessageId, i) => ({
    id: `row-${String(i).padStart(3, "0")}`,
    eventId: `inbound-arrived-${inboundMessageId ?? `bad-${i}`}`,
    status: "pending",
    inboundMessageId,
    refusal: null,
  }));
  const listDue = vi.fn(async (_tx: unknown, args: { afterId: string | null; limit: number }) =>
    rows
      .filter((row) => row.status === "pending")
      .filter((row) => args.afterId === null || row.id > args.afterId)
      .slice(0, args.limit)
      .map((row): DueRow => {
        if (row.inboundMessageId === null) {
          return { kind: "unparseable", id: row.id, eventId: row.eventId, issues: "bad data" };
        }
        const { data, name } = buildInboundArrivedEvent({
          conversationId: "conv-1",
          inboundMessageId: row.inboundMessageId,
        });
        return {
          kind: "parsed",
          row: { id: row.id, eventId: row.eventId, event: { name, data } },
        };
      }),
  );
  const settle = vi.fn(async (_tx: unknown, ids: ReadonlyArray<string>) => {
    const before = rows.length;
    for (const id of ids) {
      const i = rows.findIndex((row) => row.id === id && row.status === "pending");
      if (i >= 0) rows.splice(i, 1);
    }
    return before - rows.length;
  });
  const refuse = vi.fn(async (_tx: unknown, id: string, refusal: Refusal) => {
    const row = rows.find((r) => r.id === id && r.status === "pending");
    if (row === undefined) return { kind: "stale" as const };
    row.status = "refused";
    row.refusal = refusal;
    return { kind: "refused" as const };
  });
  const store: OwedEventStore = {
    record: vi.fn(),
    findRecorded: vi.fn(),
    listDue,
    settle,
    refuse,
    backlog: vi.fn(),
    inspect: vi.fn(),
    retry: vi.fn(),
    discard: vi.fn(),
  };
  const pending = () => rows.filter((r) => r.status === "pending").map((r) => r.eventId);
  const refused = () =>
    rows.filter((r) => r.status === "refused").map((r) => ({ eventId: r.eventId, ...r.refusal }));
  return { store, listDue, settle, refuse, pending, refused };
}

function batchOf(events: Parameters<EventPublisher["send"]>[0]): DefinedEvent[] {
  return Array.isArray(events) ? events : [events];
}

/** A publisher whose `send` runs `decide` on each batch's event ids. */
function fakePublisher(decide: (ids: string[]) => Promise<unknown>) {
  const send = vi.fn((events: Parameters<EventPublisher["send"]>[0]) =>
    decide(batchOf(events).map((event) => event.id ?? "")),
  );
  return { publisher: { send }, send };
}

const NO_TEMPORAL: Pick<Dispatcher, "concerns" | "check"> = {
  concerns: () => false,
  check: vi.fn(),
};

let relay: OwedEventRelay | null = null;

function start(
  store: OwedEventStore,
  publisher: EventPublisher,
  overrides: { dispatcher?: Pick<Dispatcher, "concerns" | "check">; bounds?: Partial<RelayBounds> },
): OwedEventRelay {
  relay = startOwedEventRelay({
    runInTx: fakeRunInTx,
    store,
    publisher,
    dispatcher: overrides.dispatcher ?? NO_TEMPORAL,
    bounds: { ...BOUNDS, ...overrides.bounds },
  });
  return relay;
}

afterEach(async () => {
  await relay?.stop();
  relay = null;
  vi.useRealTimers();
});

describe("a pass", () => {
  it("publishes pending rows as one batch with their ids, then settles them", async () => {
    const { store, settle, pending } = fakeStore(["in-1", "in-2"]);
    const { publisher, send } = fakePublisher(async () => undefined);

    await start(store, publisher, {}).wake();

    expect(send).toHaveBeenCalledTimes(1);
    expect(batchOf(send.mock.calls[0]?.[0] ?? [])).toEqual([
      expect.objectContaining({
        name: "inbound/arrived",
        id: "inbound-arrived-in-1",
        data: { conversationId: "conv-1", inboundMessageId: "in-1" },
      }),
      expect.objectContaining({ id: "inbound-arrived-in-2" }),
    ]);
    expect(settle).toHaveBeenCalledWith(expect.anything(), ["row-000", "row-001"]);
    expect(pending()).toEqual([]);
  });

  it("settles nothing a publish threw on, and ends after three failed single publishes", async () => {
    const { store, settle, pending } = fakeStore(["in-1", "in-2", "in-3", "in-4"]);
    const { publisher, send } = fakePublisher(() => Promise.reject(new Error("engine down")));

    await start(store, publisher, {}).wake();

    expect(settle).not.toHaveBeenCalled();
    expect(pending()).toHaveLength(4);
    // The start's pass: the batch, then three single publishes. The woken one
    // starts after in-3: in-4 alone, a one-row batch that counts as its single
    // publish, then from the oldest up to where it started, ending at three.
    const sizes = send.mock.calls.map(([events]) => batchOf(events).length);
    expect(sizes).toEqual([4, 1, 1, 1, 1, 3, 1, 1]);
  });

  it("refuses a row the publisher refuses and publishes the rest one by one", async () => {
    const { store, refused, pending } = fakeStore(["in-1", "in-2", "in-3"]);
    const { publisher } = fakePublisher(async (ids) => {
      if (ids.includes("inbound-arrived-in-2")) throw new PublishRefusedError("dispatch refused");
    });

    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);

    await start(store, publisher, {}).wake();

    expect(logged).toHaveBeenCalledExactlyOnceWith(
      { eventId: "inbound-arrived-in-2", reason: "invalid_event" },
      "owed events: event refused; it waits for an operator",
    );

    expect(refused()).toEqual([
      {
        eventId: "inbound-arrived-in-2",
        reason: "invalid_event",
        issues: expect.stringContaining("dispatch refused"),
      },
    ]);
    expect(pending()).toEqual([]);
  });

  it("refuses a row the dispatcher's check rejects before publishing, and publishes the rest", async () => {
    const { store, refused, pending } = fakeStore(["in-1", "in-2"]);
    const { publisher, send } = fakePublisher(async () => undefined);
    const dispatcher: Pick<Dispatcher, "concerns" | "check"> = {
      concerns: () => true,
      check: vi.fn(async (events: ReadonlyArray<CandidateEvent>) =>
        events.some((event) => event.id === "inbound-arrived-in-1")
          ? err({ kind: "invalid_event" as const, event: "inbound/arrived", issues: "bad" })
          : ok(undefined),
      ),
    };

    await start(store, publisher, { dispatcher }).wake();

    expect(refused()).toEqual([
      { eventId: "inbound-arrived-in-1", reason: "invalid_event", issues: expect.any(String) },
    ]);
    expect(batchOf(send.mock.calls[0]?.[0] ?? []).map((e) => e.id)).toEqual([
      "inbound-arrived-in-2",
    ]);
    expect(pending()).toEqual([]);
  });

  it("refuses an unparseable row and publishes the rest", async () => {
    const { store, refused, pending } = fakeStore(["in-1", null]);
    const { publisher } = fakePublisher(async () => undefined);

    await start(store, publisher, {}).wake();

    expect(refused()).toEqual([
      { eventId: "inbound-arrived-bad-1", reason: "unparseable", issues: "bad data" },
    ]);
    expect(pending()).toEqual([]);
  });

  it("visits each row at most once, reading each batch past the last id it saw", async () => {
    const { store, listDue, pending } = fakeStore(["stuck", "in-2", "in-3"]);
    const { publisher, send } = fakePublisher(async (ids) => {
      if (ids.includes("inbound-arrived-stuck")) throw new Error("timeout");
    });

    await start(store, publisher, { bounds: { batchSize: 1 } }).wake();

    expect(pending()).toEqual(["inbound-arrived-stuck"]);
    const firstPass = listDue.mock.calls.slice(0, 4).map(([, args]) => args.afterId);
    expect(firstPass).toEqual([null, "row-000", "row-001", "row-002"]);
    // The stuck row: one publish per pass as a one-row batch, two passes ran.
    const stuck = send.mock.calls.filter(([events]) =>
      batchOf(events).some((event) => event.id === "inbound-arrived-stuck"),
    );
    expect(stuck).toHaveLength(2);
  });

  it("starts no batch past its deadline", async () => {
    vi.useFakeTimers();
    const { store, pending } = fakeStore(["in-1", "in-2", "in-3"]);
    const { publisher } = fakePublisher(async () => {
      vi.setSystemTime(Date.now() + 600);
    });

    start(store, publisher, { bounds: { batchSize: 1, passMs: 1_000 } });
    await vi.advanceTimersByTimeAsync(0);

    expect(pending()).toEqual(["inbound-arrived-in-3"]);
  });

  it("checks its deadline before each single publish of a failed batch", async () => {
    vi.useFakeTimers();
    const { store, pending } = fakeStore(["in-1", "in-2", "in-3"]);
    const { publisher } = fakePublisher(async (ids) => {
      if (ids.length > 1) throw new Error("batch refused by a flaky engine");
      vi.setSystemTime(Date.now() + 600);
    });

    start(store, publisher, { bounds: { passMs: 1_000 } });
    await vi.advanceTimersByTimeAsync(0);

    expect(pending()).toEqual(["inbound-arrived-in-3"]);
  });

  it("gives a failed batch one single publish past its deadline, so the next pass starts after that row", async () => {
    vi.useFakeTimers();
    const { store, pending } = fakeStore(["poison", "good"]);
    const { publisher } = fakePublisher(async (ids) => {
      if (ids.length > 1) vi.setSystemTime(Date.now() + 1_500);
      if (ids.includes("inbound-arrived-poison")) throw new Error("timeout");
    });

    const loop = start(store, publisher, { bounds: { passMs: 1_000 } });
    await vi.advanceTimersByTimeAsync(0);
    const woken = loop.wake();
    await vi.advanceTimersByTimeAsync(0);
    await woken;

    expect(pending()).toEqual(["inbound-arrived-poison"]);
  });

  it("starts no batch past its deadline once the pass has published, even after a slow read", async () => {
    vi.useFakeTimers();
    const { store, listDue, pending } = fakeStore(["in-1", "in-2"]);
    const read = listDue.getMockImplementation();
    listDue.mockImplementation(async (tx, args) => {
      if (args.afterId !== null) vi.setSystemTime(Date.now() + 1_500);
      return expectDefined(read, "listDue")(tx, args);
    });
    const { publisher, send } = fakePublisher(async () => undefined);

    start(store, publisher, { bounds: { batchSize: 1, passMs: 1_000 } });
    await vi.advanceTimersByTimeAsync(0);

    expect(send).toHaveBeenCalledTimes(1);
    expect(pending()).toEqual(["inbound-arrived-in-2"]);
  });

  it("publishes once in a pass whose first read outlasts its deadline", async () => {
    vi.useFakeTimers();
    const { store, listDue, pending } = fakeStore(["in-1", "in-2"]);
    const read = listDue.getMockImplementation();
    listDue.mockImplementation(async (tx, args) => {
      vi.setSystemTime(Date.now() + 1_500);
      return expectDefined(read, "listDue")(tx, args);
    });
    const { publisher } = fakePublisher(async () => undefined);

    start(store, publisher, { bounds: { batchSize: 1, passMs: 1_000 } });
    await vi.advanceTimersByTimeAsync(0);

    expect(pending()).toEqual(["inbound-arrived-in-2"]);
  });

  it("counts a failed one-row batch as that row's failure, without publishing it again", async () => {
    const { store, pending } = fakeStore(["in-1"]);
    const { publisher, send } = fakePublisher(() => Promise.reject(new Error("engine down")));

    await start(store, publisher, {}).wake();

    // The start's pass and the woken one, one publish each.
    expect(send).toHaveBeenCalledTimes(2);
    expect(pending()).toEqual(["inbound-arrived-in-1"]);
  });

  it("leaves a row whose publish passes its deadline pending", async () => {
    vi.useFakeTimers();
    const { store, settle, pending } = fakeStore(["in-1"]);
    const { publisher } = fakePublisher(() => new Promise(() => {}));

    start(store, publisher, {});
    await vi.advanceTimersByTimeAsync(BOUNDS.publishMs * 2);

    expect(settle).not.toHaveBeenCalled();
    expect(pending()).toEqual(["inbound-arrived-in-1"]);
  });

  it("logs a failed refusal write and publishes the rest of the batch", async () => {
    const { store, refuse, pending } = fakeStore([null, "in-2"]);
    refuse.mockRejectedValue(new Error("connection reset"));
    const { publisher } = fakePublisher(async () => undefined);

    await expect(start(store, publisher, {}).wake()).resolves.toBeUndefined();

    expect(pending()).toEqual(["inbound-arrived-bad-0"]);
  });

  it("logs a failed settle and leaves the row pending without throwing", async () => {
    const { store, settle, pending } = fakeStore(["in-1"]);
    settle.mockRejectedValue(new Error("connection reset"));
    const { publisher } = fakePublisher(async () => undefined);

    await expect(start(store, publisher, {}).wake()).resolves.toBeUndefined();

    expect(pending()).toEqual(["inbound-arrived-in-1"]);
  });
});

describe("the loop", () => {
  it("continues the next pass after the rows a pass ended on, so failing rows block none behind them", async () => {
    const { store, pending } = fakeStore(["poison-1", "poison-2", "poison-3", "good"]);
    const { publisher } = fakePublisher(async (ids) => {
      if (ids.some((id) => id.includes("poison"))) throw new Error("timeout");
    });
    const loop = start(store, publisher, {});

    // The start's pass, then one more.
    await loop.wake();

    expect(pending()).toEqual([
      "inbound-arrived-poison-1",
      "inbound-arrived-poison-2",
      "inbound-arrived-poison-3",
    ]);
  });

  it("queues one pass for every wake during a pass", async () => {
    const { store, listDue } = fakeStore([]);
    const gate = Promise.withResolvers<void>();
    listDue.mockImplementationOnce(async () => {
      await gate.promise;
      return [];
    });
    const loop = start(store, fakePublisher(async () => undefined).publisher, {});

    const first = loop.wake();
    const second = loop.wake();
    expect(second).toBe(first);
    gate.resolve();
    await first;

    // The start's pass, then the one queued pass.
    expect(listDue).toHaveBeenCalledTimes(2);
  });

  it("logs a pass that throws and runs the next one", async () => {
    const { store, pending } = fakeStore(["in-1"]);
    const dispatcher: Pick<Dispatcher, "concerns" | "check"> = {
      concerns: () => true,
      check: vi
        .fn<Dispatcher["check"]>()
        .mockRejectedValueOnce(new Error("dispatcher bug"))
        .mockResolvedValue(ok(undefined)),
    };
    const loop = start(store, fakePublisher(async () => undefined).publisher, { dispatcher });

    // The start's pass throws; the woken one publishes.
    await expect(loop.wake()).resolves.toBeUndefined();

    expect(dispatcher.check).toHaveBeenCalledTimes(2);
    expect(pending()).toEqual([]);
  });

  it("runs a pass every period", async () => {
    vi.useFakeTimers();
    const { store, listDue } = fakeStore([]);
    start(store, fakePublisher(async () => undefined).publisher, {});
    await vi.advanceTimersByTimeAsync(0);
    expect(listDue).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(BOUNDS.periodMs);

    expect(listDue).toHaveBeenCalledTimes(2);
  });

  it("keeps its timer after a store read throws", async () => {
    vi.useFakeTimers();
    const { store, listDue, pending } = fakeStore(["in-1"]);
    listDue.mockRejectedValueOnce(new Error("database down"));
    start(store, fakePublisher(async () => undefined).publisher, {});
    await vi.advanceTimersByTimeAsync(0);
    expect(pending()).toEqual(["inbound-arrived-in-1"]);

    await vi.advanceTimersByTimeAsync(BOUNDS.periodMs);

    expect(pending()).toEqual([]);
  });

  it("waits for a stuck pass in the first stop() only; a second returns at once", async () => {
    vi.useFakeTimers();
    const { store, listDue } = fakeStore([]);
    listDue.mockImplementation(() => new Promise(() => {}));
    const loop = start(store, fakePublisher(async () => undefined).publisher, {});
    await vi.advanceTimersByTimeAsync(0);

    let first = false;
    void loop.stop().then(() => {
      first = true;
    });
    let second = false;
    void loop.stop().then(() => {
      second = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    // The pass never ends, so the teardown's stop() would wait on it.
    relay = null;

    expect(first).toBe(false);
    expect(second).toBe(true);
  });

  it("stop() awaits the pass in flight, which publishes nothing after its current publish", async () => {
    vi.useFakeTimers();
    const { store, listDue, pending } = fakeStore(["in-1", "in-2"]);
    const gate = Promise.withResolvers<void>();
    const { publisher, send } = fakePublisher(async () => {
      await gate.promise;
      throw new Error("engine down");
    });
    const loop = start(store, publisher, {});
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopping = loop.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    gate.resolve();
    await stopping;

    // The failed batch would fall back to single publishes; a stopped pass makes none.
    expect(send).toHaveBeenCalledTimes(1);
    expect(pending()).toEqual(["inbound-arrived-in-1", "inbound-arrived-in-2"]);
    await loop.wake();
    await vi.advanceTimersByTimeAsync(BOUNDS.periodMs * 2);
    expect(listDue).toHaveBeenCalledTimes(1);
  });
});
