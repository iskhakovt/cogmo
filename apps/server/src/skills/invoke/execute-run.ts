import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { McpStore } from "../../mcp/store/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { loggableError } from "../../util/loggable-error.js";
import { truncate } from "../../util/string.js";
import { DefaultCtxHandler } from "../ctx-handler.js";
import { type DirectCtxHttpOptions, directCtxHttp } from "../ctx-http.js";
import type { RunEgress } from "../egress/run-egress.js";
import type { DispatchDecision, DispatchGate, TaskOutcome } from "../protocol.js";
import type { SkillRunAs } from "../run-as.js";
import type { SkillSourceCacheEntry } from "../source-cache.js";
import type {
  ExecutedOutcome,
  ExecuteRunTransition,
  SkillRow,
  SkillRunRow,
  SkillStore,
} from "../store/index.js";
import type { SkillRunResourceUsage } from "../types.js";
import { wallClockSOf } from "../wall-clock.js";
import { dispatchDeadline, dispatchRun } from "./dispatch-run.js";
import { failBeforeDispatch } from "./fail-before-dispatch.js";
import { dispatchToRuntime, type RuntimeConfig, type SkillRuntime } from "./runtime.js";

const log = logger.child({ component: "skills.runner" });

/** How much of an outcome the sweeper beat is logged. */
const DISCARDED_LOG_CHARS = 2000;

export interface ExecuteRunDeps {
  store: SkillStore;
  runInTx: Transactor;
  secretsStore: SecretsStore;
  /** Says which secrets are a private tool server's, which no skill gets. */
  mcpStore: Pick<McpStore, "listServers">;
  /** IANA timezone: `ctx.user().timezone`. */
  userTimezone: string;
  runtime: RuntimeConfig;
  /** The network `ctx.http` reaches without `egress`; unset for real DNS and the global `fetch`. */
  ctxHttp: Required<Pick<DirectCtxHttpOptions, "resolveHost" | "fetch">> | undefined;
  /** The egress proxy, then `ctx.http`'s only way out; unset where it is off. */
  egress: RunEgress | undefined;
}

/** Where a run's dispatch gate stands: not asked, or what it answered. */
type GateState = { kind: "not_asked" } | DispatchDecision;

/** What executing a run left: the outcome it recorded, or the sweeper's finish it lost to. */
export type ExecuteRunResult =
  { kind: "executed"; outcome: ExecutedOutcome } | { kind: "swept"; row: SkillRunRow };

/**
 * Run the skill body on `runtime` and record what it produced. The runtime
 * moves the row `started → dispatched` through the gate immediately before
 * it sends the task; a task it sent is recorded `dispatched → executed`, and
 * one it never sent goes through `failBeforeDispatch`. The body is the
 * non-idempotent, side-effecting part of a run, so nothing replays it.
 */
export async function executeRun(
  deps: ExecuteRunDeps,
  args: {
    run: { id: string; key: string; createdAt: Date };
    skill: SkillRow;
    cached: SkillSourceCacheEntry;
    inputs: unknown;
    runAs: SkillRunAs;
    runtime: SkillRuntime;
  },
): Promise<ExecuteRunResult> {
  const { run, skill, cached, runAs } = args;
  const egress = deps.egress?.open(run.id);
  const ctxHandler = new DefaultCtxHandler({
    manifest: cached.manifest,
    runId: run.id,
    user: { id: runAs.userId, timezone: deps.userTimezone },
    secretsStore: deps.secretsStore,
    mcpStore: deps.mcpStore,
    runInTx: deps.runInTx,
    service: runAs.service,
    recordContextCall: (call) => deps.runInTx((tx) => deps.store.recordContextCall(tx, call)),
    http:
      egress?.http ??
      directCtxHttp({
        allow: cached.manifest.network?.allow ?? [],
        // Named fields, not a spread: a wider object is assignable to the
        // option's type, and an `allow` it carried would override the manifest's.
        ...(deps.ctxHttp && {
          resolveHost: deps.ctxHttp.resolveHost,
          fetch: deps.ctxHttp.fetch,
        }),
      }),
    secretIssued: (value) => egress?.secretIssued(value),
    placeholder: egress?.placeholder,
    egressMask: egress?.mask,
  });

  // What the runtime's gate answered, which decides the transition that
  // records the outcome. A holder, not a `let`: the gate sets it from a
  // callback, which narrowing does not see.
  const gate: { state: GateState } = { state: { kind: "not_asked" } };
  // One wall clock for the runtime to enforce and the deadline to count from.
  const wallClockS = wallClockSOf(skill.tier, cached.manifest.resources);
  const dispatch: DispatchGate = async () => {
    const decision = await dispatchRun(deps, {
      runId: run.id,
      deadlineAt: dispatchDeadline(new Date(), wallClockS),
    });
    gate.state = decision;
    return decision;
  };

  const result = await dispatchToRuntime(deps.runtime, args.runtime, {
    skill,
    cached,
    inputs: args.inputs,
    ctxHandler,
    taskId: run.id,
    run: { id: run.id, key: run.key },
    dispatch,
    wallClockS,
  }).finally(() => egress?.close());
  const finishedAt = new Date();
  // `wallClockMs` is always derived from the host-side timestamps;
  // `peakMemoryBytes` rides whatever the runtime contributed via
  // `result.rusage` (container populates it from `getrusage`, wasm leaves it
  // unset and we store null).
  const resourceUsage = {
    wallClockMs: Math.max(0, finishedAt.getTime() - run.createdAt.getTime()),
    peakMemoryBytes: result.rusage?.peakMemoryBytes ?? null,
  };
  const write = { id: run.id, resourceUsage, finishedAt };
  const { outcome, transition } = await match(gate.state)
    .returnType<Promise<{ outcome: ExecutedOutcome; transition: ExecuteRunTransition }>>()
    .with({ kind: "send" }, async () => {
      const outcome = executedOutcomeOfTask(result);
      const networked = cached.manifest.network !== undefined;
      return recordExecuted(deps, {
        ...write,
        outcome: networked ? await blameEgress(deps.egress, run.id, outcome) : outcome,
      });
    })
    .with({ kind: P.union("not_asked", "withhold") }, () =>
      failBeforeDispatch(deps, { ...write, result }),
    )
    .exhaustive();
  return match(transition)
    .returnType<ExecuteRunResult>()
    .with({ kind: "transitioned" }, () => ({ kind: "executed", outcome }))
    .with({ kind: "swept" }, ({ row }) => {
      log.warn(
        {
          runId: run.id,
          skillName: skill.name,
          errorKind: row.errorKind,
          discarded: truncate(JSON.stringify(outcome), DISCARDED_LOG_CHARS),
        },
        "skill run was swept before its outcome was recorded; discarding the outcome",
      );
      return { kind: "swept", row };
    })
    .exhaustive();
}

/** Record a dispatched task's outcome: `dispatched → executed`. */
async function recordExecuted(
  deps: Pick<ExecuteRunDeps, "store" | "runInTx">,
  args: {
    id: string;
    outcome: ExecutedOutcome;
    resourceUsage: SkillRunResourceUsage;
    finishedAt: Date;
  },
): Promise<{ outcome: ExecutedOutcome; transition: ExecuteRunTransition }> {
  const transition = await deps.runInTx((tx) => deps.store.transitionToExecuted(tx, args));
  return { outcome: args.outcome, transition };
}

/**
 * `outcome`, or in place of an error of the skill's own what its requests failed
 * for: `credential_unavailable` when the proxy had no value for a bound secret,
 * `egress_unavailable` when the proxy is down. A skill sees either only as failed
 * requests, whatever it raises for them (design/skills-runs.md → Run failures).
 */
async function blameEgress(
  egress: RunEgress | undefined,
  runId: string,
  outcome: ExecutedOutcome,
): Promise<ExecutedOutcome> {
  if (egress === undefined || outcome.kind === "output") return outcome;
  const { kind, message } = outcome.error;
  const skillsOwn = match(kind)
    .with("skill_raised", "skill_failed", "skill_retryable", "wall_clock_exceeded", () => true)
    .with(
      "output_invalid",
      "load_failed",
      "memory_exceeded",
      "input_invalid",
      "runtime_unavailable",
      "dependency_unavailable",
      "egress_unavailable",
      "credential_unavailable",
      "host_lost",
      "result_lost",
      "unknown",
      "fire_skipped",
      () => false,
    )
    .exhaustive();
  if (!skillsOwn) return outcome;
  const unavailable = await egress.unavailableSecrets(runId).catch((err: unknown) => {
    // What the skill ended with is known, and is what the run records then.
    log.warn({ err: loggableError(err), runId }, "could not read a run's refused secrets");
    return [];
  });
  if (unavailable.length > 0) {
    return {
      kind: "error",
      error: {
        kind: "credential_unavailable",
        message:
          `the egress proxy had no usable value for ${unavailable.join(", ")}; ` +
          `the skill ended with: ${message}`,
      },
    };
  }
  if (await egress.healthy()) return outcome;
  return {
    kind: "error",
    error: {
      kind: "egress_unavailable",
      message: `the egress proxy is not answering; the skill ended with: ${message}`,
    },
  };
}

/** A task's outcome as the `executed` row records it. */
function executedOutcomeOfTask(result: TaskOutcome): ExecutedOutcome {
  return (
    match(result)
      .returnType<ExecutedOutcome>()
      .with({ ok: true }, ({ output }) => ({ kind: "output", output: output ?? null }))
      // An `output_invalid` keeps the output its worker kept: what an `Output`
      // model refused, when JSON carried it.
      .with({ ok: false, errorKind: "output_invalid" }, ({ errorKind, error, output }) => ({
        kind: "error",
        error: { kind: errorKind, message: error, output: output ?? null },
      }))
      .with({ ok: false, errorKind: P.not("output_invalid") }, ({ errorKind, error }) => ({
        kind: "error",
        error: { kind: errorKind, message: error },
      }))
      .exhaustive()
  );
}
