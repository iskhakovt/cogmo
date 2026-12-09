import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { PipelineGatePendingData } from "../inngest/events.js";
import { fakeRunInTx, mockTransportStore } from "../test/factories.js";
import type { ChannelActions } from "./channel-actions.js";
import {
  createPipelineGatePromptActivities,
  pipelineGatePromptFunction,
} from "./pipeline-gate-prompt.js";

const GATE: PipelineGatePendingData = {
  runId: "run-1",
  gateKey: "run-1:approve:0",
  conversationId: "conv-1",
  pipelineName: "issue-to-pr",
  stageId: "approve",
  timeoutMs: 3_600_000,
  onTimeout: { kind: "abort" },
};

function setup(
  sessions: Array<{ channelId: string; platformAddress: string }>,
  instructions: string | null = "Approve the plan?",
) {
  const gateInstructions = vi.fn().mockResolvedValue(instructions);
  const transportStore = mockTransportStore({
    getActiveSessionsForConversation: vi.fn().mockResolvedValue(sessions),
  });
  const channelActions = mock<ChannelActions>();
  const activities = createPipelineGatePromptActivities({
    runInTx: fakeRunInTx,
    transportStore,
    channelActions,
    gateInstructions,
  });
  return { activities, transportStore, channelActions, gateInstructions };
}

describe("pipelineGatePromptFunction", () => {
  it("runs once per gate.pending, unlaned and uncancellable", () => {
    expect(pipelineGatePromptFunction).toMatchObject({
      id: "pipeline-gate-prompt",
      trigger: "pipeline/gate.pending",
      workflowType: "pipelineGatePromptWorkflow",
      lane: null,
      cancelOn: null,
      idempotency: null,
    });
  });
});

describe("postPipelineGatePrompt", () => {
  it("posts the gate, with the pinned definition's instructions, to every active session on the run's conversation", async () => {
    const { activities, transportStore, channelActions, gateInstructions } = setup([
      { channelId: "tg", platformAddress: "4242" },
      { channelId: "web", platformAddress: "web-1" },
    ]);
    channelActions.perform
      .mockResolvedValueOnce({ kind: "performed", action: "post_pipeline_gate", outcome: "posted" })
      .mockResolvedValueOnce({ kind: "unsupported" });

    const posts = await activities.postPipelineGatePrompt(GATE);

    expect(gateInstructions).toHaveBeenCalledWith({ runId: "run-1", stageId: "approve" });
    expect(transportStore.getActiveSessionsForConversation).toHaveBeenCalledWith(
      expect.anything(),
      "conv-1",
    );
    expect(channelActions.perform.mock.calls).toEqual([
      [
        "tg",
        {
          kind: "post_pipeline_gate",
          platformAddress: "4242",
          runId: "run-1",
          gateKey: "run-1:approve:0",
          pipelineName: "issue-to-pr",
          stageId: "approve",
          prompt: "Approve the plan?",
          timeoutMs: 3_600_000,
        },
      ],
      ["web", expect.objectContaining({ kind: "post_pipeline_gate", platformAddress: "web-1" })],
    ]);
    expect(posts).toEqual([
      {
        channelId: "tg",
        result: { kind: "performed", action: "post_pipeline_gate", outcome: "posted" },
      },
      { channelId: "web", result: { kind: "unsupported" } },
    ]);
  });

  it("posts nothing when the run or its gate stage is gone", async () => {
    const { activities, transportStore, channelActions } = setup(
      [{ channelId: "tg", platformAddress: "4242" }],
      null,
    );

    expect(await activities.postPipelineGatePrompt(GATE)).toEqual([]);
    expect(transportStore.getActiveSessionsForConversation).not.toHaveBeenCalled();
    expect(channelActions.perform).not.toHaveBeenCalled();
  });

  it("posts nothing when the conversation has no active session", async () => {
    const { activities, channelActions } = setup([]);

    expect(await activities.postPipelineGatePrompt(GATE)).toEqual([]);
    expect(channelActions.perform).not.toHaveBeenCalled();
  });
});
