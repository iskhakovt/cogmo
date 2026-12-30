/**
 * The agent loop's decisions as pure functions over plain data: no I/O, no
 * clock, no randomness. {@link decideIteration} and
 * {@link closeIteration} advance a {@link LoopControl}, and
 * {@link replayLoopControl} rebuilds one from the turn's stored iterations and
 * tool results (design/turn-workflow.md → Activities).
 */
import * as R from "remeda";
import { match, P } from "ts-pattern";
import { extractText } from "../../llm/content.js";
import type {
  ContentBlock,
  InputTransformation,
  Message,
  StopReason,
  ToolResultBlock,
  ToolUseBlock,
} from "../../llm/types.js";
import {
  type BudgetedSubtype,
  classifyClassDTrip,
  classifyPostStream,
  classifyVolumeCluster,
  computeIterationFingerprint,
  type DegradeSubtype,
  formatCutOffToolArgsContent,
  formatVolumeClusterContent,
  freshBudgets,
  limitOutputCapped,
  type PostStreamOutcome,
  type RepairBudgets,
  summarizeToolHistory,
  truncationNotice,
} from "../repair.js";
import type { TurnIterationOutcomeValue } from "../store/schema.js";
import type {
  InterceptedToolCall,
  TurnIterationWithResults,
  TurnToolResult,
} from "../store/turn-iterations.js";
import { DEFAULT_INVOCATION_BUDGET, type ToolRegistry } from "../tools.js";
import { isDivergingTransformation, type RequestHead } from "../transcript-head.js";

/** Where the loop looks a call's spec up: the registry it dispatches on. */
type ToolLookup = Pick<ToolRegistry, "get">;

/** What the loop forwarded to the stream: every text delta concatenated, every tool start's id. */
export interface StreamedLedger {
  text: string;
  toolUseIds: ReadonlyArray<string>;
}

/**
 * Class D's counters over side-effect-free iterations (design/agent-resilience.md
 * → Class D): the run of equal fingerprints ending at the last iteration, null
 * once an iteration made progress, and each fingerprint's count across the turn.
 */
interface ClassDState {
  consecutive: { fingerprint: string; count: number } | null;
  cumulative: Readonly<Record<string, number>>;
}

/**
 * What the loop carries from one iteration to the next, besides its
 * transcript: the repair budgets left, the count of capped responses, Class
 * D's counters, the stream ledger, and the head chain (each request's head,
 * and whether a response reported a diverging transformation).
 */
export interface LoopControl {
  budgets: Readonly<RepairBudgets>;
  /** The turn's iterations whose response stopped at the output cap. */
  outputCapped: number;
  classD: ClassDState;
  streamed: StreamedLedger;
  sent: ReadonlyArray<RequestHead>;
  diverged: boolean;
}

/** The control state of a loop before its first iteration. */
export function initialLoopControl(): LoopControl {
  return {
    budgets: freshBudgets(),
    outputCapped: 0,
    classD: { consecutive: null, cumulative: {} },
    streamed: { text: "", toolUseIds: [] },
    sent: [],
    diverged: false,
  };
}

/** What a request that reached the provider adds: its head, its reported transformations, what it streamed. */
interface SentIteration {
  head: RequestHead;
  transformations: ReadonlyArray<InputTransformation>;
  emitted: StreamedLedger;
}

/** Records an iteration's request on the head chain and its emissions on the ledger. */
export function recordSent(control: LoopControl, sent: SentIteration): LoopControl {
  return {
    ...control,
    sent: [...control.sent, sent.head],
    diverged: control.diverged || sent.transformations.some(isDivergingTransformation),
    streamed: appendStreamed(control.streamed, sent.emitted),
  };
}

function appendStreamed(ledger: StreamedLedger, more: StreamedLedger): StreamedLedger {
  return { text: ledger.text + more.text, toolUseIds: [...ledger.toolUseIds, ...more.toolUseIds] };
}

function spend(budgets: Readonly<RepairBudgets>, subtype: BudgetedSubtype | null): RepairBudgets {
  return subtype === null ? { ...budgets } : { ...budgets, [subtype]: budgets[subtype] - 1 };
}

/** Counts a response that stopped at the output cap, for {@link limitOutputCapped}. */
function countOutputCap(control: LoopControl, stopReason: StopReason): LoopControl {
  if (stopReason !== "max_tokens") return control;
  return { ...control, outputCapped: control.outputCapped + 1 };
}

/** A drained response, its tool inputs canonical, with what its request added to the chain. */
export interface DrainedIteration extends SentIteration {
  content: ReadonlyArray<ContentBlock>;
  stopReason: StopReason;
  /** The repair budget the response consumed: a stream replay recovered it. */
  repaired: "stream_truncation" | null;
}

/** A position answered without running its handler, with the result the model reads. */
export interface InterceptedCall extends InterceptedToolCall {
  reason: Exclude<InterceptedToolCall["reason"], "call_cap">;
  result: ToolResultBlock;
}

/** One tool's volume-cluster intercept, for the loop's `agent.repair` line. */
export interface VolumeNudge {
  tool: string;
  batchCount: number;
  callCount: number;
  blocksInBatch: number;
  budget: number;
  outcomeMix: { successes: number; failures: number };
}

/**
 * What the loop does after a drained response. `tools`: run the calls, but
 * answer the intercepted positions. `continue`: drop the response and append
 * `continuation` for the next iteration. `final`: the response is the reply.
 * `truncated`: the reply stopped at the output cap and gains `notice`.
 * `degrade`: drop the response and end on the degraded off-ramp.
 */
export type LoopVerdict =
  | {
      kind: "tools";
      intercepted: ReadonlyArray<InterceptedCall>;
      nudges: ReadonlyArray<VolumeNudge>;
    }
  | { kind: "continue"; continuation: Message }
  | { kind: "final" }
  | { kind: "truncated"; notice: string }
  | { kind: "degrade"; reason: string; subtype: DegradeSubtype };

/** {@link decideIteration}'s result: the verdict, the classifier's own verdict to store, the next state. */
export interface IterationDecision {
  verdict: LoopVerdict;
  postStream: PostStreamOutcome;
  control: LoopControl;
}

/**
 * The post-stream decision on a drained response. `history` is what the loop
 * appended to the transcript before this response. Records the request
 * ({@link recordSent}), spends the replay's budget, runs `classifyPostStream`
 * and spends a repair's budget; a turn at its limit of capped responses
 * degrades instead of going on ({@link limitOutputCapped}); a reply cut off at
 * the output cap adds its notice to the ledger.
 */
export function decideIteration(
  control: LoopControl,
  drained: DrainedIteration,
  history: ReadonlyArray<Message>,
  tools: ToolLookup,
): IterationDecision {
  const sent = countOutputCap(recordSent(control, drained), drained.stopReason);
  const budgets = spend(sent.budgets, drained.repaired);
  const postStream = limitOutputCapped(
    classifyPostStream(drained.content, drained.stopReason, budgets),
    drained,
    sent.outputCapped,
  );
  const next: LoopControl = {
    ...sent,
    budgets: postStream.kind === "repair" ? spend(budgets, postStream.subtype) : budgets,
  };
  const decide = (verdict: LoopVerdict): IterationDecision => ({
    verdict,
    postStream,
    control: next,
  });
  return match(postStream)
    .with({ kind: "degrade" }, ({ reason, subtype }) =>
      decide({ kind: "degrade", reason, subtype }),
    )
    .with({ kind: "repair", instructions: { kind: "continuation_prompt" } }, ({ instructions }) =>
      decide({
        kind: "continue",
        continuation: {
          role: "user",
          content: [{ type: "text", text: instructions.text, harness: "continuation" }],
        },
      }),
    )
    .with({ kind: "truncated" }, (): IterationDecision => {
      const notice = truncationNotice(extractText(drained.content));
      return {
        verdict: { kind: "truncated", notice },
        postStream,
        control: {
          ...next,
          streamed: appendStreamed(next.streamed, { text: notice, toolUseIds: [] }),
        },
      };
    })
    .with({ kind: "ok" }, { kind: "repair", instructions: { kind: "tool_args_cut_off" } }, (v) => {
      if (!drained.content.some((b) => b.type === "tool_use")) return decide({ kind: "final" });
      const cutOff = v.kind === "repair" ? v.instructions : null;
      return decide({ kind: "tools", ...interceptCalls(history, drained.content, tools, cutOff) });
    })
    .exhaustive();
}

/** The result the model reads for a position answered without running its handler. */
function interceptedResult(
  toolUseId: string,
  reason: InterceptedCall["reason"] | "not_started" | "call_cap",
  content: string,
): ToolResultBlock {
  return reason === "volume_nudge"
    ? { type: "tool_result", toolUseId, content, isError: true, harness: "volume_nudge" }
    : { type: "tool_result", toolUseId, content, isError: true };
}

/**
 * The positions of a response answered without running their handler, and the
 * volume-cluster intercepts behind them. `history` is what the loop appended
 * before this response.
 *
 * Volume cluster (design/agent-resilience.md → Volume cluster trigger): a
 * tool's budget counts the iterations that called it, this one included; once
 * past it, every call to the tool in this response is intercepted with a
 * nudge. A call the output cap cut off is answered as cut off whatever the
 * volume verdict, and a call to a tool the registry doesn't hold as unknown.
 * Intercepts match a position by its call's id.
 */
export function interceptCalls(
  history: ReadonlyArray<Message>,
  content: ReadonlyArray<ContentBlock>,
  tools: ToolLookup,
  cutOff: { toolUseId: string; toolName: string } | null,
): { intercepted: ReadonlyArray<InterceptedCall>; nudges: ReadonlyArray<VolumeNudge> } {
  const toolUses = content.filter((b) => b.type === "tool_use");
  const toolHistory = summarizeToolHistory(
    [...history, { role: "assistant", content: [...content] }],
    0,
  );
  const nudged = Object.entries(R.groupBy(toolUses, (b) => b.name)).flatMap(([tool, batch]) => {
    const spec = tools.get(tool);
    const summary = toolHistory.get(tool);
    if (spec === undefined || summary === undefined) return [];
    const budget = spec.invocationBudget ?? DEFAULT_INVOCATION_BUDGET;
    const batchCount = summary.priorBatchCount + 1;
    if (classifyVolumeCluster(batchCount, budget) === null) return [];
    const nudge: VolumeNudge = {
      tool,
      batchCount,
      callCount: summary.callCount,
      blocksInBatch: batch.length,
      budget,
      outcomeMix: { successes: summary.outcomes.successes, failures: summary.outcomes.failures },
    };
    const text = formatVolumeClusterContent(tool, summary.callCount, summary.outcomes);
    return [{ nudge, ids: batch.map((b) => b.id), text }];
  });
  const byId = new Map<string, { reason: InterceptedCall["reason"]; content: string }>([
    ...nudged.flatMap(({ ids, text }) =>
      ids.map((id) => [id, { reason: "volume_nudge" as const, content: text }] as const),
    ),
    ...(cutOff === null
      ? []
      : [
          [
            cutOff.toolUseId,
            { reason: "cut_off" as const, content: formatCutOffToolArgsContent(cutOff.toolName) },
          ] as const,
        ]),
  ]);
  const intercepted = toolUses.flatMap((block, position): InterceptedCall[] => {
    const hit =
      byId.get(block.id) ??
      (tools.get(block.name) === undefined
        ? { reason: "unknown_tool" as const, content: `Error: unknown tool "${block.name}"` }
        : undefined);
    if (hit === undefined) return [];
    return [{ position, ...hit, result: interceptedResult(block.id, hit.reason, hit.content) }];
  });
  return { intercepted, nudges: nudged.map(({ nudge }) => nudge) };
}

/**
 * Whether an iteration made progress: a call that took effect, or may have
 * ({@link mayHaveTakenEffect}), to a tool not declared `sideEffectful: false`.
 * A missing flag counts as a side effect, so Class D never trips on a tool that
 * makes progress; an unknown tool's call is intercepted. See
 * design/agent-resilience.md → Class D.
 */
function iterationHadSideEffect(
  toolUses: ReadonlyArray<ToolUseBlock>,
  results: ReadonlyArray<ReplayedToolResult>,
  tools: ToolLookup,
): boolean {
  const effective = new Set(results.filter(mayHaveTakenEffect).map(({ position }) => position));
  return toolUses.some(
    (block, position) => effective.has(position) && (tools.get(block.name)?.sideEffectful ?? true),
  );
}

/**
 * Whether a call may have taken effect. One no attempt settled may have: a
 * Class D trip drops the iteration from the transcript, and the model must
 * keep reading that the effect may have happened.
 */
function mayHaveTakenEffect(row: ReplayedToolResult): boolean {
  return match(row)
    .with({ status: "synthetic" }, () => false)
    .with({ status: "settled", outcome: { kind: P.union("ok", "unknown") } }, () => true)
    .with({ status: "settled", outcome: { kind: P.union("rejected", "error") } }, () => false)
    .exhaustive();
}

/** {@link closeIteration}'s verdict: go on, or a Class D trip with the counts behind it. */
export type LoopClose =
  | { kind: "continue"; control: LoopControl }
  | {
      kind: "degrade";
      subtype: "stuck_loop" | "stuck_loop_cumulative";
      consecutiveCount: number;
      cumulativeCount: number;
      control: LoopControl;
    };

/**
 * Class D over an iteration whose calls returned `results`. An iteration with
 * a side effect resets the consecutive run and counts toward neither trigger;
 * a side-effect-free one counts its fingerprint toward both.
 */
export function closeIteration(
  control: LoopControl,
  toolUses: ReadonlyArray<ToolUseBlock>,
  results: ReadonlyArray<ReplayedToolResult>,
  tools: ToolLookup,
): LoopClose {
  if (iterationHadSideEffect(toolUses, results, tools)) {
    return {
      kind: "continue",
      control: { ...control, classD: { ...control.classD, consecutive: null } },
    };
  }
  const fingerprint = computeIterationFingerprint(toolUses);
  if (fingerprint === null) {
    throw new Error("closeIteration needs the tool calls of an iteration that made some");
  }
  const cumulativeCount = (control.classD.cumulative[fingerprint] ?? 0) + 1;
  const previous = control.classD.consecutive;
  const consecutiveCount = previous?.fingerprint === fingerprint ? previous.count + 1 : 1;
  const next: LoopControl = {
    ...control,
    classD: {
      consecutive: { fingerprint, count: consecutiveCount },
      cumulative: { ...control.classD.cumulative, [fingerprint]: cumulativeCount },
    },
  };
  const trip = classifyClassDTrip(consecutiveCount, cumulativeCount);
  if (trip === null) return { kind: "continue", control: next };
  return { kind: "degrade", subtype: trip, consecutiveCount, cumulativeCount, control: next };
}

type ClosedToolResult = Exclude<TurnToolResult, { status: "started" }>;

/**
 * A stored tool result, as {@link replayLoopControl} reads it: a row of
 * `turn_tool_results` past `started`.
 */
export type ReplayedToolResult =
  | Pick<Extract<ClosedToolResult, { status: "settled" }>, "position" | "status" | "outcome">
  | Pick<
      Extract<ClosedToolResult, { status: "synthetic" }>,
      "position" | "status" | "outcome" | "syntheticReason"
    >;

/**
 * What the model reads for a call no attempt settled: the effect may or may
 * not have happened.
 */
export const UNKNOWN_TOOL_RESULT =
  "Error: the call was interrupted before its result was recorded. It may or may not have taken effect; check before repeating it.";

/**
 * The `tool_result` block a stored tool result stands for, as the loop
 * appended it: a handler's content, a rejection or a throw as `Error: …`, an
 * intercepted position's content.
 */
export function toolResultBlock(toolUseId: string, row: ReplayedToolResult): ToolResultBlock {
  return match(row)
    .with({ status: "synthetic" }, ({ outcome, syntheticReason }) =>
      interceptedResult(toolUseId, syntheticReason, outcome.content),
    )
    .with(
      { status: "settled", outcome: { kind: "ok" } },
      ({ outcome }): ToolResultBlock => ({
        type: "tool_result",
        toolUseId,
        content: outcome.content,
      }),
    )
    .with(
      { status: "settled", outcome: { kind: "rejected" } },
      { status: "settled", outcome: { kind: "error" } },
      ({ outcome }): ToolResultBlock => ({
        type: "tool_result",
        toolUseId,
        content: `Error: ${outcome.message}`,
        isError: true,
      }),
    )
    .with(
      { status: "settled", outcome: { kind: "unknown" } },
      (): ToolResultBlock => ({
        type: "tool_result",
        toolUseId,
        content: UNKNOWN_TOOL_RESULT,
        isError: true,
      }),
    )
    .exhaustive();
}

/**
 * The loop's control state after the stored iterations, and the messages it
 * appended to the transcript over them.
 */
export interface LoopReplay {
  control: LoopControl;
  messages: ReadonlyArray<Message>;
}

/**
 * The control state and the messages the loop appended, rebuilt from a prefix
 * of the turn's stored iterations, 1 to k in order, with a result at every
 * position of their calls. Over iterations each closed `completed`, it is
 * what the next iteration starts from. A last iteration closed `degraded` by
 * a stuck loop ends the turn: the result is the messages that ending keeps,
 * its own pair left out. A turn's terminal `partial` iteration or post-stream
 * degrade is never its input: any other status, an iteration after a
 * stuck-loop ending, an outcome other than `drained`, or results that don't
 * pair one to one with the calls throw.
 *
 * Reads each iteration's stored verdict rather than classifying again, and
 * runs Class D's counters over its stored results against `tools`, the
 * registry the loop dispatches on. Whether a pair leaves the transcript as a
 * Class D ending follows the stored status, not that recount: an iteration an
 * interrupt closed `completed` keeps its pair.
 *
 * Called by `llmIteration` and `completeIteration` over iterations
 * `1..n-1`, and by `persistTurn` over the turn's iterations up to its last
 * `completed` or stuck-loop one.
 */
export function replayLoopControl(
  iterations: ReadonlyArray<TurnIterationWithResults>,
  tools: ToolLookup,
): LoopReplay {
  const rows = iterations.map((stored, index) => followable(stored, index + 1));
  const ending = rows.slice(0, -1).find((row) => row.closedBy === "stuck_loop");
  if (ending !== undefined) refuse(ending.iteration + 1, "follows a stuck-loop ending");
  return rows.reduce<LoopReplay>((replay, row) => replayIteration(replay, row, tools), {
    control: initialLoopControl(),
    messages: [],
  });
}

/** A stored iteration inside {@link replayLoopControl}'s contract. */
interface Followable {
  iteration: number;
  outcome: Extract<TurnIterationOutcomeValue, { kind: "drained" }>;
  toolResults: ReadonlyArray<ClosedToolResult>;
  /** How the iteration closed: `stuck_loop` is `degraded` by Class D, its pair not in the transcript. */
  closedBy: "completed" | "stuck_loop";
}

function refuse(iteration: number, why: string): never {
  throw new Error(`replayLoopControl: stored iteration ${iteration} ${why}`);
}

function followable(
  { iteration, toolResults }: TurnIterationWithResults,
  expected: number,
): Followable {
  const n = iteration.iteration;
  if (n !== expected) refuse(n, `is at index ${expected} of the prefix`);
  const closed = toolResults.map((r) =>
    r.status === "started" ? refuse(n, `has a started result at position ${r.position}`) : r,
  );
  return match(iteration)
    .with({ status: "completed" }, ({ outcome }) => ({
      iteration: n,
      outcome,
      toolResults: closed,
      closedBy: "completed" as const,
    }))
    .with(
      {
        status: "degraded",
        degradeReason: P.union("stuck_loop", "stuck_loop_cumulative"),
        outcome: { kind: "drained" },
      },
      ({ outcome }) => ({
        iteration: n,
        outcome,
        toolResults: closed,
        closedBy: "stuck_loop" as const,
      }),
    )
    .with({ status: "degraded" }, ({ degradeReason, outcome }) =>
      refuse(n, `is degraded (${degradeReason}) with a ${outcome.kind} outcome`),
    )
    .with({ status: P.union("open", "awaiting_tools", "interrupted", "failed") }, ({ status }) =>
      refuse(n, `is ${status}`),
    )
    .exhaustive();
}

/** The `tool_result` blocks of an iteration's calls, one stored result per position. */
function pairResults(
  iteration: number,
  toolUses: ReadonlyArray<ToolUseBlock>,
  rows: ReadonlyArray<ClosedToolResult>,
): ClosedToolResult[] {
  const byPosition = rows.reduce((found, row) => {
    if (row.position < 0 || row.position >= toolUses.length) {
      refuse(
        iteration,
        `has a result at position ${row.position} past its ${toolUses.length} calls`,
      );
    }
    if (found.has(row.position)) refuse(iteration, `has two results at position ${row.position}`);
    return found.set(row.position, row);
  }, new Map<number, ClosedToolResult>());
  return toolUses.map(
    (_, position) =>
      byPosition.get(position) ?? refuse(iteration, `has no tool result at position ${position}`),
  );
}

function replayIteration(
  replay: LoopReplay,
  { iteration, outcome, toolResults, closedBy }: Followable,
  tools: ToolLookup,
): LoopReplay {
  const { verdict } = outcome;
  const sent = countOutputCap(
    recordSent(replay.control, {
      head: outcome.head,
      transformations: outcome.transformations ?? [],
      emitted: outcome.emitted,
    }),
    outcome.stopReason,
  );
  const budgets = spend(
    spend(sent.budgets, outcome.repaired),
    verdict.kind === "repair" ? verdict.subtype : null,
  );
  const control: LoopControl = { ...sent, budgets };
  const toolUses = outcome.content.filter((b) => b.type === "tool_use");
  const paired = pairResults(iteration, toolUses, toolResults);
  const assistant: Message = { role: "assistant", content: outcome.content };
  const synthetic = outcome.syntheticMessages;
  // Class D closes only a tool round.
  const withoutCalls = (): LoopControl =>
    match(closedBy)
      .with("completed", () => control)
      .with("stuck_loop", () => refuse(iteration, "is a stuck loop without a tool round"))
      .exhaustive();
  return match(verdict)
    .with({ kind: "degrade" }, () => refuse(iteration, "holds a post-stream degrade"))
    .with({ kind: "repair", instructions: { kind: "stream_replay" } }, () =>
      refuse(iteration, "holds a post-stream stream replay, which only a stream error asks for"),
    )
    .with({ kind: "repair", instructions: { kind: "continuation_prompt" } }, () => ({
      control: withoutCalls(),
      messages: [...replay.messages, ...synthetic],
    }))
    .with({ kind: "truncated" }, (): LoopReplay => {
      const notice = truncationNotice(extractText(outcome.content));
      return {
        control: {
          ...withoutCalls(),
          streamed: appendStreamed(control.streamed, { text: notice, toolUseIds: [] }),
        },
        messages: [
          ...replay.messages,
          {
            role: "assistant" as const,
            content: [
              ...outcome.content,
              { type: "text" as const, text: notice, harness: "truncation_notice" as const },
            ],
          },
          ...synthetic,
        ],
      };
    })
    .with({ kind: "ok" }, { kind: "repair", instructions: { kind: "tool_args_cut_off" } }, () => {
      if (toolUses.length === 0) {
        return {
          control: withoutCalls(),
          messages: [...replay.messages, assistant, ...synthetic],
        };
      }
      const { control: next } = closeIteration(control, toolUses, paired, tools);
      const results = R.zip(toolUses, paired).map(([block, row]) => toolResultBlock(block.id, row));
      const pair = match(closedBy)
        .with("completed", () => [assistant, { role: "user" as const, content: results }])
        .with("stuck_loop", () => [])
        .exhaustive();
      return { control: next, messages: [...replay.messages, ...pair, ...synthetic] };
    })
    .exhaustive();
}
