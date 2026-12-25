import type { Writable } from "node:stream";
import { err, ok, type Result } from "neverthrow";
import split2 from "split2";
import { z } from "zod";
import { logger } from "../../logger.js";
import { type ExecStreamingHandle, type SandboxSession, unwrapExit } from "../../sandbox/index.js";
import { describeError } from "../../util/describe-error.js";
import { ABORTED, type Aborted, disposedBy, startDisposedBy } from "./aborted.js";
import type {
  BackendCallContext,
  BackendUsage,
  CodingBackend,
  CodingEvent,
  FixContext,
} from "./backend.js";
import { readJsonl } from "./jsonl.js";
import { buildExecutePrompt, buildFixPrompt, buildPlanPrompt } from "./prompt.js";
import type { CodingRepoRow } from "./store/index.js";

const log = logger.child({ component: "coding.claude" });

/**
 * Subset of Claude Code's stream-json events we read. Schema is permissive
 * (`passthrough`) — Anthropic adds new fields without bumping the contract,
 * and we only narrow what we depend on.
 *
 * Block shapes inside `assistant.message.content` / `user.message.content`
 * mirror the Messages API; we only narrow the fields we surface as
 * `tool_call` / `tool_result` events. Each schema is parsed per-block via
 * `safeParse` — unknown block types (text, thinking, etc.) just fail to
 * match and get skipped.
 */
const ToolUseBlockSchema = z
  .object({
    type: z.literal("tool_use"),
    id: z.string(),
    name: z.string(),
    input: z.unknown(),
  })
  .passthrough();

const ToolResultBlockSchema = z
  .object({
    type: z.literal("tool_result"),
    tool_use_id: z.string(),
    is_error: z.boolean().optional(),
    content: z.unknown().optional(),
  })
  .passthrough();

const ClaudeEventSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("system"),
      subtype: z.string().optional(),
      session_id: z.string().optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("assistant"),
      message: z
        .object({
          content: z.array(z.unknown()).optional(),
        })
        .passthrough()
        .optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("user"),
      message: z
        .object({
          content: z.array(z.unknown()).optional(),
        })
        .passthrough()
        .optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("stream_event"),
      event: z
        .object({
          type: z.string(),
          delta: z
            .object({
              type: z.string().optional(),
              text: z.string().optional(),
            })
            .passthrough()
            .optional(),
        })
        .passthrough()
        .optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("rate_limit_event"),
      rate_limit_info: z
        .object({
          status: z.string(),
          // Unix seconds; absent when the API's answer names no reset. A
          // malformed one reads as absent, so its refusal still counts.
          resetsAt: z.number().optional().catch(undefined),
        })
        .passthrough(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("result"),
      subtype: z.string().optional(),
      is_error: z.boolean().optional(),
      result: z.string().optional(),
      // Why the run failed, on an `error_*` subtype, which carries no `result`.
      errors: z.array(z.string()).optional(),
      // Which API error ended the run, when the CLI tells it apart from its status.
      api_error: z.string().nullish(),
      total_cost_usd: z.number().optional(),
      usage: z
        .object({
          input_tokens: z.number().optional(),
          output_tokens: z.number().optional(),
        })
        .passthrough()
        .optional(),
    })
    .passthrough(),
]);

/** The `api_error` of a session that the subscription's usage limit ended. */
const USAGE_LIMIT_REACHED = "usage_limit_reached";

/** Flags shared by every `claude -p` invocation regardless of mode. */
const COMMON_FLAGS: readonly string[] = [
  "-p",
  "--output-format",
  "stream-json",
  "--include-partial-messages",
  "--input-format",
  "stream-json",
  "--verbose",
];

const PLAN_FLAGS: readonly string[] = [...COMMON_FLAGS, "--permission-mode", "plan"];
// Not `acceptEdits` — it still prompts on `Bash`. See design/coding-delegation.md.
const EXECUTE_FLAGS: readonly string[] = [
  ...COMMON_FLAGS,
  "--permission-mode",
  "bypassPermissions",
];

/**
 * What every session of a repo whose author runs no code adds
 * (design/coding-delegation.md → A repo whose author runs no code): file tools
 * alone, held to the working directory, and nothing from the worktree or the
 * home loaded as a hook, a setting or an MCP server.
 */
const RESTRICTED_FLAGS: readonly string[] = [
  "--restricted",
  "--tools",
  "Read,Edit,Write,Grep,Glob",
  "--strict-mcp-config",
];
// `acceptEdits` with no prompt channel refuses a write to `.git` or `.claude`, which
// `bypassPermissions` allows, so no git config is planted for a later command to run.
const RESTRICTED_EXECUTE_FLAGS: readonly string[] = [
  ...COMMON_FLAGS,
  "--permission-mode",
  "acceptEdits",
  ...RESTRICTED_FLAGS,
];

function planFlags(repo: CodingRepoRow): readonly string[] {
  return repo.authorRunsCode ? PLAN_FLAGS : [...PLAN_FLAGS, ...RESTRICTED_FLAGS];
}

function executeFlags(repo: CodingRepoRow): readonly string[] {
  return repo.authorRunsCode ? EXECUTE_FLAGS : RESTRICTED_EXECUTE_FLAGS;
}

/** A restricted session's extra env: the CLI's own `git status` at startup off, which reads the worktree's config. */
const RESTRICTED_ENV = { CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1" } as const;

/**
 * Per-call exec timeouts for `claude -p`. See design/coding-delegation.md →
 * Per-callsite exec timeouts. 30-minute total cap is the absolute upper bound
 * on a single CLI invocation against current models; 5-minute idle cap
 * catches a WS-wedged-mid-stream while still allowing legitimate gaps
 * between tool calls and thinking blocks.
 */
const CLAUDE_TOTAL_TIMEOUT_MS = 30 * 60 * 1000;
const CLAUDE_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * The env of every `claude -p` exec: background tasks off, so the CLI exits at
 * its `result`; remote feature flags off, so its tool list is the version's own
 * in every session; and the default model, which a `model` in the target repo's
 * Claude settings outranks. See design/coding-delegation.md → CLI invocation
 * contract.
 */
function claudeEnv(model: string): Readonly<Record<string, string>> {
  return {
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "1",
    ANTHROPIC_DEFAULT_MODEL: model,
  };
}

interface ClaudeCodeBackendOptions {
  /** Model alias or id every session runs on, unless the target repo's settings name one. */
  model: string;
  /** Override the binary name. Defaults to `claude` (must be on PATH inside the container). */
  binary?: string;
}

/** The binary and exec env all of a backend's sessions share. */
interface ClaudeCli {
  binary: string;
  env: Readonly<Record<string, string>>;
}

export class ClaudeCodeBackend implements CodingBackend {
  #cli: ClaudeCli;

  constructor(opts: ClaudeCodeBackendOptions) {
    this.#cli = { binary: opts.binary ?? "claude", env: claudeEnv(opts.model) };
  }

  plan(ctx: BackendCallContext): AsyncIterable<CodingEvent> {
    const prompt = buildPlanPrompt(ctx.task, ctx.repo);
    return runClaudeSession(this.#cli, ctx, planFlags(ctx.repo), prompt, "plan");
  }

  execute(ctx: BackendCallContext, sessionId: string): AsyncIterable<CodingEvent> {
    if (!sessionId) {
      throw new Error(
        `ClaudeCodeBackend.execute called for task ${ctx.task.id} without a session id`,
      );
    }
    const prompt = buildExecutePrompt(ctx.repo);
    const flags = [...executeFlags(ctx.repo), "--resume", sessionId];
    return runClaudeSession(this.#cli, ctx, flags, prompt, "execute");
  }

  fix(ctx: BackendCallContext, fix: FixContext): AsyncIterable<CodingEvent> {
    const prompt = buildFixPrompt(ctx.task, ctx.repo, fix);
    return runClaudeSession(this.#cli, ctx, executeFlags(ctx.repo), prompt, "execute");
  }
}

/**
 * Shared CLI driver for plan and execute. Writes the user prompt as a
 * single stream-json frame, closes stdin (the documented graceful-shutdown
 * signal for `--input-format stream-json`), and streams events back until
 * the CLI exits. The sandbox is the security boundary — neither mode
 * passes `--permission-prompt-tool stdio`, so the CLI never opens a
 * bidirectional control channel and tool decisions are resolved inside
 * the container.
 *
 * `ctx.signal` disposes the exec when it aborts. An exec that disposal stops,
 * before or after its command starts, ends the session with `aborted`; one
 * that settled otherwise first keeps its failure.
 */
async function* runClaudeSession(
  cli: ClaudeCli,
  ctx: Pick<BackendCallContext, "container" | "signal" | "repo">,
  flags: readonly string[],
  prompt: string,
  mode: "plan" | "execute",
): AsyncIterable<CodingEvent> {
  const { container, signal, repo } = ctx;
  const env = repo.authorRunsCode ? cli.env : { ...cli.env, ...RESTRICTED_ENV };
  const started = await startClaude(container, { ...cli, env }, flags, signal);
  if (started.isErr()) {
    yield started.error;
    return;
  }
  const exec = started.value;
  if (!exec.stdin) throw new Error("ClaudeCodeBackend: stdin not attached");
  writeUserMessage(exec.stdin, prompt);
  exec.stdin.end();
  drainStderr(exec, mode);
  yield* parseClaudeStream(exec, mode, signal);
}

/** The CLI's exec, or `aborted` when `signal`'s abort disposed it before it started. */
async function startClaude(
  container: SandboxSession,
  cli: ClaudeCli,
  flags: readonly string[],
  signal: AbortSignal | undefined,
): Promise<Result<ExecStreamingHandle, Aborted>> {
  try {
    const exec = await container.execStreaming([cli.binary, ...flags], {
      attachStdin: true,
      env: cli.env,
      timeoutMs: CLAUDE_TOTAL_TIMEOUT_MS,
      idleTimeoutMs: CLAUDE_IDLE_TIMEOUT_MS,
      ...(signal !== undefined && { signal }),
    });
    return ok(exec);
  } catch (e) {
    if (startDisposedBy(signal, e)) return err(ABORTED);
    throw e;
  }
}

/**
 * Frame the prompt as a stream-json user message and write it. Both modes
 * close stdin immediately after this returns; the CLI treats stdin EOF as
 * the graceful shutdown signal under `--input-format stream-json`. The
 * contract is pinned by `claude-cli.integration.test.ts` (plan flow);
 * re-verify there at any CLI version bump.
 */
function writeUserMessage(stdin: Writable, prompt: string): void {
  const userMessage = {
    type: "user",
    message: { role: "user", content: prompt },
  };
  stdin.write(`${JSON.stringify(userMessage)}\n`);
}

/**
 * Drain stderr in the background — the CLI emits diagnostics here, and an
 * unconsumed PassThrough buffer would grow unbounded for the run duration.
 * Pipe each line to the logger at warn level (claude doesn't distinguish
 * severity on stderr; treating everything as warn surfaces issues without
 * being noisy in the success path).
 */
function drainStderr(exec: ExecStreamingHandle, mode: "plan" | "execute"): void {
  void (async () => {
    try {
      const splitter = exec.stderr.pipe(split2());
      for await (const line of splitter as AsyncIterable<string>) {
        const trimmed = line.trim();
        if (trimmed) log.warn({ stderr: trimmed, mode }, "claude stderr");
      }
    } catch (err) {
      log.warn({ err: describeError(err), mode }, "claude stderr drain error");
    }
  })();
}

/**
 * Parse the CLI's stdout into `CodingEvent`s. The only mode-specific
 * behavior is whether to accumulate text deltas for `plan_ready` (plan)
 * vs let them stream by (execute).
 */
async function* parseClaudeStream(
  exec: ExecStreamingHandle,
  mode: "plan" | "execute",
  signal: AbortSignal | undefined,
): AsyncIterable<CodingEvent> {
  let textBuf = "";
  let usage: BackendUsage | undefined;
  let resultIsError = false;
  let errorText: string | undefined;
  let usageLimited = false;
  // From the last refusal: an earlier one's window may have renewed since.
  let limitResetsAt: Date | null = null;
  let sessionEmitted = false;
  // Tool-use blocks are surfaced from the consolidated `assistant` message
  // (which arrives once Claude finishes that turn) rather than from
  // stream_event content_block_start frames — by the time the consolidated
  // message lands, `input` is fully assembled, whereas partial-message
  // frames stream input_json_delta fragments we'd have to reassemble.
  // `seenToolUseIds` dedupes against the same tool_use being echoed in a
  // later `result.message` payload (Anthropic occasionally repeats blocks).
  // Plus a tool_use_id → name map: tool_result blocks only carry
  // tool_use_id (Anthropic's stream-json schema doesn't repeat the name
  // on the result), so we resolve the human-readable name from the prior
  // tool_use block when emitting the `tool_result` event.
  const seenToolUseIds = new Set<string>();
  const seenToolResultIds = new Set<string>();
  const toolUseNames = new Map<string, string>();

  for await (const raw of readJsonl(exec.stdout)) {
    const parsed = ClaudeEventSchema.safeParse(raw);
    if (!parsed.success) continue;
    const event = parsed.data;

    if (event.type === "system") {
      if (event.subtype === "model_fallback") {
        log.warn({ mode, notice: event.content }, "claude switched models");
      }
      if (event.subtype === "init" && event.session_id && !sessionEmitted) {
        sessionEmitted = true;
        yield { kind: "session_started", sessionId: event.session_id };
      }
      continue;
    }

    if (event.type === "stream_event") {
      const delta = event.event?.delta;
      if (
        event.event?.type === "content_block_delta" &&
        delta?.type === "text_delta" &&
        typeof delta.text === "string"
      ) {
        // Only accumulate in plan mode — the buffer is read by the
        // result event to emit `plan_ready`. Execute-mode narration can
        // run for tens of minutes and produce megabytes of text; keeping
        // the whole buffer in memory until completion is wasteful when
        // we never look at it.
        if (mode === "plan") textBuf += delta.text;
        yield { kind: "text_delta", text: delta.text };
      }
      continue;
    }

    if (event.type === "assistant") {
      for (const raw of event.message?.content ?? []) {
        const block = ToolUseBlockSchema.safeParse(raw);
        if (!block.success) continue;
        // Always record the id→name mapping so a delayed tool_use block
        // can still resolve. seenToolUseIds gates the user-visible
        // `tool_call` emit (no duplicate calls); the name map persists
        // either way.
        toolUseNames.set(block.data.id, block.data.name);
        if (seenToolUseIds.has(block.data.id)) continue;
        seenToolUseIds.add(block.data.id);
        yield { kind: "tool_call", tool: block.data.name, input: block.data.input };
      }
      continue;
    }

    if (event.type === "user") {
      for (const raw of event.message?.content ?? []) {
        const block = ToolResultBlockSchema.safeParse(raw);
        if (!block.success) continue;
        if (seenToolResultIds.has(block.data.tool_use_id)) continue;
        seenToolResultIds.add(block.data.tool_use_id);
        // Resolve the human-readable name from the prior tool_use block.
        // Fall back to the opaque id if we somehow saw the result before
        // its corresponding tool_use (shouldn't happen — Anthropic emits
        // them in order — but cheap defensive fallback).
        const toolName = toolUseNames.get(block.data.tool_use_id) ?? block.data.tool_use_id;
        yield {
          kind: "tool_result",
          tool: toolName,
          ok: block.data.is_error !== true,
          ...(typeof block.data.content === "string" && { summary: block.data.content }),
        };
      }
      continue;
    }

    if (event.type === "rate_limit_event") {
      const { status, resetsAt } = event.rate_limit_info;
      if (status === "rejected") {
        limitResetsAt = resetsAt === undefined ? null : new Date(resetsAt * 1000);
      }
      continue;
    }

    if (event.type === "result") {
      resultIsError = event.is_error === true;
      usageLimited = resultIsError && event.api_error === USAGE_LIMIT_REACHED;
      errorText = resultIsError ? (event.result ?? event.errors?.join("; ")) : undefined;
      usage = {
        ...(event.usage?.input_tokens != null && { inputTokens: event.usage.input_tokens }),
        ...(event.usage?.output_tokens != null && { outputTokens: event.usage.output_tokens }),
        ...(event.total_cost_usd != null && { costUsd: event.total_cost_usd }),
      };
      // Plan mode: `--include-partial-messages` already streamed every text
      // delta; the accumulated buffer IS the plan. Execute mode: text deltas
      // are progress narration, not a structured artifact, so we don't emit
      // plan_ready (the orchestrator persists the diff out-of-band).
      if (mode === "plan" && !resultIsError && textBuf.length > 0) {
        yield { kind: "plan_ready", plan: textBuf };
      }
    }
  }

  const exited = await exec.exited;
  if (exited.isErr() && disposedBy(signal, exited.error)) {
    yield ABORTED;
    return;
  }
  const { exitCode } = unwrapExit(exited);
  yield {
    kind: "complete",
    exitCode,
    isError: resultIsError || exitCode !== 0,
    ...(errorText && { errorText }),
    ...(usageLimited && { usageLimit: { resetsAt: limitResetsAt } }),
    ...(usage && { usage }),
  };
}
