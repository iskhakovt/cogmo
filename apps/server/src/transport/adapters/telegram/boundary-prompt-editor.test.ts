import { describe, expect, it, vi } from "vitest";
import type { BoundaryResolvedReason } from "../../boundary/resolved-reason.js";
import type { ChannelAction } from "../../types.js";
import { boundaryOutcomeText, editResolvedBoundaryPrompt } from "./boundary-prompt-editor.js";

type EditAction = Extract<ChannelAction, { kind: "edit_boundary_prompt" }>;

function makeAction(overrides: Partial<EditAction> = {}): EditAction {
  return {
    kind: "edit_boundary_prompt",
    boundaryId: "b-1",
    platformAddress: "42",
    promptMessageId: "9001",
    reason: "user_resume",
    ...overrides,
  };
}

describe("boundaryOutcomeText", () => {
  it.each<[BoundaryResolvedReason, string]>([
    ["user_resume", "↶ Picking up where we left off."],
    ["user_resume_target", "↶ Resuming that conversation."],
    ["user_fresh", "✦ Started a fresh chat."],
    ["user_command", "✦ Started a fresh chat."],
    ["prompt_failed", "✦ Started a fresh chat."],
    ["waiter_timeout", "✦ No reply — started a fresh chat."],
  ])("maps %s to its settled outcome text", (reason, expected) => {
    expect(boundaryOutcomeText(reason)).toBe(expected);
  });
});

describe("editResolvedBoundaryPrompt", () => {
  it("rewrites the prompt to the outcome and clears the keyboard", async () => {
    const editMessageText = vi.fn().mockResolvedValue({});

    const result = await editResolvedBoundaryPrompt({
      action: makeAction({ reason: "user_fresh" }),
      editMessageText,
    });

    expect(result).toBe("edited");
    expect(editMessageText).toHaveBeenCalledWith("42", 9001, "✦ Started a fresh chat.", {
      reply_markup: { inline_keyboard: [] },
    });
  });

  it("edits on the timeout path — the resolution no callback covers", async () => {
    const editMessageText = vi.fn().mockResolvedValue({});

    const result = await editResolvedBoundaryPrompt({
      action: makeAction({ reason: "waiter_timeout" }),
      editMessageText,
    });

    expect(result).toBe("edited");
    expect(editMessageText).toHaveBeenCalledWith("42", 9001, "✦ No reply — started a fresh chat.", {
      reply_markup: { inline_keyboard: [] },
    });
  });

  it("swallows a failed edit (deleted prompt / blocked bot) and reports edit_failed", async () => {
    const editMessageText = vi
      .fn()
      .mockRejectedValue(new Error("Bad Request: message to edit not found"));

    const result = await editResolvedBoundaryPrompt({
      action: makeAction(),
      editMessageText,
    });

    // Best-effort: the hold already resolved; a stale prompt is cosmetic, so
    // the action must not throw out of the activity.
    expect(result).toBe("edit_failed");
    expect(editMessageText).toHaveBeenCalledOnce();
  });
});
