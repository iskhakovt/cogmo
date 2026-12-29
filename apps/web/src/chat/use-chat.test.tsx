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
  const { result, act } = await renderHook(() => useChat("c-1", "tab-1", onMoved));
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
  return { onMoved, receive, ids, texts, isRunning, send };
}

const ready = (running: boolean): Frame => ({
  event: "ready",
  data: JSON.stringify({ conversationId: "c-1", running }),
});
const delta = (text: string): Frame => ({ data: JSON.stringify({ type: "text_delta", text }) });
const TURN_END: Frame = { event: "turn-end", data: "{}" };
const start = (turn: string): Frame => ({ event: "turn-start", data: turn });
const STORED: Frame = { event: "reply-stored", data: "c-1" };
const HI = row("m-1", "user", "hi");
const result = { ...row("r-1", "assistant", "EUR 1.09"), skillResult: true };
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
    await receive({ event: "skill-result", data: "c-1" });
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
    await receive(ready(false));
    first.resolve([HI]);
    await expect.poll(ids).toEqual(["m-1", "r-1"]);
  });
});

describe("useChat and a reply", () => {
  it("shows the turn running from the stream's opening to its end", async () => {
    const { receive, isRunning } = await openChat();
    await receive(ready(true));
    expect(isRunning()).toBe(true);
    await receive(TURN_END);
    expect(isRunning()).toBe(false);
  });

  it("shows the turn running from its next event, when the stream's opening knew of none", async () => {
    const { receive, isRunning } = await openChat();
    await receive(ready(false));
    expect(isRunning()).toBe(false);
    await receive(start("t-1"));
    await receive(delta("rest"));
    expect(isRunning()).toBe(true);
  });

  it("keeps the part the tab saw until the stored reply takes its place", async () => {
    const { receive, texts } = await openChat();
    await receive(ready(true));
    await receive(start("t-1"));
    await receive(delta("rest"));
    await receive(TURN_END);
    await receive(ready(false));
    await expect.poll(() => getMessages.mock.calls.length).toBe(3);
    await expect.poll(texts).toEqual(["hi", "rest"]);
    getMessages.mockResolvedValue([HI, reply("m-2", "t-1", "all the rest")]);
    await receive(STORED);
    await expect.poll(texts).toEqual(["hi", "all the rest"]);
  });

  it("shows a reply once when a load that started before its end answers with it stored", async () => {
    const { receive, texts } = await openChat();
    await receive(start("t-1"));
    await receive(delta("whole"));
    const late = Promise.withResolvers<unknown[]>();
    getMessages.mockReturnValueOnce(late.promise);
    await receive(ready(true));
    await receive(TURN_END);
    late.resolve([HI, reply("m-2", "t-1", "whole")]);
    await expect.poll(texts).toEqual(["hi", "whole"]);
  });

  it("starts the next turn's reply apart from one whose end it missed", async () => {
    const { receive, texts } = await openChat();
    await receive(start("t-1"));
    await receive(delta("half"));
    getMessages.mockResolvedValue([HI, reply("m-2", "t-1", "half and half")]);
    await receive(ready(true));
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
    await receive(STORED);
    await expect.poll(texts).toEqual(["hi", "half\n\n⚠️ It broke.", "⚠️ It broke."]);
  });

  it("reads history again when a load fails", async () => {
    const { receive, texts } = await openChat();
    await expect.poll(texts).toEqual(["hi"]);
    getMessages.mockRejectedValueOnce(new Error("offline"));
    getMessages.mockResolvedValue([HI, reply("m-2", "t-1", "answer")]);
    await receive(STORED);
    await expect.poll(texts, { timeout: 3_000 }).toEqual(["hi", "answer"]);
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
    await receive(STORED);
    // The last is assistant-ui's own placeholder for the answer it waits for.
    await expect.poll(texts).toEqual(["hi", "book a flight", "answer", "book", ""]);
  });
});
