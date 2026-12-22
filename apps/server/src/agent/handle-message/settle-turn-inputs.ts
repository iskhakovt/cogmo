/**
 * How a turn's preparation settles, whatever builds its view: a chat turn's
 * (`prepareTurn`) or a pipeline stage's (`prepareStageTurn`). One attempt
 * builds the turn's inputs under the preparation fence and the provider
 * recorder, and `turn_inputs` is written last, under the conversation's lock.
 */

import { err, ok, type Result } from "neverthrow";
import type { Logger } from "pino";
import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { Durable } from "../../inngest/durable.js";
import type { LlmProviderResolver } from "../../llm/resolver.js";
import { logger } from "../../logger.js";
import type { DeliveryHandle } from "../../transport/delivery-router.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { AgentStore } from "../store/index.js";
import type { FrozenTurnInputsValue } from "../store/schema.js";
import type { Turn } from "../store/turns.js";
import type { Transcript } from "../transcript.js";
import type { CompactTurnDeps } from "./compact-turn.js";
import { markTurnOriginals, rejectionOf } from "./mark-rejected-attachments.js";
import { type PreparationFence, preparationFence } from "./preparation-fence.js";
import {
  type ProviderFailure,
  type ProviderFailureKind,
  type ProviderFailures,
  recordProviderFailures,
} from "./provider-failure.js";
import type { PrepareTurnArgs } from "./turn-activities.js";

export interface SettleTurnInputsDeps {
  runInTx: Transactor;
  agentStore: AgentStore;
  transportStore: Pick<
    TransportStore,
    "listRejectedAttachmentOriginals" | "rejectAttachmentOriginals"
  >;
  resolveProvider: LlmProviderResolver;
}

/** A prepared turn's voice decision, or a turn that failed before it was prepared. */
export type PreparedTurn = { kind: "prepared"; voice: boolean } | { kind: "turn_failed" };

/**
 * Why a turn couldn't be prepared, by the provider failure that stopped it
 * (`ProviderFailureKind`): `provider_unavailable` retries, then pauses;
 * `auth` and `billing` pause; `bad_request` fails the turn
 * (design/turn-workflow.md → Activities).
 */
export type PrepareTurnError = { kind: ProviderFailureKind };

/**
 * What a build settled: the inputs to freeze and the transcript they rebuild;
 * a turn that failed; or `superseded`, an attempt that found another attempt's
 * summary or inputs before its summarization call and left its own view
 * unsettled.
 */
export type BuiltTurn =
  | {
      kind: "built";
      inputs: FrozenTurnInputsValue;
      transcript: Transcript;
      /** The originals the view sent as attachments, none of them rejected when it loaded. */
      sentOriginals: string[];
    }
  | { kind: "turn_failed" }
  | { kind: "superseded" };

type OpenTurn = Extract<Turn, { status: "open" }>;

/** One build's bounds: the deps it writes and calls through, and what it reads to stop. */
export interface BuildAttempt {
  /** Runs each body inline, naming it for the failure its calls record. */
  steps: Pick<Durable, "run">;
  failures: ProviderFailures;
  fence: PreparationFence;
  /** The store, its preparation writes guarded. */
  agentStore: AgentStore;
  /** The resolver, its providers' failures recorded and their counts fenced. */
  resolveProvider: LlmProviderResolver;
  /** `compactTurn`'s stops. */
  compaction: Pick<CompactTurnDeps, "shouldSummarize" | "abandoned" | "isStop">;
  turnLogger: Logger;
}

/** What a build ends in: a `provider_failed` is read from the recorder, a `failed` carried. */
export type BuildOutcome =
  BuiltTurn | { kind: "provider_failed" } | { kind: "failed"; failure: ProviderFailure };

export type BuildInputs = (turn: OpenTurn, attempt: BuildAttempt) => Promise<BuildOutcome>;

/** How many times one call builds afresh after finding itself superseded. */
const MAX_BUILDS = 3;

/**
 * Settle a turn's inputs through `build`: those stored, else a build's, built
 * again over what another attempt settled, at most `MAX_BUILDS` times.
 */
export async function settleTurnInputs(
  deps: SettleTurnInputsDeps,
  args: PrepareTurnArgs,
  build: BuildInputs,
): Promise<Result<PreparedTurn, PrepareTurnError>> {
  // One read more than builds: what the last build left settled is returned too.
  for (let attempt = 0; ; attempt++) {
    const { turn, inputs } = await deps.runInTx(async (tx) => ({
      turn: await deps.agentStore.getTurn(tx, args.turnId),
      inputs: await deps.agentStore.getTurnInputs(tx, args.turnId),
    }));
    if (turn === undefined) throw new Error(`prepareTurn: no turn ${args.turnId}`);
    const outcome = await match(turn)
      .returnType<Promise<Result<PreparedTurn, PrepareTurnError> | null>>()
      // A paused turn is not runnable: a late attempt of the generation before the pause stops.
      .with({ status: P.union("failed", "paused", "interrupted") }, async () =>
        ok({ kind: "turn_failed" }),
      )
      .with({ status: "completed" }, async () => ok(storedDecision(turn.id, inputs)))
      .with({ status: "open", pauses: P.when((pauses) => pauses > args.generation) }, async () =>
        ok({ kind: "turn_failed" }),
      )
      .with({ status: "open" }, async (open) => {
        if (inputs !== undefined) return ok({ kind: "prepared", voice: inputs.voiceMode });
        if (attempt === MAX_BUILDS) {
          throw new Error(
            `prepareTurn: turn ${args.turnId} still unprepared after ${MAX_BUILDS} builds`,
          );
        }
        return buildAndFreeze(deps, open, build);
      })
      .exhaustive();
    if (outcome !== null) return outcome;
  }
}

/**
 * A completed turn's stored decision. A turn completes only through
 * `persistTurn`, after its inputs are stored, so a completed turn without them
 * is a bug.
 */
function storedDecision(
  turnId: string,
  inputs: Pick<FrozenTurnInputsValue, "voiceMode"> | undefined,
): PreparedTurn {
  if (inputs === undefined) throw new Error(`prepareTurn: turn ${turnId} completed unprepared`);
  return { kind: "prepared", voice: inputs.voiceMode };
}

/** Build an open turn's inputs and store them; null for a build to run again. */
async function buildAndFreeze(
  deps: SettleTurnInputsDeps,
  turn: OpenTurn,
  build: BuildInputs,
): Promise<Result<PreparedTurn, PrepareTurnError> | null> {
  const built = await attemptBuild(deps, turn, build);
  if (built.isErr()) return err(built.error);
  return match(built.value)
    .returnType<Promise<Result<PreparedTurn, PrepareTurnError> | null>>()
    .with({ kind: "turn_failed" }, async () => ok({ kind: "turn_failed" }))
    .with({ kind: "superseded" }, async () => null)
    .with({ kind: "built" }, async ({ inputs, sentOriginals }) => {
      const frozen = await freezeInputs(deps, turn, inputs, sentOriginals);
      return frozen === null ? null : ok(frozen);
    })
    .exhaustive();
}

/**
 * Store the turn's inputs while it is open at the generation the build read,
 * under the conversation's lock, which a turn's failure, a pause and another
 * attempt's freeze take too: `turn_failed` once it failed or paused since,
 * the stored decision once another attempt froze it (a completed turn
 * included), and null,
 * to build again, when an original the view sent was marked rejected since it
 * loaded, since every rebuild renders that original's placeholder.
 */
async function freezeInputs(
  deps: SettleTurnInputsDeps,
  turn: OpenTurn,
  inputs: FrozenTurnInputsValue,
  sentOriginals: ReadonlyArray<string>,
): Promise<PreparedTurn | null> {
  return deps.runInTx(async (tx) => {
    const locked = await deps.agentStore.lockConversationForTurn(tx, turn.conversationId);
    if (locked === undefined)
      throw new Error(`prepareTurn: no conversation ${turn.conversationId}`);
    const current = await deps.agentStore.getTurn(tx, turn.id);
    if (current === undefined) throw new Error(`prepareTurn: no turn ${turn.id}`);
    const frozen = await deps.agentStore.getTurnInputs(tx, turn.id);
    return match(current)
      .returnType<Promise<PreparedTurn | null>>()
      .with({ status: P.union("failed", "paused", "interrupted") }, async () => ({
        kind: "turn_failed",
      }))
      .with({ status: "completed" }, async () => storedDecision(turn.id, frozen))
      .with({ status: "open", pauses: P.when((pauses) => pauses !== turn.pauses) }, async () => ({
        kind: "turn_failed",
      }))
      .with({ status: "open" }, async () => {
        if (frozen !== undefined) return { kind: "prepared", voice: frozen.voiceMode };
        const rejected =
          sentOriginals.length === 0
            ? []
            : await deps.transportStore.listRejectedAttachmentOriginals(tx, [...sentOriginals]);
        if (rejected.length > 0) return null;
        const stored = await deps.agentStore.insertOrRecoverTurnInputs(tx, turn.id, inputs);
        return { kind: "prepared", voice: stored.voiceMode };
      })
      .exhaustive();
  });
}

/**
 * One build of an open turn, under the fence and the recorder. A provider
 * failure the recorder threw is its kind, unless another attempt settled the
 * turn first (`superseded`). Anything else throws.
 */
export async function attemptBuild(
  deps: SettleTurnInputsDeps,
  turn: OpenTurn,
  build: BuildInputs,
): Promise<Result<BuiltTurn, PrepareTurnError>> {
  const steps = stepTracker();
  const failures = recordProviderFailures(steps.current);
  const turnLogger = logger.child({ turnId: turn.id, conversationId: turn.conversationId });
  const fence = preparationFence(deps, turn);
  try {
    const built = await build(turn, {
      steps,
      failures,
      // The fence wraps the recorder, so a stop is never recorded as a provider's failure.
      fence,
      agentStore: fence.guardWrites(deps.agentStore),
      resolveProvider: fence.resolver(failures.resolver(deps.resolveProvider)),
      compaction: {
        shouldSummarize: fence.shouldSummarize,
        abandoned: fence.superseded,
        isStop: (error) => error === fence.stop,
      },
      turnLogger,
    });
    return await match(built)
      .returnType<Promise<Result<BuiltTurn, PrepareTurnError>>>()
      .with({ kind: "provider_failed" }, () =>
        failed(deps, fence, turn, expectFailure(failures), turnLogger),
      )
      .with({ kind: "failed" }, ({ failure }) => failed(deps, fence, turn, failure, turnLogger))
      .with({ kind: "built" }, { kind: "turn_failed" }, { kind: "superseded" }, async (b) => ok(b))
      .exhaustive();
  } catch (error) {
    // Matched by reference: a callee that wraps the stop surfaces as a plain
    // throw, and the activity's retry reads the turn settled.
    if (error === fence.stop) return ok({ kind: "superseded" });
    if (!failures.owns(error)) throw error;
    return failed(deps, fence, turn, expectFailure(failures), turnLogger);
  }
}

/** A step runner that runs each body inline and names the step whose body is running. */
function stepTracker(): Pick<Durable, "run"> & { current: () => string | null } {
  let current: string | null = null;
  const run: Durable["run"] = async (id, body) => {
    const outer = current;
    current = id;
    try {
      return await body();
    } finally {
      current = outer;
    }
  };
  return { run, current: () => current };
}

function expectFailure(failures: ProviderFailures): ProviderFailure {
  const failure = failures.first();
  if (failure === null)
    throw new Error("prepareTurn: a provider failure was reported, none recorded");
  return failure;
}

/**
 * The failure as `prepareTurn` returns it, while no other attempt has
 * settled the turn: under the conversation's lock, a turn no longer `open`, or
 * one whose inputs are stored, is `superseded`, for the caller to return what
 * the rows hold. A `bad_request` or 413 on the turn's first count marks the
 * originals the turn's rows carried rejected in the same transaction, so the
 * next turn sends their placeholders.
 */
async function failed(
  deps: SettleTurnInputsDeps,
  fence: PreparationFence,
  turn: OpenTurn,
  failure: ProviderFailure,
  turnLogger: Logger,
): Promise<Result<BuiltTurn, PrepareTurnError>> {
  const rejection =
    failure.kind === "bad_request" && failure.status !== null && failure.step !== null
      ? rejectionOf({ status: failure.status, step: failure.step })
      : null;
  const settled = await deps.runInTx(async (tx) => {
    if (await fence.settledUnderLock(tx)) return { kind: "superseded" } as const;
    const marked =
      rejection === null
        ? 0
        : await markTurnOriginals(tx, deps, {
            conversationId: turn.conversationId,
            executionKey: turn.executionKey,
            rejection,
          });
    return { kind: "failed", marked } as const;
  });
  return match(settled)
    .returnType<Result<BuiltTurn, PrepareTurnError>>()
    .with({ kind: "superseded" }, (superseded) => ok(superseded))
    .with({ kind: "failed" }, ({ marked }) => {
      turnLogger.warn(
        { kind: failure.kind, status: failure.status, step: failure.step },
        "the turn's preparation failed",
      );
      if (marked > 0) {
        turnLogger.info({ rejection, marked }, "the provider refused the turn's attachments");
      }
      return err({ kind: failure.kind });
    })
    .exhaustive();
}

/**
 * A delivery handle that shows nothing: preparation opens no stream, and what
 * compaction pushes, the summarization banner, is dropped (design/turn-workflow.md
 * → Streaming and delivery).
 */
export function silentDelivery(voice: boolean): DeliveryHandle {
  const nothing = async () => ok(undefined);
  const delivers = async () => {
    throw new Error("a turn's preparation delivers nothing");
  };
  return {
    push: nothing,
    finish: nothing,
    abort: nothing,
    streamCoverage: () => [],
    hasBatchTargets: () => false,
    deliverBatch: delivers,
    deliverUnstreamed: delivers,
    canDeliverVoice: () => voice,
  };
}
