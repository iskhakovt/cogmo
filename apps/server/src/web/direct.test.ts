import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DirectStatusSchema } from "@cogmo/contracts";
import { err, ok } from "neverthrow";
import { afterAll, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { mockTransport } from "../test/factories.js";
import type { Transport } from "../transport/transport.js";
import { hashBearerToken } from "../util/bearer-token.js";
import { MAX_BODY_BYTES } from "./body.js";
import { handleDirect } from "./direct.js";

const TOKEN = "client-token";
const BODY = { address: "main", text: "hello", sentAt: "2026-12-10T09:00:00.123+01:00" };

let server: Server;
let base: string;
let transport: Transport;
let acceptKeyed: Mock<Transport["acceptKeyed"]>;
let directStatus: Mock<Transport["directStatus"]>;
let closeDirectSession: Mock<Transport["closeDirectSession"]>;
let shutdown: AbortController;

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?", 1)[0] ?? "/";
    void handleDirect(req, res, path, { transport, shutdownSignal: shutdown.signal });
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
  transport = mockTransport({ acceptKeyed, directStatus, closeDirectSession });
  shutdown = new AbortController();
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
