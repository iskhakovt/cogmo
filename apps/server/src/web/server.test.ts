import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { DirectStatus } from "@cogmo/contracts";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { DrizzleAgentStore } from "../agent/store/index.js";
import type { Database, Transactor } from "../db/index.js";
import type { CheckResult, LivenessReadings } from "../liveness/registry.js";
import { logger } from "../logger.js";
import { expectDefined, resolvesWithin } from "../test/assertions.js";
import { failedStatement } from "../test/database-error.js";
import { mockTransportDeep } from "../test/factories.js";
import { captureLogLines } from "../test/log-lines.js";
import { createTestDatabase } from "../test/pglite.js";
import { WebStreamRegistry } from "../transport/adapters/web/stream-registry.js";
import type { CloseSessionOutcome } from "../transport/store/index.js";
import { sessionCookieName } from "./auth/cookies.js";
import type { webRouter } from "./rpc/router.js";
import { createWebServer, startWebServer, type WebServer } from "./server.js";
import { hashSessionToken } from "./session/token.js";
import { DrizzleWebSessionStore, type WebSessionStore } from "./store/index.js";
import { webSessions } from "./store/schema.js";

const VALID_TOKEN = "secret-token";

const T0 = "2026-11-19T09:00:15.000Z";

/** The registry's last tick, as a test sets it. */
let checkResults: ReadonlyArray<CheckResult> = [];
const liveness: LivenessReadings = {
  status: () => (checkResults.some(({ reading }) => reading.status === "warn") ? "warn" : "pass"),
  results: () => checkResults,
};

const WARNING: CheckResult = {
  check: "telegram:polling",
  componentId: "channel-1",
  reading: {
    status: "warn",
    reason: "failed",
    output: "failed: the platform refused the channel's credentials (401)",
    observedValue: 412,
    detail: "Unauthorized",
  },
  time: T0,
};

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let server: Server;
let base: string;
let ownerUserId: string;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  const agentStore = new DrizzleAgentStore();
  ownerUserId = await tx(async (trx) => (await agentStore.createUser(trx)).id);

  ({ server } = createWebServer({
    webTransport: mockTransportDeep({ models: { list: async () => ["gpt", "claude"] } }),
    directTransport: null,
    webSessionStore: new DrizzleWebSessionStore(),
    webStreamRegistry: new WebStreamRegistry(),
    liveness,
    runInTx: tx,
    verifyLoginToken: (candidate) => candidate === VALID_TOKEN,
    ownerUserId,
    sessionTtlDays: 30,
    cookieSecure: true,
    staticRoot: "/nonexistent-cogmo-dist",
    webDevAllowOrigin: null,
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  // Only sessions — keep the owner user the server's deps are bound to.
  await db.delete(webSessions);
  checkResults = [];
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await close();
});

/** Headers a same-origin browser fetch would carry on a state-changing JSON request. */
function jsonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { "content-type": "application/json", "sec-fetch-site": "same-origin", ...extra };
}

/** Log in and return the `name=value` cookie pair for reuse as a Cookie header. */
async function login(): Promise<string> {
  const res = await fetch(`${base}/api/session`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ token: VALID_TOKEN }),
  });
  expect(res.status).toBe(200);
  const setCookie = expectDefined(res.headers.get("set-cookie"), "set-cookie header");
  return expectDefined(setCookie.split(";")[0], "cookie pair");
}

/** An oRPC client whose fetch injects the same-origin marker + an optional cookie. */
function rpcClient(cookie?: string): RouterClient<typeof webRouter> {
  const link = new RPCLink({
    url: `${base}/rpc`,
    // Browsers set Sec-Fetch-Site automatically on same-origin requests; node
    // doesn't, and EventSource/fetch can't carry the session cookie cross-test,
    // so inject both while preserving oRPC's method + body by cloning the Request.
    fetch: (request) => {
      const headers = new Headers(request.headers);
      headers.set("sec-fetch-site", "same-origin");
      if (cookie) headers.set("cookie", cookie);
      return globalThis.fetch(new Request(request, { headers }));
    },
  });
  return createORPCClient(link);
}

describe("web server", () => {
  it("serves the health route (promoted, unauthenticated) with the full body shape", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/health+json");
    // The IETF health+json contract: status + version + description + notes
    // (node version + start time).
    expect(await res.json()).toMatchObject({
      status: "pass",
      description: "cogmo",
      version: expect.any(String),
      notes: expect.arrayContaining([
        expect.stringMatching(/^node: /),
        expect.stringMatching(/^startedAt: /),
      ]),
    });
  });

  describe("GET /health", () => {
    const PASSING: CheckResult = {
      check: "crons:heartbeat",
      componentId: "scheduled-task-ticker",
      reading: { status: "pass", observedValue: 23 },
      time: T0,
    };

    it("answers the public status without checks, uncached, when a check warns", async () => {
      checkResults = [WARNING];

      const res = await fetch(`${base}/health`);

      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = await res.json();
      expect(body).toMatchObject({ status: "warn" });
      expect(body).not.toHaveProperty("checks");
    });

    it("answers HEAD with the health headers and no body", async () => {
      const res = await fetch(`${base}/health`, { method: "HEAD" });

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/health+json");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe("");
    });

    it("answers pass with no checks registered", async () => {
      const res = await fetch(`${base}/health`, { headers: { cookie: await login() } });

      expect(await res.json()).toMatchObject({ status: "pass", checks: {} });
    });

    it("adds the checks for a valid session, grouped by check, with no detail", async () => {
      checkResults = [WARNING, PASSING];

      const res = await fetch(`${base}/health`, { headers: { cookie: await login() } });

      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = await res.json();
      expect(body).toMatchObject({ status: "warn" });
      expect(body).toHaveProperty("checks", {
        "telegram:polling": [
          {
            componentId: "channel-1",
            componentType: "component",
            status: "warn",
            reason: "failed",
            observedValue: 412,
            observedUnit: "s",
            time: "2026-11-19T09:00:15.000Z",
            output: "failed: the platform refused the channel's credentials (401)",
          },
        ],
        "crons:heartbeat": [
          {
            componentId: "scheduled-task-ticker",
            componentType: "component",
            status: "pass",
            observedValue: 23,
            observedUnit: "s",
            time: "2026-11-19T09:00:15.000Z",
          },
        ],
      });
      expect(JSON.stringify(body)).not.toContain("Unauthorized");
    });

    it("answers the public body for a cookie that names no session", async () => {
      checkResults = [WARNING];

      const res = await fetch(`${base}/health`, {
        headers: { cookie: `${sessionCookieName(true)}=not-a-session` },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).not.toHaveProperty("checks");
    });

    describe("with a session lookup that doesn't resolve", () => {
      let lookupServer: Server;
      let lookupBase: string;
      const findValidByTokenHash = vi.fn<WebSessionStore["findValidByTokenHash"]>();

      beforeAll(async () => {
        const webSessionStore = mock<WebSessionStore>({ findValidByTokenHash });
        // A lookup that never settles would hold a PGlite transaction open for the rest of the file.
        const fakeRunInTx: Transactor = (cb) => cb({ __mockTx: true } as never);
        ({ server: lookupServer } = createWebServer({
          webTransport: null,
          directTransport: null,
          webSessionStore,
          webStreamRegistry: new WebStreamRegistry(),
          liveness,
          runInTx: fakeRunInTx,
          verifyLoginToken: () => false,
          ownerUserId,
          sessionTtlDays: 30,
          cookieSecure: true,
          staticRoot: "/nonexistent-cogmo-dist",
          webDevAllowOrigin: null,
        }));
        await new Promise<void>((resolve) => lookupServer.listen(0, "127.0.0.1", resolve));
        const address = lookupServer.address();
        if (address === null || typeof address === "string")
          throw new Error("expected a TCP address");
        lookupBase = `http://127.0.0.1:${address.port}`;
      });

      afterAll(async () => {
        await new Promise<void>((resolve) => lookupServer.close(() => resolve()));
      });

      it("answers the public body when the lookup rejects", async () => {
        const tokenHash = hashSessionToken("some-token");
        findValidByTokenHash.mockRejectedValueOnce(failedStatement([tokenHash], "57014"));
        const lines = captureLogLines("warn");

        const res = await fetch(`${lookupBase}/health`, {
          headers: { cookie: `${sessionCookieName(true)}=some-token` },
        });

        expect(res.status).toBe(200);
        expect(await res.json()).not.toHaveProperty("checks");
        expect(lines()).toEqual([
          expect.objectContaining({
            msg: expect.stringContaining("session lookup failed"),
            err: expect.objectContaining({ name: "DrizzleQueryError", code: "57014" }),
          }),
        ]);
        expect(JSON.stringify(lines())).not.toContain(tokenHash);
      });

      it("answers the public body when the lookup passes its deadline", async () => {
        findValidByTokenHash.mockReturnValueOnce(new Promise(() => {}));
        const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
        try {
          const started = performance.now();
          const res = await fetch(`${lookupBase}/health`, {
            headers: { cookie: `${sessionCookieName(true)}=some-token` },
          });

          expect(res.status).toBe(200);
          expect(await res.json()).not.toHaveProperty("checks");
          expect(performance.now() - started).toBeGreaterThanOrEqual(1_900);
        } finally {
          warn.mockRestore();
        }
      });

      it("answers HEAD without waiting on the lookup", async () => {
        findValidByTokenHash.mockReturnValueOnce(new Promise(() => {}));
        const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
        try {
          const started = performance.now();
          const res = await fetch(`${lookupBase}/health`, {
            method: "HEAD",
            headers: { cookie: `${sessionCookieName(true)}=some-token` },
          });

          expect(res.status).toBe(200);
          expect(res.headers.get("content-type")).toBe("application/health+json");
          expect(performance.now() - started).toBeLessThan(1_000);
          expect(findValidByTokenHash).not.toHaveBeenCalled();
        } finally {
          warn.mockRestore();
          findValidByTokenHash.mockReset();
        }
      });
    });
  });

  it("404s unknown paths when no SPA dist is present", async () => {
    expect((await fetch(`${base}/somewhere`)).status).toBe(404);
  });

  describe("POST /api/session", () => {
    it("rejects a wrong token with no cookie", async () => {
      const res = await fetch(`${base}/api/session`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ token: "wrong" }),
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("set-cookie")).toBeNull();
    });

    it("mints a hardened cookie for the right token", async () => {
      const res = await fetch(`${base}/api/session`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ token: VALID_TOKEN }),
      });
      expect(res.status).toBe(200);
      const cookie = expectDefined(res.headers.get("set-cookie"), "set-cookie");
      expect(cookie).toContain("__Host-session=");
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Strict");
      expect(cookie).toContain("Secure");
    });

    it("403s a non-JSON content-type (CSRF)", async () => {
      const res = await fetch(`${base}/api/session`, {
        method: "POST",
        headers: jsonHeaders({ "content-type": "text/plain" }),
        body: JSON.stringify({ token: VALID_TOKEN }),
      });
      expect(res.status).toBe(403);
    });

    it("413s an oversized body (unauthenticated DoS guard)", async () => {
      const res = await fetch(`${base}/api/session`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ token: "x".repeat(70 * 1024) }),
      });
      expect(res.status).toBe(413);
    });

    it("400s a malformed JSON body", async () => {
      const res = await fetch(`${base}/api/session`, {
        method: "POST",
        headers: jsonHeaders(),
        body: "{not valid json",
      });
      expect(res.status).toBe(400);
    });
  });

  describe("/rpc (gated)", () => {
    it("401s an RPC call with no cookie (fail-closed)", async () => {
      await expect(rpcClient().models.list()).rejects.toThrow();
    });

    it("returns the namespace read behind a valid cookie (acceptance)", async () => {
      const cookie = await login();
      expect(await rpcClient(cookie).models.list()).toEqual(["gpt", "claude"]);
    });

    it("403s a state-changing RPC POST with no same-origin proof (CSRF)", async () => {
      const cookie = await login();
      const res = await fetch(`${base}/rpc/models/list`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: "{}",
      });
      expect(res.status).toBe(403);
    });

    it("takes an answer to a question by POST alone, since a GET skips the CSRF check", async () => {
      const cookie = await login();
      const data = encodeURIComponent(JSON.stringify({ json: { code: "plan2:t:approve" } }));
      const res = await fetch(`${base}/rpc/questions/answer?data=${data}`, { headers: { cookie } });
      expect(res.status).toBe(405);
    });

    it("503s behind a valid cookie when the web channel isn't provisioned", async () => {
      // Separate server with no web-scoped Transport (web channel unprovisioned).
      const { server: server503 } = createWebServer({
        webTransport: null,
        directTransport: null,
        webSessionStore: new DrizzleWebSessionStore(),
        webStreamRegistry: new WebStreamRegistry(),
        liveness,
        runInTx: tx,
        verifyLoginToken: (candidate) => candidate === VALID_TOKEN,
        ownerUserId,
        sessionTtlDays: 30,
        cookieSecure: true,
        staticRoot: "/nonexistent-cogmo-dist",
        webDevAllowOrigin: null,
      });
      await new Promise<void>((resolve) => server503.listen(0, "127.0.0.1", resolve));
      const base503 = `http://127.0.0.1:${(server503.address() as AddressInfo).port}`;
      try {
        const loginRes = await fetch(`${base503}/api/session`, {
          method: "POST",
          headers: jsonHeaders(),
          body: JSON.stringify({ token: VALID_TOKEN }),
        });
        const setCookie = expectDefined(loginRes.headers.get("set-cookie"), "set-cookie");
        const cookie = expectDefined(setCookie.split(";")[0], "cookie pair");
        // Gate passes (valid cookie); the null Transport is what surfaces 503.
        const res = await fetch(`${base503}/rpc/models/list`, {
          headers: { cookie, "sec-fetch-site": "same-origin" },
        });
        expect(res.status).toBe(503);
      } finally {
        await new Promise<void>((resolve) => server503.close(() => resolve()));
      }
    });
  });

  describe("DELETE /api/session (logout)", () => {
    it("clears the cookie and invalidates the session", async () => {
      const cookie = await login();
      const res = await fetch(`${base}/api/session`, {
        method: "DELETE",
        headers: { "sec-fetch-site": "same-origin", cookie },
      });
      expect(res.status).toBe(204);
      expect(expectDefined(res.headers.get("set-cookie"), "clear cookie")).toContain("Max-Age=0");
      // The deleted session no longer authenticates.
      await expect(rpcClient(cookie).models.list()).rejects.toThrow();
    });
  });

  it("401s an expired session cookie", async () => {
    await tx((trx) =>
      new DrizzleWebSessionStore().create(trx, {
        tokenHash: hashSessionToken("expired-raw"),
        userId: ownerUserId,
        expiresAt: new Date(Date.now() - 1000),
      }),
    );
    await expect(rpcClient("__Host-session=expired-raw").models.list()).rejects.toThrow();
  });

  it("startWebServer rejects on a bind failure instead of crashing", async () => {
    // Occupy a port, then start the web server on the same one -> EADDRINUSE.
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const port = (blocker.address() as AddressInfo).port;
    try {
      await expect(
        startWebServer({
          webTransport: null,
          directTransport: null,
          webSessionStore: new DrizzleWebSessionStore(),
          webStreamRegistry: new WebStreamRegistry(),
          liveness,
          runInTx: tx,
          verifyLoginToken: () => false,
          ownerUserId,
          sessionTtlDays: 30,
          cookieSecure: true,
          staticRoot: "/nonexistent-cogmo-dist",
          webDevAllowOrigin: null,
          host: "127.0.0.1",
          port,
        }),
      ).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

describe("web chat routes", () => {
  let chatWeb: WebServer;
  let chatServer: Server;
  let chatBase: string;
  let chatRegistry: WebStreamRegistry;
  let transport: ReturnType<typeof mockTransportDeep>;

  const session = {
    id: "sess-1",
    channelId: "ch-1",
    platformAddress: "tab-1",
    conversationId: "conv-1",
    status: "active" as const,
    receive: "all" as const,
  };

  /** Start a chat server with a fresh registry + transport mock (default or overridden). */
  async function start(overrides: Parameters<typeof mockTransportDeep>[0] = {}): Promise<void> {
    chatRegistry = new WebStreamRegistry();
    transport = mockTransportDeep(overrides);
    chatWeb = createWebServer({
      webTransport: transport,
      directTransport: null,
      webSessionStore: new DrizzleWebSessionStore(),
      webStreamRegistry: chatRegistry,
      liveness,
      runInTx: tx,
      verifyLoginToken: (candidate) => candidate === VALID_TOKEN,
      ownerUserId,
      sessionTtlDays: 30,
      cookieSecure: true,
      staticRoot: "/nonexistent-cogmo-dist",
      webDevAllowOrigin: null,
    });
    chatServer = chatWeb.server;
    await new Promise<void>((resolve) => chatServer.listen(0, "127.0.0.1", resolve));
    chatBase = `http://127.0.0.1:${(chatServer.address() as AddressInfo).port}`;
  }

  afterEach(async () => {
    if (!chatServer) return;
    const closing = chatServer.listening
      ? new Promise<void>((resolve) => chatServer.close(() => resolve()))
      : Promise.resolve();
    chatServer.closeAllConnections();
    await closing;
  });

  it("creates a conversation and returns its id", async () => {
    await start();
    const cookie = await login();
    const res = await fetch(`${chatBase}/api/chat?tab=tab-1`, {
      method: "POST",
      headers: jsonHeaders({ cookie }),
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ conversationId: "conv-1" });
    // A conversation row only; the stream open binds the tab to it.
    expect(transport.conversations.create).toHaveBeenCalledWith("tab-1", expect.any(String), {
      isPrivate: true,
    });
    expect(transport.createConversation).not.toHaveBeenCalled();
    expect(transport.closeSession).not.toHaveBeenCalled();
  });

  it("leaves the tab's live stream session alone, so an in-flight reply there still lands", async () => {
    await start({ resolveSession: vi.fn().mockResolvedValue(session) });
    const cookie = await login();
    const res = await fetch(`${chatBase}/api/chat?tab=tab-1`, {
      method: "POST",
      headers: jsonHeaders({ cookie }),
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(transport.closeSession).not.toHaveBeenCalled();
    expect(transport.resumeConversation).not.toHaveBeenCalled();
  });

  it("emits a user turn to the resolved session (202)", async () => {
    await start({ resolveSession: vi.fn().mockResolvedValue(session) });
    const cookie = await login();
    const res = await fetch(`${chatBase}/api/chat/conv-1?tab=tab-1`, {
      method: "POST",
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ text: "hello" }),
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ inboundId: "inbound-1" });
    expect(transport.emit).toHaveBeenCalledWith("sess-1", "hello", expect.any(Date));
  });

  it("409s a send when the tab has no open session", async () => {
    await start({ resolveSession: vi.fn().mockResolvedValue(null) });
    const cookie = await login();
    const res = await fetch(`${chatBase}/api/chat/conv-1?tab=tab-1`, {
      method: "POST",
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ text: "hi" }),
    });
    expect(res.status).toBe(409);
  });

  it("409s a send when emit reports the session vanished (race)", async () => {
    await start({
      resolveSession: vi.fn().mockResolvedValue(session),
      emit: vi.fn().mockResolvedValue(err({ code: "session_not_found", sessionId: "sess-1" })),
    });
    const cookie = await login();
    const res = await fetch(`${chatBase}/api/chat/conv-1?tab=tab-1`, {
      method: "POST",
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ text: "hi" }),
    });
    expect(res.status).toBe(409);
  });

  it("409s a send when the session points at a different conversation", async () => {
    await start({
      resolveSession: vi.fn().mockResolvedValue({ ...session, conversationId: "conv-other" }),
    });
    const cookie = await login();
    const res = await fetch(`${chatBase}/api/chat/conv-1?tab=tab-1`, {
      method: "POST",
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ text: "hi" }),
    });
    expect(res.status).toBe(409);
  });

  it("400s a send with a missing tab or empty body", async () => {
    await start({ resolveSession: vi.fn().mockResolvedValue(session) });
    const cookie = await login();
    const noTab = await fetch(`${chatBase}/api/chat/conv-1`, {
      method: "POST",
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ text: "hi" }),
    });
    expect(noTab.status).toBe(400);
    const noText = await fetch(`${chatBase}/api/chat/conv-1?tab=tab-1`, {
      method: "POST",
      headers: jsonHeaders({ cookie }),
      body: "{}",
    });
    expect(noText.status).toBe(400);
  });

  it("opens an SSE stream that registers the tab and emits a ready frame", async () => {
    await start();
    const cookie = await login();
    const ac = new AbortController();
    const res = await fetch(`${chatBase}/api/chat/conv-1/stream?tab=tab-1`, {
      headers: { cookie, "sec-fetch-site": "same-origin" },
      signal: ac.signal,
    });
    try {
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      const reader = expectDefined(res.body, "sse body").getReader();
      const first = await reader.read();
      const text = new TextDecoder().decode(expectDefined(first.value, "first frame"));
      expect(text).toContain("event: ready");
      expect(chatRegistry.size).toBe(1);
      await reader.cancel();
    } finally {
      ac.abort();
    }
  });

  it("closes the session and deregisters the tab when the stream drops", async () => {
    await start();
    const cookie = await login();
    const ac = new AbortController();
    const res = await fetch(`${chatBase}/api/chat/conv-1/stream?tab=tab-1`, {
      headers: { cookie, "sec-fetch-site": "same-origin" },
      signal: ac.signal,
    });
    const reader = expectDefined(res.body, "sse body").getReader();
    await reader.read(); // stream established + tab registered
    expect(chatRegistry.size).toBe(1);
    await reader.cancel();
    ac.abort();
    // The server's res `close` fires once the socket drops -> cleanup runs.
    await vi.waitFor(() => {
      expect(transport.closeSession).toHaveBeenCalledWith("session-resumed");
      expect(chatRegistry.size).toBe(0);
    });
  });

  it("close() ends open streams instead of waiting out the drain", async () => {
    await start();
    const cookie = await login();
    const res = await fetch(`${chatBase}/api/chat/conv-1/stream?tab=tab-1`, {
      headers: { cookie, "sec-fetch-site": "same-origin" },
    });
    const reader = expectDefined(res.body, "sse body").getReader();
    await reader.read(); // stream established + tab registered

    await resolvesWithin(chatWeb.close(10_000), 2_500, "the server to close");

    // A clean end, not a reset: eventsource-client reconnects after either,
    // but a reset surfaces as a network error.
    let chunk = await reader.read();
    while (!chunk.done) chunk = await reader.read();
    expect(chatRegistry.size).toBe(0);
    expect(transport.closeSession).toHaveBeenCalledTimes(1);
    expect(transport.closeSession).toHaveBeenCalledWith("session-resumed");
  });

  it("close() waits for the session closes of the streams it ends", async () => {
    const sessionClosed = Promise.withResolvers<CloseSessionOutcome>();
    await start({ closeSession: vi.fn(() => sessionClosed.promise) });
    const cookie = await login();
    const res = await fetch(`${chatBase}/api/chat/conv-1/stream?tab=tab-1`, {
      headers: { cookie, "sec-fetch-site": "same-origin" },
    });
    await expectDefined(res.body, "sse body").getReader().read();
    let closed = false;

    const closing = chatWeb.close(3_000).then(() => {
      closed = true;
    });
    await vi.waitFor(() => expect(chatServer.listening).toBe(false));
    // Well past the server closing, which takes one reap interval.
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(transport.closeSession).toHaveBeenCalledWith("session-resumed");
    expect(closed).toBe(false);
    sessionClosed.resolve({ kind: "closed" });
    await resolvesWithin(closing, 2_500, "close");
  });

  it("close() returns once a request that finishes during the drain has answered", async () => {
    // Answers 404 about 100 ms into the drain, leaving an idle keep-alive connection.
    await start({
      resumeConversation: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return err({ code: "conversation_not_found" as const });
      }),
    });
    const cookie = await login();
    const answered = fetch(`${chatBase}/api/chat/conv-1/stream?tab=tab-1`, {
      headers: { cookie, "sec-fetch-site": "same-origin" },
    }).then((res) => res.status);
    await vi.waitFor(() => expect(transport.resumeConversation).toHaveBeenCalled());
    const warn = vi.spyOn(logger, "warn");
    try {
      const started = performance.now();
      await chatWeb.close(3_000);
      const elapsed = performance.now() - started;

      expect(await answered).toBe(404);
      expect(elapsed).toBeLessThan(1_000);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("close() closes the connection of a request that outlives the drain", async () => {
    // The stream route waits on the resume before it answers.
    await start({ resumeConversation: vi.fn(() => new Promise<never>(() => {})) });
    const cookie = await login();
    const hung = fetch(`${chatBase}/api/chat/conv-1/stream?tab=tab-1`, {
      headers: { cookie, "sec-fetch-site": "same-origin" },
    }).then(
      () => "answered",
      () => "reset",
    );
    await vi.waitFor(() => expect(transport.resumeConversation).toHaveBeenCalled());

    await resolvesWithin(chatWeb.close(100), 2_500, "the server to close");

    expect(await hung).toBe("reset");
  });

  it("401s the stream without a session cookie (fail-closed)", async () => {
    await start();
    const res = await fetch(`${chatBase}/api/chat/conv-1/stream?tab=tab-1`, {
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(res.status).toBe(401);
  });

  it("403s a create with a non-JSON content-type (CSRF)", async () => {
    await start();
    const res = await fetch(`${chatBase}/api/chat?tab=tab-1`, {
      method: "POST",
      headers: jsonHeaders({ "content-type": "text/plain" }),
      body: "{}",
    });
    expect(res.status).toBe(403);
  });
});

describe("dev CORS (WEB_DEV_ALLOW_ORIGIN)", () => {
  const DEV_ORIGIN = "http://localhost:5173";
  let corsServer: Server;
  let corsBase: string;

  beforeAll(async () => {
    ({ server: corsServer } = createWebServer({
      webTransport: mockTransportDeep(),
      directTransport: null,
      webSessionStore: new DrizzleWebSessionStore(),
      webStreamRegistry: new WebStreamRegistry(),
      liveness,
      runInTx: tx,
      verifyLoginToken: (candidate) => candidate === VALID_TOKEN,
      ownerUserId,
      sessionTtlDays: 30,
      cookieSecure: true,
      staticRoot: "/nonexistent-cogmo-dist",
      webDevAllowOrigin: DEV_ORIGIN,
    }));
    await new Promise<void>((resolve) => corsServer.listen(0, "127.0.0.1", resolve));
    corsBase = `http://127.0.0.1:${(corsServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => corsServer.close(() => resolve()));
  });

  it("answers a matching Origin with credentialed CORS headers", async () => {
    const res = await fetch(`${corsBase}/health`, { headers: { origin: DEV_ORIGIN } });
    expect(res.headers.get("access-control-allow-origin")).toBe(DEV_ORIGIN);
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("omits CORS for a non-allowed Origin", async () => {
    const res = await fetch(`${corsBase}/health`, { headers: { origin: "http://evil.example" } });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers an OPTIONS preflight with 204 + CORS", async () => {
    const res = await fetch(`${corsBase}/health`, {
      method: "OPTIONS",
      headers: { origin: DEV_ORIGIN, "access-control-request-method": "GET" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(DEV_ORIGIN);
    expect(res.headers.get("access-control-allow-methods")).toContain("GET");
  });

  it("reflects the requested headers on the OPTIONS preflight", async () => {
    const res = await fetch(`${corsBase}/health`, {
      method: "OPTIONS",
      headers: {
        origin: DEV_ORIGIN,
        "access-control-request-method": "GET",
        "access-control-request-headers": "x-custom, content-type",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-headers")).toBe("x-custom, content-type");
  });

  it("does not short-circuit a non-allowed origin's OPTIONS to 204", async () => {
    const res = await fetch(`${corsBase}/health`, {
      method: "OPTIONS",
      headers: { origin: "http://evil.example", "access-control-request-method": "GET" },
    });
    expect(res.status).not.toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("the same-origin (prod) server adds no CORS even with an Origin", async () => {
    const res = await fetch(`${base}/health`, { headers: { origin: DEV_ORIGIN } });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("tolerates a trailing slash in the configured origin", async () => {
    const { server: slashServer } = createWebServer({
      webTransport: mockTransportDeep(),
      directTransport: null,
      webSessionStore: new DrizzleWebSessionStore(),
      webStreamRegistry: new WebStreamRegistry(),
      liveness,
      runInTx: tx,
      verifyLoginToken: (candidate) => candidate === VALID_TOKEN,
      ownerUserId,
      sessionTtlDays: 30,
      cookieSecure: true,
      staticRoot: "/nonexistent-cogmo-dist",
      webDevAllowOrigin: `${DEV_ORIGIN}/`,
    });
    await new Promise<void>((resolve) => slashServer.listen(0, "127.0.0.1", resolve));
    const slashBase = `http://127.0.0.1:${(slashServer.address() as AddressInfo).port}`;
    try {
      const res = await fetch(`${slashBase}/health`, { headers: { origin: DEV_ORIGIN } });
      expect(res.headers.get("access-control-allow-origin")).toBe(DEV_ORIGIN);
    } finally {
      await new Promise<void>((resolve) => slashServer.close(() => resolve()));
    }
  });
});

describe("/api/direct/ dispatch", () => {
  async function withServer(
    directTransport: ReturnType<typeof mockTransportDeep> | null,
    body: (base: string) => Promise<void>,
  ): Promise<void> {
    const { server: direct } = createWebServer({
      webTransport: mockTransportDeep(),
      directTransport,
      webSessionStore: new DrizzleWebSessionStore(),
      webStreamRegistry: new WebStreamRegistry(),
      liveness,
      runInTx: tx,
      verifyLoginToken: (candidate) => candidate === VALID_TOKEN,
      ownerUserId,
      sessionTtlDays: 30,
      cookieSecure: true,
      staticRoot: "/nonexistent-cogmo-dist",
      webDevAllowOrigin: null,
    });
    await new Promise<void>((resolve) => direct.listen(0, "127.0.0.1", resolve));
    try {
      await body(`http://127.0.0.1:${(direct.address() as AddressInfo).port}`);
    } finally {
      await new Promise<void>((resolve) => direct.close(() => resolve()));
    }
  }

  const ACCEPT = {
    method: "POST",
    body: JSON.stringify({ address: "main", text: "hi", sentAt: T0 }),
  } as const;

  it("serves a POST with no Origin, Sec-Fetch-Site or Content-Type ahead of the CSRF gate", async () => {
    const transport = mockTransportDeep();
    await withServer(transport, async (directBase) => {
      const res = await fetch(`${directBase}/api/direct/messages`, {
        ...ACCEPT,
        headers: { authorization: "Bearer t", "idempotency-key": "k" },
      });
      expect(res.status).toBe(202);
      expect(transport.acceptKeyed).toHaveBeenCalledOnce();
    });
  });

  it("serves a DELETE with no Origin or Sec-Fetch-Site ahead of the CSRF gate", async () => {
    const transport = mockTransportDeep();
    await withServer(transport, async (directBase) => {
      const res = await fetch(`${directBase}/api/direct/sessions/main`, {
        method: "DELETE",
        headers: { authorization: "Bearer t" },
      });
      expect(res.status).toBe(200);
      expect(transport.closeDirectSession).toHaveBeenCalledOnce();
    });
  });

  it("logs a failed close by its route template, never its address", async () => {
    const transport = mockTransportDeep();
    vi.mocked(transport.closeDirectSession).mockRejectedValue(new Error("boom"));
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    try {
      await withServer(transport, async (directBase) => {
        const res = await fetch(`${directBase}/api/direct/sessions/private-chat?x=1`, {
          method: "DELETE",
          headers: { authorization: "Bearer t" },
        });
        expect(res.status).toBe(500);
      });
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ url: "/api/direct/sessions/{address}" }),
        "web request handler failed",
      );
      expect(JSON.stringify(error.mock.calls)).not.toContain("private-chat");
    } finally {
      error.mockRestore();
    }
  });

  it.each([
    ["a failed statement", failedStatement(["private-chat"], "23505"), { code: "23505" }],
    ["any other error", new TypeError("no session at private-chat"), { name: "TypeError" }],
  ])("logs %s without its text", async (_case, failure, fields) => {
    const transport = mockTransportDeep();
    vi.mocked(transport.closeDirectSession).mockRejectedValue(failure);
    const lines = captureLogLines("error");

    await withServer(transport, async (directBase) => {
      const res = await fetch(`${directBase}/api/direct/sessions/other`, {
        method: "DELETE",
        headers: { authorization: "Bearer t" },
      });
      expect(res.status).toBe(500);
    });

    expect(lines()).toEqual([
      expect.objectContaining({
        msg: "web request handler failed",
        err: expect.objectContaining(fields),
        url: "/api/direct/sessions/{address}",
      }),
    ]);
    expect(JSON.stringify(lines())).not.toContain("private-chat");
  });

  it("answers 500 to a status outside the DirectStatus contract", async () => {
    const transport = mockTransportDeep();
    // Intentionally invalid: a state the contract does not name.
    const bogus = { state: "bogus" } as unknown as DirectStatus;
    vi.mocked(transport.directStatus).mockResolvedValue(ok(bogus));
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    try {
      await withServer(transport, async (directBase) => {
        const res = await fetch(
          `${directBase}/api/direct/messages/0190f5a0-0000-7000-8000-000000000000`,
          { headers: { authorization: "Bearer t" } },
        );
        expect(res.status).toBe(500);
      });
    } finally {
      error.mockRestore();
    }
  });

  it("answers 401 to a valid session cookie without a bearer token", async () => {
    const transport = mockTransportDeep();
    await withServer(transport, async (directBase) => {
      const loginRes = await fetch(`${directBase}/api/session`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ token: VALID_TOKEN }),
      });
      const setCookie = expectDefined(loginRes.headers.get("set-cookie"), "set-cookie");
      const cookie = expectDefined(setCookie.split(";")[0], "cookie pair");

      const res = await fetch(`${directBase}/api/direct/messages`, {
        ...ACCEPT,
        headers: jsonHeaders({ cookie, "idempotency-key": "k" }),
      });
      expect(res.status).toBe(401);
      expect(transport.acceptKeyed).not.toHaveBeenCalled();
    });
  });

  it("answers 503 when no Direct channel is provisioned", async () => {
    await withServer(null, async (directBase) => {
      const res = await fetch(`${directBase}/api/direct/messages`, {
        ...ACCEPT,
        headers: { authorization: "Bearer t", "idempotency-key": "k" },
      });
      expect(res.status).toBe(503);
    });
  });
});
