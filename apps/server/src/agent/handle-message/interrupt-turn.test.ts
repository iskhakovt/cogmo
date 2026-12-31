import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Database, Transaction, Transactor } from "../../db/index.js";
import type { ContentFrame, Message } from "../../llm/types.js";
import { logger } from "../../logger.js";
import { promptPrefixViolations } from "../../metrics.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { endedTurn, type ScriptStep } from "../../test/turn-ending.js";
import { admitScheduledTurn, completeWithReply } from "../../test/turn-preparation.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import type { AttachmentReader } from "../attachments/attachment-reader.js";
import { UNKNOWN_TOOL_RESULT } from "../loop/control.js";
import { DrizzleAgentStore } from "../store/index.js";
import {
  conversations,
  type FrozenTurnInputsValue,
  type MessageRole,
  messages,
  systemPromptSnapshots,
  turnInputs,
  turnIterations,
  turns,
  turnToolResults,
} from "../store/schema.js";
import type { StoredContent } from "../stored-content.js";
import { rowHeads } from "../transcript-head.js";
import { recordTurnUserMessage } from "../turn/record-turn-user-message.js";
import { type InterruptTurnDeps, interruptTurn } from "./interrupt-turn.js";
import { prepareTurn } from "./prepare-turn.js";
import { rebuildTurnViewAt } from "./rebuild-turn-view.js";
import { INTERRUPT_NOTICE_BLOCK, replayInterruptedTurn } from "./replay-interrupted-turn.js";
import { frozenTools } from "./replay-turn-ending.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();
const owedEventStore = new DrizzleOwedEventStore();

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
const CLOSING: Message = { role: "assistant", content: [INTERRUPT_NOTICE_BLOCK] };

function deps() {
  return {
    runInTx: tx,
    agentStore: store,
    transportStore: new DrizzleTransportStore(),
    owedEvents: owedEventStore,
    relay: { wake: vi.fn(async () => undefined) },
  } satisfies InterruptTurnDeps;
}

/** Ask the turn to stop, as routing does; past the store, since the fixtures admit `scheduled` turns. */
async function request(turnId: string): Promise<void> {
  await db
    .update(turns)
    .set({ batchSource: "user", interruptWakeId: `inbound-ready-${randomUUID()}` })
    .where(eq(turns.id, turnId));
}

/** Iteration 2 under lease 1, claimed before the request: a claim refuses a requested turn. */
const SECOND = { iteration: 2, lease: 1 };

/**
 * A prepared turn after `history` whose loop ran `TOOL_ROUND` then `REPLY`
 * live, its rows kept through iteration `keep`, then `beforeRequest`'s
 * writes, carrying a request.
 */
async function preparedTurn(
  keep: number,
  opts: {
    beforeRequest?: (turnId: string) => Promise<unknown>;
    history?: ReadonlyArray<{ role: MessageRole; content: StoredContent }>;
  } = {},
) {
  const ended = await endedTurn(
    db,
    tx,
    [TOOL_ROUND, REPLY],
    opts.history === undefined ? {} : { history: opts.history },
  );
  await db
    .delete(turnToolResults)
    .where(and(eq(turnToolResults.turnId, ended.turnId), gt(turnToolResults.iteration, keep)));
  await db
    .delete(turnIterations)
    .where(and(eq(turnIterations.turnId, ended.turnId), gt(turnIterations.iteration, keep)));
  await opts.beforeRequest?.(ended.turnId);
  await request(ended.turnId);
  const args = { conversationId: ended.prep.conversationId, turnId: ended.turnId, generation: 0 };
  return { ...ended, args, deps: deps() };
}

function claimSecond(turnId: string) {
  return tx((trx) => store.claimIteration(trx, { turnId, ...SECOND }));
}

/** The deps as the activity binds them, the boot's attachment reader among them. */
type ActivityDeps = InterruptTurnDeps & { attachmentReader: AttachmentReader };

/** `deps` carrying `reader`, as the activity's do. */
function withReader(d: InterruptTurnDeps, reader: AttachmentReader): ActivityDeps {
  return { ...d, attachmentReader: reader };
}

/** A reader that fails on every read: object storage unreachable. */
const UNREACHABLE: AttachmentReader = {
  readBase64: async () => {
    throw new Error("object storage unreachable");
  },
};

/** A reader that serves every object, as the activity's reader does with storage up. */
const SERVING: AttachmentReader = { readBase64: async () => ok("AAEC") };

/** A reader that finds no object. */
const NOTHING: AttachmentReader = { readBase64: async () => err({ kind: "missing" }) };

const PHOTO = {
  type: "image_ref",
  path: "normalized/photo.jpg",
  mediaType: "image/jpeg",
  width: 10,
  height: 10,
  bytes: 100,
  original: { path: "inbound/photo.heic", mediaType: "image/heic" },
} as const;
const REPORT = {
  type: "document_ref",
  path: "inbound/report.pdf",
  mediaType: "application/pdf",
  name: "report.pdf",
  bytes: 2_000,
} as const;
const ATTACHED_HISTORY: ReadonlyArray<{ role: MessageRole; content: StoredContent }> = [
  { role: "user", content: [{ type: "text", text: "look at these" }, PHOTO, REPORT] },
  { role: "assistant", content: [{ type: "text", text: "seen both" }] },
];

/**
 * A prepared turn whose history and own row carry an image and a file,
 * stopped after its tool round; with `compacted`, its inputs pin a view
 * rewrite that keeps the history from its assistant row on, under a summary.
 */
async function attachedTurn(compacted: boolean) {
  const turn = await preparedTurn(1, { history: ATTACHED_HISTORY });
  // Past the store: the turn's own row as arrival writes one with attachments.
  await db
    .update(messages)
    .set({ content: [{ type: "text", text: "and this one" }, PHOTO, REPORT] })
    .where(eq(messages.id, turn.userMessageId));
  const inputs: FrozenTurnInputsValue = compacted
    ? {
        ...turn.inputs,
        pins: {
          ...turn.inputs.pins,
          viewRewrite: {
            summary: "A photo and a report were shared.",
            keptFromMessageId: expectDefined(turn.historyIds[1], "assistant row"),
          },
        },
      }
    : turn.inputs;
  await db.update(turnInputs).set({ inputs }).where(eq(turnInputs.turnId, turn.turnId));
  return { ...turn, inputs };
}

/** What the kept rows' heads take from the view `reader` renders: h₀, the view's length, its history start. */
async function headView(turn: Awaited<ReturnType<typeof attachedTurn>>, reader: AttachmentReader) {
  const { transcript, historyStart } = await rebuildTurnViewAt(
    { ...turn.prep.deps, attachmentReader: reader },
    {
      conversationId: turn.args.conversationId,
      userMessageId: turn.userMessageId,
      inputs: turn.inputs,
      log: logger,
    },
  );
  return {
    view: { base: transcript.base, historyLength: transcript.messages.length, historyStart },
    messages: transcript.messages,
  };
}

/** The rows after the turn's user row, in order. */
async function rowsAfter(conversationId: string, userMessageId: string) {
  return db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), gt(messages.id, userMessageId)))
    .orderBy(asc(messages.id));
}

/** The conversation's epochs' reasons, oldest first. */
async function epochReasons(conversationId: string) {
  const rows = await db
    .select({ reason: systemPromptSnapshots.reason })
    .from(systemPromptSnapshots)
    .where(eq(systemPromptSnapshots.conversationId, conversationId))
    .orderBy(asc(systemPromptSnapshots.id));
  return rows.map((row) => row.reason);
}

async function readTurn(turnId: string) {
  return expectDefined(await tx((trx) => store.getTurn(trx, turnId)), "turn");
}

async function writeUserRow(conversationId: string, turnId: string): Promise<string> {
  const turn = await readTurn(turnId);
  const { profileId } = expectDefined(
    (await db.select().from(conversations).where(eq(conversations.id, conversationId)))[0],
    "conversation",
  );
  const recorded = await recordTurnUserMessage(
    { runInTx: tx, turnStore: store, transcriptStore: store },
    {
      conversationId,
      turnId,
      generation: turn.pauses,
      origin: { kind: "unclassed" },
      row: {
        profileId,
        model: "user-row-model",
        content: "question",
        lastInboundMessageId: expectDefined(turn.inboundIds[0], "inbound"),
      },
    },
  );
  return expectOk(recorded).userMessageId;
}

/** A requested turn with no user row, on a fresh conversation. */
async function bareTurn() {
  const conv = await seedConversation(tx);
  const turnId = await admitScheduledTurn(db, tx, conv.conversationId, "question");
  await request(turnId);
  return { conv, turnId, args: { conversationId: conv.conversationId, turnId, generation: 0 } };
}

describe("interruptTurn", () => {
  it("releases a turn stopped before its user row", async () => {
    const { turnId, args } = await bareTurn();
    const d = deps();

    expect(expectOk(await interruptTurn(d, args))).toEqual({ kind: "released" });
    expect(await readTurn(turnId)).toMatchObject({ status: "failed", failureKind: "released" });
    expect(d.relay.wake).toHaveBeenCalledTimes(1);
    expect(expectOk(await interruptTurn(deps(), args))).toEqual({ kind: "released" });
    expect(await db.select().from(owedEvents)).toHaveLength(1);
  });

  it("keeps the user row and the closing row of a prepared turn with no iteration", async () => {
    const turn = await preparedTurn(0);

    expect(expectOk(await interruptTurn(turn.deps, turn.args))).toEqual({ kind: "interrupted" });

    const [closing, ...more] = await rowsAfter(turn.args.conversationId, turn.userMessageId);
    expect(more).toEqual([]);
    expect(closing).toMatchObject({
      role: "assistant",
      content: [INTERRUPT_NOTICE_BLOCK],
      profileId: turn.inputs.snapshot.profileId,
      model: turn.inputs.snapshot.model,
      transcriptHead: null,
    });
    expect(await readTurn(turn.turnId)).toMatchObject({
      status: "interrupted",
      replyMessageId: expectDefined(closing, "closing row").id,
    });
    expect(turn.deps.relay.wake).not.toHaveBeenCalled();
  });

  it("keeps a completed tool round and the closing row after it, each assistant row with its head", async () => {
    const turn = await preparedTurn(1);

    expect(expectOk(await interruptTurn(turn.deps, turn.args))).toEqual({ kind: "interrupted" });

    const [round, results] = turn.result.newMessages;
    const kept = [expectDefined(round, "round"), expectDefined(results, "results"), CLOSING];
    const heads = rowHeads(
      { ...turn.result.requests, sent: turn.result.requests.sent.slice(0, 1) },
      kept,
      { historyStart: turn.view.historyStart, compacted: false },
    );
    const rows = await rowsAfter(turn.args.conversationId, turn.userMessageId);
    expect(rows.map((r) => r.role)).toEqual(["assistant", "user", "assistant"]);
    expect(rows.at(-1)?.content).toEqual([INTERRUPT_NOTICE_BLOCK]);
    expect(rows.map((r) => r.transcriptHead)).toEqual(heads);
    expect(heads[2]).not.toBeNull();
  });

  it("makes the closing copy the second block of a stored fragment's row", async () => {
    const turn = await preparedTurn(1, { beforeRequest: claimSecond });
    const sent = expectDefined(turn.result.requests.sent[0], "first request");
    await tx(async (trx) => {
      await store.recordInterruptedFragment(trx, {
        turnId: turn.turnId,
        ...SECOND,
        fragment: {
          kind: "partial",
          emitted: { text: "Half an ans", toolUseIds: [] },
          head: { length: sent.length + 2, digest: "a".repeat(64) },
        },
      });
    });

    expect(expectOk(await interruptTurn(turn.deps, turn.args))).toEqual({ kind: "interrupted" });

    const rows = await rowsAfter(turn.args.conversationId, turn.userMessageId);
    expect(rows).toHaveLength(3);
    expect(rows.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Half an ans" }, INTERRUPT_NOTICE_BLOCK],
      transcriptHead: expect.objectContaining({ length: sent.length + 3 }),
    });
  });

  it("heads the kept rows diverged when the fragment's request does not extend the one before it, counting once across a rolled-back write and a replay", async () => {
    const add = vi.spyOn(promptPrefixViolations, "add");
    const turn = await preparedTurn(1, { beforeRequest: claimSecond });
    const sent = expectDefined(turn.result.requests.sent[0], "first request");
    await tx((trx) =>
      store.recordInterruptedFragment(trx, {
        turnId: turn.turnId,
        ...SECOND,
        fragment: {
          kind: "partial",
          emitted: { text: "Half an ans", toolUseIds: [] },
          head: { length: sent.length + 2, digest: "a".repeat(64) },
        },
      }),
    );
    vi.spyOn(store, "interruptTurn").mockRejectedValueOnce(new Error("connection lost"));

    await expect(interruptTurn(turn.deps, turn.args)).rejects.toThrow("connection lost");
    expect(add).not.toHaveBeenCalled();
    expectOk(await interruptTurn(turn.deps, turn.args));
    expectOk(await interruptTurn(turn.deps, turn.args));

    const rows = await rowsAfter(turn.args.conversationId, turn.userMessageId);
    expect(rows.map((r) => r.transcriptHead?.status)).toEqual(["diverged", undefined, "diverged"]);
    expect(add.mock.calls).toEqual([[1, { site: "iteration" }]]);
  });

  it("heads a turn with attachments intact, counting nothing, when its requests extend one another", async () => {
    const add = vi.spyOn(promptPrefixViolations, "add");
    // Both iterations' heads chain from a view holding the attachments' bytes.
    const turn = await preparedTurn(2, { history: ATTACHED_HISTORY });

    expectOk(await interruptTurn(withReader(turn.deps, UNREACHABLE), turn.args));

    const rows = await rowsAfter(turn.args.conversationId, turn.userMessageId);
    expect(rows.map((r) => r.transcriptHead?.status)).toEqual(["intact", undefined, "intact"]);
    expect(add).not.toHaveBeenCalled();
  });

  it("closes an iteration no attempt acknowledged with an empty fragment, the closing row alone", async () => {
    const turn = await preparedTurn(1, { beforeRequest: claimSecond });

    expect(expectOk(await interruptTurn(turn.deps, turn.args))).toEqual({ kind: "interrupted" });

    const iteration = await tx((trx) => store.getTurnIteration(trx, turn.turnId, 2));
    expect(iteration).toMatchObject({
      status: "interrupted",
      outcome: { kind: "partial", emitted: { text: "", toolUseIds: [] } },
    });
    const rows = await rowsAfter(turn.args.conversationId, turn.userMessageId);
    expect(rows).toHaveLength(3);
    expect(rows.at(-1)?.content).toEqual([INTERRUPT_NOTICE_BLOCK]);
  });

  it("closes an awaiting tool round at the turn's generation, logging a run whose generation differs", async () => {
    const turn = await preparedTurn(1, {
      beforeRequest: async (turnId) => {
        const first = expectDefined(
          await tx((trx) => store.getTurnIteration(trx, turnId, 1)),
          "iteration 1",
        );
        if (first.status !== "completed") throw new Error(`iteration 1 is ${first.status}`);
        const at = { turnId, ...SECOND };
        await tx(async (trx) => {
          await store.claimIteration(trx, at);
          await store.recordIterationOutcome(trx, {
            ...at,
            verdict: {
              status: "awaiting_tools",
              intercepted: [],
              outcome: {
                ...first.outcome,
                content: [
                  { type: "tool_use", id: "t2", name: "tool_a", input: { q: "y" } },
                  { type: "tool_use", id: "t3", name: "tool_a", input: { q: "z" } },
                ],
                head: { length: first.outcome.head.length + 2, digest: "b".repeat(64) },
              },
            },
          });
          await store.startToolCall(trx, { ...at, position: 0 });
        });
      },
    });
    // Past the store: the turn paused twice and resumed, which the run never saw.
    await db.update(turns).set({ pauses: 2 }).where(eq(turns.id, turn.turnId));
    const error = vi.spyOn(logger, "error");

    expect(expectOk(await interruptTurn(turn.deps, turn.args))).toEqual({ kind: "interrupted" });

    expect(error).toHaveBeenCalledWith(
      { conversationId: turn.args.conversationId, turnId: turn.turnId, generation: 0, pauses: 2 },
      expect.any(String),
    );
    const results = await db
      .select()
      .from(turnToolResults)
      .where(and(eq(turnToolResults.turnId, turn.turnId), eq(turnToolResults.iteration, 2)))
      .orderBy(asc(turnToolResults.position));
    expect(results).toMatchObject([
      { position: 0, status: "settled", outcome: { kind: "unknown" }, lease: 1 },
      { position: 1, status: "synthetic", syntheticReason: "not_started", lease: 29 },
    ]);
    const rows = await rowsAfter(turn.args.conversationId, turn.userMessageId);
    expect(rows.map((r) => r.role)).toEqual([
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(rows[3]?.content).toEqual([
      expect.objectContaining({ toolUseId: "t2", content: UNKNOWN_TOOL_RESULT }),
      expect.objectContaining({ toolUseId: "t3" }),
    ]);
  });

  it("keeps a reply committed before the request with its head, the closing copy its last block, and the next turn's head check holds it", async () => {
    const turn = await preparedTurn(2);

    expect(expectOk(await interruptTurn(turn.deps, turn.args))).toEqual({ kind: "interrupted" });

    const [round, results, reply] = turn.result.newMessages;
    const kept: Message[] = [
      expectDefined(round, "round"),
      expectDefined(results, "results"),
      { role: "assistant", content: [{ type: "text", text: "Done." }, INTERRUPT_NOTICE_BLOCK] },
    ];
    expect(expectDefined(reply, "reply").content).toEqual([{ type: "text", text: "Done." }]);
    const heads = rowHeads(turn.result.requests, kept, {
      historyStart: turn.view.historyStart,
      compacted: false,
    });
    const rows = await rowsAfter(turn.args.conversationId, turn.userMessageId);
    expect(rows.map((r) => r.content)).toEqual(kept.map((m) => m.content));
    expect(rows.map((r) => r.transcriptHead)).toEqual(heads);
    expect(heads[2]).toMatchObject({ length: turn.result.requests.historyLength + 3 });
    expect(await readTurn(turn.turnId)).toMatchObject({
      status: "interrupted",
      replyMessageId: expectDefined(rows[2], "reply row").id,
    });

    // The next turn's check compares its history with the reply row's head, under `throw`.
    const next = await admitScheduledTurn(db, tx, turn.args.conversationId, "question 3");
    expectOk(await prepareTurn(turn.prep.deps, { turnId: next, generation: 0 }));
    expect(await epochReasons(turn.args.conversationId)).toEqual(["first_turn"]);
  });

  it("keeps the iterations before a degrade committed before the request and none of its output, the closing row alone", async () => {
    const turn = await preparedTurn(1, {
      beforeRequest: async (turnId) => {
        const at = { turnId, ...SECOND };
        await tx(async (trx) => {
          await store.claimIteration(trx, at);
          await store.recordIterationOutcome(trx, {
            ...at,
            verdict: {
              status: "degraded",
              reason: "refusal",
              outcome: { kind: "partial", emitted: { text: "I won't", toolUseIds: [] } },
            },
          });
        });
      },
    });

    expect(expectOk(await interruptTurn(turn.deps, turn.args))).toEqual({ kind: "interrupted" });

    const rows = await rowsAfter(turn.args.conversationId, turn.userMessageId);
    expect(rows.map((r) => r.role)).toEqual(["assistant", "user", "assistant"]);
    expect(rows.at(-1)?.content).toEqual([INTERRUPT_NOTICE_BLOCK]);
    expect(JSON.stringify(rows)).not.toContain("I won't");
    expect(await tx((trx) => store.getTurnIteration(trx, turn.turnId, 2))).toMatchObject({
      status: "degraded",
      apology: null,
    });
    expect(await readTurn(turn.turnId)).toMatchObject({ status: "interrupted" });
  });

  it("returns interrupted on a replay, writing no second closing row", async () => {
    const turn = await preparedTurn(1);
    expectOk(await interruptTurn(turn.deps, turn.args));

    expect(expectOk(await interruptTurn(deps(), turn.args))).toEqual({ kind: "interrupted" });
    expect(await rowsAfter(turn.args.conversationId, turn.userMessageId)).toHaveLength(3);
  });

  it("returns terminal for a turn that completed first, writing nothing", async () => {
    const { conv, turnId, args } = await bareTurn();
    await writeUserRow(conv.conversationId, turnId);
    await completeWithReply(tx, conv, turnId, [{ type: "text", text: "Done." }]);

    expect(expectOk(await interruptTurn(deps(), args))).toEqual({
      kind: "terminal",
      status: "completed",
    });
    expect(await db.select().from(messages)).toHaveLength(2);
  });

  it("touches no cooldown the stopped turn probed", async () => {
    const turn = await preparedTurn(1);
    const cooldown = {
      lastErroredAt: "2026-10-01T08:00:00.000Z",
      cooldownSeconds: 60,
      consecutiveFailures: 1,
    };
    await db
      .update(conversations)
      .set({ cooldownState: cooldown })
      .where(eq(conversations.id, turn.args.conversationId));
    await db
      .update(turns)
      .set({ probedCooldownEpoch: cooldown.lastErroredAt })
      .where(eq(turns.id, turn.turnId));

    expect(expectOk(await interruptTurn(turn.deps, turn.args))).toEqual({ kind: "interrupted" });
    const [conv] = await db
      .select({ cooldownState: conversations.cooldownState })
      .from(conversations)
      .where(eq(conversations.id, turn.args.conversationId));
    expect(conv).toEqual({ cooldownState: cooldown });
  });

  it("reads and builds again for a user row written after its read, keeping it", async () => {
    const { conv, turnId, args } = await bareTurn();
    let reads = 0;
    async function runInTx<T>(cb: (trx: Transaction) => Promise<T>): Promise<T> {
      const result = await tx(cb);
      // Between the first read and the exit's lock: a late attempt writes the user row.
      if (++reads === 1) await writeUserRow(conv.conversationId, turnId);
      return result;
    }
    const d = { ...deps(), runInTx };

    expect(expectOk(await interruptTurn(d, args))).toEqual({ kind: "interrupted" });
    expect(await readTurn(turnId)).toMatchObject({ status: "interrupted" });
    const [, closing] = await db.select().from(messages).orderBy(asc(messages.id));
    expect(closing).toMatchObject({ content: [INTERRUPT_NOTICE_BLOCK], model: "user-row-model" });
  });

  it.each([
    { name: "a view as its rows render", compacted: false },
    { name: "a compacted view", compacted: true },
  ])(
    "writes the heads a serving reader gives, for $name with attachments in its history and its own row",
    async ({ compacted }) => {
      const turn = await attachedTurn(compacted);
      const served = await headView(turn, SERVING);
      const unread = await headView(turn, NOTHING);
      // The two renders differ in every attachment's block, and nowhere the heads read.
      expect(served.messages).not.toEqual(unread.messages);
      expect(JSON.stringify(served.messages)).toContain('"type":"image"');
      expect(JSON.stringify(served.messages)).toContain('"type":"document"');
      expect(unread.view).toEqual(served.view);

      expect(expectOk(await interruptTurn(withReader(turn.deps, UNREACHABLE), turn.args))).toEqual({
        kind: "interrupted",
      });

      const replayed = replayInterruptedTurn(
        await tx((trx) => store.listTurnIterations(trx, turn.turnId)),
        frozenTools(turn.inputs),
      );
      const heads = rowHeads(
        { ...served.view, sent: replayed.sent, diverged: replayed.diverged, violatedAt: null },
        replayed.kept,
        { historyStart: served.view.historyStart, compacted },
      );
      const rows = await rowsAfter(turn.args.conversationId, turn.userMessageId);
      expect(rows.map((r) => r.transcriptHead)).toEqual(heads);
      expect(heads.filter((head) => head !== null)).not.toEqual([]);
      if (compacted) expect(heads.at(-1)?.status).toBe("compacted");
    },
  );

  it("stores the kept rows from the iterations: no placeholder reaches a row, and the history keeps its refs", async () => {
    const turn = await attachedTurn(false);
    const before = await db
      .select({ id: messages.id, content: messages.content })
      .from(messages)
      .where(eq(messages.conversationId, turn.args.conversationId))
      .orderBy(asc(messages.id));

    expectOk(await interruptTurn(withReader(turn.deps, SERVING), turn.args));

    const all = await db
      .select({ id: messages.id, content: messages.content })
      .from(messages)
      .where(eq(messages.conversationId, turn.args.conversationId))
      .orderBy(asc(messages.id));
    expect(all.slice(0, before.length)).toEqual(before);
    const [round, results] = turn.result.newMessages;
    expect(all.slice(before.length).map((row) => row.content)).toEqual([
      expectDefined(round, "round").content,
      expectDefined(results, "results").content,
      [INTERRUPT_NOTICE_BLOCK],
    ]);
    expect(JSON.stringify(all)).not.toContain("could not be read");
    expect(JSON.stringify(all)).not.toContain("no longer attached");
  });

  it("commits through object storage being down: the rebuild reads no attachment", async () => {
    const turn = await attachedTurn(false);

    expect(expectOk(await interruptTurn(withReader(turn.deps, UNREACHABLE), turn.args))).toEqual({
      kind: "interrupted",
    });
    expect(await readTurn(turn.turnId)).toMatchObject({ status: "interrupted" });
  });

  it("reads the turn and rebuilds its view under the exit's lock_timeout and statement_timeout", async () => {
    const turn = await attachedTurn(false);
    const SettingsSchema = z.object({
      rows: z.array(z.object({ lock: z.string(), statement: z.string() })),
    });
    const seen: Array<{ lock: string; statement: string } | undefined> = [];
    const runInTx: Transactor = (cb) =>
      tx(async (trx) => {
        const result = await cb(trx);
        const settings = await trx.execute(
          sql`SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement`,
        );
        seen.push(SettingsSchema.parse(settings).rows[0]);
        return result;
      });

    expectOk(await interruptTurn(withReader({ ...turn.deps, runInTx }, SERVING), turn.args));

    // The turn's read, the epoch, the history, then the exit write.
    expect(seen.length).toBeGreaterThanOrEqual(4);
    expect(new Set(seen.map((s) => JSON.stringify(s)))).toEqual(
      new Set([JSON.stringify({ lock: "2s", statement: "5s" })]),
    );
  });

  it("throws after three builds of a turn that moves under every read, writing nothing", async () => {
    const { conv, turnId, args } = await bareTurn();
    await writeUserRow(conv.conversationId, turnId);
    const real = store.getTurn.bind(store);
    const getTurn = vi.spyOn(store, "getTurn").mockImplementation(async (trx, id) => {
      const found = await real(trx, id);
      // Every read finds the turn without the user row the exit's lock finds.
      return found?.status === "open" ? { ...found, userMessageId: null } : found;
    });

    await expect(interruptTurn(deps(), args)).rejects.toThrow("moved under 3 builds");
    expect(getTurn).toHaveBeenCalledTimes(3);
    getTurn.mockRestore();
    expect(await readTurn(turnId)).toMatchObject({ status: "open" });
    expect(await db.select().from(messages)).toHaveLength(1);
  });
});
