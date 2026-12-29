import { describe, expect, it, vi } from "vitest";
import { TELEGRAM_MAX_MESSAGE_LENGTH } from "./message-limit.js";
import { postSkillResult } from "./skill-result-poster.js";

async function post(text: string, sendMessage = vi.fn().mockResolvedValue({ message_id: 1 })) {
  const outcome = await postSkillResult({
    action: {
      kind: "post_skill_result",
      platformAddress: "42",
      messageId: "r-1",
      conversationId: "c-1",
      text,
    },
    sendMessage,
  });
  return { outcome, sendMessage };
}

describe("postSkillResult", () => {
  it("sends the text as it is, markup and all, in one plain message", async () => {
    const text = "<b>EUR *1.09* [here](https://example.com/a/b)";
    const { outcome, sendMessage } = await post(text);
    expect(outcome).toBe("posted");
    // Two arguments: no parse mode, so Telegram reads no markup.
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(42, text);
  });

  it.each(["/new", "run /new now", "(/skills)", "line\n/stop@bot"])(
    "leaves no command to tap in %j",
    async (text) => {
      const { sendMessage } = await post(text);
      const sent: string = sendMessage.mock.calls[0]?.[1];
      expect(sent).not.toMatch(/\/\w/);
      expect(sent.replaceAll("\u2060", "")).toBe(text);
    },
  );

  it("cuts a long result to one message", async () => {
    const { sendMessage } = await post("x".repeat(TELEGRAM_MAX_MESSAGE_LENGTH * 2));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]?.[1]).toHaveLength(TELEGRAM_MAX_MESSAGE_LENGTH);
  });

  it("answers a refused send as failed, without a throw", async () => {
    const { outcome } = await post("EUR 1.09", vi.fn().mockRejectedValue(new Error("blocked")));
    expect(outcome).toBe("post_failed");
  });
});
