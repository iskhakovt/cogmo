import { asc, gt } from "drizzle-orm";
import * as R from "remeda";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import type { ContentFrame } from "../../llm/types.js";
import { agentIterations } from "../../metrics.js";
import { expectDefined } from "../../test/assertions.js";
import { fakeReplyDeliveries } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { endedTurn, type ScriptStep } from "../../test/turn-ending.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import type { AgentLoopResult } from "../loop.js";
import { DrizzleAgentStore } from "../store/index.js";
import { messages } from "../store/schema.js";
import { toStoredMessage } from "../stored-content.js";
import { rowHeads } from "../transcript-head.js";
import { type PersistTurnRowsDeps, persistTurnRows } from "./persist-turn-rows.js";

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
const REFUSAL: ScriptStep = {
  frames: [say("I won't")],
  stopReason: "refusal",
  partial: "refusal",
};

const EPOCH = "2026-10-01T08:00:00.000Z";

/** {@link endedTurn}, with the deps `persistTurnRows` runs on and the delivery rows it writes. */
async function persistable(script: ReadonlyArray<ScriptStep>, opts: { probed?: boolean } = {}) {
  const ended = await endedTurn(db, tx, script, opts.probed === true ? { probedEpoch: EPOCH } : {});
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
    relay: mock<PersistTurnRowsDeps["relay"]>(),
  };
  return { ...ended, deps, deliveries: deliveries.rows };
}

/** The rows the Inngest turn persists for `result`, the apology appended as `withDegradedReply` does. */
function inngestRows(result: AgentLoopResult, historyStart: string, apology: string | null) {
  const newMessages = [
    ...result.newMessages,
    ...(apology === null
      ? []
      : [{ role: "assistant" as const, content: [{ type: "text" as const, text: apology }] }]),
  ];
  const heads = rowHeads(result.requests, newMessages, { historyStart, compacted: false });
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

const TARGETS = [
  { sessionId: "s1", parts: ["text", "voice"] as const },
  { sessionId: "s2", parts: ["text"] as const },
];

describe("persistTurnRows", () => {
  it("persists the rows and heads the Inngest turn persists for the same loop, and completes the turn", async () => {
    const record = vi.spyOn(agentIterations, "record");
    const ended = await persistable([TOOL_ROUND, REPLY]);

    const outcome = await persistTurnRows(ended.deps, {
      turnId: ended.turnId,
      targets: TARGETS,
      streamedSessionIds: ["s1"],
    });

    const replyMessageId = expectDefined(
      await tx(async (trx) => {
        const turn = await store.getTurn(trx, ended.turnId);
        return turn?.status === "completed" ? turn.replyMessageId : undefined;
      }),
      "completed turn",
    );
    expect(outcome).toEqual({ kind: "persisted", replyMessageId, clearedCooldownEpoch: null });
    const persisted = await rowsAfter(ended.userMessageId);
    expect(persisted).toEqual(inngestRows(ended.result, ended.view.historyStart, null));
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
      streamedSessionIds: [],
    });

    expect(await rowsAfter(ended.userMessageId)).toEqual(
      inngestRows(ended.result, ended.view.historyStart, "Sorry."),
    );
  });

  it("refuses a degraded turn with no apology written", async () => {
    const ended = await persistable([REFUSAL]);

    await expect(
      persistTurnRows(ended.deps, {
        turnId: ended.turnId,
        targets: TARGETS,
        streamedSessionIds: [],
      }),
    ).rejects.toThrow(/no apology/);
    expect(await rowsAfter(ended.userMessageId)).toEqual([]);
  });

  it("returns the cleared epoch once, and on a replay the same reply with nothing written", async () => {
    const ended = await persistable([REPLY], { probed: true });
    const args = { turnId: ended.turnId, targets: TARGETS, streamedSessionIds: [] };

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
    const args = { turnId: ended.turnId, targets: TARGETS, streamedSessionIds: [] };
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
      streamedSessionIds: [],
    });

    expect(outcome).toEqual({ kind: "turn_failed" });
    expect(await rowsAfter(ended.userMessageId)).toEqual([]);
    expect(ended.deliveries).toEqual([]);
  });
});
