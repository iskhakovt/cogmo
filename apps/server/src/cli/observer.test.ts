import { describe, expect, it, vi } from "vitest";
import type { AgentStore } from "../agent/store/index.js";
import { captureIo, fakeRunInTx, mockAgentStore } from "../test/factories.js";
import { type ObserverCliDeps, observerCli } from "./observer.js";
import { runCli } from "./run.js";

const NOW = new Date("2026-05-05T12:00:00Z");

const BACKLOG = [
  {
    conversationId: "conv-1",
    userId: "user-1",
    corrections: 200,
    memories: 210,
    held: 0,
    heldExtracted: 0,
  },
  {
    conversationId: "conv-2",
    userId: "user-1",
    corrections: 0,
    memories: 2,
    held: 0,
    heldExtracted: 0,
  },
];

async function run(
  argv: string[],
  opts: { unread?: ReadonlyArray<(typeof BACKLOG)[number]>; used?: number } = {},
) {
  const publish = vi.fn<ObserverCliDeps["publish"]>(async () => {});
  const store = mockAgentStore({
    listUnreadTurnCounts: vi.fn().mockResolvedValue(opts.unread ?? BACKLOG),
    listFireCalls: vi.fn<AgentStore["listFireCalls"]>(async () => [
      { createdAt: NOW, modelCalls: opts.used ?? 0 },
    ]),
  });
  const { io, out } = captureIo();
  const deps: ObserverCliDeps = {
    runInTx: fakeRunInTx,
    store,
    clock: () => NOW,
    requestId: "request-1",
    publish,
  };
  const code = await runCli(
    observerCli(io, async () => deps),
    argv,
    io,
  );
  return { code, out, publish };
}

describe("cogmo observer backlog", () => {
  it("lists each conversation's unread turns and sends nothing", async () => {
    const { code, out, publish } = await run(["backlog"]);

    expect(code).toBe(0);
    expect(out).toEqual([
      "conversation\tfor corrections\tfor memories",
      "conv-1\t200\t210",
      "conv-2\t0\t2",
      "2 conversation(s) with unread turns: about 412 model call(s).",
      "Pass --send to read 1 of them now, which the daily budget has room for.",
    ]);
    expect(publish).not.toHaveBeenCalled();
  });

  it("sends the conversations the daily budget has room for, and says how many wait", async () => {
    const { code, out, publish } = await run(["backlog", "--send"]);

    expect(code).toBe(0);
    expect(publish).toHaveBeenCalledOnce();
    expect(publish.mock.calls[0]?.[0].map((e) => e.data)).toMatchObject([
      { conversationId: "conv-1", chain: 0 },
    ]);
    expect(out.slice(-2)).toEqual([
      "Sent 1 conversation(s) to the Observer: about 410 model call(s).",
      "1 conversation(s) are past the daily budget: run this again in a day.",
    ]);
  });

  it("sends nothing on a spent budget", async () => {
    const { code, out, publish } = await run(["backlog", "--send"], { used: 400 });

    expect(code).toBe(0);
    expect(publish).not.toHaveBeenCalled();
    expect(out.at(-1)).toBe(
      "2 conversation(s) are past the daily budget: run this again in a day.",
    );
    expect((await run(["backlog"], { used: 400 })).out.at(-1)).toBe(
      "The daily budget is spent: run this again later.",
    );
  });

  it("says when there is nothing to read", async () => {
    const { out, publish } = await run(["backlog", "--send"], { unread: [] });

    expect(out).toEqual(["No conversation has unread turns."]);
    expect(publish).not.toHaveBeenCalled();
  });
});
