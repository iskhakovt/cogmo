import { describe, expect, it, vi } from "vitest";
import {
  fakeRunInTx,
  MOCK_MESSAGE_CREATED_AT,
  mockAgentStore,
  mockTransportStore,
} from "../../test/factories.js";
import type { CompactionSummary } from "../store/index.js";
import {
  loadTurnHistory,
  loadTurnHistoryUnder,
  summarizedSpan,
  TurnRowMissingError,
} from "./load-turn-history.js";

function summaryRow(overrides: Partial<CompactionSummary> = {}): CompactionSummary {
  return {
    id: "sum-1",
    conversationId: "conv-1",
    summary: "what happened earlier",
    throughMessageId: "m3",
    messagesSummarized: 3,
    model: "claude-haiku-4-5",
    source: "turn",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

describe("loadTurnHistory", () => {
  it("returns the full transcript with aligned ids when nothing has been compacted", async () => {
    const agentStore = mockAgentStore({
      getLatestSummary: vi.fn().mockResolvedValue(undefined),
      listMessages: vi.fn().mockResolvedValue([
        { id: "m1", role: "user", content: "hi" },
        { id: "m2", role: "assistant", content: "hello" },
      ]),
    });

    const result = await loadTurnHistory(
      { runInTx: fakeRunInTx, agentStore, transportStore: mockTransportStore() },
      { conversationId: "conv-1", turnRow: null },
    );

    expect(result.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);
    expect(result.messageIds).toEqual(["m1", "m2"]);
    expect(agentStore.getHistoryAfter).not.toHaveBeenCalled();
    expect(agentStore.listTurnContexts).toHaveBeenCalledWith(expect.anything(), "conv-1", null);
  });

  it("replaces the covered prefix with one synthetic summary message", async () => {
    const agentStore = mockAgentStore({
      getLatestSummary: vi.fn().mockResolvedValue(summaryRow()),
      getHistoryAfter: vi.fn().mockResolvedValue([
        { id: "m4", role: "user", content: "and then" },
        { id: "m5", role: "assistant", content: "right" },
      ]),
    });

    const result = await loadTurnHistory(
      { runInTx: fakeRunInTx, agentStore, transportStore: mockTransportStore() },
      { conversationId: "conv-1", turnRow: null },
    );

    expect(result.messages).toEqual([
      { role: "user", content: "[Previous conversation summary]\n\nwhat happened earlier" },
      { role: "user", content: "and then" },
      { role: "assistant", content: "right" },
    ]);
    // The synthetic entry has no row behind it, so its slot is null and every
    // real message keeps its own id one position to the right.
    expect(result.messageIds).toEqual([null, "m4", "m5"]);
    expect(agentStore.getHistoryAfter).toHaveBeenCalledWith(expect.anything(), "conv-1", "m3");
    expect(agentStore.listMessages).not.toHaveBeenCalled();
  });

  it("returns each row's transcript head aligned with its message, none for the summary", async () => {
    const head = {
      length: 2,
      digest: "b".repeat(64),
      base: "a".repeat(64),
      historyStart: "m4",
      status: "intact",
    } as const;
    const agentStore = mockAgentStore({
      getLatestSummary: vi.fn().mockResolvedValue(summaryRow()),
      getHistoryAfter: vi.fn().mockResolvedValue([
        { id: "m4", role: "user", content: "and then", transcriptHead: null },
        { id: "m5", role: "assistant", content: "right", transcriptHead: head },
      ]),
    });

    const result = await loadTurnHistory(
      { runInTx: fakeRunInTx, agentStore, transportStore: mockTransportStore() },
      { conversationId: "conv-1", turnRow: null },
    );

    expect(result.heads).toEqual([null, null, head]);
  });

  it("returns the summary alone when nothing has arrived since the cutoff", async () => {
    const agentStore = mockAgentStore({
      getLatestSummary: vi.fn().mockResolvedValue(summaryRow()),
      getHistoryAfter: vi.fn().mockResolvedValue([]),
    });

    const result = await loadTurnHistory(
      { runInTx: fakeRunInTx, agentStore, transportStore: mockTransportStore() },
      { conversationId: "conv-1", turnRow: null },
    );

    expect(result.messages).toHaveLength(1);
    expect(result.messageIds).toEqual([null]);
  });

  it("keeps block content intact rather than flattening it to text", async () => {
    const blocks = [{ type: "text" as const, text: "with blocks" }];
    const agentStore = mockAgentStore({
      getLatestSummary: vi.fn().mockResolvedValue(undefined),
      listMessages: vi.fn().mockResolvedValue([{ id: "m1", role: "assistant", content: blocks }]),
    });

    const result = await loadTurnHistory(
      { runInTx: fakeRunInTx, agentStore, transportStore: mockTransportStore() },
      { conversationId: "conv-1", turnRow: null },
    );

    expect(result.messages[0]?.content).toEqual(blocks);
  });

  it("leads each message that has a stored turn context with its rendered text", async () => {
    const context = {
      recalledMemories: ["runs Proxmox"],
      voiceMode: false,
      channelTypes: [],
      announcedCoreMemoryBlocks: [],
    };
    const agentStore = mockAgentStore({
      getLatestSummary: vi.fn().mockResolvedValue(summaryRow()),
      getHistoryAfter: vi.fn().mockResolvedValue([
        { id: "m4", role: "user", content: "and then" },
        { id: "m5", role: "assistant", content: "right" },
        { id: "m6", role: "user", content: "older row, no context" },
      ]),
      listTurnContexts: vi
        .fn()
        .mockResolvedValue([
          { messageId: "m4", rendered: "<turn_context>…</turn_context>\n\n", context },
        ]),
    });

    const result = await loadTurnHistory(
      { runInTx: fakeRunInTx, agentStore, transportStore: mockTransportStore() },
      { conversationId: "conv-1", turnRow: null },
    );

    // The same span `getHistoryAfter` reads: the conversation after the cutoff.
    expect(agentStore.listTurnContexts).toHaveBeenCalledWith(expect.anything(), "conv-1", "m3");
    expect(result.messages.slice(1)).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "<turn_context>…</turn_context>\n\n" },
          { type: "text", text: "and then" },
        ],
      },
      { role: "assistant", content: "right" },
      // A row from before turn contexts renders none.
      { role: "user", content: "older row, no context" },
    ]);
    // Aligned with `messages`: null for the summary and for rows without one.
    expect(result.turnContexts).toEqual([null, context, null, null]);
  });

  it("finds the turn's row by the id its turn names", async () => {
    const agentStore = mockAgentStore();

    const result = await loadTurnHistory(
      { runInTx: fakeRunInTx, agentStore, transportStore: mockTransportStore() },
      { conversationId: "conv-1", turnRow: { kind: "message", id: "msg-1" } },
    );

    expect(agentStore.findUserMessage).toHaveBeenCalledWith(expect.anything(), "conv-1", "msg-1");
    // `created_at` as a string: the result is step state.
    expect(result.turn).toEqual({ id: "msg-1", createdAt: MOCK_MESSAGE_CREATED_AT.toISOString() });
  });

  it("fails when the turn's row doesn't exist", async () => {
    const agentStore = mockAgentStore({
      findUserMessage: vi.fn().mockResolvedValue(undefined),
    });

    await expect(
      loadTurnHistory(
        { runInTx: fakeRunInTx, agentStore, transportStore: mockTransportStore() },
        { conversationId: "conv-1", turnRow: { kind: "message", id: "msg-1" } },
      ),
    ).rejects.toThrow(TurnRowMissingError);
  });

  it("looks up no row without a turn", async () => {
    const agentStore = mockAgentStore();

    const result = await loadTurnHistory(
      { runInTx: fakeRunInTx, agentStore, transportStore: mockTransportStore() },
      { conversationId: "conv-1", turnRow: null },
    );

    expect(result.turn).toBeNull();
    expect(agentStore.findUserMessage).not.toHaveBeenCalled();
  });

  it("loads a ref whose original a provider rejected as the rejection placeholder", async () => {
    const label = {
      type: "text" as const,
      text: "Image 1: normalized/a.jpg",
      harness: "image_label" as const,
    };
    const image = {
      type: "image_ref" as const,
      path: "normalized/a.jpg",
      mediaType: "image/jpeg" as const,
      width: 10,
      height: 10,
      bytes: 100,
      original: { path: "inbound/a.heic", mediaType: "image/heic" },
    };
    const pdf = {
      type: "document_ref" as const,
      path: "inbound/report.pdf",
      mediaType: "application/pdf",
      name: "report.pdf",
      bytes: 2_000,
    };
    const notes = {
      type: "document_ref" as const,
      path: "normalized/notes.txt",
      mediaType: "text/plain",
      name: "notes.txt",
      bytes: 50,
      original: { path: "inbound/notes.txt", mediaType: "text/plain" },
    };
    const agentStore = mockAgentStore({
      listMessages: vi.fn().mockResolvedValue([
        { id: "m1", role: "user", content: [label, image] },
        { id: "m2", role: "assistant", content: "seen" },
        { id: "m3", role: "user", content: [{ type: "text", text: "read these" }, pdf, notes] },
      ]),
    });
    const transportStore = mockTransportStore({
      listRejectedAttachmentOriginals: vi
        .fn()
        .mockResolvedValue(["inbound/report.pdf", "inbound/notes.txt"]),
    });

    const result = await loadTurnHistory(
      { runInTx: fakeRunInTx, agentStore, transportStore },
      { conversationId: "conv-1", turnRow: null },
    );

    expect(transportStore.listRejectedAttachmentOriginals).toHaveBeenCalledWith(expect.anything(), [
      "inbound/a.heic",
      "inbound/report.pdf",
      "inbound/notes.txt",
    ]);
    expect(result.messages).toEqual([
      { role: "user", content: [label, image] },
      { role: "assistant", content: "seen" },
      {
        role: "user",
        content: [
          { type: "text", text: "read these" },
          {
            type: "text",
            text: "[Document: report.pdf. The model provider refused this file; ask for it another way.]",
            harness: "attachment_placeholder",
          },
          {
            type: "text",
            text: "[Document: notes.txt. The model provider refused this file; ask for it another way.]",
            harness: "attachment_placeholder",
          },
        ],
      },
    ]);
  });
});

describe("loadTurnHistoryUnder", () => {
  const deps = (agentStore: ReturnType<typeof mockAgentStore>) => ({
    runInTx: fakeRunInTx,
    agentStore,
    transportStore: mockTransportStore(),
  });

  it("loads under the summary through the cutoff it names, not the newest", async () => {
    const agentStore = mockAgentStore({
      getLatestSummary: vi.fn().mockResolvedValue(summaryRow({ throughMessageId: "m5" })),
      getSummaryThrough: vi.fn().mockResolvedValue(summaryRow()),
      getHistoryAfter: vi.fn().mockResolvedValue([{ id: "m4", role: "user", content: "and then" }]),
    });

    const { history, summaryCutoff } = await loadTurnHistoryUnder(deps(agentStore), {
      conversationId: "conv-1",
      turnRow: null,
      summary: { kind: "through", cutoff: "m3" },
      turnRowContext: "applied",
    });

    expect(agentStore.getSummaryThrough).toHaveBeenCalledWith(expect.anything(), "conv-1", "m3");
    expect(agentStore.getLatestSummary).not.toHaveBeenCalled();
    expect(agentStore.getHistoryAfter).toHaveBeenCalledWith(expect.anything(), "conv-1", "m3");
    expect(summaryCutoff).toBe("m3");
    expect(history.messageIds).toEqual([null, "m4"]);
  });

  it("loads every row under no summary when the cutoff it names is null", async () => {
    const agentStore = mockAgentStore({
      getLatestSummary: vi.fn().mockResolvedValue(summaryRow()),
      listMessages: vi.fn().mockResolvedValue([{ id: "m1", role: "user", content: "hi" }]),
    });

    const { history, summaryCutoff } = await loadTurnHistoryUnder(deps(agentStore), {
      conversationId: "conv-1",
      turnRow: null,
      summary: { kind: "through", cutoff: null },
      turnRowContext: "applied",
    });

    expect(agentStore.getLatestSummary).not.toHaveBeenCalled();
    expect(agentStore.getSummaryThrough).not.toHaveBeenCalled();
    expect(summaryCutoff).toBeNull();
    expect(history.messageIds).toEqual(["m1"]);
  });

  it("throws for a cutoff no stored summary has", async () => {
    const agentStore = mockAgentStore({
      getSummaryThrough: vi.fn().mockResolvedValue(undefined),
    });

    await expect(
      loadTurnHistoryUnder(deps(agentStore), {
        conversationId: "conv-1",
        turnRow: null,
        summary: { kind: "through", cutoff: "m3" },
        turnRowContext: "applied",
      }),
    ).rejects.toThrow("conversation conv-1 has no summary through m3");
  });

  it("omits the turn's own row's context, keeping every other row's", async () => {
    const context = {
      recalledMemories: [],
      voiceMode: false,
      channelTypes: [],
      announcedCoreMemoryBlocks: [],
    };
    const agentStore = mockAgentStore({
      getLatestSummary: vi.fn().mockResolvedValue(undefined),
      listMessages: vi.fn().mockResolvedValue([
        { id: "m1", role: "user", content: "earlier" },
        { id: "m2", role: "assistant", content: "reply" },
        { id: "msg-1", role: "user", content: "this turn" },
      ]),
      listTurnContexts: vi.fn().mockResolvedValue([
        { messageId: "m1", rendered: "<earlier/>", context },
        { messageId: "msg-1", rendered: "<this/>", context },
      ]),
    });

    const { history } = await loadTurnHistoryUnder(deps(agentStore), {
      conversationId: "conv-1",
      turnRow: { kind: "message", id: "msg-1" },
      summary: { kind: "latest" },
      turnRowContext: "omitted",
    });

    expect(history.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "<earlier/>" },
          { type: "text", text: "earlier" },
        ],
      },
      { role: "assistant", content: "reply" },
      { role: "user", content: "this turn" },
    ]);
    expect(history.turnContexts).toEqual([context, null, null]);
  });
});

describe("summarizedSpan", () => {
  it("returns the last real id inside the summarized span", () => {
    expect(summarizedSpan([null, "m4", "m5", "m6"], 3)?.cutoff).toBe("m5");
  });

  it("counts only real messages, not the synthetic summary entry", () => {
    // The span is three entries wide but stands in for two messages — a floor
    // expressed in messages must not count the summary as one of them.
    expect(summarizedSpan([null, "m4", "m5"], 3)).toEqual({ cutoff: "m5", messageCount: 2 });
  });

  it("counts every entry when no summary is folded in", () => {
    expect(summarizedSpan(["m1", "m2", "m3"], 3)).toEqual({ cutoff: "m3", messageCount: 3 });
  });

  it("ignores ids past the split point", () => {
    expect(summarizedSpan(["m1", "m2", "m3"], 1)).toEqual({ cutoff: "m1", messageCount: 1 });
  });

  it("returns null when the span holds only the previous summary", () => {
    expect(summarizedSpan([null, "m4"], 1)).toBeNull();
  });

  it("returns null for an empty span", () => {
    expect(summarizedSpan(["m1", "m2"], 0)).toBeNull();
  });

  it("clamps a split index past the end rather than reading off the array", () => {
    expect(summarizedSpan(["m1", "m2"], 99)).toEqual({ cutoff: "m2", messageCount: 2 });
  });
});
