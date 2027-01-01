import { describe, expect, it } from "vitest";
import { toChatHistory, withPlacedNotices } from "./to-chat-history.js";

describe("toChatHistory", () => {
  it("flattens content to text and drops tool-only turns", () => {
    expect(
      toChatHistory(
        [
          { id: "m1", role: "user", content: "hello" },
          {
            id: "m2",
            role: "assistant",
            content: [
              { type: "text", text: "hi " },
              { type: "text", text: "there" },
            ],
          },
          {
            id: "m3",
            role: "assistant",
            content: [{ type: "tool_use", id: "t1", name: "x", input: {} }],
          },
          {
            id: "m4",
            role: "user",
            content: [{ type: "tool_result", toolUseId: "t1", content: "ok" }],
          },
        ],
        [],
      ),
    ).toEqual([
      { id: "m1", role: "user", text: "hello", attachments: [] },
      { id: "m2", role: "assistant", text: "hi there", attachments: [] },
    ]);
  });

  it("names each user row's inbound messages and each reply row's turn", () => {
    const history = toChatHistory(
      [
        { id: "m0", role: "assistant", content: "from before turns" },
        { id: "m1", role: "user", content: "a" },
        { id: "m2", role: "assistant", content: "looking" },
        {
          id: "m3",
          role: "user",
          content: [{ type: "tool_result", toolUseId: "t1", content: "ok" }],
        },
        { id: "m4", role: "assistant", content: "found" },
        { id: "m5", role: "user", content: "b" },
        { id: "m6", role: "assistant", content: "sure" },
      ],
      [
        { executionKey: "turn-2", userMessageId: "m5", inboundIds: ["i3"], held: true },
        { executionKey: "turn-1", userMessageId: "m1", inboundIds: ["i1", "i2"], held: false },
      ],
    );
    expect(
      history.map(({ id, inboundIds, turn, running }) => ({
        id,
        inboundIds,
        turn,
        running,
      })),
    ).toEqual([
      { id: "m0" },
      { id: "m1", inboundIds: ["i1", "i2"], turn: "turn-1" },
      { id: "m2", turn: "turn-1" },
      { id: "m4", turn: "turn-1" },
      { id: "m5", inboundIds: ["i3"], turn: "turn-2", running: true },
      { id: "m6", turn: "turn-2" },
    ]);
  });

  it("names each reply row's calls, a textless row's with the reply row before it or the first", () => {
    const call = (id: string) => ({ type: "tool_use" as const, id, name: "x", input: {} });
    const text = (value: string) => ({ type: "text" as const, text: value });
    const step = (id: string, content: Array<ReturnType<typeof call> | ReturnType<typeof text>>) =>
      ({ id, role: "assistant", content }) as const;
    const history = toChatHistory(
      [
        { id: "m1", role: "user", content: "a" },
        step("m2", [call("t1")]),
        step("m3", [text("looking"), call("t2"), call("t3")]),
        step("m4", [call("t4")]),
        step("m5", [text("found")]),
        { id: "m6", role: "user", content: "b" },
        step("m7", [call("t5")]),
        step("m8", [text("sure")]),
      ],
      [
        { executionKey: "turn-1", userMessageId: "m1", inboundIds: ["i1"], held: false },
        { executionKey: "turn-2", userMessageId: "m6", inboundIds: ["i2"], held: false },
      ],
    );
    expect(history.map(({ id, toolUseIds }) => [id, toolUseIds])).toEqual([
      ["m1", undefined],
      ["m3", ["t1", "t2", "t3", "t4"]],
      ["m5", []],
      ["m6", undefined],
      ["m8", ["t5"]],
    ]);
  });

  it("drops the continuation prompt and keeps the truncation notice", () => {
    const notice = "\n\n[Reply cut off: it reached the model's output limit.]";
    expect(
      toChatHistory(
        [
          { id: "m1", role: "user", content: "hello" },
          {
            id: "m2",
            role: "user",
            content: [
              { type: "text", text: "Please complete your response.", harness: "continuation" },
            ],
          },
          {
            id: "m3",
            role: "assistant",
            content: [
              { type: "text", text: "Partial" },
              { type: "text", text: notice, harness: "truncation_notice" },
            ],
          },
        ],
        [],
      ),
    ).toEqual([
      { id: "m1", role: "user", text: "hello", attachments: [] },
      { id: "m3", role: "assistant", text: `Partial${notice}`, attachments: [] },
    ]);
  });

  it("keeps an image-only message with its attachments and shows placeholders as notes", () => {
    expect(
      toChatHistory(
        [
          {
            id: "m1",
            role: "user",
            content: [
              { type: "text", text: "Image 1: normalized/a.jpg (cat.jpg)", harness: "image_label" },
              {
                type: "image_ref",
                path: "normalized/a.jpg",
                mediaType: "image/jpeg",
                width: 2000,
                height: 1500,
                bytes: 1,
                name: "cat.jpg",
                original: { path: "inbound/a.heic", mediaType: "image/heic" },
              },
              {
                type: "document_ref",
                path: "inbound/r.pdf",
                mediaType: "application/pdf",
                name: "r.pdf",
                bytes: 1,
              },
              { type: "text", text: "[photo: too large]", harness: "attachment_placeholder" },
            ],
          },
        ],
        [],
      ),
    ).toEqual([
      {
        id: "m1",
        role: "user",
        text: "",
        attachments: [
          { kind: "image", name: "cat.jpg", mediaType: "image/heic" },
          { kind: "document", name: "r.pdf", mediaType: "application/pdf" },
          { kind: "placeholder", text: "[photo: too large]" },
        ],
      },
    ]);
  });
});

describe("withPlacedNotices", () => {
  it("puts each where it was sent, a result named by its skill", () => {
    const message = (id: string, text: string) => ({
      id,
      role: "user" as const,
      text,
      attachments: [],
    });
    const history = withPlacedNotices(
      [message("01-a", "hi"), message("03-c", "and in euros?")],
      [
        { id: "02-b", skillName: "rates", text: "USD 1.17" },
        { id: "04-d", skillName: null, text: "That decision was not applied." },
      ],
    );
    expect(history.map(({ role, text }) => [role, text])).toEqual([
      ["user", "hi"],
      ["assistant", "⏰ rates\n\nUSD 1.17"],
      ["user", "and in euros?"],
      ["assistant", "That decision was not applied."],
    ]);
  });
});
