import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { codingTaskRow } from "../../test/coding-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import type { CodingStore, CodingTaskStatus } from "./store/index.js";
import { type ReadVerifyHandOffArgs, readVerifyHandOff } from "./verify-outcomes.js";

const TOKEN = "coding-task-verify:cli-done-t@run-1";
const SUCCESSOR = "coding-task-execute-fix:presubmit-refused-t-f1@run-2";

/** What `readVerifyHandOff` reads from a row at `status`, claimed by `claimant` at `passes`. */
async function read(
  row: { status: CodingTaskStatus; claimant: string | null; passes: number } | undefined,
  args: Pick<ReadVerifyHandOffArgs, "handOff">,
) {
  const store = mock<CodingStore>();
  store.getTask.mockResolvedValue(
    row === undefined
      ? undefined
      : codingTaskRow({
          status: row.status,
          claimedByRunId: row.claimant,
          presubmitFixPasses: row.passes,
        }),
  );
  return readVerifyHandOff(
    { runInTx: fakeRunInTx, store },
    { taskId: "t", token: TOKEN, fixPass: 0, ...args },
  );
}

describe("readVerifyHandOff", () => {
  describe("after the hand-back to a fix pass", () => {
    const handOff = "pending_fix" as const;

    it.each([
      { status: "pending_fix", claimant: TOKEN, passes: 1, expected: "handed_off" },
      { status: "executing", claimant: SUCCESSOR, passes: 1, expected: "handed_off" },
      { status: "verifying", claimant: SUCCESSOR, passes: 1, expected: "handed_off" },
      { status: "pr_open", claimant: SUCCESSOR, passes: 1, expected: "handed_off" },
      { status: "verifying", claimant: TOKEN, passes: 0, expected: "moved" },
      { status: "failed", claimant: SUCCESSOR, passes: 1, expected: "handed_off" },
      { status: "cancelled", claimant: TOKEN, passes: 1, expected: "ended" },
      { status: "failed", claimant: TOKEN, passes: 0, expected: "ended" },
    ] as const)(
      "a row at $status claimed by $claimant at pass $passes reads $expected",
      async ({ expected, ...row }) => {
        expect(await read(row, { handOff })).toBe(expected);
      },
    );

    it("reads a missing row as moved", async () => {
      expect(await read(undefined, { handOff })).toBe("moved");
    });
  });

  describe("after the advance to pushed", () => {
    const handOff = "pushed" as const;

    it.each([
      { status: "pushed", claimant: TOKEN, passes: 0, expected: "handed_off" },
      { status: "verifying", claimant: TOKEN, passes: 0, expected: "moved" },
      { status: "pushed", claimant: SUCCESSOR, passes: 0, expected: "moved" },
      { status: "cancelled", claimant: TOKEN, passes: 0, expected: "ended" },
      { status: "failed", claimant: SUCCESSOR, passes: 0, expected: "moved" },
    ] as const)(
      "a row at $status claimed by $claimant reads $expected",
      async ({ expected, ...row }) => {
        expect(await read(row, { handOff })).toBe(expected);
      },
    );
  });

  describe("after the PR's record", () => {
    const handOff = "pr_open" as const;

    it.each([
      { status: "pr_open", claimant: TOKEN, passes: 0, expected: "handed_off" },
      { status: "pr_open", claimant: SUCCESSOR, passes: 0, expected: "moved" },
      { status: "cancelled", claimant: TOKEN, passes: 0, expected: "ended" },
      { status: "failed", claimant: SUCCESSOR, passes: 0, expected: "moved" },
      { status: "pushed", claimant: TOKEN, passes: 0, expected: "moved" },
    ] as const)(
      "a row at $status claimed by $claimant reads $expected",
      async ({ expected, ...row }) => {
        expect(await read(row, { handOff })).toBe(expected);
      },
    );
  });
});
