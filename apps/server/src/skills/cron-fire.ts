/**
 * `skill-cron-fire`: one run per `skills/cron.fire`, one at a time per skill
 * on its lane (`cron-fire.workflow.ts`). Resolves the skill row, skips if the
 * skill was disabled, deregistered or unscheduled between tick and fire, and
 * otherwise invokes it via {@link SkillRunner} as the row's run-as identity.
 * The lane keeps two fires of one skill from racing inside the runner pool.
 *
 * Cron-fired invocations pass an empty inputs object — the skill's inputs
 * schema must therefore have no `required` fields (or have defaults) for a
 * cron-scheduled skill. A skill whose inputs schema requires fields and is
 * also scheduled is a deploy-time foot-gun that surfaces here as a
 * `skipped: invalid_inputs` result instead of a retry storm.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { type ActivityOutcome, resultActivity } from "../temporal/activity.js";
import { defineFunction } from "../temporal/flow/define.js";
import { heartbeating } from "../temporal/heartbeat.js";
import {
  type ClaimSkillFireDeps,
  claimSkillFire,
  type SkillSlot,
  skipKeyedFire,
} from "./claim-fire.js";
import {
  RETRYABLE_WASM_FAILURES,
  type RetryableWasmFailure,
  SKILL_CRON_FIRE_DISPOSITIONS,
  type SkillCronFireError,
  type SkillCronFireResult,
} from "./cron-fire-outcome.js";
import { finishedVerdictOf, reconstructFinishedResult } from "./invoke/run-result.js";
import { describeInvokeRejection, type SkillInvokeRejection } from "./invoke-rejection.js";
import type { SkillRunAs } from "./run-as.js";
import type { SkillRunner, SkillRunResult } from "./runner.js";
import type {
  SkillCronSkipReason,
  SkillRunIdentity,
  SkillRunRow,
  SkillStore,
} from "./store/index.js";

export const skillCronFireFunction = defineFunction({
  id: "skill-cron-fire",
  trigger: "skills/cron.fire",
  workflowType: "skillCronFireWorkflow",
  concurrency: { key: (data) => data.skillId, limit: 1 },
});

export interface SkillCronFireDeps {
  runner: SkillRunner;
  runInTx: Transactor;
  store: ClaimSkillFireDeps["store"] &
    Pick<SkillStore, "getSkillById" | "getRunByIdempotencyKey" | "sweepRun">;
  agentStore: ClaimSkillFireDeps["agentStore"];
  /** Wall clock, against which a fire's deadline is read under its claim. */
  clock: () => Date;
  /** The scoped services for a stored identity (`resolveSkillRunAs`). */
  resolveRunAs(identity: SkillRunIdentity): Promise<SkillRunAs>;
  /** Resolves after `ms`; rejects early once `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** How often a fire whose run is in flight reads the run again. */
const SETTLE_POLL_MS = 5_000;

/** A rejection once no run is in flight. */
type SettledRejection = Exclude<SkillInvokeRejection, { kind: "inflight" }>;

/** A rejection of the skill itself, rather than of this fire of it. */
type SkillRejection = Exclude<SettledRejection, { kind: "fire_refused" }>;

type InvokeOptions = Parameters<SkillRunner["invoke"]>[0] & { idempotencyKey: string };

/** The fire, as `skills/cron.fire` carries it. */
export interface SkillCronFireArgs {
  skillId: string;
  scheduledFor: string;
  fireId?: string | undefined;
}

/** The closing fence's skip, as the workflow passes it: enums only. */
export interface SkillCronFenceSkip {
  reason: SkillCronSkipReason;
  /** The last attempt's failure, on `wasm_packages_unavailable`. */
  failure?: RetryableWasmFailure;
}

/** A fire's skip: its reason, and what the reason alone doesn't say. Stays in the activity. */
interface SkillCronSkip {
  reason: SkillCronSkipReason;
  detail?: string;
}

/** What the closing fence found under the fire's key. */
export type SkillCronFenceResult =
  /** The tombstone holds the key, written now or by an earlier attempt of the fence, or none is due. */
  | { kind: "fenced" }
  /** A run still at `started`, which no runtime had dispatched: closed as `host_lost`. */
  | { kind: "closed"; runId: string }
  /** A run that had dispatched, waited out until it settled; or one already past it. */
  | { kind: "settled"; runId: string };

export interface SkillCronFireActivities {
  dispatchSkillCronFire(
    args: SkillCronFireArgs,
  ): Promise<ActivityOutcome<SkillCronFireResult, never>>;
  fenceSkillCronFire(args: SkillCronFireArgs & SkillCronFenceSkip): Promise<SkillCronFenceResult>;
}

function fireKey({ skillId, scheduledFor }: SkillCronFireArgs): string {
  return `skill-cron:${skillId}:${scheduledFor}`;
}

function slotOf({ skillId, scheduledFor, fireId }: SkillCronFireArgs): SkillSlot {
  return { skillId, scheduledFor: new Date(scheduledFor), fireId };
}

function skipped(
  reason: Extract<SkillCronFireResult, { status: "skipped" }>["reason"],
): SkillCronFireResult {
  return { status: "skipped", reason };
}

/** The fire's outcome from a run's result: a replayed tombstone is its skip. */
function fireOutcome(run: SkillRunResult): SkillCronFireResult {
  return match(run)
    .with({ errorKind: "fire_skipped" }, ({ skipReason }) => skipped(skipReason))
    .with({ status: "success" }, { errorKind: P.not("fire_skipped") }, completed)
    .exhaustive();
}

/** The fire's outcome from its key's `finished` run. */
function finishedOutcome(run: SkillRunRow): SkillCronFireResult {
  return fireOutcome(reconstructFinishedResult(run.id, finishedVerdictOf(run)));
}

/**
 * Write the fire's skip tombstone under its key (design/skills-runs.md → Stuck
 * runs), unless the fire is skipped already. Its `error` is the detail, or the reason when there is none.
 */
function writeTombstone(
  deps: SkillCronFireDeps,
  args: SkillCronFireArgs,
  { reason, detail }: SkillCronSkip,
) {
  return deps.runInTx((tx) =>
    skipKeyedFire(tx, deps, slotOf(args), {
      skillId: args.skillId,
      trigger: "cron",
      inputs: {},
      idempotencyKey: fireKey(args),
      skipReason: reason,
      message: detail ?? reason,
      finishedAt: deps.clock(),
    }),
  );
}

/**
 * Skip the fire, fencing its key first, so an attempt still preparing its
 * run replays the skip instead of running. A run the key already holds is
 * not skipped: a live attempt may own it, so it is waited out and gives its
 * result. One left `executed` stays as it is, since only the runner finishes
 * it, and the fire skips.
 */
async function skipFire(
  deps: SkillCronFireDeps,
  args: SkillCronFireArgs,
  skip: SkillCronSkip,
  signal: AbortSignal,
): Promise<SkillCronFireResult> {
  logger.warn({ ...args, ...skip }, "skill cron fire skips");
  const fenced = await writeTombstone(deps, args, skip);
  if (fenced.kind === "already_skipped") return skipped(fenced.reason);
  if (fenced.kind !== "recovered") return skipped(skip.reason);
  return match(await settledRun(deps, fireKey(args), signal))
    .with({ recoveryPoint: "finished" }, finishedOutcome)
    .with({ recoveryPoint: "executed" }, () => skipped(skip.reason))
    .with(P.nullish, { recoveryPoint: P.union("started", "dispatched") }, () => {
      throw new Error(`cron fire ${fireKey(args)}: its recovered run is gone or still in flight`);
    })
    .exhaustive();
}

/** The closing fence's message on a `started` run it closes. */
const CLOSED_MESSAGE = "closed: the run's cron fire ended before a runtime dispatched it";

/**
 * Bound for the closing fence's guard on a `started` row: any row, allowing
 * for skew between this host's clock and the database's `created_at`.
 */
const CLOSE_SKEW_MS = 60_000;

/**
 * The closing write of a fire that ended without a skip of its own (its
 * dispatch failed after its retries or was cancelled, or every attempt met
 * wasm packages a retry might have fetched). It writes the tombstone. A run
 * the key holds belongs to an attempt the fire no longer waits for: one
 * still at `started` is closed through the sweeper's transition, so its
 * dispatch gate withholds the task; one that dispatched first is waited out,
 * holding the skill's lane until it settles.
 */
export async function fenceSkillCronFire(
  deps: SkillCronFireDeps,
  args: SkillCronFireArgs & SkillCronFenceSkip,
  signal: AbortSignal,
): Promise<SkillCronFenceResult> {
  const { reason, failure, ...fire } = args;
  const fenced = await writeTombstone(deps, fire, {
    reason,
    ...(failure !== undefined && { detail: `wasm packages unavailable: ${failure}` }),
  });
  return match(fenced)
    .returnType<Promise<SkillCronFenceResult>>()
    .with({ kind: P.union("inserted", "no_skill", "already_skipped", "replaced") }, async () => ({
      kind: "fenced",
    }))
    .with({ kind: "recovered", row: { errorKind: "fire_skipped" } }, async () => ({
      kind: "fenced",
    }))
    .with({ kind: "recovered", row: { recoveryPoint: "started" } }, async ({ row }) => {
      const now = new Date();
      const closed = await deps.runInTx((tx) =>
        deps.store.sweepRun(tx, {
          run: { id: row.id, stuckAt: "started", createdAt: row.createdAt },
          cutoffs: { createdBefore: new Date(now.getTime() + CLOSE_SKEW_MS), deadlineBefore: now },
          message: CLOSED_MESSAGE,
          resourceUsage: {
            wallClockMs: Math.max(0, now.getTime() - row.createdAt.getTime()),
            peakMemoryBytes: null,
          },
          finishedAt: now,
        }),
      );
      return match(closed)
        .returnType<Promise<SkillCronFenceResult>>()
        .with({ kind: "swept" }, async () => ({ kind: "closed", runId: row.id }))
        .with({ kind: "moved_on" }, async () => {
          await settledRun(deps, fireKey(fire), signal);
          return { kind: "settled", runId: row.id };
        })
        .exhaustive();
    })
    .with({ kind: "recovered" }, async ({ row }) => {
      await settledRun(deps, fireKey(fire), signal);
      return { kind: "settled", runId: row.id };
    })
    .exhaustive();
}

/**
 * The rejection's failure when a retry of the fire may clear it, else null:
 * wasm packages the host could not fetch, verify or publish are fetched again
 * by the next attempt. A wheel with no pure build or a hash the lockfile does
 * not carry is terminal for the lockfile, and retries can't repair the rest.
 */
function retryableFailure(rejection: SkillRejection): RetryableWasmFailure | null {
  return match(rejection)
    .with({ kind: "wasm_packages_unavailable" }, ({ error }) =>
      match(error.kind)
        .returnType<RetryableWasmFailure | null>()
        .with(...RETRYABLE_WASM_FAILURES, (kind) => kind)
        .with("wheel_unavailable", "hash_mismatch", () => null)
        .exhaustive(),
    )
    .with(
      { kind: "not_found" },
      { kind: "disabled" },
      { kind: "invalid_inputs" },
      { kind: "sandbox_unavailable" },
      () => null,
    )
    .exhaustive();
}

/** The skip a runner rejection becomes. */
function skipReason(rejection: SkillRejection): SkillCronSkipReason {
  return match(rejection.kind)
    .returnType<SkillCronSkipReason>()
    .with("not_found", () => "skill_not_found")
    .with("disabled", () => "skill_disabled")
    .with("invalid_inputs", () => "invalid_inputs")
    .with("sandbox_unavailable", () => "sandbox_unavailable")
    .with("wasm_packages_unavailable", () => "wasm_packages_unavailable")
    .exhaustive();
}

/**
 * The key's run once it has left `started` and `dispatched`, read again every
 * `SETTLE_POLL_MS` until it finishes or the sweeper closes it; undefined when
 * the key has no run.
 */
async function settledRun(
  deps: SkillCronFireDeps,
  idempotencyKey: string,
  signal: AbortSignal,
): Promise<SkillRunRow | undefined> {
  for (;;) {
    const run = await deps.runInTx((tx) => deps.store.getRunByIdempotencyKey(tx, idempotencyKey));
    const inFlight = match(run?.recoveryPoint)
      .with("started", "dispatched", () => true)
      .with("executed", "finished", undefined, () => false)
      .exhaustive();
    if (!inFlight) return run;
    await deps.sleep(SETTLE_POLL_MS, signal);
  }
}

function completed(run: SkillRunResult): SkillCronFireResult {
  return { status: "completed", runId: run.runId, runStatus: run.status };
}

/**
 * Invoke under the fire's key. A run in flight under it, another attempt's
 * still executing or one a crash left, is waited out until it finishes or the
 * sweeper closes it, and the key's recovery then gives its result.
 */
async function invokeSettled(
  deps: SkillCronFireDeps,
  opts: InvokeOptions,
  signal: AbortSignal,
): Promise<Result<SkillRunResult, SettledRejection>> {
  const invoked = await deps.runner.invoke(opts);
  if (invoked.isOk()) return ok(invoked.value);
  return match(invoked.error)
    .with({ kind: "inflight" }, async () => {
      await settledRun(deps, opts.idempotencyKey, signal);
      return invokeSettled(deps, opts, signal);
    })
    .with({ kind: P.not("inflight") }, async (rejection) => err(rejection))
    .exhaustive();
}

/**
 * Run one fire. A rejection a retry may clear is the error, for the activity
 * to retry; any other rejection is a skip. A throw (a sandbox transient, a DB
 * blip, run-as services that don't build) is a failure the activity retries
 * untyped.
 *
 * The fire's run, read by its idempotency key, comes first: a fire that has
 * a run already started, whatever its skill's state since. A run in flight
 * (a crash or a concurrent attempt) is waited out until `signal` aborts, so
 * the fire holds its skill's lane as long as the run lives; a finished one
 * gives its result as the key's recovery replays it, and a skip tombstone
 * gives its skip. Only a fire with no run yet, or one left `executed`, meets
 * the skill's checks, and every attempt lands in `runner.invoke` under the
 * key, whose recovery point finalizes an `executed` run and recovers a row
 * another attempt inserted after the read. A new run's row commits with the
 * fire's claim, which refuses a fire that is skipped or too late, and one
 * whose skill changed since this attempt read it: that one starts over. Every
 * skip of the skill's own writes its tombstone under the key first
 * ({@link skipFire}).
 */
export async function dispatchSkillCronFire(
  deps: SkillCronFireDeps,
  args: SkillCronFireArgs,
  signal: AbortSignal,
): Promise<Result<SkillCronFireResult, SkillCronFireError>> {
  const idempotencyKey = fireKey(args);
  const prior = match(await settledRun(deps, idempotencyKey, signal))
    .with({ recoveryPoint: "finished" }, finishedOutcome)
    .with(P.nullish, { recoveryPoint: P.union("started", "dispatched", "executed") }, () => null)
    .exhaustive();
  if (prior !== null) return ok(prior);
  const skill = await deps.runInTx((tx) => deps.store.getSkillById(tx, args.skillId));
  if (!skill) {
    return ok(await skipFire(deps, args, { reason: "skill_not_found" }, signal));
  }
  // A disabled row runs as no one, so this precedes the run-as check.
  if (skill.disabled) {
    return ok(await skipFire(deps, args, { reason: "skill_disabled" }, signal));
  }
  // Checks both columns to narrow their types; on an enabled row the CHECK
  // makes this the same as `schedule === null`, i.e. a deploy dropped the
  // schedule after the tick locked the row.
  if (skill.runAsUserId === null || skill.runAsProfileId === null) {
    return ok(await skipFire(deps, args, { reason: "not_scheduled" }, signal));
  }
  const runAs = await deps.resolveRunAs({
    userId: skill.runAsUserId,
    profileId: skill.runAsProfileId,
  });
  const invoked = await invokeSettled(
    deps,
    {
      name: skill.name,
      inputs: {},
      trigger: "cron",
      idempotencyKey,
      runAs,
      claim: (tx, prepared) => claimSkillFire(tx, deps, slotOf(args), prepared),
      signal,
    },
    signal,
  );
  if (invoked.isOk()) return ok(fireOutcome(invoked.value));
  const rejection = invoked.error;
  if (rejection.kind === "fire_refused") {
    return match(rejection.refusal)
      .returnType<Promise<Result<SkillCronFireResult, SkillCronFireError>>>()
      .with({ kind: "skipped" }, async ({ reason }) => ok(skipped(reason)))
      .with({ kind: "fire_gone" }, async () =>
        ok(
          await skipFire(
            deps,
            args,
            { reason: "not_scheduled", detail: "the fire's row is gone" },
            signal,
          ),
        ),
      )
      .with({ kind: "skill_changed" }, () => dispatchSkillCronFire(deps, args, signal))
      .exhaustive();
  }
  const detail = describeInvokeRejection(rejection);
  const failure = retryableFailure(rejection);
  if (failure !== null) {
    logger.warn({ ...args, detail }, "skill cron fire: wasm packages unavailable");
    return err({ kind: "wasm_packages_unavailable", failure });
  }
  return ok(await skipFire(deps, args, { reason: skipReason(rejection), detail }, signal));
}

/**
 * The fire as activities. The dispatch heartbeats while the skill runs and
 * while it waits out a run in flight; the wait aborts on the activity's
 * cancellation, and the invocation checks it before it writes its run row.
 * An attempt started meanwhile, after a lost heartbeat, waits for that
 * invocation's run, or fences the key when it skips (design/skills-runs.md →
 * Stuck runs). The fence is the workflow's closing write.
 */
export function createSkillCronFireActivities(deps: SkillCronFireDeps): SkillCronFireActivities {
  const dispatch = resultActivity(
    (args: SkillCronFireArgs, signal: AbortSignal) => dispatchSkillCronFire(deps, args, signal),
    SKILL_CRON_FIRE_DISPOSITIONS,
  );
  return {
    dispatchSkillCronFire: (args) => heartbeating((signal) => dispatch(args, signal)),
    fenceSkillCronFire: (args) => heartbeating((signal) => fenceSkillCronFire(deps, args, signal)),
  };
}
