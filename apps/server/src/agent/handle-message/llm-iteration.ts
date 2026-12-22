import { err, ok, type Result } from "neverthrow";
import type { Logger } from "pino";
import { match, P } from "ts-pattern";
import { canonicalizeToolInputs } from "../../llm/content.js";
import { ProviderProtocolError } from "../../llm/errors.js";
import type { LlmProvider } from "../../llm/provider.js";
import { type LlmProviderResolver, ProviderConfigError } from "../../llm/resolver.js";
import type {
  ChatOptions,
  ChatParams,
  ChatStreamFrame,
  LlmResponse,
  StreamEvent,
} from "../../llm/types.js";
import { logger } from "../../logger.js";
import type { DeliveryRouter, RoutingContext } from "../../transport/delivery-router.js";
import type { TransportStore } from "../../transport/store/index.js";
import {
  decideIteration,
  type InterceptedCall,
  type LoopReplay,
  replayLoopControl,
} from "../loop/control.js";
import {
  llmIterStepId,
  reportedTransformations,
  runLlmIteration,
  type SentIterationOutcome,
} from "../loop.js";
import type { DegradeSubtype } from "../repair.js";
import { countServerMismatches } from "../server-mismatches.js";
import type { AgentStore } from "../store/index.js";
import type {
  FrozenTurnInputsValue,
  TurnDegradeReasonValue,
  TurnIterationOutcomeValue,
} from "../store/schema.js";
import {
  type InterceptedToolCall,
  type IterationVerdict,
  leaseGeneration,
  type PartialOutcome,
  type TurnIterationWithResults,
} from "../store/turn-iterations.js";
import type { Turn, TurnBatchSource } from "../store/turns.js";
import { ToolRegistry, type ToolRetry } from "../tools.js";
import type { Transcript } from "../transcript.js";
import {
  PrefixViolationError,
  type PrefixViolationPolicy,
  type RequestHead,
} from "../transcript-head.js";
import { errorName } from "../turn/send-turn-control.js";
import { turnCacheIntent } from "../turn-cache-intent.js";
import { bindFrozenTools } from "../turn-tools.js";
import { cancellable, turnRuns, writeUnlessCancelled } from "./attempt-guards.js";
import { markTurnOriginals, rejectionOf } from "./mark-rejected-attachments.js";
import { classifyProviderFailure, type ProviderFailureKind } from "./provider-failure.js";
import { type RebuildTurnViewDeps, rebuildTurnView } from "./rebuild-turn-view.js";
import { firstDivergingIteration } from "./replayed-heads.js";
import { frameWithoutNul, type NulRefusal, responseWithoutNul } from "./response-nul.js";
import { turnStreamContext } from "./turn-stream-context.js";

export interface LlmIterationDeps extends RebuildTurnViewDeps {
  agentStore: AgentStore;
  transportStore: RebuildTurnViewDeps["transportStore"] &
    Pick<TransportStore, "rejectAttachmentOriginals">;
  resolveProvider: LlmProviderResolver;
  deliveryRouter: Pick<DeliveryRouter, "prepareIteration" | "prepareAppend">;
  /** What the in-turn head check does when the rebuilt transcript lacks a stored head. */
  prefixViolation: PrefixViolationPolicy;
}

export interface LlmIterationArgs {
  turnId: string;
  /** The iteration, from 1. */
  iteration: number;
  /** `10 × generation + attempt` (design/turn-workflow.md → Units). */
  lease: number;
  /**
   * The activity's cancellation: it aborts the request, and the attempt throws
   * only its reason. Once it has seen it, the attempt's one write is the
   * fragment, which the store keeps only for a turn carrying an interrupt
   * request. A cancellation that lands while the outcome's commit is in flight
   * leaves the outcome stored.
   */
  signal: AbortSignal;
}

/**
 * A position the workflow runs a `toolCall` for, whether it may run beside
 * its neighbours, and its tool's retry class, which picks the attempts the
 * workflow gives it (design/turn-workflow.md → Activities).
 */
export interface IterationCall {
  position: number;
  parallelSafe: boolean;
  retry: ToolRetry;
}

/**
 * What the workflow does after iteration `n`: run `calls`; `continue` to
 * `n + 1`; end on the reply (`final`, or `truncated` at the output cap);
 * `degrade` to the degraded reply, with the reason the iteration's row
 * stores; or stop, the turn having failed.
 */
export type LlmIterationVerdict =
  | { kind: "tools"; calls: ReadonlyArray<IterationCall> }
  | { kind: "continue" }
  | { kind: "final" }
  | { kind: "truncated" }
  | { kind: "degrade"; reason: TurnDegradeReasonValue }
  | { kind: "interrupted" }
  | { kind: "turn_failed" };

/**
 * The provider failure that stopped the request (`ProviderFailureKind`), or
 * `stale`: a larger lease holds the iteration, or the turn's stream key is
 * closing, so the attempt is one the workflow no longer waits on.
 */
export type LlmIterationError = { kind: ProviderFailureKind } | { kind: "stale" };

type IterationOutcome = Result<LlmIterationVerdict, LlmIterationError>;

/**
 * More `tool_use` blocks than one iteration runs: the positions from this one
 * on are answered without running (design/turn-workflow.md → `turn_tool_results`).
 */
const MAX_CALLS_PER_ITERATION = 64;

const CALL_CAP_RESULT = `Error: this response made more than ${MAX_CALLS_PER_ITERATION} tool calls, so this call did not run. Make fewer calls at once.`;

/**
 * Iteration `n` of a turn from its rows (design/turn-workflow.md →
 * Activities → `llmIteration`): claim the row under the lease, rebuild the
 * view and the loop's state from iterations `1..n-1`, stream the request
 * through the fenced stream, decide it as the loop does, and store the
 * outcome under the lease, then append the truncation notice and seal.
 *
 * A turn that is not `open` is `turn_failed`, an iteration whose outcome is
 * stored returns it, and a turn carrying an interrupt request is
 * `interrupted`, each before any provider call. Every provider request, the
 * replay and each fallback candidate included, runs only after a fence reads
 * the row still this lease's and the turn with no request; a fence that finds
 * the request stores what the attempt streamed as the iteration's fragment
 * and returns `interrupted`. Every write is guarded by the lease and refused
 * once the attempt has seen its cancellation, but for the fragment a
 * cancelled attempt offers the store, which keeps it only under a request; a
 * cancelled attempt throws only the signal's reason; and a failure is
 * returned only after a read of the rows, so an attempt another settled
 * returns what the rows hold.
 */
export async function llmIteration(
  deps: LlmIterationDeps,
  args: LlmIterationArgs,
): Promise<IterationOutcome> {
  return cancellable(args.signal, () => runIteration(deps, args));
}

async function runIteration(
  deps: LlmIterationDeps,
  args: LlmIterationArgs,
): Promise<IterationOutcome> {
  const { turnId, iteration, lease, signal } = args;
  signal.throwIfAborted();
  const loaded = await deps.runInTx(async (tx) => {
    const turn = await deps.agentStore.getTurn(tx, turnId);
    if (turn === undefined) throw new Error(`llmIteration: no turn ${turnId}`);
    if (!turnRuns(turn.status)) return null;
    const inputs = await deps.agentStore.getTurnInputs(tx, turnId);
    if (inputs === undefined || turn.userMessageId === null) {
      throw new Error(`llmIteration: turn ${turnId} is not prepared`);
    }
    return {
      turn,
      userMessageId: turn.userMessageId,
      inputs,
      iterations: await deps.agentStore.listTurnIterations(tx, turnId),
      ctx: await turnStreamContext(tx, deps.agentStore, turn, inputs.snapshot.profileId),
    };
  });
  if (loaded === null) return ok({ kind: "turn_failed" });
  const tools = bindFrozenTools(loaded.inputs.toolTable, new ToolRegistry());
  const current = loaded.iterations.find((row) => row.iteration.iteration === iteration);
  const stored = current === undefined ? null : storedVerdict(current, tools);
  if (stored !== null) return ok(stored);
  if (loaded.turn.interruptWakeId !== null) return ok({ kind: "interrupted" });

  const claim = await writeUnlessCancelled(deps.runInTx, signal, (tx) =>
    deps.agentStore.claimIteration(tx, { turnId, iteration, lease }),
  );
  return match(claim)
    .returnType<Promise<IterationOutcome>>()
    .with({ kind: "claimed" }, () => runClaimed(deps, args, loaded, tools))
    .with({ kind: "stale" }, () => settledOrStale(deps, args, tools))
    .with({ kind: "turn_stale" }, async () => ok({ kind: "turn_failed" }))
    .with({ kind: "interrupt_requested" }, () => refusedClaim(deps, args, tools))
    .with({ kind: "out_of_order" }, ({ previous }) => {
      throw new Error(`llmIteration: iteration ${iteration} claimed after a ${previous} one`);
    })
    .with({ kind: "not_found" }, () => {
      throw new Error(`llmIteration: no turn ${turnId}`);
    })
    .exhaustive();
}

/**
 * A claim the turn's request refused, with no provider call: the verdict an
 * earlier attempt's outcome stored, committed before the request and after
 * this attempt's first read, else `interrupted`.
 */
async function refusedClaim(
  deps: LlmIterationDeps,
  args: LlmIterationArgs,
  tools: ToolRegistry,
): Promise<IterationOutcome> {
  const rows = await deps.runInTx((tx) => deps.agentStore.listTurnIterations(tx, args.turnId));
  const row = rows.find((stored) => stored.iteration.iteration === args.iteration);
  return ok((row === undefined ? null : storedVerdict(row, tools)) ?? { kind: "interrupted" });
}

interface LoadedTurn {
  turn: Turn;
  userMessageId: string;
  inputs: FrozenTurnInputsValue;
  iterations: ReadonlyArray<TurnIterationWithResults>;
  ctx: RoutingContext;
}

/**
 * What the attempt has streamed, by the loop's ledger rule over the pushes it
 * made, and the request's head once a fence has passed: the fragment an
 * interrupt keeps.
 */
interface Streamed {
  emitted: { text: string; toolUseIds: string[] };
  head: RequestHead | null;
}

function fragmentOf(streamed: Streamed): PartialOutcome {
  const { emitted, head } = streamed;
  return {
    kind: "partial",
    emitted: { text: emitted.text, toolUseIds: [...emitted.toolUseIds] },
    ...(head !== null && { head: { ...head } }),
  };
}

/**
 * The claimed iteration. A cancellation offers the store what the attempt
 * streamed before its reason is thrown; the store keeps it only for an open
 * turn carrying an interrupt request, at the lease's generation, with the row
 * `open` under this lease, so an abandon or a server timeout writes nothing.
 */
async function runClaimed(
  deps: LlmIterationDeps,
  args: LlmIterationArgs,
  loaded: LoadedTurn,
  tools: ToolRegistry,
): Promise<IterationOutcome> {
  const streamed: Streamed = { emitted: { text: "", toolUseIds: [] }, head: null };
  try {
    return await streamClaimed(deps, args, loaded, tools, streamed);
  } catch (error) {
    if (args.signal.aborted) await keepCancelledFragment(deps, args, loaded.turn, streamed);
    throw error;
  }
}

/**
 * The fragment write after the attempt's cancellation, outside
 * `writeUnlessCancelled`. The reason is thrown whatever this write does, so a
 * write that throws is logged by its error's name.
 */
async function keepCancelledFragment(
  deps: LlmIterationDeps,
  args: LlmIterationArgs,
  turn: Turn,
  streamed: Streamed,
): Promise<void> {
  const { turnId, iteration, lease } = args;
  const turnLogger = logger.child({ turnId, conversationId: turn.conversationId, iteration });
  try {
    const kept = await deps.runInTx((tx) =>
      deps.agentStore.recordInterruptedFragment(tx, {
        turnId,
        iteration,
        lease,
        fragment: fragmentOf(streamed),
      }),
    );
    match(kept)
      .with({ kind: "transitioned" }, () =>
        turnLogger.info({ lease }, "the cancelled attempt kept its fragment for the interrupt"),
      )
      .with({ kind: P.union("stale", "turn_stale", "not_found") }, () => undefined)
      .exhaustive();
  } catch (error) {
    turnLogger.warn(
      { lease, errorName: errorName(error) },
      "the cancelled attempt's fragment write failed",
    );
  }
}

/** How a turn's requests cache, and the site their prefix checks report under. */
interface RequestClass {
  cache: "chat" | "stage";
  site: "iteration" | "stage";
}

/**
 * By the turn's source: a pipeline stage sends a prefix of its own
 * (design/prompt-caching.md → Retention).
 */
function requestClass(source: TurnBatchSource): RequestClass {
  return match(source)
    .returnType<RequestClass>()
    .with("user", "scheduled", () => ({ cache: "chat", site: "iteration" }))
    .with("pipeline", () => ({ cache: "stage", site: "stage" }))
    .exhaustive();
}

/** Build the claimed iteration's request, send it under the fence, and store what it decided. */
async function streamClaimed(
  deps: LlmIterationDeps,
  args: LlmIterationArgs,
  loaded: LoadedTurn,
  tools: ToolRegistry,
  streamed: Streamed,
): Promise<IterationOutcome> {
  const { turnId, iteration, lease, signal } = args;
  const { turn, inputs, ctx } = loaded;
  const turnLogger = logger.child({ turnId, conversationId: turn.conversationId, iteration });
  const prior = loaded.iterations.filter((row) => row.iteration.iteration < iteration);
  const replay = replayLoopControl(prior, tools);
  const transcript = await rebuildTurnView(deps, {
    conversationId: turn.conversationId,
    userMessageId: loaded.userMessageId,
    inputs,
    log: turnLogger,
  });
  for (const message of replay.messages) transcript.append(message);
  const requests = requestClass(turn.batchSource);
  checkStoredHeads(transcript, prior, {
    policy: deps.prefixViolation,
    site: requests.site,
    turnLogger,
  });
  const request = transcript.request();
  const chatParams: ChatParams = {
    model: inputs.snapshot.model,
    system: request.system,
    messages: [...request.messages],
    maxTokens: inputs.limits.maxOutputTokens,
    cache: turnCacheIntent(turn.conversationId, requests.cache),
    clearToolResults: inputs.limits.compaction.clearToolResults,
    ...(request.tools.length > 0 && { tools: [...request.tools] }),
  };

  const resolved = await resolve(deps.resolveProvider, inputs.snapshot.model);
  if (resolved.isErr()) return failed(deps, args, turn, tools, resolved.error, turnLogger);
  // Opening the stream's handles waits on the same read as each request.
  const lostBefore = settledOutcome(await ownership(deps, args, tools));
  if (lostBefore !== null) return lostBefore;
  signal.throwIfAborted();
  const stream = await deps.deliveryRouter.prepareIteration(ctx, { iteration, lease });
  if (stream.isErr()) return settledOrStale(deps, args, tools);
  const push = async (event: StreamEvent): Promise<void> => {
    signal.throwIfAborted();
    match(event)
      .with({ type: "text_delta" }, ({ text }) => {
        streamed.emitted.text += text;
      })
      .with({ type: "tool_start" }, ({ id }) => {
        streamed.emitted.toolUseIds.push(id);
      })
      .with(
        { type: P.union("thinking_delta", "tool_result", "status", "retract") },
        () => undefined,
      )
      .exhaustive();
    // A push that fails is recorded on its handle, which then gets final delivery.
    await stream.value.push(event);
  };

  const attempt = fencedAttempt(deps, args, tools, resolved.value, () => {
    streamed.head = request.head;
  });
  let sent: SentIterationOutcome;
  try {
    sent = await runLlmIteration(
      attempt.provider,
      chatParams,
      push,
      replay.control.budgets,
      turnLogger,
      { signal: attempt.signal },
    );
  } catch (error) {
    signal.throwIfAborted();
    const stopped = attempt.stopped();
    if (stopped !== null) {
      return match(stopped)
        .returnType<Promise<IterationOutcome>>()
        .with({ kind: "settled" }, async ({ outcome }) => outcome)
        .with({ kind: "interrupt" }, () => interruptedAtFence(deps, args, tools, streamed))
        .exhaustive();
    }
    if (!attempt.threw(error)) throw error;
    return failed(deps, args, turn, tools, classifyProviderFailure(error), turnLogger);
  }
  countServerMismatches(reportedTransformations(sent), requests.site);

  const decided = decide(sent, replay, request.head, tools, turnLogger);
  const written = await writeUnlessCancelled(deps.runInTx, signal, (tx) =>
    deps.agentStore.recordIterationOutcome(tx, {
      turnId,
      iteration,
      lease,
      verdict: decided.verdict,
    }),
  );
  return (
    match(written)
      .returnType<Promise<IterationOutcome>>()
      .with({ kind: "transitioned" }, async () => {
        // The notice goes before the seal, so a notice that never lands leaves
        // the iteration unsealed. A cancellation stops both, and the retry
        // returns the stored verdict without them.
        if (decided.notice !== null) {
          signal.throwIfAborted();
          const append = await deps.deliveryRouter.prepareAppend(ctx);
          signal.throwIfAborted();
          if (append.isOk()) await append.value.push({ type: "text_delta", text: decided.notice });
          turnLogger.warn(
            { event: "agent.truncated", maxTokens: inputs.limits.maxOutputTokens },
            "agent loop reply truncated at the output cap",
          );
        }
        signal.throwIfAborted();
        await stream.value.seal();
        return ok(decided.result);
      })
      .with({ kind: "stale" }, () => settledOrStale(deps, args, tools))
      .with({ kind: "turn_stale" }, async () => ok({ kind: "turn_failed" }))
      // A request that committed after the last fence: the response's text is the fragment.
      .with({ kind: "interrupt_requested" }, () => interruptedAtFence(deps, args, tools, streamed))
      .with({ kind: "not_found" }, () => {
        throw new Error(`llmIteration: iteration ${iteration} of turn ${turnId} has no row`);
      })
      .exhaustive()
  );
}

/**
 * The provider as the attempt sends through it. Each request, the stream and
 * its replay alike, waits on a fence that reads the turn `open` with no
 * interrupt request and the row this lease's; `passed` runs once it has. The
 * same fence goes to the provider as `beforeRequest`: a fallback provider
 * awaits it before each candidate, and the attempt's hook skips the first,
 * which the request's own fence has just cleared. A fence that finds the
 * iteration another's, or the request, aborts the attempt's requests and
 * keeps what it found. The fence does not reach an SDK's own retries of one
 * candidate's request.
 *
 * Every response and stream frame passes the NUL rule where it enters
 * (`response-nul.ts`), so the pushes, the stored outcome, its synthetic rows
 * and every later rebuild and head read one value; a refused one throws a
 * `ProviderProtocolError`, which the loop's Class C repair takes. What the
 * provider itself threw is recorded, outside the rule: the only errors
 * classified as a provider failure.
 */
function fencedAttempt(
  deps: LlmIterationDeps,
  args: LlmIterationArgs,
  tools: ToolRegistry,
  provider: LlmProvider,
  passed: () => void,
) {
  const lostIteration = new AbortController();
  const signal = AbortSignal.any([args.signal, lostIteration.signal]);
  const state: { stopped: Stopped | null } = { stopped: null };
  const providerErrors = new Set<unknown>();
  const fenceErrors = new Set<unknown>();
  async function fence(): Promise<void> {
    try {
      match(await ownership(deps, args, tools))
        .with({ kind: "held" }, () => undefined)
        .with({ kind: P.union("settled", "interrupt") }, (stopped) => {
          state.stopped = stopped;
          lostIteration.abort(new Error("the attempt no longer runs its iteration"));
        })
        .exhaustive();
      signal.throwIfAborted();
      passed();
    } catch (error) {
      fenceErrors.add(error);
      throw error;
    }
  }
  /** The request's options: the first candidate reuses the fence just run, each later one runs it again. */
  function requestOptions(options: ChatOptions | undefined): ChatOptions {
    let first = true;
    return {
      ...options,
      beforeRequest: async () => {
        if (first) {
          first = false;
          return;
        }
        await fence();
      },
    };
  }
  function record(error: unknown): void {
    if (!fenceErrors.has(error)) providerErrors.add(error);
  }
  /** The provider's frames, recording what opening or reading its stream throws. */
  async function* recorded(
    open: () => AsyncIterable<ChatStreamFrame>,
  ): AsyncGenerator<ChatStreamFrame> {
    try {
      yield* open();
    } catch (error) {
      record(error);
      throw error;
    }
  }
  const fenced: LlmProvider = {
    name: provider.name,
    async chat(params, options) {
      await fence();
      let response: LlmResponse;
      try {
        response = await provider.chat(params, requestOptions(options));
      } catch (error) {
        record(error);
        throw error;
      }
      return admitted(responseWithoutNul(response));
    },
    async *chatStream(params, options) {
      await fence();
      const open = () => provider.chatStream(params, requestOptions(options));
      for await (const frame of recorded(open)) {
        yield admitted(frameWithoutNul(frame));
      }
    },
    countTokens: (params) => provider.countTokens(params),
    attachmentLimits: (contextWindow) => provider.attachmentLimits(contextWindow),
  };
  return {
    provider: fenced,
    signal,
    stopped: () => state.stopped,
    threw: (error: unknown) => providerErrors.has(error),
  };
}

/**
 * A value that passed the NUL rule; a refused one is thrown as the malformed
 * response it is, through the provider's only failure channel, naming the
 * field's kind and nothing it held.
 */
function admitted<T>(passed: Result<T, NulRefusal>): T {
  return passed.match(
    (value) => value,
    ({ field }) => {
      throw new ProviderProtocolError(`the response holds a NUL in a ${field}`, undefined);
    },
  );
}

/** The turn's provider; a route refused for its configuration is `auth`. */
async function resolve(
  resolveProvider: LlmProviderResolver,
  model: string,
): Promise<Result<LlmProvider, { kind: ProviderFailureKind; status: number | null }>> {
  try {
    return ok((await resolveProvider(model)).provider);
  } catch (error) {
    if (error instanceof ProviderConfigError) return err(classifyProviderFailure(error));
    throw error;
  }
}

/**
 * The row still this attempt's; what the rows hold instead; or `interrupt`:
 * the row is this attempt's and the turn carries an interrupt request.
 */
type Ownership =
  { kind: "held" } | { kind: "settled"; outcome: IterationOutcome } | { kind: "interrupt" };

/** Why a fence stopped the attempt. */
type Stopped = Exclude<Ownership, { kind: "held" }>;

/**
 * What the rows hold for the attempt: `turn_failed` for a turn no longer
 * `open`, `stale` for a turn resumed past the lease's generation, the stored
 * verdict for an iteration past `open`, `stale` for one a larger lease holds,
 * and, while the row is `open` under this lease, `interrupt` for a turn
 * carrying an interrupt request and `held` otherwise.
 */
async function ownership(
  deps: LlmIterationDeps,
  args: LlmIterationArgs,
  tools: ToolRegistry,
): Promise<Ownership> {
  const settledAs = (outcome: IterationOutcome): Ownership => ({ kind: "settled", outcome });
  return deps.runInTx(async (tx) => {
    const turn = await deps.agentStore.getTurn(tx, args.turnId);
    if (turn === undefined || !turnRuns(turn.status)) return settledAs(ok({ kind: "turn_failed" }));
    if (leaseGeneration(args.lease) < turn.pauses) return settledAs(err({ kind: "stale" }));
    const rows = await deps.agentStore.listTurnIterations(tx, args.turnId);
    const row = rows.find((stored) => stored.iteration.iteration === args.iteration);
    if (row === undefined) return settledAs(err({ kind: "stale" }));
    return match(row.iteration)
      .returnType<Ownership>()
      .with({ status: "open" }, ({ lease }): Ownership => {
        if (lease !== args.lease) return settledAs(err({ kind: "stale" }));
        return turn.interruptWakeId === null ? { kind: "held" } : { kind: "interrupt" };
      })
      .with(
        { status: P.union("awaiting_tools", "completed", "degraded", "interrupted", "failed") },
        () => settledAs(ok(verdictOf(row, tools))),
      )
      .exhaustive();
  });
}

async function settledOrStale(
  deps: LlmIterationDeps,
  args: LlmIterationArgs,
  tools: ToolRegistry,
): Promise<IterationOutcome> {
  return settledOutcome(await ownership(deps, args, tools)) ?? err({ kind: "stale" });
}

/**
 * What the attempt returns instead of sending a request; null while it holds
 * its row. An interrupt found before anything was sent returns `interrupted`
 * and writes nothing: `interruptTurn` closes the `open` row.
 */
function settledOutcome(held: Ownership): IterationOutcome | null {
  return match(held)
    .returnType<IterationOutcome | null>()
    .with({ kind: "held" }, () => null)
    .with({ kind: "settled" }, ({ outcome }) => outcome)
    .with({ kind: "interrupt" }, () => ok({ kind: "interrupted" }))
    .exhaustive();
}

/**
 * A fence that found the request: store what the attempt streamed as the
 * iteration's fragment, under the lease and refused once the attempt has seen
 * its cancellation, and return `interrupted`; a write the rows refuse returns
 * what they hold.
 */
async function interruptedAtFence(
  deps: LlmIterationDeps,
  args: LlmIterationArgs,
  tools: ToolRegistry,
  streamed: Streamed,
): Promise<IterationOutcome> {
  const { turnId, iteration, lease } = args;
  const kept = await writeUnlessCancelled(deps.runInTx, args.signal, (tx) =>
    deps.agentStore.recordInterruptedFragment(tx, {
      turnId,
      iteration,
      lease,
      fragment: fragmentOf(streamed),
    }),
  );
  return match(kept)
    .returnType<Promise<IterationOutcome>>()
    .with({ kind: "transitioned" }, async () => ok({ kind: "interrupted" }))
    .with({ kind: P.union("stale", "turn_stale") }, () => settledOrStale(deps, args, tools))
    .with({ kind: "not_found" }, () => {
      throw new Error(`llmIteration: iteration ${iteration} of turn ${turnId} has no row`);
    })
    .exhaustive();
}

/**
 * A provider failure as the attempt returns it, while this lease holds the
 * iteration of an open turn; otherwise what the rows hold. A 400 or 413 on
 * the turn's first iteration marks the originals its rows carried rejected,
 * in the transaction that finds the lease holding and refused once the
 * attempt has seen its cancellation, so the next turn sends their
 * placeholders (design/transport/attachments.md → Rejected attachments).
 */
async function failed(
  deps: LlmIterationDeps,
  args: LlmIterationArgs,
  turn: Turn,
  tools: ToolRegistry,
  failure: { kind: ProviderFailureKind; status: number | null },
  turnLogger: Logger,
): Promise<IterationOutcome> {
  const { turnId, iteration, lease } = args;
  const rejection =
    failure.status === null
      ? null
      : rejectionOf({ status: failure.status, step: llmIterStepId(iteration) });
  const marked = await writeUnlessCancelled(deps.runInTx, args.signal, async (tx) => {
    const held = await deps.agentStore.holdIteration(tx, { turnId, iteration, lease });
    return match(held)
      .returnType<Promise<number | null>>()
      .with({ kind: "stale" }, { kind: "turn_stale" }, { kind: "not_found" }, async () => null)
      .with({ kind: "held" }, async () =>
        rejection === null
          ? 0
          : markTurnOriginals(tx, deps, {
              conversationId: turn.conversationId,
              executionKey: turn.executionKey,
              rejection,
            }),
      )
      .exhaustive();
  });
  if (marked === null) return settledOrStale(deps, args, tools);
  turnLogger.warn({ kind: failure.kind, status: failure.status }, "the turn's iteration failed");
  if (marked > 0) {
    turnLogger.info({ rejection, marked }, "the provider refused the turn's attachments");
  }
  return err({ kind: failure.kind });
}

/**
 * The in-turn head check over rows: each stored iteration's request head
 * against the rebuilt transcript. Under `throw` a difference throws
 * {@link PrefixViolationError}; under `reopen` it is logged, and the turn's
 * persist counts it.
 */
function checkStoredHeads(
  transcript: Pick<Transcript, "base" | "messages">,
  prior: ReadonlyArray<TurnIterationWithResults>,
  check: { policy: PrefixViolationPolicy; site: RequestClass["site"]; turnLogger: Logger },
): void {
  const { policy, site, turnLogger } = check;
  const heads = prior.map(({ iteration }) =>
    match(iteration)
      .returnType<RequestHead>()
      .with({ status: P.union("completed", "awaiting_tools") }, ({ outcome }) => outcome.head)
      .with({ status: "degraded", outcome: { kind: "drained" } }, ({ outcome }) => outcome.head)
      .with(
        { status: P.union("open", "interrupted", "failed") },
        { status: "degraded", outcome: { kind: "partial" } },
        ({ iteration: n }) => {
          throw new Error(`llmIteration: stored iteration ${n} has no drained outcome`);
        },
      )
      .exhaustive(),
  );
  const diverged = firstDivergingIteration(transcript.base, transcript.messages, heads);
  if (diverged === null) return;
  match(policy)
    .with("reopen", () =>
      turnLogger.warn(
        { site, diverged },
        "the rebuilt transcript lacks a stored iteration's request head",
      ),
    )
    .with("throw", () => {
      throw new PrefixViolationError(
        `iteration ${diverged}'s request, rebuilt from rows, no longer has the head it stored`,
      );
    })
    .exhaustive();
}

type DrainedOutcome = Extract<TurnIterationOutcomeValue, { kind: "drained" }>;

/** What the attempt stores, what it returns, and the truncation notice it appends before the seal. */
interface Decided {
  verdict: IterationVerdict;
  result: LlmIterationVerdict;
  notice: string | null;
}

/** The loop's decision on a sent request, as the row it stores and the verdict it returns. */
function decide(
  sent: SentIterationOutcome,
  replay: LoopReplay,
  head: RequestHead,
  tools: ToolRegistry,
  turnLogger: Logger,
): Decided {
  return match(sent)
    .returnType<Decided>()
    .with({ kind: "degrade" }, ({ subtype, emitted }) => {
      const reason = classifierSubtype(subtype);
      return {
        verdict: {
          status: "degraded",
          reason,
          outcome: { kind: "partial", emitted, head: { ...head } },
        },
        result: { kind: "degrade", reason },
        notice: null,
      };
    })
    .with({ kind: "drained" }, (drained) => {
      const content = canonicalizeToolInputs(drained.content);
      const transformations = drained.transformations ?? [];
      const decision = decideIteration(
        replay.control,
        {
          head,
          transformations,
          emitted: drained.emitted,
          content,
          stopReason: drained.stopReason,
          repaired: drained.repaired,
        },
        replay.messages,
        tools,
      );
      const { postStream, verdict } = decision;
      match(postStream)
        .with({ kind: "repair" }, ({ subtype, instructions }) =>
          turnLogger.warn(
            { event: "agent.repair", subtype, instructions: { kind: instructions.kind } },
            "agent loop class C repair (post-stream)",
          ),
        )
        .with({ kind: P.union("ok", "degrade", "truncated") }, () => undefined)
        .exhaustive();
      const outcome = (syntheticMessages: DrainedOutcome["syntheticMessages"]): DrainedOutcome => ({
        kind: "drained",
        content,
        stopReason: drained.stopReason,
        model: drained.model,
        usage: drained.usage,
        repaired: drained.repaired,
        emitted: drained.emitted,
        head: { ...head },
        ...(transformations.length > 0 && { transformations }),
        verdict: postStream,
        syntheticMessages,
      });
      return match(verdict)
        .returnType<Decided>()
        .with({ kind: "tools" }, ({ intercepted, nudges }) => {
          for (const { tool: _tool, ...nudge } of nudges) {
            turnLogger.warn(
              { event: "agent.repair", subtype: "volume_cluster", ...nudge },
              "agent loop class D volume-cluster intercept",
            );
          }
          const toolUses = content.filter((block) => block.type === "tool_use");
          const answered = capCalls(intercepted, toolUses.length);
          const skipped = new Set(answered.map((call) => call.position));
          return {
            verdict: { status: "awaiting_tools", outcome: outcome([]), intercepted: answered },
            result: {
              kind: "tools",
              calls: toolUses.flatMap((block, position) =>
                skipped.has(position) ? [] : [callOf(position, block.name, tools)],
              ),
            },
            notice: null,
          };
        })
        .with({ kind: "continue" }, ({ continuation }) => ({
          verdict: { status: "completed", outcome: outcome([continuation]) },
          result: { kind: "continue" },
          notice: null,
        }))
        .with({ kind: "final" }, () => ({
          verdict: { status: "completed", outcome: outcome([]) },
          result: { kind: "final" },
          notice: null,
        }))
        .with({ kind: "truncated" }, ({ notice }) => ({
          verdict: { status: "completed", outcome: outcome([]) },
          result: { kind: "truncated" },
          notice,
        }))
        .with({ kind: "degrade" }, ({ reason, subtype }) => {
          turnLogger.warn(
            { event: "agent.degrade", reason, subtype },
            "agent loop degraded (post-stream)",
          );
          const degraded = classifierSubtype(subtype);
          return {
            verdict: {
              status: "degraded",
              reason: degraded,
              outcome: { kind: "partial", emitted: drained.emitted, head: { ...head } },
            },
            result: { kind: "degrade", reason: degraded },
            notice: null,
          };
        })
        .exhaustive();
    })
    .exhaustive();
}

/** The positions answered without running: the loop's intercepts, and `call_cap` from the cap on. */
function capCalls(
  intercepted: ReadonlyArray<InterceptedCall>,
  calls: number,
): ReadonlyArray<InterceptedToolCall> {
  const kept = intercepted
    .filter((call) => call.position < MAX_CALLS_PER_ITERATION)
    .map(({ position, reason, content }) => ({ position, reason, content }));
  const capped = Array.from(
    { length: Math.max(0, calls - MAX_CALLS_PER_ITERATION) },
    (_, i): InterceptedToolCall => ({
      position: MAX_CALLS_PER_ITERATION + i,
      reason: "call_cap",
      content: CALL_CAP_RESULT,
    }),
  );
  return [...kept, ...capped];
}

/**
 * The call at `position` as the workflow runs it. Every position the plan
 * holds names a tool of the frozen table (the loop answers an unknown one
 * without running it); a name it lacks plans as `once`, the class that never
 * runs a handler twice.
 */
function callOf(position: number, name: string, tools: ToolRegistry): IterationCall {
  const spec = tools.get(name);
  return { position, parallelSafe: spec?.parallelSafe === true, retry: spec?.retry ?? "once" };
}

/** A degrade the stream and post-stream classifiers name; Class D's come from `completeIteration`. */
function classifierSubtype(
  subtype: DegradeSubtype,
): Exclude<DegradeSubtype, "stuck_loop" | "stuck_loop_cumulative"> {
  return match(subtype)
    .returnType<Exclude<DegradeSubtype, "stuck_loop" | "stuck_loop_cumulative">>()
    .with(
      "empty_end_turn",
      "stream_truncation",
      "refusal",
      "context_overflow",
      "max_tokens",
      (s) => s,
    )
    .with("stuck_loop", "stuck_loop_cumulative", (s) => {
      throw new Error(`a classifier degraded with Class D's ${s}`);
    })
    .exhaustive();
}

/** The verdict a stored row stands for, which a retry or a late attempt returns; null while it is `open`. */
function storedVerdict(
  row: TurnIterationWithResults,
  tools: ToolRegistry,
): LlmIterationVerdict | null {
  return match(row.iteration)
    .returnType<LlmIterationVerdict | null>()
    .with({ status: "open" }, () => null)
    .with(
      { status: P.union("awaiting_tools", "completed", "degraded", "interrupted", "failed") },
      () => verdictOf(row, tools),
    )
    .exhaustive();
}

/**
 * The verdict an iteration's row past `open` stands for. An iteration that
 * awaits its calls returns them; one whose tool round closed returns
 * `continue`, since its calls have run.
 */
function verdictOf(row: TurnIterationWithResults, tools: ToolRegistry): LlmIterationVerdict {
  return match(row.iteration)
    .returnType<LlmIterationVerdict>()
    .with({ status: "awaiting_tools" }, ({ outcome }) => {
      const answered = new Set(
        row.toolResults.filter((r) => r.status === "synthetic").map((r) => r.position),
      );
      return {
        kind: "tools",
        calls: outcome.content
          .filter((block) => block.type === "tool_use")
          .flatMap((block, position) =>
            answered.has(position) ? [] : [callOf(position, block.name, tools)],
          ),
      };
    })
    .with({ status: "completed" }, ({ outcome }) => {
      if (outcome.content.some((block) => block.type === "tool_use")) return { kind: "continue" };
      return match(outcome.verdict)
        .returnType<LlmIterationVerdict>()
        .with({ kind: "repair", instructions: { kind: "continuation_prompt" } }, () => ({
          kind: "continue",
        }))
        .with({ kind: "truncated" }, () => ({ kind: "truncated" }))
        .with(
          { kind: "ok" },
          { kind: "repair", instructions: { kind: "tool_args_cut_off" } },
          () => ({ kind: "final" }),
        )
        .with(
          { kind: "degrade" },
          { kind: "repair", instructions: { kind: "stream_replay" } },
          (v) => {
            throw new Error(
              `iteration ${row.iteration.iteration} is stored with a ${v.kind} verdict`,
            );
          },
        )
        .exhaustive();
    })
    .with({ status: "degraded" }, ({ degradeReason }) => ({
      kind: "degrade",
      reason: degradeReason,
    }))
    .with({ status: "interrupted" }, () => ({ kind: "interrupted" }))
    .with({ status: "failed" }, () => ({ kind: "turn_failed" }))
    .with({ status: "open" }, () => {
      throw new Error(`iteration ${row.iteration.iteration} has no stored outcome`);
    })
    .exhaustive();
}
