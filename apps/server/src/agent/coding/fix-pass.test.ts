import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import {
  codingRepoRow,
  codingTaskRow,
  FAILED_SUITE_FINDINGS,
  REFUSED_PRESUBMIT_VERDICT,
} from "../../test/coding-fixtures.js";
import { loadFixContext } from "./fix-pass.js";
import type { CodingStore, CodingTaskRow } from "./store/index.js";

const FAKE_TX = { __mockTx: true } as never;
const runInTx: Transactor = (cb) => cb(FAKE_TX);

function load(task: Partial<CodingTaskRow>) {
  const store = mock<CodingStore>();
  store.getTask.mockResolvedValue(codingTaskRow({ status: "executing", ...task }));
  return loadFixContext({ runInTx, store }, "t", codingRepoRow({ taskTokenBudget: 1_000 }));
}

const REFUSED = { kind: "refused", findings: REFUSED_PRESUBMIT_VERDICT.findings };
const SUITE = { kind: "verify_failed", output: FAILED_SUITE_FINDINGS.output };

describe("loadFixContext", () => {
  it.each([
    {
      name: "a refusal",
      task: { presubmitFixPasses: 1, presubmitVerdict: REFUSED_PRESUBMIT_VERDICT },
      cause: REFUSED,
    },
    {
      name: "a failed suite",
      task: { presubmitFixPasses: 1, verifyFindings: FAILED_SUITE_FINDINGS },
      cause: SUITE,
    },
    {
      name: "a refusal after an earlier pass's failed suite",
      task: {
        presubmitFixPasses: 2,
        verifyFindings: FAILED_SUITE_FINDINGS,
        presubmitVerdict: { ...REFUSED_PRESUBMIT_VERDICT, fixPass: 1 },
      },
      cause: REFUSED,
    },
    {
      name: "a failed suite after an earlier pass's refusal",
      task: {
        presubmitFixPasses: 2,
        presubmitVerdict: REFUSED_PRESUBMIT_VERDICT,
        verifyFindings: { ...FAILED_SUITE_FINDINGS, fixPass: 1 },
      },
      cause: SUITE,
    },
  ])("carries $name of the pass before", async ({ task, cause }) => {
    expect((await load(task)).fix.cause).toEqual(cause);
  });

  it("throws when the pass before recorded neither", async () => {
    await expect(
      load({
        presubmitFixPasses: 2,
        presubmitVerdict: REFUSED_PRESUBMIT_VERDICT,
        verifyFindings: FAILED_SUITE_FINDINGS,
      }),
    ).rejects.toThrow(/records nothing for fix pass 2/);
  });

  it("leaves what the task's sessions have not used of its budget, never below 0", async () => {
    const task = { presubmitFixPasses: 1, verifyFindings: FAILED_SUITE_FINDINGS };
    const used = (tokens_input: number) => ({ ...task, resourceUsage: { tokens_input } });
    expect((await load(used(400))).fix.tokenBudgetLeft).toBe(600);
    expect((await load(used(4_000))).fix.tokenBudgetLeft).toBe(0);
  });
});
