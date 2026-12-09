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
import { type ActivityOutcome, resultActivity } from "../temporal/activity.js";
import { defineFunction } from "../temporal/flow/define.js";
import { heartbeating } from "../temporal/heartbeat.js";
import {
  SKILL_CRON_FIRE_DISPOSITIONS,
  type SkillCronFireError,
  type SkillCronFireResult,
  type SkillCronSkipReason,
  SkillCronSkipReasonSchema,
} from "./cron-fire-outcome.js";
import { finishedVerdictOf, reconstructFinishedResult } from "./invoke/run-result.js";
import { describeInvokeRejection, type SkillInvokeRejection } from "./invoke-rejection.js";
import type { SkillRunAs } from "./run-as.js";
import type { SkillRunner, SkillRunResult } from "./runner.js";
import type { SkillRunIdentity, SkillRunRow, SkillStore } from "./store/index.js";

export const skillCronFireFunction = defineFunction({
  id: "skill-cron-fire",
  trigger: "skills/cron.fire",
  workflowType: "skillCronFireWorkflow",
  concurrency: { key: (data) => data.skillId, limit: 1 },
});

export interface SkillCronFireDeps {
  runner: SkillRunner;
  runInTx: Transactor;
  store: Pick<SkillStore, "getSkillById" | "getRunByIdempotencyKey" | "skipKeyedRun">;
  /** The scoped services for a stored identity (`resolveSkillRunAs`). */
  resolveRunAs(identity: SkillRunIdentity): Promise<SkillRunAs>;
  /** Resolves after `ms`; rejects early once `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** How often a fire whose run is in flight reads the run again. */
const SETTLE_POLL_MS = 5_000;

/** A rejection the fire acts on: an `inflight` one is waited out. */
type SettledRejection = Exclude<SkillInvokeRejection, { kind: "inflight" }>;

type InvokeOptions = Parameters<SkillRunner["invoke"]>[0] & { idempotencyKey: string };

/** The fire, as `skills/cron.fire` carries it. */
export interface SkillCronFireArgs {
  skillId: string;
  skillName: string;
  scheduledFor: string;
}

/** A fire's skip: its reason, and what the reason alone doesn't say. */
export interface SkillCronSkip {
  reason: SkillCronSkipReason;
  detail?: string;
}

/** What the closing write found under the fire's key. */
export type SkillCronFenceResult =
  | { kind: "fenced" }
  /** A run held the key; it is left as it is. */
  | { kind: "recovered"; runId: string };

export interface SkillCronFireActivities {
  dispatchSkillCronFire(
    args: SkillCronFireArgs,
  ): Promise<ActivityOutcome<SkillCronFireResult, never>>;
  fenceSkillCronFire(args: SkillCronFireArgs & SkillCronSkip): Promise<SkillCronFenceResult>;
}

function fireKey({ skillId, scheduledFor }: SkillCronFireArgs): string {
  return `skill-cron:${skillId}:${scheduledFor}`;
}

function skipped({ reason, detail }: SkillCronSkip): SkillCronFireResult {
  return { status: "skipped", reason, ...(detail !== undefined && { detail }) };
}

/** A skip as its tombstone's `error`: the reason, then the detail. */
function skipMessage({ reason, detail }: SkillCronSkip): string {
  return detail === undefined ? reason : `${reason}: ${detail}`;
}

/** The skip a tombstone's `error` records; only {@link skipMessage} writes one. */
function skipOfMessage(message: string): SkillCronSkip {
  const [head = "", ...rest] = message.split(": ");
  const reason = SkillCronSkipReasonSchema.safeParse(head);
  if (!reason.success) throw new Error(`cron fire tombstone has no skip reason: '${message}'`);
  return rest.length === 0
    ? { reason: reason.data }
    : { reason: reason.data, detail: rest.join(": ") };
}

/** The fire's outcome from a run's result: a replayed tombstone is its skip. */
function fireOutcome(run: SkillRunResult): SkillCronFireResult {
  return match(run)
    .with({ status: "error", errorKind: "fire_skipped" }, ({ error }) =>
      skipped(skipOfMessage(error)),
    )
    .with({ status: P.union("success", "error") }, completed)
    .exhaustive();
}

/** The fire's outcome from its key's `finished` run. */
function finishedOutcome(run: SkillRunRow): SkillCronFireResult {
  return fireOutcome(reconstructFinishedResult(run.id, finishedVerdictOf(run)));
}

/** Write the fire's skip tombstone under its key (design/skills.md → Stuck runs). */
function writeTombstone(
  deps: Pick<SkillCronFireDeps, "runInTx" | "store">,
  args: SkillCronFireArgs,
  skip: SkillCronSkip,
) {
  return deps.runInTx((tx) =>
    deps.store.skipKeyedRun(tx, {
      skillId: args.skillId,
      trigger: "cron",
      inputs: {},
      idempotencyKey: fireKey(args),
      message: skipMessage(skip),
      finishedAt: new Date(),
    }),
  );
}

/**
 * Skip the fire, fencing its key first, so an attempt still preparing its
 * run replays the skip instead of running. A run the key already holds is
 * not skipped: it is waited out and gives its result. One left `executed`
 * stays as it is, since only the runner finishes it, and the fire skips.
 */
async function skipFire(
  deps: SkillCronFireDeps,
  args: SkillCronFireArgs,
  skip: SkillCronSkip,
  signal: AbortSignal,
): Promise<SkillCronFireResult> {
  const fenced = await writeTombstone(deps, args, skip);
  if (fenced.kind !== "recovered") return skipped(skip);
  return match(await settledRun(deps, fireKey(args), signal))
    .with({ recoveryPoint: "finished" }, finishedOutcome)
    .with({ recoveryPoint: "executed" }, () => skipped(skip))
    .with(P.nullish, { recoveryPoint: P.union("started", "dispatched") }, () => {
      throw new Error(`cron fire ${fireKey(args)}: its recovered run is gone or still in flight`);
    })
    .exhaustive();
}

/**
 * The closing write of a fire that ended without a skip of its own (its
 * dispatch failed after its retries, or every attempt met wasm packages a
 * retry might have fetched): the tombstone, leaving a run the key holds.
 */
export async function fenceSkillCronFire(
  deps: Pick<SkillCronFireDeps, "runInTx" | "store">,
  args: SkillCronFireArgs & SkillCronSkip,
): Promise<SkillCronFenceResult> {
  const { reason, detail, ...fire } = args;
  const fenced = await writeTombstone(deps, fire, {
    reason,
    ...(detail !== undefined && { detail }),
  });
  return match(fenced)
    .returnType<SkillCronFenceResult>()
    .with({ kind: P.union("inserted", "no_skill") }, () => ({ kind: "fenced" }))
    .with({ kind: "recovered" }, ({ row }) => ({ kind: "recovered", runId: row.id }))
    .exhaustive();
}

/**
 * Whether a retry of the fire may clear the rejection: wasm packages the
 * host could not fetch, verify or publish are fetched again by the next
 * attempt. A wheel with no pure build or a hash the lockfile does not carry
 * is terminal for the lockfile, and retries can't repair the rest.
 */
function retriesClear(rejection: SettledRejection): boolean {
  return match(rejection)
    .with({ kind: "wasm_packages_unavailable" }, ({ error }) =>
      match(error.kind)
        .with(
          "network_failed",
          "prefetch_failed",
          "publish_failed",
          "bundled_unreadable",
          "builtin_integrity",
          () => true,
        )
        .with("wheel_unavailable", "hash_mismatch", () => false)
        .exhaustive(),
    )
    .with(
      { kind: "not_found" },
      { kind: "disabled" },
      { kind: "invalid_inputs" },
      { kind: "sandbox_unavailable" },
      () => false,
    )
    .exhaustive();
}

/** The skip a runner rejection becomes. */
function skipReason(rejection: SettledRejection): SkillCronSkipReason {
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
 * another attempt inserted after the read. Every skip writes its tombstone
 * under the key first ({@link skipFire}).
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
      name: args.skillName,
      inputs: {},
      trigger: "cron",
      idempotencyKey,
      runAs,
      signal,
    },
    signal,
  );
  if (invoked.isOk()) return ok(fireOutcome(invoked.value));
  const rejection = invoked.error;
  const detail = describeInvokeRejection(rejection);
  if (retriesClear(rejection)) return err({ kind: "wasm_packages_unavailable", detail });
  return ok(await skipFire(deps, args, { reason: skipReason(rejection), detail }, signal));
}

/**
 * The fire as activities. The dispatch heartbeats while the skill runs and
 * while it waits out a run in flight; the wait aborts on the activity's
 * cancellation, and the invocation checks it before it writes its run row.
 * An attempt started meanwhile, after a lost heartbeat, waits for that
 * invocation's run, or fences the key when it skips (design/skills.md →
 * Stuck runs). The fence is the workflow's closing write.
 */
export function createSkillCronFireActivities(deps: SkillCronFireDeps): SkillCronFireActivities {
  const dispatch = resultActivity(
    (args: SkillCronFireArgs, signal: AbortSignal) => dispatchSkillCronFire(deps, args, signal),
    SKILL_CRON_FIRE_DISPOSITIONS,
  );
  return {
    dispatchSkillCronFire: (args) => heartbeating((signal) => dispatch(args, signal)),
    fenceSkillCronFire: (args) => fenceSkillCronFire(deps, args),
  };
}
