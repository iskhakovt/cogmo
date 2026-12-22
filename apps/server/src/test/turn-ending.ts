/**
 * A turn's loop run live over a scripted provider, and the iteration and tool
 * rows the turn's use cases would have stored for it: built in memory, or
 * written through the store's guarded methods. The ending use cases read
 * these rows; a test compares what they rebuild with the live loop's result.
 */

import { eq } from "drizzle-orm";
import { match, P } from "ts-pattern";
import { mock } from "vitest-mock-extended";
import { prepareTurn } from "../agent/handle-message/prepare-turn.js";
import { rebuildTurnViewAt } from "../agent/handle-message/rebuild-turn-view.js";
import type { AgentLoopResult } from "../agent/loop.js";
import { runStreamingAgentLoop } from "../agent/loop.js";
import type { Service } from "../agent/service.js";
import { DrizzleAgentStore } from "../agent/store/index.js";
import type {
  MessageRole,
  TurnDegradeReasonValue,
  TurnIterationOutcomeValue,
} from "../agent/store/schema.js";
import { conversations, profiles, turns } from "../agent/store/schema.js";
import type {
  ClaimIterationOutcome,
  IterationClose,
  OutcomeTransition,
  ToolCallTransition,
  TurnIteration,
  TurnIterationWithResults,
  TurnToolResult,
} from "../agent/store/turn-iterations.js";
import type { StoredContent } from "../agent/stored-content.js";
import type { ToolRegistry } from "../agent/tools.js";
import type { Transcript } from "../agent/transcript.js";
import { bindFrozenTools } from "../agent/turn-tools.js";
import type { Database, Transactor } from "../db/index.js";
import { anthropicAttachmentLimits } from "../llm/attachment-limits.js";
import type { LlmProvider } from "../llm/provider.js";
import type { ChatStreamFrame, ContentBlock, ContentFrame, StopReason } from "../llm/types.js";
import { logger } from "../logger.js";
import { expectDefined, expectFinished, expectOk } from "./assertions.js";
import { doneFrame, scriptedStream, TEST_PREFIX_VIOLATION } from "./factories.js";
import {
  admitScheduledTurn,
  readOpenTurn,
  seedRows,
  type TurnPreparation,
  turnPreparation,
} from "./turn-preparation.js";

type DrainedOutcome = Extract<TurnIterationOutcomeValue, { kind: "drained" }>;
type Verdict = DrainedOutcome["verdict"];

export const ENDING_USAGE = { inputTokens: 10, outputTokens: 5 };

/**
 * One model call of the script: what it streams, how it stops, and how its
 * row is stored. `results` are the handlers' outputs, by position. A
 * `partial` step is a post-stream degrade, stored without its response.
 */
export interface ScriptStep {
  frames: ReadonlyArray<ContentFrame>;
  stopReason: StopReason;
  verdict?: Verdict;
  results?: ReadonlyArray<string>;
  /** Class D's verdict on the step's tool round; `completed` unless it trips. */
  close?: "completed" | "stuck_loop" | "stuck_loop_cumulative";
  partial?: Exclude<
    TurnDegradeReasonValue,
    "stuck_loop" | "stuck_loop_cumulative" | "iteration_cap"
  >;
  /** What the row records as streamed, when the stream showed other than its content: a stream replay. */
  emitted?: { text: string; toolUseIds: ReadonlyArray<string> };
}

/** A provider streaming the script, one step per call. */
export function scriptProvider(script: ReadonlyArray<ScriptStep>): LlmProvider {
  let cursor = 0;
  return {
    name: "script",
    chatStream: (): AsyncGenerator<ChatStreamFrame> => {
      const step = expectDefined(script[cursor++], "script step");
      return scriptedStream(step.frames, doneFrame(step.stopReason, ENDING_USAGE));
    },
    chat: async () => {
      throw new Error("the script answers no chat call");
    },
    countTokens: async () => 0,
    attachmentLimits: anthropicAttachmentLimits,
  };
}

/** Run the live loop over the script on `transcript`, dispatching on `tools`. */
export async function runLive(args: {
  transcript: Transcript;
  tools: ToolRegistry;
  script: ReadonlyArray<ScriptStep>;
  maxIterations?: number;
}): Promise<AgentLoopResult> {
  return expectFinished(
    await runStreamingAgentLoop({
      provider: scriptProvider(args.script),
      model: "mock-model",
      transcript: args.transcript,
      tools: args.tools,
      service: mock<Service>(),
      turnId: null,
      turnLogger: logger,
      onEvent: async () => {},
      site: "iteration",
      prefixViolation: TEST_PREFIX_VIOLATION,
      ...(args.maxIterations !== undefined && { maxIterations: args.maxIterations }),
    }),
  );
}

/** The content a step's frames drain to: consecutive text deltas joined, each call a block. */
function contentOf(frames: ReadonlyArray<ContentFrame>): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const frame of frames) {
    const last = blocks.at(-1);
    match(frame)
      .with({ type: "text_delta" }, ({ text }) => {
        if (last?.type === "text") blocks[blocks.length - 1] = { ...last, text: last.text + text };
        else blocks.push({ type: "text", text });
      })
      .with({ type: "tool_start" }, ({ id, name, input }) => {
        blocks.push({ type: "tool_use", id, name, input });
      })
      .with({ type: "thinking_delta" }, () => {})
      .exhaustive();
  }
  return blocks;
}

function emittedOf(frames: ReadonlyArray<ContentFrame>) {
  return {
    text: frames.flatMap((f) => (f.type === "text_delta" ? [f.text] : [])).join(""),
    toolUseIds: frames.flatMap((f) => (f.type === "tool_start" ? [f.id] : [])),
  };
}

/** A stored iteration's spec: what the store methods are called with for it. */
type IterationSpec =
  | {
      kind: "drained";
      iteration: number;
      outcome: DrainedOutcome;
      results: ReadonlyArray<{ toolUseId: string; toolName: string; content: string }>;
      close: NonNullable<ScriptStep["close"]>;
    }
  | {
      kind: "partial";
      iteration: number;
      reason: NonNullable<ScriptStep["partial"]>;
      outcome: Extract<TurnIterationOutcomeValue, { kind: "partial" }>;
    };

/** The rows the script's iterations store, their heads the live loop's requests. */
function specs(script: ReadonlyArray<ScriptStep>, result: AgentLoopResult): IterationSpec[] {
  return script.map((step, i): IterationSpec => {
    const sent = expectDefined(result.requests.sent[i], `request ${i + 1}`);
    const head = { length: sent.length, digest: expectDefined(sent.digest, "digest") };
    const shown = step.emitted ?? emittedOf(step.frames);
    const emitted = { text: shown.text, toolUseIds: [...shown.toolUseIds] };
    if (step.partial !== undefined) {
      return {
        kind: "partial",
        iteration: i + 1,
        reason: step.partial,
        outcome: { kind: "partial", emitted, head },
      };
    }
    const content = contentOf(step.frames);
    const calls = content.filter((b) => b.type === "tool_use");
    return {
      kind: "drained",
      iteration: i + 1,
      outcome: {
        kind: "drained",
        content,
        stopReason: step.stopReason,
        model: "mock-model",
        usage: ENDING_USAGE,
        repaired: step.emitted === undefined ? null : "stream_truncation",
        emitted,
        head,
        verdict: step.verdict ?? { kind: "ok" },
        syntheticMessages: [],
      },
      results: calls.map((call, position) => ({
        toolUseId: call.id,
        toolName: call.name,
        content: expectDefined(step.results?.[position], `result ${position}`),
      })),
      close: step.close ?? "completed",
    };
  });
}

const FIELDS = { lease: 1, createdAt: new Date(0) };

/** The rows as `listTurnIterations` returns them, without a database. */
export function scriptRows(
  turnId: string,
  script: ReadonlyArray<ScriptStep>,
  result: AgentLoopResult,
): TurnIterationWithResults[] {
  return specs(script, result).map((spec): TurnIterationWithResults => {
    const base = { ...FIELDS, turnId, iteration: spec.iteration };
    return match(spec)
      .returnType<TurnIterationWithResults>()
      .with({ kind: "partial" }, ({ reason, outcome }) => ({
        iteration: { ...base, status: "degraded", degradeReason: reason, outcome, apology: null },
        toolResults: [],
      }))
      .with({ kind: "drained" }, ({ outcome, results, close }) => {
        const iteration = match(close)
          .returnType<TurnIteration>()
          .with("completed", () => ({ ...base, status: "completed", outcome }))
          .with("stuck_loop", "stuck_loop_cumulative", (reason) => ({
            ...base,
            status: "degraded",
            degradeReason: reason,
            outcome,
            apology: null,
          }))
          .exhaustive();
        return {
          iteration,
          toolResults: results.map(
            (r, position): TurnToolResult => ({
              ...base,
              position,
              toolUseId: r.toolUseId,
              toolName: r.toolName,
              status: "settled",
              outcome: { kind: "ok", content: r.content },
            }),
          ),
        };
      })
      .exhaustive();
  });
}

/** Write the script's rows through the store's guarded methods, as the turn's activities would. */
export async function writeScriptRows(
  tx: Transactor,
  store: DrizzleAgentStore,
  turnId: string,
  script: ReadonlyArray<ScriptStep>,
  result: AgentLoopResult,
): Promise<void> {
  for (const spec of specs(script, result)) {
    const at = { turnId, iteration: spec.iteration, lease: 1 };
    await tx(async (trx) => {
      expectTransitioned(await store.claimIteration(trx, at), "claim");
      await match(spec)
        .with({ kind: "partial" }, async ({ reason, outcome }) => {
          expectTransitioned(
            await store.recordIterationOutcome(trx, {
              ...at,
              verdict: { status: "degraded", reason, outcome },
            }),
            "outcome",
          );
        })
        .with({ kind: "drained" }, async ({ outcome, results, close }) => {
          if (results.length === 0) {
            expectTransitioned(
              await store.recordIterationOutcome(trx, {
                ...at,
                verdict: { status: "completed", outcome },
              }),
              "outcome",
            );
            return;
          }
          expectTransitioned(
            await store.recordIterationOutcome(trx, {
              ...at,
              verdict: { status: "awaiting_tools", outcome, intercepted: [] },
            }),
            "outcome",
          );
          for (const [position, r] of results.entries()) {
            expectTransitioned(await store.startToolCall(trx, { ...at, position }), "start");
            expectTransitioned(
              await store.settleToolCall(trx, {
                ...at,
                position,
                outcome: { kind: "ok", content: r.content },
              }),
              "settle",
            );
          }
          expectTransitioned(
            await store.completeIteration(trx, {
              ...at,
              close: match(close)
                .returnType<IterationClose>()
                .with("completed", () => ({ status: "completed" }))
                .with("stuck_loop", "stuck_loop_cumulative", (reason) => ({
                  status: "degraded",
                  reason,
                }))
                .exhaustive(),
              notStartedContent: "not started",
            }),
            "close",
          );
        })
        .exhaustive();
    });
  }
}

function expectTransitioned(
  outcome: ClaimIterationOutcome | OutcomeTransition | ToolCallTransition,
  what: string,
): void {
  match(outcome)
    .with({ kind: P.union("claimed", "transitioned") }, () => undefined)
    .with(
      {
        kind: P.union(
          "stale",
          "out_of_order",
          "interrupt_requested",
          "iteration_stale",
          "turn_stale",
          "not_found",
        ),
      },
      ({ kind }) => {
        throw new Error(`${what} read ${kind}`);
      },
    )
    .exhaustive();
}

/** One exchange: the history `endedTurn` seeds unless told otherwise. */
const ONE_EXCHANGE: ReadonlyArray<{ role: MessageRole; content: StoredContent }> = [
  { role: "user", content: "question 1" },
  { role: "assistant", content: [{ type: "text", text: "answer 1" }] },
];

/**
 * A prepared turn over one scheduled inbound, after `history` (one exchange
 * by default), whose loop ran live over `script` on the view its rows
 * rebuild, with the rows its activities would store. `probedEpoch` sets a
 * cooldown the turn probed; `beforePrepare` scripts the preparation's
 * provider (a count over budget, a summary).
 */
export async function endedTurn(
  db: Database,
  tx: Transactor,
  script: ReadonlyArray<ScriptStep>,
  opts: {
    probedEpoch?: string;
    maxIterations?: number;
    tools?: ToolRegistry;
    history?: ReadonlyArray<{ role: MessageRole; content: StoredContent }>;
    beforePrepare?: (prep: TurnPreparation) => void;
  } = {},
) {
  const store = new DrizzleAgentStore();
  const prep = await turnPreparation(tx, opts.tools === undefined ? {} : { tools: opts.tools });
  const historyIds = await seedRows(tx, prep, opts.history ?? ONE_EXCHANGE);
  if (opts.tools !== undefined) {
    // The profile offers every tool the test registers.
    await db
      .update(profiles)
      .set({ toolSet: opts.tools.definitions().map(({ name }) => name) })
      .where(eq(profiles.id, prep.stamp.profileId));
  }
  const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 2");
  if (opts.probedEpoch !== undefined) {
    await db
      .update(conversations)
      .set({
        cooldownState: {
          lastErroredAt: opts.probedEpoch,
          cooldownSeconds: 60,
          consecutiveFailures: 1,
        },
      })
      .where(eq(conversations.id, prep.conversationId));
    await db
      .update(turns)
      .set({ probedCooldownEpoch: opts.probedEpoch })
      .where(eq(turns.id, turnId));
  }
  opts.beforePrepare?.(prep);
  expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
  const turn = await readOpenTurn(tx, turnId);
  const userMessageId = expectDefined(turn.userMessageId, "user row");
  const inputs = expectDefined(await tx((trx) => store.getTurnInputs(trx, turnId)), "inputs");
  const view = await rebuildTurnViewAt(prep.deps, {
    conversationId: prep.conversationId,
    userMessageId,
    inputs,
    log: logger,
  });
  const result = await runLive({
    transcript: view.transcript,
    tools: bindFrozenTools(inputs.toolTable, prep.deps.tools),
    script,
    ...(opts.maxIterations !== undefined && { maxIterations: opts.maxIterations }),
  });
  await writeScriptRows(tx, store, turnId, script, result);
  return { prep, turnId, turn, userMessageId, inputs, view, result, historyIds };
}
