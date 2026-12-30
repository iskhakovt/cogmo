/// <reference path="../../../test/vitest.d.ts" />

/**
 * A conversation longer than one fire's cap, on the dev server and the file's
 * own database (design/observation.md → Follow-ups): one idle fire starts the
 * chain that reads every turn, once and in order. The activities are the real
 * ones over a scripted model.
 */

import { randomUUID } from "node:crypto";
import { and, eq, sql as sqlFragment } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "../../db/schemas.js";
import { type Transactor, transactor } from "../../db/transactor.js";
import type { ChatParams, LlmResponse } from "../../llm/types.js";
import type { RetainBatchItem } from "../../memory/provider.js";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import { type FlowHarness, startFlowHarness, until, wait } from "../../temporal/test/harness.js";
import { expectOk } from "../../test/assertions.js";
import { mockProvider, mockTransportStore } from "../../test/factories.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../../test/integration-file.js";
import { DrizzleAgentStore } from "../store/index.js";
import { evolutionEvents, messages, turnObservations } from "../store/schema.js";
import { createObserverActivities, observerFunctions } from "./observer-function.js";

const store = new DrizzleAgentStore();

let sql: ReturnType<typeof postgres>;
let runInTx: Transactor;
let flow: FlowHarness;

/** Which turns' memory extraction answers a 529, by the number they state. */
let unavailable: (turn: number) => boolean;

const TURN_NUMBER = /The code of box (\d+) is/;

/** Answers a memory prompt with the one fact its turn states, and any other with nothing. */
const provider = mockProvider({
  chat: vi.fn(async (params: ChatParams): Promise<LlmResponse> => {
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
        resolveProvider: async () => ({
          provider,
          limits: { contextWindow: null, maxOutputTokens: null },
        }),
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

async function idle(conversationId: string, id: string): Promise<void> {
  const emitted = await flow.dispatcher.emit([
    { name: "conversation/idle", id, data: { conversationId } },
  ]);
  expect(emitted.isOk()).toBe(true);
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

/** Wait until no further fire has recorded itself for two seconds. */
async function settled(conversationId: string): Promise<void> {
  let seen = -1;
  let since = Date.now();
  await until(async () => {
    const now = (await fires(conversationId)).length;
    if (now !== seen) {
      seen = now;
      since = Date.now();
    }
    await wait(200);
    return seen > 0 && Date.now() - since > 2000;
  }, 60_000);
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

    await idle(seeded.conversationId, `idle-${randomUUID()}`);
    await settled(seeded.conversationId);

    expect({
      corrections: await applied(seeded.conversationId, "corrections"),
      memories: await applied(seeded.conversationId, "memories"),
    }).toEqual({ corrections: 35, memories: 35 });
    expect(retainedBoxes(1, 35)).toEqual(range(1, 35));
  });
});
