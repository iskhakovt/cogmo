/**
 * `turnWorkflow` on the dev server over fake `TurnActivities`, scripted per
 * conversation: admission's outcomes, a plain turn through the turn lane,
 * tool groups by parallel safety and retry class, the degrade sources and the
 * cap, `turn_failed` and `stale`, a terminal kind out of attempts and the
 * exit that follows, each pausing kind's pause, timer and resume, the pause
 * ceiling and `MAX_PAUSES`, deliveries and telemetry emits out of attempts, a
 * native cancel, a paused turn's included, and the lane's report of it,
 * continue-as-new at a boundary and at a resume under a lowered history bound,
 * the `turnControl` update (resume now, the Decide precedence, its
 * rejections, a request outside the contract, a resume while the turn is
 * pausing, abandon at each phase, a control racing the turn's completion and
 * a native cancel, continue-as-new at a resume a control asked for, the
 * controls' query), no content in history, and the interrupt (design/turn-workflow.md →
 * Busy policy and interrupt) at each safe point and against the controls,
 * the pause, continue-as-new and a native cancel; a fake's request is the
 * conversation in `requests`, which `loadTurnFlags` reads. The pause tests
 * run the test bundle's short pause limits, the control tests its one-minute
 * pause timer.
 * The fakes make no model call, so the file has no cassette.
 */

import { randomUUID } from "node:crypto";
import { Context } from "@temporalio/activity";
import {
  WorkflowFailedError,
  WorkflowUpdateFailedError,
  WorkflowUpdateStage,
} from "@temporalio/client";
import { ApplicationFailure, CancelledFailure } from "@temporalio/common";
import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match } from "ts-pattern";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resultActivity } from "../temporal/activity.js";
import { FLOW_CAPS, flowWorkflowId } from "../temporal/flow/dispatcher.js";
import { laneStateQuery } from "../temporal/flow/messages.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import {
  type FlowHarness,
  readableHistory,
  recordHistory,
  startFlowHarness,
  until,
} from "../temporal/test/harness.js";
import { TEST_CONTROL_LIMITS, TEST_TURN_LIMITS } from "../temporal/test/turn.workflow.js";
import { expectDefined } from "../test/assertions.js";
import { cooldownClearedEventId } from "./cooldown.js";
import { TURN_ACTIVITY_OPTIONS } from "./handle-message/activity-options.js";
import type { CompleteIterationVerdict } from "./handle-message/complete-iteration.js";
import type { IterationCall, LlmIterationVerdict } from "./handle-message/llm-iteration.js";
import type { ProviderFailureKind } from "./handle-message/provider-failure.js";
import type { SessionStream } from "./handle-message/reply-deliveries.js";
import { createTurnReportActivities } from "./handle-message/report-turn-failure.js";
import type { PreparedTurn } from "./handle-message/settle-turn-inputs.js";
import type { ToolCallVerdict } from "./handle-message/tool-call.js";
import {
  type AdmitTurnVerdict,
  conversationDegradedEventId,
  type FailTurnVerdict,
  type InterruptTurnVerdict,
  type NotifyPausedArgs,
  type PersistTurnVerdict,
  type TurnActivities,
  type TurnFailKind,
  turnFailedWriteKey,
} from "./handle-message/turn-activities.js";
import { type TurnPhase, turnControlsQuery, turnStateQuery } from "./handle-message/turn-body.js";
import {
  type TurnControlAnswer,
  type TurnControlRequest,
  turnControlUpdate,
} from "./handle-message/turn-control.js";
import { turnInterruptSignal } from "./handle-message/turn-interrupt.js";
import type { TurnWorkflowResult } from "./handle-message.workflow.js";
import type { TurnStatusValue } from "./store/schema.js";
import {
  PHASE_RETRIES,
  sendTurnControl,
  systemTimer,
  temporalTurnControl,
} from "./turn/send-turn-control.js";
import { turnFunctions } from "./turn-functions.js";

/**
 * Content a fake puts where an activity's error text goes, as a provider's or
 * a statement's error carries content: no history may hold it.
 */
const MARKER = "planted-content-7c1e";

/** An activity error as content-bearing as a real one. */
function crash(what: string): Error {
  return new Error(`${what}: ${MARKER}`);
}

/** A provider kind, or a timeout, out of attempts. */
type FailingKind = ProviderFailureKind | "timed_out";

/**
 * An activity that fails with `fail` while the turn has taken fewer than
 * `pauses` pauses (absent: always), then answers `then` (absent: `final`).
 */
interface Failing {
  fail: FailingKind;
  pauses?: number;
  then?: LlmIterationVerdict;
}

/**
 * `late`: `final` after `ms`, never heartbeating, so a cancel never reaches
 * it. `stream`: heartbeats as a stream does until its cancel, or until
 * `endAfterMs` (null: never) has passed and it returns `final`; on the cancel
 * it acknowledges after `ackMs`, keeping its fragment (a `fragment` call)
 * and throwing the cancellation, or returns `value` when that is set, as an
 * outcome that committed first. `commit_then_cancel`: heartbeats until its
 * cancel, then stores `verdict` and throws the cancellation, as an attempt
 * whose outcome committed before its check of the signal. `commit_then_die`:
 * every attempt goes silent until the server times it out, the last storing
 * `verdict` first, as a worker that died after its outcome committed.
 */
type LlmStep =
  | LlmIterationVerdict
  | Failing
  | { kind: "stale" }
  | { kind: "block" }
  | { kind: "late"; ms: number }
  | {
      kind: "stream";
      ackMs: number;
      value: LlmIterationVerdict | null;
      endAfterMs: number | null;
    }
  | { kind: "commit_then_cancel"; verdict: LlmIterationVerdict }
  | { kind: "commit_then_die"; verdict: LlmIterationVerdict };

/** How a stream close ends: it closes, `throws` on every attempt, or `blocks` past a cancel. */
type StreamClose = "closes" | "throws" | "blocks";

/** One conversation's scripted turn. */
interface Script {
  /** `throw`: every attempt fails, non-retryably. */
  admit: AdmitTurnVerdict | "not_found" | "throw";
  /** How long admission takes. */
  admitDelayMs: number;
  prepare: PreparedTurn | Failing;
  /** `llmIteration`'s answer by iteration, from 1; past the end, `continue`. */
  iterations: LlmStep[];
  /** A call's answer by position and attempt; a throw fails the attempt, a block waits for its cancel. */
  tool: (position: number, attempt: number) => ToolCallVerdict | "throw" | "block";
  /** `completeIteration`'s answer by iteration; absent, `continue`. */
  complete: Map<number, CompleteIterationVerdict>;
  persist: PersistTurnVerdict;
  /** How long `persistTurn` takes. */
  persistDelayMs: number;
  /** How long `pauseTurn` takes once it has paused the turn, the pause not yet readable. */
  pauseDelayMs: number;
  /** How long the pause notice takes, the pause already readable. */
  pauseNoticeDelayMs: number;
  /** How long `resumeTurn` takes. */
  resumeDelayMs: number;
  /** Delivery ids whose send fails non-retryably. */
  failingDeliveries: Set<string>;
  /** `finishStream(failed)`. */
  failedStream: StreamClose;
  /** `finishStream(stopped)`. */
  stoppedStream: StreamClose;
  /** `interruptTurn`'s verdict. */
  stop: InterruptTurnVerdict | "conversation_not_found";
  /** How long `interruptTurn` takes. */
  stopDelayMs: number;
  /**
   * Routing records the request to stop the turn when `activity` first
   * starts, then sends the signal when `signal` is set.
   */
  requestOn: { activity: FakeActivity; signal: boolean } | null;
  /** The request reads recorded from the turn's continued run on, never in its first run. */
  requestInContinuedRun: boolean;
  /** `loadTurnFlags` fails out of attempts once a `toolCall` has started. */
  flagsBreakOnToolCall: boolean;
  /** `resolveReplyTargets` fails out of attempts. */
  targetsThrow: boolean;
  /** Fail's attempts that throw before one commits. */
  failThrows: number;
  fail: FailTurnVerdict | "conversation_not_found";
  /** Fail's verdict for a kind listed here, in place of `fail`. */
  failByKind: Partial<Record<TurnFailKind, FailTurnVerdict>>;
  /** The turn workflow's failure notice terminates the workflow before it returns. */
  terminateOnNotice: boolean;
  /** The best-effort activities (the notices, `failDelivery`, `announceReply`) fail non-retryably. */
  bestEffortThrows: boolean;
  /** `loadTurnFlags`' status by call, from 0; past the end, the turn's own. */
  flags: TurnStatusValue[];
  /** `pauseTurn` and `resumeTurn` read the turn with this status, and return `stale`. */
  staleAt: { activity: "pauseTurn" | "resumeTurn"; status: TurnStatusValue } | null;
  /** Another writer fails the turn after the first read of it paused. */
  failWhilePaused: boolean;
}

/**
 * The turn workflow's activities, the pause notice it runs from routing's
 * set, and `fragment`: a cancelled `stream` step keeping what it streamed.
 */
type FakeActivity = keyof TurnActivities | "notifyPaused" | "fragment";

interface Call {
  activity: FakeActivity;
  args: Record<string, unknown>;
  attempt: number;
  at: number;
  /** The workflow run that called it. */
  runId: string;
}

/** Longer than `TURN_HEARTBEAT_TIMEOUT` (15 s), so the server times a silent attempt out. */
const SILENCE_MS = 17_000;

/** The control tests' pause timer. */
const TEST_CONTROL_TIMER_MS = TEST_CONTROL_LIMITS.pauseTimer.initialMs;

/** `turnWorkflow`'s pause ceiling. */
const CEILING_MS = 24 * 60 * 60 * 1_000;

/** An admission's claim time `agoMs` before now: the pause clock's origin. */
function admittedAt(agoMs = 0): string {
  return new Date(Date.now() - agoMs).toISOString();
}

const scripts = new Map<string, Script>();
/** The turn's status and pause generation as the pause fakes keep them, per conversation. */
const turnStates = new Map<string, { status: TurnStatusValue; generation: number }>();
const turnToConversation = new Map<string, string>();
const calls = new Map<string, Call[]>();
/** Tool calls in flight per conversation, and the most at once. */
const inFlight = new Map<string, { now: number; max: number }>();
/** The conversations whose turn carries a request to stop it, as `interrupt_wake_id`. */
const requests = new Set<string>();
/** The conversations whose `loadTurnFlags` fails out of attempts. */
const brokenFlags = new Set<string>();
/** The verdict an iteration's row stores, by `<conversationId>:<iteration>`, which a later call returns. */
const storedIterations = new Map<string, LlmIterationVerdict>();
/** The first run id each conversation's turn workflow ran under. */
const firstRuns = new Map<string, string>();

function script(overrides: Partial<Script>): Script {
  return {
    admit: { kind: "admitted", turnId: randomUUID(), admittedAt: admittedAt() },
    admitDelayMs: 0,
    prepare: { kind: "prepared", voice: false },
    iterations: [{ kind: "final" }],
    tool: () => ({ kind: "ok" }),
    complete: new Map(),
    persist: {
      kind: "persisted",
      replyMessageId: randomUUID(),
      clearedCooldownEpoch: null,
      owedDeliveryIds: [],
      stage: null,
    },
    persistDelayMs: 0,
    pauseDelayMs: 0,
    pauseNoticeDelayMs: 0,
    resumeDelayMs: 0,
    failingDeliveries: new Set(),
    failedStream: "closes",
    stoppedStream: "closes",
    stop: { kind: "interrupted" },
    stopDelayMs: 0,
    requestOn: null,
    requestInContinuedRun: false,
    flagsBreakOnToolCall: false,
    targetsThrow: false,
    failThrows: 0,
    fail: { kind: "failed", turnId: randomUUID(), stageRun: null },
    failByKind: {},
    terminateOnNotice: false,
    bestEffortThrows: false,
    flags: [],
    staleAt: null,
    failWhilePaused: false,
    ...overrides,
  };
}

function turnState(conversationId: string): { status: TurnStatusValue; generation: number } {
  const state = turnStates.get(conversationId) ?? { status: "open", generation: 0 };
  turnStates.set(conversationId, state);
  return state;
}

/** Whether a `Failing` step still fails at the turn's generation. */
function stillFailing(step: Failing, generation: number): boolean {
  return generation < (step.pauses ?? Number.POSITIVE_INFINITY);
}

/**
 * A failure of `kind` as the activity ends with it: a timeout by going
 * silent past `TURN_HEARTBEAT_TIMEOUT`, so the server times the attempt out.
 */
async function failWith(kind: FailingKind): Promise<Result<never, { kind: ProviderFailureKind }>> {
  if (kind === "timed_out") {
    await sleep(SILENCE_MS);
    throw new Error("unreachable: the server timed the silent attempt out");
  }
  return err({ kind });
}

function conversationOf(args: { conversationId?: unknown; turnId?: unknown }): string {
  if (typeof args.conversationId === "string") return args.conversationId;
  const turnId = typeof args.turnId === "string" ? args.turnId : "";
  return expectDefined(turnToConversation.get(turnId), `the conversation of turn ${turnId}`);
}

function record(activity: FakeActivity, args: object): Script {
  const fields = { ...args };
  const conversationId = conversationOf(fields);
  const { info } = Context.current();
  const runId = info.workflowExecution?.runId ?? "";
  const log = calls.get(conversationId) ?? [];
  log.push({ activity, args: fields, attempt: info.attempt, at: Date.now(), runId });
  calls.set(conversationId, log);
  if (!firstRuns.has(conversationId)) firstRuns.set(conversationId, runId);
  return expectDefined(scripts.get(conversationId), `${conversationId}'s script`);
}

/** Send the turn workflow running this activity the `turnInterrupt` signal, as routing does. */
async function signalOwnTurn(): Promise<void> {
  const workflowId = expectDefined(
    Context.current().info.workflowExecution?.workflowId,
    "the turn's workflow id",
  );
  await flow.temporal.client.workflow.getHandle(workflowId).signal(turnInterruptSignal);
}

/** The request a script records when `activity` first starts: the row, then the signal. */
async function routeScriptedRequest(activity: FakeActivity, args: object): Promise<void> {
  const conversationId = conversationOf({ ...args });
  const requestOn = scripts.get(conversationId)?.requestOn;
  if (requestOn?.activity !== activity || requests.has(conversationId)) return;
  requests.add(conversationId);
  if (requestOn.signal) await signalOwnTurn();
}

/** How many times `activity` ran for the conversation so far, this call included. */
function ranSoFar(conversationId: string, activity: FakeActivity): number {
  return (calls.get(conversationId) ?? []).filter((c) => c.activity === activity).length;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Heartbeat until the activity is cancelled, which rejects. */
async function untilCancelled(): Promise<never> {
  const context = Context.current();
  const beat = setInterval(() => context.heartbeat(), 200);
  try {
    await context.cancelled;
  } finally {
    clearInterval(beat);
  }
  throw new Error("unreachable: a cancelled activity rejects");
}

/** A best-effort activity: it records the call and fails non-retryably when the script says so. */
async function bestEffortCall(activity: FakeActivity, args: object): Promise<void> {
  const s = record(activity, args);
  if (s.bestEffortThrows) throw ApplicationFailure.nonRetryable(`${activity}: ${MARKER}`, "Error");
}

/** A provider failure as `resultActivity` throws it: `provider_unavailable` retried, the rest not. */
const PROVIDER_DISPOSITIONS = {
  provider_unavailable: "retryable",
  auth: "non_retryable",
  billing: "non_retryable",
  bad_request: "non_retryable",
} as const;

const fakePrepareTurn = resultActivity(
  async (args: {
    turnId: string;
  }): Promise<Result<PreparedTurn, { kind: ProviderFailureKind }>> => {
    const s = record("prepareTurn", args);
    await routeScriptedRequest("prepareTurn", args);
    const { prepare } = s;
    if (!("fail" in prepare)) return ok(prepare);
    const { generation } = turnState(conversationOf(args));
    return stillFailing(prepare, generation)
      ? await failWith(prepare.fail)
      : ok({ kind: "prepared", voice: false });
  },
  PROVIDER_DISPOSITIONS,
);

const fakeLlmIteration = resultActivity(
  async (args: {
    turnId: string;
    generation: number;
    iteration: number;
  }): Promise<Result<LlmIterationVerdict, { kind: ProviderFailureKind } | { kind: "stale" }>> => {
    const s = record("llmIteration", args);
    // As `llmIteration` reads the rows: a stored verdict, then a request, before any claim.
    const conversationId = conversationOf(args);
    const stored = storedIterations.get(`${conversationId}:${args.iteration}`);
    if (stored !== undefined) return ok(stored);
    if (requests.has(conversationId)) return ok({ kind: "interrupted" });
    await routeScriptedRequest("llmIteration", args);
    const step: LlmStep = s.iterations[args.iteration - 1] ?? { kind: "continue" };
    if ("fail" in step) {
      return stillFailing(step, args.generation)
        ? await failWith(step.fail)
        : ok(step.then ?? { kind: "final" });
    }
    return match(step)
      .returnType<
        Promise<Result<LlmIterationVerdict, { kind: ProviderFailureKind } | { kind: "stale" }>>
      >()
      .with({ kind: "stale" }, async () => err({ kind: "stale" }))
      .with({ kind: "block" }, () => untilCancelled())
      .with({ kind: "late" }, async ({ ms }) => {
        await sleep(ms);
        return ok({ kind: "final" });
      })
      .with({ kind: "stream" }, (stream) => streamStep(args, stream))
      .with({ kind: "commit_then_cancel" }, async ({ verdict }) => {
        const cancelled = await untilCancelled().catch((reason: unknown) => reason);
        storedIterations.set(`${conversationId}:${args.iteration}`, verdict);
        throw cancelled;
      })
      .with({ kind: "commit_then_die" }, async ({ verdict }) => {
        if (
          Context.current().info.attempt ===
          TURN_ACTIVITY_OPTIONS.llmIteration.retry.maximumAttempts
        ) {
          storedIterations.set(`${conversationId}:${args.iteration}`, verdict);
        }
        return failWith("timed_out");
      })
      .otherwise(async (verdict) => ok(verdict));
  },
  { ...PROVIDER_DISPOSITIONS, stale: "outcome" },
);

/** A failed or stopped stream's close, as the script says. */
async function closeStream(close: StreamClose): Promise<{ sessions: SessionStream[] }> {
  return (
    match(close)
      .returnType<Promise<{ sessions: SessionStream[] }>>()
      .with("closes", async () => ({ sessions: [] }))
      .with("throws", async () => {
        throw crash("stream close failed");
      })
      // Not heartbeating, so a cancel never reaches it: it outlives the workflow's wait.
      .with("blocks", async () => {
        await sleep(5_000);
        return { sessions: [] };
      })
      .exhaustive()
  );
}

/** A `stream` step: heartbeats until its cancel or its end, then as `LlmStep` says. */
async function streamStep(
  args: { turnId: string },
  stream: Extract<LlmStep, { kind: "stream" }>,
): Promise<Result<LlmIterationVerdict, never>> {
  const context = Context.current();
  const beat = setInterval(() => context.heartbeat(), 200);
  const ended =
    stream.endAfterMs === null ? new Promise<never>(() => {}) : sleep(stream.endAfterMs);
  const outcome = await Promise.race([
    context.cancelled.catch((reason: unknown) => ({ cancelled: reason })),
    ended.then(() => ({ cancelled: null })),
  ]).finally(() => clearInterval(beat));
  if (outcome.cancelled === null) return ok({ kind: "final" });
  await sleep(stream.ackMs);
  if (stream.value !== null) return ok(stream.value);
  record("fragment", args);
  throw outcome.cancelled;
}

const activities: TurnActivities = {
  admitTurn: async (args) => {
    const s = record("admitTurn", args);
    await routeScriptedRequest("admitTurn", args);
    await sleep(s.admitDelayMs);
    return match(s.admit)
      .returnType<Awaited<ReturnType<TurnActivities["admitTurn"]>>>()
      .with("not_found", () => ({ ok: false, error: { kind: "conversation_not_found" } }))
      .with("throw", () => {
        throw ApplicationFailure.nonRetryable(`admission: ${MARKER}`, "TypeError");
      })
      .with({ kind: "admitted" }, (admitted) => {
        turnToConversation.set(admitted.turnId, args.conversationId);
        return { ok: true, value: admitted };
      })
      .otherwise((verdict) => ({ ok: true, value: verdict }));
  },
  notifyInCooldown: (args) => bestEffortCall("notifyInCooldown", args),
  notifyTurnFailure: async (args) => {
    await bestEffortCall("notifyTurnFailure", args);
    const s = expectDefined(scripts.get(args.conversationId), "the script");
    const workflowId = Context.current().info.workflowExecution?.workflowId ?? "";
    // The turn workflow's notice, not the report's: terminate the turn while it runs.
    if (s.terminateOnNotice && workflowId.startsWith("handle-message:")) {
      await flow.temporal.client.workflow.getHandle(workflowId).terminate("test");
    }
  },
  prepareTurn: fakePrepareTurn,
  llmIteration: fakeLlmIteration,
  toolCall: async (args) => {
    const s = record("toolCall", args);
    await routeScriptedRequest("toolCall", args);
    const conversationId = conversationOf(args);
    if (s.flagsBreakOnToolCall) brokenFlags.add(conversationId);
    const flight = inFlight.get(conversationId) ?? { now: 0, max: 0 };
    inFlight.set(conversationId, flight);
    flight.now += 1;
    flight.max = Math.max(flight.max, flight.now);
    try {
      await sleep(100);
      const verdict = s.tool(args.position, Context.current().info.attempt);
      if (verdict === "throw") throw crash("handler crashed");
      if (verdict === "block") return await untilCancelled();
      return verdict;
    } finally {
      flight.now -= 1;
    }
  },
  completeIteration: async (args) => {
    const s = record("completeIteration", args);
    await routeScriptedRequest("completeIteration", args);
    return s.complete.get(args.iteration) ?? { kind: "continue" };
  },
  degradedReply: async (args) => {
    record("degradedReply", args);
    await routeScriptedRequest("degradedReply", args);
  },
  finishStream: async (args) => {
    const s = record("finishStream", args);
    return match(args.ending)
      .returnType<Promise<{ sessions: SessionStream[] }>>()
      .with("complete", async () => ({
        sessions: [{ sessionId: randomUUID(), textCovered: false, mediaSent: [] }],
      }))
      .with("stopped", () => closeStream(s.stoppedStream))
      .with("failed", () => closeStream(s.failedStream))
      .exhaustive();
  },
  resolveReplyTargets: async (args) => {
    const s = record("resolveReplyTargets", args);
    if (s.targetsThrow) throw ApplicationFailure.nonRetryable(`targets: ${MARKER}`, "Error");
    return { targets: [{ sessionId: randomUUID(), parts: ["text"], batch: false }] };
  },
  persistTurn: async (args) => {
    const s = record("persistTurn", args);
    await routeScriptedRequest("persistTurn", args);
    await sleep(s.persistDelayMs);
    return s.persist;
  },
  deliverToSession: async (args) => {
    const s = record("deliverToSession", args);
    if (s.failingDeliveries.has(args.deliveryId)) {
      throw ApplicationFailure.nonRetryable(`send failed: ${MARKER}`, "NothingToSend");
    }
    return { ok: true, value: { kind: "delivered" } };
  },
  failDelivery: async (args) => {
    await bestEffortCall("failDelivery", args);
    return { kind: "failed" };
  },
  announceReply: async (args) => {
    await bestEffortCall("announceReply", args);
    return { kind: "announced" };
  },
  loadTurnFlags: async (args) => {
    const s = record("loadTurnFlags", args);
    const conversationId = conversationOf(args);
    const seen = ranSoFar(conversationId, "loadTurnFlags");
    const state = turnState(conversationId);
    const status = s.flags[seen - 1] ?? state.status;
    if (s.failWhilePaused && state.status === "paused") state.status = "failed";
    if (brokenFlags.has(conversationId)) {
      throw ApplicationFailure.nonRetryable(`flags: ${MARKER}`, "Error");
    }
    const continued =
      s.requestInContinuedRun &&
      firstRuns.get(conversationId) !== Context.current().info.workflowExecution?.runId;
    return {
      status,
      generation: state.generation,
      interruptRequested: requests.has(conversationId) || continued,
    };
  },
  pauseTurn: async (args) => {
    const s = record("pauseTurn", args);
    const state = turnState(args.conversationId);
    if (s.staleAt?.activity === "pauseTurn") {
      return { kind: "stale", status: s.staleAt.status, generation: state.generation };
    }
    if (state.status === "open" && state.generation === args.generation - 1) {
      state.status = "paused";
      state.generation = args.generation;
    }
    await sleep(s.pauseDelayMs);
    return state.status === "paused" && state.generation === args.generation
      ? { kind: "paused", generation: state.generation }
      : { kind: "stale", status: state.status, generation: state.generation };
  },
  resumeTurn: async (args) => {
    const s = record("resumeTurn", args);
    await routeScriptedRequest("resumeTurn", args);
    await sleep(s.resumeDelayMs);
    const state = turnState(args.conversationId);
    if (s.staleAt?.activity === "resumeTurn") {
      return { kind: "stale", status: s.staleAt.status, generation: state.generation };
    }
    // As the store's guard: a paused turn carrying a request stays paused.
    if (state.status === "paused" && requests.has(args.conversationId)) {
      return { kind: "interrupt_requested" };
    }
    if (state.status === "paused" && state.generation === args.generation) state.status = "open";
    return state.status === "open" && state.generation === args.generation
      ? { kind: "resumed" }
      : { kind: "stale", status: state.status, generation: state.generation };
  },
  failTurnAndArm: async (args) => {
    const s = record("failTurnAndArm", args);
    if (ranSoFar(args.conversationId, "failTurnAndArm") <= s.failThrows) {
      throw crash("database unreachable");
    }
    const verdict = s.failByKind[args.kind] ?? s.fail;
    return verdict === "conversation_not_found"
      ? { ok: false, error: { kind: "conversation_not_found" } }
      : { ok: true, value: verdict };
  },
  interruptTurn: async (args) => {
    const s = record("interruptTurn", args);
    await sleep(s.stopDelayMs);
    return s.stop === "conversation_not_found"
      ? { ok: false, error: { kind: "conversation_not_found" } }
      : { ok: true, value: s.stop };
  },
};

let flow: FlowHarness;

beforeAll(async () => {
  const reportActivities = createTurnReportActivities({
    failTurnAndArm: async (args) => {
      const written = await activities.failTurnAndArm(args);
      return written.ok ? ok(written.value) : err(written.error);
    },
  });
  flow = await startFlowHarness(
    turnFunctions().filter((fn) => fn.id === "handle-message" || fn.id === "report-turn-failure"),
    FLOW_CAPS,
    {
      activities: {
        ...activities,
        ...reportActivities,
        notifyPaused: async (args: NotifyPausedArgs) => {
          await bestEffortCall("notifyPaused", args);
          await sleep(
            expectDefined(scripts.get(args.conversationId), "the script").pauseNoticeDelayMs,
          );
        },
      },
    },
  );
});

afterAll(async () => {
  await flow?.close();
});

function wakeEvent(conversationId: string): FlowEventOf<"turn/wake"> {
  const readyId = `ready-${randomUUID()}`;
  return {
    name: "turn/wake",
    id: `turn-wake-${readyId}`,
    data: { conversationId, wakeEventId: readyId, origin: "window", triggerInboundId: null },
  };
}

interface Ran {
  conversationId: string;
  turnId: string;
  workflowId: string;
  result: TurnWorkflowResult;
  calls: Call[];
}

/** Start the turn workflow (or `workflowType`) directly for a scripted conversation and wait for it. */
async function runScripted(s: Script, workflowType: string): Promise<Ran> {
  const conversationId = randomUUID();
  scripts.set(conversationId, s);
  const event = wakeEvent(conversationId);
  const workflowId = flowWorkflowId("handle-message", event.id);
  const handle = await flow.temporal.client.workflow.start(workflowType, {
    taskQueue: flow.taskQueue,
    workflowId,
    args: [event],
  });
  const result: TurnWorkflowResult = await handle.result();
  return {
    conversationId,
    turnId: typeof s.admit === "object" && s.admit.kind === "admitted" ? s.admit.turnId : "",
    workflowId,
    result,
    calls: calls.get(conversationId) ?? [],
  };
}

function names(ran: { calls: Call[] }): string[] {
  return ran.calls.map((c) => c.activity);
}

function callsOf(ran: { calls: Call[] }, activity: FakeActivity): Call[] {
  return ran.calls.filter((c) => c.activity === activity);
}

/** The events the run emitted, as the harness's Inngest side received them. */
function emitted(conversationId: string) {
  return flow.inngestSent.filter(
    (event) =>
      typeof event.data === "object" &&
      event.data !== null &&
      "conversationId" in event.data &&
      event.data.conversationId === conversationId,
  );
}

function tools(...plan: Array<[number, boolean, IterationCall["retry"]]>): LlmIterationVerdict {
  return {
    kind: "tools",
    calls: plan.map(([position, parallelSafe, retry]) => ({ position, parallelSafe, retry })),
  };
}

/** The epoch of the cooldown a scripted admission finds open. */
const COOLDOWN_EPOCH = "2026-05-19T12:00:00.000Z";

describe("turnWorkflow: admission", () => {
  it.each([
    [{ kind: "none" } as const, "none"],
    [{ kind: "deferred", turnId: randomUUID() } as const, "deferred"],
    [{ kind: "settled" } as const, "settled"],
    [{ kind: "cooldown", notify: false, lastErroredAt: COOLDOWN_EPOCH } as const, "cooldown"],
  ])("%o ends the run skipped, with nothing after admission", async (admit, reason) => {
    const ran = await runScripted(script({ admit }), "turnWorkflow");
    expect(ran.result).toEqual({ status: "skipped", reason });
    expect(names(ran)).toEqual(["admitTurn"]);
  });

  it("sends the in-cooldown notice when admission owes it, for the cooldown admission found", async () => {
    const ran = await runScripted(
      script({ admit: { kind: "cooldown", notify: true, lastErroredAt: COOLDOWN_EPOCH } }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "skipped", reason: "cooldown" });
    expect(names(ran)).toEqual(["admitTurn", "notifyInCooldown"]);
    expect(expectDefined(ran.calls[1], "notifyInCooldown").args).toEqual({
      conversationId: ran.conversationId,
      lastErroredAt: COOLDOWN_EPOCH,
    });
    await recordHistory(flow, "turn-in-cooldown", ran.workflowId, null);
  });

  it("ends a run whose conversation is gone skipped", async () => {
    const ran = await runScripted(script({ admit: "not_found" }), "turnWorkflow");
    expect(ran.result).toEqual({ status: "skipped", reason: "conversation_not_found" });
    expect(names(ran)).toEqual(["admitTurn"]);
  });

  it("passes the workflow id as the execution key and the wake's origin", async () => {
    const ran = await runScripted(script({ admit: { kind: "none" } }), "turnWorkflow");
    expect(expectDefined(ran.calls[0], "admitTurn").args).toEqual({
      conversationId: ran.conversationId,
      executionKey: ran.workflowId,
      wake: { origin: "window", triggerInboundId: null },
    });
  });
});

describe("turnWorkflow: a plain turn", () => {
  it("runs through the turn lane: admit, prepare, one iteration, the ending, deliveries, announce", async () => {
    const conversationId = randomUUID();
    const deliveries = [randomUUID(), randomUUID()];
    const s = script({
      persist: {
        kind: "persisted",
        replyMessageId: randomUUID(),
        clearedCooldownEpoch: null,
        owedDeliveryIds: deliveries,
        stage: null,
      },
    });
    scripts.set(conversationId, s);
    const event = wakeEvent(conversationId);
    expect((await flow.dispatcher.emit([event])).isOk()).toBe(true);
    const workflowId = flowWorkflowId("handle-message", event.id);
    const handle = flow.temporal.client.workflow.getHandle(workflowId);
    const deadline = Date.now() + 20_000;
    let result: TurnWorkflowResult | undefined;
    while (result === undefined) {
      try {
        result = await handle.result();
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    expect(result).toMatchObject({ status: "completed" });
    const ran = { calls: calls.get(conversationId) ?? [] };
    expect(names(ran)).toEqual([
      "admitTurn",
      "loadTurnFlags",
      "prepareTurn",
      "loadTurnFlags",
      "llmIteration",
      "finishStream",
      "resolveReplyTargets",
      "persistTurn",
      "deliverToSession",
      "deliverToSession",
      "announceReply",
    ]);
    expect(callsOf(ran, "deliverToSession").map((c) => c.args.deliveryId)).toEqual(deliveries);
    expect(callsOf(ran, "finishStream").map((c) => c.args.ending)).toEqual(["complete"]);
    expect(await handle.query(turnStateQuery)).toEqual({ kind: "done", outcome: "completed" });
    await recordHistory(flow, "turn-plain", workflowId, null);
  });
});

describe("turnWorkflow: tools", () => {
  it("runs three parallel-safe calls at once, then the serial call, then closes the iteration", async () => {
    const ran = await runScripted(
      script({
        iterations: [
          tools([0, true, "safe"], [1, true, "in_settle"], [2, true, "safe"], [3, false, "once"]),
          { kind: "final" },
        ],
      }),
      "turnWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(inFlight.get(ran.conversationId)?.max).toBe(3);
    const toolCalls = callsOf(ran, "toolCall");
    expect(toolCalls.map((c) => c.args.position)).toEqual(expect.arrayContaining([0, 1, 2, 3]));
    const serial = expectDefined(
      toolCalls.find((c) => c.args.position === 3),
      "the serial call",
    );
    const groupStarts = toolCalls.filter((c) => c.args.position !== 3).map((c) => c.at);
    // The group's calls take 100 ms each: the serial call starts once they ended.
    expect(serial.at).toBeGreaterThanOrEqual(Math.max(...groupStarts) + 90);
    expect(names(ran).slice(names(ran).lastIndexOf("toolCall") + 1, -1)).toEqual([
      "loadTurnFlags",
      "completeIteration",
      "loadTurnFlags",
      "llmIteration",
      "finishStream",
      "resolveReplyTargets",
      "persistTurn",
    ]);
    await recordHistory(flow, "turn-tools", ran.workflowId, null);
  });

  it("runs at most 50 calls of a longer parallel-safe group at once", async () => {
    const plan = Array.from({ length: 60 }, (_, i): [number, boolean, "safe"] => [i, true, "safe"]);
    const ran = await runScripted(
      script({ iterations: [tools(...plan), { kind: "final" }] }),
      "turnWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(callsOf(ran, "toolCall")).toHaveLength(60);
    // The worker also runs at most 50 activities at once, so the groups are
    // read from history: the calls each workflow task scheduled together.
    const history = await flow.temporal.client.workflow.getHandle(ran.workflowId).fetchHistory();
    const scheduledBy = (history.events ?? []).flatMap((event) => {
      const scheduled = event.activityTaskScheduledEventAttributes;
      return scheduled?.activityType?.name === "toolCall"
        ? [String(scheduled.workflowTaskCompletedEventId)]
        : [];
    });
    expect(Object.values(R.countBy(scheduledBy, R.identity()))).toEqual([50, 10]);
  });

  it("gives a once call one attempt and a safe call its retries, and closes the iteration either way", async () => {
    const ran = await runScripted(
      script({
        iterations: [tools([0, false, "once"], [1, false, "safe"]), { kind: "final" }],
        tool: (position, attempt) => (position === 0 || attempt === 1 ? "throw" : { kind: "ok" }),
      }),
      "turnWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    const attempts = (position: number) =>
      callsOf(ran, "toolCall")
        .filter((c) => c.args.position === position)
        .map((c) => c.attempt);
    expect(attempts(0)).toEqual([1]);
    expect(attempts(1)).toEqual([1, 2]);
    expect(callsOf(ran, "completeIteration")).toHaveLength(1);
  });
});

describe("turnWorkflow: degraded endings", () => {
  it("ends on llmIteration's degrade with the degraded reply and emits conversation/degraded", async () => {
    const ran = await runScripted(
      script({ iterations: [{ kind: "degrade", reason: "refusal" }] }),
      "turnWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(callsOf(ran, "degradedReply").map((c) => c.args.reason)).toEqual(["refusal"]);
    expect(emitted(ran.conversationId)).toEqual([
      expect.objectContaining({
        name: "conversation/degraded",
        id: conversationDegradedEventId(ran.turnId),
        data: {
          conversationId: ran.conversationId,
          runId: ran.workflowId,
          triggerInboundId: null,
          subtype: "refusal",
          reason: "refusal",
        },
      }),
    ]);
    await recordHistory(flow, "turn-degraded", ran.workflowId, null);
  });

  it("ends on completeIteration's degrade", async () => {
    const ran = await runScripted(
      script({
        iterations: [tools([0, true, "safe"])],
        complete: new Map([[1, { kind: "degrade", reason: "stuck_loop" }]]),
      }),
      "turnWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(callsOf(ran, "degradedReply").map((c) => c.args.reason)).toEqual(["stuck_loop"]);
    expect(callsOf(ran, "llmIteration")).toHaveLength(1);
  });

  it("ends at the cap with the iteration_cap reply after 20 iterations", async () => {
    const ran = await runScripted(script({ iterations: [] }), "turnWorkflow");
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(callsOf(ran, "llmIteration").map((c) => c.args.iteration)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    expect(callsOf(ran, "degradedReply").map((c) => c.args.reason)).toEqual(["iteration_cap"]);
  });

  it("emits conversation/cooldown/cleared when the persist cleared an epoch", async () => {
    const epoch = new Date(Date.now() - 5_000).toISOString();
    const ran = await runScripted(
      script({
        persist: {
          kind: "persisted",
          replyMessageId: randomUUID(),
          clearedCooldownEpoch: epoch,
          owedDeliveryIds: [],
          stage: null,
        },
      }),
      "turnWorkflow",
    );
    expect(emitted(ran.conversationId)).toEqual([
      expect.objectContaining({
        name: "conversation/cooldown/cleared",
        id: cooldownClearedEventId(ran.conversationId, epoch),
        data: expect.objectContaining({ conversationId: ran.conversationId, clearedBy: "success" }),
      }),
    ]);
    await recordHistory(flow, "turn-cooldown-cleared", ran.workflowId, null);
  });
});

describe("turnWorkflow: a turn another writer settled", () => {
  it.each<[string, Partial<Script>]>([
    ["prepareTurn", { prepare: { kind: "turn_failed" } }],
    ["llmIteration", { iterations: [{ kind: "turn_failed" }] }],
    [
      "completeIteration",
      {
        iterations: [tools([0, true, "safe"])],
        complete: new Map([[1, { kind: "turn_failed" }]]),
      },
    ],
    ["persistTurn", { persist: { kind: "turn_failed" } }],
  ])("ends superseded on %s's turn_failed, with no exit", async (_, overrides) => {
    const ran = await runScripted(script(overrides), "turnWorkflow");
    expect(ran.result).toEqual({ status: "superseded", turnId: ran.turnId });
    expect(names(ran)).not.toContain("failTurnAndArm");
    expect(names(ran)).not.toContain("notifyTurnFailure");
  });

  it("ends superseded when decide reads the turn terminal", async () => {
    const ran = await runScripted(script({ flags: ["open", "failed"] }), "turnWorkflow");
    expect(ran.result).toEqual({ status: "superseded", turnId: ran.turnId });
    expect(names(ran)).not.toContain("llmIteration");
  });

  it("runs decide on llmIteration's stale: a terminal turn ends superseded", async () => {
    const ran = await runScripted(
      script({ iterations: [{ kind: "stale" }], flags: ["open", "open", "completed"] }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "superseded", turnId: ran.turnId });
    expect(names(ran).slice(-2)).toEqual(["llmIteration", "loadTurnFlags"]);
  });

  it("fails an open turn whose iteration reads stale as internal", async () => {
    const ran = await runScripted(script({ iterations: [{ kind: "stale" }] }), "turnWorkflow");
    expect(ran.result).toEqual({ status: "failed", kind: "internal" });
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["internal"]);
  });
});

describe("turnWorkflow: the exit", () => {
  it("fails the turn with bad_request out of attempts: stream closed failed, Fail, entered, the notice", async () => {
    const kind = "bad_request";
    const turnId = randomUUID();
    const ran = await runScripted(
      script({
        admit: { kind: "admitted", turnId, admittedAt: admittedAt() },
        iterations: [{ fail: kind }],
        fail: {
          kind: "armed",
          turnId,
          lastErroredAt: new Date().toISOString(),
          cooldownSeconds: 60,
          consecutiveFailures: 1,
          causeClass: "B",
        },
      }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind });
    expect(callsOf(ran, "llmIteration")).toHaveLength(1);
    expect(names(ran)).not.toContain("pauseTurn");
    expect(names(ran).slice(-3)).toEqual(["finishStream", "failTurnAndArm", "notifyTurnFailure"]);
    expect(callsOf(ran, "finishStream").map((c) => c.args.ending)).toEqual(["failed"]);
    expect(expectDefined(callsOf(ran, "failTurnAndArm")[0], "Fail").args).toEqual({
      conversationId: ran.conversationId,
      executionKey: ran.workflowId,
      kind,
      writeKey: turnFailedWriteKey(ran.workflowId),
    });
    expect(expectDefined(callsOf(ran, "notifyTurnFailure")[0], "notice").args).toEqual({
      conversationId: ran.conversationId,
      turnId,
    });
    expect(emitted(ran.conversationId)).toEqual([
      expect.objectContaining({
        name: "conversation/cooldown/entered",
        id: `cooldown-entered-${turnFailedWriteKey(ran.workflowId)}`,
        data: expect.objectContaining({ runId: ran.workflowId, consecutiveFailures: 1 }),
      }),
    ]);
    await recordHistory(flow, "turn-failed", ran.workflowId, null);
  });

  it("fails the turn with prepareTurn's terminal kind", async () => {
    const ran = await runScripted(script({ prepare: { fail: "bad_request" } }), "turnWorkflow");
    expect(ran.result).toEqual({ status: "failed", kind: "bad_request" });
    expect(names(ran)).not.toContain("llmIteration");
  });

  it("logs a failed stream close out of attempts and still commits Fail", async () => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "bad_request" }], failedStream: "throws" }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "bad_request" });
    expect(callsOf(ran, "finishStream")).toHaveLength(3);
    expect(callsOf(ran, "failTurnAndArm")).toHaveLength(1);
  });

  it("retries Fail past five attempts until it commits", { timeout: 90_000 }, async () => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "bad_request" }], failThrows: 5 }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "bad_request" });
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.attempt)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(names(ran)).toContain("notifyTurnFailure");
  });

  it("sends no notice for a turn Fail finds already terminal", async () => {
    const ran = await runScripted(
      script({
        iterations: [{ fail: "bad_request" }],
        fail: { kind: "settled", turnId: randomUUID(), status: "completed" },
      }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "bad_request" });
    expect(names(ran)).not.toContain("notifyTurnFailure");
  });

  it("fails a turn whose admission ran out of attempts by its key, naming Fail's turn in the notice", async () => {
    const turnId = randomUUID();
    const ran = await runScripted(
      script({ admit: "throw", fail: { kind: "failed", turnId, stageRun: null } }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "internal" });
    expect(names(ran)).toEqual(["admitTurn", "failTurnAndArm", "notifyTurnFailure"]);
    expect(expectDefined(callsOf(ran, "notifyTurnFailure")[0], "notice").args).toEqual({
      conversationId: ran.conversationId,
      turnId,
    });
  });
});

/** The generations the run's `activity` calls carried, in order. */
function generations(ran: { calls: Call[] }, activity: FakeActivity): unknown[] {
  return callsOf(ran, activity).map((c) => c.args.generation);
}

type HistoryEvent = NonNullable<
  Awaited<
    ReturnType<ReturnType<typeof flow.temporal.client.workflow.getHandle>["fetchHistory"]>
  >["events"]
>[number];

function millis(span: { seconds?: unknown; nanos?: number | null } | null | undefined): number {
  return Number(span?.seconds ?? 0) * 1_000 + Math.floor((span?.nanos ?? 0) / 1e6);
}

/**
 * Each pause timer the run started, in ms from the workflow clock at which
 * its pause set the wake time: the timer's own duration, plus the time the
 * workflow spent between the task that read `pauseTurn`'s verdict and the
 * task that started the timer (the first pause's notice runs there).
 */
async function pauseTimers(workflowId: string): Promise<number[]> {
  const history = await flow.temporal.client.workflow.getHandle(workflowId).fetchHistory();
  const events: HistoryEvent[] = history.events ?? [];
  const pauseScheduled = new Set(
    events.flatMap((event) =>
      event.activityTaskScheduledEventAttributes?.activityType?.name === "pauseTurn"
        ? [String(event.eventId)]
        : [],
    ),
  );
  const taskStarts = (before: number) =>
    events.slice(0, before).filter((event) => event.workflowTaskStartedEventAttributes);
  return events.flatMap((event, index) => {
    const timeout = event.timerStartedEventAttributes?.startToFireTimeout;
    if (timeout === undefined || timeout === null) return [];
    const paused = events
      .slice(0, index)
      .findLastIndex((e) =>
        pauseScheduled.has(String(e.activityTaskCompletedEventAttributes?.scheduledEventId)),
      );
    const decided = expectDefined(
      events.slice(paused).find((e) => e.workflowTaskStartedEventAttributes),
      "the task that read the pause",
    );
    const started = expectDefined(taskStarts(index).at(-1), "the task that started the timer");
    return [millis(timeout) + millis(started.eventTime) - millis(decided.eventTime)];
  });
}

/**
 * Each timer, so counted, is its wake time less the workflow clock when the
 * pause set it, which runs on by the read before it: a few ms short of the
 * pause's.
 */
function expectTimers(timers: number[], pauses: number[]): void {
  expect(timers).toHaveLength(pauses.length);
  for (const [index, pause] of pauses.entries()) {
    expect(timers[index]).toBeLessThanOrEqual(pause);
    expect(timers[index]).toBeGreaterThan(pause - 50);
  }
}

describe("turnWorkflow: pauses", () => {
  it.each<[keyof TurnActivities, FailingKind, Partial<Script>]>([
    [
      "prepareTurn",
      "provider_unavailable",
      { prepare: { fail: "provider_unavailable", pauses: 1 } },
    ],
    ["prepareTurn", "auth", { prepare: { fail: "auth", pauses: 1 } }],
    ["prepareTurn", "billing", { prepare: { fail: "billing", pauses: 1 } }],
    [
      "llmIteration",
      "provider_unavailable",
      { iterations: [{ fail: "provider_unavailable", pauses: 1 }] },
    ],
    ["llmIteration", "auth", { iterations: [{ fail: "auth", pauses: 1 }] }],
    ["llmIteration", "billing", { iterations: [{ fail: "billing", pauses: 1 }] }],
  ])(
    "pauses %s's %s out of attempts, resumes on the timer and completes the turn",
    async (activity, kind, overrides) => {
      const ran = await runScripted(script(overrides), "turnPauseTestWorkflow");
      expect(ran.result).toMatchObject({ status: "completed" });
      expect(callsOf(ran, "pauseTurn").map((c) => c.args)).toEqual([
        { conversationId: ran.conversationId, turnId: ran.turnId, reason: kind, generation: 1 },
      ]);
      expect(callsOf(ran, "resumeTurn").map((c) => c.args)).toEqual([
        { conversationId: ran.conversationId, turnId: ran.turnId, generation: 1 },
      ]);
      expect(callsOf(ran, "notifyPaused").map((c) => c.args)).toEqual([
        { conversationId: ran.conversationId, turnId: ran.turnId, generation: 1 },
      ]);
      const attempts = kind === "auth" || kind === "billing" ? 1 : 3;
      expect(callsOf(ran, activity)).toHaveLength(attempts + 1);
      // The wait reads the turn at the pause and at the timer's wake, resumes
      // it, and runs the paused activity again at the new generation.
      const pausedAt = names(ran).indexOf("pauseTurn");
      expect(names(ran).slice(pausedAt, pausedAt + 6)).toEqual([
        "pauseTurn",
        "notifyPaused",
        "loadTurnFlags",
        "loadTurnFlags",
        "resumeTurn",
        activity,
      ]);
      expect(generations(ran, "llmIteration").at(-1)).toBe(1);
      expect(names(ran)).not.toContain("failTurnAndArm");
      expect(names(ran)).not.toContain("notifyTurnFailure");
      expectTimers(await pauseTimers(ran.workflowId), [TEST_TURN_LIMITS.pauseTimer.initialMs]);
      if (activity === "llmIteration" && kind === "auth") {
        await recordHistory(flow, "turn-paused", ran.workflowId, null);
      }
    },
  );

  it("pauses a timeout out of attempts, resumes on the timer and completes the turn", {
    timeout: 120_000,
  }, async () => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "timed_out", pauses: 1 }] }),
      "turnPauseTestWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(callsOf(ran, "pauseTurn").map((c) => c.args.reason)).toEqual(["timed_out"]);
    expect(generations(ran, "llmIteration")).toEqual([0, 0, 0, 1]);
    expect(generations(ran, "resumeTurn")).toEqual([1]);
  });

  it("doubles the timer for the second pause, each pause at its own generation", async () => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "auth", pauses: 2 }] }),
      "turnPauseTestWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(generations(ran, "pauseTurn")).toEqual([1, 2]);
    expect(generations(ran, "resumeTurn")).toEqual([1, 2]);
    expect(generations(ran, "notifyPaused")).toEqual([1]);
    expect(generations(ran, "llmIteration")).toEqual([0, 1, 2]);
    expectTimers(await pauseTimers(ran.workflowId), [
      TEST_TURN_LIMITS.pauseTimer.initialMs,
      2 * TEST_TURN_LIMITS.pauseTimer.initialMs,
    ]);
  });

  it("resumes and completes the turn while the pause notice fails", async () => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "billing", pauses: 1 }], bestEffortThrows: true }),
      "turnPauseTestWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(generations(ran, "notifyPaused")).toEqual([1]);
    expect(generations(ran, "resumeTurn")).toEqual([1]);
    expect(names(ran)).not.toContain("failTurnAndArm");
  });

  it("fails a paused turn at the ceiling with its pause reason", async () => {
    const turnId = randomUUID();
    // The deadline lands inside the first pause, so its one-minute timer wakes at the deadline.
    const ran = await runScripted(
      script({
        admit: { kind: "admitted", turnId, admittedAt: admittedAt(CEILING_MS - 2_000) },
        iterations: [{ fail: "billing" }],
        fail: { kind: "failed", turnId, stageRun: null },
      }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "billing" });
    expect(generations(ran, "pauseTurn")).toEqual([1]);
    expect(names(ran)).not.toContain("resumeTurn");
    expect(names(ran).slice(-3)).toEqual(["finishStream", "failTurnAndArm", "notifyTurnFailure"]);
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["billing"]);
    const [timer] = await pauseTimers(ran.workflowId);
    expect(timer).toBeLessThan(2_000);
    await recordHistory(flow, "turn-pause-ceiling", ran.workflowId, null);
  });

  it("fails a pausing failure past the deadline at once, with no pause", async () => {
    const ran = await runScripted(
      script({
        admit: { kind: "admitted", turnId: randomUUID(), admittedAt: admittedAt(CEILING_MS + 1) },
        iterations: [{ fail: "auth" }],
      }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "auth" });
    expect(names(ran)).not.toContain("pauseTurn");
    expect(names(ran).slice(-3)).toEqual(["finishStream", "failTurnAndArm", "notifyTurnFailure"]);
  });

  it("fails the pausing failure after the last pause with its kind", async () => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "provider_unavailable" }] }),
      "turnPauseTestWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "provider_unavailable" });
    const pauses = Array.from({ length: TEST_TURN_LIMITS.maxPauses }, (_, i) => i + 1);
    expect(generations(ran, "pauseTurn")).toEqual(pauses);
    expect(generations(ran, "resumeTurn")).toEqual(pauses);
    expect(R.unique(generations(ran, "llmIteration"))).toEqual([0, ...pauses]);
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual([
      "provider_unavailable",
    ]);
  });

  it("ends superseded when another writer fails the paused turn", async () => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "auth", pauses: 1 }], failWhilePaused: true }),
      "turnPauseTestWorkflow",
    );
    expect(ran.result).toEqual({ status: "superseded", turnId: ran.turnId });
    expect(names(ran).slice(names(ran).indexOf("pauseTurn"))).toEqual([
      "pauseTurn",
      "notifyPaused",
      "loadTurnFlags",
      "loadTurnFlags",
    ]);
  });

  it.each<[string, Script["staleAt"], TurnWorkflowResult]>([
    [
      "pauseTurn reads failed",
      { activity: "pauseTurn", status: "failed" },
      { status: "superseded", turnId: "" },
    ],
    [
      "resumeTurn reads completed",
      { activity: "resumeTurn", status: "completed" },
      { status: "superseded", turnId: "" },
    ],
    [
      "pauseTurn reads open",
      { activity: "pauseTurn", status: "open" },
      { status: "failed", kind: "internal" },
    ],
    [
      "resumeTurn reads paused",
      { activity: "resumeTurn", status: "paused" },
      { status: "failed", kind: "internal" },
    ],
  ])("ends on a stale pause transition by the status it read: %s", async (_, staleAt, expected) => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "auth", pauses: 1 }], staleAt }),
      "turnPauseTestWorkflow",
    );
    expect(ran.result).toEqual(
      expected.status === "superseded" ? { status: "superseded", turnId: ran.turnId } : expected,
    );
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(
      expected.status === "failed" ? ["internal"] : [],
    );
  });
});

describe("turnWorkflow: deliveries", () => {
  it("fails a delivery out of attempts and delivers the rest", async () => {
    const [first, second] = [randomUUID(), randomUUID()];
    const ran = await runScripted(
      script({
        persist: {
          kind: "persisted",
          replyMessageId: randomUUID(),
          clearedCooldownEpoch: null,
          owedDeliveryIds: [first, second],
          stage: null,
        },
        failingDeliveries: new Set([first]),
      }),
      "turnWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(callsOf(ran, "failDelivery").map((c) => c.args.deliveryId)).toEqual([first]);
    expect(callsOf(ran, "deliverToSession").map((c) => c.args.deliveryId)).toEqual([first, second]);
    expect(names(ran).at(-1)).toBe("announceReply");
    await recordHistory(flow, "turn-delivery-failed", ran.workflowId, null);
  });
});

describe("turnWorkflow: the exit's other outcomes", () => {
  it.each<[string, Script["fail"]]>([
    ["superseded", { kind: "superseded" }],
    ["conversation_not_found", "conversation_not_found"],
  ])("sends no notice when Fail reads %s, and still ends failed", async (_, fail) => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "bad_request" }], fail }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "bad_request" });
    expect(names(ran).at(-1)).toBe("failTurnAndArm");
  });

  it("names the admitted turn in the notice when Fail finds no turn under the key", async () => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "bad_request" }], fail: { kind: "no_turn" } }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "bad_request" });
    expect(expectDefined(callsOf(ran, "notifyTurnFailure")[0], "notice").args).toEqual({
      conversationId: ran.conversationId,
      turnId: ran.turnId,
    });
  });

  it("goes on past every best-effort activity out of attempts", async () => {
    const cooldown = await runScripted(
      script({
        admit: { kind: "cooldown", notify: true, lastErroredAt: COOLDOWN_EPOCH },
        bestEffortThrows: true,
      }),
      "turnWorkflow",
    );
    expect(cooldown.result).toEqual({ status: "skipped", reason: "cooldown" });

    const delivery = randomUUID();
    const completed = await runScripted(
      script({
        persist: {
          kind: "persisted",
          replyMessageId: randomUUID(),
          clearedCooldownEpoch: null,
          owedDeliveryIds: [delivery],
          stage: null,
        },
        failingDeliveries: new Set([delivery]),
        bestEffortThrows: true,
      }),
      "turnWorkflow",
    );
    expect(completed.result).toMatchObject({ status: "completed" });
    expect(names(completed).slice(-3)).toEqual([
      "deliverToSession",
      "failDelivery",
      "announceReply",
    ]);

    const failed = await runScripted(
      script({ iterations: [{ fail: "bad_request" }], bestEffortThrows: true }),
      "turnWorkflow",
    );
    expect(failed.result).toEqual({ status: "failed", kind: "bad_request" });
    expect(names(failed).at(-1)).toBe("notifyTurnFailure");
  });

  it("delivers, notifies and ends while the telemetry emits run out of attempts", async () => {
    const turnId = randomUUID();
    const delivery = randomUUID();
    flow.inngestFaults.remaining = 1_000;
    try {
      const completed = await runScripted(
        script({
          iterations: [{ kind: "degrade", reason: "refusal" }],
          persist: {
            kind: "persisted",
            replyMessageId: randomUUID(),
            clearedCooldownEpoch: new Date(Date.now() - 5_000).toISOString(),
            owedDeliveryIds: [delivery],
            stage: null,
          },
        }),
        "turnWorkflow",
      );
      expect(completed.result).toMatchObject({ status: "completed" });
      expect(names(completed).slice(-2)).toEqual(["deliverToSession", "announceReply"]);

      const failed = await runScripted(
        script({
          admit: { kind: "admitted", turnId, admittedAt: admittedAt() },
          iterations: [{ fail: "bad_request" }],
          fail: {
            kind: "armed",
            turnId,
            lastErroredAt: new Date().toISOString(),
            cooldownSeconds: 60,
            consecutiveFailures: 1,
            causeClass: "B",
          },
        }),
        "turnWorkflow",
      );
      expect(failed.result).toEqual({ status: "failed", kind: "bad_request" });
      expect(names(failed).at(-1)).toBe("notifyTurnFailure");
      for (const ran of [completed, failed]) expect(emitted(ran.conversationId)).toEqual([]);
    } finally {
      flow.inngestFaults.remaining = 0;
    }
  });
});

/** Start a scripted turn, cancel it once `activity` has started, and wait for it to close. */
async function cancelDuring(
  s: Script,
  activity: keyof TurnActivities,
): Promise<{ failure: unknown; calls: Call[] }> {
  const conversationId = randomUUID();
  scripts.set(conversationId, s);
  const event = wakeEvent(conversationId);
  const handle = await flow.temporal.client.workflow.start("turnWorkflow", {
    taskQueue: flow.taskQueue,
    workflowId: flowWorkflowId("handle-message", event.id),
    args: [event],
  });
  const deadline = Date.now() + 15_000;
  while (ranSoFar(conversationId, activity) === 0) {
    if (Date.now() > deadline) throw new Error(`${activity} never started`);
    await sleep(50);
  }
  await handle.cancel();
  const failure = await handle.result().then(
    () => null,
    (error: unknown) => error,
  );
  return { failure, calls: calls.get(conversationId) ?? [] };
}

function expectCancelled(failure: unknown): void {
  expect(failure).toBeInstanceOf(WorkflowFailedError);
  expect(failure instanceof WorkflowFailedError && failure.cause).toBeInstanceOf(CancelledFailure);
}

describe("turnWorkflow: a native cancel", () => {
  it("fails the turn cancelled through a non-cancellable exit, sends the notice with no report and ends cancelled", async () => {
    const turnId = randomUUID();
    const ran = await cancelDuring(
      script({
        admit: { kind: "admitted", turnId, admittedAt: admittedAt() },
        iterations: [{ kind: "block" }],
        fail: { kind: "failed", turnId, stageRun: null },
      }),
      "llmIteration",
    );
    expectCancelled(ran.failure);
    expect(names(ran).slice(-3)).toEqual(["finishStream", "failTurnAndArm", "notifyTurnFailure"]);
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["cancelled"]);
    expect(callsOf(ran, "notifyTurnFailure").map((c) => c.args)).toEqual([
      { conversationId: expect.any(String), turnId },
    ]);
  });

  it("turns an exit cancelled during its stream close into the cancel's exit", async () => {
    const ran = await cancelDuring(
      script({ iterations: [{ fail: "bad_request" }], failedStream: "blocks" }),
      "finishStream",
    );
    expectCancelled(ran.failure);
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["cancelled"]);
    expect(names(ran).slice(-2)).toEqual(["failTurnAndArm", "notifyTurnFailure"]);
  });

  it("fails a paused turn cancelled, its phase readable while paused", async () => {
    const conversationId = randomUUID();
    const turnId = randomUUID();
    const admitted = admittedAt();
    scripts.set(
      conversationId,
      script({
        admit: { kind: "admitted", turnId, admittedAt: admitted },
        iterations: [{ fail: "auth" }],
        fail: { kind: "failed", turnId, stageRun: null },
      }),
    );
    const event = wakeEvent(conversationId);
    const handle = await flow.temporal.client.workflow.start("turnWorkflow", {
      taskQueue: flow.taskQueue,
      workflowId: flowWorkflowId("handle-message", event.id),
      args: [event],
    });
    let phase: TurnPhase = { kind: "admitting" };
    await until(async () => {
      phase = await handle.query(turnStateQuery);
      return phase.kind === "paused";
    }, 15_000);
    expect(phase).toEqual({
      kind: "paused",
      turnId,
      iteration: 1,
      reason: "auth",
      resumeAt: expect.any(Number),
      deadline: Date.parse(admitted) + CEILING_MS,
      generation: 1,
    });
    await handle.cancel();
    const failure = await handle.result().then(
      () => null,
      (error: unknown) => error,
    );
    expectCancelled(failure);
    const ran = { calls: calls.get(conversationId) ?? [] };
    expect(names(ran)).not.toContain("resumeTurn");
    expect(names(ran).slice(-3)).toEqual(["finishStream", "failTurnAndArm", "notifyTurnFailure"]);
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["cancelled"]);
  });

  it("rethrows a cancel that arrived while admission opened no turn, writing no exit", async () => {
    const ran = await cancelDuring(
      script({ admit: { kind: "none" }, admitDelayMs: 1_000 }),
      "admitTurn",
    );
    expectCancelled(ran.failure);
    expect(names(ran)).toEqual(["admitTurn"]);
  });
});

/**
 * Start a scripted turn through the turn lane, cancel its job once `activity`
 * has started, and wait for the lane's report of it to close.
 */
async function cancelOnLane(s: Script, activity: keyof TurnActivities): Promise<{ calls: Call[] }> {
  const conversationId = randomUUID();
  scripts.set(conversationId, s);
  const event = wakeEvent(conversationId);
  expect((await flow.dispatcher.emit([event])).isOk()).toBe(true);
  const jobId = flowWorkflowId("handle-message", event.id);
  await until(() => ranSoFar(conversationId, activity) > 0, 15_000);
  const job = flow.temporal.client.workflow.getHandle(jobId);
  const { runId } = await job.describe();
  await job.cancel();
  const reportId = `report-turn-failure:failed:${jobId}@${runId}`;
  await until(async () => {
    try {
      await flow.temporal.client.workflow.getHandle(reportId).describe();
      return true;
    } catch {
      return false;
    }
  }, 15_000);
  await flow.temporal.client.workflow.getHandle(reportId).result();
  return { calls: calls.get(conversationId) ?? [] };
}

/** Fail's calls by kind and the notices by turn, in the order they ran. */
function exitCalls(ran: { calls: Call[] }): Array<[string, unknown]> {
  return ran.calls.flatMap((c) =>
    match(c.activity)
      .returnType<Array<[string, unknown]>>()
      .with("failTurnAndArm", (activity) => [[activity, c.args.kind]])
      .with("notifyTurnFailure", (activity) => [[activity, c.args.turnId]])
      .otherwise(() => []),
  );
}

describe("turnWorkflow: a native cancel and the lane's report", () => {
  it("sends one failure notice for a cancelled turn: the exit's, the report's Fail replaying it", async () => {
    const turnId = randomUUID();
    const ran = await cancelOnLane(
      script({
        admit: { kind: "admitted", turnId, admittedAt: admittedAt() },
        iterations: [{ kind: "block" }],
        fail: { kind: "failed", turnId, stageRun: null },
      }),
      "llmIteration",
    );
    expect(exitCalls(ran)).toEqual([
      ["failTurnAndArm", "cancelled"],
      ["notifyTurnFailure", turnId],
      ["failTurnAndArm", "cancelled"],
    ]);
  });

  it("sends one failure notice when the run is terminated after its cancel exit notified", async () => {
    const turnId = randomUUID();
    const ran = await cancelOnLane(
      script({
        admit: { kind: "admitted", turnId, admittedAt: admittedAt() },
        iterations: [{ kind: "block" }],
        fail: { kind: "failed", turnId, stageRun: null },
        failByKind: { terminated: { kind: "settled", turnId, status: "failed" } },
        terminateOnNotice: true,
      }),
      "llmIteration",
    );
    expect(exitCalls(ran)).toEqual([
      ["failTurnAndArm", "cancelled"],
      ["notifyTurnFailure", turnId],
      ["failTurnAndArm", "terminated"],
    ]);
  });

  it("sends no failure notice for a cancelled run that opened no turn", async () => {
    const ran = await cancelOnLane(
      script({ admit: { kind: "none" }, admitDelayMs: 1_000, fail: { kind: "no_turn" } }),
      "admitTurn",
    );
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["cancelled"]);
    expect(callsOf(ran, "notifyTurnFailure")).toEqual([]);
  });
});

describe("turnWorkflow: continue-as-new", () => {
  it("continues as new at an iteration boundary past the history bound and runs each iteration once", async () => {
    const ran = await runScripted(
      script({
        iterations: [
          { kind: "continue" },
          { kind: "continue" },
          { kind: "continue" },
          { kind: "continue" },
          { kind: "continue" },
          { kind: "final" },
        ],
      }),
      "turnContinueAsNewTestWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(callsOf(ran, "llmIteration").map((c) => c.args.iteration)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(callsOf(ran, "admitTurn")).toHaveLength(1);
    expect(callsOf(ran, "prepareTurn")).toHaveLength(1);
    const runs: string[] = [];
    for await (const run of flow.temporal.client.workflow.list({
      query: `WorkflowId = "${ran.workflowId}"`,
    })) {
      runs.push(run.status.name);
    }
    expect(runs).toContain("CONTINUED_AS_NEW");
    await recordHistory(flow, "turn-continue-as-new", ran.workflowId, "CONTINUED_AS_NEW");
  });
});

describe("turnWorkflow: continue-as-new at a resume", () => {
  it("continues as new once a pause resumed, and the continued run runs the paused activity again", async () => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "auth", pauses: 1 }] }),
      "turnContinueAsNewTestWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(generations(ran, "pauseTurn")).toEqual([1]);
    expect(generations(ran, "resumeTurn")).toEqual([1]);
    expect(generations(ran, "llmIteration")).toEqual([0, 1]);
    expect(callsOf(ran, "admitTurn")).toHaveLength(1);
    expect(callsOf(ran, "prepareTurn")).toHaveLength(1);
    const runs: string[] = [];
    for await (const run of flow.temporal.client.workflow.list({
      query: `WorkflowId = "${ran.workflowId}"`,
    })) {
      runs.push(run.status.name);
    }
    expect(runs).toContain("CONTINUED_AS_NEW");
    // The continued run starts at the paused iteration: its decide, then llmIteration.
    const resumed = names(ran).indexOf("resumeTurn");
    expect(names(ran).slice(resumed, resumed + 3)).toEqual([
      "resumeTurn",
      "loadTurnFlags",
      "llmIteration",
    ]);
  });
});

describe("turnWorkflow: history", () => {
  it("holds no content an activity's error carried, across tools, a degrade, a failure and a pause", async () => {
    const tooled = await runScripted(
      script({
        iterations: [
          tools([0, true, "safe"], [1, false, "once"]),
          { kind: "degrade", reason: "refusal" },
        ],
        tool: (position) => (position === 1 ? "throw" : { kind: "ok" }),
      }),
      "turnWorkflow",
    );
    const failed = await runScripted(
      script({
        iterations: [{ fail: "bad_request" }],
        failedStream: "throws",
        failThrows: 1,
        bestEffortThrows: true,
      }),
      "turnWorkflow",
    );
    const paused = await runScripted(
      script({ iterations: [{ fail: "provider_unavailable", pauses: 1 }], bestEffortThrows: true }),
      "turnPauseTestWorkflow",
    );
    expect(paused.result).toMatchObject({ status: "completed" });
    for (const ran of [tooled, failed, paused]) {
      const history = await flow.temporal.client.workflow.getHandle(ran.workflowId).fetchHistory();
      const text = readableHistory(history);
      expect(text).toContain(ran.conversationId);
      expect(text).not.toContain(MARKER);
    }
  });
});

/** A scripted turn started directly under `workflowType`, not yet awaited. */
async function startScripted(s: Script, workflowType: string) {
  const conversationId = randomUUID();
  scripts.set(conversationId, s);
  const event = wakeEvent(conversationId);
  const workflowId = flowWorkflowId("handle-message", event.id);
  const handle = await flow.temporal.client.workflow.start(workflowType, {
    taskQueue: flow.taskQueue,
    workflowId,
    args: [event],
  });
  const ended = handle.result().then(
    (result: TurnWorkflowResult) => ({ result, failure: null }),
    (failure: unknown) => ({ result: null, failure }),
  );
  return {
    conversationId,
    workflowId,
    handle,
    ended,
    calls: () => calls.get(conversationId) ?? [],
  };
}

type Started = Awaited<ReturnType<typeof startScripted>>;

async function untilPhase(started: Started, kind: TurnPhase["kind"]): Promise<TurnPhase> {
  let phase: TurnPhase = { kind: "admitting" };
  await until(async () => {
    phase = await started.handle.query(turnStateQuery);
    return phase.kind === kind;
  }, 15_000);
  return phase;
}

/** How long a test's send waits for its answer. */
const SEND_DEADLINE_MS = 30_000;

/** Send a control through the senders' port under `updateId`; an unreachable server fails the test. */
async function control(started: Started, request: TurnControlRequest, updateId: string) {
  const sent = await temporalTurnControl(flow.temporal.client.workflow).send({
    executionKey: started.workflowId,
    updateId,
    request,
    deadline: systemTimer().start(SEND_DEADLINE_MS),
  });
  if (sent.isErr()) throw new Error(`turnControl: ${sent.error.kind}`);
  return sent.value;
}

/** Start a control and return once the validator accepted it, its answer still to come. */
async function accepted(started: Started, request: TurnControlRequest) {
  const update = await started.handle.startUpdate(turnControlUpdate, {
    args: [request],
    waitForStage: WorkflowUpdateStage.ACCEPTED,
  });
  return update.result();
}

const resumeNow = (generation: number): TurnControlRequest => ({
  action: "resume_now",
  generation,
});
const abandon: TurnControlRequest = { action: "abandon" };
const answered = (answer: TurnControlAnswer) => ({ kind: "answered", answer });

/** The update requests and answers a history records, decoded. */
async function updatesIn(workflowId: string): Promise<{ requests: unknown[]; answers: unknown[] }> {
  const history = await flow.temporal.client.workflow.getHandle(workflowId).fetchHistory();
  const decode = (payload: { data?: Uint8Array | null } | null | undefined): unknown =>
    JSON.parse(Buffer.from(payload?.data ?? new Uint8Array()).toString("utf8"));
  const events = history.events ?? [];
  return {
    requests: events.flatMap((e) =>
      (
        e.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.input?.args?.payloads ??
        []
      ).map(decode),
    ),
    answers: events.flatMap((e) =>
      (e.workflowExecutionUpdateCompletedEventAttributes?.outcome?.success?.payloads ?? []).map(
        decode,
      ),
    ),
  };
}

describe("turnWorkflow: controls", () => {
  it("resumes a paused turn at once on resume_now for its generation, the timer far off", async () => {
    const started = await startScripted(
      script({ iterations: [{ fail: "auth", pauses: 1 }] }),
      "turnControlTestWorkflow",
    );
    expect(await untilPhase(started, "paused")).toMatchObject({ generation: 1 });
    const sentAt = Date.now();
    expect(await control(started, resumeNow(1), randomUUID())).toEqual(
      answered({ kind: "resumed" }),
    );
    const { result } = await started.ended;
    expect(result).toMatchObject({ status: "completed" });
    expect(Date.now() - sentAt).toBeLessThan(TEST_CONTROL_TIMER_MS / 2);
    const ran = { calls: started.calls() };
    expect(generations(ran, "resumeTurn")).toEqual([1]);
    expect(generations(ran, "llmIteration")).toEqual([0, 1]);
    const { requests, answers } = await updatesIn(started.workflowId);
    expect(requests).toEqual([resumeNow(1)]);
    expect(answers).toEqual([{ kind: "resumed" }]);
  });

  it("takes an abandon over a resume_now and a due timer, all three at one decision", async () => {
    const started = await startScripted(
      script({ iterations: [{ fail: "auth" }], pauseNoticeDelayMs: 1_500 }),
      "turnPauseTestWorkflow",
    );
    await untilPhase(started, "paused");
    // Both accepted while the pause notice runs, past the 200 ms timer.
    const resumed = accepted(started, resumeNow(1));
    const abandoned = accepted(started, abandon);
    expect(await resumed).toEqual({ kind: "superseded", by: "abandon" });
    expect(await abandoned).toEqual({ kind: "abandoned" });
    const { result } = await started.ended;
    expect(result).toEqual({ status: "failed", kind: "operator" });
    const ran = { calls: started.calls() };
    expect(names(ran)).not.toContain("resumeTurn");
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["operator"]);
  });

  it("refuses a stale generation, answers a resent update id once, and refuses a resume of a running turn", async () => {
    const started = await startScripted(
      script({
        prepare: { fail: "auth", pauses: 1 },
        iterations: [{ kind: "block" }],
      }),
      "turnControlTestWorkflow",
    );
    await untilPhase(started, "paused");
    expect(await control(started, resumeNow(2), randomUUID())).toEqual({
      kind: "rejected",
      reason: "stale_generation",
    });
    const updateId = randomUUID();
    expect(await control(started, resumeNow(1), updateId)).toEqual(answered({ kind: "resumed" }));
    await until(() => ranSoFar(started.conversationId, "llmIteration") > 0, 15_000);
    expect(await control(started, resumeNow(1), updateId)).toEqual(answered({ kind: "resumed" }));
    expect(await control(started, resumeNow(1), randomUUID())).toEqual({
      kind: "rejected",
      reason: "not_paused",
    });
    expect(generations({ calls: started.calls() }, "resumeTurn")).toEqual([1]);
    expect(await control(started, abandon, randomUUID())).toEqual(answered({ kind: "abandoned" }));
    expect((await started.ended).result).toEqual({ status: "failed", kind: "operator" });
  });

  it("refuses a request outside the contract with a failure that echoes none of it, and no history holds it", async () => {
    const started = await startScripted(
      script({ iterations: [{ fail: "auth" }] }),
      "turnControlTestWorkflow",
    );
    await untilPhase(started, "paused");
    const outside: Array<[unknown, ...unknown[]]> = [
      [{ ...abandon, label: MARKER }],
      [abandon, MARKER],
    ];
    for (const args of outside) {
      const refused = await started.handle
        .executeUpdate<unknown, [unknown, ...unknown[]]>("turnControl", {
          args,
          updateId: randomUUID(),
        })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(WorkflowUpdateFailedError);
      expect(refused).toMatchObject({
        cause: { type: "invalid_request", message: "invalid_request", details: [] },
      });
    }
    expect(await started.handle.query(turnStateQuery)).toMatchObject({ kind: "paused" });
    expect(await control(started, abandon, randomUUID())).toEqual(answered({ kind: "abandoned" }));
    expect((await started.ended).result).toEqual({ status: "failed", kind: "operator" });
    expect((await updatesIn(started.workflowId)).requests).toEqual([abandon]);
    const history = await started.handle.fetchHistory();
    expect(readableHistory(history)).not.toContain(MARKER);
  });

  it("refuses a valid request under an update id outside the senders' formats, and no history holds the id", async () => {
    const started = await startScripted(
      script({ iterations: [{ fail: "auth" }] }),
      "turnControlTestWorkflow",
    );
    await untilPhase(started, "paused");
    const refused = await started.handle
      .executeUpdate(turnControlUpdate, { args: [abandon], updateId: `note-${MARKER}` })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(WorkflowUpdateFailedError);
    expect(refused).toMatchObject({
      cause: { type: "invalid_request", message: "invalid_request", details: [] },
    });
    expect(await started.handle.query(turnStateQuery)).toMatchObject({ kind: "paused" });
    expect(await control(started, abandon, randomUUID())).toEqual(answered({ kind: "abandoned" }));
    expect((await started.ended).result).toEqual({ status: "failed", kind: "operator" });
    const history = await started.handle.fetchHistory();
    expect(readableHistory(history)).not.toContain(MARKER);
  });

  it("resends a resume of the generation the turn is pausing at, and resumes the turn once it is paused", async () => {
    const started = await startScripted(
      script({ iterations: [{ fail: "auth", pauses: 1 }], pauseDelayMs: 1_500 }),
      "turnControlTestWorkflow",
    );
    await until(() => ranSoFar(started.conversationId, "pauseTurn") > 0, 15_000);
    const sent = await sendTurnControl(
      {
        turnControl: temporalTurnControl(flow.temporal.client.workflow),
        phaseRetry: { ...PHASE_RETRIES, wait: sleep },
      },
      {
        executionKey: started.workflowId,
        updateId: randomUUID(),
        request: resumeNow(1),
        deadline: systemTimer().start(SEND_DEADLINE_MS),
      },
    );
    expect(sent).toEqual(ok(answered({ kind: "resumed" })));
    expect((await started.ended).result).toMatchObject({ status: "completed" });
    expect(generations({ calls: started.calls() }, "resumeTurn")).toEqual([1]);
  });

  it("reads the pending controls and whether the run accepts more through turnControlsQuery", async () => {
    const started = await startScripted(
      script({ iterations: [{ fail: "auth", pauses: 1 }], resumeDelayMs: 1_500 }),
      "turnControlTestWorkflow",
    );
    await untilPhase(started, "paused");
    expect(await started.handle.query(turnControlsQuery)).toEqual({
      pending: { resumeNow: false, abandon: false },
      accepting: true,
    });
    const resumed = accepted(started, resumeNow(1));
    await until(() => ranSoFar(started.conversationId, "resumeTurn") > 0, 15_000);
    expect(await started.handle.query(turnControlsQuery)).toEqual({
      pending: { resumeNow: true, abandon: false },
      accepting: true,
    });
    expect(await resumed).toEqual({ kind: "resumed" });
    expect((await started.ended).result).toMatchObject({ status: "completed" });
    expect(await started.handle.query(turnControlsQuery)).toEqual({
      pending: { resumeNow: false, abandon: false },
      accepting: false,
    });
  });

  it("abandons a paused turn: Fail with operator, the notice, no resume, ids and kinds alone in history", async () => {
    const turnId = randomUUID();
    const started = await startScripted(
      script({
        admit: { kind: "admitted", turnId, admittedAt: admittedAt() },
        iterations: [{ fail: "auth" }],
        fail: { kind: "failed", turnId, stageRun: null },
        bestEffortThrows: true,
      }),
      "turnControlTestWorkflow",
    );
    await untilPhase(started, "paused");
    expect(await control(started, abandon, randomUUID())).toEqual(answered({ kind: "abandoned" }));
    expect((await started.ended).result).toEqual({ status: "failed", kind: "operator" });
    const ran = { calls: started.calls() };
    expect(names(ran)).not.toContain("resumeTurn");
    expect(names(ran).slice(-3)).toEqual(["finishStream", "failTurnAndArm", "notifyTurnFailure"]);
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["operator"]);
    const { requests, answers } = await updatesIn(started.workflowId);
    expect(requests).toEqual([abandon]);
    expect(answers).toEqual([{ kind: "abandoned" }]);
    const history = await flow.temporal.client.workflow
      .getHandle(started.workflowId)
      .fetchHistory();
    expect(readableHistory(history)).not.toContain(MARKER);
    await recordHistory(flow, "turn-abandoned", started.workflowId, null);
  });

  it("answers an abandon another writer's Fail beat superseded by its status", async () => {
    const turnId = randomUUID();
    const started = await startScripted(
      script({
        admit: { kind: "admitted", turnId, admittedAt: admittedAt() },
        iterations: [{ fail: "auth" }],
        fail: { kind: "settled", turnId, status: "failed" },
      }),
      "turnControlTestWorkflow",
    );
    await untilPhase(started, "paused");
    expect(await control(started, abandon, randomUUID())).toEqual(
      answered({ kind: "superseded", by: "failed" }),
    );
    expect((await started.ended).result).toEqual({ status: "failed", kind: "operator" });
    expect(names({ calls: started.calls() })).not.toContain("notifyTurnFailure");
  });

  it("abandons a running llmIteration: the cancel, then Fail with operator", async () => {
    const started = await startScripted(
      script({ iterations: [{ kind: "block" }] }),
      "turnWorkflow",
    );
    await until(() => ranSoFar(started.conversationId, "llmIteration") > 0, 15_000);
    expect(await control(started, abandon, randomUUID())).toEqual(answered({ kind: "abandoned" }));
    expect((await started.ended).result).toEqual({ status: "failed", kind: "operator" });
    const ran = { calls: started.calls() };
    expect(callsOf(ran, "llmIteration")).toHaveLength(1);
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["operator"]);
  });

  it("abandons a running tool call: the cancel, no close of the iteration, Fail with operator", async () => {
    const started = await startScripted(
      script({ iterations: [tools([0, false, "safe"])], tool: () => "block" }),
      "turnWorkflow",
    );
    await until(() => ranSoFar(started.conversationId, "toolCall") > 0, 15_000);
    expect(await control(started, abandon, randomUUID())).toEqual(answered({ kind: "abandoned" }));
    expect((await started.ended).result).toEqual({ status: "failed", kind: "operator" });
    const ran = { calls: started.calls() };
    expect(callsOf(ran, "toolCall")).toHaveLength(1);
    expect(names(ran)).not.toContain("completeIteration");
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["operator"]);
  });

  it("fails the turn operator on an abandon pending when a step returns its value", async () => {
    const started = await startScripted(
      script({ iterations: [{ kind: "late", ms: 1_500 }] }),
      "turnWorkflow",
    );
    await until(() => ranSoFar(started.conversationId, "llmIteration") > 0, 15_000);
    expect(await control(started, abandon, randomUUID())).toEqual(answered({ kind: "abandoned" }));
    expect((await started.ended).result).toEqual({ status: "failed", kind: "operator" });
    expect(names({ calls: started.calls() })).not.toContain("persistTurn");
  });

  it("refuses an abandon once the turn is finishing, and completes it", async () => {
    const started = await startScripted(script({ persistDelayMs: 1_500 }), "turnWorkflow");
    await until(() => ranSoFar(started.conversationId, "persistTurn") > 0, 15_000);
    expect(await control(started, abandon, randomUUID())).toEqual({
      kind: "rejected",
      reason: "phase",
    });
    expect((await started.ended).result).toMatchObject({ status: "completed" });
    expect(names({ calls: started.calls() })).not.toContain("failTurnAndArm");
  });

  it("answers a control pending at a native cancel superseded by failed, then fails the turn cancelled", async () => {
    const turnId = randomUUID();
    const started = await startScripted(
      script({
        admit: { kind: "admitted", turnId, admittedAt: admittedAt() },
        iterations: [{ fail: "auth" }],
        fail: { kind: "failed", turnId, stageRun: null },
        resumeDelayMs: 2_000,
      }),
      "turnControlTestWorkflow",
    );
    await untilPhase(started, "paused");
    const resumed = accepted(started, resumeNow(1));
    // The resume is accepted, and pending while `resumeTurn` runs.
    await until(() => ranSoFar(started.conversationId, "resumeTurn") > 0, 15_000);
    await started.handle.cancel();
    expect(await resumed).toEqual({ kind: "superseded", by: "failed" });
    expectCancelled((await started.ended).failure);
    const ran = { calls: started.calls() };
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["cancelled"]);
  });

  it("continues as new at a resume a control asked for, the control answered in the first run", async () => {
    const started = await startScripted(
      script({ iterations: [{ fail: "auth", pauses: 1 }] }),
      "turnControlContinueAsNewTestWorkflow",
    );
    await untilPhase(started, "paused");
    expect(await control(started, resumeNow(1), randomUUID())).toEqual(
      answered({ kind: "resumed" }),
    );
    expect((await started.ended).result).toMatchObject({ status: "completed" });
    const ran = { calls: started.calls() };
    expect(generations(ran, "llmIteration")).toEqual([0, 1]);
    let continued: string | undefined;
    for await (const run of flow.temporal.client.workflow.list({
      query: `WorkflowId = "${started.workflowId}"`,
    })) {
      if (run.status.name === "CONTINUED_AS_NEW") continued = run.runId;
    }
    const first = await flow.temporal.client.workflow
      .getHandle(started.workflowId, expectDefined(continued, "the continued run"))
      .fetchHistory();
    const kinds = (first.events ?? []).flatMap((e) =>
      e.workflowExecutionUpdateCompletedEventAttributes
        ? ["update completed"]
        : e.workflowExecutionContinuedAsNewEventAttributes
          ? ["continued as new"]
          : [],
    );
    expect(kinds).toEqual(["update completed", "continued as new"]);
  });
});

/** Record the request to stop a started turn, then send its signal, as routing does. */
async function interrupt(started: Started): Promise<void> {
  requests.add(started.conversationId);
  await started.handle.signal(turnInterruptSignal);
}

/** How a started run ended, or null, the run terminated, when it has not ended within `ms`. */
async function endedWithin(started: Started, ms: number) {
  const ended = await Promise.race([started.ended, sleep(ms).then(() => null)]);
  if (ended === null) await started.handle.terminate("the run did not end in time");
  return ended;
}

/** A `stream` step acknowledging its cancel after `ackMs`, keeping its fragment. */
function streaming(ackMs: number): LlmStep {
  return { kind: "stream", ackMs, value: null, endAfterMs: null };
}

/** The calls from the first call of `activity` on, by name. */
function namesFrom(ran: { calls: Call[] }, activity: FakeActivity): string[] {
  const all = names(ran);
  return all.slice(all.indexOf(activity));
}

/**
 * The activities a history scheduled and those whose completion it recorded,
 * by name, and how many it records cancel-requested.
 */
async function scheduledIn(
  workflowId: string,
): Promise<{ scheduled: string[]; completed: string[]; cancels: number }> {
  const history = await flow.temporal.client.workflow.getHandle(workflowId).fetchHistory();
  const events = history.events ?? [];
  const byId = new Map(
    events.flatMap((e) => {
      const name = e.activityTaskScheduledEventAttributes?.activityType?.name;
      return name === undefined || name === null ? [] : [[String(e.eventId), name] as const];
    }),
  );
  return {
    scheduled: [...byId.values()],
    completed: events.flatMap((e) => {
      const name = byId.get(String(e.activityTaskCompletedEventAttributes?.scheduledEventId));
      return name === undefined ? [] : [name];
    }),
    cancels: events.filter((e) => e.activityTaskCancelRequestedEventAttributes).length,
  };
}

/** How many local-activity markers a history records with a failure. */
async function failedMarkersIn(workflowId: string): Promise<number> {
  const history = await flow.temporal.client.workflow.getHandle(workflowId).fetchHistory();
  return (history.events ?? []).filter((e) => e.markerRecordedEventAttributes?.failure).length;
}

describe("turnWorkflow: the interrupt", () => {
  it("releases a turn interrupted during admission: decide takes it before prepareTurn", async () => {
    const ran = await runScripted(
      script({
        admitDelayMs: 500,
        requestOn: { activity: "admitTurn", signal: true },
        stop: { kind: "released" },
      }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "interrupted", turnId: ran.turnId, stop: "released" });
    expect(names(ran)).toEqual(["admitTurn", "loadTurnFlags", "finishStream", "interruptTurn"]);
    expect(callsOf(ran, "finishStream").map((c) => c.args.ending)).toEqual(["stopped"]);
    expect(callsOf(ran, "interruptTurn").map((c) => c.args)).toEqual([
      { conversationId: ran.conversationId, turnId: ran.turnId, generation: 0 },
    ]);
    expect(names(ran)).not.toContain("failTurnAndArm");
    await recordHistory(flow, "turn-released", ran.workflowId, null);
  });

  it("stops a turn interrupted during prepareTurn at the first iteration's decide", async () => {
    const ran = await runScripted(
      script({ requestOn: { activity: "prepareTurn", signal: true } }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "interrupted", turnId: ran.turnId, stop: "interrupted" });
    expect(namesFrom(ran, "prepareTurn")).toEqual([
      "prepareTurn",
      "loadTurnFlags",
      "finishStream",
      "interruptTurn",
    ]);
    expect(names(ran)).not.toContain("llmIteration");
  });

  it("cancels a running llmIteration once the request is read, and waits for its fragment before the stop", async () => {
    const started = await startScripted(script({ iterations: [streaming(1_500)] }), "turnWorkflow");
    await until(() => ranSoFar(started.conversationId, "llmIteration") > 0, 15_000);
    await interrupt(started);
    const { result } = await started.ended;
    expect(result).toEqual({
      status: "interrupted",
      turnId: expect.any(String),
      stop: "interrupted",
    });
    const ran = { calls: started.calls() };
    // The watcher's read, the acknowledged cancel's fragment, the iteration
    // read again, which returns `interrupted`, then decide and the stop: under
    // WAIT_CANCELLATION_COMPLETED nothing runs before the attempt ends.
    expect(namesFrom(ran, "llmIteration")).toEqual([
      "llmIteration",
      "loadTurnFlags",
      "fragment",
      "llmIteration",
      "loadTurnFlags",
      "finishStream",
      "interruptTurn",
    ]);
    expect(generations(ran, "llmIteration")).toEqual([0, 0]);
    expect(callsOf(ran, "finishStream").map((c) => c.args.ending)).toEqual(["stopped"]);
    expect(callsOf(ran, "interruptTurn").map((c) => c.args.generation)).toEqual([0]);
    expect(await started.handle.query(turnStateQuery)).toEqual({
      kind: "done",
      outcome: "interrupted",
    });
    expect(readableHistory(await started.handle.fetchHistory())).not.toContain(MARKER);
    await recordHistory(flow, "turn-interrupted", started.workflowId, null);
  });

  it.each<[string, LlmIterationVerdict, TurnWorkflowResult["status"]]>([
    ["final: the ending runs and the request is ignored", { kind: "final" }, "completed"],
    [
      "tools: decide before the first group takes the interrupt",
      tools([0, true, "safe"]),
      "interrupted",
    ],
  ])("keeps the value a cancelled llmIteration returns anyway, %s", async (_, value, status) => {
    const started = await startScripted(
      script({ iterations: [{ kind: "stream", ackMs: 500, value, endAfterMs: null }] }),
      "turnWorkflow",
    );
    await until(() => ranSoFar(started.conversationId, "llmIteration") > 0, 15_000);
    await interrupt(started);
    const { result } = await started.ended;
    expect(result).toMatchObject({ status });
    const ran = { calls: started.calls() };
    expect(names(ran)).not.toContain("fragment");
    expect(names(ran)).not.toContain("toolCall");
    expect(callsOf(ran, "interruptTurn")).toHaveLength(status === "interrupted" ? 1 : 0);
    expect(callsOf(ran, "finishStream").map((c) => c.args.ending)).toEqual([
      status === "interrupted" ? "stopped" : "complete",
    ]);
  });

  it.each<[string, LlmIterationVerdict, string[]]>([
    ["final", { kind: "final" }, []],
    ["truncated", { kind: "truncated" }, []],
    ["degrade", { kind: "degrade", reason: "refusal" }, ["degradedReply"]],
  ])(
    "completes a turn whose %s outcome committed before the cancel the interrupt sent",
    async (_, verdict, closing) => {
      const started = await startScripted(
        script({ iterations: [{ kind: "commit_then_cancel", verdict }] }),
        "turnWorkflow",
      );
      await until(() => ranSoFar(started.conversationId, "llmIteration") > 0, 15_000);
      await interrupt(started);
      const { result } = await started.ended;
      expect(result).toMatchObject({ status: "completed" });
      const ran = { calls: started.calls() };
      // The watcher's read and the cancel, then the iteration read once more at
      // its generation, which returns the stored verdict: the turn ends on it.
      expect(namesFrom(ran, "llmIteration").slice(0, 3)).toEqual([
        "llmIteration",
        "loadTurnFlags",
        "llmIteration",
      ]);
      expect(generations(ran, "llmIteration")).toEqual([0, 0]);
      expect(names(ran)).not.toContain("interruptTurn");
      expect(names(ran)).not.toContain("failTurnAndArm");
      expect(names(ran).filter((name) => name === "degradedReply")).toEqual(closing);
      expect(callsOf(ran, "finishStream").map((c) => c.args.ending)).toEqual(["complete"]);
      expect((await scheduledIn(started.workflowId)).cancels).toBe(1);
    },
  );

  it("stops a turn whose tools outcome committed before the cancel at the first group's decide: no call runs", async () => {
    const started = await startScripted(
      script({ iterations: [{ kind: "commit_then_cancel", verdict: tools([0, true, "safe"]) }] }),
      "turnWorkflow",
    );
    await until(() => ranSoFar(started.conversationId, "llmIteration") > 0, 15_000);
    await interrupt(started);
    const ended = await endedWithin(started, 20_000);
    expect(ended?.result).toMatchObject({ status: "interrupted", stop: "interrupted" });
    const ran = { calls: started.calls() };
    expect(namesFrom(ran, "llmIteration")).toEqual([
      "llmIteration",
      "loadTurnFlags",
      "llmIteration",
      "loadTurnFlags",
      "finishStream",
      "interruptTurn",
    ]);
    expect(names(ran)).not.toContain("toolCall");
  });

  it("takes a request committed while llmIteration returned tools before the first group: no call runs", async () => {
    const ran = await runScripted(
      script({
        iterations: [tools([0, true, "safe"], [1, false, "once"]), { kind: "final" }],
        requestOn: { activity: "llmIteration", signal: false },
      }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "interrupted", turnId: ran.turnId, stop: "interrupted" });
    expect(names(ran)).not.toContain("toolCall");
    expect(names(ran)).not.toContain("completeIteration");
    expect(namesFrom(ran, "llmIteration")).toEqual([
      "llmIteration",
      "loadTurnFlags",
      "finishStream",
      "interruptTurn",
    ]);
  });

  it("lets a tool group the request arrives during finish, and schedules no later group", async () => {
    const ran = await runScripted(
      script({
        iterations: [
          tools([0, true, "safe"], [1, true, "safe"], [2, false, "once"]),
          { kind: "final" },
        ],
        requestOn: { activity: "toolCall", signal: true },
      }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "interrupted", turnId: ran.turnId, stop: "interrupted" });
    const positions = callsOf(ran, "toolCall").map((c) => c.args.position);
    expect(positions).toHaveLength(2);
    expect(positions).toEqual(expect.arrayContaining([0, 1]));
    expect(names(ran)).not.toContain("completeIteration");
    expect(names(ran).slice(-3)).toEqual(["loadTurnFlags", "finishStream", "interruptTurn"]);
    const { scheduled, cancels } = await scheduledIn(ran.workflowId);
    expect(scheduled.filter((name) => name === "toolCall")).toHaveLength(2);
    expect(cancels).toBe(0);
  });

  it("takes a request that arrived during completeIteration at the next iteration's decide", async () => {
    const ran = await runScripted(
      script({
        iterations: [tools([0, true, "safe"]), { kind: "final" }],
        requestOn: { activity: "completeIteration", signal: true },
      }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "interrupted", turnId: ran.turnId, stop: "interrupted" });
    expect(callsOf(ran, "llmIteration")).toHaveLength(1);
    expect(namesFrom(ran, "completeIteration")).toEqual([
      "completeIteration",
      "loadTurnFlags",
      "finishStream",
      "interruptTurn",
    ]);
  });

  it.each<[string, Partial<Script>]>([
    [
      "degradedReply",
      {
        iterations: [{ kind: "degrade", reason: "refusal" }],
        requestOn: { activity: "degradedReply", signal: true },
      },
    ],
    ["persistTurn", { requestOn: { activity: "persistTurn", signal: true } }],
  ])("completes a turn the request reaches during %s, and never stops it", async (_, overrides) => {
    const ran = await runScripted(script(overrides), "turnWorkflow");
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(names(ran)).not.toContain("interruptTurn");
    expect(callsOf(ran, "finishStream").map((c) => c.args.ending)).toEqual(["complete"]);
    expect(names(ran).at(-1)).toBe("announceReply");
  });

  it("wakes a turn paused in preparation on the signal, after the pause notice, and releases it", async () => {
    const started = await startScripted(
      script({ prepare: { fail: "auth" }, stop: { kind: "released" } }),
      "turnControlTestWorkflow",
    );
    await untilPhase(started, "paused");
    // The wait's first read, after the notice: the turn sleeps on its timer.
    await until(() => ranSoFar(started.conversationId, "loadTurnFlags") === 2, 15_000);
    const sentAt = Date.now();
    await interrupt(started);
    const { result } = await started.ended;
    expect(result).toEqual({ status: "interrupted", turnId: expect.any(String), stop: "released" });
    expect(Date.now() - sentAt).toBeLessThan(TEST_CONTROL_TIMER_MS / 2);
    const ran = { calls: started.calls() };
    expect(namesFrom(ran, "pauseTurn")).toEqual([
      "pauseTurn",
      "notifyPaused",
      "loadTurnFlags",
      "loadTurnFlags",
      "finishStream",
      "interruptTurn",
    ]);
    expect(generations(ran, "interruptTurn")).toEqual([1]);
    expect(names(ran)).not.toContain("resumeTurn");
  });

  it("takes an interrupt over a pending resume_now while paused, answering it superseded by interrupt", async () => {
    const started = await startScripted(
      script({ iterations: [{ fail: "auth" }], pauseNoticeDelayMs: 1_500 }),
      "turnControlTestWorkflow",
    );
    await untilPhase(started, "paused");
    // Both land while the pause notice runs, before the wait's first read.
    const resumed = accepted(started, resumeNow(1));
    await interrupt(started);
    expect(await resumed).toEqual({ kind: "superseded", by: "interrupt" });
    const { result } = await started.ended;
    expect(result).toMatchObject({ status: "interrupted", stop: "interrupted" });
    const ran = { calls: started.calls() };
    expect(names(ran)).not.toContain("resumeTurn");
    expect(generations(ran, "interruptTurn")).toEqual([1]);
  });

  it("takes the interrupt when resumeTurn finds a request committed after the decision, answering resume_now superseded", async () => {
    const started = await startScripted(
      script({
        prepare: { fail: "auth", pauses: 1 },
        stop: { kind: "released" },
        requestOn: { activity: "resumeTurn", signal: false },
      }),
      "turnControlTestWorkflow",
    );
    await untilPhase(started, "paused");
    const resumed = control(started, resumeNow(1), randomUUID());
    const ended = await endedWithin(started, 20_000);
    expect(await resumed).toEqual(answered({ kind: "superseded", by: "interrupt" }));
    expect(ended?.result).toEqual({
      status: "interrupted",
      turnId: expect.any(String),
      stop: "released",
    });
    const ran = { calls: started.calls() };
    expect(namesFrom(ran, "resumeTurn")).toEqual(["resumeTurn", "finishStream", "interruptTurn"]);
    expect(generations(ran, "prepareTurn")).toEqual([0]);
    expect(generations(ran, "interruptTurn")).toEqual([1]);
  });

  it("takes the interrupt when the timer's resumeTurn finds a request committed after the decision", async () => {
    const started = await startScripted(
      script({
        prepare: { fail: "auth", pauses: 1 },
        stop: { kind: "released" },
        requestOn: { activity: "resumeTurn", signal: false },
      }),
      "turnPauseTestWorkflow",
    );
    const ended = await endedWithin(started, 20_000);
    expect(ended?.result).toEqual({
      status: "interrupted",
      turnId: expect.any(String),
      stop: "released",
    });
    const ran = { calls: started.calls() };
    expect(namesFrom(ran, "resumeTurn")).toEqual(["resumeTurn", "finishStream", "interruptTurn"]);
    expect(generations(ran, "prepareTurn")).toEqual([0]);
  });

  it("takes an abandon accepted while resumeTurn ran and found a request: Fail with operator, no stop", async () => {
    const started = await startScripted(
      script({
        prepare: { fail: "auth", pauses: 1 },
        requestOn: { activity: "resumeTurn", signal: false },
        resumeDelayMs: 1_500,
      }),
      "turnControlTestWorkflow",
    );
    await untilPhase(started, "paused");
    const resumed = control(started, resumeNow(1), randomUUID());
    await until(() => ranSoFar(started.conversationId, "resumeTurn") > 0, 15_000);
    // The request is recorded; `resumeTurn` is still running and the phase still `paused`.
    expect(await accepted(started, abandon)).toEqual({ kind: "abandoned" });
    expect(await resumed).toEqual(answered({ kind: "superseded", by: "abandon" }));
    expect((await started.ended).result).toEqual({ status: "failed", kind: "operator" });
    const ran = { calls: started.calls() };
    expect(names(ran)).not.toContain("interruptTurn");
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["operator"]);
  });

  it("stops a turn whose reply committed before its last attempt's worker died, once the timeout paused it, and frees the lane", {
    timeout: 120_000,
  }, async () => {
    const conversationId = randomUUID();
    const s = script({ iterations: [{ kind: "commit_then_die", verdict: { kind: "final" } }] });
    scripts.set(conversationId, s);
    const event = wakeEvent(conversationId);
    expect((await flow.dispatcher.emit([event])).isOk()).toBe(true);
    const handle = flow.temporal.client.workflow.getHandle(
      flowWorkflowId("handle-message", event.id),
    );
    await until(async () => {
      const phase = await handle.query(turnStateQuery).catch(() => null);
      return phase?.kind === "paused";
    }, 90_000);
    // Routing records the request on the paused turn and signals it.
    requests.add(conversationId);
    await handle.signal(turnInterruptSignal);

    expect(await handle.result()).toEqual({
      status: "interrupted",
      turnId: typeof s.admit === "object" && s.admit.kind === "admitted" ? s.admit.turnId : "",
      stop: "interrupted",
    });
    const ran = { calls: calls.get(conversationId) ?? [] };
    expect(generations(ran, "llmIteration")).toEqual([0, 0, 0]);
    expect(callsOf(ran, "pauseTurn").map((c) => c.args.reason)).toEqual(["timed_out"]);
    // The wait reads the turn once or twice, as the request lands before or after its first read.
    expect(namesFrom(ran, "pauseTurn").filter((name) => name !== "loadTurnFlags")).toEqual([
      "pauseTurn",
      "notifyPaused",
      "finishStream",
      "interruptTurn",
    ]);
    expect(generations(ran, "interruptTurn")).toEqual([1]);
    expect(callsOf(ran, "finishStream").map((c) => c.args.ending)).toEqual(["stopped"]);
    const lane = flow.temporal.client.workflow.getHandle(
      flowWorkflowId("lane:conversation-turn", conversationId),
    );
    await until(async () => (await lane.query(laneStateQuery)).running.length === 0, 15_000);
    expect(await lane.query(laneStateQuery)).toMatchObject({ queued: [], running: [], ran: 1 });
  });

  it("takes an abandon over an interrupt at one paused decision: Fail with operator, no stop", async () => {
    const started = await startScripted(
      script({ iterations: [{ fail: "auth" }], pauseNoticeDelayMs: 1_500 }),
      "turnControlTestWorkflow",
    );
    await untilPhase(started, "paused");
    const abandoned = accepted(started, abandon);
    await interrupt(started);
    expect(await abandoned).toEqual({ kind: "abandoned" });
    expect((await started.ended).result).toEqual({ status: "failed", kind: "operator" });
    const ran = { calls: started.calls() };
    expect(names(ran)).not.toContain("interruptTurn");
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["operator"]);
  });

  it("shows interrupting while interruptTurn runs, refuses an abandon there, then done interrupted", async () => {
    const started = await startScripted(
      script({ requestOn: { activity: "prepareTurn", signal: true }, stopDelayMs: 1_500 }),
      "turnWorkflow",
    );
    expect(await untilPhase(started, "interrupting")).toEqual({
      kind: "interrupting",
      turnId: expect.any(String),
    });
    expect(await control(started, abandon, randomUUID())).toEqual({
      kind: "rejected",
      reason: "phase",
    });
    expect((await started.ended).result).toMatchObject({ status: "interrupted" });
    expect(await started.handle.query(turnStateQuery)).toEqual({
      kind: "done",
      outcome: "interrupted",
    });
    expect(names({ calls: started.calls() })).not.toContain("failTurnAndArm");
  });

  it("cancels nothing on a signal that brings no request, during llmIteration: one read per signal", async () => {
    const started = await startScripted(
      script({ iterations: [{ kind: "stream", ackMs: 0, value: null, endAfterMs: 4_000 }] }),
      "turnWorkflow",
    );
    await until(() => ranSoFar(started.conversationId, "llmIteration") > 0, 15_000);
    const reads = ranSoFar(started.conversationId, "loadTurnFlags");
    for (const n of [1, 2]) {
      await started.handle.signal(turnInterruptSignal);
      await until(() => ranSoFar(started.conversationId, "loadTurnFlags") === reads + n, 15_000);
    }
    expect((await started.ended).result).toMatchObject({ status: "completed" });
    const ran = { calls: started.calls() };
    expect(callsOf(ran, "loadTurnFlags")).toHaveLength(reads + 2);
    expect(names(ran)).not.toContain("fragment");
    expect(names(ran)).not.toContain("interruptTurn");
    expect((await scheduledIn(started.workflowId)).cancels).toBe(0);
  });

  it("wakes a paused turn on a signal that brings no request for one read, and stays paused", async () => {
    const started = await startScripted(
      script({ iterations: [{ fail: "auth", pauses: 1 }] }),
      "turnControlTestWorkflow",
    );
    await untilPhase(started, "paused");
    await until(() => ranSoFar(started.conversationId, "loadTurnFlags") >= 3, 15_000);
    const reads = ranSoFar(started.conversationId, "loadTurnFlags");
    await started.handle.signal(turnInterruptSignal);
    await until(() => ranSoFar(started.conversationId, "loadTurnFlags") === reads + 1, 15_000);
    // No busy loop: the read answered the signal, and the wait sleeps again.
    await sleep(500);
    expect(ranSoFar(started.conversationId, "loadTurnFlags")).toBe(reads + 1);
    expect(await started.handle.query(turnStateQuery)).toMatchObject({ kind: "paused" });
    expect(await control(started, resumeNow(1), randomUUID())).toEqual(
      answered({ kind: "resumed" }),
    );
    expect((await started.ended).result).toMatchObject({ status: "completed" });
    expect(names({ calls: started.calls() })).not.toContain("interruptTurn");
  });

  it("logs a watcher read out of attempts without cancelling the step, and reads again on the next signal", async () => {
    const started = await startScripted(script({ iterations: [streaming(0)] }), "turnWorkflow");
    await until(() => ranSoFar(started.conversationId, "llmIteration") > 0, 15_000);
    brokenFlags.add(started.conversationId);
    await interrupt(started);
    // The workflow task that took the failed read has completed: a cancel it
    // decided on would be in history with the read's marker.
    await until(async () => (await failedMarkersIn(started.workflowId)) > 0, 15_000);
    expect((await scheduledIn(started.workflowId)).cancels).toBe(0);
    brokenFlags.delete(started.conversationId);
    await started.handle.signal(turnInterruptSignal);
    expect((await started.ended).result).toMatchObject({ status: "interrupted" });
    const ran = { calls: started.calls() };
    expect(callsOf(ran, "fragment")).toHaveLength(1);
    // The cancelled attempt, then its read once more.
    expect(callsOf(ran, "llmIteration")).toHaveLength(2);
    expect((await scheduledIn(started.workflowId)).cancels).toBe(1);
  });

  it("fails the turn internal through its own exit when the read before a tool group runs out of attempts", async () => {
    const started = await startScripted(
      script({
        iterations: [tools([0, false, "safe"], [1, false, "safe"]), { kind: "final" }],
        flagsBreakOnToolCall: true,
      }),
      "turnWorkflow",
    );
    const ended = await endedWithin(started, 20_000);
    brokenFlags.delete(started.conversationId);
    expect(ended?.failure ?? null).toBeNull();
    expect(ended?.result).toEqual({ status: "failed", kind: "internal" });
    const ran = { calls: started.calls() };
    expect(callsOf(ran, "toolCall").map((c) => c.args.position)).toEqual([0]);
    expect(namesFrom(ran, "toolCall").slice(1, 4)).toEqual([
      "loadTurnFlags",
      "finishStream",
      "failTurnAndArm",
    ]);
    const turnRun = expectDefined(callsOf(ran, "admitTurn")[0], "admission").runId;
    expect(callsOf(ran, "failTurnAndArm").map((c) => [c.args.kind, c.runId])).toEqual([
      ["internal", turnRun],
    ]);
    expect(callsOf(ran, "finishStream").map((c) => c.args.ending)).toEqual(["failed"]);
  });

  it("fails the turn internal through its own exit when resolveReplyTargets runs out of attempts", async () => {
    const started = await startScripted(script({ targetsThrow: true }), "turnWorkflow");
    const ended = await endedWithin(started, 20_000);
    expect(ended?.failure ?? null).toBeNull();
    expect(ended?.result).toEqual({ status: "failed", kind: "internal" });
    const ran = { calls: started.calls() };
    expect(namesFrom(ran, "resolveReplyTargets")).toEqual([
      "resolveReplyTargets",
      "finishStream",
      "failTurnAndArm",
      "notifyTurnFailure",
    ]);
    expect(names(ran)).not.toContain("persistTurn");
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["internal"]);
  });

  it("takes a request recorded across a continue-as-new at the continued run's first decide", async () => {
    const ran = await runScripted(
      script({
        iterations: [
          { kind: "continue" },
          { kind: "continue" },
          { kind: "continue" },
          { kind: "continue" },
          { kind: "continue" },
          { kind: "final" },
        ],
        requestInContinuedRun: true,
      }),
      "turnContinueAsNewTestWorkflow",
    );
    expect(ran.result).toEqual({ status: "interrupted", turnId: ran.turnId, stop: "interrupted" });
    const first = expectDefined(firstRuns.get(ran.conversationId), "the first run");
    const continued = ran.calls.filter((c) => c.runId !== first);
    expect(continued.map((c) => c.activity)).toEqual([
      "loadTurnFlags",
      "finishStream",
      "interruptTurn",
    ]);
    expect(callsOf(ran, "llmIteration").length).toBeLessThan(6);
  });

  it("fails a turn cancelled during finishStream(stopped) cancelled, with no stop, and ends cancelled", async () => {
    const turnId = randomUUID();
    const ran = await cancelDuring(
      script({
        admit: { kind: "admitted", turnId, admittedAt: admittedAt() },
        requestOn: { activity: "prepareTurn", signal: true },
        stoppedStream: "blocks",
        fail: { kind: "failed", turnId, stageRun: null },
      }),
      "finishStream",
    );
    expectCancelled(ran.failure);
    expect(names(ran)).not.toContain("interruptTurn");
    expect(names(ran).slice(-3)).toEqual(["finishStream", "failTurnAndArm", "notifyTurnFailure"]);
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["cancelled"]);
  });

  it("lets interruptTurn stand once it started under a native cancel, then ends cancelled", async () => {
    const ran = await cancelDuring(
      script({ requestOn: { activity: "prepareTurn", signal: true }, stopDelayMs: 1_500 }),
      "interruptTurn",
    );
    expectCancelled(ran.failure);
    expect(callsOf(ran, "interruptTurn").map((c) => c.attempt)).toEqual([1]);
    expect(names(ran).at(-1)).toBe("interruptTurn");
    expect(names(ran)).not.toContain("failTurnAndArm");
    // The run waited for interruptTurn's result before it ended.
    const workflowId = expectDefined(callsOf(ran, "admitTurn")[0], "admission").args.executionKey;
    expect((await scheduledIn(String(workflowId))).completed).toContain("interruptTurn");
  });

  it("logs finishStream(stopped) out of attempts and still runs interruptTurn", async () => {
    const ran = await runScripted(
      script({ requestOn: { activity: "prepareTurn", signal: true }, stoppedStream: "throws" }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "interrupted", turnId: ran.turnId, stop: "interrupted" });
    expect(callsOf(ran, "finishStream").map((c) => c.args.ending)).toEqual([
      "stopped",
      "stopped",
      "stopped",
    ]);
    expect(callsOf(ran, "interruptTurn")).toHaveLength(1);
  });

  it.each<[string, Script["stop"]]>([
    ["terminal", { kind: "terminal", status: "failed" }],
    ["conversation_not_found", "conversation_not_found"],
  ])("ends superseded when interruptTurn reads %s, writing no exit", async (_, stop) => {
    const ran = await runScripted(
      script({ requestOn: { activity: "prepareTurn", signal: true }, stop }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "superseded", turnId: ran.turnId });
    expect(names(ran)).not.toContain("failTurnAndArm");
    expect(names(ran)).not.toContain("notifyTurnFailure");
  });
});
