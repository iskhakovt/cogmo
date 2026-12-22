import { eq } from "drizzle-orm";
import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { ProviderConfigError } from "../../llm/resolver.js";
import { logger } from "../../logger.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { loopResult } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { J, type SeededRun, stageRunHarness } from "../../test/stage-runs.js";
import {
  OVER_BUDGET,
  offerEveryTool,
  preparationRowCounts,
  readOpenTurn,
  seedRows,
  summaryResponse,
  type TurnPreparation,
  turnPreparation,
} from "../../test/turn-preparation.js";
import { rebuildTurnView } from "../handle-message/rebuild-turn-view.js";
import { DrizzleAgentStore } from "../store/index.js";
import { conversationSummaries, conversations, messages, turnContexts } from "../store/schema.js";
import type { StoredContent } from "../stored-content.js";
import { ToolRegistry } from "../tools.js";
import type { Transcript } from "../transcript.js";
import { bindFrozenTools } from "../turn-tools.js";
import {
  buildStageTurnInputs,
  type PrepareStageTurnDeps,
  prepareStageTurn,
} from "./prepare-stage-turn.js";
import { type AgenticStageDeps, runAgenticStage } from "./run-agentic-stage.js";
import { buildStagePrompt } from "./stage-prompt.js";
import { GATHER, validPipelineDefinition } from "./test-fixtures.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let h: ReturnType<typeof stageRunHarness>;
const store = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  h = stageRunHarness(db, tx);
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

/** Its first stage names a tool the profile has, one it hasn't and a pipeline tool. */
const DEFINITION = (() => {
  const definition = validPipelineDefinition();
  definition.stages[GATHER.index] = {
    ...expectDefined(definition.stages[GATHER.index], "stage"),
    tools: ["web_search", "not_registered", "start_pipeline"],
  };
  return definition;
})();
const STAGE = expectDefined(DEFINITION.stages[GATHER.index], "stage");
const PROMPT = buildStagePrompt({ definition: DEFINITION, stage: STAGE, stageOutputs: {} });

function registry(): ToolRegistry {
  const tools = new ToolRegistry();
  for (const name of ["read_file", "start_pipeline", "web_search"]) {
    tools.register({
      retry: "safe",
      name,
      description: `The ${name} tool.`,
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
      handler: async () => ok("ok"),
    });
  }
  return tools;
}

interface OpenStage {
  prep: TurnPreparation;
  deps: PrepareStageTurnDeps;
  run: SeededRun;
  turnId: string;
  /** The seeded history's row ids. */
  ids: string[];
}

type History = Parameters<typeof seedRows>[2];

/** J's stage turn, open over a conversation holding `history`. */
async function openStage(
  history: History = [],
  over: Partial<TurnPreparation["deps"]> = {},
): Promise<OpenStage> {
  const prep = await turnPreparation(tx, { tools: registry(), ...over });
  await offerEveryTool(db, prep);
  const ids = await seedRows(tx, prep, history);
  const { conversationId, stamp } = prep;
  const [conversation] = await db
    .select({ userId: conversations.userId })
    .from(conversations)
    .where(eq(conversations.id, conversationId));
  const { userId } = expectDefined(conversation, "conversation");
  const run = await h.startRun({ conversationId, stamp, userId }, GATHER, DEFINITION, null);
  const turnId = await h.openTurnOf(run, J);
  const deps = { ...prep.deps, runStore: h.deps.runStore, stageRuns: h.deps.stageRuns };
  return { prep, deps, run, turnId, ids };
}

const ask = (n: number) => ({ role: "user" as const, content: `question ${n}` });
const answer = (n: number) => ({
  role: "assistant" as const,
  content: [
    { type: "thinking" as const, thinking: `thought ${n}`, signature: `sig-${n}` },
    { type: "text" as const, text: `answer ${n}` },
  ] satisfies StoredContent,
});
const FOUR_EXCHANGES = [1, 2, 3, 4].flatMap((n) => [ask(n), answer(n)]);

/** A photo of 12 MB in base64: three are over the route's budget, one within half of it. */
const photo = (n: number) => ({
  role: "user" as const,
  content: [
    {
      type: "image_ref" as const,
      path: `normalized/${n}.jpg`,
      mediaType: "image/jpeg" as const,
      width: 2000,
      height: 1500,
      bytes: 9_000_000,
      original: { path: `inbound/${n}.jpg`, mediaType: "image/jpeg" as const },
    },
  ] satisfies StoredContent,
});
const THREE_PHOTOS = [1, 2, 3].flatMap((n) => [photo(n), answer(n)]);

const storedInputs = async (turnId: string) =>
  expectDefined(await tx((trx) => store.getTurnInputs(trx, turnId)), "stored inputs");

const httpError = (status: number) => Object.assign(new Error(`status ${status}`), { status });

describe("prepareStageTurn", () => {
  it("writes the stage's prompt as the turn's user row and freezes a prefix of its own", async () => {
    const { deps, turnId, prep } = await openStage();

    expect(await prepareStageTurn(deps, { turnId, generation: 0 })).toEqual(
      ok({ kind: "prepared" }),
    );

    const turn = await readOpenTurn(tx, turnId);
    expect(await db.select().from(messages)).toEqual([
      expect.objectContaining({
        id: turn.userMessageId,
        role: "user",
        content: PROMPT,
        lastInboundMessageId: turn.inboundIds[0],
        ...prep.stamp,
      }),
    ]);
    const inputs = await storedInputs(turnId);
    // Of the stage's three names, the profile has two, and a run starts no pipeline.
    expect(
      bindFrozenTools(inputs.toolTable, new ToolRegistry())
        .definitions()
        .map(({ name }) => name),
    ).toEqual(["web_search"]);
    expect(inputs).toMatchObject({
      voiceMode: false,
      snapshot: prep.stamp,
      pins: {
        prompt: { kind: "own", rendered: "system prompt" },
        attachmentCutoff: null,
        compactionCutoff: null,
        viewRewrite: null,
      },
    });
    await expect(preparationRowCounts(db)).resolves.toEqual({
      messages: 1,
      summaries: 0,
      snapshots: 0,
      turnContexts: 1,
      turnInputs: 1,
    });
  });

  it("recalls no memory, and pushes nothing", async () => {
    const { deps, turnId, prep } = await openStage();
    expectOk(await prepareStageTurn(deps, { turnId, generation: 0 }));
    expect(prep.deps.memory.recall).not.toHaveBeenCalled();
    const [context] = await db.select().from(turnContexts);
    expect(context?.context).toMatchObject({ recalledMemories: [], voiceMode: false });
    expect(prep.deliveryRouter.prepare).not.toHaveBeenCalled();
  });

  it("answers a repeat from the stored inputs, with no provider call and no write", async () => {
    const { deps, turnId, prep } = await openStage();
    expectOk(await prepareStageTurn(deps, { turnId, generation: 0 }));
    const inputs = await storedInputs(turnId);
    prep.countTokens.mockClear();

    expect(await prepareStageTurn(deps, { turnId, generation: 0 })).toEqual(
      ok({ kind: "prepared" }),
    );

    expect(prep.countTokens).not.toHaveBeenCalled();
    expect(await storedInputs(turnId)).toEqual(inputs);
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 1, turnContexts: 1 });
  });

  it.each([
    { error: httpError(503), kind: "provider_unavailable" },
    { error: httpError(401), kind: "auth" },
    { error: httpError(402), kind: "billing" },
    { error: httpError(400), kind: "bad_request" },
  ])(
    "fails as $kind on a refused count, and its retry writes no second user row",
    async ({ error, kind }) => {
      const { deps, turnId, prep } = await openStage();
      prep.countTokens.mockRejectedValueOnce(error);

      expect(await prepareStageTurn(deps, { turnId, generation: 0 })).toEqual(err({ kind }));
      await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 1, turnInputs: 0 });

      expect(await prepareStageTurn(deps, { turnId, generation: 0 })).toEqual(
        ok({ kind: "prepared" }),
      );
      await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 1, turnInputs: 1 });
    },
  );

  it("fails as auth when the profile's model has no usable route", async () => {
    const { deps, turnId } = await openStage();
    const resolveProvider = () => Promise.reject(new ProviderConfigError("no secret"));
    expect(await prepareStageTurn({ ...deps, resolveProvider }, { turnId, generation: 0 })).toEqual(
      err({ kind: "auth" }),
    );
  });

  it("prepares nothing for a failed turn", async () => {
    const { deps, turnId, run, prep } = await openStage();
    await h.fail(run, J);
    expect(await prepareStageTurn(deps, { turnId, generation: 0 })).toEqual(
      ok({ kind: "turn_failed" }),
    );
    expect(prep.countTokens).not.toHaveBeenCalled();
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 0, turnInputs: 0 });
  });

  it("freezes nothing for a turn that failed while it was counted", async () => {
    const { deps, turnId, run, prep } = await openStage();
    prep.countTokens.mockImplementationOnce(async () => {
      await h.fail(run, J);
      return 100;
    });
    expect(await prepareStageTurn(deps, { turnId, generation: 0 })).toEqual(
      ok({ kind: "turn_failed" }),
    );
    await expect(preparationRowCounts(db)).resolves.toMatchObject({
      turnContexts: 0,
      turnInputs: 0,
    });
  });

  it("writes nothing for a generation the turn has resumed past, and prepares the next", async () => {
    const { deps, turnId, prep } = await openStage();
    await tx(async (trx) => {
      const lock = expectDefined(
        await store.lockConversationForTurn(trx, prep.conversationId),
        "lock",
      );
      await store.pauseTurn(trx, lock, turnId, { reason: "timed_out", generation: 1 });
      await store.resumeTurn(trx, lock, turnId, 1);
    });

    expect(await prepareStageTurn(deps, { turnId, generation: 0 })).toEqual(
      ok({ kind: "turn_failed" }),
    );
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 0, turnInputs: 0 });
    expect(await prepareStageTurn(deps, { turnId, generation: 1 })).toEqual(
      ok({ kind: "prepared" }),
    );
  });

  it("keeps the inputs another attempt froze while it was building", async () => {
    const { deps, turnId, prep } = await openStage();
    const other = {
      ...deps,
      promptSource: { ...deps.promptSource, assemble: async () => "theirs" },
    };
    prep.countTokens.mockImplementationOnce(async () => {
      expectOk(await prepareStageTurn(other, { turnId, generation: 0 }));
      return 100;
    });

    expect(await prepareStageTurn(deps, { turnId, generation: 0 })).toEqual(
      ok({ kind: "prepared" }),
    );

    expect((await storedInputs(turnId)).pins.prompt).toEqual({ kind: "own", rendered: "theirs" });
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 1, turnInputs: 1 });
  });

  it("prepares the turn of a run cancelled since, whose ending finds the run moved", async () => {
    const { deps, turnId, run } = await openStage();
    await tx((trx) =>
      h.deps.runStore.cancelRunIfActive(trx, run.cursor.runId, {
        reason: "cancelled_by_user",
        detail: null,
      }),
    );
    expect(await prepareStageTurn(deps, { turnId, generation: 0 })).toEqual(
      ok({ kind: "prepared" }),
    );
  });
});

/** What a request sends. */
function sent(transcript: Transcript) {
  const { system, tools, messages: view, head } = transcript.request();
  return { bytes: JSON.stringify({ system, tools, messages: view }), head };
}

/** The view {@link prepareStageTurn} settles, live and rebuilt from its frozen inputs. */
async function preparedAndRebuilt({ deps, turnId, run }: OpenStage) {
  const built = expectOk(
    await buildStageTurnInputs(deps, { turn: await readOpenTurn(tx, turnId) }),
  );
  assertKind(built, "built");
  await tx((trx) => store.insertOrRecoverTurnInputs(trx, turnId, built.inputs));
  const inputs = await storedInputs(turnId);
  const rebuilt = await rebuildTurnView(deps, {
    conversationId: run.conversationId,
    userMessageId: expectDefined((await readOpenTurn(tx, turnId)).userMessageId, "user row"),
    inputs,
    log: logger,
  });
  return { live: sent(built.transcript), rebuilt: sent(rebuilt), inputs };
}

/** What the Inngest runner's first request sends for the same stage over the same rows. */
async function sentByRunner({ prep, run }: OpenStage) {
  const runStreamingAgentLoop = vi
    .fn<AgenticStageDeps["runStreamingAgentLoop"]>()
    .mockResolvedValue({
      kind: "finished",
      result: loopResult({ newMessages: [{ role: "assistant", content: "done" }] }),
    });
  const inline = <T>(_id: string, body: () => Promise<T>) => body();
  await runAgenticStage(
    {
      ...prep.deps,
      transportStore: h.deps.transportStore,
      deliveryRouter: prep.deliveryRouter,
      runStreamingAgentLoop,
    },
    {
      runId: run.cursor.runId,
      stageId: GATHER.id,
      iteration: 0,
      conversationId: run.conversationId,
      definition: DEFINITION,
      stage: STAGE,
      stageOutputs: {},
      inngestRunId: "inngest-run",
    },
    { run: inline, stepRun: inline },
    logger,
  );
  return sent(expectDefined(runStreamingAgentLoop.mock.calls[0], "loop call")[0].transcript);
}

describe("the view a stage turn's requests send", () => {
  interface ViewCase {
    name: string;
    history: History;
    /** Scripts the provider; called again before the runner's stage. */
    script: (prep: TurnPreparation) => void;
    pins: (ids: string[]) => object;
    /** Text the bytes hold, and text they don't. */
    holds: string[];
    lacks: string[];
  }

  const cases: ViewCase[] = [
    {
      name: "over an unchanged history, thinking kept",
      history: FOUR_EXCHANGES,
      script: () => {},
      pins: () => ({ compactionCutoff: null, attachmentCutoff: null, viewRewrite: null }),
      holds: ["question 1", "thought 1", "thought 4"],
      lacks: [],
    },
    {
      name: "under an attachment cutoff, the thinking before the prompt stripped",
      history: THREE_PHOTOS,
      script: () => {},
      pins: (ids) => ({ attachmentCutoff: ids[2], viewRewrite: null }),
      holds: ["Sent earlier and no longer attached", "answer 1", '"type":"image"'],
      lacks: ["thought"],
    },
    {
      name: "led by the summary it stored",
      history: FOUR_EXCHANGES,
      script: (prep) => prep.countTokens.mockResolvedValueOnce(OVER_BUDGET),
      pins: (ids) => ({ compactionCutoff: ids[2], viewRewrite: null }),
      holds: ["the summary", "thought 4"],
      lacks: ["question 1"],
    },
    {
      name: "led by a summary capped at max_tokens, which no row holds",
      history: FOUR_EXCHANGES,
      script: (prep) => {
        prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
        prep.chat.mockResolvedValueOnce(summaryResponse("a capped summary", "max_tokens"));
      },
      pins: (ids) => ({
        compactionCutoff: null,
        viewRewrite: { summary: "a capped summary", keptFromMessageId: ids[3] },
      }),
      holds: ["a capped summary"],
      lacks: ["question 1"],
    },
    {
      name: "truncated, dropping its summary",
      history: FOUR_EXCHANGES,
      script: (prep) => {
        for (let i = 0; i < 4; i++) prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
      },
      pins: (ids) => ({ viewRewrite: { summary: null, keptFromMessageId: ids[5] } }),
      holds: ["answer 4"],
      lacks: ["the summary", "question 1"],
    },
    {
      name: "under an attachment cutoff and a summary",
      history: [...THREE_PHOTOS, ask(4), answer(4)],
      script: (prep) => prep.countTokens.mockResolvedValueOnce(OVER_BUDGET),
      pins: (ids) => ({ compactionCutoff: ids[2], attachmentCutoff: ids[2], viewRewrite: null }),
      holds: ["the summary", "answer 4", '"type":"image"'],
      lacks: ["thought"],
    },
  ];

  it.each(cases)("is rebuilt byte for byte $name", async (viewCase) => {
    const stage = await openStage(viewCase.history);
    viewCase.script(stage.prep);

    const { live, rebuilt, inputs } = await preparedAndRebuilt(stage);

    expect(inputs.pins).toMatchObject(viewCase.pins(stage.ids));
    for (const text of viewCase.holds) expect(live.bytes).toContain(text);
    for (const text of viewCase.lacks) expect(live.bytes).not.toContain(text);
    expect(rebuilt).toEqual(live);
  });

  it.each(cases)("is what the Inngest runner sends for the stage $name", async (viewCase) => {
    const stage = await openStage(viewCase.history);
    viewCase.script(stage.prep);
    const { live } = await preparedAndRebuilt(stage);

    // The runner over the same rows, with neither a summary nor a turn context stored yet.
    await db.delete(conversationSummaries);
    await db.delete(turnContexts);
    stage.prep.countTokens.mockReset().mockResolvedValue(100);
    viewCase.script(stage.prep);

    expect(await sentByRunner(stage)).toEqual(live);
  });
});
