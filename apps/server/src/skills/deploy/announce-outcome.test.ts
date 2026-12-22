import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { EventPublisher } from "../../inngest/durable.js";
import { logger } from "../../logger.js";
import { createRegistry } from "../../temporal/flow/define.js";
import {
  createDispatcher,
  FLOW_CAPS,
  type FlowWorkflowClient,
} from "../../temporal/flow/dispatcher.js";
import { createDualPublisher } from "../../temporal/publisher.js";
import {
  FIXTURE_DEPLOY_ID,
  liveRegisterResult,
  pendingRegisterResult,
} from "../../test/skills-fixtures.js";
import { skillDeployOutcomeFunction } from "../../transport/skill-deploy-outcome.js";
import { announceDeployOutcome } from "./announce-outcome.js";
import { rejectedResult } from "./register-result.js";

const CONV_ID = "019d0000-0000-7000-8000-000000000777";

const EVENT = {
  name: "skills/deploy/outcome",
  id: `skill-deploy-outcome-${FIXTURE_DEPLOY_ID}`,
  data: { conversationId: CONV_ID, deployId: FIXTURE_DEPLOY_ID },
};

describe("announceDeployOutcome", () => {
  it.each([
    ["a live deploy", liveRegisterResult()],
    ["a pending deploy", pendingRegisterResult()],
  ])("emits the ids of %s, under the deploy's id", async (_label, result) => {
    const publisher = mock<EventPublisher>();

    await announceDeployOutcome({ publisher }, { result, conversationId: CONV_ID });

    expect(publisher.send.mock.calls).toEqual([[expect.objectContaining(EVENT)]]);
  });

  it.each([
    ["an auto deploy", liveRegisterResult({ riskTier: "auto" })],
    ["a no-op", { name: "echo", riskTier: "notify", status: "no_op", gitSha: "abc1234" } as const],
    ["a rejection", rejectedResult("abc1234", "missing_skill_md")],
  ])("announces nothing for %s", async (_label, result) => {
    const publisher = mock<EventPublisher>();

    await announceDeployOutcome({ publisher }, { result, conversationId: CONV_ID });

    expect(publisher.send).not.toHaveBeenCalled();
  });

  it("is accepted by the dual publisher, which starts the function's run", async () => {
    const client = mock<FlowWorkflowClient>();
    const publisher = createDualPublisher({
      inngest: { send: async () => ({ ids: [] }) },
      dispatcher: createDispatcher({
        client,
        taskQueue: "q",
        registry: createRegistry([skillDeployOutcomeFunction]),
        caps: FLOW_CAPS,
      }),
    });

    await announceDeployOutcome(
      { publisher },
      { result: pendingRegisterResult(), conversationId: CONV_ID },
    );

    expect(client.start).toHaveBeenCalledTimes(1);
    expect(client.start).toHaveBeenCalledWith(
      "skillDeployOutcomeWorkflow",
      expect.objectContaining({ workflowId: `skill-deploy-outcome:${EVENT.id}` }),
    );
  });

  it("logs a failed emit by class and ids at error level and resolves", async () => {
    const publisher = mock<EventPublisher>();
    publisher.send.mockRejectedValue(new TypeError("PLANTED-MESSAGE"));
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);

    try {
      await expect(
        announceDeployOutcome(
          { publisher },
          { result: liveRegisterResult({ name: "PLANTED-NAME" }), conversationId: CONV_ID },
        ),
      ).resolves.toBeUndefined();

      expect(error.mock.calls).toEqual([
        [
          {
            err: expect.objectContaining({ name: "TypeError" }),
            status: "live",
            deployId: FIXTURE_DEPLOY_ID,
            conversationId: CONV_ID,
          },
          expect.stringContaining("failed to emit skills/deploy/outcome"),
        ],
      ]);
      expect(JSON.stringify(error.mock.calls)).not.toContain("PLANTED");
    } finally {
      error.mockRestore();
    }
  });
});
