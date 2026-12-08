import { InngestTestEngine } from "@inngest/test";
import type { EventPayload } from "inngest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../db/index.js";
import { inngest } from "../inngest/client.js";
import type { EventPublisher } from "../inngest/durable.js";
import { debounceWaitMs } from "../metrics.js";
import { expectDefined } from "../test/assertions.js";
import { spyOnInngestSend } from "../test/factories.js";
import { inngestDurationToMs } from "../test/inngest-duration.js";
import type { TransportStore } from "../transport/store/index.js";
import { createDebounceFunctions } from "./debounce.js";

/**
 * What the functions emit through. A test that drives the engine also spies on
 * the client's own send, to prove no emit bypasses the publisher. `clearMocks`
 * empties its calls before each test.
 */
const publisher = mock<EventPublisher>();

/** Deps whose conversation has no inbound newer than any event's. */
const noNewerInbound = {
  runInTx: ((cb) => cb({ __mockTx: true } as never)) satisfies Transactor,
  transportStore: { getNewestInboundId: async () => null },
  publisher,
};

const baseEvent = {
  data: { conversationId: "conv-1", inboundMessageId: "inbound-1" },
};

interface DebounceInternalOpts {
  debounce?: { period?: string; timeout?: string; key?: string };
}
function debounceOpts(
  fn: { opts?: DebounceInternalOpts; options?: DebounceInternalOpts } | undefined,
): DebounceInternalOpts | undefined {
  return fn?.opts ?? fn?.options;
}

describe("createDebounceFunctions — path selection", () => {
  it("native path returns one function (router only)", () => {
    const fns = createDebounceFunctions(
      {
        idleTimeoutMs: 3000,
        maxWaitMs: 30000,
        resumePolicy: "debounce",
      },
      noNewerInbound,
    );
    expect(fns).toHaveLength(1);
  });

  it("legacy path returns three functions (router + idle + maxwait)", () => {
    const fns = createDebounceFunctions(
      {
        idleTimeoutMs: 500, // sub-second forces legacy
        maxWaitMs: 5000,
        resumePolicy: "debounce",
      },
      noNewerInbound,
    );
    expect(fns).toHaveLength(3);
  });

  it("native path qualifies when idle >= 1s and maxwait is 0 (idle-only)", () => {
    const fns = createDebounceFunctions(
      {
        idleTimeoutMs: 3000,
        maxWaitMs: 0,
        resumePolicy: "debounce",
      },
      noNewerInbound,
    );
    expect(fns).toHaveLength(1);
  });
});

describe("native fast-path eligibility (boundaries)", () => {
  it("idle exactly at 1000ms qualifies for native (>=1s threshold)", () => {
    const fns = createDebounceFunctions(
      {
        idleTimeoutMs: 1000,
        maxWaitMs: 30000,
        resumePolicy: "debounce",
      },
      noNewerInbound,
    );
    expect(fns).toHaveLength(1);
  });

  it("idle at 999ms falls back to legacy (sub-second)", () => {
    const fns = createDebounceFunctions(
      {
        idleTimeoutMs: 999,
        maxWaitMs: 30000,
        resumePolicy: "debounce",
      },
      noNewerInbound,
    );
    expect(fns).toHaveLength(3);
  });

  it("maxwait between 1ms and 999ms forces legacy (sub-second timeout)", () => {
    // Inngest native debounce timeout shares the 1s minimum with period.
    // A non-zero sub-second maxwait can't be expressed natively, so the
    // whole config falls back to legacy.
    const fns = createDebounceFunctions(
      {
        idleTimeoutMs: 3000,
        maxWaitMs: 500,
        resumePolicy: "debounce",
      },
      noNewerInbound,
    );
    expect(fns).toHaveLength(3);
  });

  it("idle=0 always forces legacy regardless of maxwait", () => {
    // idle=0 means "no idle reset" — native debounce can't express this
    // because period is required. Pure-throttle (maxwait-only) stays legacy.
    const fns = createDebounceFunctions(
      {
        idleTimeoutMs: 0,
        maxWaitMs: 30000,
        resumePolicy: "debounce",
      },
      noNewerInbound,
    );
    expect(fns).toHaveLength(3);
  });
});

describe("native router — config shape", () => {
  it("carries Inngest native debounce config keyed on conversationId", () => {
    const [router] = createDebounceFunctions(
      {
        idleTimeoutMs: 3000,
        maxWaitMs: 30000,
        resumePolicy: "debounce",
      },
      noNewerInbound,
    );
    expect(debounceOpts(router)?.debounce).toEqual({
      period: "3s",
      timeout: "30s",
      key: "event.data.conversationId",
    });
  });

  it("omits timeout when maxWaitMs is 0", () => {
    const [router] = createDebounceFunctions(
      {
        idleTimeoutMs: 3000,
        maxWaitMs: 0,
        resumePolicy: "debounce",
      },
      noNewerInbound,
    );
    const debounce = debounceOpts(router)?.debounce;
    expect(debounce?.timeout).toBeUndefined();
    expect(debounce?.period).toBe("3s");
  });

  it("floors fractional seconds — 3500ms idle becomes 3s period", () => {
    const [router] = createDebounceFunctions(
      {
        idleTimeoutMs: 3500,
        maxWaitMs: 30000,
        resumePolicy: "debounce",
      },
      noNewerInbound,
    );
    expect(debounceOpts(router)?.debounce?.period).toBe("3s");
  });
});

describe("native router — handler behavior", () => {
  it("records one kind=native debounceWaitMs sample per fire, the trigger event's age", async () => {
    // Driven through the engine, which re-invokes the body at every step
    // boundary as the executor does.
    const recordSpy = vi.spyOn(debounceWaitMs, "record");
    const sendSpy = spyOnInngestSend(inngest).mockResolvedValue({ ids: ["fake"] });
    try {
      const [router] = createDebounceFunctions(
        {
          idleTimeoutMs: 3000,
          maxWaitMs: 30000,
          resumePolicy: "debounce",
        },
        noNewerInbound,
      );
      const { result } = await new InngestTestEngine({
        function: expectDefined(router, "router"),
        events: [{ name: "inbound/arrived", data: baseEvent.data, ts: Date.now() - 2500 }],
      }).execute();

      expect(result).toEqual({ mode: "native", triggerInboundId: "inbound-1" });
      expect(publisher.send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "inbound/ready" }),
      );
      expect(sendSpy).not.toHaveBeenCalled();
      expect(recordSpy).toHaveBeenCalledExactlyOnceWith(expect.any(Number), { kind: "native" });
      const [recordedMs] = expectDefined(recordSpy.mock.calls[0], "record call");
      expect(recordedMs).toBeGreaterThanOrEqual(2500);
    } finally {
      recordSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });
});

describe("legacy router — handler behavior", () => {
  it("starts the timers the config names, with the configured timeouts, through the publisher", async () => {
    // Driven through the engine, so the handler's mapping from `DebounceConfig`
    // onto `routeInbound` is what reaches the emit.
    const sendSpy = spyOnInngestSend(inngest).mockResolvedValue({ ids: ["fake"] });
    try {
      const [router] = createDebounceFunctions(
        {
          idleTimeoutMs: 500,
          maxWaitMs: 0,
          resumePolicy: "debounce",
        },
        noNewerInbound,
      );
      const { result } = await new InngestTestEngine({
        function: expectDefined(router, "router"),
        events: [{ name: "inbound/arrived", data: baseEvent.data }],
      }).execute();

      expect(result).toEqual({ mode: "legacy", emitted: ["debounce/idle"] });
      expect(publisher.send).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({
          name: "debounce/idle",
          data: { ...baseEvent.data, timeoutMs: 500 },
        }),
      ]);
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      sendSpy.mockRestore();
    }
  });
});

/**
 * Durable waits have a one-second resolution, which the SDK applies by
 * rewriting a sleep's duration (`durable-sleep.test.ts` pins that upstream
 * parsing). The timers pre-quantise their duration, so the wait the engine
 * performs and the sample they record are the same number. These tests run
 * through the real execution engine rather than a `step` stub, because a stub
 * records whatever string it was handed and so cannot observe the rewrite.
 */
describe("legacy timers — durable sleep floor", () => {
  let sendSpy: ReturnType<typeof spyOnInngestSend>;

  beforeEach(() => {
    sendSpy = spyOnInngestSend(inngest);
    sendSpy.mockResolvedValue({ ids: ["fake"] });
  });

  afterEach(() => {
    sendSpy.mockRestore();
  });

  // Columns: histogram kind, index into `createDebounceFunctions`' legacy
  // `[router, idle, maxwait]` tuple, config, trigger event name, that event's
  // `timeoutMs`, and the duration string Inngest ends up handing the executor.
  it.each([
    ["idle" as const, 1, { idleTimeoutMs: 500, maxWaitMs: 5000 }, "debounce/idle", 500, "1s"],
    ["maxwait" as const, 2, { idleTimeoutMs: 3000, maxWaitMs: 500 }, "debounce/maxwait", 500, "1s"],
    ["idle" as const, 1, { idleTimeoutMs: 3000, maxWaitMs: 500 }, "debounce/idle", 3000, "3s"],
    ["idle" as const, 1, { idleTimeoutMs: 2500, maxWaitMs: 500 }, "debounce/idle", 2500, "2s"],
    [
      "maxwait" as const,
      2,
      { idleTimeoutMs: 0, maxWaitMs: 30500 },
      "debounce/maxwait",
      30500,
      "30s",
    ],
    [
      "maxwait" as const,
      2,
      { idleTimeoutMs: 0, maxWaitMs: 90500 },
      "debounce/maxwait",
      90500,
      "1m30s",
    ],
  ])(
    "%s timer records one sample per fire, the wait Inngest performs, not the one requested (%#)",
    async (kind, fnIndex, config, eventName, timeoutMs, expectedDuration) => {
      const recordSpy = vi.spyOn(debounceWaitMs, "record");
      try {
        const fns = createDebounceFunctions(
          { ...config, resumePolicy: "debounce" },
          noNewerInbound,
        );
        const timer = expectDefined(fns[fnIndex], `${kind} timer`);
        const events: [EventPayload, ...EventPayload[]] = [
          {
            name: eventName,
            data: { conversationId: "conv-1", inboundMessageId: "inbound-1", timeoutMs },
          },
        ];

        // `step.name` on the sleep op is the duration string after Inngest's
        // own parsing — the wait the executor will really perform.
        const { step } = await new InngestTestEngine({ function: timer, events }).executeStep(
          "wait",
        );
        const sleepDuration = expectDefined(step.name, "sleep duration");
        expect(sleepDuration).toBe(expectedDuration);

        // Memoize the sleep as already elapsed so the run continues into the
        // emit and the record; the engine has no clock to advance. It re-invokes
        // the body at every step boundary, as the executor does.
        await new InngestTestEngine({ function: timer, events }).execute({
          steps: [{ id: "wait", handler: () => null }],
        });

        expect(recordSpy).toHaveBeenCalledExactlyOnceWith(inngestDurationToMs(sleepDuration), {
          kind,
        });
        expect(publisher.send).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ name: "inbound/ready" }),
        );
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        recordSpy.mockRestore();
      }
    },
  );
});

/**
 * The trigger a window fires with is the conversation's newest inbound, so a
 * late arrival a window happens to end on can't stand in for a newer message.
 * Ids share one prefix so they order as UUIDv7s do: A (2) is the late
 * arrival, C (7) the newer inbound.
 */
describe("the trigger a debounce window fires with", () => {
  const FAKE_TX = { __mockTx: true } as never;
  const LATE_A = "id-2-in";
  const NEWER_C = "id-7-in";

  let sendSpy: ReturnType<typeof spyOnInngestSend>;

  beforeEach(() => {
    sendSpy = spyOnInngestSend(inngest);
    sendSpy.mockResolvedValue({ ids: ["fake"] });
  });

  afterEach(() => {
    // Every emit went through the publisher, none past it to the client.
    expect(sendSpy).not.toHaveBeenCalled();
    sendSpy.mockRestore();
  });

  function storeWithNewest(newest: string | null) {
    const transportStore = mock<TransportStore>();
    transportStore.getNewestInboundId.mockResolvedValue(newest);
    const runInTx: Transactor = (cb) => cb(FAKE_TX);
    return { transportStore, deps: { runInTx, transportStore, publisher } };
  }

  function readyTriggers(): Array<string | null> {
    return publisher.send.mock.calls.flatMap(([events]) =>
      (Array.isArray(events) ? events : [events])
        .filter((event) => event.name === "inbound/ready")
        .map((event) => event.data.triggerInboundId ?? null),
    );
  }

  const native = { idleTimeoutMs: 3000, maxWaitMs: 30000, resumePolicy: "debounce" } as const;
  const legacy = { idleTimeoutMs: 500, maxWaitMs: 5000, resumePolicy: "debounce" } as const;
  const arrival = (inboundMessageId: string) => ({
    name: "inbound/arrived",
    data: { conversationId: "conv-1", inboundMessageId },
    ts: Date.now(),
  });

  // The router can't see the cursor, so both strands are this one case: A at
  // or below the batch cursor (`stale`), or A above it but older than the last
  // reply (`await_input`), relayed into C's window.
  it("native: a late A relayed into C's window fires with C", async () => {
    const { deps, transportStore } = storeWithNewest(NEWER_C);
    const [router] = createDebounceFunctions(native, deps);
    await new InngestTestEngine({
      function: expectDefined(router, "router"),
      events: [arrival(LATE_A)],
    }).execute();
    expect(readyTriggers()).toEqual([NEWER_C]);
    expect(transportStore.getNewestInboundId).toHaveBeenCalledWith(expect.anything(), "conv-1");
  });

  it.each([
    ["is the event's own", NEWER_C],
    ["is older than the event's", LATE_A],
    ["is missing", null],
  ])("native: fires with the event's own id when the newest inbound %s", async (_, newest) => {
    const { deps } = storeWithNewest(newest);
    const [router] = createDebounceFunctions(native, deps);
    await new InngestTestEngine({
      function: expectDefined(router, "router"),
      events: [arrival(NEWER_C)],
    }).execute();
    expect(readyTriggers()).toEqual([NEWER_C]);
  });

  it("native: a replay fires with the memoized newest inbound, without reading again", async () => {
    const { deps, transportStore } = storeWithNewest(NEWER_C);
    const [router] = createDebounceFunctions(native, deps);
    await new InngestTestEngine({
      function: expectDefined(router, "router"),
      events: [arrival(LATE_A)],
    }).execute({ steps: [{ id: "newest-inbound", handler: () => "id-5-in" }] });
    expect(readyTriggers()).toEqual(["id-5-in"]);
    expect(transportStore.getNewestInboundId).not.toHaveBeenCalled();
  });

  it("legacy: an idle timer started by a late A fires with C", async () => {
    const { deps } = storeWithNewest(NEWER_C);
    const idle = expectDefined(createDebounceFunctions(legacy, deps)[1], "idle timer");
    await new InngestTestEngine({
      function: idle,
      events: [
        {
          name: "debounce/idle",
          data: { conversationId: "conv-1", inboundMessageId: LATE_A, timeoutMs: 500 },
        },
      ],
    }).execute({ steps: [{ id: "wait", handler: () => null }] });
    expect(readyTriggers()).toEqual([NEWER_C]);
  });

  it("legacy: a maxwait timer keeps its own inbound's id", async () => {
    const { deps, transportStore } = storeWithNewest(NEWER_C);
    const maxwait = expectDefined(createDebounceFunctions(legacy, deps)[2], "maxwait timer");
    await new InngestTestEngine({
      function: maxwait,
      events: [
        {
          name: "debounce/maxwait",
          data: { conversationId: "conv-1", inboundMessageId: LATE_A, timeoutMs: 5000 },
        },
      ],
    }).execute({ steps: [{ id: "wait", handler: () => null }] });
    expect(readyTriggers()).toEqual([LATE_A]);
    expect(transportStore.getNewestInboundId).not.toHaveBeenCalled();
  });
});
