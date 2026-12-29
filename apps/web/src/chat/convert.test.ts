import type { ChatHistoryMessage } from "@cogmo/contracts";
import { describe, expect, it } from "vitest";
import {
  applyStreamEvent,
  convertMessage,
  historyToUi,
  type LocalMessage,
  mergeChat,
  splitForwarded,
  type UiMessage,
} from "./convert.js";

const row = (id: string, role: "user" | "assistant", text: string): ChatHistoryMessage => ({
  id,
  role,
  text,
  attachments: [],
});

const assistant: UiMessage = { id: "a1", role: "assistant", text: "", tools: [] };

describe("applyStreamEvent", () => {
  it("accumulates text deltas", () => {
    let m = applyStreamEvent(assistant, { type: "text_delta", text: "Hel" });
    m = applyStreamEvent(m, { type: "text_delta", text: "lo" });
    expect(m.text).toBe("Hello");
  });

  it("adds a tool on tool_start and pairs the result to the most recent unresolved tool of that name", () => {
    let m = applyStreamEvent(assistant, {
      type: "tool_start",
      id: "t1",
      name: "search",
      input: { q: "x" },
    });
    m = applyStreamEvent(m, { type: "tool_start", id: "t2", name: "search", input: { q: "y" } });
    m = applyStreamEvent(m, {
      type: "tool_result",
      name: "search",
      output: "found",
      isError: false,
    });
    expect(m.tools).toEqual([
      { id: "t1", name: "search", args: { q: "x" } },
      { id: "t2", name: "search", args: { q: "y" }, result: "found", isError: false },
    ]);
  });

  it("ignores thinking and status events (same reference back)", () => {
    expect(
      applyStreamEvent(assistant, { type: "thinking_delta", thinking: "h", signature: "s" }),
    ).toBe(assistant);
    expect(applyStreamEvent(assistant, { type: "status", message: "working" })).toBe(assistant);
  });

  it("drops the retracted text and tool cards, keeping what the turn persists", () => {
    // A multi-iteration turn: `search` ran to completion and is in the turn's
    // persisted messages, so its card and the narration around it stay. The
    // degrade-triggering iteration's fragment and its never-executed `fetch`
    // call are named by the retraction and go.
    let m = applyStreamEvent(assistant, { type: "text_delta", text: "Let me look that up. " });
    m = applyStreamEvent(m, { type: "tool_start", id: "t1", name: "search", input: {} });
    m = applyStreamEvent(m, { type: "tool_result", name: "search", output: "found" });
    m = applyStreamEvent(m, { type: "text_delta", text: "the three points are: (1) the dep" });
    m = applyStreamEvent(m, { type: "tool_start", id: "t2", name: "fetch", input: {} });
    m = applyStreamEvent(m, {
      type: "retract",
      text: "the three points are: (1) the dep",
      toolUseIds: ["t2"],
    });
    m = applyStreamEvent(m, { type: "text_delta", text: "This conversation is too long." });
    expect(m.text).toBe("Let me look that up. This conversation is too long.");
    expect(m.tools).toEqual([{ id: "t1", name: "search", args: {}, result: "found" }]);
  });

  it("retracts nothing on an empty retraction", () => {
    // The orchestrator sends no text when the streamed and persisted text
    // can't be lined up (the non-streaming replay path), and no ids when the
    // dropped iteration issued no tool calls.
    let m = applyStreamEvent(assistant, { type: "text_delta", text: "partial answer" });
    m = applyStreamEvent(m, { type: "tool_start", id: "t1", name: "search", input: {} });
    m = applyStreamEvent(m, { type: "retract", text: "", toolUseIds: [] });
    expect(m.text).toBe("partial answer");
    expect(m.tools).toEqual([{ id: "t1", name: "search", args: {} }]);
  });

  it("drops a tool_result with no matching pending tool", () => {
    const m = applyStreamEvent(assistant, { type: "tool_result", name: "nope", output: "x" });
    expect(m.tools).toEqual([]);
  });
});

describe("convertMessage", () => {
  it("maps text + a completed tool call to assistant-ui parts", () => {
    const msg: UiMessage = {
      id: "a1",
      role: "assistant",
      text: "done",
      tools: [{ id: "t1", name: "search", args: { q: "x" }, result: "r", isError: false }],
    };
    expect(convertMessage(msg)).toEqual({
      id: "a1",
      role: "assistant",
      content: [
        { type: "text", text: "done" },
        {
          type: "tool-call",
          toolCallId: "t1",
          toolName: "search",
          argsText: JSON.stringify({ q: "x" }),
          result: "r",
          isError: false,
        },
      ],
    });
  });

  it("omits result/isError while a tool is still running", () => {
    const msg: UiMessage = {
      id: "a1",
      role: "assistant",
      text: "",
      tools: [{ id: "t1", name: "x", args: {} }],
    };
    expect(convertMessage(msg)).toEqual({
      id: "a1",
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "t1", toolName: "x", argsText: "{}" }],
    });
  });

  it("falls back to an empty text part when there's no content", () => {
    expect(convertMessage(assistant)).toEqual({
      id: "a1",
      role: "assistant",
      content: [{ type: "text", text: "" }],
    });
  });
});

describe("historyToUi", () => {
  it("maps a history turn to a tool-less ui message", () => {
    expect(historyToUi({ id: "m1", role: "user", text: "hi", attachments: [] })).toEqual({
      id: "m1",
      role: "user",
      text: "hi",
      tools: [],
    });
  });

  it("shows each attachment as a line after the text", () => {
    const ui = historyToUi({
      id: "m2",
      role: "user",
      text: "",
      attachments: [
        { kind: "image", name: null, mediaType: "image/heic" },
        { kind: "document", name: "report.pdf", mediaType: "application/pdf" },
        { kind: "placeholder", text: "[photo: not supported; send it as a photo]" },
      ],
    });
    expect(ui.text).toBe(
      "[Image: photo]\n[Document: report.pdf]\n[photo: not supported; send it as a photo]",
    );
  });
});

describe("splitForwarded", () => {
  const open =
    '<forwarded_message from="Alice Smith" origin="user" sent="2023-11-14T22:13:20.000Z">';

  it("keeps a message with no forwarded element as one text run", () => {
    expect(splitForwarded("hello\n")).toEqual([{ kind: "text", text: "hello\n", at: 0 }]);
  });

  it("splits a forwarded message from the user's own text around it", () => {
    const text = `${open}\nsee you at 8\nbring snacks\n</forwarded_message>\nis this right?`;

    expect(splitForwarded(text)).toEqual([
      { kind: "forwarded", from: "Alice Smith", body: "see you at 8\nbring snacks", at: 0 },
      { kind: "text", text: "is this right?", at: text.indexOf("\nis this") },
    ]);
  });

  it("reads an empty element as a forward with no body", () => {
    expect(splitForwarded(`${open}</forwarded_message>`)).toEqual([
      { kind: "forwarded", from: "Alice Smith", body: "", at: 0 },
    ]);
  });

  it("decodes the forwarded_message tags the server escaped in the body, and nothing else", () => {
    const text = `${open}\nsee &lt;/forwarded_message> &lt;\\/forwarded_message> &lt;b>\n</forwarded_message>`;

    expect(splitForwarded(text)).toEqual([
      {
        kind: "forwarded",
        from: "Alice Smith",
        body: "see </forwarded_message> <\\/forwarded_message> &lt;b>",
        at: 0,
      },
    ]);
  });

  it("decodes the entities in the sender's name", () => {
    const text =
      '<forwarded_message from="Eve &quot;the &lt;b&gt;&quot; &amp; co" origin="chat" ' +
      'sent="2023-11-14T22:13:20.000Z">\nhi\n</forwarded_message>';

    expect(splitForwarded(text)).toEqual([
      { kind: "forwarded", from: 'Eve "the <b>" & co', body: "hi", at: 0 },
    ]);
  });

  it("decodes &amp; last, so an escaped entity in the name stays as written", () => {
    const text = `<forwarded_message from="a &amp;lt; b" origin="user" sent="2023-11-14T22:13:20.000Z"></forwarded_message>`;

    expect(splitForwarded(text)).toEqual([
      { kind: "forwarded", from: "a &lt; b", body: "", at: 0 },
    ]);
  });

  it("keeps the user's own text ahead of a forward", () => {
    const text = `fyi\n${open}\nsee you at 8\n</forwarded_message>`;

    expect(splitForwarded(text)).toEqual([
      { kind: "text", text: "fyi", at: 0 },
      { kind: "forwarded", from: "Alice Smith", body: "see you at 8", at: 4 },
    ]);
  });

  it("splits two forwards in a row rather than merging them", () => {
    const second =
      '<forwarded_message from="Bob" origin="hidden_user" sent="2023-11-14T22:14:00.000Z">';
    const text = `${open}\none\n</forwarded_message>\n${second}\ntwo\n</forwarded_message>`;

    expect(splitForwarded(text)).toEqual([
      { kind: "forwarded", from: "Alice Smith", body: "one", at: 0 },
      { kind: "forwarded", from: "Bob", body: "two", at: text.indexOf(second) },
    ]);
  });

  it.each([
    [
      "a raw angle bracket in the name",
      '<forwarded_message from="a<b" origin="user" sent="x">\nhi\n</forwarded_message>',
    ],
    [
      "a raw quote in the name",
      '<forwarded_message from="a"b" origin="user" sent="x">\nhi\n</forwarded_message>',
    ],
    [
      "an unknown origin",
      '<forwarded_message from="A" origin="bot" sent="x">\nhi\n</forwarded_message>',
    ],
    ["a missing attribute", '<forwarded_message from="A" origin="user">\nhi\n</forwarded_message>'],
    ["no newlines around the body", `${open}hi</forwarded_message>`],
    ["no closing tag", `${open}\nhi\n`],
    [
      "the JSON form of a turn with an attachment",
      JSON.stringify([{ type: "text", text: `${open}\nhi\n</forwarded_message>` }]),
    ],
  ])("leaves %s as plain text", (_label, text) => {
    expect(splitForwarded(text)).toEqual([{ kind: "text", text, at: 0 }]);
  });
});

describe("mergeChat", () => {
  const reply = (turn: string, tools: UiMessage["tools"] = []): LocalMessage => ({
    turn,
    message: { id: `reply-${turn}`, role: "assistant", text: `live ${turn}`, tools },
  });
  const sent = (text: string, inboundId?: string): LocalMessage => ({
    message: { id: `sent-${text}`, role: "user", text, tools: [] },
    ...(inboundId !== undefined && { inboundId }),
  });
  const textsOf = (messages: readonly UiMessage[]) => messages.map((m) => m.text);

  it("shows a reply's rows in place of the live one, which leaves its tool cards on the last", () => {
    const tools = [{ id: "t1", name: "search", args: {}, result: "found" }];
    const history = [
      { ...row("m1", "user", "find it"), inboundIds: ["i1"] },
      { ...row("m2", "assistant", "looking"), turn: "t-1" },
      { ...row("m3", "assistant", "found it"), turn: "t-1" },
    ];
    const merged = mergeChat(history, [sent("find it", "i1"), reply("t-1", tools)]);
    expect(textsOf(merged)).toEqual(["find it", "looking", "found it"]);
    expect(merged.map((m) => m.tools)).toEqual([[], [], tools]);
  });

  it("keeps a reply and a send history doesn't have, in the order they came", () => {
    const history = [{ ...row("m1", "user", "a"), inboundIds: ["i1"] }];
    const local = [sent("a", "i1"), reply("t-1"), sent("b", "i2"), sent("c")];
    expect(textsOf(mergeChat(history, local))).toEqual(["a", "live t-1", "b", "c"]);
    expect(textsOf(mergeChat([], local))).toEqual(["a", "live t-1", "b", "c"]);
  });

  it("leaves out of a stored reply the tool card whose result the tab missed", () => {
    const done = { id: "t1", name: "search", args: {}, result: "found" };
    const missed = { id: "t2", name: "fetch", args: {} };
    const history = [{ ...row("m1", "assistant", "answer"), turn: "t-1" }];
    const merged = mergeChat(history, [reply("t-1", [done, missed])]);
    expect(merged.map((m) => m.tools)).toEqual([[done]]);
  });

  it("keeps a live reply whose turn has only its user row in history", () => {
    const history = [{ ...row("m1", "user", "a"), inboundIds: ["i1"], turn: "t-1" }];
    expect(textsOf(mergeChat(history, [sent("a", "i1"), reply("t-1")]))).toEqual(["a", "live t-1"]);
  });

  it("tells a send by its inbound message, not its words", () => {
    const history = [{ ...row("m1", "user", "book a flight"), inboundIds: ["i1"] }];
    const local = [sent("book a flight", "i1"), sent("book", "i2")];
    expect(textsOf(mergeChat(history, local))).toEqual(["book a flight", "book"]);
  });

  it("puts what history will never have before the tab's next message it has", () => {
    const history = [
      { ...row("m1", "user", "a"), inboundIds: ["i1"] },
      { ...row("m2", "user", "b"), inboundIds: ["i2"] },
      { ...row("m3", "assistant", "answer"), turn: "t-2" },
    ];
    const local = [sent("a", "i1"), reply("t-1"), sent("b", "i2"), reply("t-2")];
    expect(textsOf(mergeChat(history, local))).toEqual(["a", "live t-1", "b", "answer"]);
  });
});
