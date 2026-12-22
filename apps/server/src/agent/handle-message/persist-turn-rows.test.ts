import { asc, eq, gt, sql } from "drizzle-orm";
import { ok } from "neverthrow";
import * as R from "remeda";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import type { ContentFrame } from "../../llm/types.js";
import { agentIterations, promptPrefixViolations } from "../../metrics.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { fakeReplyDeliveries } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { CASE_MEDIA, REPLY_DELIVERY_CASES } from "../../test/reply-delivery-cases.js";
import { endedTurn, type ScriptStep } from "../../test/turn-ending.js";
import {
  admitScheduledTurn,
  makePipelineTurn,
  OVER_BUDGET,
  summaryResponse,
} from "../../test/turn-preparation.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { DrizzleAgentStore } from "../store/index.js";
import { messages, systemPromptSnapshots } from "../store/schema.js";
import { type StoredContent, toStoredMessage } from "../stored-content.js";
import { historyStart } from "../system-prompt-snapshot.js";
import { ToolRegistry } from "../tools.js";
import { rowHeads } from "../transcript-head.js";
import { type PersistTurnRowsDeps, persistTurnRows } from "./persist-turn-rows.js";
import { prepareTurn } from "./prepare-turn.js";
import type { ReplyTargetParts } from "./reply-deliveries.js";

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

const say = (text: string): ContentFrame => ({ type: "text_delta", text });
const TOOL_ROUND: ScriptStep = {
  frames: [say("Looking."), { type: "tool_start", id: "t1", name: "tool_a", input: { q: "x" } }],
  stopReason: "tool_use",
  results: ["ok"],
};
const REPLY: ScriptStep = { frames: [say("Done.")], stopReason: "end_turn" };
/** A final answer with thinking and no text: a reply of media only. */
const THOUGHT_ONLY: ScriptStep = {
  frames: [{ type: "thinking_delta", thinking: "Both are sent.", signature: "sig" }],
  stopReason: "end_turn",
};
const REFUSAL: ScriptStep = {
  frames: [say("I won't")],
  stopReason: "refusal",
  partial: "refusal",
};

const EPOCH = "2026-10-01T08:00:00.000Z";

const ask = (n: number) => ({ role: "user" as const, content: `question ${n}` });
const answer = (n: number) => ({
  role: "assistant" as const,
  content: [{ type: "text" as const, text: `answer ${n}` }] satisfies StoredContent,
});
const FOUR_EXCHANGES = [1, 2, 3, 4].flatMap((n) => [ask(n), answer(n)]);

function imageTools(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register({
    retry: "safe",
    requires: "any_turn",
    name: "generate_image",
    description: "Generates an image.",
    inputSchema: { type: "object", properties: { n: { type: "number" } } },
    handler: async ({ n }) =>
      ok(JSON.stringify({ path: CASE_MEDIA[n === 1 ? 1 : 0], mediaType: "image/png" })),
  });
  return tools;
}
const IMAGE_ROUND: ScriptStep = {
  frames: CASE_MEDIA.map((_, n) => ({
    type: "tool_start" as const,
    id: `img${n}`,
    name: "generate_image",
    input: { n },
  })),
  stopReason: "tool_use",
  results: CASE_MEDIA.map((path) => JSON.stringify({ path, mediaType: "image/png" })),
};

/** {@link endedTurn}, with the deps `persistTurnRows` runs on and the delivery rows it writes. */
async function persistable(
  script: ReadonlyArray<ScriptStep>,
  opts: Parameters<typeof endedTurn>[3] & { probed?: boolean } = {},
) {
  const { probed, ...rest } = opts;
  const ended = await endedTurn(db, tx, script, {
    ...rest,
    ...(probed === true && { probedEpoch: EPOCH }),
  });
  const deliveries = fakeReplyDeliveries();
  const deps: PersistTurnRowsDeps = {
    runInTx: tx,
    agentStore: store,
    transportStore: {
      listRejectedAttachmentOriginals: (trx, ids) =>
        transport.listRejectedAttachmentOriginals(trx, ids),
      insertReplyDeliveries: deliveries.store.insertReplyDeliveries,
    },
    attachmentReader: ended.prep.deps.attachmentReader,
    owedEvents: mock<PersistTurnRowsDeps["owedEvents"]>(),
    stageRuns: mock<PersistTurnRowsDeps["stageRuns"]>(),
    relay: mock<PersistTurnRowsDeps["relay"]>(),
  };
  return { ...ended, deps, deliveries: deliveries.rows };
}

/**
 * The rows the Inngest turn persists for the ended turn's loop, the apology
 * appended as `withDegradedReply` does, with its view's start computed as
 * `handle-message` does: from the loaded rows and the summary cutoff it stored.
 */
function inngestRows(
  ended: Pick<Awaited<ReturnType<typeof endedTurn>>, "result" | "historyIds" | "inputs">,
  opts: { apology: string | null; compacted: boolean },
) {
  const newMessages = [
    ...ended.result.newMessages,
    ...(opts.apology === null
      ? []
      : [{ role: "assistant" as const, content: [{ type: "text" as const, text: opts.apology }] }]),
  ];
  const heads = rowHeads(ended.result.requests, newMessages, {
    historyStart: historyStart(ended.historyIds, ended.inputs.pins.compactionCutoff),
    compacted: opts.compacted,
  });
  return R.zip(newMessages, heads).map(([message, transcriptHead]) => ({
    ...toStoredMessage(message),
    transcriptHead,
  }));
}

async function rowsAfter(userMessageId: string) {
  return db
    .select({
      role: messages.role,
      content: messages.content,
      transcriptHead: messages.transcriptHead,
    })
    .from(messages)
    .where(gt(messages.id, userMessageId))
    .orderBy(asc(messages.id));
}

const TARGETS: ReadonlyArray<ReplyTargetParts> = [
  { sessionId: "s1", parts: ["text", "voice"], batch: true },
  { sessionId: "s2", parts: ["text"], batch: true },
];

/** Give iteration `n` the head of another view, as an attempt that rebuilt other bytes stores. */
async function divergeHead(turnId: string, n: number): Promise<void> {
  await db.execute(
    sql`UPDATE turn_iterations SET outcome = jsonb_set(outcome, '{head,digest}', to_jsonb(repeat('0', 64))) WHERE turn_id = ${turnId} AND iteration = ${n}`,
  );
}

/** The statuses of the heads the turn's assistant rows hold. */
async function headStatuses(userMessageId: string) {
  return (await rowsAfter(userMessageId)).flatMap(({ transcriptHead }) =>
    transcriptHead === null ? [] : [transcriptHead.status],
  );
}

/** Admit and prepare the conversation's next turn under `reopen`; returns its epochs' reasons. */
async function epochsAfterNextTurn(ended: Awaited<ReturnType<typeof persistable>>) {
  const { conversationId } = ended.prep;
  const next = await admitScheduledTurn(db, tx, conversationId, "question 3");
  expectOk(
    await prepareTurn(
      { ...ended.prep.deps, prefixViolation: "reopen" },
      { turnId: next, generation: 0 },
    ),
  );
  const epochs = await db
    .select({ reason: systemPromptSnapshots.reason })
    .from(systemPromptSnapshots)
    .where(eq(systemPromptSnapshots.conversationId, conversationId))
    .orderBy(asc(systemPromptSnapshots.id));
  return epochs.map(({ reason }) => reason);
}

describe("persistTurnRows", () => {
  it("persists the rows and heads the Inngest turn persists for the same loop, and completes the turn", async () => {
    const record = vi.spyOn(agentIterations, "record");
    const add = vi.spyOn(promptPrefixViolations, "add");
    const ended = await persistable([TOOL_ROUND, REPLY]);

    const outcome = await persistTurnRows(ended.deps, {
      turnId: ended.turnId,
      targets: TARGETS,
      streamed: [{ sessionId: "s1", textCovered: true, mediaSent: [] }],
    });

    const replyMessageId = expectDefined(
      await tx(async (trx) => {
        const turn = await store.getTurn(trx, ended.turnId);
        return turn?.status === "completed" ? turn.replyMessageId : undefined;
      }),
      "completed turn",
    );
    expect(outcome).toEqual({
      kind: "persisted",
      replyMessageId,
      clearedCooldownEpoch: null,
      stage: null,
    });
    const persisted = await rowsAfter(ended.userMessageId);
    expect(persisted).toEqual(inngestRows(ended, { apology: null, compacted: false }));
    expect(persisted.map(({ role, transcriptHead }) => [role, transcriptHead?.status])).toEqual([
      ["assistant", "intact"],
      ["user", undefined],
      ["assistant", "intact"],
    ]);
    expect(
      ended.deliveries.map(({ sessionId, part, status }) => ({ sessionId, part, status })),
    ).toEqual([
      { sessionId: "s1", part: "text", status: "streamed" },
      { sessionId: "s1", part: "voice", status: "owed" },
      { sessionId: "s2", part: "text", status: "owed" },
    ]);
    expect(ended.deliveries.every((row) => row.ownerWorkflowId === ended.turn.executionKey)).toBe(
      true,
    );
    expect(record).toHaveBeenCalledWith(2, { model: "mock-model" });
    expect(add).not.toHaveBeenCalled();
  });

  it("persists a degraded turn's apology after the rows it kept", async () => {
    const ended = await persistable([TOOL_ROUND, REFUSAL]);
    await tx((trx) =>
      store.setIterationApology(trx, { turnId: ended.turnId, iteration: 2, apology: "Sorry." }),
    );

    await persistTurnRows(ended.deps, {
      turnId: ended.turnId,
      targets: TARGETS,
      streamed: [],
    });

    expect(await rowsAfter(ended.userMessageId)).toEqual(
      inngestRows(ended, { apology: "Sorry.", compacted: false }),
    );
  });

  it.each([
    ["led by the summary it stored", "end_turn", false],
    ["led by a summary capped at max_tokens, which no row holds", "max_tokens", true],
  ] as const)(
    "persists the Inngest turn's rows and heads for a view %s",
    async (_, stop, compacted) => {
      const ended = await persistable([REPLY], {
        history: FOUR_EXCHANGES,
        beforePrepare: (prep) => {
          prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
          prep.chat.mockResolvedValueOnce(summaryResponse("a summary", stop));
        },
      });
      expect(ended.inputs.pins.viewRewrite !== null).toBe(compacted);

      await persistTurnRows(ended.deps, { turnId: ended.turnId, targets: TARGETS, streamed: [] });

      const persisted = await rowsAfter(ended.userMessageId);
      expect(persisted).toEqual(inngestRows(ended, { apology: null, compacted }));
      expect(persisted.map(({ transcriptHead }) => transcriptHead?.status)).toEqual([
        compacted ? "compacted" : "intact",
      ]);
    },
  );

  it.each(REPLY_DELIVERY_CASES)("records the shared case's text row: $name", async (c) => {
    const ended = await persistable([IMAGE_ROUND, c.hasText ? REPLY : THOUGHT_ONLY], {
      tools: imageTools(),
    });

    await persistTurnRows(ended.deps, {
      turnId: ended.turnId,
      targets: [{ sessionId: "s1", parts: ["text"], batch: c.batch }],
      streamed: [{ sessionId: "s1", textCovered: c.textCovered, mediaSent: c.mediaSent }],
    });

    expect(
      ended.deliveries.map(({ sessionId, part, status, reason }) => ({
        sessionId,
        part,
        status,
        reason,
      })),
    ).toEqual([{ sessionId: "s1", part: "text", ...c.expected }]);
  });

  it("refuses a degraded turn with no apology written", async () => {
    const ended = await persistable([REFUSAL]);

    await expect(
      persistTurnRows(ended.deps, {
        turnId: ended.turnId,
        targets: TARGETS,
        streamed: [],
      }),
    ).rejects.toThrow(/no apology/);
    expect(await rowsAfter(ended.userMessageId)).toEqual([]);
  });

  it("returns the cleared epoch once, and on a replay the same reply with nothing written", async () => {
    const ended = await persistable([REPLY], { probed: true });
    const args = { turnId: ended.turnId, targets: TARGETS, streamed: [] };

    const first = await persistTurnRows(ended.deps, args);
    const written = await rowsAfter(ended.userMessageId);
    const replay = await persistTurnRows(ended.deps, args);

    expect(first).toMatchObject({ kind: "persisted", clearedCooldownEpoch: EPOCH });
    expect(replay).toEqual({ ...first, clearedCooldownEpoch: null });
    expect(await rowsAfter(ended.userMessageId)).toEqual(written);
    expect(ended.deliveries).toHaveLength(3);
  });

  it("returns the committed reply, without the epoch, to an attempt that read the turn open before the commit", async () => {
    const ended = await persistable([REPLY], { probed: true });
    const args = { turnId: ended.turnId, targets: TARGETS, streamed: [] };
    const first = await persistTurnRows(ended.deps, args);
    const written = await rowsAfter(ended.userMessageId);
    // The late attempt's first read predates the commit; Complete's own read under the lock follows it.
    vi.spyOn(store, "getTurn").mockResolvedValueOnce(ended.turn);

    const late = await persistTurnRows(ended.deps, args);

    expect(late).toEqual({ ...first, clearedCooldownEpoch: null });
    expect(await rowsAfter(ended.userMessageId)).toEqual(written);
    expect(ended.deliveries).toHaveLength(3);
  });

  it("writes nothing for a turn that failed first", async () => {
    const ended = await persistable([REPLY]);
    await tx(async (trx) =>
      store.failTurn(
        trx,
        expectDefined(await store.lockConversationForTurn(trx, ended.prep.conversationId), "lock"),
        ended.turn.executionKey,
        "internal",
      ),
    );

    const outcome = await persistTurnRows(ended.deps, {
      turnId: ended.turnId,
      targets: TARGETS,
      streamed: [],
    });

    expect(outcome).toEqual({ kind: "turn_failed" });
    expect(await rowsAfter(ended.userMessageId)).toEqual([]);
    expect(ended.deliveries).toEqual([]);
  });

  describe("the in-turn head check", () => {
    it.each([
      { source: "scheduled", site: "iteration" },
      { source: "pipeline", site: "stage" },
    ])(
      "heads a $source turn whose requests diverge as diverged and counts it once under site $site, a retry adding nothing",
      async ({ source, site }) => {
        const add = vi.spyOn(promptPrefixViolations, "add");
        const ended = await persistable([TOOL_ROUND, TOOL_ROUND, TOOL_ROUND, REPLY]);
        if (source === "pipeline") await makePipelineTurn(db, ended.turnId);
        // Two breaks, the second over the iterations after the first.
        await divergeHead(ended.turnId, 1);
        await divergeHead(ended.turnId, 3);
        const args = { turnId: ended.turnId, targets: TARGETS, streamed: [] };

        await persistTurnRows(ended.deps, args);
        await persistTurnRows(ended.deps, args);
        // An attempt that read the turn open before the commit builds the reply and writes nothing.
        vi.spyOn(store, "getTurn").mockResolvedValueOnce(ended.turn);
        await persistTurnRows(ended.deps, args);

        expect(await headStatuses(ended.userMessageId)).toEqual(Array(4).fill("diverged"));
        expect(add.mock.calls).toEqual([[1, { site }]]);
      },
    );

    it("counts by the attempt that commits when the one before it rolled back", async () => {
      const add = vi.spyOn(promptPrefixViolations, "add");
      const ended = await persistable([TOOL_ROUND, REPLY]);
      await divergeHead(ended.turnId, 1);
      const args = { turnId: ended.turnId, targets: TARGETS, streamed: [] };
      vi.spyOn(store, "completeTurn").mockRejectedValueOnce(new Error("connection lost"));

      await expect(persistTurnRows(ended.deps, args)).rejects.toThrow("connection lost");
      expect(add).not.toHaveBeenCalled();
      await persistTurnRows(ended.deps, args);

      expect(add.mock.calls).toEqual([[1, { site: "iteration" }]]);
    });

    it("counts the divergence of a turn its own compaction heads compacted", async () => {
      const add = vi.spyOn(promptPrefixViolations, "add");
      const ended = await persistable([TOOL_ROUND, REPLY], {
        history: FOUR_EXCHANGES,
        beforePrepare: (prep) => {
          prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
          prep.chat.mockResolvedValueOnce(summaryResponse("a summary", "max_tokens"));
        },
      });
      await divergeHead(ended.turnId, 1);

      await persistTurnRows(ended.deps, { turnId: ended.turnId, targets: TARGETS, streamed: [] });

      expect(await headStatuses(ended.userMessageId)).toEqual(["compacted", "compacted"]);
      expect(add.mock.calls).toEqual([[1, { site: "iteration" }]]);
    });

    it("counts nothing for a degrade whose request carried a continuation prompt the turn does not keep", async () => {
      const add = vi.spyOn(promptPrefixViolations, "add");
      const text = "Please complete your response.";
      const ended = await persistable([
        TOOL_ROUND,
        {
          frames: [],
          stopReason: "end_turn",
          verdict: {
            kind: "repair",
            subtype: "empty_end_turn",
            instructions: { kind: "continuation_prompt", text },
          },
        },
        REFUSAL,
      ]);
      const continuation = [
        { role: "user", content: [{ type: "text", text, harness: "continuation" }] },
      ];
      await db.execute(
        sql`UPDATE turn_iterations SET outcome = jsonb_set(outcome, '{syntheticMessages}', ${JSON.stringify(continuation)}::jsonb) WHERE turn_id = ${ended.turnId} AND iteration = 2`,
      );
      await tx((trx) =>
        store.setIterationApology(trx, { turnId: ended.turnId, iteration: 3, apology: "Sorry." }),
      );

      await persistTurnRows(ended.deps, { turnId: ended.turnId, targets: TARGETS, streamed: [] });

      expect(await headStatuses(ended.userMessageId)).toEqual(["intact", "intact"]);
      expect(add).not.toHaveBeenCalled();
    });

    it("leaves the next turn an epoch to open and nothing to count", async () => {
      const add = vi.spyOn(promptPrefixViolations, "add");
      const ended = await persistable([TOOL_ROUND, REPLY]);
      await divergeHead(ended.turnId, 1);
      await persistTurnRows(ended.deps, { turnId: ended.turnId, targets: TARGETS, streamed: [] });

      expect(await epochsAfterNextTurn(ended)).toEqual(["first_turn", "prefix_violation"]);
      expect(add.mock.calls).toEqual([[1, { site: "iteration" }]]);
    });

    it("leaves a history that changes after the last request to the next turn's check", async () => {
      const add = vi.spyOn(promptPrefixViolations, "add");
      const ended = await persistable([TOOL_ROUND, REPLY]);
      await db
        .update(messages)
        .set({ content: "another question" })
        .where(eq(messages.id, expectDefined(ended.historyIds[0], "history row")));
      await persistTurnRows(ended.deps, { turnId: ended.turnId, targets: TARGETS, streamed: [] });

      expect(await headStatuses(ended.userMessageId)).toEqual(["intact", "intact"]);
      expect(await epochsAfterNextTurn(ended)).toEqual(["first_turn", "prefix_violation"]);
      expect(add.mock.calls).toEqual([[1, { site: "turn" }]]);
    });
  });
});
