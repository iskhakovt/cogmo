import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  admitScheduledTurn,
  completeWithReply,
  OVER_BUDGET,
  readOpenTurn,
  seedRows,
  summaryResponse,
  type TurnPreparation,
  turnPreparation,
} from "../../test/turn-preparation.js";
import { DrizzleAgentStore } from "../store/index.js";
import type { FrozenTurnInputsValue } from "../store/schema.js";
import type { StoredContent } from "../stored-content.js";
import type { Transcript } from "../transcript.js";
import { buildTurnInputs } from "./prepare-turn.js";
import { rebuildTurnView } from "./rebuild-turn-view.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const ask = (n: number) => ({ role: "user" as const, content: `question ${n}` });
const answer = (n: number) => ({
  role: "assistant" as const,
  content: [
    { type: "thinking" as const, thinking: `thought ${n}`, signature: `sig-${n}` },
    { type: "text" as const, text: `answer ${n}` },
  ] satisfies StoredContent,
});

/** Four exchanges, `question 1` … `answer 4`: with the turn's row, nine messages. */
const FOUR_EXCHANGES = [1, 2, 3, 4].flatMap((n) => [ask(n), answer(n)]);

/** What a request sends: the serialized prefix and messages, and the head over them. */
function sent(transcript: Transcript) {
  const request = transcript.request();
  return {
    bytes: JSON.stringify({
      system: request.system,
      tools: request.tools,
      messages: request.messages,
    }),
    head: request.head,
  };
}

/**
 * Prepare the open turn `turnId` live, store its inputs as `prepareTurn` does,
 * and rebuild its view from the stored row.
 */
async function liveAndRebuilt(prep: TurnPreparation, turnId: string) {
  const built = await buildTurnInputs(prep.deps, { turn: await readOpenTurn(tx, turnId) });
  const value = expectOk(built);
  assertKind(value, "built");
  await tx((trx) => store.insertOrRecoverTurnInputs(trx, turnId, value.inputs));
  const inputs: FrozenTurnInputsValue = expectDefined(
    await tx((trx) => store.getTurnInputs(trx, turnId)),
    "stored inputs",
  );
  const turn = await readOpenTurn(tx, turnId);
  const userMessageId = expectDefined(turn.userMessageId, "user row");
  const rebuilt = await rebuild(prep, userMessageId, inputs);
  return { live: sent(value.transcript), rebuilt: sent(rebuilt), inputs, userMessageId };
}

function rebuild(prep: TurnPreparation, userMessageId: string, inputs: FrozenTurnInputsValue) {
  return rebuildTurnView(prep.deps, {
    conversationId: prep.conversationId,
    userMessageId,
    inputs,
    log: logger,
  });
}

describe("rebuildTurnView", () => {
  it("rebuilds an uncompacted view", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, FOUR_EXCHANGES);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");

    const { live, rebuilt, inputs } = await liveAndRebuilt(prep, turnId);

    expect(inputs.pins).toMatchObject({ compactionCutoff: null, viewRewrite: null });
    expect(rebuilt).toEqual(live);
  });

  it("rebuilds a view led by the summary the turn stored, from the summary row", async () => {
    const prep = await turnPreparation(tx);
    const ids = await seedRows(tx, prep, FOUR_EXCHANGES);
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");

    const { live, rebuilt, inputs } = await liveAndRebuilt(prep, turnId);

    expect(inputs.pins).toMatchObject({ compactionCutoff: ids[2], viewRewrite: null });
    expect(rebuilt).toEqual(live);
  });

  it("rebuilds a view led by a summary capped at max_tokens, which no row holds", async () => {
    const prep = await turnPreparation(tx);
    const ids = await seedRows(tx, prep, FOUR_EXCHANGES);
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
    prep.chat.mockResolvedValueOnce(summaryResponse("a capped summary", "max_tokens"));
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");

    const { live, rebuilt, inputs } = await liveAndRebuilt(prep, turnId);

    expect(inputs.pins).toMatchObject({
      compactionCutoff: null,
      viewRewrite: { summary: "a capped summary", keptFromMessageId: ids[3] },
    });
    expect(rebuilt).toEqual(live);
  });

  it("rebuilds a view led by the turn's summary when a concurrent one holds its cutoff", async () => {
    const base = new DrizzleAgentStore();
    const prep = await turnPreparation(tx, {
      agentStore: {
        ...base,
        insertOrRecoverSummary: async (trx, row) => {
          await base.insertOrRecoverSummary(trx, { ...row, summary: "a concurrent summary" });
          return base.insertOrRecoverSummary(trx, row);
        },
      },
    });
    const ids = await seedRows(tx, prep, FOUR_EXCHANGES);
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");

    const { live, rebuilt, inputs } = await liveAndRebuilt(prep, turnId);

    expect(inputs.pins).toMatchObject({
      compactionCutoff: ids[2],
      viewRewrite: { summary: "the summary", keptFromMessageId: ids[3] },
    });
    expect(rebuilt).toEqual(live);
  });

  it("rebuilds a truncation that keeps a user row, with no marker", async () => {
    const prep = await turnPreparation(tx);
    // Five messages with the turn's: too few to summarize, so only a cut runs.
    const ids = await seedRows(tx, prep, [ask(1), answer(1), ask(2), answer(2)]);
    prep.countTokens.mockResolvedValue(OVER_BUDGET);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 3");

    const { live, rebuilt, inputs } = await liveAndRebuilt(prep, turnId);

    expect(inputs.pins).toMatchObject({
      compactionCutoff: null,
      viewRewrite: { summary: null, keptFromMessageId: ids[2] },
    });
    expect(prep.chat).not.toHaveBeenCalled();
    expect(rebuilt).toEqual(live);
  });

  it("rebuilds a truncation that snaps back to a tool_use and leads with the marker", async () => {
    const prep = await turnPreparation(tx);
    const ids = await seedRows(tx, prep, [
      // Longer than the marker, so the cut that replaces it is lighter.
      { role: "user", content: `question 1: ${"context ".repeat(20)}` },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call-1", name: "tool_a", input: { q: "x" } }],
      },
      { role: "user", content: [{ type: "tool_result", toolUseId: "call-1", content: "found" }] },
      answer(1),
    ]);
    prep.countTokens.mockResolvedValue(OVER_BUDGET);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 2");

    const { live, rebuilt, inputs } = await liveAndRebuilt(prep, turnId);

    // The cut at the tool_result snaps back to the tool_use that produced it.
    expect(inputs.pins.viewRewrite).toEqual({ summary: null, keptFromMessageId: ids[1] });
    expect(live.bytes).toContain(
      '"messages":[{"role":"user","content":"[Earlier conversation history was truncated]"}',
    );
    expect(rebuilt).toEqual(live);
  });

  it("rebuilds a truncation of a summarized view, which drops the stored summary", async () => {
    const prep = await turnPreparation(tx);
    const ids = await seedRows(tx, prep, FOUR_EXCHANGES);
    prep.countTokens.mockResolvedValue(OVER_BUDGET);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");

    const { live, rebuilt, inputs } = await liveAndRebuilt(prep, turnId);

    expect(inputs.pins).toMatchObject({
      compactionCutoff: ids[2],
      viewRewrite: { summary: null, keptFromMessageId: ids[5] },
    });
    expect(live.bytes).not.toContain("the summary");
    expect(rebuilt).toEqual(live);
  });

  it("rebuilds the view a re-run builds over the rows a lost attempt committed", async () => {
    const prep = await turnPreparation(tx);
    const ids = await seedRows(tx, prep, FOUR_EXCHANGES);
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    // The lost attempt stored the user row, the summary, the epoch and the turn context.
    await buildTurnInputs(prep.deps, { turn: await readOpenTurn(tx, turnId) });

    const { live, rebuilt, inputs } = await liveAndRebuilt(prep, turnId);

    expect(inputs.pins).toMatchObject({ compactionCutoff: ids[2], viewRewrite: null });
    expect(rebuilt).toEqual(live);
  });

  it("rebuilds a turn that continues an earlier turn's epoch under its summary", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, FOUR_EXCHANGES);
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
    const first = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    const opening = await liveAndRebuilt(prep, first);
    await completeWithReply(tx, prep, first, answer(5).content);
    const second = await admitScheduledTurn(db, tx, prep.conversationId, "question 6");

    const { live, rebuilt, inputs } = await liveAndRebuilt(prep, second);

    expect(inputs.pins).toMatchObject({
      compactionCutoff: opening.inputs.pins.compactionCutoff,
      prompt: opening.inputs.pins.prompt,
      viewRewrite: null,
    });
    // The epoch's own thinking survives: the opener's reply keeps its block.
    expect(live.bytes).toContain("thought 5");
    expect(live.bytes).not.toContain("thought 4");
    expect(rebuilt).toEqual(live);
  });

  it("rebuilds the same view once a later turn and a later summary are committed", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, FOUR_EXCHANGES);
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
    const first = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    const { live, inputs, userMessageId } = await liveAndRebuilt(prep, first);
    await completeWithReply(tx, prep, first, answer(5).content);
    const second = await admitScheduledTurn(db, tx, prep.conversationId, "question 6");
    await liveAndRebuilt(prep, second);
    await tx((trx) =>
      store.insertOrRecoverSummary(trx, {
        conversationId: prep.conversationId,
        summary: "a later summary",
        throughMessageId: userMessageId,
        messagesSummarized: 9,
        model: "claude-haiku-4-5",
        source: "turn",
      }),
    );

    const again = sent(await rebuild(prep, userMessageId, inputs));

    expect(again).toEqual(live);
  });
});

describe("rebuildTurnView under a prompt of the turn's own", () => {
  const PROMPT = { kind: "own", rendered: "a stage's prompt" } as const;

  /** A prepared turn after {@link FOUR_EXCHANGES}, its pins changed by `over`, rebuilt. */
  async function underOwnPrompt(
    over: (ids: ReadonlyArray<string>) => Partial<FrozenTurnInputsValue["pins"]>,
  ) {
    const prep = await turnPreparation(tx);
    const ids = await seedRows(tx, prep, FOUR_EXCHANGES);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    const { inputs, userMessageId } = await liveAndRebuilt(prep, turnId);
    const pins = { ...inputs.pins, prompt: PROMPT, ...over(ids) };
    return (await rebuild(prep, userMessageId, { ...inputs, pins })).request();
  }

  it("sends that text, keeping the history's thinking", async () => {
    const request = await underOwnPrompt(() => ({}));

    expect(request.system).toBe(PROMPT.rendered);
    expect(JSON.stringify(request.messages)).toContain("thought 4");
  });

  it("strips the thinking before the turn's row under an attachment cutoff", async () => {
    const request = await underOwnPrompt((ids) => ({
      attachmentCutoff: expectDefined(ids[1], "a row"),
    }));

    expect(JSON.stringify(request.messages)).not.toContain("thought");
    expect(JSON.stringify(request.messages)).toContain("answer 4");
  });

  it("opens on a view its compaction rewrote", async () => {
    const request = await underOwnPrompt((ids) => ({
      viewRewrite: { summary: "the gist", keptFromMessageId: expectDefined(ids[6], "a row") },
    }));

    const sentMessages = JSON.stringify(request.messages);
    expect(sentMessages).toContain("the gist");
    expect(sentMessages).toContain("question 4");
    expect(sentMessages).not.toContain("question 3");
  });
});

describe("rebuildTurnView's invariants", () => {
  it("throws for a snapshot the pins name and no row holds", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    const { inputs, userMessageId } = await liveAndRebuilt(prep, turnId);
    const missing = "0190d5a0-0000-7000-8000-000000000000";

    await expect(
      rebuild(prep, userMessageId, {
        ...inputs,
        pins: { ...inputs.pins, prompt: { kind: "epoch", snapshotId: missing } },
      }),
    ).rejects.toThrow(`no system prompt snapshot ${missing}`);
  });

  it("throws for a user row with no stored turn context", async () => {
    const prep = await turnPreparation(tx);
    const ids = await seedRows(tx, prep, FOUR_EXCHANGES);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    const { inputs } = await liveAndRebuilt(prep, turnId);
    const seeded = expectDefined(ids[0], "a seeded user row");

    await expect(rebuild(prep, seeded, inputs)).rejects.toThrow(
      `user row ${seeded} has no stored turn context`,
    );
  });

  it("throws for a rewrite under an epoch the turn continues", async () => {
    const prep = await turnPreparation(tx);
    const ids = await seedRows(tx, prep, FOUR_EXCHANGES);
    const first = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    await liveAndRebuilt(prep, first);
    await completeWithReply(tx, prep, first, answer(5).content);
    const second = await admitScheduledTurn(db, tx, prep.conversationId, "question 6");
    const { inputs, userMessageId } = await liveAndRebuilt(prep, second);
    const keptFromMessageId = expectDefined(ids[2], "a kept row");

    await expect(
      rebuild(prep, userMessageId, {
        ...inputs,
        pins: { ...inputs.pins, viewRewrite: { summary: null, keptFromMessageId } },
      }),
    ).rejects.toThrow("a rewritten view under a continued epoch");
  });
});
