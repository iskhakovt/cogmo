/**
 * A conversation over PGlite with the stores `prepareTurn` writes through:
 * history rows, a scheduled or `user` turn admitted over one inbound row, and the deps
 * the preparation reads, with a provider whose counts and summaries each test
 * scripts.
 */

import { randomUUID } from "node:crypto";
import { count, eq, inArray } from "drizzle-orm";
import { ok } from "neverthrow";
import { vi } from "vitest";
import { createAttachmentReader } from "../agent/attachments/attachment-reader.js";
import { builtInTools } from "../agent/built-ins.js";
import type { InboundContent } from "../agent/conversation/inbound-content.js";
import { turnOriginOf } from "../agent/evolution/observation/turns.js";
import { buildTurnInputs, type PrepareTurnDeps } from "../agent/handle-message/prepare-turn.js";
import type { ToolCallDeps } from "../agent/handle-message/tool-call.js";
import type { MemoryOrigin } from "../agent/memory-tags.js";
import type { PromptSource } from "../agent/prompt.js";
import { createSchedulingService } from "../agent/scheduling/scheduling-service.js";
import { DrizzleAgentStore } from "../agent/store/index.js";
import type { FrozenTurnInputsValue, MessageRole } from "../agent/store/schema.js";
import {
  conversationSummaries,
  messages,
  profiles,
  systemPromptSnapshots,
  turnContexts,
  turnInputs,
  turns,
} from "../agent/store/schema.js";
import type { Turn } from "../agent/store/turns.js";
import type { StoredContent } from "../agent/stored-content.js";
import { ToolRegistry } from "../agent/tools.js";
import type { Transcript } from "../agent/transcript.js";
import type { Database, Transactor } from "../db/index.js";
import type { LlmProvider } from "../llm/provider.js";
import { constantResolver } from "../llm/resolver.js";
import type { LlmResponse } from "../llm/types.js";
import { DrizzleOwedEventStore } from "../temporal/store/index.js";
import type { DeliveryRouter } from "../transport/delivery-router.js";
import { DrizzleTransportStore } from "../transport/store/index.js";
import { inboundMessages } from "../transport/store/schema.js";
import { seedConversation, seedSession, TEST_MODEL } from "./agent-store-fixtures.js";
import { expectDefined, expectOk } from "./assertions.js";
import {
  mockAttachmentStore,
  mockDeliveryRouter,
  mockFileWorkspace,
  mockImages,
  mockMemoryProvider,
  mockProvider,
  TEST_PREFIX_VIOLATION,
} from "./factories.js";

/** More tokens than any compaction threshold of the test model. */
export const OVER_BUDGET = 10_000_000;

/** A summarization response with `text`, stopped as `stopReason` says. */
export function summaryResponse(text: string, stopReason: LlmResponse["stopReason"]): LlmResponse {
  return {
    content: [{ type: "text", text }],
    stopReason,
    model: TEST_MODEL,
    usage: { inputTokens: 10, outputTokens: 5 },
  };
}

export interface TurnPreparation {
  conversationId: string;
  stamp: { profileId: string; model: string };
  /** What `deps` offers as built-ins. */
  tools: ToolRegistry;
  deps: PreparationDeps;
  countTokens: ReturnType<typeof vi.fn<LlmProvider["countTokens"]>>;
  chat: ReturnType<typeof vi.fn<LlmProvider["chat"]>>;
  /** The provider every model resolves to, unless a test swaps the resolver. */
  provider: LlmProvider;
  deliveryRouter: DeliveryRouter;
}

/** What preparing a turn and running its tool calls take. */
type PreparationDeps = PrepareTurnDeps & Pick<ToolCallDeps, "featureServices">;

function oneTool(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register({
    retry: "safe",
    requires: "any_turn",
    name: "tool_a",
    description: "A test tool.",
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    handler: async () => ok("ok"),
  });
  return tools;
}

/** A seeded conversation and the deps `prepareTurn` runs on, counting 100 tokens unless scripted. */
export async function turnPreparation(
  tx: Transactor,
  { tools = oneTool(), ...over }: Partial<PreparationDeps> & { tools?: ToolRegistry } = {},
): Promise<TurnPreparation> {
  const { conversationId, stamp } = await seedConversation(tx);
  const countTokens = vi.fn<LlmProvider["countTokens"]>().mockResolvedValue(100);
  const chat = vi
    .fn<LlmProvider["chat"]>()
    .mockResolvedValue(summaryResponse("the summary", "end_turn"));
  const promptSource: PromptSource = {
    assemble: async () => "system prompt",
    configuration: async () => "configuration",
  };
  const attachments = mockAttachmentStore();
  const provider = mockProvider({ countTokens, chat });
  const deliveryRouter = mockDeliveryRouter();
  const deps: PreparationDeps = {
    runInTx: tx,
    agentStore: new DrizzleAgentStore(),
    transportStore: new DrizzleTransportStore(),
    resolveProvider: constantResolver(provider),
    toolProviders: [builtInTools(tools)],
    memory: mockMemoryProvider(),
    promptSource,
    fileWorkspace: mockFileWorkspace(),
    attachments,
    attachmentReader: createAttachmentReader(attachments, 24_000_000),
    images: mockImages(),
    deliveryRouter,
    userTimezone: "UTC",
    recallAvailable: () => true,
    prefixViolation: TEST_PREFIX_VIOLATION,
    owedEvents: new DrizzleOwedEventStore(),
    relay: { wake: async () => undefined },
    featureServices: ({ userId, profileId, profile, spokenOrigin, mayBeShown }) => ({
      scheduling: createSchedulingService({
        runInTx: tx,
        agentStore: new DrizzleAgentStore(),
        userId,
        profileId,
        profilePrivate: profile?.private === true,
        spokenOrigin,
        mayBeShown,
        defaultTimezone: "UTC",
      }),
    }),
    ...over,
  };
  return { conversationId, stamp, tools, deps, countTokens, chat, provider, deliveryRouter };
}

/** Write `rows` in order, one statement each; returns their ids. */
export async function seedRows(
  tx: Transactor,
  prep: Pick<TurnPreparation, "conversationId" | "stamp">,
  rows: ReadonlyArray<{ role: MessageRole; content: StoredContent }>,
): Promise<string[]> {
  const store = new DrizzleAgentStore();
  const ids: string[] = [];
  for (const row of rows) {
    const { id } = await tx((trx) =>
      store.insertMessages(trx, {
        conversationId: prep.conversationId,
        messages: [row],
        ...prep.stamp,
        lastInboundMessageId: randomUUID(),
        lastMessageOutputTokens: 5,
      }),
    );
    ids.push(id);
  }
  return ids;
}

/** Admit a scheduled turn over one pending inbound row holding `content`; returns its id. */
export async function admitScheduledTurn(
  db: Database,
  tx: Transactor,
  conversationId: string,
  content: InboundContent,
): Promise<string> {
  const turnStore = new DrizzleAgentStore();
  const [row] = await db
    .insert(inboundMessages)
    .values({
      source: "scheduled",
      batchStatus: "pending",
      idempotencyKey: `scheduled:${randomUUID()}`,
      conversationId,
      content,
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  const inboundId = expectDefined(row, "inbound row").id;
  const turn = await tx(async (trx) =>
    turnStore.admitTurn(
      trx,
      expectDefined(await turnStore.lockConversationForTurn(trx, conversationId), "lock"),
      {
        executionKey: `turn-${randomUUID()}`,
        batchSource: "scheduled",
        inboundIds: [inboundId],
        deferredIds: [],
        probedCooldownEpoch: null,
      },
    ),
  );
  return turn.id;
}

/**
 * Make the admitted scheduled turn `turnId` a pipeline turn, which admission
 * never opens: its own row a stage prompt's, `exempt` and claimed by no turn.
 */
export async function makePipelineTurn(db: Database, turnId: string): Promise<void> {
  const [turn] = await db
    .update(turns)
    .set({ batchSource: "pipeline" })
    .where(eq(turns.id, turnId))
    .returning({ inboundIds: turns.inboundIds });
  await db
    .update(inboundMessages)
    .set({ source: "pipeline", batchStatus: "exempt", turnId: null })
    .where(inArray(inboundMessages.id, expectDefined(turn, "turn").inboundIds));
}

/** An open pipeline turn over one `exempt` prompt row. */
export async function openPipelineTurn(
  db: Database,
  tx: Transactor,
  conversationId: string,
): Promise<Extract<Turn, { status: "open" }>> {
  const turnId = await admitScheduledTurn(db, tx, conversationId, "stage prompt");
  await makePipelineTurn(db, turnId);
  return readOpenTurn(tx, turnId);
}

/** A pending `user` row holding `content`, arrived on `sessionId`; returns its id. */
export async function pendingUserRow(
  db: Database,
  conversationId: string,
  sessionId: string,
  content: InboundContent,
): Promise<string> {
  const [row] = await db
    .insert(inboundMessages)
    .values({
      source: "user",
      batchStatus: "pending",
      channelSessionId: sessionId,
      conversationId,
      content,
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  return expectDefined(row, "inbound row").id;
}

/**
 * Admit a `user` turn over one pending row holding `content`, arrived on a
 * new session; returns the turn, its execution key and the session, which
 * later rows arrive on.
 */
export async function admitUserTurn(
  db: Database,
  tx: Transactor,
  conversationId: string,
  content: InboundContent,
): Promise<{ turnId: string; executionKey: string; sessionId: string }> {
  const turnStore = new DrizzleAgentStore();
  const sessionId = await seedSession(tx, conversationId);
  const inboundId = await pendingUserRow(db, conversationId, sessionId, content);
  const executionKey = `turn-${randomUUID()}`;
  const turn = await tx(async (trx) =>
    turnStore.admitTurn(
      trx,
      expectDefined(await turnStore.lockConversationForTurn(trx, conversationId), "lock"),
      {
        executionKey,
        batchSource: "user",
        inboundIds: [inboundId],
        deferredIds: [],
        probedCooldownEpoch: null,
      },
    ),
  );
  return { turnId: turn.id, executionKey, sessionId };
}

/** The turn `turnId` names, which must be open. */
export async function readOpenTurn(
  tx: Transactor,
  turnId: string,
): Promise<Extract<Turn, { status: "open" }>> {
  const turn = expectDefined(
    await tx((trx) => new DrizzleAgentStore().getTurn(trx, turnId)),
    "turn",
  );
  if (turn.status !== "open") throw new Error(`turn ${turnId} is ${turn.status}`);
  return turn;
}

/** Complete the open turn `turnId` with an assistant reply row; returns the reply's id. */
export async function completeWithReply(
  tx: Transactor,
  prep: Pick<TurnPreparation, "conversationId" | "stamp">,
  turnId: string,
  reply: StoredContent,
): Promise<string> {
  const [replyId] = await seedRows(tx, prep, [{ role: "assistant", content: reply }]);
  const id = expectDefined(replyId, "reply id");
  const store = new DrizzleAgentStore();
  await tx(async (trx) =>
    store.completeTurn(
      trx,
      expectDefined(await store.lockConversationForTurn(trx, prep.conversationId), "lock"),
      turnId,
      id,
    ),
  );
  return id;
}

/**
 * Admit a scheduled turn over `content` and prepare it as `prepareTurn` does:
 * its user row, view and stored inputs. Returns the turn, its inputs and the
 * transcript the live preparation opened.
 */
export async function preparedTurn(
  db: Database,
  tx: Transactor,
  prep: TurnPreparation,
  content: InboundContent,
): Promise<{ turnId: string; inputs: FrozenTurnInputsValue; transcript: Transcript }> {
  const turnId = await admitScheduledTurn(db, tx, prep.conversationId, content);
  const built = await buildTurnInputs(prep.deps, { turn: await readOpenTurn(tx, turnId) });
  if (built.isErr() || built.value.kind !== "built") throw new Error("the turn did not prepare");
  const { inputs, transcript } = built.value;
  const store = new DrizzleAgentStore();
  await tx((trx) => store.insertOrRecoverTurnInputs(trx, turnId, inputs));
  return { turnId, inputs, transcript };
}

/** Set the seeded profile's `toolSet` to `["*"]`, so the turn offers every registered tool. */
export async function offerEveryTool(db: Database, prep: Pick<TurnPreparation, "stamp">) {
  await db
    .update(profiles)
    .set({ toolSet: ["*"] })
    .where(eq(profiles.id, prep.stamp.profileId));
}

/** Move the seeded profile to a class of its own user's, as `/profile class` does. */
export async function moveToClass(
  tx: Transactor,
  prep: Pick<TurnPreparation, "conversationId" | "stamp">,
  profileClass: string,
): Promise<void> {
  const store = new DrizzleAgentStore();
  const { profileId } = prep.stamp;
  await tx(async (trx) => {
    const { userId } = expectDefined(
      await store.getConversation(trx, prep.conversationId),
      "conversation",
    );
    // An org profile has no class.
    await trx.update(profiles).set({ userId }).where(eq(profiles.id, profileId));
    const params = { userId, name: profileClass, description: "a class" };
    expectOk(await store.createProfileClass(trx, params));
    expectOk(await store.setProfileClass(trx, profileId, profileClass));
  });
}

/** Write the turn's reply row as Complete does, on its last inbound. */
export async function replyTo(
  tx: Transactor,
  prep: Pick<TurnPreparation, "conversationId" | "stamp">,
  turnId: string,
): Promise<void> {
  const { inboundIds } = await readOpenTurn(tx, turnId);
  await tx((trx) =>
    new DrizzleAgentStore().insertMessages(trx, {
      conversationId: prep.conversationId,
      messages: [{ role: "assistant", content: "the reply" }],
      ...prep.stamp,
      lastInboundMessageId: expectDefined(inboundIds.at(-1), "inbound"),
      lastMessageOutputTokens: 5,
    }),
  );
}

/** The origin the Observer reads for the turn the open turn `turnId`'s reply is on. */
export async function observedOrigin(tx: Transactor, turnId: string): Promise<MemoryOrigin> {
  const { conversationId, inboundIds } = await readOpenTurn(tx, turnId);
  const cursor = expectDefined(inboundIds.at(-1), "inbound");
  const rows = await tx((trx) =>
    new DrizzleAgentStore().listTurnMessages(trx, conversationId, [cursor]),
  );
  return turnOriginOf(rows, cursor);
}

/** How many rows each table `prepareTurn` writes holds. */
export async function preparationRowCounts(db: Database): Promise<Record<string, number>> {
  const counted = async (
    table:
      | typeof messages
      | typeof conversationSummaries
      | typeof systemPromptSnapshots
      | typeof turnContexts
      | typeof turnInputs,
  ): Promise<number> => expectDefined((await db.select({ n: count() }).from(table))[0], "count").n;
  return {
    messages: await counted(messages),
    summaries: await counted(conversationSummaries),
    snapshots: await counted(systemPromptSnapshots),
    turnContexts: await counted(turnContexts),
    turnInputs: await counted(turnInputs),
  };
}
