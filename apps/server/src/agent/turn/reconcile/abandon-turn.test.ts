import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { abandonTurn } from "./abandon-turn.js";

const STRANDED = {
  turnId: "turn-1",
  conversationId: "conversation-1",
  executionKey: "handle-message:wake-1",
};

describe("abandonTurn", () => {
  it("runs Fail with kind abandoned under the execution's abandon key", async () => {
    const failTurn = vi
      .fn()
      .mockResolvedValue(ok({ kind: "failed", turnId: "turn-1", stageRun: null }));

    const result = await abandonTurn({ failTurn }, STRANDED);

    expect(result._unsafeUnwrap()).toEqual({ kind: "failed", turnId: "turn-1", stageRun: null });
    expect(failTurn).toHaveBeenCalledWith({
      conversationId: "conversation-1",
      executionKey: "handle-message:wake-1",
      kind: "abandoned",
      writeKey: "abandoned:handle-message:wake-1",
    });
  });

  it("passes Fail's other verdicts and its error through", async () => {
    const settled = vi
      .fn()
      .mockResolvedValue(ok({ kind: "settled", turnId: "turn-1", status: "failed" }));
    expect((await abandonTurn({ failTurn: settled }, STRANDED))._unsafeUnwrap()).toEqual({
      kind: "settled",
      turnId: "turn-1",
      status: "failed",
    });
    const gone = vi.fn().mockResolvedValue(err({ kind: "conversation_not_found" }));
    expect((await abandonTurn({ failTurn: gone }, STRANDED))._unsafeUnwrapErr()).toEqual({
      kind: "conversation_not_found",
    });
  });
});
