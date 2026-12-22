import { GrammyError } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fitFindings } from "../../../agent/coding/presubmit-findings.js";
import { expectDefined } from "../../../test/assertions.js";
import { captureLogLines } from "../../../test/telegram/harness.js";
import type { ChannelAction } from "../../types.js";
import { postCodingFailure } from "./coding-failure-notice-poster.js";
import { TELEGRAM_MAX_MESSAGE_LENGTH } from "./message-limit.js";

type PostCodingFailure = Extract<ChannelAction, { kind: "post_coding_failure" }>;

const ACTION: PostCodingFailure = {
  kind: "post_coding_failure",
  platformAddress: "42",
  taskId: "019d0000-0000-7000-8000-0000000000aa",
  reason: "presubmit_refused",
  detail: "ruff: E501",
  branch: "cogmo/abc12345",
};

const LINT_FINDING = "ruff: skills/echo/skill.py:1:1: E501 Line too long";

/** Posts a failure with `detail` to chat 42 and returns the one text sent. */
async function postedText(
  detail: string | null,
  reason: PostCodingFailure["reason"],
): Promise<string> {
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  expect(await postCodingFailure({ action: { ...ACTION, detail, reason }, sendMessage })).toBe(
    "posted",
  );
  expect(sendMessage).toHaveBeenCalledTimes(1);
  const [chatId, text] = expectDefined(sendMessage.mock.calls[0], "the send");
  expect(chatId).toBe(42);
  return text;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("postCodingFailure", () => {
  it("renders a refusal as the task's failure, with its branch", async () => {
    expect(await postedText(LINT_FINDING, "presubmit_refused")).toBe(
      `❌ The pre-submit refused the skill: ${LINT_FINDING}\nBranch: cogmo/abc12345`,
    );
  });

  it("has no branch line when nothing was pushed", async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    await postCodingFailure({
      action: { ...ACTION, reason: "verify_failed", detail: "exit 1", branch: null },
      sendMessage,
    });
    const [, text] = expectDefined(sendMessage.mock.calls[0], "the send");
    expect(text).toContain("exit 1");
    expect(text).not.toContain("Branch:");
  });

  it("names the branch a stale base's owner merges main into", async () => {
    const detail = `main is at ${"e".repeat(40)}, and the pushed tip ${"a".repeat(40)} does not contain it. Merge main into the branch and register it by hand.`;
    expect(await postedText(detail, "presubmit_stale_base")).toBe(
      `❌ The pre-submit refused a stale base: ${detail}\nBranch: cogmo/abc12345`,
    );
  });

  it("fits Telegram's limit at a finding boundary, counting the findings it leaves out", async () => {
    const findings = Array.from(
      { length: 40 },
      (_, i) => `ruff: skills/echo/skill.py:${i + 1}:1: E501 ${"x".repeat(180)}`,
    );
    // The detail an 8 KiB cut already left 7 findings out of.
    const text = await postedText(
      [...findings, "[7 more findings]"].join("\n"),
      "presubmit_refused",
    );

    expect(text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    const lines = text.split("\n");
    expect(lines.at(-1)).toBe("Branch: cogmo/abc12345");
    const kept = lines.slice(0, -2);
    expect(kept[0]).toBe(`❌ The pre-submit refused the skill: ${findings[0]}`);
    expect(kept.slice(1)).toEqual(findings.slice(1, kept.length));
    expect(lines.at(-2)).toBe(`[${findings.length - kept.length + 7} more findings]`);
  });

  it("keeps a finding with line breaks whole, or leaves all of it out", async () => {
    const traceback = [
      "schema_import: Traceback (most recent call last):",
      ...Array.from({ length: 3 }, (_, i) => `  frame ${i} ${"y".repeat(1500)}`),
    ].join("\n");
    // The detail as the verify run stores it.
    const detail = fitFindings([LINT_FINDING, traceback], () => true);

    expect(await postedText(detail, "presubmit_refused")).toBe(
      `❌ The pre-submit refused the skill: ${LINT_FINDING}\n[1 more findings]\nBranch: cogmo/abc12345`,
    );
  });

  it("fits a fix pass's other failure by its output's end, which is where it failed", async () => {
    const output = Array.from({ length: 300 }, (_, i) => `test line ${i}`).join("\n");

    const text = await postedText(output, "verify_failed");

    expect(text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    expect(text).toMatch(/^❌ Verify failed: …/);
    expect(text).toContain("test line 299\nBranch: cogmo/abc12345");
    expect(text).not.toContain("more findings");
  });

  it("posts the reason alone for a failure with no detail", async () => {
    expect(await postedText(null, "presubmit_refused")).toBe(
      "❌ The pre-submit refused the skill\nBranch: cogmo/abc12345",
    );
  });

  it("reports a refused send as post_failed, logging its name, code and task but no text", async () => {
    const lines = captureLogLines();
    const outcome = await postCodingFailure({
      action: { ...ACTION, detail: "PLANTED-DETAIL" },
      sendMessage: async (chatId, text) => {
        throw new GrammyError(
          "Call to 'sendMessage' failed!",
          { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" },
          "sendMessage",
          { chat_id: chatId, text },
        );
      },
    });

    expect(outcome).toBe("post_failed");
    expect(lines).toHaveLength(1);
    const line = expectDefined(lines[0], "the log line");
    expect(JSON.parse(line)).toMatchObject({
      err: { name: "GrammyError", code: 403 },
      taskId: ACTION.taskId,
      reason: "presubmit_refused",
    });
    expect(line).not.toContain("PLANTED-DETAIL");
    expect(line).not.toContain(ACTION.branch);
  });
});
