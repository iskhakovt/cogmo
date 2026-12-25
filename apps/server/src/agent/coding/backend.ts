import type { SandboxSession } from "../../sandbox/index.js";
import type { Aborted } from "./aborted.js";
import type { CodingRepoRow, CodingTaskRow } from "./store/index.js";

/**
 * Discriminated union of events a `CodingBackend` yields while a CLI runs.
 * The orchestrator translates these into events and Telegram
 * stream-handle calls; tests assert on them directly.
 *
 * Plan flows produce `session_started` → many `text_delta` → `plan_ready`
 * → `complete`. Execute flows interleave `tool_call` / `tool_result`
 * with text deltas before `complete`. A session whose `signal` aborts ends
 * with `aborted` in place of `complete`.
 */
export type CodingEvent =
  | { kind: "session_started"; sessionId: string }
  | { kind: "text_delta"; text: string }
  | { kind: "tool_call"; tool: string; input: unknown }
  | { kind: "tool_result"; tool: string; ok: boolean; summary?: string }
  | { kind: "plan_ready"; plan: string }
  | {
      kind: "complete";
      exitCode: number;
      usage?: BackendUsage;
      isError: boolean;
      /** What the CLI said went wrong, when it said. */
      errorText?: string;
      /**
       * Set when the subscription's usage limit ended the session: when the CLI
       * says it resets, unchecked, or null when it doesn't say.
       */
      usageLimit?: { resetsAt: Date | null };
    }
  | Aborted;

export interface BackendUsage {
  /** Aggregate input tokens across all turns of this CLI run. */
  inputTokens?: number;
  /** Aggregate output tokens. */
  outputTokens?: number;
  /** USD spend reported by the CLI's `result` event, when available. */
  costUsd?: number;
}

export interface BackendCallContext {
  task: CodingTaskRow;
  repo: CodingRepoRow;
  /** The task container the CLI runs in, through `execStreaming`. */
  container: SandboxSession;
  /**
   * Aborting it stops the CLI's exec, and the session ends with `aborted`.
   * Omitted = the session runs to its exit or its exec deadlines.
   */
  signal?: AbortSignal;
}

/** What sent the task back: register's findings on its pushed tip, or its install command's or suite's failure. */
export type FixCause =
  | { kind: "refused"; findings: readonly string[] }
  /** `output` opens with the exit code. */
  | { kind: "install_failed" | "verify_failed" | "verify_timed_out"; output: string };

/** What a fix pass's session is told beyond the task's goal and plan. */
export interface FixContext {
  cause: FixCause;
  /** The task's token budget less the tokens recorded so far, at least 0. */
  tokenBudgetLeft: number;
}

/**
 * Common surface for both Claude Code and Codex CLIs. The sandbox is the
 * security boundary — there's no runtime permission protocol; both
 * runners write the prompt, close stdin, and stream events back until the
 * CLI exits.
 */
export interface CodingBackend {
  /** Plan-only run: `--permission-mode plan`, no edits, ends with `plan_ready`. */
  plan(ctx: BackendCallContext): AsyncIterable<CodingEvent>;
  /**
   * Execute run resuming a prior session via `--resume <sessionId>`. The
   * session id is captured during the plan phase and stored on the task.
   */
  execute(ctx: BackendCallContext, sessionId: string): AsyncIterable<CodingEvent>;
  /**
   * A fresh execute-mode session, no `--resume`, for a fix pass after a
   * failed suite or a pre-submit refusal: the `fix` prompt carries the goal,
   * the approved plan and what failed.
   */
  fix(ctx: BackendCallContext, fix: FixContext): AsyncIterable<CodingEvent>;
}
