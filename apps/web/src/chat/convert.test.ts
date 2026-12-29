import type { ChatHistoryMessage, StreamEvent } from "@cogmo/contracts";
import { describe, expect, it } from "vitest";
import {
  applyStreamEvent,
  convertMessage,
  endWithNotice,
  historyToUi,
  type LiveReply,
  type LocalMessage,
  mergeChat,
  splitForwarded,
  startReply,
  type UiMessage,
} from "./convert.js";

const row = (id: string, role: "user" | "assistant", text: string): ChatHistoryMessage => ({
  id,
  role,
  text,
  attachments: [],
});

const assistant: UiMessage = { id: "a1", role: "assistant", text: "", tools: [] };

const delta = (text: string): StreamEvent => ({ type: "text_delta", text });
const call = (id: string, name: string, input: unknown = {}): StreamEvent => ({
  type: "tool_start",
  id,
  name,
  input,
});
const answer = (name: string): StreamEvent => ({ type: "tool_result", name, output: "found" });
const stream = (events: StreamEvent[]): LiveReply =>
  events.reduce(applyStreamEvent, startReply("t-1"));
/** Each bubble's text, then its cards' ids, a running one marked. */
const shape = (messages: readonly UiMessage[]) =>
  messages.map((m) => [
    m.text,
    ...m.tools.map((t) => (t.result === undefined ? `${t.id}…` : t.id)),
  ]);
const live = (reply: LiveReply) => shape(mergeChat([], [reply]));

describe("applyStreamEvent", () => {
  it("accumulates text deltas", () => {
    expect(live(stream([delta("Hel"), delta("lo")]))).toEqual([["Hello"]]);
  });

  it("adds a tool on tool_start and pairs the result to the most recent unresolved tool of that name", () => {
    const reply = stream([
      call("t1", "search", { q: "x" }),
      call("t2", "search", { q: "y" }),
      { type: "tool_result", name: "search", output: "found", isError: false },
    ]);
    expect(reply.current.tools).toEqual([
      { id: "t1", name: "search", args: { q: "x" } },
      { id: "t2", name: "search", args: { q: "y" }, result: "found", isError: false },
    ]);
  });

  it("starts a bubble when the next step's text begins, each card with its own step", () => {
    const first = [delta("My notes."), call("t1", "a"), call("t2", "b"), answer("a"), answer("b")];
    expect(live(stream(first))).toEqual([["My notes.", "t1", "t2"]]);
    expect(live(stream([...first, delta("The "), delta("files."), call("t3", "c")]))).toEqual([
      ["My notes.", "t1", "t2"],
      ["The files.", "t3…"],
    ]);
  });

  it("keeps text the same step writes after a call in its bubble", () => {
    const step = [delta("One "), call("t1", "a"), delta("two")];
    expect(live(stream(step))).toEqual([["One two", "t1…"]]);
  });

  it("puts the cards of a step without text in the bubble before it", () => {
    const steps = [delta("One"), call("t1", "a"), answer("a"), call("t2", "b"), answer("b")];
    expect(live(stream([...steps, delta("End")]))).toEqual([["One", "t1", "t2"], ["End"]]);
  });

  it("keeps a reply with no text between its steps in one bubble", () => {
    const steps = [call("t1", "a"), answer("a"), call("t2", "b"), answer("b")];
    expect(live(stream([...steps, delta("The "), delta("end")]))).toEqual([
      ["The end", "t1", "t2"],
    ]);
  });

  it("takes a call made ahead of its step's text along to that step's bubble", () => {
    const steps = [delta("One"), call("t1", "a"), answer("a"), call("t2", "b"), delta("Two")];
    expect(live(stream(steps))).toEqual([
      ["One", "t1"],
      ["Two", "t2…"],
    ]);
  });

  it("ignores thinking, status and empty text (same reference back)", () => {
    const reply = startReply("t-1");
    const thinking: StreamEvent = { type: "thinking_delta", thinking: "h", signature: "s" };
    expect(applyStreamEvent(reply, thinking)).toBe(reply);
    expect(applyStreamEvent(reply, { type: "status", message: "working" })).toBe(reply);
    expect(applyStreamEvent(reply, delta(""))).toBe(reply);
  });

  it("drops the retracted text and tool cards, keeping what the turn persists", () => {
    // `search` ran to completion and is in the turn's transcript; the
    // degraded step's text and its never-executed call are named by the
    // retraction and go.
    const reply = stream([
      delta("Let me look that up."),
      call("t1", "search"),
      answer("search"),
      delta("the three points are: (1) the dep"),
      call("t2", "fetch"),
      { type: "retract", text: "the three points are: (1) the dep", toolUseIds: ["t2"] },
    ]);
    expect(live(reply)).toEqual([["Let me look that up.", "t1"]]);
    expect(live(applyStreamEvent(reply, delta("This is too long.")))).toEqual([
      ["Let me look that up.", "t1"],
      ["This is too long."],
    ]);
  });

  it("retracts a call without the earlier step's finished one of the same id", () => {
    const reply = stream([
      delta("Looking"),
      call("call_0", "a"),
      answer("a"),
      call("call_0", "a"),
      { type: "retract", text: "", toolUseIds: ["call_0"] },
    ]);
    expect(live(reply)).toEqual([["Looking", "call_0"]]);
  });

  it("retracts nothing on an empty retraction", () => {
    // The orchestrator sends no text when the streamed and persisted text
    // can't be lined up (the non-streaming replay path), and no ids when the
    // dropped iteration issued no tool calls.
    const nothing: StreamEvent = { type: "retract", text: "", toolUseIds: [] };
    const reply = stream([delta("partial "), call("t1", "search"), nothing, delta("answer")]);
    expect(live(reply)).toEqual([["partial answer", "t1…"]]);
  });

  it("drops a tool_result with no matching pending tool", () => {
    expect(live(stream([answer("nope")]))).toEqual([[""]]);
  });
});

describe("endWithNotice", () => {
  it("ends the text it cut off, and stands apart once the step's tools run or are done", () => {
    const step = [delta("One"), call("t1", "a")];
    const stopped = (events: StreamEvent[]) => live(endWithNotice(stream(events), "Stopped."));
    expect(stopped([delta("One")])).toEqual([["One\n\n⚠️ Stopped."]]);
    expect(stopped(step)).toEqual([["One", "t1…"], ["⚠️ Stopped."]]);
    expect(stopped([...step, answer("a")])).toEqual([["One", "t1"], ["⚠️ Stopped."]]);
    expect(stopped([...step, answer("a"), delta("Two")])).toEqual([
      ["One", "t1"],
      ["Two\n\n⚠️ Stopped."],
    ]);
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
  const reply = (turn: string, tools: UiMessage["tools"] = []): LiveReply => {
    const { current, ...rest } = startReply(turn);
    return { ...rest, current: { ...current, text: `live ${turn}`, tools } };
  };
  const sent = (text: string, inboundId?: string): LocalMessage => ({
    message: { id: `sent-${text}`, role: "user", text, tools: [] },
    ...(inboundId !== undefined && { inboundId }),
  });
  const textsOf = (messages: readonly UiMessage[]) => messages.map((m) => m.text);

  it("shows a reply's rows in place of the live one, in the same bubbles", () => {
    const seen = stream([
      call("t1", "a"),
      answer("a"),
      delta("looking"),
      call("t2", "b"),
      answer("b"),
      call("t3", "c"),
      answer("c"),
      delta("found it"),
    ]);
    const history = [
      { ...row("m1", "user", "find it"), inboundIds: ["i1"] },
      { ...row("m2", "assistant", "looking"), turn: "t-1", toolUseIds: ["t1", "t2", "t3"] },
      { ...row("m3", "assistant", "found it"), turn: "t-1", toolUseIds: [] },
    ];
    const merged = mergeChat(history, [sent("find it", "i1"), seen]);
    expect(shape(merged)).toEqual([["find it"], ["looking", "t1", "t2", "t3"], ["found it"]]);
    expect(merged.slice(1)).toEqual(mergeChat([], [seen]));
  });

  it("shows a stored row as a new message when the tab saw only part of its text", () => {
    const seen = stream([delta("half"), call("t1", "a"), answer("a"), delta("end")]);
    const history = [
      { ...row("m1", "assistant", "the whole half"), turn: "t-1", toolUseIds: ["t1"] },
      { ...row("m2", "assistant", "end"), turn: "t-1", toolUseIds: [] },
    ];
    const merged = mergeChat(history, [seen]);
    expect(merged.map((m) => m.id)).toEqual(["m1", seen.current.id]);
    expect(shape(merged)).toEqual([["the whole half", "t1"], ["end"]]);
  });

  it("places a call id two steps share once in each", () => {
    const seen = stream([
      delta("one"),
      call("call_0", "a"),
      { type: "tool_result", name: "a", output: "first" },
      delta("two"),
      call("call_0", "a"),
      { type: "tool_result", name: "a", output: "second" },
    ]);
    const merged = mergeChat(
      [
        { ...row("m1", "assistant", "one"), turn: "t-1", toolUseIds: ["call_0"] },
        { ...row("m2", "assistant", "two"), turn: "t-1", toolUseIds: ["call_0"] },
      ],
      [seen],
    );
    expect(merged.map((m) => m.tools.map((t) => t.result))).toEqual([["first"], ["second"]]);
  });

  it("leaves a card in the step the tab saw it in when an earlier one has its id", () => {
    const history = [
      { ...row("m1", "assistant", "one"), turn: "t-1", toolUseIds: ["call_0"] },
      { ...row("m2", "assistant", "two"), turn: "t-1", toolUseIds: ["call_0"] },
    ];
    const seen = stream([delta("two"), call("call_0", "a"), answer("a")]);
    expect(shape(mergeChat(history, [seen]))).toEqual([["one"], ["two", "call_0"]]);
  });

  it("keeps a finished card no row names on the reply's last row", () => {
    const done = { id: "t9", name: "search", args: {}, result: "found" };
    const history = [
      { ...row("m1", "assistant", "one"), turn: "t-1", toolUseIds: [] },
      { ...row("m2", "assistant", "two"), turn: "t-1", toolUseIds: [] },
    ];
    expect(shape(mergeChat(history, [reply("t-1", [done])]))).toEqual([["one"], ["two", "t9"]]);
  });

  it("puts a note history lacks before the whole reply that followed it", () => {
    const history = [
      { ...row("m1", "assistant", "one"), turn: "t-1", toolUseIds: [] },
      { ...row("m2", "assistant", "two"), turn: "t-1", toolUseIds: [] },
    ];
    expect(textsOf(mergeChat(history, [sent("lost"), reply("t-1")]))).toEqual([
      "lost",
      "one",
      "two",
    ]);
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
    const history = [
      { ...row("m1", "assistant", "answer"), turn: "t-1", toolUseIds: ["t1", "t2"] },
    ];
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
