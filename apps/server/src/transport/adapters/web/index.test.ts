import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transport } from "../../transport.js";
import { WebUiAdapter } from "./index.js";
import type { SseFrame } from "./stream-registry.js";
import { WebStreamRegistry } from "./stream-registry.js";

function setup() {
  const registry = new WebStreamRegistry();
  const resolveSession = vi.fn<Transport["resolveSession"]>().mockResolvedValue(null);
  const adapter = new WebUiAdapter(registry, resolveSession);
  /** Connect a tab and return the list its frames land in. */
  const connect = (address: string): SseFrame[] => {
    const frames: SseFrame[] = [];
    registry.register(address, "c-1", {
      send: (f) => {
        frames.push(f);
        return true;
      },
    });
    return frames;
  };
  /**
   * Register a connection whose socket is already gone — the window between
   * a destroyed response and the route's async `close` deregistration.
   */
  const connectDead = (address: string): void => {
    registry.register(address, "c-1", { send: () => false });
  };
  return { registry, adapter, resolveSession, connect, connectDead };
}

describe("WebUiAdapter", () => {
  it("pushes stream events as default SSE frames to the tab's connection", async () => {
    const { adapter, connect } = setup();
    const frames = connect("tab-1");
    const handle = await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    await handle.push({ type: "text_delta", text: "hi" });
    await handle.push({ type: "status", message: "thinking" });
    expect(frames).toEqual([
      { event: "turn-start", data: "run-1" },
      { data: JSON.stringify({ type: "text_delta", text: "hi" }) },
      { data: JSON.stringify({ type: "status", message: "thinking" }) },
    ]);
  });

  it("sends the tab nothing when quieted and streams on over the same handle", async () => {
    const { adapter, connect } = setup();
    const frames = connect("tab-1");
    const handle = await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    handle.setQuiet(true);
    expect(frames).toEqual([]);
    expect(await adapter.openStream("tab-1", "run-1", undefined, "c-1")).toBe(handle);
    await handle.push({ type: "text_delta", text: "hi" });
    expect(frames).toEqual([
      { event: "turn-start", data: "run-1" },
      { data: JSON.stringify({ type: "text_delta", text: "hi" }) },
    ]);
  });

  it("emits named lifecycle frames on finish and abort", async () => {
    const { adapter, connect } = setup();
    const frames = connect("tab-1");
    const streamed = await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    await streamed.push({ type: "text_delta", text: "hi" });
    await streamed.finish();
    await (await adapter.openStream("tab-1", "run-2", undefined, "c-1")).abort("boom");
    expect(frames).toEqual([
      { event: "turn-start", data: "run-1" },
      { data: JSON.stringify({ type: "text_delta", text: "hi" }) },
      { event: "turn-end", data: "{}" },
      { event: "turn-start", data: "run-2" },
      { event: "turn-abort", data: JSON.stringify({ message: "boom" }) },
    ]);
  });

  it("emits turn-end exactly once per run per tab across repeated finishes", async () => {
    // A retried close opens a fresh handle under the finished run's key and
    // finishes it again; a second turn-end frame would reset the tab's
    // running indicator for the NEXT queued turn. The first finish per
    // (runId, tab) closes the turn; the rest are silent. Abort stays
    // unconditional (a failure must always reset the tab's UI).
    const { adapter, connect } = setup();
    const frames = connect("tab-1");

    const live = await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    await live.push({ type: "text_delta", text: "hello" });
    await live.finish();

    // Repeated finishes: fresh handles, no pushes.
    await (await adapter.openStream("tab-1", "run-1", undefined, "c-1")).finish();
    await (await adapter.openStream("tab-1", "run-1", undefined, "c-1")).finish();

    const turnEnds = frames.filter((f) => f.event === "turn-end");
    expect(turnEnds).toHaveLength(1);

    // An abort on an un-pushed handle still fires.
    await (await adapter.openStream("tab-1", "run-1", undefined, "c-1")).abort("boom");
    expect(frames.at(-1)).toEqual({
      event: "turn-abort",
      data: JSON.stringify({ message: "boom" }),
    });
  });

  it("retries turn-end on later finishes when the tab was disconnected for the first", async () => {
    // The dedup key is recorded only after a DELIVERED send. A tab that is
    // away when the real finish fires must not lose its lifecycle frame
    // forever: each later finish retries it until a live connection takes the
    // frame, after which further finishes are suppressed as usual.
    const { adapter, connect } = setup();

    // First finish: nobody connected — nothing delivered, nothing recorded.
    await (await adapter.openStream("tab-1", "run-1", undefined, "c-1")).finish();

    // Tab reconnects during the run's trailing boundaries.
    const frames = connect("tab-1");
    await (await adapter.openStream("tab-1", "run-1", undefined, "c-1")).finish();
    expect(frames).toEqual([{ event: "turn-end", data: "{}" }]);

    // Delivered once — the next phantom finish is suppressed.
    await (await adapter.openStream("tab-1", "run-1", undefined, "c-1")).finish();
    expect(frames).toHaveLength(1);
  });

  it("retries turn-end when the registered connection's socket is already gone", async () => {
    // A destroyed response stays registered until its async `close` handler
    // runs, so "someone is registered" does not mean "the frame landed".
    // The dedup key must follow the actual write, or a tab that reconnects
    // during the run's trailing boundaries never gets its lifecycle frame.
    const { adapter, connect, connectDead } = setup();
    connectDead("tab-1");

    await (await adapter.openStream("tab-1", "run-1", undefined, "c-1")).finish();

    // The tab reconnects (its dead connection is replaced) — a later
    // boundary finish must still deliver.
    const frames = connect("tab-1");
    await (await adapter.openStream("tab-1", "run-1", undefined, "c-1")).finish();
    expect(frames).toEqual([{ event: "turn-end", data: "{}" }]);

    await (await adapter.openStream("tab-1", "run-1", undefined, "c-1")).finish();
    expect(frames).toHaveLength(1);
  });

  it("emits turn-end for a run whose handle streamed nothing", async () => {
    // The first-finish gate keys on the run, not on whether this handle
    // pushed: a turn that legitimately delivered no stream events (or a
    // cross-process retry whose pushes all replayed from the step cache)
    // still needs its lifecycle frame, or the tab's running indicator
    // stays stuck.
    const { adapter, connect } = setup();
    const frames = connect("tab-1");

    await (await adapter.openStream("tab-1", "run-1", undefined, "c-1")).finish();

    expect(frames).toEqual([{ event: "turn-end", data: "{}" }]);

    // A different run on the same tab gets its own frame.
    await (await adapter.openStream("tab-1", "run-2", undefined, "c-1")).finish();
    expect(frames.filter((f) => f.event === "turn-end")).toHaveLength(2);
  });

  it("dedups by (runId, address) — a retry reopen returns the same handle", async () => {
    const { adapter } = setup();
    const first = await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    const again = await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    expect(again).toBe(first);
  });

  it("gives distinct handles to different tabs on the same run", async () => {
    const { adapter } = setup();
    const a = await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    const b = await adapter.openStream("tab-2", "run-1", undefined, "c-1");
    expect(b).not.toBe(a);
  });

  it("releases the dedup slot on finish so a later reopen is fresh", async () => {
    const { adapter } = setup();
    const first = await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    await first.finish();
    const reopened = await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    expect(reopened).not.toBe(first);
  });

  it("fails its finish when a content frame reached no connection, after the turn-end frame", async () => {
    // The push stays ok (SSE is best effort); the finish tells the router the
    // tab didn't see the reply as it streamed.
    const { adapter, connect } = setup();
    const handle = await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    expect(await handle.push({ type: "text_delta", text: "missed" })).toEqual(ok(undefined));
    const frames = connect("tab-1");
    await handle.push({ type: "text_delta", text: " seen" });

    expect(await handle.finish()).toEqual(err(expect.stringContaining("no connection")));
    expect(frames.at(-1)).toEqual({ event: "turn-end", data: "{}" });
  });

  it("finishes ok when only frames that aren't content went unreceived", async () => {
    const { adapter, connect } = setup();
    const handle = await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    await handle.push({ type: "status", message: "thinking" });
    await handle.push({ type: "text_delta", text: "" });
    connect("tab-1");
    await handle.push({ type: "text_delta", text: "hi" });

    expect(await handle.finish()).toEqual(ok(undefined));
  });

  it("fails its finish for a tool result whose tool start the tab never received", async () => {
    // A tab that joins mid-call can't pair the result with a tool, so it shows nothing of it.
    const { adapter, connect } = setup();
    const handle = await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    await handle.push({ type: "tool_start", id: "t1", name: "generate_image", input: {} });
    connect("tab-1");
    await handle.push({ type: "tool_result", name: "generate_image", output: "{}" });

    expect(await handle.finish()).toEqual(err(expect.stringContaining("no connection")));
  });

  it("finishes ok for a tool result whose tool start the tab received", async () => {
    const { adapter, connect } = setup();
    connect("tab-1");
    const handle = await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    await handle.push({ type: "tool_start", id: "t1", name: "generate_image", input: {} });
    await handle.push({ type: "tool_result", name: "generate_image", output: "{}" });

    expect(await handle.finish()).toEqual(ok(undefined));
  });

  it("drops frames when the tab has no live connection", async () => {
    const { adapter } = setup(); // no connect()
    const handle = await adapter.openStream("ghost", "run-1", undefined, "c-1");
    await expect(handle.push({ type: "text_delta", text: "x" })).resolves.toEqual(ok(undefined));
  });
});

describe("WebUiAdapter and a tab whose stream changes mid-reply", () => {
  it("names the turn to each stream before anything of it", async () => {
    const { adapter, connect } = setup();
    const first = connect("tab-1");
    const handle = await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    await handle.push({ type: "text_delta", text: "a" });
    await handle.push({ type: "text_delta", text: "b" });
    const second = connect("tab-1");
    await handle.push({ type: "text_delta", text: "c" });
    await handle.abort("boom");

    const names = (frames: SseFrame[]) => frames.map(({ event }) => event ?? "message");
    expect(names(first)).toEqual(["turn-start", "message", "message"]);
    expect(names(second)).toEqual(["turn-start", "message", "turn-abort"]);
    expect(second[0]?.data).toBe("run-1");
  });

  it("opens the stream though the session read for a move fails", async () => {
    const { registry, adapter, resolveSession } = setup();
    const send = vi.fn().mockReturnValue(true);
    registry.register("tab-1", "c-2", { send });
    resolveSession.mockRejectedValue(new Error("connection lost"));
    await adapter.openStream("tab-1", "run-1", undefined, "c-1");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("WebUiAdapter told of a stored reply", () => {
  it("tells each tab on the conversation, and none on another", () => {
    const { registry, adapter, connect } = setup();
    const tabs = [connect("tab-1"), connect("tab-2")];
    const send = vi.fn().mockReturnValue(true);
    registry.register("tab-3", "c-2", { send });

    adapter.historyChanged("c-1");

    expect(tabs).toEqual([
      [{ event: "history-changed", data: "c-1" }],
      [{ event: "history-changed", data: "c-1" }],
    ]);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("WebUiAdapter posting a scheduled skill's result", () => {
  const post = {
    kind: "post_skill_result",
    platformAddress: "tab-1",
    messageId: "r-1",
    conversationId: "c-1",
    text: "EUR 1.09",
  } as const;
  const posted = { kind: "performed", action: "post_skill_result", outcome: "posted" };

  it("tells an open tab to read it in history, outside any turn", async () => {
    const { adapter, connect } = setup();
    const frames = connect("tab-1");
    expect(await adapter.act(post)).toEqual(posted);
    expect(frames).toEqual([{ event: "history-changed", data: "c-1" }]);
  });

  it("counts a closed tab as posted, since history lists the result", async () => {
    expect(await setup().adapter.act(post)).toEqual(posted);
  });
});

describe("WebUiAdapter asked to post a question", () => {
  const ask = (listedIn: string | null) =>
    ({
      kind: "post_question",
      platformAddress: "tab-1",
      listedIn,
      question: { text: "Go?", buttons: [{ label: "Approve", code: "pipe3:run-1" }] },
    }) as const;
  const posted = { kind: "performed", action: "post_question", outcome: "posted" };

  it("counts one its conversation's page lists as posted, with no tab open", async () => {
    expect(await setup().adapter.act(ask("c-1"))).toEqual(posted);
  });

  it("tells an open tab to read what waits", async () => {
    const { adapter, connect } = setup();
    const frames = connect("tab-1");
    expect(await adapter.act(ask("c-1"))).toEqual(posted);
    expect(frames).toEqual([{ event: "history-changed", data: "c-1" }]);
  });

  it("takes a tab that a system move brought to the conversation there", async () => {
    const { registry, adapter, resolveSession } = setup();
    const send = vi.fn().mockReturnValue(true);
    registry.register("tab-1", "c-2", { send });
    resolveSession.mockResolvedValue(
      mock<NonNullable<Awaited<ReturnType<Transport["resolveSession"]>>>>({
        conversationId: "c-1",
      }),
    );

    expect(await adapter.act(ask("c-1"))).toEqual(posted);
    expect(send).toHaveBeenCalledExactlyOnceWith({ event: "moved", data: "c-1" });
  });

  it("can't show one that no page lists", async () => {
    expect(await setup().adapter.act(ask(null))).toEqual({ kind: "unsupported" });
  });
});
