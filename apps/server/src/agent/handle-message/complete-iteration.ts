import type { Logger } from "pino";
import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { StreamEvent, ToolResultBlock } from "../../llm/types.js";
import { logger } from "../../logger.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import {
  closeIteration,
  type LoopClose,
  type ReplayedToolResult,
  replayLoopControl,
  toolResultBlock,
} from "../loop/control.js";
import type { AgentStore } from "../store/index.js";
import type {
  IterationClose,
  IterationTransition,
  TurnIteration,
  TurnIterationWithResults,
} from "../store/turn-iterations.js";
import { ToolRegistry } from "../tools.js";
import { bindFrozenTools } from "../turn-tools.js";
import { turnStreamContext } from "./turn-stream-context.js";

export interface CompleteIterationDeps {
  runInTx: Transactor;
  agentStore: AgentStore;
  deliveryRouter: Pick<DeliveryRouter, "prepareAppend">;
}

export interface CompleteIterationArgs {
  turnId: string;
  iteration: number;
  /** The positions whose `toolCall` ran out of attempts. */
  lost: ReadonlyArray<number>;
  /** `10 × generation + attempt` (design/turn-workflow.md → Units). */
  lease: number;
}

/** After an iteration's calls: go on to the next, end on Class D's degraded reply, or stop. */
export type CompleteIterationVerdict =
  | { kind: "continue" }
  | { kind: "degrade"; reason: "stuck_loop" | "stuck_loop_cumulative" }
  | { kind: "turn_failed" };

/**
 * What the model reads for a call whose handler never ran: an iteration
 * closed before its `toolCall` started it.
 */
const NOT_STARTED_TOOL_RESULT =
  "Error: the call did not run, so it had no effect. Make it again if it is still needed.";

/**
 * Close an `awaiting_tools` iteration once its calls have run
 * (design/turn-workflow.md → Activities → `completeIteration`): a call left
 * `started` reads `unknown`, a position with no row `not_started`; the
 * iteration's `tool_result` cards are appended to the stream; Class D runs
 * over the iteration with the control state replayed from iterations
 * `1..n-1`; and one guarded transition writes the close with the results.
 *
 * The close is decided from the rows the transition's own transaction reads,
 * so a call that settles meanwhile is either in its decision or raises the
 * `40001` that retries it. A retry after the commit returns what the row
 * holds and pushes nothing; one before it appends the cards again.
 *
 * @public `turnWorkflow`'s `completeIteration` activity, build step 5.
 */
export async function completeIteration(
  deps: CompleteIterationDeps,
  args: CompleteIterationArgs,
): Promise<CompleteIterationVerdict> {
  const { turnId, iteration, lease } = args;
  const read = await deps.runInTx(async (tx) => {
    const turn = await deps.agentStore.getTurn(tx, turnId);
    if (turn === undefined) throw new Error(`completeIteration: no turn ${turnId}`);
    if (turn.status !== "open") return null;
    const inputs = await deps.agentStore.getTurnInputs(tx, turnId);
    if (inputs === undefined) throw new Error(`completeIteration: turn ${turnId} is not prepared`);
    return {
      conversationId: turn.conversationId,
      toolTable: inputs.toolTable,
      iterations: await deps.agentStore.listTurnIterations(tx, turnId),
      ctx: await turnStreamContext(tx, deps.agentStore, turn, inputs.snapshot.profileId),
    };
  });
  if (read === null) return { kind: "turn_failed" };
  const tools = bindFrozenTools(read.toolTable, new ToolRegistry());
  const current = rowAt(read.iterations, iteration);
  const stored = closedVerdict(current.iteration);
  if (stored !== null) return stored;
  const turnLogger = logger.child({ turnId, conversationId: read.conversationId, iteration });

  const unsettled = current.toolResults
    .filter((row) => row.status === "started")
    .map((row) => row.position);
  const withoutRow = missingPositions(current);
  const unreported = [...unsettled, ...withoutRow].filter((p) => !args.lost.includes(p));
  if (unreported.length > 0) {
    turnLogger.warn(
      { positions: unreported },
      "positions not reported lost close without a result",
    );
  }

  const append = await deps.deliveryRouter.prepareAppend(read.ctx);
  if (append.isOk()) {
    for (const event of resultCards(current)) await append.value.push(event);
  }

  const closed = await deps.runInTx(async (tx) => {
    const iterations = await deps.agentStore.listTurnIterations(tx, turnId);
    const found = rowAt(iterations, iteration).iteration;
    // Another attempt or the turn's failure closed it after the first read.
    const answer = closedVerdict(found);
    if (answer !== null) return { kind: "read", answer } as const;
    const decided = decideClose(iterations, iteration, tools);
    const written = await deps.agentStore.completeIteration(tx, {
      turnId,
      iteration,
      lease,
      close: decided.close,
      notStartedContent: NOT_STARTED_TOOL_RESULT,
    });
    return { kind: "written", trip: decided.trip, written } as const;
  });
  return match(closed)
    .returnType<CompleteIterationVerdict>()
    .with({ kind: "read" }, ({ answer }) => answer)
    .with({ kind: "written" }, ({ trip, written }) => closeAnswer(trip, written, args, turnLogger))
    .exhaustive();
}

/** The close's verdict, once its transition ran. */
function closeAnswer(
  trip: LoopClose,
  written: IterationTransition,
  args: CompleteIterationArgs,
  turnLogger: Logger,
): CompleteIterationVerdict {
  const { turnId, iteration } = args;
  return match(written)
    .returnType<CompleteIterationVerdict>()
    .with({ kind: "transitioned" }, () =>
      match(trip)
        .returnType<CompleteIterationVerdict>()
        .with({ kind: "continue" }, () => ({ kind: "continue" }))
        .with({ kind: "degrade" }, ({ subtype, consecutiveCount, cumulativeCount }) => {
          turnLogger.warn(
            {
              event: "agent.degrade",
              reason: "stuck_loop",
              subtype,
              consecutiveCount,
              cumulativeCount,
            },
            "agent loop degraded (loop pathology)",
          );
          return { kind: "degrade", reason: subtype };
        })
        .exhaustive(),
    )
    .with({ kind: "stale" }, ({ iteration: found }) => storedAnswer(found, iteration))
    .with({ kind: "turn_stale" }, () => ({ kind: "turn_failed" }))
    .with({ kind: "not_found" }, () => {
      throw new Error(`completeIteration: iteration ${iteration} of turn ${turnId} has no row`);
    })
    .exhaustive();
}

/** What a row another writer closed holds; it can't still await its calls. */
function storedAnswer(found: TurnIteration, iteration: number): CompleteIterationVerdict {
  const answer = closedVerdict(found);
  if (answer === null) throw new Error(`completeIteration: iteration ${iteration} stayed open`);
  return answer;
}

function rowAt(
  iterations: ReadonlyArray<TurnIterationWithResults>,
  iteration: number,
): TurnIterationWithResults {
  const row = iterations.find((stored) => stored.iteration.iteration === iteration);
  if (row === undefined) throw new Error(`completeIteration: no iteration ${iteration}`);
  return row;
}

/** The verdict a closed iteration's row stands for; null while it awaits its calls. */
function closedVerdict(iteration: TurnIteration): CompleteIterationVerdict | null {
  return match(iteration)
    .returnType<CompleteIterationVerdict | null>()
    .with({ status: "awaiting_tools" }, () => null)
    .with({ status: "completed" }, () => ({ kind: "continue" }))
    .with(
      { status: "degraded", degradeReason: P.union("stuck_loop", "stuck_loop_cumulative") },
      ({ degradeReason }) => ({ kind: "degrade", reason: degradeReason }),
    )
    .with({ status: "failed" }, () => ({ kind: "turn_failed" }))
    .with({ status: P.union("open", "degraded") }, ({ status }) => {
      throw new Error(`completeIteration: iteration ${iteration.iteration} is ${status}`);
    })
    .exhaustive();
}

/** The response's calls, `awaiting_tools` holding a drained outcome. */
function callsOf(row: TurnIterationWithResults) {
  const outcome = match(row.iteration)
    .with({ status: P.union("awaiting_tools", "completed") }, ({ outcome }) => outcome)
    .with({ status: P.union("open", "degraded", "failed") }, ({ status }) => {
      throw new Error(`completeIteration: iteration ${row.iteration.iteration} is ${status}`);
    })
    .exhaustive();
  return outcome.content.filter((block) => block.type === "tool_use");
}

function missingPositions(row: TurnIterationWithResults): number[] {
  const held = new Set(row.toolResults.map((result) => result.position));
  return callsOf(row).flatMap((_, position) => (held.has(position) ? [] : [position]));
}

/** Each position's result as the close leaves it: `started` as `unknown`, no row as `not_started`. */
function closingResults(row: TurnIterationWithResults): ToolResultBlock[] {
  const byPosition = new Map(row.toolResults.map((result) => [result.position, result]));
  return callsOf(row).map((block, position) => {
    const found = byPosition.get(position);
    const closing: ReplayedToolResult =
      found === undefined
        ? {
            position,
            status: "synthetic",
            outcome: { kind: "synthetic", content: NOT_STARTED_TOOL_RESULT },
            syntheticReason: "not_started",
          }
        : match(found)
            .returnType<ReplayedToolResult>()
            .with({ status: "started" }, () => ({
              position,
              status: "settled",
              outcome: { kind: "unknown" },
            }))
            .with({ status: P.union("settled", "synthetic") }, (closedRow) => closedRow)
            .exhaustive();
    return toolResultBlock(block.id, closing);
  });
}

/** The iteration's `tool_result` cards, as the loop pushes them. */
function resultCards(row: TurnIterationWithResults): StreamEvent[] {
  const calls = callsOf(row);
  return closingResults(row).map((result, position) => ({
    type: "tool_result",
    name: calls[position]?.name ?? "unknown",
    output: result.content,
    ...(result.isError === true && { isError: true }),
  }));
}

/** Class D over iteration `n`'s results, from the control state of iterations `1..n-1`. */
function decideClose(
  iterations: ReadonlyArray<TurnIterationWithResults>,
  iteration: number,
  tools: ToolRegistry,
): { close: IterationClose; trip: LoopClose } {
  const current = rowAt(iterations, iteration);
  const replay = replayLoopControl(
    iterations.filter((stored) => stored.iteration.iteration < iteration),
    tools,
  );
  const trip = closeIteration(replay.control, callsOf(current), closingResults(current), tools);
  const close = match(trip)
    .returnType<IterationClose>()
    .with({ kind: "continue" }, () => ({ status: "completed" }))
    .with({ kind: "degrade" }, ({ subtype }) => ({ status: "degraded", reason: subtype }))
    .exhaustive();
  return { close, trip };
}
