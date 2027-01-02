/**
 * The system-prompt epoch across turns of one conversation: what each
 * prepared turn stores (its epoch, its turn context) and sends, with the
 * turns between them completed. A head-checked turn follows a turn whose
 * reply `persistTurnRows` wrote with its head.
 */

import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import type { Message } from "../../llm/types.js";
import { logger } from "../../logger.js";
import type { MemoryProvider } from "../../memory/provider.js";
import { promptPrefixViolations } from "../../metrics.js";
import { seedSession } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { fakeReplyDeliveries, mockMemoryProvider } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { runLive, type ScriptStep, writeScriptRows } from "../../test/turn-ending.js";
import {
  admitScheduledTurn,
  completeWithReply,
  OVER_BUDGET,
  preparedTurn,
  readOpenTurn,
  seedRows,
  summaryResponse,
  type TurnPreparation,
  turnPreparation,
} from "../../test/turn-preparation.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { builtInTools } from "../built-ins.js";
import { DefaultPromptSource, type PromptSource } from "../prompt.js";
import { DrizzleAgentStore } from "../store/index.js";
import type { MessageRole } from "../store/schema.js";
import {
  conversationSummaries,
  messages,
  profiles,
  systemPromptSnapshots,
} from "../store/schema.js";
import type { StoredContent } from "../stored-content.js";
import { ToolRegistry, type ToolRetry } from "../tools.js";
import { baseDigest, PrefixViolationError, type TranscriptHead } from "../transcript-head.js";
import { bindFrozenTools } from "../turn-tools.js";
import { markTurnOriginals } from "./mark-rejected-attachments.js";
import { type PersistTurnRowsDeps, persistTurnRows } from "./persist-turn-rows.js";
import { type PrepareTurnDeps, prepareTurn } from "./prepare-turn.js";
import { rebuildTurnViewAt } from "./rebuild-turn-view.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();
const transport = new DrizzleTransportStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  vi.restoreAllMocks();
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const THINKING = { type: "thinking", thinking: "weighing it", signature: "sig" } as const;

/** An assistant reply that thought before it answered `text`. */
function thoughtReply(text: string): StoredContent {
  return [THINKING, { type: "text", text }];
}

/** Three exchanges whose replies each carry thinking. */
const LATER_EXCHANGES: ReadonlyArray<{ role: MessageRole; content: StoredContent }> = [
  2, 3, 4,
].flatMap((n) => [
  { role: "user" as const, content: `question ${n}` },
  { role: "assistant" as const, content: thoughtReply(`answer ${n}`) },
]);

/** A prompt source that renders `rendered` from the configuration `configuration`. */
function promptSource(rendered: string, configuration: string): PromptSource {
  return { assemble: async () => rendered, configuration: async () => configuration };
}

/** `prep` with `over` replacing its deps for one turn. */
function withDeps(prep: TurnPreparation, over: Partial<PrepareTurnDeps>): TurnPreparation {
  return { ...prep, deps: { ...prep.deps, ...over } };
}

/** A registry offering `tool_a` under the retry class `retry`. */
function toolA(retry: ToolRetry): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register({
    retry,
    requires: "any_turn",
    name: "tool_a",
    description: "A test tool.",
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    handler: async () => ok("ok"),
  });
  return tools;
}

interface Prepared {
  turnId: string;
  userMessageId: string;
  inputs: Awaited<ReturnType<typeof preparedTurn>>["inputs"];
  /** The system prompt and messages the turn's first request sends. */
  sent: { system: string; messages: ReadonlyArray<Message> };
}

/** Admit a turn over `content` and prepare it; what it froze and what its first request sends. */
async function prepare(prep: TurnPreparation, content: string): Promise<Prepared> {
  const { turnId, inputs, transcript } = await preparedTurn(db, tx, prep, content);
  const turn = await readOpenTurn(tx, turnId);
  const { system, messages: sent } = transcript.request();
  return {
    turnId,
    userMessageId: expectDefined(turn.userMessageId, "user row"),
    inputs,
    sent: { system, messages: sent },
  };
}

/** Complete the turn with `content` as its reply row, written with no head. */
async function reply(prep: TurnPreparation, turn: Prepared, content: StoredContent) {
  return completeWithReply(tx, prep, turn.turnId, content);
}

const REPLY: ScriptStep = {
  frames: [{ type: "text_delta", text: "Done." }],
  stopReason: "end_turn",
};

/** Complete the turn as its activities do: one live iteration, then `persistTurnRows` with its head. */
async function replyWithHead(prep: TurnPreparation, turn: Prepared): Promise<string> {
  const { transcript } = await rebuildTurnViewAt(prep.deps, {
    conversationId: prep.conversationId,
    userMessageId: turn.userMessageId,
    inputs: turn.inputs,
    log: logger,
  });
  const result = await runLive({
    transcript,
    tools: bindFrozenTools(turn.inputs.toolTable, prep.tools),
    script: [REPLY],
  });
  await writeScriptRows(tx, store, turn.turnId, [REPLY], result);
  const deps: PersistTurnRowsDeps = {
    runInTx: tx,
    agentStore: store,
    transportStore: {
      listRejectedAttachmentOriginals: (trx, ids) =>
        transport.listRejectedAttachmentOriginals(trx, ids),
      insertReplyDeliveries: fakeReplyDeliveries().store.insertReplyDeliveries,
    },
    attachmentReader: prep.deps.attachmentReader,
    owedEvents: mock<PersistTurnRowsDeps["owedEvents"]>(),
    onCompleted: async () => null,
    relay: mock<PersistTurnRowsDeps["relay"]>(),
  };
  const persisted = await persistTurnRows(deps, { turnId: turn.turnId, targets: [], streamed: [] });
  if (persisted.kind !== "persisted") throw new Error(`turn ${turn.turnId} did not persist`);
  return persisted.replyMessageId;
}

/** The conversation's epochs, oldest first. */
async function epochs(prep: TurnPreparation) {
  return db
    .select({
      openedBy: systemPromptSnapshots.openedBy,
      historyStart: systemPromptSnapshots.historyStart,
      attachmentCutoff: systemPromptSnapshots.attachmentCutoff,
      reason: systemPromptSnapshots.reason,
      rendered: systemPromptSnapshots.rendered,
    })
    .from(systemPromptSnapshots)
    .where(eq(systemPromptSnapshots.conversationId, prep.conversationId))
    .orderBy(asc(systemPromptSnapshots.id));
}

/** The conversation's message ids, oldest first. */
async function messageIds(prep: TurnPreparation): Promise<string[]> {
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(eq(messages.conversationId, prep.conversationId))
    .orderBy(asc(messages.id));
  return rows.map(({ id }) => id);
}

/** The turn context the turn stored on its user row. */
async function storedContext(turn: Prepared) {
  return expectDefined(
    await tx((trx) => store.getTurnContext(trx, turn.userMessageId)),
    "stored turn context",
  );
}

/** Write the conversation's user's `identity` block. */
async function writeIdentity(prep: TurnPreparation, content: string): Promise<void> {
  const conversation = expectDefined(
    await tx((trx) => store.getConversation(trx, prep.conversationId)),
    "conversation",
  );
  await tx((trx) =>
    store.upsertCoreMemoryBlock(trx, {
      userId: conversation.userId,
      profileClass: null,
      key: "identity",
      content,
    }),
  );
}

/** Whether any message before the last one carries a thinking block. */
function thinkingBeforeLast(sent: ReadonlyArray<Message>): boolean {
  return JSON.stringify(sent.slice(0, -1)).includes('"thinking"');
}

describe("prepareTurn's epoch across turns", () => {
  it("opens an epoch at a conversation's first turn and sends the prompt it stored", async () => {
    const prep = await turnPreparation(tx, {
      promptSource: promptSource("FIRST PROMPT", "configuration"),
    });

    const first = await prepare(prep, "question 1");

    await expect(epochs(prep)).resolves.toEqual([
      {
        openedBy: first.userMessageId,
        historyStart: first.userMessageId,
        attachmentCutoff: null,
        reason: "first_turn",
        rendered: "FIRST PROMPT",
      },
    ]);
    expect(first.sent.system).toBe("FIRST PROMPT");
  });

  it("continues the epoch: sends its prompt and keeps the thinking after its opening row", async () => {
    const prep = await turnPreparation(tx, {
      promptSource: promptSource("EPOCH PROMPT", "configuration"),
    });
    await reply(prep, await prepare(prep, "question 1"), thoughtReply("answer 1"));

    // What renders changed since the epoch opened; its configuration didn't.
    const second = await prepare(
      withDeps(prep, {
        promptSource: promptSource("PROMPT WITH NEW CORE MEMORY", "configuration"),
      }),
      "question 2",
    );

    await expect(epochs(prep)).resolves.toHaveLength(1);
    expect(second.sent.system).toBe("EPOCH PROMPT");
    expect(second.sent.messages[1]).toEqual({
      role: "assistant",
      content: thoughtReply("answer 1"),
    });
  });

  it("opens an epoch when the configuration changes, stripping the thinking before the turn", async () => {
    const prep = await turnPreparation(tx, {
      promptSource: promptSource("EPOCH PROMPT", "configuration"),
    });
    const first = await prepare(prep, "question 1");
    await reply(prep, first, thoughtReply("answer 1"));

    const second = await prepare(
      withDeps(prep, { promptSource: promptSource("NEW PROMPT", "a rule changed") }),
      "question 2",
    );

    const [, opened] = await epochs(prep);
    expect(opened).toMatchObject({
      openedBy: second.userMessageId,
      historyStart: first.userMessageId,
      reason: "configuration",
      rendered: "NEW PROMPT",
    });
    expect(second.sent.system).toBe("NEW PROMPT");
    expect(second.sent.messages[1]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "answer 1" }],
    });
  });

  it("opens one epoch when a tool's retry class changes, and continues it after", async () => {
    const prep = await turnPreparation(tx, { tools: toolA("safe") });
    await reply(prep, await prepare(prep, "question 1"), "answer 1");
    const once = withDeps(prep, { toolProviders: [builtInTools(toolA("once"))] });

    await reply(prep, await prepare(once, "question 2"), "answer 2");
    await prepare(once, "question 3");

    expect((await epochs(prep)).map(({ reason }) => reason)).toEqual([
      "first_turn",
      "configuration",
    ]);
  });

  it("opens an epoch when the history starts from a summary the epoch didn't", async () => {
    const prep = await turnPreparation(tx);
    const first = await prepare(prep, "question 1");
    await reply(prep, first, thoughtReply("answer 1"));
    await seedRows(tx, prep, LATER_EXCHANGES);
    const ids = await messageIds(prep);
    // `/compact` stored a summary through the first exchange between turns.
    await tx((trx) =>
      store.insertOrRecoverSummary(trx, {
        conversationId: prep.conversationId,
        summary: "everything before this",
        throughMessageId: expectDefined(ids[1], "first reply"),
        messagesSummarized: 2,
        model: "claude-haiku-4-5",
        source: "manual",
      }),
    );

    const second = await prepare(prep, "question 5");

    const [, opened] = await epochs(prep);
    expect(opened).toMatchObject({
      openedBy: second.userMessageId,
      historyStart: ids[2],
      reason: "summary",
    });
    expect(thinkingBeforeLast(second.sent.messages)).toBe(false);
  });
});

describe("prepareTurn's epoch under compaction", () => {
  /** A first turn whose reply thought, then three exchanges after it: the history the next turn compacts. */
  async function compactable(prep: TurnPreparation): Promise<Prepared> {
    const first = await prepare(prep, "question 1");
    await reply(prep, first, thoughtReply("answer 1"));
    await seedRows(tx, prep, LATER_EXCHANGES);
    return first;
  }

  it("opens an epoch at a turn whose compaction stored a summary, starting after its cutoff", async () => {
    const prep = await turnPreparation(tx);
    await compactable(prep);
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);

    const second = await prepare(prep, "question 5");

    const ids = await messageIds(prep);
    const cutoff = expectDefined(second.inputs.pins.compactionCutoff, "stored summary's cutoff");
    const [, opened] = await epochs(prep);
    expect(opened).toMatchObject({
      openedBy: second.userMessageId,
      historyStart: ids[ids.indexOf(cutoff) + 1],
      reason: "summary",
    });
    expect(thinkingBeforeLast(second.sent.messages)).toBe(false);
  });

  it("opens a compaction epoch at a turn whose unstored summary rewrote its view, announcing nothing", async () => {
    const prep = await turnPreparation(tx);
    const first = await compactable(prep);
    await writeIdentity(prep, "Home: Lisbon");
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
    prep.chat.mockResolvedValueOnce(summaryResponse("the earlier discussion", "max_tokens"));

    const second = await prepare(prep, "question 5");

    await expect(db.select().from(conversationSummaries)).resolves.toEqual([]);
    const [, opened] = await epochs(prep);
    expect(opened).toMatchObject({
      openedBy: second.userMessageId,
      historyStart: first.userMessageId,
      reason: "compaction",
    });
    // The epoch's snapshot shows core memory as it is.
    expect((await storedContext(second)).rendered).not.toContain("<core_memory_updates");
  });

  it.each([
    { turn: "continues its epoch", configuration: "configuration", system: "EPOCH PROMPT" },
    { turn: "opens an epoch", configuration: "a rule changed", system: "NEW PROMPT" },
  ])(
    "sends the summarization fork the prompt the view is counted with, keeping thinking only when the turn $turn",
    async ({ configuration, system }) => {
      const prep = await turnPreparation(tx, {
        promptSource: promptSource("EPOCH PROMPT", "configuration"),
      });
      await compactable(prep);
      prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);

      await prepare(
        withDeps(prep, { promptSource: promptSource("NEW PROMPT", configuration) }),
        "question 5",
      );

      const fork = expectDefined(prep.chat.mock.calls[0], "summarization call")[0];
      expect(fork).toMatchObject({ system, toolChoice: "none" });
      expect(fork.messages[1]).toEqual({
        role: "assistant",
        content:
          system === "EPOCH PROMPT"
            ? thoughtReply("answer 1")
            : [{ type: "text", text: "answer 1" }],
      });
    },
  );
});

describe("prepareTurn's core-memory announcements", () => {
  it("announces a core-memory change once, in the next turn context, with its content", async () => {
    const prep = await turnPreparation(tx);
    await reply(prep, await prepare(prep, "question 1"), "answer 1");
    await writeIdentity(prep, "Home: Lisbon");

    const second = await prepare(prep, "question 2");
    await reply(prep, second, "answer 2");
    const third = await prepare(prep, "question 3");

    const announcing = await storedContext(second);
    expect(announcing.rendered).toContain("<core_memory_updates");
    expect(announcing.rendered).toContain("## identity\nHome: Lisbon");
    expect(announcing.context.announcedCoreMemoryBlocks).toEqual([
      { profileClass: null, key: "identity", updatedAt: expect.any(String) },
    ]);
    expect((await storedContext(third)).rendered).not.toContain("<core_memory_updates");
    await expect(epochs(prep)).resolves.toHaveLength(1);
  });

  it("announces a change written while the turn announcing the block's earlier version ran", async () => {
    const prep = await turnPreparation(tx);
    await reply(prep, await prepare(prep, "question 1"), "answer 1");
    await writeIdentity(prep, "Home: Lisbon");
    // Another conversation writes the block again while the next turn counts,
    // after it read the earlier version.
    prep.countTokens.mockImplementationOnce(async () => {
      await writeIdentity(prep, "Home: Porto");
      return 100;
    });

    const second = await prepare(prep, "question 2");
    await reply(prep, second, "answer 2");
    const third = await prepare(prep, "question 3");

    expect((await storedContext(second)).rendered).toContain("## identity\nHome: Lisbon");
    expect((await storedContext(third)).rendered).toContain("## identity\nHome: Porto");
  });

  it("counts the delivery channels and every candidate announcement in compaction", async () => {
    // The stored block announces nothing (the earlier turn still shows the
    // change), but the count compaction runs includes it, so it bounds what is sent.
    const prep = await turnPreparation(tx);
    await seedSession(tx, prep.conversationId);
    await reply(prep, await prepare(prep, "question 1"), "answer 1");
    await writeIdentity(prep, "Home: Lisbon");
    await reply(prep, await prepare(prep, "question 2"), "answer 2");
    prep.countTokens.mockClear();

    const third = await prepare(prep, "question 3");

    const [counted] = expectDefined(prep.countTokens.mock.calls[0], "count-tokens call");
    const countedTurn = JSON.stringify(counted.messages.at(-1));
    expect(countedTurn).toContain("Home: Lisbon");
    expect(countedTurn).toContain("Delivery channels: direct");
    const stored = (await storedContext(third)).rendered;
    expect(stored).not.toContain("<core_memory_updates");
    expect(stored).toContain("Delivery channels: direct\n");
  });

  it("opens an epoch at a new user's first core-memory write, ending onboarding", async () => {
    const prep = await turnPreparation(tx, { promptSource: new DefaultPromptSource() });
    await reply(prep, await prepare(prep, "question 1"), "answer 1");
    const [onboarding] = await epochs(prep);
    expect(onboarding?.rendered).toContain("You don't know your user yet.");
    // The first turn saved `identity`.
    await writeIdentity(prep, "Name: Sam");

    const second = await prepare(prep, "question 2");

    const [, opened] = await epochs(prep);
    expect(opened).toMatchObject({ openedBy: second.userMessageId, reason: "configuration" });
    expect(second.sent.system).toContain("## identity\nName: Sam");
    expect(second.sent.system).not.toContain("You don't know your user yet.");
  });
});

describe("prepareTurn's attachment cutoff", () => {
  /** A normalized photo of `bytes` (base64 4/3 of it), stored under `path`. */
  function photo(path: string, bytes: number): StoredContent {
    return [
      {
        type: "image_ref",
        path,
        mediaType: "image/jpeg",
        width: 2000,
        height: 1500,
        bytes,
        original: { path: `inbound/${path}`, mediaType: "image/jpeg" },
      },
    ];
  }

  /** Three photo turns of 12 MB base64 each: 36 MB over the route's 24 MB budget. */
  const PHOTO_EXCHANGES: ReadonlyArray<{ role: MessageRole; content: StoredContent }> = [
    { role: "user", content: photo("normalized/1.jpg", 9_000_000) },
    { role: "assistant", content: thoughtReply("one") },
    { role: "user", content: photo("normalized/3.jpg", 9_000_000) },
    { role: "assistant", content: thoughtReply("three") },
    { role: "user", content: photo("normalized/5.jpg", 9_000_000) },
    { role: "assistant", content: [{ type: "text", text: "five" }] },
  ];

  const CUT = { type: "text", text: "[Image: photo. Sent earlier and no longer attached.]" };

  it("advances the cutoff past the budget and opens an epoch storing it, then keeps it while the view fits", async () => {
    const prep = await turnPreparation(tx);
    await reply(prep, await prepare(prep, "question 1"), "answer 1");
    const photos = await seedRows(tx, prep, PHOTO_EXCHANGES);

    const second = await prepare(prep, "which was best?");
    await reply(prep, second, "the third");
    const third = await prepare(prep, "why?");

    const [, opened, ...after] = await epochs(prep);
    expect(opened).toMatchObject({
      openedBy: second.userMessageId,
      attachmentCutoff: photos[2],
      reason: "attachments",
    });
    expect(after).toEqual([]);
    for (const { sent } of [second, third]) {
      expect(sent.messages[2]?.content).toEqual([CUT]);
      expect(sent.messages[4]?.content).toEqual([CUT]);
      expect(sent.messages[6]?.content).toEqual([expect.objectContaining({ type: "image" })]);
    }
    // The opening turn strips the thinking bound to the epoch before it; the
    // continuing one sends the rows before its opener as the opener sent them.
    expect(second.sent.messages[5]?.content).toEqual([{ type: "text", text: "three" }]);
    expect(third.sent.messages[5]?.content).toEqual([{ type: "text", text: "three" }]);
  });
});

describe("prepareTurn's head check across turns", () => {
  /** Turn A, the conversation's first, completed with its reply's head; returns the reply's id. */
  async function firstTurn(prep: TurnPreparation): Promise<string> {
    return replyWithHead(prep, await prepare(prep, "question 1"));
  }

  /** Change the stored content of reply `id` after its head was written. */
  async function editReply(id: string): Promise<void> {
    await db
      .update(messages)
      .set({ content: [{ type: "text", text: "edited" }] })
      .where(eq(messages.id, id));
  }

  /** The head stored on reply `id`. */
  async function headOf(id: string): Promise<TranscriptHead> {
    const [row] = await db
      .select({ head: messages.transcriptHead })
      .from(messages)
      .where(eq(messages.id, id));
    return expectDefined(row?.head, `head of ${id}`);
  }

  it("continues the epoch when the history still has the stored head", async () => {
    const prep = await turnPreparation(tx);
    await firstTurn(prep);

    await prepare(prep, "question 2");

    await expect(epochs(prep)).resolves.toHaveLength(1);
  });

  it("keeps the check clean on the turn after a rejected attachment", async () => {
    const prep = await turnPreparation(tx);
    await firstTurn(prep);
    // The next turn's photo is refused on its first request: its original is
    // marked rejected and the turn fails without a reply.
    const refused = await admitScheduledTurn(db, tx, prep.conversationId, [
      { type: "image", path: "inbound/refused.jpg", mediaType: "image/jpeg" },
    ]);
    expectOk(await prepareTurn(prep.deps, { turnId: refused, generation: 0 }));
    const { executionKey } = await readOpenTurn(tx, refused);
    await tx(async (trx) => {
      const lock = expectDefined(
        await store.lockConversationForTurn(trx, prep.conversationId),
        "lock",
      );
      await markTurnOriginals(
        trx,
        { agentStore: store, transportStore: transport },
        { conversationId: prep.conversationId, executionKey, rejection: "bad_request" },
      );
      await store.failTurn(trx, lock, executionKey, "internal");
    });

    const after = await prepare(prep, "question 3");

    await expect(epochs(prep)).resolves.toHaveLength(1);
    expect(JSON.stringify(after.sent.messages[2]?.content)).toContain(
      "The model provider refused this file",
    );
  });

  it("refuses under throw, and under reopen opens a prefix_violation epoch, counting and warning once", async () => {
    const add = vi.spyOn(promptPrefixViolations, "add");
    const child = logger.child<string>({});
    const warn = vi.spyOn(child, "warn");
    vi.spyOn(logger, "child").mockReturnValue(child);
    const prep = await turnPreparation(tx);
    const replyId = await firstTurn(prep);
    await editReply(replyId);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 2");

    await expect(prepareTurn(prep.deps, { turnId, generation: 0 })).rejects.toThrow(
      PrefixViolationError,
    );
    expectOk(
      await prepareTurn({ ...prep.deps, prefixViolation: "reopen" }, { turnId, generation: 0 }),
    );

    const [, opened] = await epochs(prep);
    expect(opened).toMatchObject({
      openedBy: (await readOpenTurn(tx, turnId)).userMessageId,
      reason: "prefix_violation",
    });
    expect(add.mock.calls).toEqual([[1, { site: "turn" }]]);
    expect(
      warn.mock.calls.filter(([fields]) => JSON.stringify(fields).includes("firstDiverging")),
    ).toEqual([[{ site: "turn", firstDivergingMessageId: replyId }, expect.any(String)]]);
  });

  it("counts nothing for the epoch an overlapping attempt's insert recovers", async () => {
    const add = vi.spyOn(promptPrefixViolations, "add");
    const recall = vi.fn<MemoryProvider["recall"]>().mockResolvedValue({ memories: [] });
    const prep = await turnPreparation(tx, {
      prefixViolation: "reopen",
      memory: mockMemoryProvider({ recall }),
    });
    await db.update(profiles).set({ autoRecall: "always" });
    await editReply(await firstTurn(prep));
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 2");
    // While this attempt recalls, after it loaded the epoch it violates, the
    // other opens the epoch and dies before its inputs.
    const dying = withDeps(prep, {
      agentStore: {
        ...prep.deps.agentStore,
        insertOrRecoverTurnInputs: () => Promise.reject(new Error("connection lost")),
      },
    });
    recall.mockImplementationOnce(async () => {
      await expect(prepareTurn(dying.deps, { turnId, generation: 0 })).rejects.toThrow(
        "connection lost",
      );
      return { memories: [] };
    });
    const inserted: string[] = [];
    const agentStore = {
      ...prep.deps.agentStore,
      insertOrRecoverSystemPromptSnapshot: async (
        ...args: Parameters<typeof store.insertOrRecoverSystemPromptSnapshot>
      ) => {
        const outcome = await store.insertOrRecoverSystemPromptSnapshot(...args);
        inserted.push(outcome.kind);
        return outcome;
      },
    };

    expectOk(await prepareTurn({ ...prep.deps, agentStore }, { turnId, generation: 0 }));

    expect(inserted).toEqual(["recovered"]);
    expect((await epochs(prep)).map(({ reason }) => reason)).toEqual([
      "first_turn",
      "prefix_violation",
    ]);
    expect(add.mock.calls).toEqual([[1, { site: "turn" }]]);
  });

  it("freezes the prompt it rendered, not one an overlapping attempt replaced it with", async () => {
    const mine = withDeps(await turnPreparation(tx), { promptSource: promptSource("mine", "a") });
    const turnId = await admitScheduledTurn(db, tx, mine.conversationId, "question");
    const dying = withDeps(mine, {
      promptSource: promptSource("theirs", "b"),
      agentStore: {
        ...mine.deps.agentStore,
        insertOrRecoverTurnInputs: () => Promise.reject(new Error("connection lost")),
      },
    });
    let opened = false;
    let overlapped = false;
    const agentStore = {
      ...mine.deps.agentStore,
      insertOrRecoverSystemPromptSnapshot: (
        ...args: Parameters<typeof store.insertOrRecoverSystemPromptSnapshot>
      ) => {
        opened = true;
        return store.insertOrRecoverSystemPromptSnapshot(...args);
      },
    };
    const runInTx: Transactor = async (cb) => {
      const result = await tx(cb);
      if (opened && !overlapped) {
        overlapped = true;
        await expect(prepareTurn(dying.deps, { turnId, generation: 0 })).rejects.toThrow(
          "connection lost",
        );
        expect(await epochs(mine)).toMatchObject([{ rendered: "theirs" }]);
      }
      return result;
    };

    expectOk(await prepareTurn({ ...mine.deps, agentStore, runInTx }, { turnId, generation: 0 }));

    expect(overlapped).toBe(true);
    expect(await epochs(mine)).toMatchObject([{ rendered: "mine" }]);
  });

  it("opens a compaction epoch after a compacted head, counting nothing", async () => {
    const add = vi.spyOn(promptPrefixViolations, "add");
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, LATER_EXCHANGES);
    // The first turn's summary is cut at its output cap and not stored: its
    // reply is headed compacted.
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
    prep.chat.mockResolvedValueOnce(summaryResponse("the earlier discussion", "max_tokens"));
    const replyId = await firstTurn(prep);
    expect((await headOf(replyId)).status).toBe("compacted");

    const second = await prepare(prep, "question 2");

    const [, opened] = await epochs(prep);
    expect(opened).toMatchObject({ openedBy: second.userMessageId, reason: "compaction" });
    expect(add).not.toHaveBeenCalled();
  });

  it("opens a configuration epoch on the chat turn after a stage turn", async () => {
    const add = vi.spyOn(promptPrefixViolations, "add");
    const prep = await turnPreparation(tx);
    const head = await headOf(await firstTurn(prep));
    // A pipeline stage's turn, headed under its own prompt.
    await tx((trx) =>
      store.insertMessages(trx, {
        conversationId: prep.conversationId,
        messages: [
          { role: "user", content: "Draft a plan." },
          {
            role: "assistant",
            content: [{ type: "text", text: "plan" }],
            transcriptHead: { ...head, length: 4, base: baseDigest("STAGE PROMPT", []) },
          },
        ],
        ...prep.stamp,
        lastInboundMessageId: randomUUID(),
        lastMessageOutputTokens: 5,
      }),
    );

    const chat = await prepare(prep, "question 3");

    const [, opened] = await epochs(prep);
    expect(opened).toMatchObject({ openedBy: chat.userMessageId, reason: "configuration" });
    expect(add).not.toHaveBeenCalled();
  });
});
