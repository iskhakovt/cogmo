import { mkdtemp, rm } from "node:fs/promises";
import type * as http from "node:http";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import {
  type FakeDockerDaemon,
  respondJson,
  startFakeDockerDaemon,
} from "../../test/fake-docker-daemon.js";
import type { ProxyRejection } from "./rejection.js";
import { type ForwardingTask, forwardUpgrade } from "./upgrade-forward.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../logger.js", () => ({ logger: { child: () => log } }));

const EXEC_ID = "e".repeat(64);
const START = `/exec/${EXEC_ID}/start`;

let baseDir: string;
let daemon: FakeDockerDaemon;
/** Closes a server that took the fake daemon's place. */
let closeServer: (() => Promise<void>) | undefined;

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "cogmo-proxy-upgrade-forward-"));
  daemon = await startFakeDockerDaemon(join(baseDir, "docker.sock"), (_req, res) =>
    respondJson(res, 200, {}),
  );
});

afterEach(async () => {
  await closeServer?.();
  closeServer = undefined;
  await daemon.close();
  await rm(baseDir, { recursive: true, force: true });
});

/** An exec start upgrade as the HTTP server hands it over. */
function startRequest(): http.IncomingMessage {
  const req = mock<http.IncomingMessage>({ method: "POST", url: START });
  // A plain object: a mocked one answers every header with a function.
  req.headers = { host: "docker", connection: "Upgrade", upgrade: "tcp" };
  return req;
}

function upstream(): { socketPath: string; signal: AbortSignal } {
  return { socketPath: daemon.socketPath, signal: new AbortController().signal };
}

/** A client connection that sends nothing, stays open, and keeps what the proxy writes to it. */
function openClient(): { socket: Duplex; written: () => string } {
  let written = "";
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      written += chunk.toString("latin1");
      callback();
    },
  });
  // As `handleUpgrade` listens on a real one.
  socket.on("error", () => {});
  return { socket, written: () => written };
}

const EMPTY = { path: START, body: Buffer.alloc(0), head: Buffer.from("held") };

const TASK_ID = "019d0000-0000-7000-8000-00000000aaaa";

/** The task a forward answers to, rejecting through `reject`. */
function task(reject: (rejection: ProxyRejection) => void): ForwardingTask {
  return { taskId: TASK_ID, reject };
}

/**
 * Replace the fake daemon with one that answers each upgrade with `head`
 * and then holds its connection; `then` runs once `head` is written.
 */
async function answeringPartly(head: string, then: () => void): Promise<void> {
  await daemon.close();
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write(head);
      then();
    });
  });
  await new Promise<void>((resolve) => server.listen(daemon.socketPath, resolve));
  closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
}

const PARTIAL_404 =
  'HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"message":';

function settle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("forwardUpgrade", () => {
  it("opens no daemon connection for a client connection already destroyed", async () => {
    const client = new PassThrough();
    client.destroy();

    forwardUpgrade(
      startRequest(),
      client,
      { path: START, body: Buffer.alloc(0), head: Buffer.alloc(0) },
      upstream(),
      task(vi.fn()),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(daemon.connections()).toBe(0);
  });

  it("closes the daemon connection of a client gone while the daemon holds its answer, unlogged and unanswered", async () => {
    daemon.holdUpgrades();
    const client = new PassThrough();
    const reject = vi.fn();
    forwardUpgrade(startRequest(), client, EMPTY, upstream(), task(reject));
    await vi.waitFor(() => expect(daemon.upgrades()).toHaveLength(1));

    client.destroy();

    await vi.waitFor(() =>
      expect(daemon.upgrades()).toMatchObject([{ answer: "held", received: "", closed: true }]),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(log.warn).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
  });

  it("closes the daemon request, unanswered, when the task's signal aborts while the daemon holds its answer", async () => {
    daemon.holdUpgrades();
    const teardown = new AbortController();
    const client = openClient();
    const reject = vi.fn();
    forwardUpgrade(
      startRequest(),
      client.socket,
      EMPTY,
      { socketPath: daemon.socketPath, signal: teardown.signal },
      task(reject),
    );
    await vi.waitFor(() => expect(daemon.upgrades()).toHaveLength(1));

    teardown.abort();

    await vi.waitFor(() =>
      expect(daemon.upgrades()).toMatchObject([{ answer: "held", received: "", closed: true }]),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(reject).not.toHaveBeenCalled();
    expect(client.socket.destroyed).toBe(false);
  });

  it("closes both connections when the task's signal aborts after the switch", async () => {
    const teardown = new AbortController();
    const client = openClient();
    forwardUpgrade(
      startRequest(),
      client.socket,
      EMPTY,
      { socketPath: daemon.socketPath, signal: teardown.signal },
      task(vi.fn()),
    );
    await vi.waitFor(() => expect(client.written()).toMatch(/^HTTP\/1\.1 101 /));
    expect(daemon.upgrades()).toMatchObject([{ answer: "switched", closed: false }]);

    teardown.abort();

    await vi.waitFor(() => expect(daemon.upgrades()).toMatchObject([{ closed: true }]));
    await vi.waitFor(() => expect(client.socket.destroyed).toBe(true));
  });

  it("logs and closes both connections when relaying a refusal throws", async () => {
    // The daemon keeps its connection, so the proxy's side is what closes it.
    daemon.ignoreConnectionClose();
    const client = mock<Duplex>({ destroyed: false });
    client.write.mockImplementation(() => {
      throw new Error("a bug in the relay");
    });

    forwardUpgrade(
      startRequest(),
      client,
      { path: START, body: Buffer.from('{"Detach":true}'), head: Buffer.alloc(0) },
      upstream(),
      task(vi.fn()),
    );

    await vi.waitFor(() =>
      expect(log.error).toHaveBeenCalledWith(
        { err: expect.any(Error), taskId: TASK_ID, path: START },
        "relaying an upgrade's refusal failed",
      ),
    );
    expect(client.destroy).toHaveBeenCalled();
    await vi.waitFor(() => expect(daemon.upgrades()).toMatchObject([{ closed: true }]));
  });

  it("answers nothing, and rejects nothing, to a client gone while the daemon's refusal is read", async () => {
    const answered = Promise.withResolvers<void>();
    await answeringPartly(PARTIAL_404, () => answered.resolve());
    const client = openClient();
    const reject = vi.fn();
    forwardUpgrade(startRequest(), client.socket, EMPTY, upstream(), task(reject));
    await answered.promise;
    await settle(100);

    client.socket.destroy();

    await settle(200);
    expect(reject).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    expect(client.written()).toBe("");
  });

  it("answers once when the daemon resets its connection partway through a refusal", async () => {
    await daemon.close();
    // A paused socket reads nothing, so closing it with the request unread resets the proxy's side.
    const resetter = net.createServer({ pauseOnConnect: true }, (socket) => {
      socket.on("error", () => {});
      socket.write(PARTIAL_404);
      setTimeout(() => socket.destroy(), 50);
    });
    await new Promise<void>((resolve) => resetter.listen(daemon.socketPath, resolve));
    closeServer = () => new Promise<void>((resolve) => resetter.close(() => resolve()));
    const client = openClient();
    const reject = vi.fn();
    forwardUpgrade(startRequest(), client.socket, EMPTY, upstream(), task(reject));

    await vi.waitFor(() => expect(reject).toHaveBeenCalled());
    await settle(200);
    expect(reject.mock.calls).toEqual([[expect.objectContaining({ kind: "daemon_failed" })]]);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});
