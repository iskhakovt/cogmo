import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { deployQuestion } from "../skills/deploy/deploy-card.js";
import type { DeployOutcome } from "../skills/deploy/load-deploy-outcome.js";
import type { SkillRunner } from "../skills/runner.js";
import { fakeRunInTx, mockTransportStore } from "../test/factories.js";
import {
  deployFactsFixture,
  FIXTURE_DEPLOY_ID,
  FIXTURE_SKILL_ID,
} from "../test/skills-fixtures.js";
import type { ChannelActions } from "./channel-actions.js";
import {
  createSkillDeployOutcomeActivities,
  skillDeployOutcomeFunction,
} from "./skill-deploy-outcome.js";

const EVENT = { conversationId: "conv-1", deployId: FIXTURE_DEPLOY_ID };
const OUTCOME: DeployOutcome = {
  status: "live",
  skillId: FIXTURE_SKILL_ID,
  deployId: FIXTURE_DEPLOY_ID,
  skillName: "echo",
  riskTier: "notify",
  gitSha: "abc1234",
  facts: deployFactsFixture(),
};

const ask = (platformAddress: string) => ({
  kind: "post_question",
  platformAddress,
  listedIn: null,
  question: deployQuestion(OUTCOME),
});

function setup(sessions: Array<{ channelId: string; platformAddress: string }>) {
  const transportStore = mockTransportStore({
    getActiveSessionsForConversation: vi.fn().mockResolvedValue(sessions),
  });
  const skillRunner = mock<Pick<SkillRunner, "loadDeployOutcome">>();
  skillRunner.loadDeployOutcome.mockResolvedValue(OUTCOME);
  const channelActions = mock<ChannelActions>();
  const activities = createSkillDeployOutcomeActivities({
    runInTx: fakeRunInTx,
    transportStore,
    skillRunner,
    channelActions,
  });
  return { activities, transportStore, skillRunner, channelActions };
}

const performed = (outcome: "posted" | "post_failed") =>
  ({ kind: "performed", action: "post_question", outcome }) as const;

describe("skillDeployOutcomeFunction", () => {
  it("runs once per outcome event, unlaned and uncancellable", () => {
    expect(skillDeployOutcomeFunction).toMatchObject({
      id: "skill-deploy-outcome",
      trigger: "skills/deploy/outcome",
      workflowType: "skillDeployOutcomeWorkflow",
      where: null,
      lane: null,
      cancelOn: null,
      idempotency: null,
    });
  });
});

describe("postSkillDeployOutcome", () => {
  it("posts what the deploy's row says to every chat, returning channels and verdicts", async () => {
    const { activities, transportStore, skillRunner, channelActions } = setup([
      { channelId: "tg", platformAddress: "42" },
      { channelId: "tg", platformAddress: "43" },
      { channelId: "web", platformAddress: "tab-1" },
      { channelId: "stopped", platformAddress: "44" },
    ]);
    channelActions.perform
      .mockResolvedValueOnce(performed("posted"))
      .mockResolvedValueOnce(performed("post_failed"))
      .mockResolvedValueOnce({ kind: "unsupported" })
      .mockResolvedValueOnce({ kind: "no_channel" });

    expect(await activities.postSkillDeployOutcome(EVENT)).toEqual([
      { channelId: "tg", result: performed("posted") },
      { channelId: "tg", result: performed("post_failed") },
      { channelId: "web", result: { kind: "unsupported" } },
      { channelId: "stopped", result: { kind: "no_channel" } },
    ]);
    expect(skillRunner.loadDeployOutcome).toHaveBeenCalledWith(FIXTURE_DEPLOY_ID);
    expect(transportStore.getActiveSessionsForConversation).toHaveBeenCalledWith(
      expect.anything(),
      "conv-1",
    );
    expect(channelActions.perform.mock.calls.slice(0, 2)).toEqual([
      ["tg", ask("42")],
      ["tg", ask("43")],
    ]);
  });

  it("posts nothing for a deploy with no message, or a conversation with no session", async () => {
    const resolved = setup([{ channelId: "tg", platformAddress: "42" }]);
    resolved.skillRunner.loadDeployOutcome.mockResolvedValue(null);
    const unwatched = setup([]);

    expect(await resolved.activities.postSkillDeployOutcome(EVENT)).toEqual([]);
    expect(await unwatched.activities.postSkillDeployOutcome(EVENT)).toEqual([]);
    expect(resolved.channelActions.perform).not.toHaveBeenCalled();
    expect(unwatched.channelActions.perform).not.toHaveBeenCalled();
  });
});
