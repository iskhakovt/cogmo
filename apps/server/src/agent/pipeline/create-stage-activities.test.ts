import { Context } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import { eq } from "drizzle-orm";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { constantResolver } from "../../llm/resolver.js";
import { logger } from "../../logger.js";
import { expectDefined } from "../../test/assertions.js";
import { doneFrame, mockProvider, scriptedStream } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { J, type SeededRun, stageRunHarness } from "../../test/stage-runs.js";
import { summaryResponse, turnPreparation } from "../../test/turn-preparation.js";
import {
  createTurnActivities,
  type TurnActivityDeps,
} from "../handle-message/create-turn-activities.js";
import { conversations } from "../store/schema.js";
import { createStageActivities } from "./create-stage-activities.js";
import { stageOwner } from "./stage-activities.js";
import type { StagePosition } from "./store/index.js";
import type { PipelineDefinition } from "./types.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let h: ReturnType<typeof stageRunHarness>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  h = stageRunHarness(db, tx);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

/** Planted in every text a stage holds: its names, prompt, reply, artifact and errors. */
const MARKER = "sentinel-7f3a";
const STAGE: StagePosition = { id: `stage-${MARKER}`, index: 0 };
const DEFINITION: PipelineDefinition = {
  name: `pipeline-${MARKER}`,
  trigger: { kind: "command", phrase: `run ${MARKER}` },
  stages: [
    {
      id: STAGE.id,
      kind: "agentic",
      instructions: `Do ${MARKER}.`,
      output: {
        kind: "json",
        schema: {
          type: "object",
          required: [`field_${MARKER}`],
          properties: { [`field_${MARKER}`]: { type: "string" } },
        },
      },
    },
  ],
};
const CONVERTED = JSON.stringify({ [`field_${MARKER}`]: `artifact ${MARKER}` });

const heartbeat = vi.fn<() => void>();

/** Run what follows as the first attempt of an activity, cancelled through `controller`. */
function asActivity(controller = new AbortController()): void {
  const context = mock<Context>({ info: { attempt: 1 }, heartbeat });
  Object.defineProperty(context, "cancellationSignal", { value: controller.signal });
  vi.spyOn(Context, "current").mockReturnValue(context);
}

/** Every line the process logger and its children write. */
function captureLogs(): string[] {
  const lines: string[] = [];
  const captured = pino<string>({ level: "trace" }, { write: (line: string) => lines.push(line) });
  vi.spyOn(logger, "child").mockImplementation((bindings) => captured.child(bindings));
  for (const level of ["debug", "info", "warn", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation(captured[level].bind(captured));
  }
  return lines;
}

/** A run of {@link DEFINITION} at its one stage, with the stage's and the turn's activities over its rows. */
async function boundStage() {
  asActivity();
  const prep = await turnPreparation(tx);
  const chatStream = vi.fn(() =>
    scriptedStream(
      [{ type: "text_delta", text: `the reply ${MARKER}` }],
      doneFrame("end_turn", { inputTokens: 1, outputTokens: 1 }),
    ),
  );
  const { chat, countTokens } = prep;
  const resolveProvider = constantResolver(mockProvider({ chat, countTokens, chatStream }));
  const { deliveryRouter } = prep;
  const deps = { ...prep.deps, ...h.deps, deliveryRouter, resolveProvider };
  const [conversation] = await db
    .select({ userId: conversations.userId })
    .from(conversations)
    .where(eq(conversations.id, prep.conversationId));
  const run = await h.startRun(
    { ...prep, userId: expectDefined(conversation, "conversation").userId },
    STAGE,
    DEFINITION,
    null,
  );
  return {
    deps,
    run,
    chat,
    countTokens,
    deliveryRouter,
    stage: createStageActivities(deps),
    turn: createTurnActivities({
      ...deps,
      publisher: mock<TurnActivityDeps["publisher"]>(),
      admitTurn: vi.fn(),
      failTurn: vi.fn(),
    }),
  };
}

type BoundStage = Awaited<ReturnType<typeof boundStage>>;

async function opened({ stage, run }: BoundStage): Promise<string> {
  const result = await stage.openStageTurn({ ...run.cursor, job: J });
  if (!result.ok || result.value.kind !== "opened") throw new Error("the stage did not open");
  return result.value.turnId;
}

/** Run the stage's turn through `persistTurn`; every activity's result, in order. */
async function throughPersist(bound: BoundStage): Promise<{ turnId: string; results: unknown[] }> {
  const { stage, turn, run } = bound;
  const results: unknown[] = [await stage.loadStageRun(run.cursor)];
  const turnId = await opened(bound);
  results.push(await stage.prepareStageTurn({ turnId, generation: 0 }));
  results.push(await turn.llmIteration({ turnId, iteration: 1, generation: 0 }));
  results.push(await turn.persistTurn({ turnId, targets: [], streamed: [] }));
  results.push(await turn.persistTurn({ turnId, targets: [], streamed: [] }));
  return { turnId, results };
}

const cursorOf = (run: SeededRun) => ({ ...run.cursor, job: J });

async function failureOf(run: Promise<unknown>): Promise<ApplicationFailure> {
  const thrown = await run.then(
    () => {
      throw new Error("the activity returned");
    },
    (error: unknown) => error,
  );
  if (!(thrown instanceof ApplicationFailure)) throw thrown;
  return thrown;
}

const PROVIDER_FAILURES = [
  { status: 503, kind: "provider_unavailable", nonRetryable: false },
  { status: 401, kind: "auth", nonRetryable: true },
  { status: 402, kind: "billing", nonRetryable: true },
  { status: 400, kind: "bad_request", nonRetryable: true },
];

describe("createStageActivities", () => {
  it("runs a stage to the end of its run, holding none of its content in a result or a log line", async () => {
    const logs = captureLogs();
    const bound = await boundStage();
    const { stage, run, chat } = bound;

    const { results } = await throughPersist(bound);

    expect(results).toEqual([
      { kind: "agentic", originTurnId: null },
      { ok: true, value: { kind: "prepared" } },
      { ok: true, value: { kind: "final" } },
      expect.objectContaining({
        kind: "persisted",
        stage: { kind: "ended", ending: { kind: "replied" } },
      }),
      // A replay reads the run's ending back.
      expect.objectContaining({
        kind: "persisted",
        stage: { kind: "ended", ending: { kind: "replied" } },
      }),
    ]);
    chat.mockResolvedValueOnce(summaryResponse(CONVERTED, "end_turn"));
    const rest = [
      await stage.loadStageRun(run.cursor),
      await stage.takeStageEnding({ ...cursorOf(run), from: stageOwner(J) }),
      await stage.extractStageArtifact(cursorOf(run)),
      await stage.advanceRun(cursorOf(run)),
      await stage.failStageRun({
        ...cursorOf(run),
        replacing: null,
        failure: { reason: "stage_error", detail: "advance_internal" },
      }),
      await stage.notifyStageRun({ runId: run.cursor.runId, notice: "completed" }),
      await stage.notifyStageRun({ runId: run.cursor.runId, notice: "failed" }),
    ];
    expect(rest).toEqual([
      { kind: "ending", owner: stageOwner(J), ending: { kind: "replied" } },
      { kind: "taken" },
      { ok: true, value: { kind: "extracted" } },
      { kind: "completed" },
      { kind: "already_completed" },
      undefined,
      undefined,
    ]);

    // The content is in the rows and the notice, and nowhere else.
    expect(JSON.stringify(await h.readRun(run))).toContain(`artifact ${MARKER}`);
    expect(bound.deliveryRouter.notifyConversation).toHaveBeenCalledExactlyOnceWith(
      run.conversationId,
      expect.stringContaining(MARKER),
    );
    expect(JSON.stringify([results, rest])).not.toContain(MARKER);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join("")).not.toContain(MARKER);
  });

  it("answers an invalid artifact with its kind, the validator's text in the run's row only", async () => {
    const logs = captureLogs();
    const bound = await boundStage();
    await throughPersist(bound);
    bound.chat.mockResolvedValue(summaryResponse("{}", "end_turn"));

    expect(await bound.stage.extractStageArtifact(cursorOf(bound.run))).toEqual({
      ok: true,
      value: { kind: "invalid" },
    });

    expect((await h.readRun(bound.run)).failureDetail).toContain(MARKER);
    expect(logs.join("")).not.toContain(MARKER);
  });

  it.each(PROVIDER_FAILURES)(
    "throws an HTTP $status as $kind from the preparation and the extraction, without its text",
    async ({ status, kind, nonRetryable }) => {
      const logs = captureLogs();
      const refused = Object.assign(new Error(MARKER), { status });
      const bound = await boundStage();
      const { stage, run } = bound;
      bound.countTokens.mockRejectedValueOnce(refused);
      const turnId = await opened(bound);

      const prepared = await failureOf(stage.prepareStageTurn({ turnId, generation: 0 }));

      await stage.prepareStageTurn({ turnId, generation: 0 });
      await bound.turn.llmIteration({ turnId, iteration: 1, generation: 0 });
      await bound.turn.persistTurn({ turnId, targets: [], streamed: [] });
      bound.chat.mockRejectedValueOnce(refused);
      const extracted = await failureOf(stage.extractStageArtifact(cursorOf(run)));

      for (const failure of [prepared, extracted]) {
        expect(failure).toMatchObject({ type: kind, nonRetryable, details: [{ kind }] });
        expect(JSON.stringify([failure.message, failure.details])).not.toContain(MARKER);
      }
      expect(logs.join("")).not.toContain(MARKER);
    },
  );

  it("returns a missing conversation from the open as an outcome", async () => {
    const { run, deps } = await boundStage();
    const stage = createStageActivities({
      ...deps,
      turnStore: { ...h.deps.turnStore, lockConversationForTurn: async () => undefined },
    });
    expect(await stage.openStageTurn(cursorOf(run))).toEqual({
      ok: false,
      error: { kind: "conversation_not_found" },
    });
  });

  it("heartbeats the preparation and the extraction, and cancels the extraction", async () => {
    const bound = await boundStage();
    const turnId = await opened(bound);
    heartbeat.mockClear();
    await bound.stage.prepareStageTurn({ turnId, generation: 0 });
    expect(heartbeat).toHaveBeenCalledTimes(1);
    await bound.turn.llmIteration({ turnId, iteration: 1, generation: 0 });
    await bound.turn.persistTurn({ turnId, targets: [], streamed: [] });

    const controller = new AbortController();
    const reason = new Error("cancelled");
    controller.abort(reason);
    asActivity(controller);
    heartbeat.mockClear();
    await expect(bound.stage.extractStageArtifact(cursorOf(bound.run))).rejects.toBe(reason);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    expect(bound.chat).not.toHaveBeenCalled();
  });
});
