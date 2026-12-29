import { beforeEach, describe, expect, it, vi } from "vitest";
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
  return { onMoved, receive, ids };
}

const frame = (conversationId: string): Frame => ({
  event: "skill-result",
  data: JSON.stringify({ id: "r-1", conversationId, text: "EUR 1.09" }),
});

describe("useChat and a scheduled skill's result", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    createEventSource.mockReturnValue({ close: vi.fn() });
    getMessages.mockResolvedValue([turn("m-1", "hi")]);
  });

  it("shows one that arrives for the open conversation", async () => {
    const { onMoved, receive, ids } = await openChat();
    await expect.poll(ids).toEqual(["m-1"]);
    await receive(frame("c-1"));
    await expect.poll(ids).toEqual(["m-1", "r-1"]);
    expect(onMoved).not.toHaveBeenCalled();
  });

  it("goes to the conversation the tab was moved to, showing nothing in this one", async () => {
    const { onMoved, receive, ids } = await openChat();
    await expect.poll(ids).toEqual(["m-1"]);
    await receive(frame("c-2"));
    expect(onMoved).toHaveBeenCalledExactlyOnceWith("c-2");
    expect(ids()).toEqual(["m-1"]);
  });

  it("finds one placed before the stream opened", async () => {
    const { receive, ids } = await openChat();
    await expect.poll(ids).toEqual(["m-1"]);
    getMessages.mockResolvedValue([turn("m-1", "hi"), turn("r-1", "EUR 1.09")]);
    await receive({ event: "ready", data: "{}" });
    await expect.poll(ids).toEqual(["m-1", "r-1"]);
  });

  it("finds one placed between the opening loads, though a turn starts and the first answers last", async () => {
    const first = Promise.withResolvers<unknown[]>();
    getMessages.mockReturnValueOnce(first.promise);
    getMessages.mockResolvedValue([
      turn("m-1", "hi"),
      { ...turn("r-1", "EUR 1.09"), role: "assistant", skillResult: true },
    ]);
    const { receive, ids } = await openChat();
    await receive({ data: JSON.stringify({ type: "text_delta", text: "hello" }) });
    await receive({ event: "ready", data: "{}" });
    first.resolve([turn("m-1", "hi")]);
    await expect.poll(() => ids().at(-1)).toBe("r-1");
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
    await receive({ event: "ready", data: "{}" });
    await expect.poll(() => ids().at(-1)).toBe("r-1");
    // The turn is on screen under its local id, and isn't repeated.
    expect(ids()).toHaveLength(3);
  });
});
