import { CancelledFailure } from "@temporalio/common";
import { err } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import {
  fakeCodingSandbox,
  fakeExecHandle,
  insertCodingTaskAt,
} from "../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleCodingStore } from "./store/index.js";
import { codingRepos } from "./store/schema.js";
import { PRESUBMIT_FIX_PASSES } from "./types.js";
import { readVerifyTimeout, runVerify } from "./verify-stage.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleCodingStore();
const owedEvents = new DrizzleOwedEventStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

const TOKEN = "coding-task-verify:cli-done-t@run-1";
const ASSIGNMENT = { type: "host-path", branch: "cogmo/t", worktreePath: "/worktrees/t" } as const;
const BOUNDS = { cancellation: new AbortController().signal, intervalMs: 3_600_000 };

/** A task the verify run `TOKEN` claimed at `verifying`. */
async function verifyingTask(): Promise<string> {
  const taskId = await insertCodingTaskAt(tx, store, "pending_verify", ASSIGNMENT);
  await tx((trx) =>
    store.transitionTaskStatus(trx, taskId, "pending_verify", "verifying", { claim: TOKEN }),
  );
  return taskId;
}

/** The verify container, live in this process, whose suite prints `output` and exits `exitCode`. */
function suite(script: { output: string; exitCode: number }) {
  const fake = fakeCodingSandbox(async () =>
    fakeExecHandle({ stdout: script.output, exitCode: script.exitCode }),
  );
  fake.setResumable(true);
  const relay = { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) };
  return {
    fake,
    deps: { runInTx: tx, store, owedEvents, relay, sandbox: fake.sandbox },
    args: (taskId: string) => ({
      taskId,
      token: TOKEN,
      state: LIVE_STATE,
      timeoutSeconds: 30,
    }),
  };
}

/** The state of `fakeCodingSandbox`'s one session. */
const LIVE_STATE = {
  taskId: "t",
  containerRowId: "row-1",
  dockerId: "docker-1",
} as const;

async function owed(): Promise<Array<{ name: string; id: string }>> {
  const due = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 100 }));
  return due.flatMap((d) =>
    d.kind === "parsed" ? [{ name: d.row.event.name, id: d.row.eventId }] : [],
  );
}

const row = async (taskId: string) =>
  expectDefined(await tx((trx) => store.getTask(trx, taskId)), "the task");

describe("readVerifyTimeout", () => {
  it("reads the repo's suite cap", async () => {
    const taskId = await verifyingTask();
    expect(await readVerifyTimeout({ runInTx: tx, store }, { taskId })).toBe(30);
  });
});

describe("runVerify", () => {
  it("a passing suite stores its output on the row and owes nothing", async () => {
    const taskId = await verifyingTask();
    const s = suite({ output: "all green\n", exitCode: 0 });

    expect(expectOk(await runVerify(s.deps, s.args(taskId), BOUNDS))).toBe("passed");

    const task = await row(taskId);
    expect(task.status).toBe("verifying");
    expect(task.verifyOutput).toContain("all green");
    expect(await owed()).toEqual([]);
  });

  it("a repo without a check command passes with no output stored, whatever its shell prints", async () => {
    const taskId = await verifyingTask();
    await db.update(codingRepos).set({ verifyCommand: "true" });
    const s = suite({ output: "welcome\n", exitCode: 0 });

    expect(expectOk(await runVerify(s.deps, s.args(taskId), BOUNDS))).toBe("passed");
    expect((await row(taskId)).verifyOutput).toBeNull();
  });

  it("runs the suite under the cap the workflow sized the activity with", async () => {
    const taskId = await verifyingTask();
    const s = suite({ output: "all green\n", exitCode: 0 });

    expectOk(await runVerify(s.deps, { ...s.args(taskId), timeoutSeconds: 7 }, BOUNDS));

    const session = expectDefined(await s.fake.sandbox.tryResumeByTaskId(taskId), "the session");
    const [, opts] = expectDefined(vi.mocked(session.execStreaming).mock.calls[0], "the suite");
    expect(opts).toMatchObject({ timeoutMs: 7_000 });
  });

  it("a passing suite whose output carries NUL bytes stores it without them", async () => {
    const taskId = await verifyingTask();
    const s = suite({ output: "ok\u0000done\n", exitCode: 0 });

    expect(expectOk(await runVerify(s.deps, s.args(taskId), BOUNDS))).toBe("passed");

    expect((await row(taskId)).verifyOutput).toBe("okdone\n");
  });

  it("masks a token a NUL byte splits", async () => {
    const taskId = await verifyingTask();
    const head = "ghp_abcdefghij";
    const tail = "klmnopqrstuvwxyz0123456789";
    const s = suite({ output: `token ${head}\u0000${tail}\n`, exitCode: 0 });

    expectOk(await runVerify(s.deps, s.args(taskId), BOUNDS));

    const stored = (await row(taskId)).verifyOutput ?? "";
    expect(stored).not.toContain(`${head}${tail}`);
    expect(stored).toContain("REDACTED");
  });

  it("a failing suite of a run that names no pass fails the task with its output and owes task-failed alone", async () => {
    const taskId = await verifyingTask();
    const s = suite({ output: "1 failed\n", exitCode: 3 });

    expect((await runVerify(s.deps, s.args(taskId), BOUNDS))._unsafeUnwrapErr()).toEqual({
      kind: "recorded",
      reason: "verify_failed",
    });

    const task = await row(taskId);
    expect(task.status).toBe("failed");
    expect(task.failureReason).toBe("verify_failed");
    expect(task.failureDetail).toMatch(/^exit 3\n\n1 failed/);
    expect(task.verifyOutput).toContain("1 failed");
    expect((await owed()).map((e) => e.name)).toEqual(["coding/task/failed"]);
    expect(s.deps.relay.wake).toHaveBeenCalled();
  });

  it("a failing suite with a pass left records its findings under the run's key and hands back", async () => {
    const taskId = await verifyingTask();
    const s = suite({ output: "1 failed\n", exitCode: 3 });

    const decided = await runVerify(s.deps, { ...s.args(taskId), fixPass: 1 }, BOUNDS);

    expect(expectOk(decided)).toBe("hand_back");
    expect(await row(taskId)).toMatchObject({
      status: "verifying",
      failureReason: null,
      verifyOutput: "1 failed\n",
      verifyFindings: {
        runId: TOKEN,
        fixPass: 1,
        reason: "verify_failed",
        output: "exit 3\n\n1 failed\n",
      },
    });
    expect(await owed()).toEqual([]);
  });

  it("a suite past its cap hands back with the timeout named", async () => {
    const taskId = await verifyingTask();
    const s = suite({ output: "", exitCode: 0 });
    vi.mocked(
      expectDefined(await s.fake.sandbox.tryResumeByTaskId(taskId), "the session").execStreaming,
    ).mockImplementation(async () =>
      fakeExecHandle({
        stdout: "slow\n",
        exited: Promise.resolve(err({ kind: "timed_out", deadline: "total", timeoutMs: 30_000 })),
      }),
    );

    const decided = await runVerify(s.deps, { ...s.args(taskId), fixPass: 0 }, BOUNDS);

    expect(expectOk(decided)).toBe("hand_back");
    expect((await row(taskId)).verifyFindings).toMatchObject({
      fixPass: 0,
      reason: "verify_timed_out",
      output: expect.stringMatching(/^exit 124\n\nslow\n/),
    });
  });

  it("a failing suite with no pass left fails the task, recording no findings", async () => {
    const taskId = await verifyingTask();
    const s = suite({ output: "1 failed\n", exitCode: 3 });

    const decided = await runVerify(
      s.deps,
      { ...s.args(taskId), fixPass: PRESUBMIT_FIX_PASSES },
      BOUNDS,
    );

    expect(decided._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "verify_failed" });
    expect(await row(taskId)).toMatchObject({ status: "failed", verifyFindings: null });
  });

  it("a container this process did not start fails the task sandbox_not_released, running nothing", async () => {
    const taskId = await verifyingTask();
    const s = suite({ output: "", exitCode: 0 });
    s.fake.setResumable(false);

    expect((await runVerify(s.deps, s.args(taskId), BOUNDS))._unsafeUnwrapErr()).toEqual({
      kind: "recorded",
      reason: "sandbox_not_released",
    });
    expect(vi.mocked(s.fake.sandbox.tryResumeByTaskId)).toHaveBeenCalledWith(taskId);
    expect((await row(taskId)).failureReason).toBe("sandbox_not_released");
  });

  it("a container whose docker id is not the run's is not live", async () => {
    const taskId = await verifyingTask();
    const s = suite({ output: "", exitCode: 0 });
    const args = { ...s.args(taskId), state: { ...LIVE_STATE, dockerId: "docker-2" } };

    expect((await runVerify(s.deps, args, BOUNDS))._unsafeUnwrapErr()).toEqual({
      kind: "recorded",
      reason: "sandbox_not_released",
    });
  });

  it("a suite the task left during writes no verdict and owes nothing", async () => {
    const taskId = await verifyingTask();
    const s = suite({ output: "", exitCode: 0 });
    vi.mocked(
      expectDefined(await s.fake.sandbox.tryResumeByTaskId(taskId), "the session").execStreaming,
    ).mockImplementation(async () => {
      await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));
      return fakeExecHandle({ stdout: "late\n", exitCode: 1 });
    });

    expect((await runVerify(s.deps, s.args(taskId), BOUNDS))._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "ended",
      status: "cancelled",
    });
    const task = await row(taskId);
    expect(task.failureReason).toBe("user_cancelled");
    expect(task.verifyOutput).toBeNull();
    expect(await owed()).toEqual([]);
  });

  it("a task the run no longer holds runs no suite", async () => {
    const taskId = await verifyingTask();
    const s = suite({ output: "", exitCode: 0 });
    await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));

    expect((await runVerify(s.deps, s.args(taskId), BOUNDS))._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "ended",
      status: "cancelled",
    });
    expect(vi.mocked(s.fake.sandbox.tryResumeByTaskId)).not.toHaveBeenCalled();
    expect(await owed()).toEqual([]);
  });

  it("Temporal's cancellation throws, writing no verdict", async () => {
    const taskId = await verifyingTask();
    const s = suite({ output: "", exitCode: 0 });

    await expect(
      runVerify(s.deps, s.args(taskId), { ...BOUNDS, cancellation: AbortSignal.abort() }),
    ).rejects.toBeInstanceOf(CancelledFailure);
    expect((await row(taskId)).verifyOutput).toBeNull();
  });
});
