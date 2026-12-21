import { createServer, request, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { DirectStatusSchema } from "@cogmo/contracts";
import { err, ok } from "neverthrow";
import { afterAll, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { logger } from "../logger.js";
import { expectDefined } from "../test/assertions.js";
import { mockTransport } from "../test/factories.js";
import type { Transport } from "../transport/transport.js";
import { hashBearerToken } from "../util/bearer-token.js";
import { MAX_BODY_BYTES } from "./body.js";
import { DIRECT_MAX_OPEN_POLLS, DirectPollSlots, handleDirect } from "./direct.js";

const TOKEN = "client-token";
const BODY = { address: "main", text: "hello", sentAt: "2026-12-10T09:00:00.123+01:00" };

let server: Server;
let base: string;
let transport: Transport;
let acceptKeyed: Mock<Transport["acceptKeyed"]>;
let directStatus: Mock<Transport["directStatus"]>;
let closeDirectSession: Mock<Transport["closeDirectSession"]>;
let poll: Mock<Transport["directReplies"]["poll"]>;
let shutdown: AbortController;
let polls: DirectPollSlots;
let writeDeadlineMs: number;

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?", 1)[0] ?? "/";
    if (path === "/held") {
      // A long-lived response, as an SSE stream is, that never ends.
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("held\n");
      return;
    }
    // As the web server does: a handler's throw answers `500`.
    handleDirect(req, res, path, {
      transport,
      shutdownSignal: shutdown.signal,
      polls,
      feedWriteDeadlineMs: writeDeadlineMs,
    }).catch(() => {
      if (res.headersSent) res.end();
      else {
        res.writeHead(500);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  acceptKeyed = vi
    .fn<Transport["acceptKeyed"]>()
    .mockResolvedValue(ok({ inboundMessageId: "in-1", conversationId: "conv-1", replayed: false }));
  directStatus = vi.fn<Transport["directStatus"]>().mockResolvedValue(ok({ state: "running" }));
  closeDirectSession = vi
    .fn<Transport["closeDirectSession"]>()
    .mockResolvedValue(ok({ closedSessionId: "session-1" }));
  poll = vi
    .fn<Transport["directReplies"]["poll"]>()
    .mockResolvedValue(ok({ position: 4, replies: [] }));
  transport = mockTransport({ acceptKeyed, directStatus, closeDirectSession });
  transport.directReplies.poll = poll;
  shutdown = new AbortController();
  polls = new DirectPollSlots(DIRECT_MAX_OPEN_POLLS);
  writeDeadlineMs = 60_000;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function post(init: { headers?: Record<string, string>; body?: string }) {
  return fetch(`${base}/api/direct/messages`, {
    method: "POST",
    headers: init.headers ?? {},
    body: init.body ?? JSON.stringify(BODY),
  });
}

function authed(extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${TOKEN}`, "idempotency-key": "key-1", ...extra };
}

/**
 * A request written chunk by chunk over a raw socket, without `fetch`'s
 * framing: the status the client receives, or the error it sees instead.
 */
function rawPost(
  headers: Record<string, string>,
  chunks: ReadonlyArray<Buffer>,
): Promise<{ status: number } | { error: string }> {
  return new Promise((resolve) => {
    const { port } = server.address() as AddressInfo;
    const req = request(
      { host: "127.0.0.1", port, method: "POST", path: "/api/direct/messages", headers },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0 });
      },
    );
    req.on("error", (error) => resolve({ error: error.message }));
    const write = (index: number): void => {
      const chunk = chunks[index];
      if (chunk === undefined) {
        req.end();
        return;
      }
      // A pause between chunks, so the server reads past the limit mid-request.
      req.write(chunk, () => setTimeout(() => write(index + 1), 20));
    };
    write(0);
  });
}

/** A request whose path goes out as written, without a URL parser's dot-segment removal. */
function rawRequest(
  method: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number } | { error: string }> {
  return new Promise((resolve) => {
    const { port } = server.address() as AddressInfo;
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on("error", (error) => resolve({ error: error.message }));
    req.end();
  });
}

describe("POST /api/direct/messages", () => {
  it("accepts under the token's hash and answers 202 with the ids", async () => {
    const res = await post({ headers: authed() });

    expect(res.status).toBe(202);
    expect(res.headers.get("idempotent-replayed")).toBeNull();
    expect(await res.json()).toEqual({ conversationId: "conv-1", inboundMessageId: "in-1" });
    expect(acceptKeyed).toHaveBeenCalledWith(
      hashBearerToken(TOKEN),
      "main",
      "hello",
      new Date("2026-12-10T08:00:00.123Z"),
      "key-1",
    );
  });

  it("marks a replay with Idempotent-Replayed", async () => {
    acceptKeyed.mockResolvedValue(
      ok({ inboundMessageId: "in-1", conversationId: "conv-1", replayed: true }),
    );

    const res = await post({ headers: authed() });

    expect(res.status).toBe(202);
    expect(res.headers.get("idempotent-replayed")).toBe("true");
    expect(await res.json()).toEqual({ conversationId: "conv-1", inboundMessageId: "in-1" });
  });

  it.each([
    ["no Authorization header", {}],
    ["a session cookie alone", { cookie: "__Host-cogmo_session=abc", "idempotency-key": "k" }],
    ["a non-Bearer scheme", { authorization: `Basic ${TOKEN}`, "idempotency-key": "k" }],
  ])("answers 401 to %s without reading on", async (_label, headers) => {
    const res = await post({ headers });

    expect(res.status).toBe(401);
    expect(acceptKeyed).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["over 255 characters", "k".repeat(256)],
    ["not ASCII", "k\u00e9y"],
    ["holding a control character", "a\tb"],
  ])("answers 400 to an Idempotency-Key %s", async (_label, key) => {
    const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` };
    if (key !== undefined) headers["idempotency-key"] = key;

    const res = await post({ headers });

    expect(res.status).toBe(400);
    expect(acceptKeyed).not.toHaveBeenCalled();
  });

  it("takes a 255-character key", async () => {
    const res = await post({ headers: authed({ "idempotency-key": "k".repeat(255) }) });
    expect(res.status).toBe(202);
  });

  it.each([
    ["malformed JSON", "{"],
    ["no address", JSON.stringify({ ...BODY, address: undefined })],
    ["an empty address", JSON.stringify({ ...BODY, address: "" })],
    ["an address over 200 chars", JSON.stringify({ ...BODY, address: "a".repeat(201) })],
    ["empty text", JSON.stringify({ ...BODY, text: "" })],
    ["a sentAt that is no ISO 8601 time", JSON.stringify({ ...BODY, sentAt: "yesterday" })],
    ["U+0000 in the address", JSON.stringify({ ...BODY, address: "ma\u0000in" })],
    ["the address `.`", JSON.stringify({ ...BODY, address: "." })],
    ["the address `..`", JSON.stringify({ ...BODY, address: ".." })],
    ["U+0000 in the text", JSON.stringify({ ...BODY, text: "hel\u0000lo" })],
    [
      "a lone surrogate in the address",
      '{"address":"ma\\ud800in","text":"hello","sentAt":"2026-12-10T09:00:00Z"}',
    ],
    [
      "a lone surrogate in the text",
      '{"address":"main","text":"hel\\udc00lo","sentAt":"2026-12-10T09:00:00Z"}',
    ],
  ])("answers 400 to %s", async (_label, body) => {
    const res = await post({ headers: authed(), body });

    expect(res.status).toBe(400);
    expect(acceptKeyed).not.toHaveBeenCalled();
  });

  it("answers 413 to a body over 64 KiB", async () => {
    const res = await post({
      headers: authed(),
      body: JSON.stringify({ ...BODY, text: "x".repeat(MAX_BODY_BYTES) }),
    });

    expect(res.status).toBe(413);
    expect(acceptKeyed).not.toHaveBeenCalled();
  });

  it.each([
    ["unauthorized", 401],
    ["identity_rejected", 403],
    ["payload_mismatch", 422],
  ] as const)("answers %s with %i", async (kind, status) => {
    acceptKeyed.mockResolvedValue(err({ kind }));

    const res = await post({ headers: authed() });

    expect(res.status).toBe(status);
  });

  it("answers 503 once the server is shutting down", async () => {
    shutdown.abort();

    const res = await post({ headers: authed() });

    expect(res.status).toBe(503);
    expect(acceptKeyed).not.toHaveBeenCalled();
  });

  it("answers 404 to a route it does not serve", async () => {
    const res = await fetch(`${base}/api/direct/nothing`, { headers: authed() });
    expect(res.status).toBe(404);
  });

  describe("strict UTF-8 body", () => {
    it("answers 400 to a body that is not well-formed UTF-8", async () => {
      const body = Buffer.concat([
        Buffer.from('{"address":"main","sentAt":"2026-12-10T09:00:00Z","text":"he'),
        Buffer.from([0xff]),
        Buffer.from('llo"}'),
      ]);
      const outcome = await rawPost(authed({ "content-length": String(body.length) }), [body]);

      expect(outcome).toEqual({ status: 400 });
      expect(acceptKeyed).not.toHaveBeenCalled();
    });

    it("takes a literal U+FFFD, which is well-formed", async () => {
      const res = await post({
        headers: authed(),
        body: JSON.stringify({ ...BODY, text: "he\ufffdllo" }),
      });
      expect(res.status).toBe(202);
    });
  });

  describe("sentAt range", () => {
    it.each([
      ["year 0000", "0000-01-01T00:00:00Z"],
      ["0100-01-01 pushed below the lower bound by its offset", "0100-01-01T00:30:00+01:00"],
      ["9999-12-31 pushed into year 10000 by its offset", "9999-12-31T23:30:00-01:00"],
      ["year 0001, which reads back as 2001", "0001-01-01T00:00:00Z"],
      ["just below the lower bound", "0099-12-31T23:59:59.999Z"],
      ["just above the upper bound", "+010000-01-01T00:00:00.000Z"],
    ])("answers 400 to %s", async (_label, sentAt) => {
      const res = await post({ headers: authed(), body: JSON.stringify({ ...BODY, sentAt }) });

      expect(res.status).toBe(400);
      expect(acceptKeyed).not.toHaveBeenCalled();
    });

    it.each([
      ["the lower bound", "0100-01-01T00:00:00.000Z"],
      ["the upper bound", "9999-12-31T23:59:59.999Z"],
      ["the upper bound by an offset", "9999-12-31T23:59:59.999+00:00"],
    ])("accepts %s", async (_label, sentAt) => {
      const res = await post({ headers: authed(), body: JSON.stringify({ ...BODY, sentAt }) });

      expect(res.status).toBe(202);
      expect(acceptKeyed).toHaveBeenCalledWith(
        expect.anything(),
        "main",
        "hello",
        new Date(sentAt),
        "key-1",
      );
    });
  });
});

const INBOUND_ID = "0190f5a0-0000-7000-8000-000000000000";

describe("GET /api/direct/messages/{inboundMessageId}", () => {
  function getStatus(headers: Record<string, string>, id: string) {
    return fetch(`${base}/api/direct/messages/${id}`, { headers });
  }

  it("answers 200 with the status read under the token's hash", async () => {
    const res = await getStatus({ authorization: `Bearer ${TOKEN}` }, INBOUND_ID);

    expect(res.status).toBe(200);
    expect(DirectStatusSchema.parse(await res.json())).toEqual({ state: "running" });
    expect(directStatus).toHaveBeenCalledWith(hashBearerToken(TOKEN), INBOUND_ID);
  });

  it("answers an answered status with its reply", async () => {
    const answered = { state: "answered", messageId: "m-1", text: "hi" } as const;
    directStatus.mockResolvedValue(ok(answered));

    const res = await getStatus({ authorization: `Bearer ${TOKEN}` }, INBOUND_ID);

    expect(DirectStatusSchema.parse(await res.json())).toEqual(answered);
  });

  it("answers an interrupted status", async () => {
    directStatus.mockResolvedValue(ok({ state: "interrupted" }));

    const res = await getStatus({ authorization: `Bearer ${TOKEN}` }, INBOUND_ID);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ state: "interrupted" });
  });

  it.each([
    ["no Authorization header", {}],
    ["a session cookie alone", { cookie: "__Host-cogmo_session=abc" }],
  ])("answers 401 to %s without reading", async (_label, headers) => {
    const res = await getStatus(headers, INBOUND_ID);

    expect(res.status).toBe(401);
    expect(directStatus).not.toHaveBeenCalled();
  });

  it.each([
    ["unauthorized", 401],
    ["not_found", 404],
  ] as const)("answers %s with %i", async (kind, status) => {
    directStatus.mockResolvedValue(err({ kind }));

    const res = await getStatus({ authorization: `Bearer ${TOKEN}` }, INBOUND_ID);

    expect(res.status).toBe(status);
  });

  it("passes an id that is no UUID through, for the read to answer after the token", async () => {
    directStatus.mockResolvedValue(err({ kind: "not_found" }));

    const res = await getStatus({ authorization: `Bearer ${TOKEN}` }, "nope");

    expect(res.status).toBe(404);
    expect(directStatus).toHaveBeenCalledWith(hashBearerToken(TOKEN), "nope");
  });

  it("serves the status while shutting down", async () => {
    shutdown.abort();

    const res = await getStatus({ authorization: `Bearer ${TOKEN}` }, INBOUND_ID);

    expect(res.status).toBe(200);
  });
});

describe("DELETE /api/direct/sessions/{address}", () => {
  function del(headers: Record<string, string>, address: string) {
    return fetch(`${base}/api/direct/sessions/${address}`, { method: "DELETE", headers });
  }

  it("answers 200 with the closed session's id", async () => {
    const res = await del({ authorization: `Bearer ${TOKEN}` }, "main");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ closedSessionId: "session-1" });
    expect(closeDirectSession).toHaveBeenCalledWith(hashBearerToken(TOKEN), "main");
  });

  it("answers null when no session was active", async () => {
    closeDirectSession.mockResolvedValue(ok({ closedSessionId: null }));

    const res = await del({ authorization: `Bearer ${TOKEN}` }, "main");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ closedSessionId: null });
  });

  it("decodes the percent-encoded address", async () => {
    await del({ authorization: `Bearer ${TOKEN}` }, encodeURIComponent("café/ops ☕"));

    expect(closeDirectSession).toHaveBeenCalledWith(hashBearerToken(TOKEN), "café/ops ☕");
  });

  it.each([
    ["no Authorization header", {}],
    ["a session cookie alone", { cookie: "__Host-cogmo_session=abc" }],
  ])("answers 401 to %s without closing", async (_label, headers) => {
    const res = await del(headers, "main");

    expect(res.status).toBe(401);
    expect(closeDirectSession).not.toHaveBeenCalled();
  });

  it("answers 401 when no active client holds the token", async () => {
    closeDirectSession.mockResolvedValue(err({ kind: "unauthorized" }));

    const res = await del({ authorization: `Bearer ${TOKEN}` }, "main");

    expect(res.status).toBe(401);
  });

  it.each([
    ["malformed percent-encoding", "ma%E0in"],
    ["an address over 200 chars", "a".repeat(201)],
    ["U+0000", "ma%00in"],
    ["a lone surrogate", "ma%ED%A0%80in"],
  ])("answers 400 to %s without closing", async (_label, address) => {
    const res = await del({ authorization: `Bearer ${TOKEN}` }, address);

    expect(res.status).toBe(400);
    expect(closeDirectSession).not.toHaveBeenCalled();
  });

  it.each([".", "..", "%2E", "%2e%2E"])(
    "answers 400 to the dot segment %s, which a URL client cannot send",
    async (segment) => {
      const outcome = await rawRequest("DELETE", `/api/direct/sessions/${segment}`, {
        authorization: `Bearer ${TOKEN}`,
      });

      expect(outcome).toEqual({ status: 400 });
      expect(closeDirectSession).not.toHaveBeenCalled();
    },
  );

  it("takes an address of 200 chars", async () => {
    const res = await del({ authorization: `Bearer ${TOKEN}` }, "a".repeat(200));
    expect(res.status).toBe(200);
  });

  it("answers 503 once the server is shutting down", async () => {
    shutdown.abort();

    const res = await del({ authorization: `Bearer ${TOKEN}` }, "main");

    expect(res.status).toBe(503);
    expect(closeDirectSession).not.toHaveBeenCalled();
  });
});

describe("GET /api/direct/replies", () => {
  function feed(
    query: string,
    headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` },
  ) {
    return fetch(`${base}/api/direct/replies${query}`, { headers });
  }

  /** A poll that waits until its signal aborts, as a long poll with nothing to read does. */
  function pollUntilAborted() {
    poll.mockImplementation(
      (_hash, after, _waitMs, abort) =>
        new Promise((resolve) => {
          const empty = () => resolve(ok({ position: after, replies: [] }));
          if (abort.aborted) empty();
          abort.addEventListener("abort", empty, { once: true });
        }),
    );
  }

  it("answers 200 with the page polled under the token's hash, after and wait", async () => {
    const page = {
      position: 5,
      replies: [
        {
          kind: "reply" as const,
          position: 5,
          address: "main",
          messageId: "0193e3c4-1d2a-7b3c-8d4e-5f6a7b8c9d0e",
          text: "hi",
          images: [{ data: Buffer.from("png").toString("base64"), mediaType: "image/png" }],
          expired: false,
        },
      ],
    };
    poll.mockResolvedValue(ok(page));

    const res = await feed("?after=4&wait=25");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(page);
    expect(poll).toHaveBeenCalledExactlyOnceWith(
      hashBearerToken(TOKEN),
      4,
      25_000,
      expect.any(AbortSignal),
    );
  });

  it("reads from 0 without waiting when after and wait are absent", async () => {
    const res = await feed("");

    expect(res.status).toBe(200);
    expect(poll).toHaveBeenCalledExactlyOnceWith(
      hashBearerToken(TOKEN),
      0,
      0,
      expect.any(AbortSignal),
    );
  });

  it.each([
    ["a negative after", "?after=-1"],
    ["a fractional after", "?after=1.5"],
    ["an after past 15 digits", `?after=${"9".repeat(16)}`],
    ["a wait over 25 s", "?wait=26"],
    ["a negative wait", "?wait=-1"],
    ["a wait that is no number", "?wait=soon"],
  ])("answers 400 to %s", async (_label, query) => {
    const res = await feed(query);

    expect(res.status).toBe(400);
    expect(poll).not.toHaveBeenCalled();
  });

  it("answers 401 with no bearer token, and to a cookie alone", async () => {
    expect((await feed("", {})).status).toBe(401);
    expect((await feed("", { cookie: "__Host-cogmo_session=s" })).status).toBe(401);
    expect(poll).not.toHaveBeenCalled();
  });

  it("answers 401 when the poll finds no active client, at its start or at its cutoff", async () => {
    poll.mockResolvedValue(err({ kind: "unauthorized" }));

    expect((await feed("?after=1")).status).toBe(401);
  });

  it("answers 429 past 16 open polls, and frees a slot when its client disconnects", async () => {
    pollUntilAborted();
    const clients = Array.from({ length: DIRECT_MAX_OPEN_POLLS }, () => new AbortController());
    const open = clients.map((client) =>
      fetch(`${base}/api/direct/replies?wait=25`, {
        headers: { authorization: `Bearer ${TOKEN}` },
        signal: client.signal,
      }).catch(() => null),
    );
    await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(DIRECT_MAX_OPEN_POLLS));

    expect((await feed("")).status).toBe(429);

    expectDefined(clients[0], "the first client").abort();
    await vi.waitFor(async () => {
      poll.mockResolvedValueOnce(ok({ position: 0, replies: [] }));
      expect((await feed("")).status).toBe(200);
    });

    shutdown.abort();
    await Promise.all(open);
  });

  it("frees a disconnected client's slot at once, though its poll has not ended", async () => {
    polls = new DirectPollSlots(1);
    let finish: () => void = () => {};
    const stuck = new Promise<void>((resolve) => {
      finish = resolve;
    });
    // A poll blocked on an object read that has not yet seen its abort.
    poll.mockImplementationOnce(async (_hash, after) => {
      await stuck;
      return ok({ position: after, replies: [] });
    });
    const client = new AbortController();
    const open = fetch(`${base}/api/direct/replies`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: client.signal,
    }).catch(() => null);
    await vi.waitFor(() => expect(poll).toHaveBeenCalledOnce());

    client.abort();

    await vi.waitFor(async () => expect((await feed("")).status).toBe(200));
    finish();
    await open;
  });

  it("answers 503 to a poll that arrives once shutdown has begun", async () => {
    shutdown.abort();

    const res = await feed("?wait=25");

    expect(res.status).toBe(503);
    expect(poll).not.toHaveBeenCalled();
  });

  it("ends the poll of a client whose socket closed before the route saw the request", async () => {
    polls = new DirectPollSlots(1);
    pollUntilAborted();
    const late = createServer((req, res) => {
      // The route runs only once the client's socket has closed.
      req.socket.once("close", () => {
        void handleDirect(req, res, "/api/direct/replies", {
          transport,
          shutdownSignal: shutdown.signal,
          polls,
          feedWriteDeadlineMs: writeDeadlineMs,
        });
      });
    });
    await new Promise<void>((resolve) => late.listen(0, "127.0.0.1", resolve));
    try {
      const client = new AbortController();
      const sent = fetch(`http://127.0.0.1:${(late.address() as AddressInfo).port}/`, {
        headers: { authorization: `Bearer ${TOKEN}` },
        signal: client.signal,
      }).catch(() => null);
      await vi.waitFor(() => expect(late.listening).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 50));
      client.abort();
      await sent;

      await vi.waitFor(() => expect(poll).toHaveBeenCalledOnce());
      const [, , , abort] = expectDefined(poll.mock.calls[0], "the poll");
      expect(abort.aborted).toBe(true);
      expect(polls.acquire()).toBe(true);
    } finally {
      await new Promise<void>((resolve) => late.close(() => resolve()));
    }
  });

  it("answers an empty 200 when shutdown fires as a page with entries comes back", async () => {
    poll.mockImplementationOnce(async () => {
      shutdown.abort();
      return ok({
        position: 9,
        replies: [{ kind: "notice", position: 9, address: "main", text: "late" }],
      });
    });

    const res = await feed("?after=8");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ position: 8, replies: [] });
  });

  it("answers an empty 200 when a read rejects as shutdown fires", async () => {
    // The poll's cutoff transaction, held open, fails once shutdown closes its connection.
    poll.mockImplementationOnce(async () => {
      shutdown.abort();
      throw new Error("connection terminated");
    });

    const res = await feed("?after=3");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ position: 3, replies: [] });
  });

  it("logs a read's unrelated rejection at shutdown by its class alone", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    poll.mockImplementationOnce(async () => {
      shutdown.abort();
      throw new TypeError("text of the reply to main");
    });

    const res = await feed("?after=3");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ position: 3, replies: [] });
    expect(warn).toHaveBeenCalledOnce();
    const [fields] = expectDefined(warn.mock.calls[0], "the warn line");
    expect(fields).toMatchObject({ err: { name: "TypeError" } });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("text of the reply");
    warn.mockRestore();
  });

  it("logs nothing for a read that rejects with the abort itself", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    poll.mockImplementationOnce(async (_token, _after, _wait, abort) => {
      shutdown.abort();
      throw abort.reason;
    });

    const res = await feed("?after=3");

    expect(res.status).toBe(200);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("surfaces a read's rejection when nothing aborted it, and frees the slot", async () => {
    polls = new DirectPollSlots(1);
    poll.mockRejectedValueOnce(new Error("connection terminated"));

    expect((await feed("")).status).toBe(500);
    expect((await feed("")).status).toBe(200);
  });

  it("holds a slot until its response has finished, not when it is handed to the socket", async () => {
    polls = new DirectPollSlots(1);
    // A page larger than the socket buffers, so `end()` returns with bytes still queued.
    poll.mockResolvedValueOnce(
      ok({
        position: 1,
        replies: [
          { kind: "notice", position: 1, address: "main", text: "x".repeat(32 * 1024 * 1024) },
        ],
      }),
    );
    const { port } = server.address() as AddressInfo;
    const slow = connect(port, "127.0.0.1");
    slow.pause();
    slow.write(
      `GET /api/direct/replies HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`,
    );
    try {
      await vi.waitFor(() => expect(poll).toHaveBeenCalledOnce());
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect((await feed("")).status).toBe(429);
    } finally {
      slow.destroy();
    }
    await vi.waitFor(async () => expect((await feed("")).status).toBe(200));
  });

  it("frees the slot of a response its client stopped reading, at the write deadline", async () => {
    polls = new DirectPollSlots(1);
    writeDeadlineMs = 300;
    poll.mockResolvedValueOnce(
      ok({
        position: 1,
        replies: [
          { kind: "notice", position: 1, address: "main", text: "x".repeat(32 * 1024 * 1024) },
        ],
      }),
    );
    const { port } = server.address() as AddressInfo;
    // A reader that stops with its connection open; the test never closes it.
    const stalled = connect(port, "127.0.0.1");
    stalled.on("error", () => undefined);
    stalled.pause();
    stalled.write(
      `GET /api/direct/replies HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`,
    );
    await vi.waitFor(() => expect(poll).toHaveBeenCalledOnce());
    expect((await feed("")).status).toBe(429);

    await vi.waitFor(async () => expect((await feed("")).status).toBe(200), { timeout: 3000 });
    stalled.destroy();
  });

  it("closes a pipelined feed response's connection at the write deadline, with no byte of its page sent", async () => {
    polls = new DirectPollSlots(1);
    writeDeadlineMs = 300;
    poll.mockResolvedValueOnce(
      ok({
        position: 1,
        replies: [{ kind: "notice", position: 1, address: "main", text: "PAGE-MARKER" }],
      }),
    );
    const { port } = server.address() as AddressInfo;
    // The feed poll queues behind a response on the same connection that never ends.
    const pipelined = connect(port, "127.0.0.1");
    pipelined.on("error", () => undefined);
    let received = "";
    pipelined.on("data", (chunk: Buffer) => {
      received += chunk.toString("latin1");
    });
    const closed = new Promise<void>((resolve) => pipelined.once("close", () => resolve()));
    pipelined.write(
      "GET /held HTTP/1.1\r\nHost: x\r\n\r\n" +
        `GET /api/direct/replies HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`,
    );
    await vi.waitFor(() => expect(poll).toHaveBeenCalledOnce());
    try {
      const outcome = await Promise.race([
        closed.then(() => "closed"),
        new Promise((resolve) => setTimeout(() => resolve("open"), 2_000)),
      ]);

      expect(outcome).toBe("closed");
      // Only the held response's head arrived: no status line of the feed's.
      expect(received.match(/HTTP\/1\.1 /g)).toHaveLength(1);
      expect(received).not.toContain("PAGE-MARKER");
      expect((await feed("")).status).toBe(200);
    } finally {
      pipelined.destroy();
    }
  });

  it("ends an open poll with an empty 200 on shutdown", async () => {
    pollUntilAborted();
    const res = feed("?after=7&wait=25");
    await vi.waitFor(() => expect(poll).toHaveBeenCalledOnce());

    shutdown.abort();

    const answered = await res;
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ position: 7, replies: [] });
  });
});
