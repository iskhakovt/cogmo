import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { renderHook } from "vitest-browser-react";

const getMessages = vi.hoisted(() => vi.fn());
const createEventSource = vi.hoisted(() => vi.fn());

vi.mock("../orpc.js", () => ({ api: { conversations: { getMessages } } }));
vi.mock("eventsource-client", () => ({ createEventSource }));

import { useChat } from "./use-chat.js";

interface Frame {
  event?: string;
  data: string;
}

const row = (id: string, role: "user" | "assistant", text: string) => ({
  id,
  role,
  text,
  attachments: [],
});

async function openChat() {
  const onMoved = vi.fn();
  const onChanged = vi.fn();
  const { result, act } = await renderHook(() => useChat("c-1", "tab-1", onMoved, onChanged));
  const receive = (frame: Frame) =>
    act(async () => {
      createEventSource.mock.calls.at(-1)?.[0].onMessage(frame);
    });
  const ids = () => result.current.thread.getState().messages.map((message) => message.id);
  const texts = () =>
    result.current.thread
      .getState()
      .messages.map(({ content }) =>
        content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join(""),
      );
  const isRunning = () => result.current.thread.getState().isRunning;
  const send = (text: string) => act(async () => result.current.thread.append(text));
  return { onMoved, onChanged, receive, ids, texts, isRunning, send };
}

const READY: Frame = { event: "ready", data: JSON.stringify({ conversationId: "c-1" }) };
const delta = (text: string): Frame => ({ data: JSON.stringify({ type: "text_delta", text }) });
const TURN_END: Frame = { event: "turn-end", data: "{}" };
const start = (turn: string): Frame => ({ event: "turn-start", data: turn });
const CHANGED: Frame = { event: "history-changed", data: "c-1" };
const HI = row("m-1", "user", "hi");
const result = row("r-1", "assistant", "EUR 1.09");
const reply = (id: string, turn: string, text: string) => ({ ...row(id, "assistant", text), turn });

beforeEach(() => {
  vi.resetAllMocks();
  createEventSource.mockReturnValue({ close: vi.fn() });
  getMessages.mockResolvedValue([HI]);
});

describe("useChat and a scheduled skill's result", () => {
  it("shows one that arrives for the open conversation, beside the live turn", async () => {
    const { onMoved, receive, texts } = await openChat();
    await receive(start("t-1"));
    await receive({
      data: JSON.stringify({ type: "tool_start", id: "c-1", name: "search", input: {} }),
    });
    await expect.poll(texts).toEqual(["hi", "[tool-call]"]);
    getMessages.mockResolvedValue([HI, result]);
    await receive(CHANGED);
    await expect.poll(texts).toEqual(["hi", "EUR 1.09", "[tool-call]"]);
    expect(onMoved).not.toHaveBeenCalled();
  });

  it("goes to the conversation the tab was moved to, showing nothing in this one", async () => {
    const { onMoved, receive, ids } = await openChat();
    await expect.poll(ids).toEqual(["m-1"]);
    await receive({ event: "moved", data: "c-2" });
    expect(onMoved).toHaveBeenCalledExactlyOnceWith("c-2");
    expect(ids()).toEqual(["m-1"]);
  });

  it("finds one placed before the stream opened, though the first load answers last", async () => {
    const first = Promise.withResolvers<unknown[]>();
    getMessages.mockReturnValueOnce(first.promise).mockResolvedValue([HI, result]);
    const { receive, ids } = await openChat();
    await receive(READY);
    first.resolve([HI]);
    await expect.poll(ids).toEqual(["m-1", "r-1"]);
  });
});

describe("useChat and what waits for an answer", () => {
  it.each([READY, CHANGED])("says to read it again on $event", async (frame) => {
    const { onChanged, receive } = await openChat();
    expect(onChanged).not.toHaveBeenCalled();
    await receive(frame);
    expect(onChanged).toHaveBeenCalledOnce();
  });
});

describe("useChat and a reply", () => {
  const asked = { ...row("m-1", "user", "hi"), turn: "t-1" };
  const owed = { ...asked, running: true };

  it("shows a turn running that streams nothing here, until it is told of its end", async () => {
    getMessages.mockResolvedValue([owed]);
    const { receive, isRunning } = await openChat();
    await receive(READY);
    await expect.poll(isRunning).toBe(true);
    getMessages.mockResolvedValue([asked]);
    await receive(CHANGED);
    await expect.poll(isRunning).toBe(false);
  });

  it("shows the streamed turn running to its end, though history says it is owed", async () => {
    const { receive, isRunning } = await openChat();
    await receive(start("t-1"));
    await receive(delta("rest"));
    expect(isRunning()).toBe(true);
    getMessages.mockResolvedValue([owed]);
    await receive(CHANGED);
    await receive(TURN_END);
    await expect.poll(isRunning).toBe(false);
  });

  it("stops running once history has the turn of its send settled, with no end on the stream", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ inboundId: "i1" }),
    );
    onTestFinished(() => {
      vi.mocked(fetch).mockRestore();
    });
    const { receive, send, isRunning } = await openChat();
    await send("hi");
    await receive(CHANGED);
    expect(isRunning()).toBe(true);
    getMessages.mockResolvedValue([{ ...HI, inboundIds: ["i1"], turn: "t-1" }]);
    await receive(CHANGED);
    await expect.poll(isRunning).toBe(false);
  });

  it("stops running once history has the streamed turn settled, though its end never came", async () => {
    const { receive, isRunning } = await openChat();
    await receive(start("t-1"));
    await receive(delta("rest"));
    expect(isRunning()).toBe(true);
    getMessages.mockResolvedValue([{ ...HI, turn: "t-1" }, reply("m-2", "t-1", "rest")]);
    await receive(CHANGED);
    await expect.poll(isRunning).toBe(false);
  });

  it("keeps the part the tab saw until the stored reply takes its place", async () => {
    const { receive, texts } = await openChat();
    await receive(READY);
    await receive(start("t-1"));
    await receive(delta("rest"));
    await receive(TURN_END);
    await receive(READY);
    await expect.poll(() => getMessages.mock.calls.length).toBe(3);
    await expect.poll(texts).toEqual(["hi", "rest"]);
    getMessages.mockResolvedValue([HI, reply("m-2", "t-1", "all the rest")]);
    await receive(CHANGED);
    await expect.poll(texts).toEqual(["hi", "all the rest"]);
  });

  it("shows a reply once when a load that started before its end answers with it stored", async () => {
    const { receive, texts } = await openChat();
    await receive(start("t-1"));
    await receive(delta("whole"));
    const late = Promise.withResolvers<unknown[]>();
    getMessages.mockReturnValueOnce(late.promise);
    await receive(READY);
    await receive(TURN_END);
    late.resolve([HI, reply("m-2", "t-1", "whole")]);
    await expect.poll(texts).toEqual(["hi", "whole"]);
  });

  it("streams each step in a bubble of its own, as the stored rows then show it", async () => {
    const { receive, texts, isRunning } = await openChat();
    const event = (data: object): Frame => ({ data: JSON.stringify(data) });
    await receive(start("t-1"));
    await receive(delta("My notes."));
    await receive(event({ type: "tool_start", id: "c-1", name: "read", input: {} }));
    await receive(event({ type: "tool_result", name: "read", output: "none" }));
    await receive(delta("All done."));
    const shown = ["hi", "My notes.[tool-call]", "All done."];
    await expect.poll(texts).toEqual(shown);
    expect(isRunning()).toBe(true);
    await receive(TURN_END);
    getMessages.mockResolvedValue([
      HI,
      { ...reply("m-2", "t-1", "My notes."), toolUseIds: ["c-1"] },
      { ...reply("m-3", "t-1", "All done."), toolUseIds: [] },
    ]);
    await receive(CHANGED);
    await expect.poll(() => getMessages.mock.calls.length).toBe(2);
    await expect.poll(texts).toEqual(shown);
  });

  it("starts the next turn's reply apart from one whose end it missed", async () => {
    const { receive, texts } = await openChat();
    await receive(start("t-1"));
    await receive(delta("half"));
    getMessages.mockResolvedValue([HI, reply("m-2", "t-1", "half and half")]);
    await receive(READY);
    await receive(start("t-2"));
    await receive(delta("next"));
    await expect.poll(texts).toEqual(["hi", "half and half", "next"]);
  });

  it("notes a turn that failed after some text, and one that failed before any", async () => {
    const { receive, texts, isRunning } = await openChat();
    const abort = { event: "turn-abort", data: JSON.stringify({ message: "It broke." }) };
    await receive(start("t-1"));
    await receive(delta("half"));
    await receive(abort);
    expect(isRunning()).toBe(false);
    await receive(start("t-2"));
    await receive(abort);
    await receive(CHANGED);
    await expect.poll(texts).toEqual(["hi", "half\n\n⚠️ It broke.", "⚠️ It broke."]);
  });

  it("notes a turn that stopped at its tools apart from the step before", async () => {
    const { receive, texts } = await openChat();
    await receive(start("t-1"));
    await receive(delta("My notes."));
    await receive({
      data: JSON.stringify({ type: "tool_start", id: "c-1", name: "read", input: {} }),
    });
    await receive({ event: "turn-abort", data: JSON.stringify({ message: "It broke." }) });
    await expect.poll(texts).toEqual(["hi", "My notes.[tool-call]", "⚠️ It broke."]);
  });

  it("reads history again when a load fails", async () => {
    const { receive, texts } = await openChat();
    await expect.poll(texts).toEqual(["hi"]);
    getMessages.mockRejectedValueOnce(new Error("offline"));
    getMessages.mockResolvedValue([HI, reply("m-2", "t-1", "answer")]);
    await receive(CHANGED);
    await expect.poll(texts, { timeout: 3_000 }).toEqual(["hi", "answer"]);
  });

  it("keeps the chat when every try of a load fails, and reads again when told to", async () => {
    const { receive, texts } = await openChat();
    await expect.poll(texts).toEqual(["hi"]);
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    getMessages.mockClear();
    getMessages.mockRejectedValue(new Error("offline"));
    await receive(CHANGED);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(getMessages).toHaveBeenCalledTimes(3);
    expect(texts()).toEqual(["hi"]);
    vi.useRealTimers();
    getMessages.mockResolvedValue([HI, reply("m-2", "t-1", "answer")]);
    await receive(CHANGED);
    await expect.poll(texts).toEqual(["hi", "answer"]);
  });

  it("keeps a message no turn has taken, and not one the stored turn did", async () => {
    const { receive, send, texts } = await openChat();
    await expect.poll(texts).toEqual(["hi"]);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    onTestFinished(() => void vi.unstubAllGlobals());
    fetch.mockResolvedValueOnce(Response.json({ inboundId: "i-1" }, { status: 202 }));
    await send("book a flight");
    await receive(TURN_END);
    fetch.mockResolvedValueOnce(Response.json({ inboundId: "i-2" }, { status: 202 }));
    await send("book");
    getMessages.mockResolvedValue([
      HI,
      { ...row("m-2", "user", "book a flight"), inboundIds: ["i-1"] },
      reply("m-3", "t-1", "answer"),
    ]);
    await receive(CHANGED);
    // The last is assistant-ui's own placeholder for the answer it waits for.
    await expect.poll(texts).toEqual(["hi", "book a flight", "answer", "book", ""]);
  });
});
