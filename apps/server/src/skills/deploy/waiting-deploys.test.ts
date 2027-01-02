import { expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import { deployFactsFixture } from "../../test/skills-fixtures.js";
import type { SkillRunner } from "../runner.js";
import type { SkillDeployRow, SkillRow, SkillStore } from "../store/index.js";
import { deployQuestion } from "./deploy-card.js";
import type { DeployOutcome } from "./load-deploy-outcome.js";
import { waitingDeploys } from "./waiting-deploys.js";

const outcome = (deployId: string, status: DeployOutcome["status"]): DeployOutcome => ({
  status,
  skillId: "s-echo",
  deployId,
  skillName: "echo",
  riskTier: "approve",
  gitSha: `${deployId}-5678`,
  facts: deployFactsFixture(),
});

/** What waits when `read` is what each pending deploy of `echo` reads as by now. */
function waiting(read: Record<string, DeployOutcome | Error | null>) {
  const skillStore = mock<Pick<SkillStore, "listPendingDeploys" | "listAllSkills">>();
  skillStore.listAllSkills.mockResolvedValue([mock<SkillRow>({ id: "s-echo", name: "echo" })]);
  skillStore.listPendingDeploys.mockResolvedValue(
    Object.keys(read).map((id) =>
      mock<SkillDeployRow>({ id, skillId: "s-echo", gitSha: `${id}-5678` }),
    ),
  );
  const skillRunner = mock<Pick<SkillRunner, "loadDeployOutcome">>();
  skillRunner.loadDeployOutcome.mockImplementation(async (id) => {
    const found = read[id] ?? null;
    if (found instanceof Error) throw found;
    return found;
  });
  return waitingDeploys({ runInTx: fakeRunInTx, skillStore, skillRunner });
}

it("asks about every pending deploy as its message does, two of one skill included", async () => {
  const first = outcome("d-1", "pending_approval");
  const second = outcome("d-2", "pending_approval");
  expect(await waiting({ "d-1": first, "d-2": second })).toEqual([
    deployQuestion(first),
    deployQuestion(second),
  ]);
});

it("leaves out one decided meanwhile", async () => {
  expect(await waiting({ "d-1": outcome("d-1", "live"), "d-2": null })).toEqual([]);
});

it("says so of a version that doesn't read, offers only Deny, and still lists the others", async () => {
  const reads = outcome("d-2", "pending_approval");
  expect(await waiting({ "d-1": new Error("does not read"), "d-2": reads })).toEqual([
    {
      text: expect.stringMatching(/: echo\nCommit: d-1-567\nThis version couldn't be read/),
      buttons: [{ label: "❌ Deny", code: "skill2:d-1:deny" }],
    },
    deployQuestion(reads),
  ]);
});
