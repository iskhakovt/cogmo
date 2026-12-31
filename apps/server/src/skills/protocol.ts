import { z } from "zod";
import { CtxErrorKindSchema } from "./ctx-contract.js";
import type { SkillRunErrorKind } from "./store/index.js";
import { SkillSuppressionSchema } from "./types.js";

/**
 * Worker JSON-RPC protocol — transport-agnostic message shapes used by the
 * wasm (IPC to a forked child process) and container (NDJSON over the
 * supervisor's stdin/stdout) workers. Tasks and ctx calls correlate by
 * `id`; every ctx message also names the task it belongs to. See
 * `design/skills-runtime.md` → Protocol.
 */

/**
 * Container supervisor protocol version. The supervisor announces it in
 * `supervisor_ready`; the worker refuses a supervisor announcing anything
 * else. Bump with `PROTOCOL_VERSION` in
 * `packages/skills-runtime/src/cogmo_skills_runtime/supervisor.py` on a protocol
 * change, and when the host comes to run something new in the image.
 */
export const SUPERVISOR_PROTOCOL_VERSION = 10;

/**
 * The skills image's runtime interpreter, named by path so that it doesn't
 * depend on an exec's `PATH`: the base image's `python3` has no
 * `cogmo_skills_runtime`.
 */
export const RUNTIME_PYTHON = "/opt/cogmo-skills/.venv/bin/python3";

/**
 * The loopback port the egress bridge listens on inside a skills session,
 * which a session's proxy variables name (design/skills-egress.md → Session socket).
 * `protocol.test.ts` holds it equal to the bridge's own constant.
 */
export const EGRESS_BRIDGE_PORT = 3128;

/** Container tier only: the supervisor's first frame, announcing its protocol version. */
export const SupervisorReadySchema = z.object({
  type: z.literal("supervisor_ready"),
  protocolVersion: z.number().int(),
});

/** Wasm tier only: the Pyodide worker's first frame once it has loaded. */
const WorkerReadySchema = z.object({ type: z.literal("ready") });

/** Wasm tier only: the Pyodide worker's first frame when it failed to load. */
const WorkerFatalSchema = z.object({ type: z.literal("fatal"), error: z.string() });

/**
 * The run a task belongs to, which `ctx.run()` returns: its id, and the
 * invocation's logical key (the caller's idempotency key, else the run id).
 */
const TaskRunSchema = z.object({ id: z.string().min(1), key: z.string().min(1) });
export type TaskRun = z.infer<typeof TaskRunSchema>;

export const TaskInvokeSchema = z.object({
  type: z.literal("task_invoke"),
  id: z.string().min(1),
  run: TaskRunSchema,
  /** Skill name — informational; surfaced in worker logs. */
  skill: z.string().min(1),
  inputs: z.unknown(),
  /**
   * Skill source. The wasm tier (Pyodide) reads it through the runner's
   * `__skill_body__` global — pre-baked at exec time, so the field is
   * accepted but ignored. The container tier takes the body from here for every task
   * because the supervisor is long-lived across tasks and can't pre-bake
   * any one body.
   */
  body: z.string().optional(),
  /**
   * Per-task isolation hint from the manifest. The wasm tier ignores it (single-
   * heap WASM). The container tier retires the worker after a `recycle` task, and the
   * pool replaces it. `subinterpreter` is reserved for a future runtime; it
   * behaves like the default process-per-task isolation.
   */
  isolation: z.enum(["subinterpreter", "recycle"]).optional(),
  /** Wall-clock cap in seconds, enforced by the task's relay inside the container. */
  wallClockS: z.number().positive().optional(),
  /**
   * sha256 of `requirements.lock`. When present, the container task process
   * activates `/skill-venvs/<lockfileHash>-<ABI tag>/` before
   * running the skill — sets `VIRTUAL_ENV`, prepends `<venv>/bin` to
   * PATH, prepends `<venv>/lib/pythonX.Y/site-packages` to `sys.path`.
   * The supervisor's own runtime venv (where `cogmo_skills_runtime` lives)
   * stays unchanged.
   *
   * The task process constructs the path from the hash + its own
   * `python_abi_tag()` (`cogmo_skills_runtime.abi`) so an image upgrade
   * that changes Python minor (e.g. `python:3.14-slim` ->
   * `python:3.15-slim`) automatically routes to a fresh `<hash>-py3.15/`
   * venv, and so does one on another architecture; the stale
   * `<hash>-py3.14/` dir is reaped by the per-hash sweep
   * on its next cron tick. Host doesn't need to know the image's Python
   * ABI -- the task process + populate script (same image, same runtime)
   * agree by construction.
   *
   * Set by the host once the venv is there (`isVenvReady`, deps.ts), when the
   * skill declares dependencies. Absent for skills with empty
   * `dependencies` — the task runs against the stdlib and the runtime's
   * pydantic.
   *
   * The wasm tier (Pyodide) ignores this field: its child installs the
   * packages it was forked with, before the handshake.
   */
  // Zod surfaces the failing value via `error.issues[i].input` on
  // parse failure — the message stays terse; debug consumers reach
  // for the value through the issue envelope.
  lockfileHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "lockfileHash must be sha256 hex")
    .optional(),
  /**
   * Container tier only: what the task process adds to its own environment
   * before the skill loads. It holds the run's egress credential, in the
   * proxy variables, so it is never logged, and the supervisor and other
   * tasks never have it in theirs.
   */
  env: z.record(z.string(), z.string()).optional(),
});
export type TaskInvoke = z.infer<typeof TaskInvokeSchema>;

/**
 * Optional rusage block the runtime contributes back to the host. The container tier's
 * `runner.py` populates `peakMemoryBytes` from `getrusage(RUSAGE_SELF)`
 * just before emitting `task_result`; the wasm tier (Pyodide WASM) leaves it
 * unset because `getrusage` is process-wide and would inflate under
 * concurrent workers. Synthesised outcomes — the relay's `task_result`
 * (wall-clock kill, task process died) and the state machine's
 * `exited_without_result` — also leave it unset. The host fills in
 * `wallClockMs` separately and writes the combined blob to
 * `skill_runs.resource_usage`.
 *
 * Boundary translation: this protocol schema uses `.optional()` (field
 * may be absent on the wire) while the storage schema
 * `SkillRunResourceUsageSchema` uses `.nullable()` (field must be
 * present, may be null). `executeRun` (`invoke/execute-run.ts`) bridges the two with
 * `result.rusage?.peakMemoryBytes ?? null` — wire-absence + wasm +
 * synthesised-result all collapse to the same `null` on disk.
 */
const RuntimeRusageSchema = z.object({
  peakMemoryBytes: z.number().int().nonnegative().optional(),
});
export type RuntimeRusage = z.infer<typeof RuntimeRusageSchema>;

const TaskResultOkSchema = z.object({
  type: z.literal("task_result"),
  id: z.string().min(1),
  ok: z.literal(true),
  output: z.unknown(),
  rusage: RuntimeRusageSchema.optional(),
});
/**
 * The run error kinds a worker reports in a failed `task_result`
 * (design/skills-runs.md → Run failures → who decides each kind): the runner's
 * `load_failed`, `skill_raised`, `memory_exceeded` and `output_invalid`, a
 * refused `Input`'s `input_invalid`, a `SkillError`'s `skill_failed` and
 * `skill_retryable`, and the relay's and the task process's own.
 */
const WORKER_ERROR_KINDS = [
  "load_failed",
  "input_invalid",
  "skill_raised",
  "skill_failed",
  "skill_retryable",
  "memory_exceeded",
  "output_invalid",
  "wall_clock_exceeded",
  "runtime_unavailable",
  "dependency_unavailable",
] as const satisfies readonly SkillRunErrorKind[];

/**
 * The kinds a task's outcome can carry: a worker's; `result_lost`, which a
 * runtime host gives a task it sent that reported nothing; or
 * `egress_unavailable`, for one the container host did not send because the
 * egress proxy it needs is not answering, or no worker is known to trust its CA.
 */
export type TaskErrorKind = WorkerErrorKind | "result_lost" | "egress_unavailable";

/** A kind a worker reports on the wire. */
export type WorkerErrorKind = (typeof WORKER_ERROR_KINDS)[number];

const TaskResultErrSchema = z.object({
  type: z.literal("task_result"),
  id: z.string().min(1),
  ok: z.literal(false),
  errorKind: z.enum(WORKER_ERROR_KINDS),
  error: z.string(),
  rusage: RuntimeRusageSchema.optional(),
});
/**
 * An `output_invalid` that keeps what the skill returned, which JSON carries
 * but its `Output` model refused (design/skills-runs.md → Run failures).
 */
const TaskResultKeptOutputSchema = TaskResultErrSchema.extend({
  errorKind: z.literal("output_invalid"),
  output: z.unknown(),
});
export const TaskResultSchema = z.union([
  TaskResultOkSchema,
  TaskResultKeptOutputSchema,
  TaskResultErrSchema,
]);
export type TaskResult = z.infer<typeof TaskResultSchema>;

/** A task's result as a host hands it to the runner: the wire result without its framing. */
export type TaskOutcome =
  | { ok: true; output?: unknown; rusage?: RuntimeRusage }
  | {
      ok: false;
      errorKind: Exclude<TaskErrorKind, "output_invalid">;
      error: string;
      rusage?: RuntimeRusage;
    }
  | {
      ok: false;
      errorKind: "output_invalid";
      error: string;
      /** What the skill returned, when its worker kept it. */
      output?: unknown;
      rusage?: RuntimeRusage;
    };

/** The task's outcome without its framing. */
export function fromTaskResult(result: TaskResult): TaskOutcome {
  return {
    ...(result.ok
      ? { ok: true, output: result.output }
      : {
          ok: false,
          errorKind: result.errorKind,
          error: result.error,
          ...("output" in result && { output: result.output }),
        }),
    ...(result.rusage !== undefined && { rusage: result.rusage }),
  };
}

/**
 * Asked by a runtime immediately before it sends `task_invoke`: `send` once
 * the run row is at `dispatched`, `withhold` when the sweeper finished the
 * run first, and the task must not be sent (design/skills-runs.md → Stuck runs).
 */
export type DispatchGate = () => Promise<DispatchDecision>;
export type DispatchDecision = { kind: "send" } | { kind: "withhold" };

/** What a runtime returns for a task its gate withheld: nothing was sent. */
export function withheldOutcome(): TaskOutcome {
  return {
    ok: false,
    errorKind: "runtime_unavailable",
    error: "task withheld: its run was finished before dispatch",
  };
}

export const CtxCallSchema = z.object({
  type: z.literal("ctx_call"),
  /**
   * The task that issued the call. Set by the side that knows which task
   * it is running — the container relay, the wasm worker's bridge — never
   * by skill code. The dispatcher serves a call only for the running task.
   */
  taskId: z.string().min(1),
  id: z.string().min(1),
  /** Dotted RPC name: `secrets.get`, `memory.recall`, `now`, etc. */
  method: z.string().min(1),
  args: z.unknown(),
});
export type CtxCall = z.infer<typeof CtxCallSchema>;

const CtxResultOkSchema = z.object({
  type: z.literal("ctx_result"),
  /** Echoes the call's `taskId`; the container relay delivers only its own task's results. */
  taskId: z.string().min(1),
  id: z.string().min(1),
  ok: z.literal(true),
  value: z.unknown(),
});
const CtxResultErrSchema = z.object({
  type: z.literal("ctx_result"),
  taskId: z.string().min(1),
  id: z.string().min(1),
  ok: z.literal(false),
  /** Raised in the skill as `CtxError.kind`. */
  errorKind: CtxErrorKindSchema,
  message: z.string(),
});
export const CtxResultSchema = z.union([CtxResultOkSchema, CtxResultErrSchema]);
export type CtxResult = z.infer<typeof CtxResultSchema>;

/**
 * Every process the task started has been killed and reaped; the worker is
 * reusable only after it. The container supervisor sends it after the task's
 * `task_result`, or in place of one when the task's relay died first. The wasm tier
 * never sends it: its IPC transport yields one after each `task_result`.
 */
export const TaskExitedSchema = z.object({
  type: z.literal("task_exited"),
  id: z.string().min(1),
});
export type TaskExited = z.infer<typeof TaskExitedSchema>;

/**
 * The one reply of register's schema import, on either tier: the skill's
 * `Input` and `Output` JSON Schemas, null for a model it does not define;
 * `schema_failed` when the skill did not load or a model could not be
 * described; `fatal` when the import's runtime did not start (a wasm child's
 * boot, a container's skill venv). The host parses each schema further
 * (design/skills.md → Contracts).
 */
export const SchemaImportReplySchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("schemas"),
    inputs: z.record(z.string(), z.unknown()).nullable(),
    outputs: z.record(z.string(), z.unknown()).nullable(),
  }),
  z.object({ type: z.literal("schema_failed"), error: z.string() }),
  z.object({ type: z.literal("fatal"), error: z.string() }),
]);
export type SchemaImportReply = z.infer<typeof SchemaImportReplySchema>;

/**
 * Register's CPython checks' request, which `cogmo_skills_runtime.check`
 * reads on stdin: `skill.py`, `test_skill.py` or null without one, the
 * manifest's `dependencies` and the hash of the lockfile whose venv holds
 * them, null without dependencies (design/skills-deploy.md → Register-time CPython
 * checks, Register-time tests → The file's checks).
 */
export const CheckRequestSchema = z.object({
  body: z.string(),
  testBody: z.string().nullable(),
  dependencies: z.array(z.string().min(1)),
  lockfileHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "lockfileHash must be sha256 hex")
    .nullable(),
});
export type CheckRequest = z.infer<typeof CheckRequestSchema>;

/** The CPython checks, in the order a reply reports them. */
const CPYTHON_CHECK_IDS = [
  "syntax",
  "ruff",
  "format",
  "pyrefly",
  "imports",
  "suppression",
] as const;

const CheckFindingFields = {
  id: z.enum(CPYTHON_CHECK_IDS),
  // Literals, not `skill-source.ts`'s names: the wasm child bundles this
  // module, and that module's imports break the bundle.
  file: z.enum(["skill.py", "test_skill.py"]).optional(),
  message: z.string().min(1),
};

/**
 * One CPython check's finding in `file`, which an image older than the test
 * file's checks leaves absent for `skill.py`. Lines are 1-based; columns are
 * 1-based UTF-16 code units, as the register-time gates count them. Both are
 * null for a finding about the file, and the column alone where the tool
 * names no column; a column never stands without its line.
 */
const CheckFindingSchema = z.union([
  z.object({
    ...CheckFindingFields,
    line: z.number().int().positive(),
    column: z.number().int().positive().nullable(),
  }),
  z.object({ ...CheckFindingFields, line: z.null(), column: z.null() }),
]);
export type CheckFinding = z.infer<typeof CheckFindingSchema>;

/**
 * The one reply of register's CPython checks: every check's findings, empty
 * for files that pass, the suppressions `skill.py` carries, the release
 * version the image baked beside its toolchain, and `testRunner`, absent from
 * an image older than `cogmo_skills_runtime.skill_tests`; `fatal` when a
 * check could not run (a tool's failure status, a skill venv that is
 * missing).
 */
export const CheckReplySchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("check_findings"),
    findings: z.array(CheckFindingSchema),
    suppressions: z.array(SkillSuppressionSchema),
    toolchainVersion: z.string().min(1),
    testRunner: z.literal(true).optional(),
  }),
  z.object({ type: z.literal("fatal"), error: z.string() }),
]);

/**
 * The request `cogmo_skills_runtime.skill_tests` reads on stdin: the skill's
 * files at the tip, as `.cogmo/verify`'s run sees them in `skills/<name>/`,
 * and the hash of the lockfile whose venv holds its dependencies, null
 * without (design/skills-deploy.md → Register-time tests).
 */
export const SkillTestsRequestSchema = z.object({
  files: z.object({
    "SKILL.md": z.string(),
    "skill.py": z.string(),
    "test_skill.py": z.string(),
    "requirements.lock": z.string().optional(),
  }),
  lockfileHash: CheckRequestSchema.shape.lockfileHash,
});
export type SkillTestsRequest = z.infer<typeof SkillTestsRequestSchema>;

/**
 * One finding of a skill's tests in `test_skill.py`: a test's, its message
 * leading with the test's name, at the test's 1-based line; or the run's,
 * with no line.
 */
const TestFindingSchema = z.object({
  line: z.number().int().positive().nullable(),
  message: z.string().min(1),
});
export type TestFinding = z.infer<typeof TestFindingSchema>;

/**
 * The one reply of a skill's tests: the findings, none for a pass, and the
 * count of tests pytest's report holds; `fatal` when the suite could not run
 * (a skill venv that is missing, a usage error).
 */
export const SkillTestsReplySchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("test_findings"),
    findings: z.array(TestFindingSchema),
    count: z.number().int().nonnegative(),
  }),
  z.object({ type: z.literal("fatal"), error: z.string() }),
]);

/** Every frame a worker sends the host. A worker's first frame is its handshake. */
export const WorkerMessageSchema = z.union([
  SupervisorReadySchema,
  WorkerReadySchema,
  WorkerFatalSchema,
  TaskResultSchema,
  TaskExitedSchema,
  CtxCallSchema,
]);
export type WorkerMessage = z.infer<typeof WorkerMessageSchema>;

/** Every frame the host sends a worker. */
export type HostMessage = TaskInvoke | CtxResult;
