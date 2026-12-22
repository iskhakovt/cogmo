import { GrammyError } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gateToken } from "../../../agent/pipeline/gate-keyboard.js";
import { captureLogLines } from "../../../test/telegram/harness.js";
import type { ChannelAction } from "../../types.js";
import {
  buildPipelineGateText,
  formatGateTimeout,
  postPipelineGateKeyboard,
} from "./pipeline-gate-poster.js";

const RUN_ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const TOKEN = gateToken(`${RUN_ID}:1:0`);

const EVENT: Extract<ChannelAction, { kind: "post_pipeline_gate" }> = {
  kind: "post_pipeline_gate",
  platformAddress: "4242",
  runId: RUN_ID,
  gateKey: `${RUN_ID}:1:0`,
  pipelineName: "issue-to-pr",
  stageId: "approve",
  prompt: "Approve the plan?",
  timeoutMs: 3 * 86_400_000,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("formatGateTimeout", () => {
  it.each([
    [2 * 604_800_000, "2w"],
    [3 * 86_400_000, "3d"],
    [36 * 3_600_000, "36h"],
    [90 * 60_000, "90m"],
    [30_000, "0.5m"],
    [12_000, "0.2m"],
    [246_000, "4.1m"],
  ])("%i ms → %s", (ms, expected) => {
    expect(formatGateTimeout(ms)).toBe(expected);
  });
});

describe("buildPipelineGateText", () => {
  it("fits Telegram's 4,096-character message limit for the longest valid gate", () => {
    const text = buildPipelineGateText({
      ...EVENT,
      pipelineName: "p".repeat(64),
      stageId: "s".repeat(64),
      prompt: "x".repeat(4000),
    });

    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain("…");
    expect(text.endsWith("for your decision.")).toBe(true);
  });

  it("leaves a prompt that already fits untouched", () => {
    expect(buildPipelineGateText(EVENT)).toContain("\n\nApprove the plan?\n\n");
    expect(buildPipelineGateText(EVENT)).not.toContain("…");
  });
});

describe("postPipelineGateKeyboard", () => {
  it("posts the checkpoint text with the run's keyboard to the session's chat", async () => {
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 1 });

    const outcome = await postPipelineGateKeyboard({ action: EVENT, sendMessage });

    expect(outcome).toBe("posted");
    expect(sendMessage).toHaveBeenCalledWith(4242, buildPipelineGateText(EVENT), {
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ Approve", callback_data: `pipe2:${RUN_ID}:approve:${TOKEN}` },
            { text: "❌ Cancel run", callback_data: `pipe2:${RUN_ID}:cancel:${TOKEN}` },
          ],
        ],
      },
    });
    expect(buildPipelineGateText(EVENT)).toContain('checkpoint "approve"');
    expect(buildPipelineGateText(EVENT)).toContain("Waiting up to 3d");
  });

  it("returns a failed send as post_failed, so the gate falls back to its timeout", async () => {
    const outcome = await postPipelineGateKeyboard({
      action: EVENT,
      sendMessage: vi.fn().mockRejectedValue(new Error("403: bot was blocked by the user")),
    });

    expect(outcome).toBe("post_failed");
  });

  it("logs a failed send's name and code, and none of the message it carried", async () => {
    const lines = captureLogLines();
    const refusal = new GrammyError(
      "Call to 'sendMessage' failed!",
      { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" },
      "sendMessage",
      { chat_id: 4242, text: "PLANTED-TEXT", reply_markup: {} },
    );

    await postPipelineGateKeyboard({
      action: { ...EVENT, prompt: "PLANTED-TEXT" },
      sendMessage: vi.fn().mockRejectedValue(refusal),
    });

    const [line] = lines;
    expect(lines).toHaveLength(1);
    expect(JSON.parse(line ?? "")).toMatchObject({
      err: { name: "GrammyError", code: 403 },
      runId: RUN_ID,
      gateKey: `${RUN_ID}:1:0`,
    });
    expect(line).not.toContain("PLANTED-TEXT");
    expect(line).not.toContain("issue-to-pr");
  });
});
