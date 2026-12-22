import { asc, gt } from "drizzle-orm";
import { ok } from "neverthrow";
import * as R from "remeda";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import type { ContentFrame } from "../../llm/types.js";
import { agentIterations } from "../../metrics.js";
import { expectDefined } from "../../test/assertions.js";
import { fakeReplyDeliveries } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { CASE_MEDIA, REPLY_DELIVERY_CASES } from "../../test/reply-delivery-cases.js";
import { endedTurn, type ScriptStep } from "../../test/turn-ending.js";
import { OVER_BUDGET, summaryResponse } from "../../test/turn-preparation.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { DrizzleAgentStore } from "../store/index.js";
import { messages } from "../store/schema.js";
import { type StoredContent, toStoredMessage } from "../stored-content.js";
import { historyStart } from "../system-prompt-snapshot.js";
import { ToolRegistry } from "../tools.js";
import { rowHeads } from "../transcript-head.js";
import { type PersistTurnRowsDeps, persistTurnRows } from "./persist-turn-rows.js";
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

describe("persistTurnRows", () => {
  it("persists the rows and heads the Inngest turn persists for the same loop, and completes the turn", async () => {
    const record = vi.spyOn(agentIterations, "record");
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
});
