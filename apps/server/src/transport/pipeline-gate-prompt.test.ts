import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { GatePrompt } from "../agent/pipeline/load-gate-prompt.js";
import type { PipelineGatePendingData } from "../temporal/events.js";
import { fakeRunInTx, mockTransportStore } from "../test/factories.js";
import type { ChannelActions } from "./channel-actions.js";
import {
  createPipelineGatePromptActivities,
  pipelineGatePromptFunction,
} from "./pipeline-gate-prompt.js";

const GATE: PipelineGatePendingData = {
  runId: "run-1",
  gateKey: "run-1:1:0",
  waiter: 0,
  conversationId: "conv-1",
  timeoutMs: 3_600_000,
  onTimeout: { kind: "abort" },
};

const PROMPT: GatePrompt = {
  pipelineName: "issue-to-pr",
  stageId: "approve",
  prompt: "Approve the plan?",
};

function setup(
  sessions: Array<{ channelId: string; platformAddress: string }>,
  prompt: GatePrompt | null = PROMPT,
) {
  const loadGatePrompt = vi.fn().mockResolvedValue(prompt);
  const transportStore = mockTransportStore({
    getActiveSessionsForConversation: vi.fn().mockResolvedValue(sessions),
  });
  const channelActions = mock<ChannelActions>();
  const activities = createPipelineGatePromptActivities({
    runInTx: fakeRunInTx,
    transportStore,
    channelActions,
    loadGatePrompt,
  });
  return { activities, transportStore, channelActions, loadGatePrompt };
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

  it.each([
    [0, true],
    [1, false],
    [7, false],
  ])("posts for the park's waiter alone: waiter %i → %s", (waiter, runs) => {
    const event = { name: "pipeline/gate.pending" as const, id: "e", data: { ...GATE, waiter } };
    expect(pipelineGatePromptFunction.where?.(event)).toBe(runs);
  });
});

describe("postPipelineGatePrompt", () => {
  it("posts the gate, with the pinned definition's instructions, to every active session on the run's conversation", async () => {
    const { activities, transportStore, channelActions, loadGatePrompt } = setup([
      { channelId: "tg", platformAddress: "4242" },
      { channelId: "web", platformAddress: "web-1" },
    ]);
    channelActions.perform
      .mockResolvedValueOnce({ kind: "performed", action: "post_pipeline_gate", outcome: "posted" })
      .mockResolvedValueOnce({ kind: "unsupported" });

    const posts = await activities.postPipelineGatePrompt(GATE);

    expect(loadGatePrompt).toHaveBeenCalledWith({ runId: "run-1", gateKey: "run-1:1:0" });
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
          gateKey: "run-1:1:0",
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

  it("posts nothing when the run isn't parked on the gate", async () => {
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
