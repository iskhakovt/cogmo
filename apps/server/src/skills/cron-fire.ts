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
import { match } from "ts-pattern";
import type { Transactor } from "../db/index.js";
import { type ActivityOutcome, resultActivity } from "../temporal/activity.js";
import { defineFunction } from "../temporal/flow/define.js";
import { heartbeating } from "../temporal/heartbeat.js";
import {
  SKILL_CRON_FIRE_DISPOSITIONS,
  type SkillCronFireError,
  type SkillCronFireResult,
  type SkillCronSkipReason,
} from "./cron-fire-outcome.js";
import { describeInvokeRejection, type SkillInvokeRejection } from "./invoke-rejection.js";
import type { SkillRunAs } from "./run-as.js";
import type { SkillRunner } from "./runner.js";
import type { SkillRunIdentity, SkillStore } from "./store/index.js";

export const skillCronFireFunction = defineFunction({
  id: "skill-cron-fire",
  trigger: "skills/cron.fire",
  workflowType: "skillCronFireWorkflow",
  concurrency: { key: (data) => data.skillId, limit: 1 },
});

export interface SkillCronFireDeps {
  runner: SkillRunner;
  runInTx: Transactor;
  store: Pick<SkillStore, "getSkillById">;
  /** The scoped services for a stored identity (`resolveSkillRunAs`). */
  resolveRunAs(identity: SkillRunIdentity): Promise<SkillRunAs>;
}

/** The fire, as `skills/cron.fire` carries it. */
export interface SkillCronFireArgs {
  skillId: string;
  skillName: string;
  scheduledFor: string;
}

export interface SkillCronFireActivities {
  dispatchSkillCronFire(
    args: SkillCronFireArgs,
  ): Promise<ActivityOutcome<SkillCronFireResult, never>>;
}

/**
 * Whether a retry of the fire may clear the rejection: wasm packages the
 * host could not fetch, verify or publish are fetched again by the next
 * attempt. A wheel with no pure build or a hash the lockfile does not carry
 * is terminal for the lockfile, and retries can't repair the rest.
 */
function retriesClear(rejection: SkillInvokeRejection): boolean {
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
      { kind: "inflight" },
      () => false,
    )
    .exhaustive();
}

/** The skip a runner rejection becomes. */
function skipReason(rejection: SkillInvokeRejection): SkillCronSkipReason {
  return match(rejection.kind)
    .returnType<SkillCronSkipReason>()
    .with("not_found", () => "skill_not_found")
    .with("disabled", () => "skill_disabled")
    .with("invalid_inputs", () => "invalid_inputs")
    .with("sandbox_unavailable", () => "sandbox_unavailable")
    .with("wasm_packages_unavailable", () => "wasm_packages_unavailable")
    .with("inflight", () => "inflight")
    .exhaustive();
}

/**
 * Run one fire. A rejection a retry may clear is the error, for the activity
 * to retry; any other rejection is a skip. A throw (a sandbox transient, a DB
 * blip, run-as services that don't build) is a failure the activity retries
 * untyped.
 *
 * The idempotency key is the fire's, so every attempt lands in
 * `runner.invoke` with it, and the recovery_point state machine takes over:
 * a cached terminal result returns without touching the runtime; executed but
 * not finished finalizes only; in flight (a crash or a concurrent attempt) is
 * an `inflight` rejection, skipped so the operator can investigate.
 */
export async function dispatchSkillCronFire(
  deps: SkillCronFireDeps,
  args: SkillCronFireArgs,
): Promise<Result<SkillCronFireResult, SkillCronFireError>> {
  const { skillId, skillName, scheduledFor } = args;
  const skill = await deps.runInTx((tx) => deps.store.getSkillById(tx, skillId));
  if (!skill) {
    return ok({ status: "skipped", reason: "skill_not_found" });
  }
  // A disabled row runs as no one, so this precedes the run-as check.
  if (skill.disabled) {
    return ok({ status: "skipped", reason: "skill_disabled" });
  }
  // Checks both columns to narrow their types; on an enabled row the CHECK
  // makes this the same as `schedule === null`, i.e. a deploy dropped the
  // schedule after the tick locked the row.
  if (skill.runAsUserId === null || skill.runAsProfileId === null) {
    return ok({ status: "skipped", reason: "not_scheduled" });
  }
  const runAs = await deps.resolveRunAs({
    userId: skill.runAsUserId,
    profileId: skill.runAsProfileId,
  });
  const invoked = await deps.runner.invoke({
    name: skillName,
    inputs: {},
    trigger: "cron",
    idempotencyKey: `skill-cron:${skillId}:${scheduledFor}`,
    runAs,
  });
  if (invoked.isOk()) {
    return ok({ status: "completed", runId: invoked.value.runId, runStatus: invoked.value.status });
  }
  const rejection = invoked.error;
  const detail = describeInvokeRejection(rejection);
  if (retriesClear(rejection)) return err({ kind: "wasm_packages_unavailable", detail });
  return ok({ status: "skipped", reason: skipReason(rejection), detail });
}

/**
 * The fire as an activity. It heartbeats while the skill runs; the runner
 * takes no cancellation, so a cancel lands when the invocation returns, and an
 * attempt started meanwhile meets the run's recovery point as `inflight`. The
 * workflow's result for that fire then reads skipped while the run row records
 * the run (design/skills.md → Stuck runs).
 */
export function createSkillCronFireActivities(deps: SkillCronFireDeps): SkillCronFireActivities {
  const dispatch = resultActivity(
    (args: SkillCronFireArgs) => dispatchSkillCronFire(deps, args),
    SKILL_CRON_FIRE_DISPOSITIONS,
  );
  return { dispatchSkillCronFire: (args) => heartbeating(() => dispatch(args)) };
}
