import { ok, type Result } from "neverthrow";
import type { Logger } from "pino";
import { match, P } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import type { ToolUseBlock } from "../../llm/types.js";
import { logger } from "../../logger.js";
import { textWithoutNul } from "../../util/without-nul.js";
import { buildLiveToolCatalog, type LiveToolCatalogDeps } from "../live-tool-catalog.js";
import { toolCallKey } from "../loop.js";
import type { AgentStore } from "../store/index.js";
import type { ToolCallTransition, TurnToolResult } from "../store/turn-iterations.js";
import { coercedWithoutNul } from "../tool-input-coercion.js";
import { NO_PROFILE_TOOLS } from "../tool-matchers.js";
import { reject, runsInSettle, type ToolOutcome, type ToolSpec } from "../tools.js";
import { errorName } from "../turn/send-turn-control.js";
import { authorize, refusalMessage, type ToolVerdict, turnAuthorityOf } from "../turn-authority.js";
import {
  buildTurnService,
  type FeatureServicesFor,
  type RetainWriter,
  type TurnServiceDeps,
} from "../turn-service.js";
import { bindFrozenTools } from "../turn-tools.js";
import { cancellable, turnRuns, writeUnlessCancelled } from "./attempt-guards.js";

export interface ToolCallDeps extends TurnServiceDeps, LiveToolCatalogDeps {
  agentStore: AgentStore;
  /** The services other features give the turn's tools. */
  featureServices: FeatureServicesFor;
}

export interface ToolCallArgs {
  turnId: string;
  iteration: number;
  /** The call's index among the iteration's `tool_use` blocks. */
  position: number;
  /** `10 × generation + attempt` (design/turn-workflow.md → Units). */
  lease: number;
  /**
   * The activity's cancellation, handed to the handler: the attempt writes
   * nothing once it has seen it and throws only its reason. One that lands
   * while the settle commits leaves the call settled.
   */
  signal: AbortSignal;
}

/**
 * How the call settled: the handler's content (`ok`), its rejection, or its
 * throw (`error`); `stale` when the turn or the iteration moved on without
 * this attempt's result, or another attempt holds the call.
 */
export type ToolCallVerdict =
  { kind: "ok" } | { kind: "rejected" } | { kind: "error" } | { kind: "stale" };

/**
 * One tool call of an `awaiting_tools` iteration from its rows
 * (design/turn-workflow.md → Tools under activities): a settled call returns
 * how it settled; otherwise the attempt claims the `started` row under its
 * lease, binds the live handler to the frozen table, runs it outside any
 * transaction with the call's idempotency key, and settles the row under the
 * lease. A `started` row a smaller lease holds runs again with the same key.
 *
 * A call the turn's authority refuses (design/agents.md → Turn Authority)
 * settles `rejected` with its `reason` after the fence, its handler unrun.
 *
 * The claim, a fence just before the handler and the settle each read the
 * turn `open`; a handler past its fence completes, and its settle then reads
 * `stale` and writes nothing. Anything the attempt throws after its
 * cancellation is the signal's reason. A NUL in the handler's coerced input,
 * and in its text, becomes U+FFFD.
 *
 * An `in_settle` tool's `Service` holds its staged retains, and the settle
 * transaction writes them after its guarded UPDATE when the handler returned
 * content: they commit with an `ok` result, and a rejected or thrown call, or
 * a stale or failed settle, writes none.
 */
export function toolCall(deps: ToolCallDeps, args: ToolCallArgs): Promise<ToolCallVerdict> {
  return cancellable(args.signal, () => runToolCall(deps, args));
}

async function runToolCall(deps: ToolCallDeps, args: ToolCallArgs): Promise<ToolCallVerdict> {
  const { turnId, iteration, position, lease, signal } = args;
  signal.throwIfAborted();
  const loaded = await deps.runInTx(async (tx) => {
    const turn = await deps.agentStore.getTurn(tx, turnId);
    if (turn === undefined) throw new Error(`toolCall: no turn ${turnId}`);
    if (!turnRuns(turn.status)) return null;
    const inputs = await deps.agentStore.getTurnInputs(tx, turnId);
    if (inputs === undefined) throw new Error(`toolCall: turn ${turnId} is not prepared`);
    const conversation = await deps.agentStore.getConversation(tx, turn.conversationId);
    if (conversation === undefined) throw new Error(`no conversation ${turn.conversationId}`);
    return {
      turn,
      inputs,
      userId: conversation.userId,
      /** The conversation was switched to another profile since the turn froze its own. */
      left: conversation.profileId !== inputs.snapshot.profileId,
      profile: await deps.agentStore.getProfile(tx, inputs.snapshot.profileId),
      stored: await deps.agentStore.getTurnIteration(tx, turnId, iteration),
    };
  });
  if (loaded === null) return { kind: "stale" };
  const block = callOf(loaded.stored, iteration, position);
  if (block === null) return { kind: "stale" };

  const claim = await writeUnlessCancelled(deps.runInTx, signal, (tx) =>
    deps.agentStore.startToolCall(tx, { turnId, iteration, position, lease }),
  );
  const missed = match(claim)
    .returnType<ToolCallVerdict | null>()
    .with({ kind: "transitioned" }, () => null)
    .with({ kind: P.union("stale", "iteration_stale", "turn_stale", "not_found") }, (miss) =>
      answerOf(miss, args),
    )
    .exhaustive();
  if (missed !== null) return missed;

  const { turn, inputs, profile, left } = loaded;
  const { profileId, model } = inputs.snapshot;
  const live = await buildLiveToolCatalog(deps, {
    userId: loaded.userId,
    profileId,
    coreMemoryScope: inputs.coreMemoryScope,
    // A result would land in the other profile's conversation.
    profile: profile === undefined || (left && profile.private) ? NO_PROFILE_TOOLS : profile,
  });
  const turnTools = bindFrozenTools(inputs.toolTable, live);
  // Written before the inputs the turn's first iteration ran on.
  if (turn.userMessageId === null) throw new Error(`toolCall: turn ${turnId} has no user row`);
  const spec = turnTools.get(block.name);
  // `llmIteration` answers a call to a tool the frozen table lacks without running it.
  if (spec === undefined) throw new Error(`toolCall: position ${position} names no frozen tool`);
  const held: Array<(tx: Transaction) => Promise<void>> = [];
  const holdForSettle: RetainWriter = async (write) => {
    held.push(write);
  };
  const scope = { conversationId: turn.conversationId, userId: loaded.userId, profile };
  const service = await buildTurnService(deps, {
    ...scope,
    coreMemoryScope: inputs.coreMemoryScope,
    userMessageId: turn.userMessageId,
    features: (access) =>
      deps.featureServices({
        ...scope,
        ...access,
        profileId,
        batchSource: turn.batchSource,
        model,
        tools: turnTools,
        liveTools: live,
      }),
    retainWriter: runsInSettle(spec.retry) ? holdForSettle : deps.runInTx,
  });
  const turnKey = turn.inboundIds[0];
  if (turnKey === undefined) throw new Error(`toolCall: turn ${turnId} admitted no inbound`);
  const idempotencyKey = toolCallKey(turnKey, { iteration, position }, spec, block);

  // The fence: the turn still open and the call still this lease's, just before the handler.
  const fenced = await deps.runInTx(async (tx) => {
    const current = await deps.agentStore.getTurn(tx, turnId);
    if (current === undefined || !turnRuns(current.status)) return { kind: "stale" } as const;
    const rows = await deps.agentStore.listTurnIterations(tx, turnId);
    const held = rows
      .find((row) => row.iteration.iteration === iteration)
      ?.toolResults.find((row) => row.position === position);
    return match(held)
      .returnType<ToolCallVerdict | null>()
      .with({ status: "started" }, (started) =>
        started.lease === lease ? null : settledAs(started),
      )
      .with({ status: P.union("settled", "synthetic") }, P.nullish, settledAs)
      .exhaustive();
  });
  if (fenced !== null) return fenced;
  signal.throwIfAborted();

  const turnLogger = logger.child({
    turnId,
    conversationId: turn.conversationId,
    iteration,
    position,
  });
  const verdict = authorize(turnAuthorityOf(turn), spec);
  const settled = await match(verdict)
    .returnType<Promise<HandlerOutcome>>()
    .with({ kind: "refused" }, async (refusal) => ({
      kind: "rejected",
      message: refusalMessage(spec.name, refusal),
      reason: refusal.reason,
    }))
    .with({ kind: "allowed" }, () =>
      runHandler(
        () =>
          handlerInput(spec, block.input).match(
            (input) =>
              // The provider's `input` is unknown JSON; the tool's own schema validates it, as in the loop.
              spec.handler(input as Record<string, unknown>, service, {
                idempotencyKey,
                signal,
                turnId,
                conversationId: turn.conversationId,
                attempt: { iteration, position, lease },
              }),
            async () => reject(NUL_IN_KEY_REJECTION),
          ),
        signal,
        turnLogger,
      ),
    )
    .exhaustive();
  // A cancelled call's outcome is never recorded; the retry runs it again with the same key.
  const written = await writeUnlessCancelled(deps.runInTx, signal, async (tx) => {
    const transition = await deps.agentStore.settleToolCall(tx, {
      turnId,
      iteration,
      position,
      lease,
      outcome: settled,
    });
    await match(transition)
      .with({ kind: "transitioned" }, () => writeHeld(tx, settled, held))
      .with(
        { kind: P.union("stale", "iteration_stale", "turn_stale", "not_found") },
        async () => {},
      )
      .exhaustive();
    return transition;
  });
  return match(written)
    .returnType<ToolCallVerdict>()
    .with({ kind: "transitioned" }, () => {
      logRefusal(verdict, turnLogger);
      return { kind: settled.kind };
    })
    .with({ kind: P.union("stale", "iteration_stale", "turn_stale", "not_found") }, (miss) =>
      answerOf(miss, args),
    )
    .exhaustive();
}

/**
 * An `in_settle` call's held writes, in the order its handler made them, when
 * the handler returned content; a rejected or thrown call writes none, so the
 * model's retry of it stages once.
 */
async function writeHeld(
  tx: Transaction,
  settled: HandlerOutcome,
  held: ReadonlyArray<(tx: Transaction) => Promise<void>>,
): Promise<void> {
  await match(settled)
    .with({ kind: "ok" }, async () => {
      for (const write of held) await write(tx);
    })
    .with({ kind: P.union("rejected", "error") }, async () => {})
    .exhaustive();
}

/** What the model reads for a call whose coerced arguments hold a NUL in an object key. */
const NUL_IN_KEY_REJECTION =
  "the call's arguments have a key holding a NUL character, so it did not run";

/**
 * The input the handler runs on (design/turn-workflow.md → The NUL rule). A
 * stored input holds no NUL, but a handler that coerces its input (a
 * `defineTool` tool, which also normalizes it) can parse one out of a string
 * an escaped `\u0000` double-encoded: such a handler gets its coerced input
 * with every NUL in a string value replaced, every attempt alike, since each
 * reads the same stored input. A handler that takes its input as stored gets
 * it unchanged. `nul_in_key` refuses the call.
 */
function handlerInput(spec: ToolSpec, stored: unknown): Result<unknown, { kind: "nul_in_key" }> {
  return spec.normalizeInput === undefined
    ? ok(stored)
    : coercedWithoutNul(stored, spec.inputSchema);
}

/** Logs a settled refusal by the turn's source, without the tool's name. */
function logRefusal(verdict: ToolVerdict, turnLogger: Logger): void {
  match(verdict)
    .with({ kind: "refused" }, ({ reason, source }) =>
      turnLogger.info({ event: "agent.tool_refused", reason, source }, "tool call refused"),
    )
    .with({ kind: "allowed" }, () => {})
    .exhaustive();
}

type HandlerOutcome =
  | { kind: "ok"; content: string }
  | {
      kind: "rejected";
      message: string;
      reason?: Extract<ToolVerdict, { kind: "refused" }>["reason"];
    }
  | { kind: "error"; message: string };

/**
 * The handler's outcome as the row stores it. A throw is a bug in the
 * handler, which the model reads as an error result, unless the call was
 * cancelled: a cancelled call throws only the signal's reason, never what
 * the handler threw.
 */
async function runHandler(
  handler: () => Promise<ToolOutcome>,
  signal: AbortSignal,
  turnLogger: Logger,
): Promise<HandlerOutcome> {
  try {
    return (await handler()).match<HandlerOutcome>(
      (content) => ({ kind: "ok", content: textWithoutNul(content) }),
      (rejection) => ({ kind: "rejected", message: textWithoutNul(rejection.message) }),
    );
  } catch (error) {
    signal.throwIfAborted();
    turnLogger.error({ errorClass: errorName(error) }, "tool handler threw");
    return {
      kind: "error",
      message: textWithoutNul(error instanceof Error ? error.message : String(error)),
    };
  }
}

/** The `tool_use` block at `position` of an `awaiting_tools` iteration; null once it is closed. */
function callOf(
  stored: Awaited<ReturnType<AgentStore["getTurnIteration"]>>,
  iteration: number,
  position: number,
): ToolUseBlock | null {
  if (stored === undefined) throw new Error(`toolCall: no iteration ${iteration}`);
  const outcome = match(stored)
    .with({ status: "awaiting_tools" }, (awaiting) => awaiting.outcome)
    .with({ status: P.union("open", "completed", "degraded", "interrupted", "failed") }, () => null)
    .exhaustive();
  if (outcome === null) return null;
  const call = outcome.content.filter((b) => b.type === "tool_use")[position];
  if (call === undefined)
    throw new Error(`toolCall: iteration ${iteration} has no call ${position}`);
  return call;
}

/** How a row another writer holds settled, as this attempt returns it. */
function settledAs(row: TurnToolResult | undefined): ToolCallVerdict {
  return match(row)
    .returnType<ToolCallVerdict>()
    .with(
      { status: "settled", outcome: { kind: P.union("ok", "rejected", "error") } },
      ({ outcome }) => ({
        kind: outcome.kind,
      }),
    )
    .with(
      { status: "settled", outcome: { kind: "unknown" } },
      { status: P.union("started", "synthetic") },
      P.nullish,
      () => ({ kind: "stale" }),
    )
    .exhaustive();
}

/** A claim or settle that missed: what the row holds, else `stale`. */
function answerOf(
  transition: Exclude<ToolCallTransition, { kind: "transitioned" }>,
  args: Pick<ToolCallArgs, "turnId" | "iteration" | "position">,
): ToolCallVerdict {
  return match(transition)
    .returnType<ToolCallVerdict>()
    .with({ kind: "stale" }, ({ toolResult }) => settledAs(toolResult))
    .with({ kind: P.union("iteration_stale", "turn_stale") }, () => ({ kind: "stale" }))
    .with({ kind: "not_found" }, () => {
      throw new Error(
        `toolCall: no row for call ${args.position} of iteration ${args.iteration} of turn ${args.turnId}`,
      );
    })
    .exhaustive();
}
