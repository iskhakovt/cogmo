import { EventEmitter } from "node:events";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { logger } from "../logger.js";
import { expectDefined } from "../test/assertions.js";
import {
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
  /** `serve` over stages that all start, once it logs that it is ready. */
  async function ready(overrides: Partial<ServeStages<typeof BOOT>>) {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    onTestFinished(() => info.mockRestore());
    const staged = stages(overrides);
    const served = runServe(BOOT, staged.all);
    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith(expect.stringMatching(/^cogmo ready/)),
    );
    return { ...staged, served };
  }

  it("runs until a shutdown request, then tears down everything it started", async () => {
    const { running } = worker();
    const { requests, request } = shutdownRequests();
    const { served, tornDown, web, connectors } = await ready({
      listenForShutdown: vi.fn(() => requests),
      startWorker: vi.fn(async () => running),
    });

    expect(await settledWithin(served, 50)).toBe("pending");
    expect(tornDown).toEqual([]);
    request();

    expect(await settledWithin(served, 200)).toBe("resolved");
    expect(tornDown).toEqual([{ worker: running, web, connectors }]);
    expect(requests.dispose).toHaveBeenCalledTimes(1);
  });

  it("tears down everything, then rejects, when the worker fails while serving", async () => {
    const { running, stopped } = worker();
    const failure = new Error("worker failed");
    const { served, tornDown, web, connectors } = await ready({
      startWorker: vi.fn(async () => running),
    });

    stopped.reject(failure);

    expect(await settledWithin(served, 200)).toBe(failure);
    expect(tornDown).toEqual([{ worker: running, web, connectors }]);
  });

  it("tears down once and resolves when the worker stops cleanly", async () => {
    const { running, stopped } = worker();
    const { served, tornDown } = await ready({ startWorker: vi.fn(async () => running) });

    stopped.resolve();

    expect(await settledWithin(served, 200)).toBe("resolved");
    expect(tornDown).toHaveLength(1);
  });

  it("logs no ready line for a stop during startup", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    onTestFinished(() => info.mockRestore());
    const { requests, request } = shutdownRequests();
    const { all } = stages({
      listenForShutdown: vi.fn(() => requests),
      startConnectors: vi.fn(async () => {
        request();
        return null;
      }),
    });

    await runServe(BOOT, all);

    expect(info).not.toHaveBeenCalled();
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
    expect(all.startConnectors).not.toHaveBeenCalled();
    expect(tornDown).toEqual([{ worker: running, web, connectors: null }]);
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
    expect(tornDown).toEqual([{ worker: running, web, connectors: null }]);
    expect(requests.dispose).toHaveBeenCalledTimes(1);
  });

  it("tears down the worker and the web UI when a later stage fails to start", async () => {
    const { running } = worker();
    const failure = new Error("port taken");
    const { all, tornDown, web } = stages({
      startWorker: vi.fn(async () => running),
      startConnectors: vi.fn().mockRejectedValue(failure),
    });

    await expect(runServe(BOOT, all)).rejects.toBe(failure);

    expect(tornDown).toEqual([{ worker: running, web, connectors: null }]);
  });

  it("tears down what started when the worker fails to start", async () => {
    const failure = new Error("no bundle");
    const { all, tornDown } = stages({ startWorker: vi.fn().mockRejectedValue(failure) });

    await expect(runServe(BOOT, all)).rejects.toBe(failure);

    expect(expectDefined(tornDown[0], "teardown")).toEqual({
      worker: null,
      web: null,
      connectors: null,
    });
    expect(all.startWebUi).not.toHaveBeenCalled();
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
