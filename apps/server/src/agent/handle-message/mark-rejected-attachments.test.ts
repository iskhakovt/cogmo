import { describe, expect, it, vi } from "vitest";
import { mockAgentStore, mockTransportStore, turnFixture } from "../../test/factories.js";
import type { StoredContent, StoredMessage } from "../stored-content.js";
import type { ProviderRefusal } from "../turn-step-runner.js";
import { markTurnOriginals, rejectionOf } from "./mark-rejected-attachments.js";

const PDF_ROW: StoredContent = [
  { type: "text", text: "read this" },
  {
    type: "document_ref",
    path: "inbound/r.pdf",
    mediaType: "application/pdf",
    name: "r.pdf",
    bytes: 3,
  },
];

const PHOTO_ROW: StoredContent = [
  { type: "text", text: "Image 1: normalized/a.jpg", harness: "image_label" },
  {
    type: "image_ref",
    path: "normalized/a.jpg",
    mediaType: "image/jpeg",
    width: 10,
    height: 10,
    bytes: 6,
    original: { path: "inbound/a.png", mediaType: "image/png" },
  },
];

type Row = StoredMessage & { id: string; cursor: string };

/** The failed turn's user row is `userRow`; null for a turn that wrote none. */
function deps(rows: ReadonlyArray<Row>, lastReply: string | null, userRow: string | null) {
  return {
    agentStore: mockAgentStore({
      findTurnByExecutionKey: vi
        .fn()
        .mockResolvedValue(turnFixture("failed", { userMessageId: userRow })),
      getLastAssistantMessage: vi
        .fn()
        .mockResolvedValue(
          lastReply === null ? undefined : { id: lastReply, lastInboundMessageId: "inbound-0" },
        ),
      listUserRowsAfter: vi.fn().mockResolvedValue(rows),
    }),
    transportStore: mockTransportStore({
      rejectAttachmentOriginals: vi.fn().mockResolvedValue(2),
    }),
  };
}

const FAKE_TX = { __mockTx: true } as never;

function mark(d: ReturnType<typeof deps>, rejection: "bad_request" | "too_large") {
  return markTurnOriginals(FAKE_TX, d, {
    conversationId: "conv-1",
    executionKey: "handle-message:run-1",
    rejection,
  });
}

const FIRST_REQUEST: ProviderRefusal = { status: 400, step: "llm-iter1", cursor: "inbound-3" };

describe("rejectionOf", () => {
  it.each([
    [400, "bad_request"],
    [413, "too_large"],
  ] as const)("reads a %i on the turn's first request as %s", (status, rejection) => {
    expect(rejectionOf({ ...FIRST_REQUEST, status })).toBe(rejection);
    expect(rejectionOf({ status, step: "count-tokens-1" })).toBe(rejection);
  });

  it.each<[string, ProviderRefusal | null]>([
    ["a 401", { ...FIRST_REQUEST, status: 401 }],
    ["a 429", { ...FIRST_REQUEST, status: 429 }],
    [
      "a later iteration, after the provider accepted the rows",
      { ...FIRST_REQUEST, step: "llm-iter2" },
    ],
    [
      "a later count, after the provider counted the rows",
      { ...FIRST_REQUEST, step: "count-tokens-2" },
    ],
    ["the degraded reply's fork", { ...FIRST_REQUEST, step: "degraded-reply" }],
    ["a failure that wasn't a refusal", null],
  ])("reads nothing from %s", (_label, refusal) => {
    expect(rejectionOf(refusal)).toBeNull();
  });
});

describe("markTurnOriginals", () => {
  it.each(["bad_request", "too_large"] as const)(
    "marks the originals the refused turn sent as %s",
    async (rejection) => {
      // The turn re-sent an earlier failed turn's row; both name the PDF.
      const d = deps(
        [
          { id: "m3", role: "user", content: PDF_ROW, cursor: "inbound-2" },
          { id: "m4", role: "user", content: [...PDF_ROW, ...PHOTO_ROW], cursor: "inbound-3" },
        ],
        "m2",
        "m4",
      );
      expect(await mark(d, rejection)).toBe(2);
      expect(d.agentStore.listUserRowsAfter).toHaveBeenCalledWith(expect.anything(), {
        conversationId: "conv-1",
        afterMessageId: "m2",
      });
      expect(d.transportStore.rejectAttachmentOriginals).toHaveBeenCalledWith(
        expect.anything(),
        ["inbound/r.pdf", "inbound/r.pdf", "inbound/a.png"],
        rejection,
      );
    },
  );

  it("leaves what a later turn's row sent to that turn", async () => {
    // A turn admitted after the failure re-sent the PDF.
    const d = deps(
      [
        { id: "m3", role: "user", content: PDF_ROW, cursor: "inbound-2" },
        { id: "m4", role: "user", content: PHOTO_ROW, cursor: "inbound-3" },
        { id: "m5", role: "user", content: PDF_ROW, cursor: "inbound-4" },
      ],
      "m2",
      "m4",
    );

    await mark(d, "bad_request");

    expect(d.transportStore.rejectAttachmentOriginals).toHaveBeenCalledWith(
      expect.anything(),
      ["inbound/a.png"],
      "bad_request",
    );
  });

  it("reads up to the turn's own row by row id, whatever the rows' cursors", async () => {
    // The turn answers a lower-id row that committed late: its own row's
    // cursor is below the earlier failed batch's.
    const d = deps(
      [
        { id: "m3", role: "user", content: PDF_ROW, cursor: "inbound-5" },
        { id: "m4", role: "user", content: PHOTO_ROW, cursor: "inbound-1" },
      ],
      "m2",
      "m4",
    );

    await mark(d, "bad_request");

    expect(d.transportStore.rejectAttachmentOriginals).toHaveBeenCalledWith(
      expect.anything(),
      ["inbound/r.pdf", "inbound/a.png"],
      "bad_request",
    );
  });

  it("marks nothing for a turn that wrote no user row", async () => {
    const d = deps([{ id: "m3", role: "user", content: PDF_ROW, cursor: "inbound-3" }], "m2", null);

    expect(await mark(d, "bad_request")).toBe(0);

    expect(d.transportStore.rejectAttachmentOriginals).not.toHaveBeenCalled();
  });

  it("reads from the start of a conversation with no reply yet", async () => {
    const d = deps(
      [{ id: "m1", role: "user", content: PHOTO_ROW, cursor: "inbound-1" }],
      null,
      "m1",
    );

    await mark(d, "bad_request");

    expect(d.agentStore.listUserRowsAfter).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ afterMessageId: null }),
    );
    expect(d.transportStore.rejectAttachmentOriginals).toHaveBeenCalledWith(
      expect.anything(),
      ["inbound/a.png"],
      "bad_request",
    );
  });
});
