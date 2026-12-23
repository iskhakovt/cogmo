import { err, ok, type Result } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import type { StreamEvent } from "../llm/types.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { mockStreamHandle, mockStreamingAdapter } from "../test/factories.js";
import type { RoutingContext } from "./delivery-router.js";
import {
  type ClosedIteration,
  type ClosedSessionStream,
  createFencedStreams,
  isStreamCovered,
} from "./fenced-streams.js";
import type { Session } from "./store/index.js";
import type { StreamHandle } from "./types.js";

/** A deadline no test call reaches. */
const LONG = 60_000;

function session(id: string, platformAddress: string): Session {
  return {
    id,
    channelId: "ch-stream",
    platformAddress,
    conversationId: "conv-1",
    status: "active",
    receive: "routed",
  };
}

const S1 = session("s1", "addr-s1");
const S2 = session("s2", "addr-s2");

function ctx(streamKey: string): RoutingContext {
  return {
    conversationId: "conv-1",
    streamKey,
    isPrivate: true,
    routing: { kind: "reply", inboundIds: ["inb-1"] },
  };
}

const RUN = ctx("run-1");

/**
 * Fenced streams over `sessions`, whose adapter keeps one handle per address
 * and key, as Telegram's and the web's do, until `replace` drops it.
 */
function fenced(sessions: ReadonlyArray<Session>, deadlineMs: number) {
  const handles = new Map<string, StreamHandle>();
  const opened: StreamHandle[] = [];
  const openStream = vi.fn(async (address: string, streamKey: string) => {
    const key = `${address}:${streamKey}`;
    const held = handles.get(key);
    if (held !== undefined) return held;
    const handle = mockStreamHandle({
      sentMedia: vi.fn().mockReturnValue([`generated/${address}.png`]),
    });
    handles.set(key, handle);
    opened.push(handle);
    return handle;
  });
  const resolveSessions = vi.fn().mockResolvedValue(sessions);
  const streams = createFencedStreams({
    adapters: new Map([["ch-stream", { adapter: mockStreamingAdapter({ openStream }) }]]),
    resolveSessions,
    callDeadlineMs: deadlineMs,
  });
  return {
    streams,
    openStream,
    resolveSessions,
    handle: (index: number) => expectDefined(opened[index], `handle ${index}`),
    replace: (address: string, streamKey: string, handle: StreamHandle) => {
      handles.set(`${address}:${streamKey}`, handle);
      opened.push(handle);
    },
  };
}

const text = (value: string): StreamEvent => ({ type: "text_delta", text: value });
const retract = (value: string, toolUseIds: ReadonlyArray<string>): StreamEvent => ({
  type: "retract",
  text: value,
  toolUseIds,
});
const card: StreamEvent = { type: "tool_start", id: "toolu_1", name: "web_search", input: {} };

/** The events `handle` was pushed, in order. */
function pushed(handle: StreamHandle): ReadonlyArray<StreamEvent> {
  return vi.mocked(handle.push).mock.calls.map(([event]) => event);
}

function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

describe("createFencedStreams", () => {
  describe("the lease fence", () => {
    it("passes the iteration's lease and drops a smaller lease's pushes", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const live = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 12 }));
      const late = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));

      expect((await late.push(text("late"))).isOk()).toBe(true);
      await live.push(text("live"));

      expect(pushed(handle(0))).toEqual([text("live")]);
    });

    it("takes back a smaller lease's pushes ahead of the larger lease's", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const first = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await first.push(text("Hel"));
      await first.push(card);
      const retry = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 12 }));
      await first.push(text("lo"));
      await retry.push(text("Hi"));

      expect(pushed(handle(0))).toEqual([
        text("Hel"),
        card,
        retract("Hel", ["toolu_1"]),
        text("Hi"),
      ]);
    });

    it("accepts nothing more for a sealed iteration, while appends still pass", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const stale = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      const iteration = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 12 }));
      await iteration.push(text("a"));

      expect(await stale.seal()).toEqual({ kind: "stale", lease: 12 });
      expect(await iteration.seal()).toEqual({ kind: "sealed" });
      await iteration.push(text("b"));
      const append = expectOk(await streams.prepareAppend(RUN));
      await append.push(text("card"));

      expect(pushed(handle(0))).toEqual([text("a"), text("card")]);
    });

    it("takes back only what the handle took when a lease enqueues while the take-back before it is outstanding", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const at11 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await at11.push(text("a"));
      const gate = Promise.withResolvers<Result<void, string>>();
      vi.mocked(handle(0).push).mockImplementationOnce(() => gate.promise);

      const preparing12 = streams.prepareIteration(RUN, { iteration: 1, lease: 12 });
      await vi.waitFor(() => expect(handle(0).push).toHaveBeenCalledTimes(2));
      const preparing13 = streams.prepareIteration(RUN, { iteration: 1, lease: 13 });
      // Long enough for lease 13's prepare to run, were it not queued behind lease 12's.
      await new Promise((r) => setTimeout(r, 10));
      gate.resolve(ok(undefined));
      const at12 = expectOk(await preparing12);
      const at13 = expectOk(await preparing13);
      await at12.push(text("late"));
      await at13.push(text("c"));

      expect(pushed(handle(0))).toEqual([text("a"), retract("a", []), text("c")]);
    });

    it("keeps each session's take-back to what it received when one session's take-back fails", async () => {
      const { streams, handle } = fenced([S1, S2], LONG);
      const at11 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await at11.push(text("a"));
      // s1's take-backs fail; its other pushes go through.
      vi.mocked(handle(0).push).mockImplementation(async (event) =>
        event.type === "retract" ? err("chat not found") : ok(undefined),
      );
      const at12 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 12 }));
      await at12.push(text("b"));
      const at13 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 13 }));
      await at13.push(text("c"));

      expect(pushed(handle(1))).toEqual([
        text("a"),
        retract("a", []),
        text("b"),
        retract("b", []),
        text("c"),
      ]);
      expect(pushed(handle(0))).toEqual([
        text("a"),
        retract("a", []),
        retract("a", []),
        retract("a", []),
        retract("a", []),
      ]);
    });

    it("sends no take-back to a session that joins at the larger lease", async () => {
      const { streams, handle, resolveSessions } = fenced([S1], LONG);
      const at11 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await at11.push(text("a"));
      resolveSessions.mockResolvedValue([S1, S2]);
      const at12 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 12 }));
      await at12.push(text("b"));

      expect(pushed(handle(0))).toEqual([text("a"), retract("a", []), text("b")]);
      expect(pushed(handle(1))).toEqual([text("b")]);
    });

    it("takes back a smaller lease's text and tool card when the larger lease seals without pushing", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const at11 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await at11.push(text("a"));
      await at11.push(card);
      const at12 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 12 }));

      expect(await at12.seal()).toEqual({ kind: "sealed" });
      expect(pushed(handle(0)).at(-1)).toEqual(retract("a", ["toolu_1"]));
    });

    it("leaves the smaller lease's stream intact when the larger lease's prepare throws", async () => {
      const { streams, handle, resolveSessions } = fenced([S1], LONG);
      const at11 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await at11.push(text("a"));
      resolveSessions.mockRejectedValueOnce(new Error("db down"));

      await expect(streams.prepareIteration(RUN, { iteration: 1, lease: 12 })).rejects.toThrow(
        "db down",
      );
      await at11.push(text("b"));

      expect(pushed(handle(0))).toEqual([text("a"), text("b")]);
    });

    it("returns a fenced push's delivery failure", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const iteration = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      vi.mocked(handle(0).push).mockResolvedValue(err("chat not found"));

      expect(await iteration.push(text("a"))).toEqual(
        err({ failures: [{ sessionId: "s1", reason: "chat not found" }] }),
      );
    });

    it("reads a session uncovered when the close comes after a take-back and before the seal", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const at11 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await at11.push(text("a"));
      expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 12 }));

      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(pushed(handle(0))).toEqual([text("a"), retract("a", [])]);
      expect(closed.sessions.map((s) => isStreamCovered(s, closed))).toEqual([false]);
    });

    it("reads a session a second prepare linked after its lease pushed uncovered", async () => {
      const { streams, resolveSessions } = fenced([S1], LONG);
      const first = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await first.push(text("a"));
      resolveSessions.mockResolvedValue([S1, S2]);
      const again = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await again.push(text("b"));
      await again.seal();

      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(
        closed.sessions.map((s) => [
          s.sessionId,
          s.iterations[0]?.complete,
          isStreamCovered(s, closed),
        ]),
      ).toEqual([
        ["s1", true, true],
        ["s2", false, false],
      ]);
    });

    it("reads a session a second prepare of its lease left out uncovered", async () => {
      const { streams, resolveSessions } = fenced([S1, S2], LONG);
      const first = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await first.push(text("first"));
      resolveSessions.mockResolvedValue([S1]);
      const again = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await again.push(text("second"));
      await again.seal();

      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(
        closed.sessions.map((s) => [
          s.sessionId,
          s.iterations[0]?.complete,
          isStreamCovered(s, closed),
        ]),
      ).toEqual([
        ["s1", true, true],
        ["s2", false, false],
      ]);
    });
  });

  describe("a seal once the key is closing", () => {
    it("sends and records nothing for a seal after the close", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const at11 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await at11.push(text("a"));
      vi.mocked(handle(0).push).mockResolvedValueOnce(err("timeout"));
      const at12 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 12 }));
      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(await at12.seal()).toEqual({ kind: "stream_closed" });
      expect(pushed(handle(0))).toEqual([text("a"), retract("a", [])]);
      expect(await streams.closeStream("run-1", { kind: "finish" })).toEqual(closed);
    });

    it("sends and records nothing for a seal queued before the close", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const at11 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await at11.push(text("a"));
      vi.mocked(handle(0).push).mockResolvedValueOnce(err("timeout"));
      const at12 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 12 }));

      const sealing = at12.seal();
      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(await sealing).toEqual({ kind: "stream_closed" });
      expect(closed.sealed).toEqual([]);
      expect(pushed(handle(0))).toEqual([text("a"), retract("a", [])]);
    });
  });

  describe("one handle under two sessions", () => {
    const tab = session("s1", "tab-1");
    const reconnected = session("s2", "tab-1");

    it("records, takes back and ends a handle a reconnected session shares once", async () => {
      const { streams, handle, openStream, resolveSessions } = fenced([tab], LONG);
      const at11 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await at11.push(text("a"));
      resolveSessions.mockResolvedValue([reconnected]);
      const at12 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 12 }));
      await at12.push(text("b"));
      await at12.seal();

      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(openStream).toHaveBeenCalledTimes(2);
      expect(pushed(handle(0))).toEqual([text("a"), retract("a", []), text("b")]);
      expect(handle(0).finish).toHaveBeenCalledTimes(1);
      expect(
        closed.sessions.map((s) => [s.sessionId, s.inherited, isStreamCovered(s, closed)]),
      ).toEqual([
        ["s1", false, false],
        ["s2", true, false],
      ]);
    });

    it("reports a failed push on a shared handle for every session linked to it", async () => {
      const { streams, handle } = fenced([tab, reconnected], LONG);
      const iteration = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      vi.mocked(handle(0).push).mockResolvedValue(err("chat not found"));

      expect(await iteration.push(text("a"))).toEqual(
        err({
          failures: [
            { sessionId: "s1", reason: "chat not found" },
            { sessionId: "s2", reason: "chat not found" },
          ],
        }),
      );
    });

    it("covers the session that held the handle from iteration 1, not the one that joined it", async () => {
      const { streams, handle, resolveSessions } = fenced([tab], LONG);
      const first = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await first.push(text("a"));
      await first.seal();
      resolveSessions.mockResolvedValue([reconnected]);
      const second = expectOk(await streams.prepareIteration(RUN, { iteration: 2, lease: 21 }));
      await second.push(text("b"));
      await second.seal();

      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(pushed(handle(0))).toEqual([text("a"), text("b")]);
      expect(handle(0).finish).toHaveBeenCalledTimes(1);
      expect(closed.sessions.map((s) => [s.sessionId, isStreamCovered(s, closed)])).toEqual([
        ["s1", true],
        ["s2", false],
      ]);
    });
  });

  describe("the close report", () => {
    it("reports sessions opened by iteration 1 through every sealed iteration", async () => {
      const { streams, handle } = fenced([S1, S2], LONG);
      const first = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await first.push(text("a"));
      await first.seal();
      const append = expectOk(await streams.prepareAppend(RUN));
      await append.push(card);
      const second = expectOk(await streams.prepareIteration(RUN, { iteration: 2, lease: 13 }));
      await second.push(text("b"));
      await second.seal();

      const closed = await streams.closeStream("run-1", { kind: "finish" });

      const iterations: ReadonlyArray<ClosedIteration> = [
        { iteration: 1, lease: 11, shows: true, complete: true, tookBack: false },
        { iteration: 2, lease: 13, shows: true, complete: true, tookBack: false },
      ];
      const stream = (sessionId: string, address: string): ClosedSessionStream => ({
        sessionId,
        openedAtIteration: 1,
        replaced: false,
        inherited: false,
        carried: true,
        closedCleanly: true,
        mediaSent: [`generated/${address}.png`],
        appendsTaken: 1,
        iterations,
      });
      expect(handle(0).finish).toHaveBeenCalledTimes(1);
      expect(handle(1).finish).toHaveBeenCalledTimes(1);
      expect(closed).toEqual({
        sessions: [stream("s1", "addr-s1"), stream("s2", "addr-s2")],
        sealed: [
          { iteration: 1, lease: 11 },
          { iteration: 2, lease: 13 },
        ],
        appends: 1,
      });
      expect(closed.sessions.every((s) => isStreamCovered(s, closed))).toBe(true);
    });

    it("reports the iteration that linked a session's handle, and none for an append's", async () => {
      const { streams, resolveSessions } = fenced([S1], LONG);
      resolveSessions.mockResolvedValueOnce([]);
      expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      expectOk(await streams.prepareIteration(RUN, { iteration: 2, lease: 21 }));
      resolveSessions.mockResolvedValueOnce([S2]);
      expectOk(await streams.prepareAppend(ctx("run-2")));

      const opened = await streams.closeStream("run-1", { kind: "finish" });
      const appended = await streams.closeStream("run-2", { kind: "finish" });

      expect(opened.sessions.map((s) => [s.sessionId, s.openedAtIteration])).toEqual([["s1", 2]]);
      expect(appended.sessions.map((s) => [s.sessionId, s.openedAtIteration])).toEqual([
        ["s2", null],
      ]);
    });

    it("takes back and ends a handle the session's later one replaced", async () => {
      const { streams, handle, replace } = fenced([S1], LONG);
      const first = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await first.push(text("a"));
      replace("addr-s1", "run-1", mockStreamHandle());
      const retry = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 12 }));
      await retry.push(text("a"));
      await retry.seal();

      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(pushed(handle(0))).toEqual([text("a"), retract("a", [])]);
      expect(handle(0).finish).toHaveBeenCalledTimes(1);
      expect(handle(1).finish).toHaveBeenCalledTimes(1);
      expect(closed.sessions).toEqual([
        expect.objectContaining({ sessionId: "s1", openedAtIteration: 1, replaced: true }),
      ]);
    });

    it("reports a session whose handle failed to close, and one that carried nothing", async () => {
      const { streams, handle } = fenced([S1, S2], LONG);
      const iteration = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await iteration.push({ type: "status", message: "thinking" });
      vi.mocked(handle(0).finish).mockResolvedValue(err("chat not found"));

      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(closed.sessions.map((s) => [s.sessionId, s.carried, s.closedCleanly])).toEqual([
        ["s1", false, false],
        ["s2", false, true],
      ]);
      expect(closed.sealed).toEqual([]);
    });

    it("reports a session absent from an iteration's routing without that iteration", async () => {
      const { streams, resolveSessions } = fenced([S1, S2], LONG);
      for (const iteration of [1, 2, 3]) {
        if (iteration === 2) resolveSessions.mockResolvedValueOnce([S2]);
        const at = expectOk(
          await streams.prepareIteration(RUN, { iteration, lease: iteration * 10 + 1 }),
        );
        await at.push(text(`t${iteration}`));
        await at.seal();
      }

      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(
        closed.sessions.map((s) => [
          s.sessionId,
          s.iterations.map(({ iteration }) => iteration),
          isStreamCovered(s, closed),
        ]),
      ).toEqual([
        ["s1", [1, 3], false],
        ["s2", [1, 2, 3], true],
      ]);
    });

    it("takes back, and reports at the superseded lease, a session the larger lease's routing left out", async () => {
      const { streams, handle, resolveSessions } = fenced([S1, S2], LONG);
      const at11 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await at11.push(text("a"));
      resolveSessions.mockResolvedValue([S2]);
      const at12 = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 12 }));
      await at12.push(text("b"));
      await at12.seal();

      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(pushed(handle(0))).toEqual([text("a"), retract("a", [])]);
      expect(closed.sessions.map((s) => [s.sessionId, s.iterations])).toEqual([
        ["s1", [{ iteration: 1, lease: 11, shows: false, complete: true, tookBack: true }]],
        ["s2", [{ iteration: 1, lease: 12, shows: true, complete: true, tookBack: true }]],
      ]);
    });

    it("counts an append a session missed or failed against its coverage", async () => {
      const { streams, handle, resolveSessions } = fenced([S1, S2], LONG);
      const first = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await first.push(text("a"));
      await first.seal();
      resolveSessions.mockResolvedValueOnce([S2]);
      const toS2 = expectOk(await streams.prepareAppend(RUN));
      await toS2.push(card);
      const toBoth = expectOk(await streams.prepareAppend(RUN));
      vi.mocked(handle(1).push).mockResolvedValueOnce(err("chat not found"));
      await toBoth.push(text("sorry"));

      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(closed.appends).toBe(2);
      expect(
        closed.sessions.map((s) => [s.sessionId, s.appendsTaken, isStreamCovered(s, closed)]),
      ).toEqual([
        ["s1", 1, false],
        ["s2", 1, false],
      ]);
    });
  });

  describe("an append stream's take-back of an iteration", () => {
    it("takes back what each handle shows of the iteration once, however often it is asked", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const first = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await first.push(text("Hello"));
      await first.seal();
      const second = expectOk(await streams.prepareIteration(RUN, { iteration: 2, lease: 11 }));
      await second.push(text("abc"));
      await second.push(card);
      await second.seal();

      const one = expectOk(await streams.prepareAppend(RUN));
      const other = expectOk(await streams.prepareAppend(RUN));
      await Promise.all([one.takeBack(2), other.takeBack(2)]);
      await one.takeBack(2);

      expect(pushed(handle(0))).toEqual([
        text("Hello"),
        text("abc"),
        card,
        retract("abc", ["toolu_1"]),
      ]);
      const closed = await streams.closeStream("run-1", { kind: "finish" });
      expect(expectDefined(closed.sessions[0], "s1").iterations).toEqual([
        { iteration: 1, lease: 11, shows: true, complete: true, tookBack: false },
        { iteration: 2, lease: 11, shows: false, complete: true, tookBack: true },
      ]);
      expect(closed.appends).toBe(0);
    });

    it("sends nothing to a handle that shows nothing of the iteration", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const first = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await first.push(text("Hello"));
      await first.seal();

      const append = expectOk(await streams.prepareAppend(RUN));
      expect((await append.takeBack(2)).isOk()).toBe(true);
      expect((await append.takeBack(1)).isOk()).toBe(true);
      expect((await append.takeBack(1)).isOk()).toBe(true);

      expect(pushed(handle(0))).toEqual([text("Hello"), retract("Hello", [])]);
    });

    it("returns a take-back that failed and sends it on the next request", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const first = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await first.push(text("abc"));
      await first.seal();
      vi.mocked(handle(0).push).mockResolvedValueOnce(err("edit refused"));
      const append = expectOk(await streams.prepareAppend(RUN));

      const failed = await append.takeBack(1);
      await append.takeBack(1);
      await append.takeBack(1);

      expect(failed).toEqual(err({ failures: [{ sessionId: "s1", reason: "edit refused" }] }));
      expect(pushed(handle(0))).toEqual([text("abc"), retract("abc", []), retract("abc", [])]);
    });

    it("sends nothing once the key is closing", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const first = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await first.push(text("abc"));
      await first.seal();
      const append = expectOk(await streams.prepareAppend(RUN));
      await streams.closeStream("run-1", { kind: "finish" });

      expect((await append.takeBack(1)).isOk()).toBe(true);
      expect(pushed(handle(0))).toEqual([text("abc")]);
    });
  });

  describe("an adapter call past the deadline", () => {
    it("quarantines a handle whose push hangs, skips it after and sends it its ending without waiting", async () => {
      vi.useFakeTimers();
      try {
        const { streams, handle } = fenced([S1, S2], 20);
        const iteration = expectOk(
          await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }),
        );
        const late = Promise.withResolvers<Result<void, string>>();
        vi.mocked(handle(0).push).mockImplementationOnce(() => late.promise);
        vi.mocked(handle(0).finish).mockImplementation(never);

        const pushing = iteration.push(text("a"));
        await vi.advanceTimersByTimeAsync(20);
        expect(await pushing).toEqual(ok(undefined));
        expect(await iteration.push(text("b"))).toEqual(ok(undefined));
        await iteration.seal();
        late.resolve(ok(undefined));
        let settled = false;
        const closing = streams.closeStream("run-1", { kind: "finish" }).then((report) => {
          settled = true;
          return report;
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(true);
        const closed = await closing;

        expect(pushed(handle(0))).toEqual([text("a")]);
        expect(handle(0).finish).toHaveBeenCalledTimes(1);
        expect(pushed(handle(1))).toEqual([text("a"), text("b")]);
        expect(closed.sessions.map((s) => [s.sessionId, s.carried, s.closedCleanly])).toEqual([
          ["s1", false, false],
          ["s2", true, true],
        ]);
        expect(closed.sessions.map((s) => isStreamCovered(s, closed))).toEqual([false, true]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("skips a handle quarantined in an earlier iteration, without an error", async () => {
      const { streams, handle } = fenced([S1], 20);
      const first = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      vi.mocked(handle(0).push).mockImplementationOnce(never);
      await first.push(text("a"));
      await first.seal();

      const second = expectOk(await streams.prepareIteration(RUN, { iteration: 2, lease: 21 }));
      expect(await second.push(text("b"))).toEqual(ok(undefined));
      await second.seal();
      const closed = await streams.closeStream("run-1", { kind: "abort", error: "failed" });

      expect(pushed(handle(0))).toEqual([text("a")]);
      expect(handle(0).abort).toHaveBeenCalledWith("failed");
      expect(closed.sessions.map((s) => isStreamCovered(s, closed))).toEqual([false]);
    });

    it("lets the process exit while a call's deadline runs, and clears it once the call settles", async () => {
      const setTimer = vi.spyOn(globalThis, "setTimeout");
      const clearTimer = vi.spyOn(globalThis, "clearTimeout");
      const { streams } = fenced([S1], LONG);
      const iteration = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await iteration.push(text("a"));

      const timers = setTimer.mock.calls.flatMap(([, delay], index) =>
        delay === LONG ? [setTimer.mock.results[index]?.value] : [],
      );
      const cleared = clearTimer.mock.calls.map(([timer]) => timer);
      setTimer.mockRestore();
      clearTimer.mockRestore();
      expect(timers.length).toBeGreaterThan(0);
      expect(timers.map((timer) => timer.hasRef())).toEqual(timers.map(() => false));
      expect(cleared).toEqual(expect.arrayContaining(timers));
    });

    it("closes past a hung ending, reporting the handle uncovered", async () => {
      const { streams, handle } = fenced([S1], 20);
      const iteration = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await iteration.push(text("a"));
      await iteration.seal();
      vi.mocked(handle(0).finish).mockImplementation(never);

      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(closed.sessions.map((s) => s.closedCleanly)).toEqual([false]);
      expect(await streams.closeStream("run-1", { kind: "abort", error: "late" })).toEqual(closed);
    });

    it("leaves a session whose open hangs unlinked", async () => {
      const { streams, openStream } = fenced([S1, S2], 20);
      openStream.mockImplementationOnce(never);

      expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(closed.sessions.map((s) => s.sessionId)).toEqual(["s2"]);
    });
  });

  describe("a quiet key", () => {
    /** What `handle` was told, in order. */
    const told = (handle: StreamHandle) =>
      vi.mocked(handle.setQuiet).mock.calls.map(([quiet]) => quiet);

    it("lifts at the first push from the lease on, which lands on the same handles", async () => {
      const { streams, handle, openStream } = fenced([S1, S2], LONG);
      const before = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 1 }));
      await before.push(text("a"));

      streams.quietStream("run-1", 10);
      streams.quietStream("run-1", 10);
      const resumed = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      expect(new Set(told(handle(0)))).toEqual(new Set([true]));
      await resumed.push(text("b"));
      await resumed.push(text("c"));

      expect(told(handle(0))).toEqual([true, true, false]);
      expect(told(handle(1))).toEqual([true, true, false]);
      expect(pushed(handle(0))).toEqual([text("a"), retract("a", []), text("b"), text("c")]);
      expect(openStream).toHaveBeenCalledTimes(4);
    });

    it("stays quiet through a smaller lease's push and an append, which still show", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const stale = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 9 }));

      streams.quietStream("run-1", 10);
      await stale.push(text("a"));
      const append = expectOk(await streams.prepareAppend(RUN));
      await append.push(card);

      expect(told(handle(0))).toEqual([true]);
      expect(pushed(handle(0))).toEqual([text("a"), card]);
    });

    it("quiets a handle a smaller lease opens later, on a key nothing had reached", async () => {
      const { streams, handle } = fenced([S1], LONG);

      streams.quietStream("run-1", 10);
      const stale = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 2 }));
      await stale.push(text("a"));

      expect(told(handle(0))).toEqual([true]);
    });

    it("ignores a late quiet the resumed lease has already pushed past", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const resumed = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await resumed.push(text("a"));

      streams.quietStream("run-1", 10);

      expect(told(handle(0))).toEqual([]);
    });

    it("keeps the larger lease when a smaller one is asked for after it", async () => {
      const { streams, handle } = fenced([S1], LONG);
      streams.quietStream("run-1", 20);
      streams.quietStream("run-1", 10);
      const stale = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await stale.push(text("a"));

      expect(told(handle(0))).toEqual([true]);
    });

    it("takes effect while a push hangs, on every handle, whichever of them throws", async () => {
      const { streams, handle } = fenced([S1, S2], LONG);
      const live = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 1 }));
      vi.mocked(handle(0).push).mockImplementation(() => never());
      vi.mocked(handle(0).setQuiet).mockImplementation(() => {
        throw new Error("adapter bug");
      });
      void live.push(text("a"));
      await vi.waitFor(() => expect(handle(0).push).toHaveBeenCalled());

      streams.quietStream("run-1", 10);

      expect(told(handle(1))).toEqual([true]);
    });

    it("leaves a closed key's handles alone", async () => {
      const { streams, handle } = fenced([S1], LONG);
      await streams.prepareIteration(RUN, { iteration: 1, lease: 1 });
      await streams.closeStream("run-1", { kind: "finish" });

      streams.quietStream("run-1", 10);

      expect(told(handle(0))).toEqual([]);
    });
  });

  describe("the key's lifecycle", () => {
    it("refuses prepares on a closed key, opening no handle, and drops pushes from handles already open", async () => {
      const { streams, handle, openStream } = fenced([S1], LONG);
      const iteration = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      const append = expectOk(await streams.prepareAppend(RUN));

      await streams.closeStream("run-1", { kind: "finish" });
      await iteration.push(text("late"));
      await append.push(text("late card"));

      expect(await streams.prepareIteration(RUN, { iteration: 1, lease: 12 })).toEqual(
        err({ kind: "stream_closed" }),
      );
      expect(await streams.prepareAppend(RUN)).toEqual(err({ kind: "stream_closed" }));
      expect(handle(0).push).not.toHaveBeenCalled();
      expect(openStream).toHaveBeenCalledTimes(2);
    });

    it("opens no handle for a prepare the key closed under while it resolved its sessions", async () => {
      const { streams, resolveSessions, openStream } = fenced([S1], LONG);
      const resolving = Promise.withResolvers<ReadonlyArray<Session>>();
      resolveSessions.mockReturnValueOnce(resolving.promise);
      const preparing = streams.prepareIteration(RUN, { iteration: 1, lease: 11 });
      await vi.waitFor(() => expect(resolveSessions).toHaveBeenCalled());
      const closing = streams.closeStream("run-1", { kind: "finish" });
      resolving.resolve([S1]);

      expect(await preparing).toEqual(err({ kind: "stream_closed" }));
      expect(await closing).toEqual({ sessions: [], sealed: [], appends: 0 });
      expect(openStream).not.toHaveBeenCalled();
    });

    it("refuses a prepare the key closed under while it opened a handle, and ends the handle", async () => {
      const { streams, openStream } = fenced([S1], LONG);
      const opening = Promise.withResolvers<StreamHandle>();
      const late = mockStreamHandle();
      openStream.mockReturnValueOnce(opening.promise);
      const preparing = streams.prepareIteration(RUN, { iteration: 1, lease: 11 });
      await vi.waitFor(() => expect(openStream).toHaveBeenCalled());
      const closing = streams.closeStream("run-1", { kind: "finish" });
      opening.resolve(late);

      expect(await preparing).toEqual(err({ kind: "stream_closed" }));
      expect((await closing).sessions.map((session) => session.iterations)).toEqual([[]]);
      expect(late.finish).toHaveBeenCalledTimes(1);
    });

    it("refuses an append prepare the key closed under while it opened a handle", async () => {
      const { streams, openStream } = fenced([S1], LONG);
      const opening = Promise.withResolvers<StreamHandle>();
      openStream.mockReturnValueOnce(opening.promise);
      const preparing = streams.prepareAppend(RUN);
      await vi.waitFor(() => expect(openStream).toHaveBeenCalled());
      const closing = streams.closeStream("run-1", { kind: "finish" });
      opening.resolve(mockStreamHandle());

      expect(await preparing).toEqual(err({ kind: "stream_closed" }));
      await closing;
    });

    it("drops a push queued before a close", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const iteration = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));

      const pushing = iteration.push(text("a"));
      await streams.closeStream("run-1", { kind: "finish" });
      await pushing;

      expect(handle(0).push).not.toHaveBeenCalled();
    });

    it("returns a copy of the first close's report on a repeat, ending each handle once", async () => {
      const { streams, handle } = fenced([S1], LONG);
      const iteration = expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      await iteration.push(text("a"));
      await iteration.seal();

      const first = await streams.closeStream("run-1", { kind: "finish" });
      const reported = structuredClone(first);
      expectDefined(first.sessions[0], "s1").carried = false;
      const repeat = await streams.closeStream("run-1", { kind: "abort", error: "late" });

      expect(repeat).toEqual(reported);
      expect(handle(0).finish).toHaveBeenCalledTimes(1);
      expect(handle(0).abort).not.toHaveBeenCalled();
    });

    it("ends the handles once, with the first close's ending, when two closes race", async () => {
      const { streams, handle } = fenced([S1], LONG);
      expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      vi.mocked(handle(0).finish).mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 0));
        return ok(undefined);
      });

      const [finished, aborted] = await Promise.all([
        streams.closeStream("run-1", { kind: "finish" }),
        streams.closeStream("run-1", { kind: "abort", error: "turn failed" }),
      ]);

      expect(handle(0).finish).toHaveBeenCalledTimes(1);
      expect(handle(0).abort).not.toHaveBeenCalled();
      expect(aborted).toEqual(finished);
    });

    it("aborts every handle on an abort ending", async () => {
      const { streams, handle } = fenced([S1], LONG);
      expectOk(await streams.prepareAppend(RUN));

      await streams.closeStream("run-1", { kind: "abort", error: "turn failed" });

      expect(handle(0).abort).toHaveBeenCalledWith("turn failed");
      expect(handle(0).finish).not.toHaveBeenCalled();
    });

    it("reaches closed when an ending or a media read throws, reporting the handle uncovered", async () => {
      const { streams, handle } = fenced([S1, S2], LONG);
      expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      vi.mocked(handle(0).finish).mockImplementation(() => {
        throw new Error("boom");
      });
      vi.mocked(handle(1).sentMedia).mockImplementation(() => {
        throw new Error("boom");
      });

      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(closed.sessions.map((s) => [s.sessionId, s.closedCleanly, s.mediaSent])).toEqual([
        ["s1", false, ["generated/addr-s1.png"]],
        ["s2", false, []],
      ]);
      expect(await streams.closeStream("run-1", { kind: "finish" })).toEqual(closed);
    });

    it("reports no sessions for a key this process never opened", async () => {
      const { streams } = fenced([S1], LONG);

      expect(await streams.closeStream("run-elsewhere", { kind: "finish" })).toEqual({
        sessions: [],
        sealed: [],
        appends: 0,
      });
    });

    it("keeps an open key's handles past the bound on kept keys, so its close ends them", async () => {
      const { streams, handle } = fenced([S1], LONG);
      expectOk(await streams.prepareIteration(RUN, { iteration: 1, lease: 11 }));
      for (let other = 0; other <= 256; other++) {
        const streamKey = `other-${other}`;
        expectOk(await streams.prepareAppend(ctx(streamKey)));
        await streams.closeStream(streamKey, { kind: "finish" });
      }

      const closed = await streams.closeStream("run-1", { kind: "finish" });

      expect(handle(0).finish).toHaveBeenCalledTimes(1);
      expect(closed.sessions.map(({ sessionId }) => sessionId)).toEqual(["s1"]);
    });

    it("keeps the 256 most recently closed keys, whatever order they were created in", async () => {
      const { streams } = fenced([S1], LONG);
      expectOk(await streams.prepareAppend(ctx("created-first")));
      for (let other = 0; other < 255; other++) {
        const streamKey = `other-${other}`;
        expectOk(await streams.prepareAppend(ctx(streamKey)));
        await streams.closeStream(streamKey, { kind: "finish" });
      }
      const closedLast = await streams.closeStream("created-first", { kind: "finish" });
      await streams.closeStream("one-more", { kind: "finish" });

      expect(await streams.closeStream("created-first", { kind: "finish" })).toEqual(closedLast);
      expect(await streams.closeStream("other-0", { kind: "finish" })).toEqual({
        sessions: [],
        sealed: [],
        appends: 0,
      });
    });
  });
});

describe("isStreamCovered", () => {
  const iteration = (overrides: Partial<ClosedIteration>): ClosedIteration => ({
    iteration: 1,
    lease: 11,
    shows: true,
    complete: true,
    tookBack: false,
    ...overrides,
  });

  function stream(overrides: Partial<ClosedSessionStream>): ClosedSessionStream {
    return {
      sessionId: "s1",
      openedAtIteration: 1,
      replaced: false,
      inherited: false,
      carried: true,
      closedCleanly: true,
      mediaSent: [],
      appendsTaken: 1,
      iterations: [iteration({}), iteration({ iteration: 2, lease: 21 })],
      ...overrides,
    };
  }

  const CLOSED = {
    sealed: [
      { iteration: 1, lease: 11 },
      { iteration: 2, lease: 21 },
    ],
    appends: 1,
  };

  it("covers a session opened by iteration 1 that holds every sealed iteration and append and closed cleanly", () => {
    expect(isStreamCovered(stream({}), CLOSED)).toBe(true);
  });

  it.each<[string, Partial<ClosedSessionStream>]>([
    ["opened by a later iteration", { openedAtIteration: 2 }],
    ["opened by an append", { openedAtIteration: null }],
    ["holding a replacing handle", { replaced: true }],
    ["sharing a handle another session held first", { inherited: true }],
    ["carrying no content", { carried: false }],
    ["closed with an error", { closedCleanly: false }],
    ["missing an append", { appendsTaken: 0 }],
    ["absent from iteration 2", { iterations: [iteration({})] }],
    [
      "showing iteration 2 under a superseded lease",
      { iterations: [iteration({}), iteration({ iteration: 2, lease: 20 })] },
    ],
    [
      "missing a push of iteration 2",
      { iterations: [iteration({}), iteration({ iteration: 2, lease: 21, complete: false })] },
    ],
    [
      "sent a take-back for iteration 1",
      { iterations: [iteration({ tookBack: true }), iteration({ iteration: 2, lease: 21 })] },
    ],
    [
      "sent a take-back for an unsealed iteration",
      {
        iterations: [
          iteration({}),
          iteration({ iteration: 2, lease: 21 }),
          iteration({ iteration: 3, lease: 31, shows: false, tookBack: true }),
        ],
      },
    ],
    [
      "showing an unsealed iteration",
      {
        iterations: [
          iteration({}),
          iteration({ iteration: 2, lease: 21 }),
          iteration({ iteration: 3, lease: 31 }),
        ],
      },
    ],
  ])("leaves a session %s to final delivery", (_case, overrides) => {
    expect(isStreamCovered(stream(overrides), CLOSED)).toBe(false);
  });

  it("covers a session that reached an unsealed iteration without being shown anything of it", () => {
    const reached = stream({
      iterations: [
        iteration({}),
        iteration({ iteration: 2, lease: 21 }),
        iteration({ iteration: 3, lease: 31, shows: false }),
      ],
    });

    expect(isStreamCovered(reached, CLOSED)).toBe(true);
  });

  it("leaves a session that carried content, none of which remains, to final delivery", () => {
    const emptied = stream({ appendsTaken: 0, iterations: [iteration({ shows: false })] });

    expect(isStreamCovered(emptied, { sealed: [], appends: 0 })).toBe(false);
  });
});
