import { expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { deployFactsFixture } from "../../test/skills-fixtures.js";
import type { SkillRunner, SkillSummary } from "../runner.js";
import { deployQuestion } from "./deploy-card.js";
import type { DeployOutcome } from "./load-deploy-outcome.js";
import { waitingDeploys } from "./waiting-deploys.js";

const skill = (name: string, deployId: string | null): SkillSummary => ({
  name,
  tier: "wasm",
  riskTier: "approve",
  disabled: false,
  gitSha: "abc1234",
  pendingDeploy: deployId === null ? null : { id: deployId, gitSha: "def5678", priorGitSha: null },
});
const outcome = (deployId: string, status: DeployOutcome["status"]): DeployOutcome => ({
  status,
  skillId: `skill-of-${deployId}`,
  deployId,
  skillName: "echo",
  riskTier: "approve",
  gitSha: "def5678",
  facts: deployFactsFixture(),
});

it("asks about each pending deploy as its message does, and about none decided meanwhile", async () => {
  const runner = mock<Pick<SkillRunner, "listAll" | "loadDeployOutcome">>();
  runner.listAll.mockResolvedValue([
    skill("live", null),
    skill("waits", "d-1"),
    skill("approved meanwhile", "d-2"),
    skill("denied meanwhile", "d-3"),
  ]);
  const waits = outcome("d-1", "pending_approval");
  const read: Record<string, DeployOutcome> = { "d-1": waits, "d-2": outcome("d-2", "live") };
  runner.loadDeployOutcome.mockImplementation(async (id) => read[id] ?? null);

  expect(await waitingDeploys(runner)).toEqual([deployQuestion(waits)]);
});

it("says so of a version that doesn't read, offers only Deny, and still lists the others", async () => {
  const runner = mock<Pick<SkillRunner, "listAll" | "loadDeployOutcome">>();
  runner.listAll.mockResolvedValue([skill("broken", "d-1"), skill("waits", "d-2")]);
  const waits = outcome("d-2", "pending_approval");
  runner.loadDeployOutcome.mockImplementation(async (id) => {
    if (id === "d-1") throw new Error("does not read");
    return waits;
  });

  expect(await waitingDeploys(runner)).toEqual([
    {
      text: expect.stringMatching(/broken\nThis version couldn't be read/),
      buttons: [{ label: "❌ Deny", code: "skill2:d-1:deny" }],
    },
    deployQuestion(waits),
  ]);
});
