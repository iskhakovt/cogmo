import type { DirectReply, DirectReplyPage, DirectStatus } from "@cogmo/contracts";
import { err, ok, type Result } from "neverthrow";
import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { CONSOLE_TURN_TIMEOUT_MS, DirectConsole } from "./console-session.js";
import type { DirectApi, DirectApiError } from "./http-client.js";

const ADDRESS = "console";
const MESSAGE_ID = "0197a1b2-0000-7000-8000-000000000001";
const ACCEPTED = ok({ conversationId: "c1", inboundMessageId: "i1", replayed: false });
const EMPTY: Result<DirectReplyPage, DirectApiError> = ok({ position: 0, replies: [] });

type ReplyEntry = Extract<DirectReply, { kind: "reply" }>;

function reply(position: number, overrides: Partial<ReplyEntry> = {}): ReplyEntry {
  return {
    kind: "reply",
    position,
    address: ADDRESS,
    messageId: MESSAGE_ID,
    text: "the answer",
    images: [],
    expired: false,
    ...overrides,
  };
}

function page(position: number, replies: DirectReply[]): Result<DirectReplyPage, DirectApiError> {
  return ok({ position, replies });
}

const ANSWERED: Result<DirectStatus, DirectApiError> = ok({
  state: "answered",
  messageId: MESSAGE_ID,
  text: "the answer",
});
const RUNNING: Result<DirectStatus, DirectApiError> = ok({ state: "running" });

/**
 * A console over a mocked API and a fake clock: `sleep` and an empty poll
 * advance the clock, so a deadline is reached without waiting.
 */
function harness() {
  const api = mock<DirectApi>();
  const printed: string[] = [];
  const slept: number[] = [];
  /** Each request's deadline signal, with the budget it was given. */
  const timeouts: Array<{ ms: number; controller: AbortController }> = [];
  let clock = 1_000_000;
  let keys = 0;
  api.replies.mockImplementation(async (_after, waitSeconds) => {
    clock += waitSeconds * 1000;
    return EMPTY;
  });
  api.status.mockResolvedValue(RUNNING);
  const directConsole = new DirectConsole({
    api,
    address: ADDRESS,
    print: (line) => printed.push(line),
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    now: () => clock,
    newKey: () => `key-${++keys}`,
    timeout: (ms) => {
      // What `AbortSignal.timeout` throws on, or mishandles above 2^31 - 1 ms.
      if (!Number.isFinite(ms) || ms < 0 || ms > 2 ** 31 - 1) {
        throw new RangeError(`timeout of ${ms} ms`);
      }
      const controller = new AbortController();
      timeouts.push({ ms, controller });
      return controller.signal;
    },
  });
  /**
   * A request that answers only when its signal aborts: the clock runs out
   * the newest budget and that signal fires. With no signal it never answers.
   */
  function stall<T>(signal: AbortSignal | undefined, value: T): Promise<T> {
    const budget = timeouts.at(-1);
    if (signal === undefined || budget === undefined) return new Promise<T>(() => {});
    return new Promise<T>((resolve) => {
      signal.addEventListener("abort", () => resolve(value), { once: true });
      clock += budget.ms;
      budget.controller.abort();
    });
  }
  return {
    api,
    directConsole,
    printed,
    slept,
    timeouts,
    stall,
    now: () => clock,
    advance: (ms: number) => (clock += ms),
  };
}

describe("DirectConsole", () => {
  describe("send", () => {
    it("is answered once its reply arrives on the feed, which it prints", async () => {
      const { api, directConsole, printed } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      api.replies.mockResolvedValueOnce(page(1, [reply(1)]));
      api.status.mockResolvedValue(ANSWERED);

      expect(await directConsole.send("hello")).toEqual({ kind: "answered" });
      expect(printed).toEqual(["the answer"]);
      expect(api.accept).toHaveBeenCalledWith(
        {
          address: ADDRESS,
          text: "hello",
          sentAt: expect.any(Date),
          idempotencyKey: "key-1",
        },
        expect.any(AbortSignal),
      );
    });

    it("prints every entry without its control characters, newlines and tabs kept", async () => {
      const { api, directConsole, printed } = harness();
      const text = "\u001b[2Ja\u001b]0;title\u0007\tb\r\nc\u0008\u009b31md\u007f";
      api.accept.mockResolvedValue(ACCEPTED);
      api.replies.mockResolvedValueOnce(
        page(3, [
          { kind: "notice", position: 1, address: ADDRESS, text },
          { kind: "notice", position: 2, address: "o\u001b[31mther", text: "x" },
          reply(3, { text }),
        ]),
      );
      api.status.mockResolvedValue(ANSWERED);

      await directConsole.send("hello");

      expect(printed).toEqual(["[notice] a\tb\ncd", "[other] [notice] x", "a\tb\ncd"]);
    });

    it("prints a reply read from its status without them too", async () => {
      const { api, directConsole, printed } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      api.status.mockResolvedValue(
        ok({ state: "answered", messageId: MESSAGE_ID, text: "a\u001b[2J\u0007b" }),
      );

      await directConsole.send("hello");

      expect(printed[0]).toBe("ab");
    });

    it("retries an unreachable accept with the same key and time", async () => {
      const { api, directConsole, slept } = harness();
      api.accept
        .mockResolvedValueOnce(err({ kind: "unavailable" }))
        .mockResolvedValueOnce(err({ kind: "unavailable" }))
        .mockResolvedValueOnce(ACCEPTED);
      api.replies.mockResolvedValueOnce(page(1, [reply(1)]));
      api.status.mockResolvedValue(ANSWERED);

      expect(await directConsole.send("hello")).toEqual({ kind: "answered" });

      const attempts = api.accept.mock.calls.map(([request]) => request);
      expect(attempts).toHaveLength(3);
      expect(new Set(attempts.map((a) => a.idempotencyKey))).toEqual(new Set(["key-1"]));
      expect(new Set(attempts.map((a) => a.sentAt.getTime())).size).toBe(1);
      expect(slept).toEqual([500, 1000]);
    });

    it("mints a fresh key for each line", async () => {
      const { api, directConsole } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      api.replies.mockResolvedValue(page(1, [reply(1)]));
      api.status.mockResolvedValue(ANSWERED);

      await directConsole.send("one");
      await directConsole.send("two");

      expect(api.accept.mock.calls.map(([r]) => r.idempotencyKey)).toEqual(["key-1", "key-2"]);
    });

    it.each([
      [{ kind: "payload_mismatch" } as const],
      [{ kind: "identity_rejected" } as const],
      [{ kind: "refused", status: 400 } as const],
    ])("is refused without a retry on %j", async (error) => {
      const { api, directConsole } = harness();
      api.accept.mockResolvedValue(err(error));

      expect(await directConsole.send("hello")).toEqual({ kind: "refused", error });
      expect(api.accept).toHaveBeenCalledTimes(1);
    });

    it("is unauthorized on a 401, at accept or on the feed", async () => {
      const first = harness();
      first.api.accept.mockResolvedValue(err({ kind: "unauthorized" }));
      expect(await first.directConsole.send("hello")).toEqual({ kind: "unauthorized" });

      const second = harness();
      second.api.accept.mockResolvedValue(ACCEPTED);
      second.api.replies.mockResolvedValue(err({ kind: "unauthorized" }));
      expect(await second.directConsole.send("hello")).toEqual({ kind: "unauthorized" });
    });

    it("backs off a busy feed and reads on", async () => {
      const { api, directConsole, slept } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      api.replies
        .mockResolvedValueOnce(err({ kind: "busy" }))
        .mockResolvedValueOnce(err({ kind: "busy" }))
        .mockResolvedValueOnce(page(1, [reply(1)]));
      api.status.mockResolvedValue(ANSWERED);

      expect(await directConsole.send("hello")).toEqual({ kind: "answered" });
      expect(slept).toEqual([500, 1000]);
    });

    it("reads on from each page's position, so a full page is followed by the next", async () => {
      const { api, directConsole } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      const earlier = { messageId: "0197a1b2-0000-7000-8000-0000000000aa" };
      api.replies
        .mockResolvedValueOnce(page(50, [reply(49, earlier), reply(50, earlier)]))
        .mockResolvedValueOnce(page(51, [reply(51)]));
      api.status.mockResolvedValue(ANSWERED);

      expect(await directConsole.send("hello")).toEqual({ kind: "answered" });
      expect(api.replies.mock.calls.map(([after]) => after)).toEqual([0, 50]);
    });

    it("does not take another address's entry of the message as its answer", async () => {
      const { api, directConsole, printed } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      api.replies
        .mockResolvedValueOnce(page(1, [reply(1, { address: "other" })]))
        .mockResolvedValueOnce(page(2, [reply(2)]));
      api.status.mockResolvedValue(ANSWERED);

      expect(await directConsole.send("hello")).toEqual({ kind: "answered" });
      expect(printed).toEqual(["[other] the answer", "the answer"]);
      expect(api.replies).toHaveBeenCalledTimes(2);
    });

    it("prints images, voice and notices", async () => {
      const { api, directConsole, printed } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      const png = Buffer.from("png-bytes").toString("base64");
      api.replies.mockResolvedValueOnce(
        page(3, [
          { kind: "notice", position: 1, address: ADDRESS, text: "heads up" },
          reply(2, { text: "", images: [{ data: png, mediaType: "image/png" }] }),
          {
            kind: "voice",
            position: 3,
            address: ADDRESS,
            messageId: MESSAGE_ID,
            voice: null,
            expired: true,
          },
        ]),
      );
      api.status.mockResolvedValue(ANSWERED);

      await directConsole.send("hello");

      expect(printed).toEqual([
        "[notice] heads up",
        "[image: image/png, 9 bytes]",
        "[voice: expired]",
      ]);
    });

    it("prints the status text when an answered reply's entry has not arrived within the grace", async () => {
      const { api, directConsole, printed } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      api.status.mockResolvedValue(ANSWERED);

      expect(await directConsole.send("hello")).toEqual({ kind: "answered" });
      expect(printed).toEqual([
        "the answer",
        "(read from the message's status: its feed entry has not arrived)",
      ]);
      // An empty poll takes two seconds on the fake clock: the 10 s grace ran out first.
      expect(api.replies.mock.calls.length).toBeGreaterThanOrEqual(5);
    });

    it("is failed when the line's turn failed", async () => {
      const { api, directConsole, printed } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      api.status.mockResolvedValue(ok({ state: "failed", failureKind: "provider_unavailable" }));

      expect(await directConsole.send("hello")).toEqual({
        kind: "failed",
        failureKind: "provider_unavailable",
      });
      expect(printed).toEqual([
        "(the turn failed: provider_unavailable; your next message retries it)",
      ]);
    });

    it("is interrupted when a newer message stopped the line's turn", async () => {
      const { api, directConsole, printed } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      api.status.mockResolvedValue(ok({ state: "interrupted" }));

      expect(await directConsole.send("hello")).toEqual({ kind: "interrupted" });
      expect(printed).toEqual(["(stopped for a newer message; its reply answers both)"]);
    });

    it("times out when no reply arrives before the deadline", async () => {
      const { api, directConsole } = harness();
      api.accept.mockResolvedValue(ACCEPTED);

      expect(await directConsole.send("hello")).toEqual({ kind: "timed_out" });
      expect(api.replies.mock.calls.length).toBe(CONSOLE_TURN_TIMEOUT_MS / 2000);
    });

    it("times out when the server stays unreachable", async () => {
      const { api, directConsole } = harness();
      api.accept.mockResolvedValue(err({ kind: "unavailable" }));

      expect(await directConsole.send("hello")).toEqual({ kind: "timed_out" });
    });
  });

  describe("deadlines", () => {
    const UNAVAILABLE: Result<never, DirectApiError> = err({ kind: "unavailable" });

    it("ends a stalled accept at the line's deadline", { timeout: 2_000 }, async () => {
      const { api, directConsole, stall, timeouts } = harness();
      api.accept.mockImplementation((_request, signal) => stall(signal, UNAVAILABLE));

      expect(await directConsole.send("hello")).toEqual({ kind: "timed_out" });
      expect(timeouts[0]?.ms).toBe(CONSOLE_TURN_TIMEOUT_MS);
    });

    it("ends a stalled feed poll at the line's deadline", { timeout: 2_000 }, async () => {
      const { api, directConsole, stall } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      api.replies.mockImplementation((_after, _wait, signal) => stall(signal, UNAVAILABLE));

      expect(await directConsole.send("hello")).toEqual({ kind: "timed_out" });
    });

    it("fits each long poll's wait inside the time the line has left", async () => {
      const { api, directConsole, timeouts, advance } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      const overruns: number[] = [];
      api.replies.mockImplementation(async (_after, waitSeconds) => {
        const budget = timeouts.at(-1)?.ms ?? 0;
        if (waitSeconds * 1000 >= budget) overruns.push(waitSeconds);
        advance(Math.max(waitSeconds * 1000, 700));
        return EMPTY;
      });

      expect(await directConsole.send("hello")).toEqual({ kind: "timed_out" });
      expect(overruns).toEqual([]);
    });

    it("ends a stalled session close at its deadline", { timeout: 2_000 }, async () => {
      const { api, directConsole, stall } = harness();
      api.closeSession.mockImplementation((_address, signal) => stall(signal, UNAVAILABLE));

      expect((await directConsole.newConversation())._unsafeUnwrapErr()).toEqual({
        kind: "timed_out",
      });
    });

    it("ends a stalled catch-up read at its deadline, incomplete", { timeout: 2_000 }, async () => {
      const { api, directConsole, stall, now } = harness();
      api.replies.mockImplementation((_after, _wait, signal) => stall(signal, UNAVAILABLE));

      expect((await directConsole.catchUp(now() + 30_000))._unsafeUnwrap()).toEqual({
        kind: "incomplete",
        skipped: 0,
        reason: "unreachable",
      });
    });

    it("keeps what catch-up skipped when the deadline aborts a later page", {
      timeout: 2_000,
    }, async () => {
      const { api, directConsole, stall, now } = harness();
      api.replies
        .mockResolvedValueOnce(page(2, [reply(1), reply(2)]))
        .mockImplementation((_after, _wait, signal) => stall(signal, UNAVAILABLE));

      expect((await directConsole.catchUp(now() + 30_000))._unsafeUnwrap()).toEqual({
        kind: "incomplete",
        skipped: 2,
        reason: "unreachable",
      });
    });

    it("times out when a feed read ends past the deadline", async () => {
      const { api, directConsole, advance } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      api.replies.mockImplementation(async () => {
        advance(CONSOLE_TURN_TIMEOUT_MS + 1_000);
        return EMPTY;
      });

      expect(await directConsole.send("hello")).toEqual({ kind: "timed_out" });
      expect(api.status).not.toHaveBeenCalled();
    });

    it("answers from the status text when a feed read ends past the deadline after it said answered", async () => {
      const { api, directConsole, printed, advance } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      api.status.mockResolvedValue(ANSWERED);
      api.replies
        .mockImplementationOnce(async () => EMPTY)
        .mockImplementation(async () => {
          advance(CONSOLE_TURN_TIMEOUT_MS + 1_000);
          return EMPTY;
        });

      expect(await directConsole.send("hello")).toEqual({ kind: "answered" });
      expect(printed).toEqual([
        "the answer",
        "(read from the message's status: its feed entry has not arrived)",
      ]);
      // Read once, after the first poll; never after the read that ended past the deadline.
      expect(api.status).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["an infinite deadline", Number.POSITIVE_INFINITY],
      ["a deadline past the timer's range", 2 ** 40],
    ])("caps a request's budget for %s at the timer's range", async (_label, ahead) => {
      const { api, directConsole, timeouts, now } = harness();
      api.replies.mockResolvedValueOnce(page(0, []));

      expect((await directConsole.catchUp(now() + ahead))._unsafeUnwrap()).toEqual({
        kind: "complete",
        skipped: 0,
      });
      expect(timeouts.map(({ ms }) => ms)).toEqual([2 ** 31 - 1]);
    });

    it("stops catching up at its deadline on a feed that keeps growing", {
      timeout: 2_000,
    }, async () => {
      const { api, directConsole, advance, now } = harness();
      api.replies.mockImplementation(async (after) => {
        await new Promise((resolve) => setImmediate(resolve));
        advance(1_000);
        return page(after + 1, [reply(after + 1)]);
      });

      expect((await directConsole.catchUp(now() + 5_000))._unsafeUnwrap()).toEqual({
        kind: "incomplete",
        skipped: 5,
        reason: "deadline",
      });
    });

    it("answers from the status text when the reply is answered just before the deadline", async () => {
      const { api, directConsole, printed, now } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      const deadline = now() + CONSOLE_TURN_TIMEOUT_MS;
      api.status.mockImplementation(async () => (now() >= deadline - 4_000 ? ANSWERED : RUNNING));

      expect(await directConsole.send("hello")).toEqual({ kind: "answered" });
      expect(printed).toEqual([
        "the answer",
        "(read from the message's status: its feed entry has not arrived)",
      ]);
    });

    it("prints a late reply's media but not its text once the status text was printed", async () => {
      const { api, directConsole, printed } = harness();
      api.accept.mockResolvedValue(ACCEPTED);
      api.status.mockResolvedValue(ANSWERED);
      await directConsole.send("one");
      printed.length = 0;

      const second = "0197a1b2-0000-7000-8000-000000000002";
      const png = Buffer.from("png-bytes").toString("base64");
      api.accept.mockResolvedValue(
        ok({ conversationId: "c1", inboundMessageId: "i2", replayed: false }),
      );
      api.replies.mockResolvedValueOnce(
        page(2, [
          reply(1, { images: [{ data: png, mediaType: "image/png" }] }),
          reply(2, { messageId: second, text: "second" }),
        ]),
      );
      api.status.mockResolvedValue(ok({ state: "answered", messageId: second, text: "second" }));

      expect(await directConsole.send("two")).toEqual({ kind: "answered" });
      expect(printed).toEqual(["[image: image/png, 9 bytes]", "second"]);
    });
  });

  describe("catchUp", () => {
    it("reads the feed to its end without printing it", async () => {
      const { api, directConsole, printed, now } = harness();
      api.replies
        .mockResolvedValueOnce(page(2, [reply(1), reply(2)]))
        .mockResolvedValueOnce(page(3, [reply(3)]))
        .mockResolvedValueOnce(page(3, []));

      expect((await directConsole.catchUp(now() + 60_000))._unsafeUnwrap()).toEqual({
        kind: "complete",
        skipped: 3,
      });
      expect(printed).toEqual([]);
      expect(api.replies.mock.calls.map(([after, wait]) => [after, wait])).toEqual([
        [0, 0],
        [2, 0],
        [3, 0],
      ]);
    });

    it("reads on from where it caught up", async () => {
      const { api, directConsole, now } = harness();
      api.replies.mockResolvedValueOnce(page(7, [reply(7)])).mockResolvedValueOnce(page(7, []));
      await directConsole.catchUp(now() + 60_000);
      api.accept.mockResolvedValue(ACCEPTED);
      api.replies.mockResolvedValueOnce(page(8, [reply(8)]));
      api.status.mockResolvedValue(ANSWERED);

      await directConsole.send("hello");

      expect(api.replies.mock.calls.at(-1)?.[0]).toBe(7);
    });
  });

  describe("newConversation", () => {
    it("closes the console's session", async () => {
      const { api, directConsole } = harness();
      api.closeSession.mockResolvedValue(ok({ closedSessionId: "s1" }));

      expect((await directConsole.newConversation()).isOk()).toBe(true);
      expect(api.closeSession).toHaveBeenCalledWith(ADDRESS, expect.any(AbortSignal));
    });

    it("is unauthorized on a 401", async () => {
      const { api, directConsole } = harness();
      api.closeSession.mockResolvedValue(err({ kind: "unauthorized" }));

      expect((await directConsole.newConversation())._unsafeUnwrapErr()).toEqual({
        kind: "unauthorized",
      });
    });
  });
});
