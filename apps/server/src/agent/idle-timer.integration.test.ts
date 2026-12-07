/**
 * The idle timer on the dev server, in real time: its window over
 * `response/ready`, the `inbound/arrived` cancel, and the fire's check and
 * emit, over faked stores.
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
import type { CheckConversationIdleDeps } from "./conversation/check-conversation-idle.js";
import { createIdleTimerActivities, idleTimerFunction } from "./idle-timer.js";

const IDLE_MS = 400;

/** Sortable ids, as UUIDv7s are: every later call orders above every earlier one. */
let sequence = 0;
function nextId(): string {
  sequence += 1;
  return `${String(Date.now()).padStart(15, "0")}-${String(sequence).padStart(8, "0")}`;
}

function replied(conversationId: string, messageId: string): FlowEvent {
  return {
    name: "response/ready",
    id: `response-ready-${messageId}`,
    data: { conversationId, messageId },
  };
}

function arrived(conversationId: string, inboundMessageId: string): FlowEvent {
  return {
    name: "inbound/arrived",
    id: `inbound-arrived-${inboundMessageId}`,
    data: { conversationId, inboundMessageId },
  };
}

/** Each conversation's newest chat reply, as the fire-time check reads it. */
const newestReply = new Map<string, string>();
/** Conversations whose fire-time check finds an inbound waiting. */
const waiting = new Set<string>();

let flow: FlowHarness;

beforeAll(async () => {
  const agentStore = mock<CheckConversationIdleDeps["agentStore"]>();
  agentStore.getLastAssistantMessage.mockImplementation(async (_tx, conversationId) => {
    const id = newestReply.get(conversationId);
    return id === undefined ? undefined : { id, lastInboundMessageId: "inbound" };
  });
  const transportStore = mock<CheckConversationIdleDeps["transportStore"]>();
  transportStore.getUnbatchedInbound.mockImplementation(async (_tx, conversationId) =>
    waiting.has(conversationId) ? [{ id: "inbound-waiting", content: "hi", source: "user" }] : [],
  );
  flow = await startFlowHarness(
    [idleTimerFunction(IDLE_MS)],
    {
      lane: {
        jobsPerRun: 200,
        signalsPerRun: 2_000,
        backlogAlarm: 1_000,
        carryLimitBytes: 1_500_000,
      },
      window: { signalsPerRun: 2_000 },
    },
    {
      activities: {
        ...createIdleTimerActivities({
          runInTx: fakeRunInTx,
          agentStore,
          transportStore,
        }),
      },
    },
  );
});

afterAll(async () => {
  await flow?.close();
});

async function emit(events: FlowEvent[]): Promise<void> {
  const result = await flow.dispatcher.emit(events);
  expect(result.isOk()).toBe(true);
}

/** Persist a reply, then announce it. */
async function reply(conversationId: string, messageId: string): Promise<void> {
  newestReply.set(conversationId, messageId);
  await emit([replied(conversationId, messageId)]);
}

/** The `conversation/idle` events the fires published for one conversation. */
function idles(conversationId: string) {
  return flow.inngestSent.filter(
    (event) => event.name === "conversation/idle" && event.data.conversationId === conversationId,
  );
}

/** The verdict of the fire for one reply, once its window has started it. */
async function verdict(messageId: string): Promise<unknown> {
  const fire = flow.temporal.client.workflow.getHandle(`idle-timer:response-ready-${messageId}`);
  await until(
    () =>
      fire.describe().then(
        () => true,
        () => false,
      ),
    10_000,
  );
  return fire.result();
}

describe("idle timer", () => {
  it("emits conversation/idle once, a timeout after the newest reply, keyed on that reply", async () => {
    const conv = randomUUID();
    const [first, second] = [nextId(), nextId()];
    await reply(conv, first);
    await wait(IDLE_MS / 2);
    await reply(conv, second);
    const lastAt = Date.now();

    await until(() => idles(conv).length === 1, 10_000);
    const idleAt = Date.now();
    await wait(IDLE_MS * 2);

    expect(idles(conv)).toEqual([
      {
        name: "conversation/idle",
        id: `response-ready-${second}:idle-timer:emit-idle`,
        data: { conversationId: conv },
      },
    ]);
    expect(idleAt - lastAt).toBeGreaterThanOrEqual(IDLE_MS - 60);
    expect(await verdict(second)).toEqual({ kind: "idle" });
    await recordHistory(flow, "idle-timer", `idle-timer:response-ready-${second}`, null);
  });

  it("emits nothing when an inbound newer than the reply arrives in time", async () => {
    const conv = randomUUID();
    await reply(conv, nextId());
    await emit([arrived(conv, nextId())]);

    await wait(IDLE_MS * 3);

    expect(idles(conv)).toEqual([]);
  });

  it("keeps the timer when the inbound orders below the reply", async () => {
    const conv = randomUUID();
    const inbound = nextId();
    const replyId = nextId();
    await reply(conv, replyId);
    await emit([arrived(conv, inbound)]);

    await until(() => idles(conv).length === 1, 10_000);
    expect(await verdict(replyId)).toEqual({ kind: "idle" });
  });

  it("emits nothing when the fire finds an inbound still unanswered", async () => {
    const conv = randomUUID();
    waiting.add(conv);
    const replyId = nextId();
    await reply(conv, replyId);

    expect(await verdict(replyId)).toEqual({
      kind: "not_idle",
      reason: "unanswered_inbound",
    });
    expect(idles(conv)).toEqual([]);
  });

  it("emits nothing for a reply a newer one superseded unannounced", async () => {
    const conv = randomUUID();
    const replyId = nextId();
    await reply(conv, replyId);
    newestReply.set(conv, nextId());

    expect(await verdict(replyId)).toEqual({ kind: "not_idle", reason: "superseded" });
    expect(idles(conv)).toEqual([]);
  });
});
