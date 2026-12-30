/// <reference path="../../../test/vitest.d.ts" />

/**
 * A conversation longer than one fire's cap, on the dev server and the file's
 * own database (design/observation.md → Follow-ups): one idle fire starts the
 * chain that reads every turn, once and in order. The activities are the real
 * ones over a scripted model.
 */

import { randomUUID } from "node:crypto";
import { WorkflowFailedError } from "@temporalio/client";
import { CancelledFailure } from "@temporalio/common";
import { and, eq, sql as sqlFragment } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "../../db/schemas.js";
import { type Transactor, transactor } from "../../db/transactor.js";
import { ProviderConfigError } from "../../llm/resolver.js";
import type { ChatParams, LlmResponse } from "../../llm/types.js";
import type { RetainBatchItem } from "../../memory/provider.js";
import type { EmittedEvent } from "../../temporal/flow/activities.js";
import { FLOW_CAPS, flowWorkflowId } from "../../temporal/flow/dispatcher.js";
import {
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../../temporal/test/harness.js";
import { expectOk } from "../../test/assertions.js";
import { mockProvider, mockTransportStore } from "../../test/factories.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../../test/integration-file.js";
import { DrizzleAgentStore } from "../store/index.js";
import { evolutionEvents, messages, profiles, turnObservations } from "../store/schema.js";
import { backlogEvent, delayedBacklogEvent } from "./observation/follow-up.js";
import { createObserverActivities, observerFunctions } from "./observer-function.js";

const store = new DrizzleAgentStore();

let sql: ReturnType<typeof postgres>;
let runInTx: Transactor;
let flow: FlowHarness;

/** Whether a fire's model resolves; one that doesn't fails the fire as a whole. */
let configured: boolean;

/** What a model call waits for before it answers. */
let hold: () => Promise<void>;

/** Which turns' memory extraction answers a 529, by the number they state. */
let unavailable: (turn: number) => boolean;

const TURN_NUMBER = /The code of box (\d+) is/;

/** Answers a memory prompt with the one fact its turn states, and any other with nothing. */
const provider = mockProvider({
  chat: vi.fn(async (params: ChatParams): Promise<LlmResponse> => {
    await hold();
    const message = params.messages.flatMap((m) =>
      typeof m.content === "string" ? [m.content] : [],
    )[0];
    const turn = message?.slice(message.indexOf("<turn>")) ?? "";
    const stated = TURN_NUMBER.exec(turn);
    const extracting = params.system.includes("memory extraction engine") && stated !== null;
    if (extracting && unavailable(Number(stated[1]))) {
      throw Object.assign(new Error("overloaded"), { status: 529 });
    }
    const answer = extracting
      ? {
          memories: [
            {
              fact: stated[0],
              network: "world",
              compartment: "technical",
              trust: "first-party",
              evidence: stated[0],
            },
          ],
        }
      : { memories: [], corrections: [] };
    return {
      content: [{ type: "text", text: JSON.stringify(answer) }],
      stopReason: "end_turn",
      model: "mock",
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  }),
});

const retainBatch = vi.fn<(userId: string, items: ReadonlyArray<RetainBatchItem>) => Promise<void>>(
  async () => {},
);

beforeAll(async () => {
  sql = postgres(fileDatabaseUrl(), { max: 8 });
  runInTx = transactor(drizzle(sql, { schema }));
  flow = await startFlowHarness(observerFunctions(), FLOW_CAPS, {
    activities: {
      ...createObserverActivities({
        runInTx,
        agentStore: store,
        transportStore: mockTransportStore(),
        resolveProvider: async () => {
          if (!configured) throw new ProviderConfigError("no route for m");
          return { provider, limits: { contextWindow: null, maxOutputTokens: null } };
        },
        memory: { retainBatch },
        timezone: "Europe/London",
      }),
    },
  });
});

afterAll(async () => {
  await flow?.close();
  await sql?.end();
});

beforeEach(() => {
  unavailable = () => false;
  configured = true;
  hold = async () => {};
});

interface Seeded {
  conversationId: string;
  profileId: string;
}

async function seedConversation(): Promise<Seeded> {
  return runInTx(async (tx) => {
    const profile = expectOk(
      await store.createProfile(tx, {
        userId: fileDefaultUserId(),
        name: `backlog-${randomUUID().slice(0, 8)}`,
        basePrompt: "",
        model: "m",
        toolSet: [],
      }),
    );
    const conversation = await store.createConversation(tx, {
      userId: fileDefaultUserId(),
      profileId: profile.id,
      isPrivate: true,
    });
    return { conversationId: conversation.id, profileId: profile.id };
  });
}

/** Answered turns `from`..`to`, each stating one fact, oldest first. */
async function seedTurns(seeded: Seeded, from: number, to: number): Promise<void> {
  for (let turn = from; turn <= to; turn++) {
    const cursor = randomUUID();
    await runInTx((tx) =>
      tx.insert(messages).values(
        [
          { role: "user" as const, text: `The code of box ${turn} is 4${turn}.` },
          { role: "assistant" as const, text: "Noted." },
        ].map((m) => ({
          conversationId: seeded.conversationId,
          role: m.role,
          content: [{ type: "text" as const, text: m.text }],
          profileId: seeded.profileId,
          model: "m",
          lastInboundMessageId: cursor,
          firstInboundMessageId: null,
          outputTokens: -1,
        })),
      ),
    );
  }
}

async function emit(event: EmittedEvent): Promise<void> {
  expect((await flow.dispatcher.emit([event])).isOk()).toBe(true);
}

/** One idle fire under a fresh event id with `marks`; its workflow's id. */
async function idle(conversationId: string, ...marks: ReadonlyArray<string>): Promise<string> {
  const id = ["idle", ...marks, randomUUID()].join("-");
  await emit({ name: "conversation/idle", id, data: { conversationId } });
  return flowWorkflowId("observer", id);
}

/** A workflow's outcome, once the dispatcher has started it: its result, or what it failed with. */
async function outcomeOf(workflowId: string): Promise<unknown> {
  const run = flow.temporal.client.workflow.getHandle(workflowId);
  await until(async () => (await run.describe().catch(() => null)) !== null, 30_000);
  return run.result().catch((error: unknown) => error);
}

/** The conversation's turns read for `phase`. */
async function applied(conversationId: string, phase: "corrections" | "memories") {
  const [row] = await runInTx((tx) =>
    tx
      .select({ n: sqlFragment<number>`count(*)::int` })
      .from(turnObservations)
      .where(
        and(
          eq(turnObservations.conversationId, conversationId),
          eq(turnObservations.phase, phase),
          eq(turnObservations.status, "applied"),
        ),
      ),
  );
  return row?.n ?? 0;
}

async function read({ conversationId }: Seeded) {
  return {
    corrections: await applied(conversationId, "corrections"),
    memories: await applied(conversationId, "memories"),
  };
}

/** The fires' audit rows, oldest first. */
async function fires(conversationId: string) {
  return runInTx((tx) =>
    tx
      .select()
      .from(evolutionEvents)
      .where(eq(evolutionEvents.conversationId, conversationId))
      .orderBy(evolutionEvents.id),
  );
}

/** Wait until the conversation's newest fire asks for no other. */
async function settled(conversationId: string): Promise<void> {
  await until(
    async () => (await fires(conversationId)).at(-1)?.payload.followUp === "none",
    60_000,
  );
}

/** The boxes whose codes were retained, in order, for turns of this test. */
function retainedBoxes(from: number, to: number): number[] {
  return retainBatch.mock.calls
    .flatMap(([, items]) => items)
    .map((item) => Number(TURN_NUMBER.exec(item.content)?.[1]))
    .filter((n) => n >= from && n <= to);
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("a conversation with more unread turns than one fire takes", () => {
  it("is read to the end after one idle fire", { timeout: 90_000 }, async () => {
    const seeded = await seedConversation();
    await seedTurns(seeded, 1, 35);

    const first = await idle(seeded.conversationId);
    await settled(seeded.conversationId);

    expect(await read(seeded)).toEqual({ corrections: 35, memories: 35 });
    expect(retainedBoxes(1, 35)).toEqual(range(1, 35));
    expect(
      (await fires(seeded.conversationId)).map((f) => ({
        triggeredBy: f.triggeredBy,
        left: f.payload.turns?.memories.remaining,
        followUp: f.payload.followUp,
      })),
    ).toEqual([
      { triggeredBy: "idle", left: 25, followUp: "immediate" },
      { triggeredBy: "follow_up", left: 15, followUp: "immediate" },
      { triggeredBy: "follow_up", left: 5, followUp: "immediate" },
      { triggeredBy: "follow_up", left: 0, followUp: "none" },
    ]);
    // A follow-up that sends the next one.
    await recordHistory(
      flow,
      "observer-backlog",
      flowWorkflowId("observer-backlog", `observer-follow-up:${first}`),
      null,
    );
  });

  it("reads a turn that arrives during the chain after the ones before it, once", {
    timeout: 90_000,
  }, async () => {
    const seeded = await seedConversation();
    await seedTurns(seeded, 101, 125);

    await idle(seeded.conversationId);
    await until(async () => (await fires(seeded.conversationId)).length > 0, 30_000);
    await seedTurns(seeded, 126, 127);
    await idle(seeded.conversationId);
    await settled(seeded.conversationId);

    expect(await read(seeded)).toEqual({ corrections: 27, memories: 27 });
    expect(retainedBoxes(101, 127)).toEqual(range(101, 127));
  });

  it("goes on after a provider outage in the middle of the chain", {
    timeout: 90_000,
  }, async () => {
    const seeded = await seedConversation();
    await seedTurns(seeded, 201, 225);
    unavailable = (turn) => turn >= 213;

    const first = await idle(seeded.conversationId, "fast-timers", "fast-retry");
    await until(
      async () =>
        (await fires(seeded.conversationId)).some((f) => f.payload.followUp === "delayed"),
      60_000,
    );
    expect(await applied(seeded.conversationId, "memories")).toBe(12);
    unavailable = () => false;
    await settled(seeded.conversationId);

    expect(await read(seeded)).toEqual({ corrections: 25, memories: 25 });
    expect(retainedBoxes(201, 225)).toEqual(range(201, 225));
    const second = flowWorkflowId("observer-backlog", `observer-follow-up:${first}`);
    await recordHistory(
      flow,
      "observer-backlog-delay",
      flowWorkflowId("observer-backlog-delay", `observer-follow-up-delay:${second}`),
      null,
    );
  });

  it("tries again after a fire that failed as a whole", { timeout: 60_000 }, async () => {
    const seeded = await seedConversation();
    await seedTurns(seeded, 301, 303);
    configured = false;

    const failed = await idle(seeded.conversationId, "fast-timers");
    expect(await outcomeOf(failed)).toBeInstanceOf(WorkflowFailedError);
    configured = true;
    await settled(seeded.conversationId);

    expect(await read(seeded)).toEqual({ corrections: 3, memories: 3 });
    await recordHistory(flow, "observer-failed", failed, null);
  });

  it("reads nothing once the profile is private, though a follow-up was queued before", {
    timeout: 60_000,
  }, async () => {
    const seeded = await seedConversation();
    await seedTurns(seeded, 401, 403);
    const runId = randomUUID();
    const queued = { conversationId: seeded.conversationId, chain: 1, runId };
    const delayed = delayedBacklogEvent({ ...queued, delaySeconds: 3 });
    await emit(delayed);
    const timer = flow.temporal.client.workflow.getHandle(
      flowWorkflowId("observer-backlog-delay", delayed.id),
    );
    await until(
      async () => (await timer.describe().catch(() => null))?.status.name === "RUNNING",
      30_000,
    );
    await runInTx((tx) =>
      tx.update(profiles).set({ private: true }).where(eq(profiles.id, seeded.profileId)),
    );

    const event = backlogEvent(queued);
    expect(await outcomeOf(flowWorkflowId("observer-backlog", event.id))).toEqual({
      status: "skipped",
      reason: "private_profile",
    });
    expect(await read(seeded)).toEqual({ corrections: 0, memories: 0 });
    expect(retainedBoxes(401, 403)).toEqual([]);
  });

  it("records a fire of its own for a workflow id started again", { timeout: 60_000 }, async () => {
    const seeded = await seedConversation();
    await seedTurns(seeded, 601, 602);
    const first = await idle(seeded.conversationId);
    await outcomeOf(first);
    await seedTurns(seeded, 603, 605);

    // A rebuilt Temporal has forgotten the first run, and the reply's event is sent again.
    await flow.temporal.client.workflow.execute("observerWorkflow", {
      workflowId: first,
      taskQueue: flow.taskQueue,
      args: [
        {
          name: "conversation/idle",
          id: "again",
          data: { conversationId: seeded.conversationId },
        },
      ],
    });

    expect(
      (await fires(seeded.conversationId)).map((f) => f.payload.turns?.memories.modelCalls),
    ).toEqual([2, 3]);
  });

  it("asks for no follow-up when its fire is cancelled", { timeout: 60_000 }, async () => {
    const seeded = await seedConversation();
    await seedTurns(seeded, 501, 503);
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    hold = async () => {
      reading.resolve();
      await release.promise;
    };

    const fire = await idle(seeded.conversationId);
    await reading.promise;
    await flow.temporal.client.workflow.getHandle(fire).cancel();
    const outcome = await outcomeOf(fire);
    release.resolve();

    expect(outcome).toBeInstanceOf(WorkflowFailedError);
    expect(outcome instanceof WorkflowFailedError && outcome.cause).toBeInstanceOf(
      CancelledFailure,
    );
    const { events } = await flow.temporal.client.workflow.getHandle(fire).fetchHistory();
    const scheduled = events?.map(
      (e) => e.activityTaskScheduledEventAttributes?.activityType?.name,
    );
    expect(scheduled).toContain("observeCorrectionTurn");
    expect(scheduled).not.toContain("emit");
  });
});
