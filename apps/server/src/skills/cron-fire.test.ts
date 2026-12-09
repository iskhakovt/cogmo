/**
 * `dispatchSkillCronFire` over fake deps: the dispatch matrix (success, a
 * runner-side error, each skip reason, the run-as identity read from the
 * skill row), which rejection is the error a retry may clear, what
 * propagates as a throw, and the function's lane.
 * `cron-fire.integration.test.ts` runs it on the flow layer.
 */

import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx, mockFilesService } from "../test/factories.js";
import {
  dispatchSkillCronFire,
  type SkillCronFireDeps,
  skillCronFireFunction,
} from "./cron-fire.js";
import type { SkillRunAs, SkillRunServices } from "./run-as.js";
import type { SkillRunner } from "./runner.js";
import type { SkillRow, SkillStore } from "./store/index.js";

const FIRE = {
  skillId: "skill-1",
  skillName: "morning-brief",
  scheduledFor: "2026-06-01T09:00:00.000Z",
};

const RUN_AS_USER = "019d0000-0000-7000-8000-0000000000a7";
const RUN_AS_PROFILE = "019d0000-0000-7000-8000-0000000000b7";

function skillRow(overrides: Partial<SkillRow> = {}): SkillRow {
  return {
    id: "skill-1",
    name: "morning-brief",
    tier: "wasm",
    riskTier: "auto",
    effects: [],
    schedule: "0 9 * * *",
    nextRunAt: new Date("2026-06-02T09:00:00Z"),
    runAsUserId: RUN_AS_USER,
    runAsProfileId: RUN_AS_PROFILE,
    lastFiredAt: null,
    gitSha: "0123456789abcdef0123456789abcdef01234567",
    lockfileHash: null,
    inputs: { type: "object", properties: {} },
    outputs: null,
    disabled: false,
    createdAt: new Date("2026-05-01T00:00:00Z"),
    ...overrides,
  };
}

const RUN_AS: SkillRunAs = {
  userId: RUN_AS_USER,
  profileId: RUN_AS_PROFILE,
  service: { memory: mock<SkillRunServices["memory"]>(), files: mockFilesService() },
};

/** Deps around `runner`, with the skill row stored as `row` (absent when null). */
function deps(runner: SkillRunner, row: SkillRow | null = skillRow()) {
  const store = mock<SkillStore>();
  store.getSkillById.mockResolvedValue(row ?? undefined);
  const resolveRunAs = vi.fn<SkillCronFireDeps["resolveRunAs"]>().mockResolvedValue(RUN_AS);
  return { runner, runInTx: fakeRunInTx, store, resolveRunAs };
}

/** A runner whose `invoke` resolves to `result`. */
function runnerReturning(result: Awaited<ReturnType<SkillRunner["invoke"]>>): SkillRunner {
  const runner = mock<SkillRunner>();
  runner.invoke.mockResolvedValue(result);
  return runner;
}

describe("dispatchSkillCronFire", () => {
  it("invokes the runner with empty inputs and trigger='cron', returns completed/success", async () => {
    const runner = runnerReturning(ok({ runId: "run-7", status: "success", output: {} }));

    const result = await dispatchSkillCronFire(deps(runner), FIRE);

    expect(result._unsafeUnwrap()).toEqual({
      status: "completed",
      runId: "run-7",
      runStatus: "success",
    });
    expect(runner.invoke).toHaveBeenCalledWith({
      name: "morning-brief",
      inputs: {},
      trigger: "cron",
      // Deterministic per fire, so every attempt resolves to the same run
      // row in `runner.invoke`'s recovery_point branch.
      idempotencyKey: `skill-cron:${FIRE.skillId}:${FIRE.scheduledFor}`,
      runAs: RUN_AS,
    });
  });

  it("runs as the identity stored on the skill, with that identity's scoped services", async () => {
    const runner = runnerReturning(ok({ runId: "run-8", status: "success", output: {} }));
    const d = deps(runner);

    await dispatchSkillCronFire(d, FIRE);

    expect(d.store.getSkillById).toHaveBeenCalledWith(expect.anything(), "skill-1");
    expect(d.resolveRunAs).toHaveBeenCalledWith({
      userId: RUN_AS_USER,
      profileId: RUN_AS_PROFILE,
    });
    expect(runner.invoke).toHaveBeenCalledWith(expect.objectContaining({ runAs: RUN_AS }));
  });

  it("skips with reason 'skill_not_found' when the row is gone before its identity is read", async () => {
    const runner = mock<SkillRunner>();

    const result = await dispatchSkillCronFire(deps(runner, null), FIRE);

    expect(result._unsafeUnwrap()).toEqual({ status: "skipped", reason: "skill_not_found" });
    expect(runner.invoke).not.toHaveBeenCalled();
  });

  it("skips with reason 'skill_disabled' when the skill was disabled between tick and fire", async () => {
    const runner = mock<SkillRunner>();
    const d = deps(runner, skillRow({ disabled: true, runAsUserId: null, runAsProfileId: null }));

    const result = await dispatchSkillCronFire(d, FIRE);

    expect(result._unsafeUnwrap()).toEqual({ status: "skipped", reason: "skill_disabled" });
    expect(runner.invoke).not.toHaveBeenCalled();
  });

  it("skips with reason 'not_scheduled' when the schedule was dropped between tick and fire", async () => {
    const runner = mock<SkillRunner>();
    const d = deps(
      runner,
      skillRow({ schedule: null, nextRunAt: null, runAsUserId: null, runAsProfileId: null }),
    );

    const result = await dispatchSkillCronFire(d, FIRE);

    expect(result._unsafeUnwrap()).toEqual({ status: "skipped", reason: "not_scheduled" });
    expect(d.resolveRunAs).not.toHaveBeenCalled();
    expect(runner.invoke).not.toHaveBeenCalled();
  });

  it("propagates a failure to build the run-as services without invoking", async () => {
    const runner = mock<SkillRunner>();
    const d = deps(runner);
    d.resolveRunAs.mockRejectedValue(new Error("skill run-as profile p-1 not found"));

    await expect(dispatchSkillCronFire(d, FIRE)).rejects.toThrow(/profile p-1 not found/);
    expect(runner.invoke).not.toHaveBeenCalled();
  });

  it("returns completed/error when the skill itself fails, so the cron keeps firing", async () => {
    const runner = runnerReturning(
      ok({ runId: "run-err", status: "error", errorKind: "skill_raised", error: "boom" }),
    );

    const result = await dispatchSkillCronFire(deps(runner), FIRE);

    expect(result._unsafeUnwrap()).toEqual({
      status: "completed",
      runId: "run-err",
      runStatus: "error",
    });
  });

  it.each([
    {
      rejection: { kind: "not_found", name: "morning-brief" } as const,
      reason: "skill_not_found",
      detail: "skill not found: morning-brief",
    },
    {
      rejection: { kind: "disabled", name: "morning-brief" } as const,
      reason: "skill_disabled",
      detail: "skill is disabled: morning-brief",
    },
    {
      // A deployment without SANDBOX_RUNTIME: retries can't clear it.
      rejection: { kind: "sandbox_unavailable", name: "morning-brief" } as const,
      reason: "sandbox_unavailable",
      detail: expect.stringContaining("no sandbox is configured"),
    },
    {
      // A manifest requiring inputs the cron path can't supply.
      rejection: {
        kind: "invalid_inputs",
        name: "morning-brief",
        issues: ["<root> must have required property 'x'"],
      } as const,
      reason: "invalid_inputs",
      detail: expect.stringContaining("required property 'x'"),
    },
    {
      // A prior attempt under the fire's key still marked started.
      rejection: { kind: "inflight", name: "morning-brief", runId: "run-stuck" } as const,
      reason: "inflight",
      detail: expect.stringContaining("run-stuck"),
    },
    {
      // Terminal for the lockfile: skipped at once, without spending retries.
      rejection: {
        kind: "wasm_packages_unavailable",
        name: "morning-brief",
        error: { kind: "hash_mismatch", spec: "idna==3.10", message: "sha256 differs" },
      } as const,
      reason: "wasm_packages_unavailable",
      detail: expect.stringContaining("hash_mismatch"),
    },
  ])("skips a $rejection.kind rejection as '$reason'", async ({ rejection, reason, detail }) => {
    const runner = runnerReturning(err(rejection));

    const result = await dispatchSkillCronFire(deps(runner), FIRE);

    expect(result._unsafeUnwrap()).toEqual({ status: "skipped", reason, detail });
  });

  it("returns a wasm package failure a retry may clear as the error, for the activity to retry", async () => {
    const runner = runnerReturning(
      err({
        kind: "wasm_packages_unavailable",
        name: "morning-brief",
        error: { kind: "prefetch_failed", message: "cdn down" },
      }),
    );

    const result = await dispatchSkillCronFire(deps(runner), FIRE);

    expect(result._unsafeUnwrapErr()).toEqual({
      kind: "wasm_packages_unavailable",
      detail:
        "skill 'morning-brief' cannot run: its wasm packages are unavailable (prefetch_failed: cdn down)",
    });
  });

  it("propagates a thrown Error even when its message reads like a rejection", async () => {
    // Only the runner's rejection value skips.
    const runner = mock<SkillRunner>();
    runner.invoke.mockRejectedValue(new Error("registry lookup failed: skill not found in cache"));

    await expect(dispatchSkillCronFire(deps(runner), FIRE)).rejects.toThrow(
      /registry lookup failed/,
    );
  });
});

describe("skillCronFireFunction", () => {
  it("runs on skills/cron.fire, one at a time per skill", () => {
    expect(skillCronFireFunction).toMatchObject({
      id: "skill-cron-fire",
      trigger: "skills/cron.fire",
      workflowType: "skillCronFireWorkflow",
      lane: { scope: "skill-cron-fire", limit: 1 },
      idempotency: null,
      cancelOn: null,
    });
    const lane = skillCronFireFunction.lane;
    const event = {
      name: "skills/cron.fire" as const,
      id: `${FIRE.skillId}:${FIRE.scheduledFor}`,
      data: { ...FIRE, gitSha: "0123" },
    };
    expect(lane?.key?.(event)).toBe("skill-1");
  });
});
