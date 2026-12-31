import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { McpStore } from "../../mcp/store/index.js";
import type { SessionSandbox } from "../../sandbox/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import type { DirectCtxHttpOptions } from "../ctx-http.js";
import type { RunEgress } from "../egress/run-egress.js";
import type { SkillInvokeRejection } from "../invoke-rejection.js";
import type { SkillRunAs } from "../run-as.js";
import {
  type SkillSourceCache,
  type SkillSourceCacheEntry,
  schemaIssues,
} from "../source-cache.js";
import type { SkillRunTrigger, SkillStore } from "../store/index.js";
import { describeWasmPackagesError } from "../worker-wasm/wasm.js";
import { executeRun } from "./execute-run.js";
import { finishRun } from "./finish-run.js";
import { finishedVerdictOf, reconstructFinishedResult, type SkillRunResult } from "./run-result.js";
import { planRuntime, type RuntimeConfig, type RuntimePlan, type SkillRuntime } from "./runtime.js";
import { type ClaimRun, startRun } from "./start-run.js";
import type { LazyWarmPool } from "./warm-pool.js";

const log = logger.child({ component: "skills.runner" });

/** What an invocation reaches: the run rows, the source cache, the runtimes. */
export interface InvokeDeps {
  store: SkillStore;
  runInTx: Transactor;
  /** Records the message a scheduled run's result owes. */
  owedEvents: Pick<OwedEventStore, "record">;
  secretsStore: SecretsStore;
  /** Says which secrets are a private tool server's, which no skill gets. */
  mcpStore: Pick<McpStore, "listServers">;
  /** IANA timezone: `ctx.user().timezone`. */
  userTimezone: string;
  sourceCache: SkillSourceCache;
  /** Container sandbox; unset leaves container skills unavailable. */
  sandbox: SessionSandbox | undefined;
  warmPool: LazyWarmPool;
  runtime: RuntimeConfig;
  /** The network `ctx.http` reaches without `egress`; unset for real DNS and the global `fetch`. */
  ctxHttp: Required<Pick<DirectCtxHttpOptions, "resolveHost" | "fetch">> | undefined;
  /** The egress proxy, then `ctx.http`'s only way out; unset where it is off. */
  egress: RunEgress | undefined;
}

export interface InvokeArgs {
  name: string;
  inputs: unknown;
  trigger?: SkillRunTrigger;
  idempotencyKey?: string;
  runAs: SkillRunAs;
  /** Claims the cron fire a keyed run is for; a refusal rejects the invocation. */
  claim?: ClaimRun;
  /**
   * The caller's cancellation, checked immediately before the run row is
   * written: an aborted attempt throws its reason and writes no row.
   */
  signal?: AbortSignal;
}

/**
 * Run a skill once. Pre-flight reads reject before any DB write; then the run
 * row's recovery point decides what is left to do (`startRun`): execute and
 * finish, finish only, replay a settled result, or refuse an attempt in flight.
 */
export async function invokeSkill(
  deps: InvokeDeps,
  opts: InvokeArgs,
): Promise<Result<SkillRunResult, SkillInvokeRejection>> {
  // Empty-string idempotency keys would all collide on the UNIQUE
  // constraint as if they were the same key. Keys are built by code,
  // never taken from input, so an empty one is a caller bug.
  if (opts.idempotencyKey === "") {
    throw new Error(
      `invoke: idempotencyKey must be non-empty when provided (skill '${opts.name}')`,
    );
  }

  // --- Pre-flight (cheap, idempotent reads; re-runs freely on retry) ---
  // A rejection here precedes any DB write.
  const name = opts.name;
  const skill = await deps.runInTx((tx) => deps.store.getSkillByName(tx, name));
  if (!skill) return err({ kind: "not_found", name });
  if (skill.disabled) return err({ kind: "disabled", name });

  const cached = await deps.sourceCache.load(skill);

  if (!cached.inputsValidator(opts.inputs)) {
    return err({ kind: "invalid_inputs", name, issues: schemaIssues(cached.inputsValidator) });
  }

  const plan = planRuntime(skill.tier, cached.manifest, deps.sandbox);
  if (plan === null) return err({ kind: "sandbox_unavailable", name });

  const trigger: SkillRunTrigger = opts.trigger ?? "manual";
  const { idempotencyKey } = opts;

  // The runtime is prepared before the run row is written: wasm packages
  // the host cannot provide, or a warm pool that can't start, leave no row
  // behind, so a keyed retry runs the skill rather than replaying a failure
  // no skill code produced or refusing a `started` row as in flight. A key
  // that already has a row is a replay, which recovery settles without a
  // runtime.
  const keyed = await hasKeyedRun(deps, idempotencyKey);
  const prepared: Result<SkillRuntime | undefined, SkillInvokeRejection> = keyed
    ? ok(undefined)
    : await prepareRuntime(deps, { name, plan, cached });
  if (prepared.isErr()) return err(prepared.error);
  const runtime = prepared.value;

  // An attempt its caller abandoned while it prepared (a cron fire's attempt
  // past its heartbeat timeout) starts no run.
  opts.signal?.throwIfAborted();
  const start = await startRun(deps, {
    skillId: skill.id,
    trigger,
    inputs: opts.inputs,
    gitSha: skill.gitSha,
    runAs: { userId: opts.runAs.userId, profileId: opts.runAs.profileId },
    ...(idempotencyKey !== undefined && { idempotencyKey }),
    ...(opts.claim !== undefined && { claim: opts.claim }),
  });
  const logFields = {
    skillName: name,
    tier: skill.tier,
    trigger,
    ...(idempotencyKey !== undefined && { idempotencyKey }),
  };

  return match(start)
    .returnType<Promise<Result<SkillRunResult, SkillInvokeRejection>>>()
    .with({ kind: "replay" }, async ({ result }) => {
      log.info(
        { runId: result.runId, ...logFields },
        "replaying cached terminal skill run (recovery_point=finished)",
      );
      return ok(result);
    })
    .with({ kind: "refused" }, async ({ refusal }) => err({ kind: "fire_refused", name, refusal }))
    .with({ kind: "inflight" }, async ({ runId }) => err({ kind: "inflight", name, runId }))
    .with({ kind: "finish" }, async ({ runId, executed }) => {
      log.info(
        { runId, ...logFields, resumingFrom: "executed" },
        "resuming skill from executed phase",
      );
      return ok(await finishRun(deps, { runId, skillName: name, cached, executed }));
    })
    .with({ kind: "execute" }, async ({ runId, createdAt }) => {
      log.info({ runId, ...logFields }, "invoking skill");
      // Set: a keyed row `hasKeyedRun` saw is recovered, never inserted, since nothing deletes `skill_runs` rows.
      if (runtime === undefined) {
        throw new Error(`invoke: run ${runId} was inserted under a key that already had a row`);
      }
      const executed = await executeRun(deps, {
        // The invocation's logical key, which `ctx.run()` hands the skill.
        run: { id: runId, key: idempotencyKey ?? runId, createdAt },
        skill,
        cached,
        inputs: opts.inputs,
        runAs: opts.runAs,
        runtime,
      });
      // A run the sweeper finished first has the sweeper's error as its result.
      return match(executed)
        .returnType<Promise<Result<SkillRunResult, SkillInvokeRejection>>>()
        .with({ kind: "executed" }, async ({ outcome }) =>
          ok(await finishRun(deps, { runId, skillName: name, cached, executed: outcome })),
        )
        .with({ kind: "swept" }, async ({ row }) =>
          ok(reconstructFinishedResult(runId, finishedVerdictOf(row))),
        )
        .exhaustive();
    })
    .exhaustive();
}

/**
 * The runtime a run executes on: the wasm packages the skill needs (its
 * lockfile's, and the runtime's pydantic when it imports it), resolved by
 * the host, or the started warm pool. A lockfile whose packages
 * are unavailable rejects the invocation; a pool that can't start throws. A
 * container run no worker could be created for, because the egress proxy has no
 * CA, goes on to its run row and fails there.
 */
async function prepareRuntime(
  deps: Pick<InvokeDeps, "runtime" | "warmPool">,
  args: { name: string; plan: RuntimePlan; cached: SkillSourceCacheEntry },
): Promise<Result<SkillRuntime, SkillInvokeRejection>> {
  const { name, plan, cached } = args;
  const egress = plan.kind === "wasm" ? undefined : deps.runtime.containerEgress;
  // A CA once minted stays, so a worker created after this has one to trust.
  if (egress !== undefined && (await egress.activeCaGeneration()) === null) {
    return ok({ kind: "no_egress_ca" });
  }
  return match(plan)
    .returnType<Promise<Result<SkillRuntime, SkillInvokeRejection>>>()
    .with({ kind: "wasm" }, async () =>
      (await deps.runtime.resolveWasmPackages({ lockfile: cached.lockfile, body: cached.body }))
        .map((packages): SkillRuntime => ({ kind: "wasm", packages }))
        .mapErr((error): SkillInvokeRejection => {
          log.warn(
            { skillName: name, error: describeWasmPackagesError(error) },
            "skill invocation refused: wasm packages unavailable",
          );
          return { kind: "wasm_packages_unavailable", name, error };
        }),
    )
    .with({ kind: "pool" }, async ({ sandbox }) =>
      ok({ kind: "pool", pool: await deps.warmPool.ensure(sandbox) }),
    )
    .with({ kind: "one_shot" }, async (oneShot) => ok(oneShot))
    .exhaustive();
}

/** Whether a run row already holds this idempotency key. */
async function hasKeyedRun(
  deps: Pick<InvokeDeps, "store" | "runInTx">,
  idempotencyKey: string | undefined,
): Promise<boolean> {
  if (idempotencyKey === undefined) return false;
  const row = await deps.runInTx((tx) => deps.store.getRunByIdempotencyKey(tx, idempotencyKey));
  return row !== undefined;
}
