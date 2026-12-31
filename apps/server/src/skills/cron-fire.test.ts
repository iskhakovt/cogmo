/**
 * `dispatchSkillCronFire` over fake deps: the dispatch matrix (success, a
 * runner-side error, each skip reason, the run-as identity read from the
 * skill row), which rejection is the error a retry may clear, what
 * propagates as a throw, and the function's lane.
 * `cron-fire.integration.test.ts` runs it on the flow layer.
 */

import { setTimeout as sleepFor } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { err, ok } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { DrizzleAgentStore } from "../agent/store/index.js";
import { profiles, users } from "../agent/store/schema.js";
import type { Database, Transactor } from "../db/index.js";
import { assertKind, expectDefined } from "../test/assertions.js";
import { fakeRunInTx, mockFilesService } from "../test/factories.js";
import { createTestDatabase } from "../test/pglite.js";
import {
  dispatchSkillCronFire,
  fenceSkillCronFire,
  type SkillCronFireDeps,
  skillCronFireFunction,
} from "./cron-fire.js";
import { startRun } from "./invoke/start-run.js";
import type { SkillRunAs, SkillRunServices } from "./run-as.js";
import type { SkillRunner } from "./runner.js";
import {
  DrizzleSkillStore,
  type SkillRow,
  type SkillRunRecoveryPoint,
  type SkillRunRow,
  type SkillStore,
} from "./store/index.js";
import { skills } from "./store/schema.js";

const FIRE = {
  skillId: "skill-1",
  scheduledFor: "2026-06-01T09:00:00.000Z",
};

/** The activity's cancellation, never aborted unless a test aborts its own. */
const SIGNAL = new AbortController().signal;

const KEY = `skill-cron:${FIRE.skillId}:${FIRE.scheduledFor}`;

const RUN_AS_USER = "019d0000-0000-7000-8000-0000000000a7";
const RUN_AS_PROFILE = "019d0000-0000-7000-8000-0000000000b7";

function skillRow(overrides: Partial<SkillRow> = {}): SkillRow {
  return {
    id: "skill-1",
    name: "morning-brief",
    tier: "wasm",
    riskTier: "auto",
    effects: [],
    scheduleId: "schedule-1",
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

const clock = () => new Date("2026-06-01T09:00:30Z");

/** Deps around `runner`, with the skill row stored as `row` (absent when null). */
function deps(runner: SkillRunner, row: SkillRow | null = skillRow()) {
  const store = mock<SkillStore>();
  store.getSkillById.mockResolvedValue(row ?? undefined);
  store.skipKeyedRun.mockResolvedValue({ kind: "inserted" });
  store.lockSkillSchedule.mockResolvedValue(undefined);
  const resolveRunAs = vi.fn<SkillCronFireDeps["resolveRunAs"]>().mockResolvedValue(RUN_AS);
  const sleep = vi.fn<SkillCronFireDeps["sleep"]>().mockResolvedValue(undefined);
  const agentStore = mock<SkillCronFireDeps["agentStore"]>();
  return { runner, runInTx: fakeRunInTx, store, agentStore, clock, resolveRunAs, sleep };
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

    const result = await dispatchSkillCronFire(deps(runner), FIRE, SIGNAL);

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
      claim: expect.any(Function),
      // Checked before the run row is written: a cancelled attempt starts no run.
      signal: SIGNAL,
    });
  });

  it("runs as the identity stored on the skill, with that identity's scoped services", async () => {
    const runner = runnerReturning(ok({ runId: "run-8", status: "success", output: {} }));
    const d = deps(runner);

    await dispatchSkillCronFire(d, FIRE, SIGNAL);

    expect(d.store.getSkillById).toHaveBeenCalledWith(expect.anything(), "skill-1");
    expect(d.resolveRunAs).toHaveBeenCalledWith({
      userId: RUN_AS_USER,
      profileId: RUN_AS_PROFILE,
    });
    expect(runner.invoke).toHaveBeenCalledWith(expect.objectContaining({ runAs: RUN_AS }));
  });

  it("skips with reason 'skill_not_found' when the row is gone before its identity is read", async () => {
    const runner = mock<SkillRunner>();

    const result = await dispatchSkillCronFire(deps(runner, null), FIRE, SIGNAL);

    expect(result._unsafeUnwrap()).toEqual({ status: "skipped", reason: "skill_not_found" });
    expect(runner.invoke).not.toHaveBeenCalled();
  });

  it("skips with reason 'skill_disabled' when the skill was disabled between tick and fire", async () => {
    const runner = mock<SkillRunner>();
    const d = deps(runner, skillRow({ disabled: true, runAsUserId: null, runAsProfileId: null }));

    const result = await dispatchSkillCronFire(d, FIRE, SIGNAL);

    expect(result._unsafeUnwrap()).toEqual({ status: "skipped", reason: "skill_disabled" });
    expect(runner.invoke).not.toHaveBeenCalled();
    expect(d.store.skipKeyedRun).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      skillId: FIRE.skillId,
      trigger: "cron",
      inputs: {},
      idempotencyKey: KEY,
      skipReason: "skill_disabled",
      message: "skill_disabled",
      finishedAt: clock(),
    });
  });

  it("skips and leaves the run when its key holds one a crash left executed", async () => {
    const runner = mock<SkillRunner>();
    const d = deps(runner, skillRow({ disabled: true, runAsUserId: null, runAsProfileId: null }));
    d.store.skipKeyedRun.mockResolvedValue({ kind: "recovered", row: runRow("executed") });
    d.store.getRunByIdempotencyKey
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(runRow("executed"));

    const result = await dispatchSkillCronFire(d, FIRE, SIGNAL);

    expect(result._unsafeUnwrap()).toEqual({ status: "skipped", reason: "skill_disabled" });
    expect(runner.invoke).not.toHaveBeenCalled();
  });

  it("skips with reason 'not_scheduled' when the schedule was dropped between tick and fire", async () => {
    const runner = mock<SkillRunner>();
    const d = deps(
      runner,
      skillRow({ schedule: null, nextRunAt: null, runAsUserId: null, runAsProfileId: null }),
    );

    const result = await dispatchSkillCronFire(d, FIRE, SIGNAL);

    expect(result._unsafeUnwrap()).toEqual({ status: "skipped", reason: "not_scheduled" });
    expect(d.resolveRunAs).not.toHaveBeenCalled();
    expect(runner.invoke).not.toHaveBeenCalled();
  });

  it("skips with the fire's own reason when its claim finds it too late", async () => {
    const d = deps(
      runnerReturning(
        err({
          kind: "fire_refused",
          name: "morning-brief",
          refusal: { kind: "skipped", reason: "expired" },
        }),
      ),
    );

    const result = await dispatchSkillCronFire(d, FIRE, SIGNAL);

    expect(result._unsafeUnwrap()).toEqual({ status: "skipped", reason: "expired" });
    expect(d.store.skipKeyedRun).not.toHaveBeenCalled();
  });

  it("skips as not scheduled when the fire's row is gone", async () => {
    const d = deps(
      runnerReturning(
        err({ kind: "fire_refused", name: "morning-brief", refusal: { kind: "fire_gone" } }),
      ),
    );

    const result = await dispatchSkillCronFire(d, FIRE, SIGNAL);

    expect(result._unsafeUnwrap()).toEqual({ status: "skipped", reason: "not_scheduled" });
    expect(d.store.skipKeyedRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ skipReason: "not_scheduled" }),
    );
  });

  it("starts over on the skill as it is now when it changed before the claim", async () => {
    const runner = runnerReturning(
      err({ kind: "fire_refused", name: "morning-brief", refusal: { kind: "skill_changed" } }),
    );
    const d = deps(runner);
    d.store.getSkillById
      .mockResolvedValueOnce(skillRow())
      .mockResolvedValue(skillRow({ disabled: true, runAsUserId: null, runAsProfileId: null }));

    const result = await dispatchSkillCronFire(d, FIRE, SIGNAL);

    expect(result._unsafeUnwrap()).toEqual({ status: "skipped", reason: "skill_disabled" });
    expect(runner.invoke).toHaveBeenCalledOnce();
  });

  it("propagates a failure to build the run-as services without invoking", async () => {
    const runner = mock<SkillRunner>();
    const d = deps(runner);
    d.resolveRunAs.mockRejectedValue(new Error("skill run-as profile p-1 not found"));

    await expect(dispatchSkillCronFire(d, FIRE, SIGNAL)).rejects.toThrow(/profile p-1 not found/);
    expect(runner.invoke).not.toHaveBeenCalled();
  });

  it("returns completed/error when the skill itself fails, so the cron keeps firing", async () => {
    const runner = runnerReturning(
      ok({ runId: "run-err", status: "error", errorKind: "skill_raised", error: "boom" }),
    );

    const result = await dispatchSkillCronFire(deps(runner), FIRE, SIGNAL);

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
      detail: expect.stringContaining("runs only in `cogmo serve` with SANDBOX_RUNTIME set"),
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

    const d = deps(runner);

    const result = await dispatchSkillCronFire(d, FIRE, SIGNAL);

    // The detail can quote the skill: it goes to the tombstone, never to history.
    expect(result._unsafeUnwrap()).toEqual({ status: "skipped", reason });
    expect(d.store.skipKeyedRun).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ skipReason: reason, message: detail }),
    );
  });

  it("returns a wasm package failure a retry may clear as the error, for the activity to retry", async () => {
    const runner = runnerReturning(
      err({
        kind: "wasm_packages_unavailable",
        name: "morning-brief",
        error: { kind: "prefetch_failed", message: "cdn down" },
      }),
    );

    const result = await dispatchSkillCronFire(deps(runner), FIRE, SIGNAL);

    expect(result._unsafeUnwrapErr()).toEqual({
      kind: "wasm_packages_unavailable",
      failure: "prefetch_failed",
    });
  });

  it("propagates a thrown Error even when its message reads like a rejection", async () => {
    // Only the runner's rejection value skips.
    const runner = mock<SkillRunner>();
    runner.invoke.mockRejectedValue(new Error("registry lookup failed: skill not found in cache"));

    await expect(dispatchSkillCronFire(deps(runner), FIRE, SIGNAL)).rejects.toThrow(
      /registry lookup failed/,
    );
  });
});

/** The fire's run row at `recoveryPoint`; a finished one was swept. */
function runRow(recoveryPoint: SkillRunRecoveryPoint): SkillRunRow {
  const settled = recoveryPoint === "executed" || recoveryPoint === "finished";
  const failed = recoveryPoint === "finished";
  return {
    id: "run-1",
    skillId: FIRE.skillId,
    trigger: "cron",
    inputs: {},
    status: failed ? "error" : "running",
    output: null,
    error: failed ? "swept: no runtime dispatched the run" : null,
    errorKind: failed ? "host_lost" : null,
    skipReason: null,
    resourceUsage: settled ? { wallClockMs: 1, peakMemoryBytes: null } : null,
    idempotencyKey: KEY,
    recoveryPoint,
    deadlineAt: null,
    gitSha: "0123456789abcdef0123456789abcdef01234567",
    runAsUserId: RUN_AS_USER,
    runAsProfileId: RUN_AS_PROFILE,
    shadow: false,
    createdAt: new Date("2026-06-01T09:00:01Z"),
    finishedAt: settled ? new Date("2026-06-01T09:05:00Z") : null,
  };
}

/** The fire's run, finished with an output. */
const SUCCEEDED: SkillRunRow = {
  ...runRow("finished"),
  status: "success",
  output: { message: "ok" },
  error: null,
  errorKind: null,
};

/** The fire's skip tombstone, as another attempt wrote it. */
const TOMBSTONE: SkillRunRow = {
  ...runRow("finished"),
  error: "skill is disabled: morning-brief",
  errorKind: "fire_skipped",
  skipReason: "skill_disabled",
  resourceUsage: { wallClockMs: 0, peakMemoryBytes: null },
  gitSha: null,
  runAsUserId: null,
  runAsProfileId: null,
};

const INFLIGHT = err({ kind: "inflight", name: "morning-brief", runId: "run-1" } as const);

describe("dispatchSkillCronFire, when the runner finds its key's run in flight", () => {
  it("waits for the run to settle and returns what its recovery gives", async () => {
    const runner = mock<SkillRunner>();
    runner.invoke
      .mockResolvedValueOnce(INFLIGHT)
      .mockResolvedValueOnce(ok({ runId: "run-1", status: "success", output: {} }));
    const d = deps(runner);
    // No row when the fire reads its key; another attempt's row by the time it invokes.
    d.store.getRunByIdempotencyKey
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(runRow("dispatched"))
      .mockResolvedValueOnce(runRow("executed"));

    const result = await dispatchSkillCronFire(d, FIRE, SIGNAL);

    expect(result._unsafeUnwrap()).toEqual({
      status: "completed",
      runId: "run-1",
      runStatus: "success",
    });
    expect(d.store.getRunByIdempotencyKey).toHaveBeenCalledWith(expect.anything(), KEY);
    expect(d.sleep).toHaveBeenCalledWith(expect.any(Number), SIGNAL);
    expect(runner.invoke).toHaveBeenCalledTimes(2);
    expect(runner.invoke).toHaveBeenLastCalledWith(
      expect.objectContaining({ idempotencyKey: KEY }),
    );
  });

  it("returns the swept outcome once the sweeper finishes the run", async () => {
    const runner = mock<SkillRunner>();
    runner.invoke.mockResolvedValueOnce(INFLIGHT).mockResolvedValueOnce(
      ok({
        runId: "run-1",
        status: "error",
        errorKind: "host_lost",
        error: "swept: no runtime dispatched the run",
      }),
    );
    const d = deps(runner);
    d.store.getRunByIdempotencyKey
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(runRow("finished"));

    const result = await dispatchSkillCronFire(d, FIRE, SIGNAL);

    expect(result._unsafeUnwrap()).toEqual({
      status: "completed",
      runId: "run-1",
      runStatus: "error",
    });
    expect(runner.invoke).toHaveBeenCalledTimes(2);
  });

  it("rejects promptly when the activity is cancelled during the wait", async () => {
    const runner = mock<SkillRunner>();
    runner.invoke.mockResolvedValue(INFLIGHT);
    const d = deps(runner);
    d.store.getRunByIdempotencyKey
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue(runRow("dispatched"));
    d.sleep.mockImplementation((ms, signal) => sleepFor(ms, undefined, { signal }));
    const cancel = new AbortController();

    const dispatched = dispatchSkillCronFire(d, FIRE, cancel.signal);
    await vi.waitFor(() => expect(d.sleep).toHaveBeenCalled());
    cancel.abort(new Error("activity cancelled"));

    await expect(dispatched).rejects.toThrow();
    expect(runner.invoke).toHaveBeenCalledOnce();
  });
});

describe("dispatchSkillCronFire, when the fire's run already exists", () => {
  const SKILL_STATES = [
    {
      state: "disabled",
      row: skillRow({ disabled: true, runAsUserId: null, runAsProfileId: null }),
    },
    {
      state: "unscheduled",
      row: skillRow({ schedule: null, nextRunAt: null, runAsUserId: null, runAsProfileId: null }),
    },
    { state: "deleted", row: null },
  ];

  it.each(SKILL_STATES)(
    "waits out a run in flight on a $state skill and returns the run's result",
    async ({ row }) => {
      const runner = mock<SkillRunner>();
      const d = deps(runner, row);
      d.store.getRunByIdempotencyKey
        .mockResolvedValueOnce(runRow("dispatched"))
        .mockResolvedValueOnce(SUCCEEDED);

      const result = await dispatchSkillCronFire(d, FIRE, SIGNAL);

      expect(result._unsafeUnwrap()).toEqual({
        status: "completed",
        runId: "run-1",
        runStatus: "success",
      });
      expect(d.sleep).toHaveBeenCalledOnce();
      expect(runner.invoke).not.toHaveBeenCalled();
    },
  );

  it.each(SKILL_STATES)(
    "returns a finished run's result on a $state skill, not a skip",
    async ({ row }) => {
      const runner = mock<SkillRunner>();
      const d = deps(runner, row);
      d.store.getRunByIdempotencyKey.mockResolvedValue(runRow("finished"));

      const result = await dispatchSkillCronFire(d, FIRE, SIGNAL);

      expect(result._unsafeUnwrap()).toEqual({
        status: "completed",
        runId: "run-1",
        runStatus: "error",
      });
      expect(runner.invoke).not.toHaveBeenCalled();
    },
  );

  it("finishes an executed run through the runner's keyed recovery", async () => {
    const runner = runnerReturning(ok({ runId: "run-1", status: "success", output: {} }));
    const d = deps(runner);
    d.store.getRunByIdempotencyKey.mockResolvedValue(runRow("executed"));

    const result = await dispatchSkillCronFire(d, FIRE, SIGNAL);

    expect(result._unsafeUnwrap()).toMatchObject({ status: "completed", runId: "run-1" });
    expect(runner.invoke).toHaveBeenCalledOnce();
    expect(d.sleep).not.toHaveBeenCalled();
  });
});

describe("dispatchSkillCronFire, when a run starts under its key after the fire read it", () => {
  it("waits out the run instead of skipping", async () => {
    const runner = mock<SkillRunner>();
    const d = deps(runner, skillRow({ disabled: true, runAsUserId: null, runAsProfileId: null }));
    // No row when the fire reads its key; a stalled attempt's by the time it skips.
    d.store.getRunByIdempotencyKey
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(runRow("started"))
      .mockResolvedValueOnce(SUCCEEDED);
    d.store.skipKeyedRun.mockResolvedValue({ kind: "recovered", row: runRow("started") });

    const result = await dispatchSkillCronFire(d, FIRE, SIGNAL);

    expect(result._unsafeUnwrap()).toEqual({
      status: "completed",
      runId: "run-1",
      runStatus: "success",
    });
    expect(d.sleep).toHaveBeenCalledOnce();
    expect(runner.invoke).not.toHaveBeenCalled();
  });

  it("skips a fire whose key holds another attempt's skip", async () => {
    const runner = mock<SkillRunner>();
    const d = deps(runner);
    d.store.getRunByIdempotencyKey.mockResolvedValue(TOMBSTONE);

    const result = await dispatchSkillCronFire(d, FIRE, SIGNAL);

    expect(result._unsafeUnwrap()).toEqual({
      status: "skipped",
      reason: "skill_disabled",
    });
    expect(runner.invoke).not.toHaveBeenCalled();
  });
});

describe("fenceSkillCronFire", () => {
  it("writes the skip tombstone under the fire's key", async () => {
    const d = deps(mock<SkillRunner>());

    const fenced = await fenceSkillCronFire(d, { ...FIRE, reason: "handler_failed" }, SIGNAL);

    expect(fenced).toEqual({ kind: "fenced" });
    expect(d.store.skipKeyedRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        idempotencyKey: KEY,
        skipReason: "handler_failed",
        message: "handler_failed",
      }),
    );
  });

  it("reads its own tombstone, written by an earlier attempt, as fenced", async () => {
    const d = deps(mock<SkillRunner>());
    d.store.skipKeyedRun.mockResolvedValue({ kind: "recovered", row: TOMBSTONE });

    const fenced = await fenceSkillCronFire(d, { ...FIRE, reason: "handler_failed" }, SIGNAL);

    expect(fenced).toEqual({ kind: "fenced" });
    expect(d.store.sweepRun).not.toHaveBeenCalled();
  });

  it("closes a run still at started through the sweeper's transition", async () => {
    const d = deps(mock<SkillRunner>());
    d.store.skipKeyedRun.mockResolvedValue({ kind: "recovered", row: runRow("started") });
    d.store.sweepRun.mockResolvedValue({ kind: "swept" });

    const fenced = await fenceSkillCronFire(d, { ...FIRE, reason: "handler_failed" }, SIGNAL);

    expect(fenced).toEqual({ kind: "closed", runId: "run-1" });
    expect(d.store.sweepRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        run: expect.objectContaining({ id: "run-1", stuckAt: "started" }),
      }),
    );
    expect(d.sleep).not.toHaveBeenCalled();
  });

  it.each([
    { state: "dispatched before the close", row: runRow("started"), close: "moved_on" },
    { state: "dispatched", row: runRow("dispatched"), close: null },
  ] as const)("waits out a run $state until it settles", async ({ row, close }) => {
    const d = deps(mock<SkillRunner>());
    d.store.skipKeyedRun.mockResolvedValue({ kind: "recovered", row });
    if (close !== null) d.store.sweepRun.mockResolvedValue({ kind: close });
    d.store.getRunByIdempotencyKey
      .mockResolvedValueOnce(runRow("dispatched"))
      .mockResolvedValueOnce(SUCCEEDED);

    const fenced = await fenceSkillCronFire(
      d,
      { ...FIRE, reason: "wasm_packages_unavailable", failure: "network_failed" },
      SIGNAL,
    );

    expect(fenced).toEqual({ kind: "settled", runId: "run-1" });
    expect(d.sleep).toHaveBeenCalledOnce();
    expect(d.store.skipKeyedRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        skipReason: "wasm_packages_unavailable",
        message: "wasm packages unavailable: network_failed",
      }),
    );
  });
});

describe("dispatchSkillCronFire over the store", () => {
  let db: Database;
  let tx: Transactor;
  let close: () => Promise<void>;
  const store = new DrizzleSkillStore();

  beforeAll(async () => {
    ({ db, tx, close } = await createTestDatabase());
  });

  afterAll(async () => {
    await close();
  });

  it("fences a disabled skill's skipped fire: a stalled attempt's keyed start replays the skip", async () => {
    const [user] = await db.insert(users).values({}).returning({ id: users.id });
    const [profile] = await db
      .insert(profiles)
      .values({ userId: null, name: "default", basePrompt: "", model: "m", toolSet: [] })
      .returning({ id: profiles.id });
    const runAs = {
      userId: expectDefined(user, "user").id,
      profileId: expectDefined(profile, "profile").id,
    };
    const skill = await tx((trx) =>
      store.insertSkill(trx, {
        name: "morning-brief",
        tier: "wasm",
        riskTier: "auto",
        effects: [],
        schedule: null,
        scheduleNextRunAt: null,
        scheduleRunAs: null,
        gitSha: "0123456789abcdef0123456789abcdef01234567",
        lockfileHash: null,
        inputs: { type: "object", properties: {} },
        outputs: null,
      }),
    );
    await db.update(skills).set({ disabled: true }).where(eq(skills.id, skill.id));
    const fire = { ...FIRE, skillId: skill.id };
    const runner = mock<SkillRunner>();

    const skipped = await dispatchSkillCronFire(
      {
        runner,
        runInTx: tx,
        store,
        agentStore: new DrizzleAgentStore(),
        clock,
        resolveRunAs: vi.fn(),
        sleep: vi.fn(),
      },
      fire,
      SIGNAL,
    );

    expect(skipped._unsafeUnwrap()).toMatchObject({ status: "skipped", reason: "skill_disabled" });
    const stalled = await startRun(
      { store, runInTx: tx },
      {
        skillId: skill.id,
        trigger: "cron",
        inputs: {},
        gitSha: skill.gitSha,
        runAs,
        idempotencyKey: `skill-cron:${skill.id}:${FIRE.scheduledFor}`,
      },
    );
    expect(stalled).toMatchObject({
      kind: "replay",
      result: { status: "error", errorKind: "fire_skipped" },
    });
  });

  it("closes a started run at the closing fence, so its dispatch gate withholds the task", async () => {
    const [user] = await db.insert(users).values({}).returning({ id: users.id });
    const [profile] = await db
      .insert(profiles)
      .values({ userId: null, name: "closing", basePrompt: "", model: "m", toolSet: [] })
      .returning({ id: profiles.id });
    const skill = await tx((trx) =>
      store.insertSkill(trx, {
        name: "pool-queued",
        tier: "wasm",
        riskTier: "auto",
        effects: [],
        schedule: null,
        scheduleNextRunAt: null,
        scheduleRunAs: null,
        gitSha: "0123456789abcdef0123456789abcdef01234567",
        lockfileHash: null,
        inputs: { type: "object", properties: {} },
        outputs: null,
      }),
    );
    const fire = { ...FIRE, skillId: skill.id };
    // The last attempt's run, queued for a pool worker when the fire failed.
    const start = await startRun(
      { store, runInTx: tx },
      {
        skillId: skill.id,
        trigger: "cron",
        inputs: {},
        gitSha: skill.gitSha,
        runAs: {
          userId: expectDefined(user, "user").id,
          profileId: expectDefined(profile, "profile").id,
        },
        idempotencyKey: `skill-cron:${skill.id}:${FIRE.scheduledFor}`,
      },
    );
    assertKind(start, "execute");

    const fenced = await fenceSkillCronFire(
      {
        runner: mock<SkillRunner>(),
        runInTx: tx,
        store,
        agentStore: new DrizzleAgentStore(),
        clock,
        resolveRunAs: vi.fn(),
        sleep: vi.fn(),
      },
      { ...fire, reason: "handler_failed" },
      SIGNAL,
    );

    expect(fenced).toEqual({ kind: "closed", runId: start.runId });
    // A worker frees up: the stalled attempt's dispatch gate finds no `started` row.
    const dispatch = await tx((trx) =>
      store.transitionToDispatched(trx, { id: start.runId, deadlineAt: new Date() }),
    );
    expect(dispatch).toMatchObject({
      kind: "swept",
      row: { recoveryPoint: "finished", errorKind: "host_lost" },
    });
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
