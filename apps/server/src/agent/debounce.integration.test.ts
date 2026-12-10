/**
 * The debounce router on the dev server, in real time: its window over
 * `inbound/arrived`, and the run's trigger read and `inbound/ready` emit,
 * over a faked store.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { FlowEvent } from "../temporal/flow/types.js";
import {
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
  wait,
} from "../temporal/test/harness.js";
import { fakeRunInTx } from "../test/factories.js";
import type { NewestTriggerDeps } from "./debounce/newest-trigger.js";
import { createDebounceRouterActivities, debounceRouterFunction } from "./debounce.js";

const IDLE_MS = 400;
const MAX_WAIT_MS = 1_200;

/** Sortable ids, as UUIDv7s are: every later call orders above every earlier one. */
let sequence = 0;
function nextId(): string {
  sequence += 1;
  return `${String(Date.now()).padStart(15, "0")}-${String(sequence).padStart(8, "0")}`;
}

function arrived(conversationId: string, inboundMessageId: string): FlowEvent {
  return {
    name: "inbound/arrived",
    id: `inbound-arrived-${inboundMessageId}`,
    data: { conversationId, inboundMessageId },
  };
}

/** Each conversation's newest committed inbound, as the run's trigger read finds it. */
const newestInbound = new Map<string, string>();

let flow: FlowHarness;

beforeAll(async () => {
  const transportStore = mock<NewestTriggerDeps["transportStore"]>();
  transportStore.getNewestInboundId.mockImplementation(
    async (_tx, conversationId) => newestInbound.get(conversationId) ?? null,
  );
  flow = await startFlowHarness(
    [debounceRouterFunction({ idleTimeoutMs: IDLE_MS, maxWaitMs: MAX_WAIT_MS })],
    {
      lane: {
        jobsPerRun: 200,
        signalsPerRun: 2_000,
        backlogAlarm: 1_000,
        carryLimitBytes: 1_500_000,
      },
      window: { signalsPerRun: 2_000 },
    },
    { activities: { ...createDebounceRouterActivities({ runInTx: fakeRunInTx, transportStore }) } },
  );
});

afterAll(async () => {
  await flow?.close();
});

/** Commit an inbound, then announce it. */
async function arrive(conversationId: string, inboundMessageId: string): Promise<void> {
  newestInbound.set(conversationId, inboundMessageId);
  const result = await flow.dispatcher.emit([arrived(conversationId, inboundMessageId)]);
  expect(result.isOk()).toBe(true);
}

/** The `inbound/ready` wakes the runs published for one conversation. */
function wakes(conversationId: string) {
  return flow.inngestSent.filter(
    (event) => event.name === "inbound/ready" && event.data.conversationId === conversationId,
  );
}

describe("debounce router", () => {
  it("emits one inbound/ready for a burst, a period after its newest inbound, keyed on that arrival", async () => {
    const conv = randomUUID();
    const [first, second] = [nextId(), nextId()];
    await arrive(conv, first);
    await wait(IDLE_MS / 2);
    await arrive(conv, second);
    const lastAt = Date.now();

    await until(() => wakes(conv).length === 1, 10_000);
    const firedAt = Date.now();
    await wait(IDLE_MS * 2);

    expect(wakes(conv)).toEqual([
      {
        name: "inbound/ready",
        id: `inbound-arrived-${second}:debounce-router:emit-ready`,
        data: { conversationId: conv, triggerInboundId: second, origin: "window" },
      },
    ]);
    expect(firedAt - lastAt).toBeGreaterThanOrEqual(IDLE_MS - 60);
    await recordHistory(flow, "debounce-router", `debounce-router:inbound-arrived-${second}`, null);
  });

  it("fires at the ceiling while inbounds keep arriving", async () => {
    const conv = randomUUID();
    const startedAt = Date.now();
    while (wakes(conv).length === 0 && Date.now() - startedAt < MAX_WAIT_MS * 3) {
      await arrive(conv, nextId());
      await wait(IDLE_MS / 2);
    }

    expect(wakes(conv)).toHaveLength(1);
    expect(Date.now() - startedAt).toBeLessThan(MAX_WAIT_MS + IDLE_MS * 2);
  });

  it("wakes with the conversation's newest inbound when a late arrival opens the window", async () => {
    const conv = randomUUID();
    const late = nextId();
    const newest = nextId();
    newestInbound.set(conv, newest);
    const result = await flow.dispatcher.emit([arrived(conv, late)]);
    expect(result.isOk()).toBe(true);

    await until(() => wakes(conv).length === 1, 10_000);

    expect(wakes(conv)).toEqual([
      expect.objectContaining({
        id: `inbound-arrived-${late}:debounce-router:emit-ready`,
        data: { conversationId: conv, triggerInboundId: newest, origin: "window" },
      }),
    ]);
  });

  it("starts no second run for an arrival delivered again after its window fired", async () => {
    const conv = randomUUID();
    const inbound = nextId();
    await arrive(conv, inbound);
    await until(() => wakes(conv).length === 1, 10_000);

    await arrive(conv, inbound);
    await wait(IDLE_MS * 3);

    expect(wakes(conv)).toHaveLength(1);
  });
});
