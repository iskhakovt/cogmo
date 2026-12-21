import * as R from "remeda";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { Message } from "../../llm/types.js";
import { logger } from "../../logger.js";
import { agentIterations, promptPrefixViolations } from "../../metrics.js";
import { expectDefined } from "../../test/assertions.js";
import { FAKE_TX, fakeReplyDeliveries, turnFixture } from "../../test/factories.js";
import { fakeDurable } from "../../test/fake-durable.js";
import { CASE_MEDIA, REPLY_DELIVERY_CASES } from "../../test/reply-delivery-cases.js";
import type { ReplyTarget } from "../../transport/delivery-router.js";
import type { AgentLoopResult } from "../loop.js";
import type { CooldownState } from "../store/schema.js";
import type { Turn } from "../store/turns.js";
import { baseDigest, type LoopRequests, TranscriptHasher } from "../transcript-head.js";
import { type PersistTurnArgs, type PersistTurnDeps, persistTurn } from "./persist-turn.js";

const ELAPSED_COOLDOWN: CooldownState = {
  lastErroredAt: "2026-10-01T08:00:00.000Z",
  cooldownSeconds: 60,
  consecutiveFailures: 1,
};

const RESULT: AgentLoopResult = {
  text: "reply",
  messages: [],
  newMessages: [{ role: "assistant", content: [{ type: "text", text: "reply" }] }],
  usage: { inputTokens: 10, outputTokens: 5 },
  model: "model-a",
  iterations: 2,
  streamed: { text: "reply", toolUseIds: [] },
  degraded: { reason: "model returned an empty turn", subtype: "empty_end_turn" },
  requests: {
    base: baseDigest("system", []),
    historyLength: 1,
    sent: [],
    diverged: false,
    violatedAt: null,
  },
};

const ARGS: PersistTurnArgs = {
  conversationId: "conv",
  runId: "run-1",
  triggerInboundId: "in-2",
  snapshot: { profileId: "profile", model: "model-a" },
  turnId: "turn-1",
  maxInboundId: "in-2",
  result: RESULT,
  view: { historyStart: "m1", compacted: false },
  routing: { conversationId: "conv", isPrivate: true, routing: { kind: "broadcast" } },
  stream: { mediaSent: [], coveredSessionIds: [] },
  voiceMode: false,
  turnLogger: logger,
};

const LOCKED = { conversationId: "conv", cooldownState: ELAPSED_COOLDOWN, now: new Date() };

interface Setup {
  /** Step results from an earlier invocation, by step id. */
  memo?: Readonly<Record<string, unknown>>;
  /** The turn as the persist transaction finds it; open, probing the elapsed cooldown, by default. */
  turn?: Turn;
  /** Whether rows were deferred to the turn, so Complete owes a settlement wake. */
  owesWake?: boolean;
  /** The reply's targets; one text-only session by default. */
  targets?: ReadonlyArray<ReplyTarget>;
}

function setup(opts: Setup) {
  const agentStore = mock<PersistTurnDeps["agentStore"]>();
  const open: Turn = {
    ...turnFixture("open"),
    probedCooldownEpoch: ELAPSED_COOLDOWN.lastErroredAt,
  };
  agentStore.lockConversationForTurn.mockResolvedValue(LOCKED);
  agentStore.getTurn.mockResolvedValue(opts.turn ?? open);
  agentStore.insertMessages.mockResolvedValue({ id: "asst-new" });
  agentStore.completeTurn.mockResolvedValue({
    kind: "transitioned",
    turn: {
      ...turnFixture("completed"),
      settlementWake: opts.owesWake === true ? "owed" : "none",
    },
  });
  agentStore.clearCooldownEpoch.mockResolvedValue(true);
  const owedEvents = mock<PersistTurnDeps["owedEvents"]>();
  const relay = mock<PersistTurnDeps["relay"]>();
  relay.wake.mockResolvedValue(undefined);
  const transactions: string[] = [];
  const runInTx: Transactor = (cb) => {
    transactions.push("tx");
    return cb(FAKE_TX);
  };
  const step = fakeDurable({ memo: opts.memo ?? {} });
  const deliveries = fakeReplyDeliveries();
  const deliveryRouter = mock<PersistTurnDeps["deliveryRouter"]>();
  deliveryRouter.resolveReplyTargets.mockResolvedValue(
    opts.targets ?? [{ sessionId: "session-1", voice: false, batch: true }],
  );
  return {
    step,
    deps: {
      runInTx,
      agentStore,
      transportStore: deliveries.store,
      deliveryRouter,
      owedEvents,
      relay,
    },
    deliveries: deliveries.rows,
    deliveryRouter,
    agentStore,
    owedEvents,
    relay,
    transactions,
    emitted: () =>
      step
        .planned()
        .filter((s) => s.kind === "sendEvent")
        .map((s) => s.id),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

const BOTH_EMITS = ["emit-cooldown-cleared", "emit-conversation-degraded"];

describe("persistTurn", () => {
  it("completes the open turn with its rows, clears the epoch it probed, and emits what it settles", async () => {
    const record = vi.spyOn(agentIterations, "record");
    const { step, deps, agentStore, owedEvents, transactions, emitted } = setup({});

    const outcome = await persistTurn(step, deps, ARGS);

    expect(outcome).toEqual({
      kind: "persisted",
      messageId: "asst-new",
      clearedCooldownEpoch: ELAPSED_COOLDOWN.lastErroredAt,
    });
    expect(agentStore.lockConversationForTurn).toHaveBeenCalledWith(FAKE_TX, "conv");
    expect(agentStore.insertMessages).toHaveBeenCalledWith(
      FAKE_TX,
      expect.objectContaining({ conversationId: "conv", lastInboundMessageId: "in-2" }),
    );
    expect(agentStore.completeTurn).toHaveBeenCalledWith(FAKE_TX, LOCKED, "turn-1", "asst-new");
    expect(agentStore.clearCooldownEpoch).toHaveBeenCalledWith(
      FAKE_TX,
      LOCKED,
      ELAPSED_COOLDOWN.lastErroredAt,
    );
    expect(owedEvents.record).not.toHaveBeenCalled();
    // The rows, the turn and the cooldown share one transaction.
    expect(transactions).toHaveLength(1);
    expect(emitted()).toEqual(BOTH_EMITS);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("keeps a newer cooldown: no clear, no cleared event", async () => {
    const { step, deps, agentStore, emitted } = setup({});
    agentStore.clearCooldownEpoch.mockResolvedValue(false);

    expect(await persistTurn(step, deps, ARGS)).toMatchObject({ clearedCooldownEpoch: null });
    expect(emitted()).toEqual(["emit-conversation-degraded"]);
  });

  it("records the settlement wake in the transaction and wakes the relay after it", async () => {
    const { step, deps, owedEvents, relay } = setup({ owesWake: true });

    await persistTurn(step, deps, ARGS);

    expect(owedEvents.record).toHaveBeenCalledWith(FAKE_TX, [
      expect.objectContaining({
        name: "inbound/ready",
        id: "turn-settled-turn-1",
        data: {
          conversationId: "conv",
          triggerInboundId: null,
          origin: "settlement",
          turnId: "turn-1",
        },
      }),
    ]);
    expect(relay.wake).toHaveBeenCalledOnce();
  });

  it("writes nothing for a turn that failed while its run lived, and reports only the degradation", async () => {
    const record = vi.spyOn(agentIterations, "record");
    const { step, deps, agentStore, emitted } = setup({ turn: turnFixture("failed") });

    const outcome = await persistTurn(step, deps, ARGS);

    expect(outcome).toEqual({ kind: "turn_failed" });
    expect(agentStore.insertMessages).not.toHaveBeenCalled();
    expect(agentStore.clearCooldownEpoch).not.toHaveBeenCalled();
    // The degraded apology already streamed; the cooldown was not cleared.
    expect(emitted()).toEqual(["emit-conversation-degraded"]);
    // The loop ran in this attempt.
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("emits nothing for a failed turn that didn't degrade", async () => {
    const { step, deps, emitted } = setup({ turn: turnFixture("failed") });
    const undegraded = R.omit(RESULT, ["degraded"]);

    expect(await persistTurn(step, deps, { ...ARGS, result: undegraded })).toEqual({
      kind: "turn_failed",
    });
    expect(emitted()).toEqual([]);
  });

  it("returns the stored reply on a re-run after the commit, writing and recording nothing", async () => {
    const record = vi.spyOn(agentIterations, "record");
    const { step, deps, agentStore } = setup({ turn: turnFixture("completed") });

    const outcome = await persistTurn(step, deps, ARGS);

    expect(outcome).toEqual({
      kind: "persisted",
      messageId: "msg-reply-1",
      clearedCooldownEpoch: null,
    });
    expect(agentStore.insertMessages).not.toHaveBeenCalled();
    expect(agentStore.completeTurn).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("replays a persisted memo without reading the turn", async () => {
    const { step, deps, agentStore, emitted } = setup({
      memo: {
        "persist-new-messages": {
          kind: "persisted",
          messageId: "asst-new",
          clearedCooldownEpoch: ELAPSED_COOLDOWN.lastErroredAt,
        },
      },
    });

    expect(await persistTurn(step, deps, ARGS)).toMatchObject({ messageId: "asst-new" });
    expect(agentStore.getTurn).not.toHaveBeenCalled();
    expect(emitted()).toEqual(BOTH_EMITS);
  });

  it("replays a turn_failed memo without recording", async () => {
    const record = vi.spyOn(agentIterations, "record");
    const { step, deps, agentStore, emitted } = setup({
      memo: { "persist-new-messages": { kind: "turn_failed" } },
    });

    expect(await persistTurn(step, deps, ARGS)).toEqual({ kind: "turn_failed" });
    expect(agentStore.insertMessages).not.toHaveBeenCalled();
    expect(emitted()).toEqual(["emit-conversation-degraded"]);
    expect(record).not.toHaveBeenCalled();
  });

  it.each([{ kind: "lost" }, { id: "asst-legacy" }])(
    "rejects a memo of another shape: %o",
    async (memo) => {
      const { step, deps } = setup({ memo: { "persist-new-messages": memo } });

      await expect(persistTurn(step, deps, ARGS)).rejects.toThrow();
    },
  );

  describe("transcript heads", () => {
    const HISTORY: Message = { role: "user", content: "read a.txt" };
    const CALL: Message = {
      role: "assistant",
      content: [{ type: "tool_use", id: "t1", name: "read_file", input: { path: "a.txt" } }],
    };
    const OUTPUT: Message = {
      role: "user",
      content: [{ type: "tool_result", toolUseId: "t1", content: "contents" }],
    };
    const REPLY: Message = { role: "assistant", content: [{ type: "text", text: "done" }] };
    const BASE = baseDigest("system", []);

    /** A tool turn whose two requests sent the history, then the call and its output. */
    function toolTurn(overrides?: Partial<LoopRequests>): AgentLoopResult {
      const hasher = new TranscriptHasher();
      return {
        ...R.omit(RESULT, ["degraded"]),
        newMessages: [CALL, OUTPUT, REPLY],
        requests: {
          base: BASE,
          historyLength: 1,
          sent: [hasher.head(BASE, [HISTORY]), hasher.head(BASE, [HISTORY, CALL, OUTPUT])],
          diverged: false,
          violatedAt: null,
          ...overrides,
        },
      };
    }

    /** The rows `insertMessages` was given. */
    function insertedRows(agentStore: ReturnType<typeof setup>["agentStore"]) {
      const [, params] = expectDefined(agentStore.insertMessages.mock.calls[0], "insert");
      return params.messages;
    }

    it("writes each assistant row's head, extended through it, and none on user rows", async () => {
      const { step, deps, agentStore } = setup({});

      await persistTurn(step, deps, { ...ARGS, result: toolTurn() });

      const hasher = new TranscriptHasher();
      const head = (length: number) => ({
        ...hasher.head(BASE, [HISTORY, CALL, OUTPUT, REPLY].slice(0, length)),
        base: BASE,
        historyStart: "m1",
        status: "intact",
      });
      expect(insertedRows(agentStore)).toEqual([
        { role: "assistant", content: CALL.content, transcriptHead: head(2) },
        { role: "user", content: OUTPUT.content },
        { role: "assistant", content: REPLY.content, transcriptHead: head(4) },
      ]);
    });

    it("marks the heads compacted when the turn's compaction rewrote its view, even if diverged", async () => {
      const { step, deps, agentStore } = setup({});

      await persistTurn(step, deps, {
        ...ARGS,
        result: toolTurn({ diverged: true }),
        view: { historyStart: "m3", compacted: true },
      });

      const heads = insertedRows(agentStore).map((row) => row.transcriptHead);
      expect(heads).toEqual([
        expect.objectContaining({ status: "compacted", historyStart: "m3" }),
        undefined,
        expect.objectContaining({ status: "compacted", historyStart: "m3" }),
      ]);
    });

    it("marks the heads diverged when a request saw a diverging transformation", async () => {
      const { step, deps, agentStore } = setup({});

      await persistTurn(step, deps, { ...ARGS, result: toolTurn({ diverged: true }) });

      expect(insertedRows(agentStore).at(-1)?.transcriptHead?.status).toBe("diverged");
    });

    it("marks the heads diverged and counts the violation once when a replay rebuilt a request", async () => {
      const add = vi.spyOn(promptPrefixViolations, "add");
      const turnLogger = mock<typeof logger>();
      const { step, deps, agentStore } = setup({});

      await persistTurn(step, deps, { ...ARGS, turnLogger, result: toolTurn({ violatedAt: 2 }) });

      expect(insertedRows(agentStore).map((row) => row.transcriptHead?.status)).toEqual([
        "diverged",
        undefined,
        "diverged",
      ]);
      expect(add.mock.calls).toEqual([[1, { site: "iteration" }]]);
      expect(turnLogger.warn.mock.calls).toEqual([
        [{ site: "iteration", iteration: 2 }, expect.stringContaining("rebuilt a request")],
      ]);
    });

    it("counts no in-turn violation where the turn wrote no heads", async () => {
      const add = vi.spyOn(promptPrefixViolations, "add");
      const failed = setup({ turn: turnFixture("failed") });

      await persistTurn(failed.step, failed.deps, {
        ...ARGS,
        result: toolTurn({ violatedAt: 1 }),
      });
      expect(add).not.toHaveBeenCalled();

      const rerun = setup({ turn: turnFixture("completed") });
      await persistTurn(rerun.step, rerun.deps, { ...ARGS, result: toolTurn({ violatedAt: 1 }) });
      expect(add).not.toHaveBeenCalled();
    });

    it("counts nothing for a turn whose requests all matched, or on a memoized persist", async () => {
      const add = vi.spyOn(promptPrefixViolations, "add");
      const clean = setup({});
      await persistTurn(clean.step, clean.deps, { ...ARGS, result: toolTurn() });

      const replayed = setup({
        memo: {
          "persist-new-messages": {
            kind: "persisted",
            messageId: "asst-new",
            clearedCooldownEpoch: null,
          },
        },
      });
      await persistTurn(replayed.step, replayed.deps, {
        ...ARGS,
        result: toolTurn({ violatedAt: 1 }),
      });

      expect(add).not.toHaveBeenCalled();
    });

    it("writes no head after a request whose memo predates heads", async () => {
      const { step, deps, agentStore } = setup({});

      await persistTurn(step, deps, {
        ...ARGS,
        result: toolTurn({
          sent: [
            { length: 1, digest: null },
            { length: 3, digest: null },
          ],
        }),
      });

      expect(insertedRows(agentStore).map((row) => row.transcriptHead)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
    });
  });

  describe("reply deliveries", () => {
    const TWO_TARGETS = [
      { sessionId: "s-stream", voice: true, batch: true },
      { sessionId: "s-batch", voice: false, batch: true },
    ];

    /** The recorded rows, as `(session, part, status, reason)`. */
    function recorded(rows: ReturnType<typeof setup>["deliveries"]) {
      return rows.map(({ sessionId, part, status, reason }) => ({
        sessionId,
        part,
        status,
        reason,
      }));
    }

    it("records a row per target and part on the reply, owed by the run", async () => {
      const { step, deps, deliveries, deliveryRouter } = setup({ targets: TWO_TARGETS });

      await persistTurn(step, deps, {
        ...ARGS,
        stream: { mediaSent: [], coveredSessionIds: ["s-stream"] },
        voiceMode: true,
      });

      expect(deliveryRouter.resolveReplyTargets).toHaveBeenCalledWith(ARGS.routing);
      expect(recorded(deliveries)).toEqual([
        { sessionId: "s-stream", part: "text", status: "streamed", reason: null },
        { sessionId: "s-stream", part: "voice", status: "owed", reason: null },
        { sessionId: "s-batch", part: "text", status: "owed", reason: null },
      ]);
      expect(
        deliveries.every(
          (row) => row.replyMessageId === "asst-new" && row.ownerWorkflowId === "run-1",
        ),
      ).toBe(true);
    });

    it("records no voice row outside voice mode", async () => {
      const { step, deps, deliveries } = setup({ targets: TWO_TARGETS });

      await persistTurn(step, deps, {
        ...ARGS,
        stream: { mediaSent: [], coveredSessionIds: ["s-stream"] },
      });

      expect(recorded(deliveries).map(({ part }) => part)).toEqual(["text", "text"]);
    });

    it("skips the parts of a reply with no text as no_text", async () => {
      const { step, deps, deliveries } = setup({ targets: TWO_TARGETS });

      await persistTurn(step, deps, {
        ...ARGS,
        result: { ...RESULT, text: "" },
        stream: { mediaSent: [], coveredSessionIds: ["s-stream"] },
        voiceMode: true,
      });

      expect(recorded(deliveries)).toEqual([
        { sessionId: "s-stream", part: "text", status: "streamed", reason: null },
        { sessionId: "s-stream", part: "voice", status: "skipped", reason: "no_text" },
        { sessionId: "s-batch", part: "text", status: "skipped", reason: "no_text" },
      ]);
    });

    it("owes the text part of a reply with media and no text", async () => {
      const { step, deps, deliveries } = setup({});
      const image: Message[] = [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "generate_image", input: {} }],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: "t1",
              content: JSON.stringify({ path: "generated/a.png", mediaType: "image/png" }),
            },
          ],
        },
      ];

      await persistTurn(step, deps, {
        ...ARGS,
        result: { ...RESULT, text: "", newMessages: [...image, ...RESULT.newMessages] },
      });

      expect(recorded(deliveries)).toEqual([
        { sessionId: "session-1", part: "text", status: "owed", reason: null },
      ]);
    });

    it("owes no media-only text to a session whose stream already sent the media", async () => {
      const { step, deps, deliveries } = setup({ targets: TWO_TARGETS });
      const image: Message[] = [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "generate_image", input: {} }],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: "t1",
              content: JSON.stringify({ path: "generated/a.png", mediaType: "image/png" }),
            },
          ],
        },
      ];

      // The stream sent `s-stream` the image but didn't cover it: its finish failed.
      await persistTurn(step, deps, {
        ...ARGS,
        result: { ...RESULT, text: "", newMessages: [...image, ...RESULT.newMessages] },
        stream: {
          mediaSent: [{ sessionId: "s-stream", paths: ["generated/a.png"] }],
          coveredSessionIds: [],
        },
      });

      expect(recorded(deliveries)).toEqual([
        { sessionId: "s-stream", part: "text", status: "skipped", reason: "no_text" },
        { sessionId: "s-batch", part: "text", status: "owed", reason: null },
      ]);
    });

    it.each([
      { text: "here it is" },
      // Append-only: the final iteration has no text.
      { text: "" },
    ])("owes a covered session the media its stream didn't send (text $text)", async ({ text }) => {
      const { step, deps, deliveries } = setup({ targets: TWO_TARGETS });
      const image: Message[] = [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "generate_image", input: {} }],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: "t1",
              content: JSON.stringify({ path: "generated/a.png", mediaType: "image/png" }),
            },
          ],
        },
      ];

      // The stream covered `s-stream` and finished cleanly, but its photo send failed.
      await persistTurn(step, deps, {
        ...ARGS,
        result: { ...RESULT, text, newMessages: [...image, ...RESULT.newMessages] },
        stream: { mediaSent: [], coveredSessionIds: ["s-stream"] },
      });

      expect(recorded(deliveries)).toEqual([
        { sessionId: "s-stream", part: "text", status: "owed", reason: null },
        { sessionId: "s-batch", part: "text", status: "owed", reason: null },
      ]);
    });

    it("owes no media to a session whose adapter takes no batch delivery: streamed if covered, else owed", async () => {
      const { step, deps, deliveries } = setup({
        targets: [
          { sessionId: "s-web", voice: false, batch: false },
          { sessionId: "s-web-away", voice: false, batch: false },
        ],
      });
      const image: Message[] = [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "generate_image", input: {} }],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: "t1",
              content: JSON.stringify({ path: "generated/a.png", mediaType: "image/png" }),
            },
          ],
        },
      ];

      await persistTurn(step, deps, {
        ...ARGS,
        result: { ...RESULT, newMessages: [...image, ...RESULT.newMessages] },
        stream: { mediaSent: [], coveredSessionIds: ["s-web"] },
      });

      expect(recorded(deliveries)).toEqual([
        { sessionId: "s-web", part: "text", status: "streamed", reason: null },
        { sessionId: "s-web-away", part: "text", status: "owed", reason: null },
      ]);
    });

    it.each(REPLY_DELIVERY_CASES)("records the shared case's text row: $name", async (c) => {
      const { step, deps, deliveries } = setup({
        targets: [{ sessionId: "s1", voice: false, batch: c.batch }],
      });
      const media: Message[] = CASE_MEDIA.flatMap((path, position): Message[] => [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: `img${position}`, name: "generate_image", input: {} }],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: `img${position}`,
              content: JSON.stringify({ path, mediaType: "image/png" }),
            },
          ],
        },
      ]);
      const text = c.hasText ? "here they are" : "";

      await persistTurn(step, deps, {
        ...ARGS,
        result: {
          ...RESULT,
          text,
          newMessages: [
            ...media,
            { role: "assistant", content: c.hasText ? [{ type: "text", text }] : [] },
          ],
        },
        stream: {
          mediaSent: [
            {
              sessionId: "s1",
              paths: CASE_MEDIA.filter((_, position) => c.mediaSent.includes(position)),
            },
          ],
          coveredSessionIds: c.textCovered ? ["s1"] : [],
        },
      });

      expect(recorded(deliveries)).toEqual([{ sessionId: "s1", part: "text", ...c.expected }]);
    });

    it("records none on a re-run after the commit, or for a failed turn", async () => {
      const rerun = setup({ turn: turnFixture("completed") });
      await persistTurn(rerun.step, rerun.deps, ARGS);
      expect(rerun.deliveries).toEqual([]);

      const failed = setup({ turn: turnFixture("failed") });
      await persistTurn(failed.step, failed.deps, ARGS);
      expect(failed.deliveries).toEqual([]);
    });
  });

  it("throws without a transaction when the loop returned no messages", async () => {
    const { step, deps, transactions } = setup({});

    await expect(
      persistTurn(step, deps, { ...ARGS, result: { ...RESULT, newMessages: [] } }),
    ).rejects.toThrow("the loop returned no messages");
    expect(transactions).toEqual([]);
  });
});
