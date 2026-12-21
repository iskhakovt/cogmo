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
  });
  return { api, directConsole, printed, slept, advance: (ms: number) => (clock += ms) };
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
      expect(api.accept).toHaveBeenCalledWith({
        address: ADDRESS,
        text: "hello",
        sentAt: expect.any(Date),
        idempotencyKey: "key-1",
      });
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

  describe("catchUp", () => {
    it("reads the feed to its end without printing it", async () => {
      const { api, directConsole, printed } = harness();
      api.replies
        .mockResolvedValueOnce(page(2, [reply(1), reply(2)]))
        .mockResolvedValueOnce(page(3, [reply(3)]))
        .mockResolvedValueOnce(page(3, []));

      expect((await directConsole.catchUp(Number.MAX_SAFE_INTEGER))._unsafeUnwrap()).toBe(3);
      expect(printed).toEqual([]);
      expect(api.replies.mock.calls).toEqual([
        [0, 0],
        [2, 0],
        [3, 0],
      ]);
    });

    it("reads on from where it caught up", async () => {
      const { api, directConsole } = harness();
      api.replies.mockResolvedValueOnce(page(7, [reply(7)])).mockResolvedValueOnce(page(7, []));
      await directConsole.catchUp(Number.MAX_SAFE_INTEGER);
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
      expect(api.closeSession).toHaveBeenCalledWith(ADDRESS);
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
