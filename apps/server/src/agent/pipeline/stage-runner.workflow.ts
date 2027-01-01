/**
 * One pipeline stage on Temporal (design/stage-workflow.md → The workflow),
 * the `pipeline-stage-runner` function's job on the conversation's turn lane:
 * a gate stage parks the run; an agentic stage opens the stage's turn and runs
 * the turn's body (`handle-message/turn-body.ts`) with the stage's
 * preparation, then finishes the stage. Every activity loads what it needs by
 * id, so history holds ids, indexes, kinds and counts only.
 *
 * What precedes the turn runs inside the body's `open`, so the turn's query
 * and controls answer from the job's start. The turn's parts only record what
 * the stage owes; it is paid once the body has returned, in the cancellable
 * root scope. So a cancel ends the run `cancelled` in place of the finish, with
 * its notice, unless the finish commits first, which stands. Either way the
 * workflow ends cancelled.
 */

import {
  CancellationScope,
  continueAsNew,
  defineQuery,
  isCancellation,
  log,
  proxyActivities,
  proxyLocalActivities,
  setHandler,
  sleep,
  workflowInfo,
} from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { ActivityOutcome } from "../../temporal/activity.js";
import { readActivityFailure } from "../../temporal/activity-failure.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import {
  type ExitWritten,
  type PersistedTurn,
  runTurnBody,
  TURN_LIMITS,
  type TurnCarry,
  type TurnLimits,
  type TurnOpening,
  type TurnPhase,
  type TurnRun,
} from "../handle-message/turn-body.js";
import {
  cancelWins,
  endStage,
  notifyRun,
  type StageJob,
  type StageRunEnd,
  unreachableStage,
} from "./end-stage.js";
import {
  type LoadStageRunVerdict,
  type StageActivities,
  StageActivityErrorSchema,
  type StageErrorDetail,
  type StageRunFailure,
  StageTurnEndedSchema,
} from "./stage-activities.js";
import { STAGE_ACTIVITY_OPTIONS, STAGE_LOCAL_ACTIVITY_OPTIONS } from "./stage-activity-options.js";

const { loadStageRun } = proxyLocalActivities<StageActivities>(
  STAGE_LOCAL_ACTIVITY_OPTIONS.loadStageRun,
);
const { readOriginTurn } = proxyLocalActivities<StageActivities>(
  STAGE_LOCAL_ACTIVITY_OPTIONS.readOriginTurn,
);
const { parkStageAtGate } = proxyActivities<StageActivities>(
  STAGE_ACTIVITY_OPTIONS.parkStageAtGate,
);
const { openStageTurn } = proxyActivities<StageActivities>(STAGE_ACTIVITY_OPTIONS.openStageTurn);
const { prepareStageTurn } = proxyActivities<StageActivities>(
  STAGE_ACTIVITY_OPTIONS.prepareStageTurn,
);
const { finishStage } = proxyActivities<StageActivities>(STAGE_ACTIVITY_OPTIONS.finishStage);

/** How the job ended. `advanced`: the next stage is owed. `conversation_not_found`: it was deleted. */
export type StageOutcome = StageRunEnd | "parked" | "advanced" | "conversation_not_found";

/** Where the job is, as `stageStateQuery` returns it. */
export type StagePhase =
  | { kind: "loading" }
  | { kind: "origin_wait" }
  | { kind: "opening" }
  | { kind: "turn"; phase: TurnPhase }
  | { kind: "ending"; step: "finish" | "fail_run" | "notify" }
  | { kind: "done"; outcome: StageOutcome };

export const stageStateQuery = defineQuery<StagePhase>("stageState");

/** What a stage's waits are in one run, which a test workflow lowers. */
export interface StageLimits {
  turn: TurnLimits;
  /** Reads of the origin turn before the stage goes on without it, and the wait after each. */
  originReads: number;
  originPollMs: number;
  /** Waits on a turn that holds the conversation before the stage fails, and each one's length. */
  heldWaits: number;
  heldPollMs: number;
}

/** A stage's limits outside tests: 30 s for the origin turn, an hour for a held conversation. */
export const STAGE_LIMITS: StageLimits = {
  turn: TURN_LIMITS,
  originReads: 15,
  originPollMs: 2_000,
  heldWaits: 60,
  heldPollMs: 60_000,
};

/**
 * What the stage owes once the turn's body has returned. `reload`: the turn
 * was settled by another writer or before its result was lost, and the run
 * says which way.
 */
type Owed =
  | { kind: "finish" }
  | { kind: "notify_failed" }
  | { kind: "end"; failure: StageRunFailure }
  | { kind: "reload" }
  | { kind: "nothing"; outcome: StageOutcome }
  | { kind: "unreachable"; what: string };

type StageDue = FlowEventOf<"pipeline/stage.due">;

/** The job's position; `owed` is what the body's parts recorded last. */
interface Stage extends StageJob {
  limits: StageLimits;
  phase: StagePhase;
  /** The turn body's run, whose phase is the stage's while the turn runs. */
  turn: Pick<TurnRun, "phase"> | null;
  owed: Owed;
}

export async function pipelineStageWorkflow(
  event: StageDue,
  carried?: TurnCarry,
): Promise<StageOutcome> {
  return runStage(event, carried ?? null, STAGE_LIMITS);
}

/**
 * The stage's run, `pipelineStageWorkflow`'s body under the given limits; the
 * test bundle's workflows run it with short waits and pauses.
 */
export async function runStage(
  event: StageDue,
  carried: TurnCarry | null,
  limits: StageLimits,
): Promise<StageOutcome> {
  const { runId, stageIndex, iteration, conversationId } = event.data;
  const stage: Stage = {
    cursor: { runId, stageIndex, iteration },
    conversationId,
    workflowId: workflowInfo().workflowId,
    limits,
    phase: { kind: "loading" },
    turn: null,
    // A body that returns with nothing recorded found its turn settled.
    owed: { kind: "reload" },
  };
  setHandler(stageStateQuery, () => phaseOf(stage));
  return cancelWins(stage, async () => {
    try {
      await runTurnBody<"no_turn">(
        {
          open: (run) => open(stage, run),
          prepare: async (at) => outcomeValue(await prepareStageTurn(at)).kind,
          afterReply: async (_run, { persisted }) => {
            stage.owed = owedAfterReply(persisted);
          },
          afterFail: async (_run, { written }) => {
            stage.owed = owedAfterFail(written);
          },
          continueAsNew: (carry) => continueAsNew<typeof pipelineStageWorkflow>(event, carry),
        },
        {
          conversationId,
          carried,
          limits: limits.turn,
          onStart: (run) => {
            if (carried !== null) stage.turn = run;
          },
        },
      );
      const outcome = await pay(stage, stage.owed);
      enter(stage, { kind: "done", outcome });
      log.info("stage: done", { ...stage.cursor, jobId: stage.workflowId, outcome });
      return outcome;
    } catch (error) {
      if (!isCancellation(error)) throw error;
      const outcome = await end(stage, stageError("cancelled"));
      enter(stage, { kind: "done", outcome });
      throw error;
    }
  });
}

function phaseOf(stage: Stage): StagePhase {
  return stage.turn === null
    ? { ...stage.phase }
    : { kind: "turn", phase: { ...stage.turn.phase } };
}

/** Leave the turn's phase, if any, for one of the stage's own. */
function enter(stage: Stage, phase: StagePhase): void {
  stage.turn = null;
  stage.phase = phase;
}

function stageError(detail: StageErrorDetail): StageRunFailure {
  return { reason: "stage_error", detail };
}

/** A wrapped use case whose error union is empty: its value. */
function outcomeValue<T>(outcome: ActivityOutcome<T, never>): T {
  return outcome.ok ? outcome.value : outcome.error;
}

/** A stage-only activity's value, or, out of attempts, the run's end by the step and the failure's kind. */
type Stepped<T> = { kind: "ran"; value: T } | { kind: "out"; owed: Owed };

/**
 * Run one of the stage's own activities. Its failures never pause the run and
 * never reach the turn's exit; a cancellation is rethrown.
 */
async function step<T>(
  what: "load" | "origin" | "park" | "open" | "finish",
  call: () => Promise<T>,
): Promise<Stepped<T>> {
  try {
    return { kind: "ran", value: await call() };
  } catch (error) {
    const { kind } = readActivityFailure(error, StageActivityErrorSchema);
    return { kind: "out", owed: { kind: "end", failure: stageError(`${what}_${kind}`) } };
  }
}

/** Everything before the stage's turn: the turn it opened, or none with what the stage owes. */
async function open(stage: Stage, run: TurnRun): Promise<TurnOpening<"no_turn">> {
  const opened = await openStage(stage, 0);
  return match(opened)
    .returnType<TurnOpening<"no_turn">>()
    .with({ kind: "opened" }, (turn) => {
      stage.turn = run;
      return turn;
    })
    .with({ kind: "owes" }, ({ owed }) => {
      stage.owed = owed;
      return { kind: "skipped", reason: "no_turn" };
    })
    .exhaustive();
}

type StageOpening =
  { kind: "opened"; turnId: string; admittedAt: string } | { kind: "owes"; owed: Owed };

function owes(owed: Owed): StageOpening {
  return { kind: "owes", owed };
}

/**
 * Load the run, wait for its origin turn on the first pass, then park it or
 * open its turn; `waits` counts the passes a held conversation has cost.
 */
async function openStage(stage: Stage, waits: number): Promise<StageOpening> {
  const loaded = await step("load", () => loadStageRun(stage.cursor));
  return match(loaded)
    .returnType<Promise<StageOpening>>()
    .with({ kind: "out" }, async ({ owed }) => owes(owed))
    .with({ kind: "ran" }, async ({ value }) => {
      const waited = waits === 0 ? await waitForOrigin(stage, value) : null;
      return waited === null ? startStage(stage, value, waits) : owes(waited);
    })
    .exhaustive();
}

/** What the loaded run asks of the stage. */
async function startStage(
  stage: Stage,
  loaded: LoadStageRunVerdict,
  waits: number,
): Promise<StageOpening> {
  return match(loaded)
    .returnType<Promise<StageOpening>>()
    .with({ kind: "agentic" }, () => openTurn(stage, waits))
    .with({ kind: "gate" }, () => park(stage))
    .with({ kind: "ended" }, async () => owes({ kind: "finish" }))
    .with({ kind: "invalid" }, async ({ reason }) =>
      owes({ kind: "end", failure: { reason, detail: null } }),
    )
    .with({ kind: "failed" }, { kind: "stale" }, async ({ kind }) =>
      owes({ kind: "nothing", outcome: kind }),
    )
    .exhaustive();
}

/**
 * The first stage's wait for the turn that started the run, whose reply may
 * still be on its way in another conversation. Bounded: past it the stage
 * goes on. Null, or what a read out of attempts owes.
 */
async function waitForOrigin(stage: Stage, loaded: LoadStageRunVerdict): Promise<Owed | null> {
  const turnId = match(loaded)
    .returnType<string | null>()
    .with({ kind: "agentic" }, { kind: "gate" }, ({ originTurnId }) => originTurnId)
    .with({ kind: "ended" }, { kind: "failed" }, { kind: "invalid" }, { kind: "stale" }, () => null)
    .exhaustive();
  if (stage.cursor.stageIndex !== 0 || turnId === null) return null;
  enter(stage, { kind: "origin_wait" });
  for (let read = 0; read < stage.limits.originReads; read++) {
    const origin = await step("origin", () => readOriginTurn({ turnId }));
    const settled = match(origin)
      .returnType<{ owed: Owed | null } | null>()
      .with({ kind: "out" }, ({ owed }) => ({ owed }))
      .with({ kind: "ran", value: { kind: "ready" } }, () => ({ owed: null }))
      .with({ kind: "ran", value: { kind: "waiting" } }, () => null)
      .exhaustive();
    if (settled !== null) return settled.owed;
    await sleep(stage.limits.originPollMs);
  }
  log.warn("stage: origin turn still delivering; the stage goes on", { ...stage.cursor, turnId });
  return null;
}

async function park(stage: Stage): Promise<StageOpening> {
  enter(stage, { kind: "opening" });
  const parked = await step("park", () => parkStageAtGate(stage.cursor));
  return match(parked)
    .returnType<StageOpening>()
    .with({ kind: "out" }, ({ owed }) => owes(owed))
    .with({ kind: "ran" }, ({ value: { kind } }) => owes({ kind: "nothing", outcome: kind }))
    .exhaustive();
}

/**
 * Open the stage's turn, non-cancellable, so a cancel acts on the turn it
 * opened or on none. A conversation another turn holds is waited on: that
 * turn's workflow is closed, and the reconciler fails it.
 */
async function openTurn(stage: Stage, waits: number): Promise<StageOpening> {
  const { cursor, workflowId, limits } = stage;
  enter(stage, { kind: "opening" });
  const opened = await step("open", () =>
    CancellationScope.nonCancellable(() => openStageTurn({ ...cursor, workflowId })),
  );
  return (
    match(opened)
      .returnType<Promise<StageOpening>>()
      .with({ kind: "out" }, async ({ owed }) => owes(owed))
      .with({ kind: "ran", value: { ok: false } }, async ({ value: { error } }) =>
        owes({ kind: "nothing", outcome: error.kind }),
      )
      .with(
        { kind: "ran", value: { value: { kind: "opened" } } },
        async ({ value: { value } }) => ({
          kind: "opened",
          turnId: value.turnId,
          admittedAt: value.openedAt,
        }),
      )
      .with({ kind: "ran", value: { value: { kind: "held" } } }, async ({ value: { value } }) => {
        if (waits >= limits.heldWaits) {
          return owes({ kind: "end", failure: stageError("conversation_held") });
        }
        log.info("stage: another turn holds the conversation", {
          ...cursor,
          turnId: value.turnId,
          waits,
        });
        await sleep(limits.heldPollMs);
        return openStage(stage, waits + 1);
      })
      .with({ kind: "ran", value: { value: { kind: "spent" } } }, async () =>
        owes({ kind: "nothing", outcome: "stale" }),
      )
      // The run moved between the load and the open. Counted, so the loop is bounded.
      .with({ kind: "ran", value: { value: { kind: "stale" } } }, async () =>
        waits >= limits.heldWaits
          ? owes({ kind: "unreachable", what: "open_stale" })
          : openStage(stage, waits + 1),
      )
      .exhaustive()
  );
}

/** What a persisted reply leaves the stage owing, by what Complete did to the run. */
function owedAfterReply({ stage }: PersistedTurn): Owed {
  const ended = StageTurnEndedSchema.safeParse(stage);
  // The stage's own hook wrote it, so null, a chat turn's, can't be this turn's.
  if (!ended.success) return { kind: "unreachable", what: "chat_reply" };
  return match(ended.data)
    .returnType<Owed>()
    .with({ kind: "ended" }, () => ({ kind: "finish" }))
    .with({ kind: "failed" }, () => ({ kind: "notify_failed" }))
    .with({ kind: "run_moved" }, () => ({ kind: "nothing", outcome: "stale" }))
    .exhaustive();
}

/** What the turn's Fail leaves the stage owing, by what it did to the run. */
function owedAfterFail(written: ExitWritten): Owed {
  return match(written)
    .returnType<Owed>()
    .with({ kind: "failed", stageRun: { kind: "failed" } }, () => ({ kind: "notify_failed" }))
    .with({ kind: "failed", stageRun: { kind: "left" } }, () => ({
      kind: "nothing",
      outcome: "left",
    }))
    .with({ kind: "conversation_not_found" }, ({ kind }) => ({ kind: "nothing", outcome: kind }))
    .with({ kind: "settled" }, () => ({ kind: "reload" }))
    .with(
      { kind: "failed", stageRun: null },
      { kind: "no_turn" },
      { kind: "armed" },
      { kind: "superseded" },
      ({ kind }) => ({ kind: "unreachable", what: `exit_${kind}` }),
    )
    .exhaustive();
}

/** Pay what the stage owes, in the caller's cancellable scope. */
async function pay(stage: Stage, owed: Owed): Promise<StageOutcome> {
  return match(owed)
    .returnType<Promise<StageOutcome>>()
    .with({ kind: "finish" }, () => finish(stage))
    .with({ kind: "notify_failed" }, () => notified(stage, "failed"))
    .with({ kind: "end" }, ({ failure }) => end(stage, failure))
    .with({ kind: "reload" }, () => reload(stage))
    .with({ kind: "nothing" }, async ({ outcome }) => outcome)
    .with({ kind: "unreachable" }, async ({ what }) => {
      throw unreachableStage(what);
    })
    .exhaustive();
}

async function notified(
  stage: Stage,
  notice: "completed" | "failed",
): Promise<"completed" | "failed"> {
  enter(stage, { kind: "ending", step: "notify" });
  await notifyRun({ runId: stage.cursor.runId, notice });
  return notice;
}

/** Fail the run outside its turn, with its notice, whatever is cancelled meanwhile. */
function end(stage: Stage, failure: StageRunFailure): Promise<StageRunEnd> {
  return endStage(stage, {
    failure,
    ownTurnKind: failure.detail === "cancelled" ? "cancelled" : "internal",
    onStep: (at) => enter(stage, { kind: "ending", step: at }),
  });
}

/** Convert the ended stage's reply and move the run on. */
async function finish(stage: Stage): Promise<StageOutcome> {
  enter(stage, { kind: "ending", step: "finish" });
  const finished = await step("finish", async () => outcomeValue(await finishStage(stage.cursor)));
  return match(finished)
    .returnType<Promise<StageOutcome>>()
    .with({ kind: "out" }, ({ owed }) => pay(stage, owed))
    .with({ kind: "ran", value: { kind: "advanced" } }, async () => "advanced")
    .with({ kind: "ran", value: { kind: "completed" } }, () => notified(stage, "completed"))
    .with({ kind: "ran", value: { kind: "invalid" } }, () => notified(stage, "failed"))
    .with({ kind: "ran", value: { kind: "stale" } }, async () => "stale")
    .exhaustive();
}

/** A terminal turn whose end this run didn't write, or whose write's result it lost: the run says what is left. */
async function reload(stage: Stage): Promise<StageOutcome> {
  enter(stage, { kind: "loading" });
  const loaded = await step("load", () => loadStageRun(stage.cursor));
  return (
    match(loaded)
      .returnType<Promise<StageOutcome>>()
      .with({ kind: "out" }, ({ owed }) => pay(stage, owed))
      .with({ kind: "ran", value: { kind: "ended" } }, () => finish(stage))
      .with({ kind: "ran", value: { kind: "failed" } }, () => notified(stage, "failed"))
      .with({ kind: "ran", value: { kind: "stale" } }, async () => "stale")
      .with({ kind: "ran", value: { kind: "invalid" } }, ({ value: { reason } }) =>
        end(stage, { reason, detail: null }),
      )
      // A terminal turn never leaves its run in `turn`.
      .with(
        { kind: "ran", value: { kind: "agentic" } },
        { kind: "ran", value: { kind: "gate" } },
        () => {
          throw unreachableStage("settled_turn_held");
        },
      )
      .exhaustive()
  );
}
