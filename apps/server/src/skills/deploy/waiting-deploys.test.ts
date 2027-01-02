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
