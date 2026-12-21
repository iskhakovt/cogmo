import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { codingTaskRow } from "../../test/coding-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import { checkExecutable, type ExecuteTrigger } from "./check-executable.js";
import type { ExecuteStreamHandle } from "./progress-stream.js";
import type { CodingStore, CodingTaskRow } from "./store/index.js";

const ASSIGNMENT = { type: "host-path", branch: "cogmo/t", worktreePath: "/wt/t" } as const;

function check(row: Partial<CodingTaskRow>, trigger: ExecuteTrigger) {
  const store = mock<CodingStore>();
  store.getTask.mockResolvedValue(
    codingTaskRow({
      status: "executing",
      planApprovedAt: new Date(),
      sessionId: "sess-1",
      worktreeAssignment: ASSIGNMENT,
      ...row,
    }),
  );
  const stream = mock<ExecuteStreamHandle>();
  stream.fail.mockResolvedValue(undefined);
  return {
    stream,
    run: () =>
      checkExecutable(
        { runInTx: fakeRunInTx, store, executeStream: () => stream },
        { taskId: "t", trigger },
      ),
  };
}

describe("checkExecutable", () => {
  it("resumes the plan's session for the approved plan's run", async () => {
    const c = check({}, "approved");

    expect((await c.run())._unsafeUnwrap()).toEqual({ session: "resume" });
    expect(c.stream.fail).not.toHaveBeenCalled();
  });

  it("starts a fix pass's fresh session, needing no session id", async () => {
    const c = check({ sessionId: null }, "fix");

    expect((await c.run())._unsafeUnwrap()).toEqual({ session: "fix" });
  });

  it.each([
    { field: "plan_approved_at", row: { planApprovedAt: null } },
    { field: "session_id", row: { sessionId: null } },
    { field: "worktree_assignment", row: { worktreeAssignment: null } },
  ] as const)("names a missing $field and fails the stream", async ({ field, row }) => {
    const c = check(row, "approved");

    expect((await c.run())._unsafeUnwrapErr()).toEqual({ kind: "invariant", missing: field });
    expect(c.stream.fail).toHaveBeenCalledTimes(1);
  });

  it("still returns the invariant when the stream's notice fails", async () => {
    const c = check({ sessionId: null }, "approved");
    c.stream.fail.mockRejectedValue(new Error("delivery failed"));

    expect((await c.run())._unsafeUnwrapErr()).toEqual({
      kind: "invariant",
      missing: "session_id",
    });
  });
});
