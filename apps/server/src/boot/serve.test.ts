import { EventEmitter } from "node:events";
import { Agent, createServer, get, type Server } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { expectDefined } from "../test/assertions.js";
import {
  httpEndpoint,
  type InngestEndpoint,
  listenForSignals,
  runServe,
  type ServeStages,
  type ShutdownRequests,
  type Started,
} from "./serve.js";
import type { RunningWorker } from "./temporal.js";

const BOOT = { boot: true };

/** A promise and the functions that settle it. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function worker() {
  const stopped = deferred<void>();
  const running: RunningWorker = { stopped: stopped.promise, stop: vi.fn(async () => {}) };
  return { running, stopped };
}

function endpoint() {
  const closed = deferred<void>();
  const inngest: InngestEndpoint = { closed: closed.promise, close: vi.fn(async () => {}) };
  return { inngest, closed };
}

/** A shutdown request the test fires. */
function shutdownRequests() {
  const requested = deferred<void>();
  const requests: ShutdownRequests = { requested: requested.promise, dispose: vi.fn() };
  return { requests, request: () => requested.resolve() };
}

/** Stages that start at once and record the teardown's view of what started. */
function stages(overrides: Partial<ServeStages<typeof BOOT>>) {
  const tornDown: Started[] = [];
  const web = { close: vi.fn(async () => {}) };
  const connectors = { close: vi.fn(async () => {}) };
  const all: ServeStages<typeof BOOT> = {
    listenForShutdown: vi.fn(() => shutdownRequests().requests),
    startWorker: vi.fn(async () => worker().running),
    startWebUi: vi.fn(async () => web),
    startConnectors: vi.fn(async () => connectors),
    startInngest: vi.fn(async () => endpoint().inngest),
    stopRelay: vi.fn(async () => {}),
    teardown: vi.fn(async (_boot, started: Started) => {
      tornDown.push({ ...started });
    }),
    ...overrides,
  };
  return { all, tornDown, web, connectors };
}

/** What `served` settles to within `ms`, or `"pending"`. */
async function settledWithin(served: Promise<void>, ms: number): Promise<unknown> {
  return Promise.race([
    served.then(
      () => "resolved",
      (error: unknown) => error,
    ),
    new Promise((resolve) => setTimeout(() => resolve("pending"), ms)),
  ]);
}

/** Collect unhandled rejections while `run` executes, and a tick after it settles. */
async function unhandledDuring(run: () => Promise<unknown>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    await run().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  return unhandled;
}

describe("runServe", () => {
  it("runs until the Inngest endpoint stops, then tears down everything it started", async () => {
    const { running } = worker();
    const { inngest, closed } = endpoint();
    const { all, tornDown, web, connectors } = stages({
      startWorker: vi.fn(async () => running),
      startInngest: vi.fn(async () => inngest),
    });

    const served = runServe(BOOT, all);
    await vi.waitFor(() => expect(all.startInngest).toHaveBeenCalled());
    closed.resolve();
    await served;

    expect(tornDown).toEqual([{ worker: running, web, connectors, inngest }]);
  });

  it("handles a worker failure while later stages start, and tears down before rejecting with it", async () => {
    const { running, stopped } = worker();
    const webStarted = deferred<{ close(drainMs: number): Promise<void> }>();
    const web = { close: vi.fn(async () => {}) };
    const failure = new Error("worker failed");
    const { all, tornDown } = stages({
      startWorker: vi.fn(async () => running),
      startWebUi: vi.fn(() => webStarted.promise),
    });

    const served = runServe(BOOT, all);
    await vi.waitFor(() => expect(all.startWebUi).toHaveBeenCalled());
    const unhandled = await unhandledDuring(async () => {
      stopped.reject(failure);
      await new Promise((resolve) => setTimeout(resolve, 10));
      webStarted.resolve(web);
      await expect(served).rejects.toBe(failure);
    });

    expect(unhandled).toEqual([]);
    expect(all.startInngest).not.toHaveBeenCalled();
    expect(tornDown).toEqual([{ worker: running, web, connectors: null, inngest: null }]);
  });

  it("hands a running Inngest endpoint to the teardown when the worker fails, even one whose close never finishes", async () => {
    const { running, stopped } = worker();
    const inngest: InngestEndpoint = {
      closed: new Promise(() => {}),
      close: vi.fn(() => new Promise<void>(() => {})),
    };
    const failure = new Error("worker failed");
    const { all, tornDown } = stages({
      startWorker: vi.fn(async () => running),
      startInngest: vi.fn(async () => inngest),
    });

    const served = runServe(BOOT, all);
    await vi.waitFor(() => expect(all.startInngest).toHaveBeenCalled());
    stopped.reject(failure);

    expect(await settledWithin(served, 200)).toBe(failure);
    expect(tornDown).toEqual([
      { worker: running, web: expect.anything(), connectors: expect.anything(), inngest },
    ]);
  });

  it("tears down when the worker fails while Inngest is still connecting, and closes the endpoint once it connects", async () => {
    const { running, stopped } = worker();
    const connecting = deferred<InngestEndpoint>();
    const { inngest } = endpoint();
    const failure = new Error("worker failed");
    const { all, tornDown } = stages({
      startWorker: vi.fn(async () => running),
      startInngest: vi.fn(() => connecting.promise),
    });

    const served = runServe(BOOT, all);
    await vi.waitFor(() => expect(all.startInngest).toHaveBeenCalled());
    stopped.reject(failure);

    expect(await settledWithin(served, 200)).toBe(failure);
    expect(expectDefined(tornDown[0], "teardown").inngest).toBeNull();
    connecting.resolve(inngest);
    await vi.waitFor(() => expect(inngest.close).toHaveBeenCalledTimes(1));
  });

  it("stops at a shutdown request during startup, starting nothing further, and tears down", async () => {
    const { running } = worker();
    const { requests, request } = shutdownRequests();
    const webStarted = deferred<{ close(drainMs: number): Promise<void> }>();
    const web = { close: vi.fn(async () => {}) };
    const { all, tornDown } = stages({
      listenForShutdown: vi.fn(() => requests),
      startWorker: vi.fn(async () => running),
      startWebUi: vi.fn(() => webStarted.promise),
    });

    const served = runServe(BOOT, all);
    await vi.waitFor(() => expect(all.startWebUi).toHaveBeenCalled());
    request();
    webStarted.resolve(web);

    expect(await settledWithin(served, 200)).toBe("resolved");
    expect(all.startConnectors).not.toHaveBeenCalled();
    expect(all.startInngest).not.toHaveBeenCalled();
    expect(tornDown).toEqual([{ worker: running, web, connectors: null, inngest: null }]);
    expect(requests.dispose).toHaveBeenCalledTimes(1);
  });

  it("at a shutdown request, waits for Inngest's in-flight runs with no deadline of its own before the teardown", async () => {
    const { running } = worker();
    const drained = deferred<void>();
    const inngest: InngestEndpoint = {
      closed: new Promise(() => {}),
      close: vi.fn(() => drained.promise),
    };
    const { requests, request } = shutdownRequests();
    const { all, tornDown } = stages({
      listenForShutdown: vi.fn(() => requests),
      startWorker: vi.fn(async () => running),
      startInngest: vi.fn(async () => inngest),
    });

    const served = runServe(BOOT, all);
    await vi.waitFor(() => expect(all.startInngest).toHaveBeenCalled());
    request();

    expect(await settledWithin(served, 200)).toBe("pending");
    expect(inngest.close).toHaveBeenCalledTimes(1);
    expect(tornDown).toEqual([]);
    drained.resolve();
    expect(await settledWithin(served, 200)).toBe("resolved");
    expect(tornDown).toEqual([
      { worker: running, web: expect.anything(), connectors: expect.anything(), inngest },
    ]);
  });

  it("at a shutdown request, stops the owed-event relay before draining Inngest", async () => {
    const { running } = worker();
    const order: string[] = [];
    const relayStopped = Promise.withResolvers<void>();
    const inngest: InngestEndpoint = {
      closed: new Promise(() => {}),
      close: vi.fn(async () => {
        order.push("drain");
      }),
    };
    const { requests, request } = shutdownRequests();
    const { all } = stages({
      listenForShutdown: vi.fn(() => requests),
      startWorker: vi.fn(async () => running),
      startInngest: vi.fn(async () => inngest),
      stopRelay: vi.fn(async () => {
        order.push("relay");
        await relayStopped.promise;
        order.push("relay stopped");
      }),
      teardown: vi.fn(async () => {
        order.push("teardown");
      }),
    });

    const served = runServe(BOOT, all);
    await vi.waitFor(() => expect(all.startInngest).toHaveBeenCalled());
    request();
    await vi.waitFor(() => expect(all.stopRelay).toHaveBeenCalled());
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(["relay"]);
    relayStopped.resolve();
    await served;

    expect(order).toEqual(["relay", "relay stopped", "drain", "teardown"]);
  });

  it("stops waiting for Inngest's drain when the worker fails during it, and tears down", async () => {
    const { running, stopped } = worker();
    const inngest: InngestEndpoint = {
      closed: new Promise(() => {}),
      close: vi.fn(() => new Promise<void>(() => {})),
    };
    const { requests, request } = shutdownRequests();
    const failure = new Error("worker failed");
    const { all, tornDown } = stages({
      listenForShutdown: vi.fn(() => requests),
      startWorker: vi.fn(async () => running),
      startInngest: vi.fn(async () => inngest),
    });

    const served = runServe(BOOT, all);
    await vi.waitFor(() => expect(all.startInngest).toHaveBeenCalled());
    request();
    await vi.waitFor(() => expect(inngest.close).toHaveBeenCalled());
    stopped.reject(failure);

    expect(await settledWithin(served, 200)).toBe(failure);
    expect(expectDefined(tornDown[0], "teardown").inngest).toBe(inngest);
  });

  it("tears down after the drain even when closing the endpoint fails", async () => {
    const { running } = worker();
    const inngest: InngestEndpoint = {
      closed: new Promise(() => {}),
      close: vi.fn().mockRejectedValue(new Error("gateway gone")),
    };
    const { requests, request } = shutdownRequests();
    const { all, tornDown } = stages({
      listenForShutdown: vi.fn(() => requests),
      startWorker: vi.fn(async () => running),
      startInngest: vi.fn(async () => inngest),
    });

    const served = runServe(BOOT, all);
    await vi.waitFor(() => expect(all.startInngest).toHaveBeenCalled());
    request();

    expect(await settledWithin(served, 200)).toBe("resolved");
    expect(tornDown).toHaveLength(1);
  });

  it("tears down the worker and the web UI when a later stage fails to start", async () => {
    const { running } = worker();
    const failure = new Error("port taken");
    const { all, tornDown, web } = stages({
      startWorker: vi.fn(async () => running),
      startConnectors: vi.fn().mockRejectedValue(failure),
    });

    await expect(runServe(BOOT, all)).rejects.toBe(failure);

    expect(tornDown).toEqual([{ worker: running, web, connectors: null, inngest: null }]);
  });

  it("tears down what started when the worker fails to start", async () => {
    const failure = new Error("no bundle");
    const { all, tornDown } = stages({ startWorker: vi.fn().mockRejectedValue(failure) });

    await expect(runServe(BOOT, all)).rejects.toBe(failure);

    expect(expectDefined(tornDown[0], "teardown")).toEqual({
      worker: null,
      web: null,
      connectors: null,
      inngest: null,
    });
    expect(all.startWebUi).not.toHaveBeenCalled();
  });

  it("tears down once, the endpoint included, when the worker stops cleanly", async () => {
    const { running, stopped } = worker();
    const { inngest } = endpoint();
    const { all, tornDown } = stages({
      startWorker: vi.fn(async () => running),
      startInngest: vi.fn(async () => inngest),
    });

    const served = runServe(BOOT, all);
    await vi.waitFor(() => expect(all.startInngest).toHaveBeenCalled());
    stopped.resolve();
    await served;

    expect(tornDown).toHaveLength(1);
    expect(expectDefined(tornDown[0], "teardown").inngest).toBe(inngest);
  });
});

describe("listenForSignals", () => {
  it("settles on the first SIGTERM or SIGINT and stops listening, so a second takes its default action", async () => {
    const target = new EventEmitter();
    const requests = listenForSignals(target);

    expect(target.listenerCount("SIGTERM")).toBe(1);
    expect(target.listenerCount("SIGINT")).toBe(1);
    target.emit("SIGINT");

    await requests.requested;
    expect(target.listenerCount("SIGTERM")).toBe(0);
    expect(target.listenerCount("SIGINT")).toBe(0);
  });

  it("stops listening when disposed", () => {
    const target = new EventEmitter();

    listenForSignals(target).dispose();

    expect(target.listenerCount("SIGTERM")).toBe(0);
    expect(target.listenerCount("SIGINT")).toBe(0);
  });
});

describe("httpEndpoint", () => {
  /** A server answering `/slow` after 100 ms and anything else at once. */
  async function listening(): Promise<{ server: Server; port: number }> {
    const server = createServer((req, res) => {
      setTimeout(() => res.end(req.url), req.url === "/slow" ? 100 : 0);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("not a TCP server");
    return { server, port: address.port };
  }

  function request(port: number, path: string, agent: Agent) {
    return new Promise<{ body: string } | { error: string }>((resolve) => {
      get({ host: "127.0.0.1", port, path, agent }, (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        res.on("end", () => resolve({ body }));
      }).on("error", (error: NodeJS.ErrnoException) => resolve({ error: error.code ?? "" }));
    });
  }

  it("settles its close once the request in flight finishes, even on a kept-alive connection", async () => {
    const { server, port } = await listening();
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const endpoint = httpEndpoint(server);

    const slow = request(port, "/slow", agent);
    await vi.waitFor(async () => {
      const count = await new Promise<number>((resolve) =>
        server.getConnections((_err, n) => resolve(n)),
      );
      expect(count).toBe(1);
    });
    const closing = endpoint.close();

    expect(await slow).toEqual({ body: "/slow" });
    const next = await request(port, "/next", agent);
    const settled = await Promise.race([
      closing.then(() => "closed"),
      new Promise((resolve) => setTimeout(() => resolve("pending"), 500)),
    ]);
    agent.destroy();
    server.closeAllConnections();

    expect(next).not.toEqual({ body: "/next" });
    expect(settled).toBe("closed");
  });
});
