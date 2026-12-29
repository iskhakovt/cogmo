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

const turn = (id: string, text: string) => ({ id, role: "user", text, attachments: [] });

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
const reply = (id: string, text: string) => ({ ...turn(id, text), role: "assistant" });
const result = { ...reply("r-1", "EUR 1.09"), skillResult: true };

describe("useChat and a scheduled skill's result", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    createEventSource.mockReturnValue({ close: vi.fn() });
    getMessages.mockResolvedValue([turn("m-1", "hi")]);
  });

  it("shows one that arrives for the open conversation, beside the live turn", async () => {
    const { onMoved, receive, ids, texts } = await openChat();
    await expect.poll(ids).toEqual(["m-1"]);
    await receive({
      data: JSON.stringify({ type: "tool_start", id: "t-1", name: "search", input: {} }),
    });
    await receive(TURN_END);
    getMessages.mockResolvedValue([turn("m-1", "hi"), result]);
    await receive({ event: "skill-result", data: "c-1" });
    await expect.poll(texts).toEqual(["hi", "[tool-call]", "EUR 1.09"]);
    expect(onMoved).not.toHaveBeenCalled();
  });

  it("goes to the conversation the tab was moved to, showing nothing in this one", async () => {
    const { onMoved, receive, ids } = await openChat();
    await expect.poll(ids).toEqual(["m-1"]);
    await receive({ event: "moved", data: "c-2" });
    expect(onMoved).toHaveBeenCalledExactlyOnceWith("c-2");
    expect(ids()).toEqual(["m-1"]);
  });

  it("finds one placed before the stream opened", async () => {
    const { receive, ids } = await openChat();
    await expect.poll(ids).toEqual(["m-1"]);
    getMessages.mockResolvedValue([turn("m-1", "hi"), turn("r-1", "EUR 1.09")]);
    await receive(ready(false));
    await expect.poll(ids).toEqual(["m-1", "r-1"]);
  });

  it("finds one placed between the opening loads, though a turn starts and the first answers last", async () => {
    const first = Promise.withResolvers<unknown[]>();
    getMessages.mockReturnValueOnce(first.promise);
    getMessages.mockResolvedValue([
      turn("m-1", "hi"),
      { ...turn("r-1", "EUR 1.09"), role: "assistant", skillResult: true },
    ]);
    const { receive, texts } = await openChat();
    await receive(ready(false));
    await receive(delta("hello"));
    first.resolve([turn("m-1", "hi")]);
    await expect.poll(texts).toEqual(["hi", "EUR 1.09", "hello"]);
  });

  it("finds one placed while the stream was down, after a turn", async () => {
    const { receive, ids } = await openChat();
    await expect.poll(ids).toEqual(["m-1"]);
    await receive({ data: JSON.stringify({ type: "text_delta", text: "hello" }) });
    await receive({ event: "turn-end", data: "{}" });
    await expect.poll(ids).toHaveLength(2);
    getMessages.mockResolvedValue([
      turn("m-1", "hi"),
      turn("m-2", "hello"),
      { ...turn("r-1", "EUR 1.09"), role: "assistant", skillResult: true },
    ]);
    await receive(ready(false));
    await expect.poll(() => ids().at(-1)).toBe("r-1");
    // The turn is on screen under its local id, and isn't repeated.
    expect(ids()).toHaveLength(3);
  });
});

describe("useChat and a reply the tab was away for", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    createEventSource.mockReturnValue({ close: vi.fn() });
    getMessages.mockResolvedValue([turn("m-1", "hi")]);
  });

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
    await receive(delta("rest"));
    expect(isRunning()).toBe(true);
  });

  it("keeps the earlier history beside the part it sees, then shows the stored reply in its place", async () => {
    const { receive, texts } = await openChat();
    await receive(ready(true));
    await receive(delta("rest"));
    await expect.poll(texts).toEqual(["hi", "rest"]);
    await receive(TURN_END);
    getMessages.mockResolvedValue([turn("m-1", "hi"), reply("m-2", "all the rest")]);
    await receive({ event: "reply-stored", data: "c-1" });
    await expect.poll(texts).toEqual(["hi", "all the rest"]);
  });

  it("drops a turn that ended while the stream was down, once history has it", async () => {
    const { receive, texts, isRunning } = await openChat();
    await receive(ready(false));
    await receive(delta("half"));
    await expect.poll(texts).toEqual(["hi", "half"]);
    getMessages.mockResolvedValue([turn("m-1", "hi"), reply("m-2", "half and half")]);
    await receive(ready(false));
    await expect.poll(texts).toEqual(["hi", "half and half"]);
    expect(isRunning()).toBe(false);
  });

  it("keeps a message no turn has taken, and not one the stored turn did", async () => {
    const { receive, send, texts } = await openChat();
    await expect.poll(texts).toEqual(["hi"]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 202 })));
    onTestFinished(() => void vi.unstubAllGlobals());
    await send("first");
    await receive(TURN_END);
    await send("second");
    getMessages.mockResolvedValue([
      turn("m-1", "hi"),
      turn("m-2", "first"),
      reply("m-3", "answer"),
    ]);
    await receive({ event: "reply-stored", data: "c-1" });
    // The last is assistant-ui's own placeholder for the answer it waits for.
    await expect.poll(texts).toEqual(["hi", "first", "answer", "second", ""]);
  });
});
