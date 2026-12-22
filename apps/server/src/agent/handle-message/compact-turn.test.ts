import { ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { resolveLimits } from "../../llm/models.js";
import { MAX_REQUEST_BYTES } from "../../llm/request-size.js";
import { logger } from "../../logger.js";
import { fakeRunInTx, mockProvider } from "../../test/factories.js";
import type { DeliveryHandle } from "../../transport/delivery-router.js";
import type { AttachmentReader } from "../attachments/attachment-reader.js";
import { compactionPolicy } from "../context.js";
import type { AgentStore } from "../store/index.js";
import { type CompactTurnDeps, compactTurn } from "./compact-turn.js";

const MODEL = "claude-sonnet-4-6";

const STORED = [1, 2, 3, 4].flatMap((n) => [
  { role: "user" as const, content: `question ${n}` },
  { role: "assistant" as const, content: `answer ${n}` },
]);

/**
 * A turn over eight messages past its budget, whose summary's write throws
 * `thrown` after it marks the caller abandoned; returns the warnings logged.
 */
async function warningsWhenPersistThrows(
  thrown: Error,
  isStop: CompactTurnDeps["isStop"],
): Promise<unknown[]> {
  let abandoned = false;
  const provider = mockProvider({
    countTokens: vi.fn().mockResolvedValue(990),
    chat: vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "a summary" }],
      stopReason: "end_turn",
      model: MODEL,
      usage: { inputTokens: 10, outputTokens: 5 },
    }),
  });
  const agentStore = mock<Pick<AgentStore, "getLastTokens" | "insertOrRecoverSummary">>();
  agentStore.getLastTokens.mockResolvedValue(undefined);
  agentStore.insertOrRecoverSummary.mockImplementation(async () => {
    abandoned = true;
    throw thrown;
  });
  const delivery = mock<DeliveryHandle>();
  delivery.push.mockResolvedValue(ok(undefined));
  const turnLogger = logger.child({});
  const warn = vi.spyOn(turnLogger, "warn");

  await compactTurn(
    (_id, body) => body(),
    {
      runInTx: fakeRunInTx,
      attachmentReader: mock<AttachmentReader>(),
      agentStore,
      resolveProvider: vi.fn(),
      shouldSummarize: async () => true,
      abandoned: () => abandoned,
      isStop,
    },
    {
      conversationId: "c",
      turnModel: {
        model: MODEL,
        provider,
        limits: resolveLimits(MODEL),
        budget: 1000,
        compaction: compactionPolicy(1000),
        attachmentBudget: null,
        maxViewBytes: MAX_REQUEST_BYTES,
      },
      summarizationModel: MODEL,
      system: "system",
      messages: STORED,
      toolDefs: [],
      messageIds: STORED.map((_, i) => `m${i}`),
      storedMessages: STORED,
      attachmentCutoff: null,
      newContentChars: 1_000_000,
      forkSite: "fork",
      delivery,
      turnLogger,
    },
  );
  return warn.mock.calls.map((call) => call.at(-1));
}

describe("compactTurn's summary write", () => {
  it("logs a failed write once the caller abandoned, unless the error is the caller's stop", async () => {
    const stop = new Error("stop");
    const isStop = (error: unknown) => error === stop;

    await expect(warningsWhenPersistThrows(new Error("disk full"), isStop)).resolves.toContain(
      "failed to persist conversation summary, continuing the turn",
    );
    await expect(warningsWhenPersistThrows(stop, isStop)).resolves.not.toContain(
      "failed to persist conversation summary, continuing the turn",
    );
  });
});
