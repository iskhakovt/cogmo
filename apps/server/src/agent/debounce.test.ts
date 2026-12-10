import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { debounceWaitMs } from "../metrics.js";
import type { FlowEvent } from "../temporal/flow/types.js";
import { expectDefined } from "../test/assertions.js";
import { fakeRunInTx } from "../test/factories.js";
import type { NewestTriggerDeps } from "./debounce/newest-trigger.js";
import { createDebounceRouterActivities, debounceRouterFunction } from "./debounce.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const ARRIVED: FlowEvent = {
  name: "inbound/arrived",
  id: "inbound-arrived-in-1",
  data: { conversationId: "conv-1", inboundMessageId: "in-1" },
};

describe("debounceRouterFunction", () => {
  it("keys an orderless window on the conversation", () => {
    const fn = debounceRouterFunction({ idleTimeoutMs: 3000, maxWaitMs: 30000 });

    expect(fn.trigger).toBe("inbound/arrived");
    expect(fn.workflowType).toBe("debounceRouterWorkflow");
    const debounce = expectDefined(fn.debounce, "the router's window");
    expect(debounce.key(ARRIVED)).toBe("conv-1");
    // Ids order by allocation, not commit: a late lower id must still reach the window.
    expect(debounce.order).toBeNull();
  });

  it.each([
    ["both set", { idleTimeoutMs: 3000, maxWaitMs: 30000 }, { periodMs: 3000, timeoutMs: 30000 }],
    ["only the period", { idleTimeoutMs: 3000, maxWaitMs: 0 }, { periodMs: 3000, timeoutMs: null }],
    [
      "only the ceiling",
      { idleTimeoutMs: 0, maxWaitMs: 5000 },
      { periodMs: 5000, timeoutMs: 5000 },
    ],
    [
      "a ceiling below the period",
      { idleTimeoutMs: 8000, maxWaitMs: 5000 },
      { periodMs: 5000, timeoutMs: 5000 },
    ],
    ["neither", { idleTimeoutMs: 0, maxWaitMs: 0 }, { periodMs: 1, timeoutMs: null }],
    [
      "a sub-second period",
      { idleTimeoutMs: 300, maxWaitMs: 0 },
      { periodMs: 300, timeoutMs: null },
    ],
  ])("times the window with %s", (_label, config, timing) => {
    const debounce = expectDefined(debounceRouterFunction(config).debounce, "the router's window");

    expect({ periodMs: debounce.periodMs, timeoutMs: debounce.timeoutMs }).toEqual(timing);
  });
});

describe("newestInboundTrigger", () => {
  function activities(newest: string | null) {
    const transportStore = mock<NewestTriggerDeps["transportStore"]>();
    transportStore.getNewestInboundId.mockResolvedValue(newest);
    return createDebounceRouterActivities({ runInTx: fakeRunInTx, transportStore });
  }

  const handed = "019d0000-0000-7000-8000-000000000002";

  it.each([
    [
      "a newer committed inbound",
      "019d0000-0000-7000-8000-000000000003",
      "019d0000-0000-7000-8000-000000000003",
    ],
    ["an older committed inbound", "019d0000-0000-7000-8000-000000000001", handed],
    ["no committed inbound", null, handed],
  ])("triggers with the newer of %s and the handed arrival", async (_label, newest, trigger) => {
    expect(
      await activities(newest).newestInboundTrigger({
        conversationId: "conv-1",
        inboundMessageId: handed,
      }),
    ).toBe(trigger);
  });

  it("records the handed arrival's age as the window's wait", async () => {
    const record = vi.spyOn(debounceWaitMs, "record");
    const now = 0x019d00000000 + 2500;
    vi.spyOn(Date, "now").mockReturnValue(now);

    await activities(null).newestInboundTrigger({
      conversationId: "conv-1",
      inboundMessageId: "019d0000-0000-7000-8000-000000000002",
    });

    expect(record).toHaveBeenCalledExactlyOnceWith(2500, { kind: "window" });
  });

  it("records nothing for an arrival whose id carries no time", async () => {
    const record = vi.spyOn(debounceWaitMs, "record");

    await activities(null).newestInboundTrigger({
      conversationId: "conv-1",
      inboundMessageId: "in-1",
    });

    expect(record).not.toHaveBeenCalled();
  });
});
