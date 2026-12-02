import type * as http from "node:http";
import { Duplex } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { StreamContext } from "./plan.js";
import type { TaskScope } from "./types.js";
import { handleUpgrade, type UpgradeConnection } from "./upgrade.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../logger.js", () => ({ logger: { child: () => log } }));

const TASK_ID = "019d0000-0000-7000-8000-00000000aaaa";
const START = `/exec/${"e".repeat(64)}/start`;

/** An exec start upgrade to tcp, as the HTTP server hands it over. */
function startRequest(): http.IncomingMessage {
  const req = mock<http.IncomingMessage>({ method: "POST", url: START, rawHeaders: [] });
  // A plain object: a mocked one answers every header with a function.
  req.headers = { host: "docker", connection: "Upgrade", upgrade: "tcp" };
  return req;
}

/** A client connection that stays open and keeps what the proxy writes to it. */
function openClient(): { socket: Duplex; written: () => string } {
  let written = "";
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      written += chunk.toString("latin1");
      callback();
    },
  });
  return { socket, written: () => written };
}

/** A serving connection whose exec-id check throws, as a bug in the checks would. */
function connectionWithFaultyChecks(signal: AbortSignal): UpgradeConnection {
  const ctx = mock<StreamContext>();
  ctx.execIds = {
    has: () => {
      throw new Error("a bug in the checks");
    },
  };
  return {
    taskId: TASK_ID,
    state: { kind: "serving", scope: mock<TaskScope>({ taskId: TASK_ID }) },
    answering: false,
    upstream: { socketPath: "/nonexistent/docker.sock", signal },
    streamContext: () => ctx,
  };
}

describe("handleUpgrade", () => {
  it("logs a bug in the checks and answers 500", async () => {
    const client = openClient();

    handleUpgrade(
      startRequest(),
      client.socket,
      Buffer.alloc(0),
      connectionWithFaultyChecks(new AbortController().signal),
    );

    await vi.waitFor(() => expect(client.socket.destroyed).toBe(true));
    expect(client.written()).toMatch(/^HTTP\/1\.1 500 /);
    expect(log.error).toHaveBeenCalledWith(
      { err: expect.any(Error), taskId: TASK_ID, path: START },
      "proxy upgrade failed",
    );
  });

  it("closes the connection with nothing written when the checks throw during the task's teardown", async () => {
    const teardown = new AbortController();
    teardown.abort();
    const client = openClient();

    handleUpgrade(
      startRequest(),
      client.socket,
      Buffer.alloc(0),
      connectionWithFaultyChecks(teardown.signal),
    );

    await vi.waitFor(() => expect(client.socket.destroyed).toBe(true));
    expect(client.written()).toBe("");
    expect(log.error).not.toHaveBeenCalled();
  });
});
