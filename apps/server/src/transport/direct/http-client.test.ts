import { describe, expect, it, vi } from "vitest";
import { expectDefined } from "../../test/assertions.js";
import { DirectHttpClient } from "./http-client.js";

const TOKEN = "client-token";
const BASE = "http://cogmo.test:9090/";
const MESSAGE_ID = "0197a1b2-0000-7000-8000-000000000001";
/** A deadline that never fires. */
const SIGNAL = new AbortController().signal;

interface Sent {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: unknown;
}

/** A fetch answering every request with `respond`'s response, recording what was sent. */
function fakeFetch(respond: () => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    sent.push({
      url,
      method: init.method,
      headers: Object.fromEntries(Object.entries(init.headers ?? {})),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return respond();
  });
  return { client: new DirectHttpClient(BASE, TOKEN, fetchFn), sent };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const REQUEST = {
  address: "main",
  text: "hello",
  sentAt: new Date("2026-12-10T08:00:00.123Z"),
  idempotencyKey: "key-1",
};

describe("DirectHttpClient", () => {
  describe("accept", () => {
    it("posts the message under its key with the bearer token", async () => {
      const { client, sent } = fakeFetch(() =>
        json(202, { conversationId: "c1", inboundMessageId: "i1" }),
      );

      const accepted = await client.accept(REQUEST, SIGNAL);

      expect(accepted._unsafeUnwrap()).toEqual({
        conversationId: "c1",
        inboundMessageId: "i1",
        replayed: false,
      });
      expect(sent).toEqual([
        {
          url: "http://cogmo.test:9090/api/direct/messages",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "key-1",
            Authorization: `Bearer ${TOKEN}`,
          },
          body: { address: "main", text: "hello", sentAt: "2026-12-10T08:00:00.123Z" },
        },
      ]);
    });

    it("reads a replay from its header", async () => {
      const { client } = fakeFetch(() =>
        json(
          202,
          { conversationId: "c1", inboundMessageId: "i1" },
          { "Idempotent-Replayed": "true" },
        ),
      );

      expect((await client.accept(REQUEST, SIGNAL))._unsafeUnwrap().replayed).toBe(true);
    });

    it.each([
      [401, { kind: "unauthorized" }],
      [403, { kind: "identity_rejected" }],
      [422, { kind: "payload_mismatch" }],
      [400, { kind: "refused", status: 400 }],
      [413, { kind: "refused", status: 413 }],
      [500, { kind: "unavailable" }],
      [503, { kind: "unavailable" }],
      [409, { kind: "unexpected", status: 409 }],
    ])("maps a %i to %j", async (status, error) => {
      const { client } = fakeFetch(() => new Response("refused", { status }));

      expect((await client.accept(REQUEST, SIGNAL))._unsafeUnwrapErr()).toEqual(error);
    });

    it("is unavailable when no response arrives", async () => {
      const { client } = fakeFetch(() => {
        throw new TypeError("fetch failed");
      });

      expect((await client.accept(REQUEST, SIGNAL))._unsafeUnwrapErr()).toEqual({
        kind: "unavailable",
      });
    });

    it("is unexpected on a success body outside the contract", async () => {
      const { client } = fakeFetch(() => json(202, { conversationId: "c1" }));

      expect((await client.accept(REQUEST, SIGNAL))._unsafeUnwrapErr()).toEqual({
        kind: "unexpected",
        status: 202,
      });
    });
  });

  describe("status", () => {
    it("reads a known state", async () => {
      const { client, sent } = fakeFetch(() =>
        json(200, { state: "answered", messageId: MESSAGE_ID, text: "hi" }),
      );

      expect((await client.status("i1", SIGNAL))._unsafeUnwrap()).toEqual({
        state: "answered",
        messageId: MESSAGE_ID,
        text: "hi",
      });
      expect(expectDefined(sent[0], "request").url).toBe(
        "http://cogmo.test:9090/api/direct/messages/i1",
      );
    });

    it("reads an interrupted state", async () => {
      const { client } = fakeFetch(() => json(200, { state: "interrupted" }));

      expect((await client.status("i1", SIGNAL))._unsafeUnwrap()).toEqual({
        state: "interrupted",
      });
    });

    it("reads a state it does not know as running", async () => {
      const { client } = fakeFetch(() => json(200, { state: "deferred", until: "later" }));

      expect((await client.status("i1", SIGNAL))._unsafeUnwrap()).toEqual({ state: "running" });
    });

    it("reads a failed state of a kind it does not know as failed, kind unknown", async () => {
      const { client } = fakeFetch(() => json(200, { state: "failed", failureKind: "quota" }));

      expect((await client.status("i1", SIGNAL))._unsafeUnwrap()).toEqual({
        state: "failed",
        failureKind: "unknown",
      });
    });

    it("refuses a 404", async () => {
      const { client } = fakeFetch(() => new Response("Not Found", { status: 404 }));

      expect((await client.status("i1", SIGNAL))._unsafeUnwrapErr()).toEqual({
        kind: "refused",
        status: 404,
      });
    });
  });

  describe("replies", () => {
    it("asks for the page after the position, waiting the given seconds", async () => {
      const page = {
        position: 4,
        replies: [{ kind: "notice", position: 4, address: "main", text: "note" }],
      };
      const { client, sent } = fakeFetch(() => json(200, page));

      expect((await client.replies(3, 25, SIGNAL))._unsafeUnwrap()).toEqual(page);
      expect(expectDefined(sent[0], "request").url).toBe(
        "http://cogmo.test:9090/api/direct/replies?after=3&wait=25",
      );
    });

    it("is busy on a 429", async () => {
      const { client } = fakeFetch(() => new Response("Too Many Requests", { status: 429 }));

      expect((await client.replies(0, 25, SIGNAL))._unsafeUnwrapErr()).toEqual({ kind: "busy" });
    });

    it("is unavailable when the body breaks off", async () => {
      const { client } = fakeFetch(
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"position":'));
                controller.error(new TypeError("terminated"));
              },
            }),
            { status: 200 },
          ),
      );

      expect((await client.replies(0, 25, SIGNAL))._unsafeUnwrapErr()).toEqual({
        kind: "unavailable",
      });
    });
  });

  describe("deadlines", () => {
    it("is unavailable once the caller's signal aborts a request that never answers", async () => {
      const fetchFn = vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      );
      const client = new DirectHttpClient(BASE, TOKEN, fetchFn);
      const controller = new AbortController();

      const pending = client.accept(REQUEST, controller.signal);
      controller.abort();

      expect((await pending)._unsafeUnwrapErr()).toEqual({ kind: "unavailable" });
      expect(fetchFn.mock.calls[0]?.[1].signal).toBe(controller.signal);
    });
  });

  describe("errors", () => {
    it.each([400, 401, 403, 404, 409, 413, 422, 429, 500, 503])(
      "carry no token for a %i",
      async (status) => {
        const { client } = fakeFetch(() => new Response(`echo ${TOKEN}`, { status }));

        const errors = [
          (await client.accept(REQUEST, SIGNAL))._unsafeUnwrapErr(),
          (await client.status("i1", SIGNAL))._unsafeUnwrapErr(),
          (await client.replies(0, 0, SIGNAL))._unsafeUnwrapErr(),
          (await client.closeSession("main", SIGNAL))._unsafeUnwrapErr(),
        ];
        expect(JSON.stringify(errors)).not.toContain(TOKEN);
      },
    );

    it("carry no token when the request fails with it in the message", async () => {
      const { client } = fakeFetch(() => {
        throw new TypeError(`fetch failed: Authorization: Bearer ${TOKEN}`);
      });

      expect(
        JSON.stringify((await client.accept(REQUEST, SIGNAL))._unsafeUnwrapErr()),
      ).not.toContain(TOKEN);
    });

    it("carry no token on a success body outside the contract", async () => {
      const { client } = fakeFetch(() => json(200, { token: TOKEN }));

      expect(JSON.stringify((await client.replies(0, 0, SIGNAL))._unsafeUnwrapErr())).not.toContain(
        TOKEN,
      );
    });
  });

  describe("closeSession", () => {
    it("deletes the address's session, percent-encoded", async () => {
      const { client, sent } = fakeFetch(() => json(200, { closedSessionId: null }));

      expect((await client.closeSession("a/b c", SIGNAL))._unsafeUnwrap()).toEqual({
        closedSessionId: null,
      });
      expect(sent[0]).toMatchObject({
        url: "http://cogmo.test:9090/api/direct/sessions/a%2Fb%20c",
        method: "DELETE",
      });
    });
  });
});
