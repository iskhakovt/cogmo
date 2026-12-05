import { describe, expect, it, vi } from "vitest";
import { expectDefined } from "../test/assertions.js";
import { type InngestEndpoint, runServe, type ServeStages, type Started } from "./serve.js";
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

/** Stages that start at once and record the teardown's view of what started. */
function stages(overrides: Partial<ServeStages<typeof BOOT>>) {
  const tornDown: Started[] = [];
  const web = { close: vi.fn(async () => {}) };
  const connectors = { close: vi.fn(async () => {}) };
  const all: ServeStages<typeof BOOT> = {
    startWorker: vi.fn(async () => worker().running),
    startWebUi: vi.fn(async () => web),
    startConnectors: vi.fn(async () => connectors),
    startInngest: vi.fn(async () => endpoint().inngest),
    teardown: vi.fn(async (_boot, started: Started) => {
      tornDown.push({ ...started });
    }),
    ...overrides,
  };
  return { all, tornDown, web, connectors };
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

    expect(tornDown).toEqual([{ worker: running, web, connectors }]);
    expect(inngest.close).not.toHaveBeenCalled();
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
    expect(tornDown).toEqual([{ worker: running, web, connectors: null }]);
  });

  it("stops taking Inngest work when the worker fails, then tears down and rejects", async () => {
    const { running, stopped } = worker();
    const { inngest } = endpoint();
    const failure = new Error("worker failed");
    const { all, tornDown } = stages({
      startWorker: vi.fn(async () => running),
      startInngest: vi.fn(async () => inngest),
    });

    const served = runServe(BOOT, all);
    await vi.waitFor(() => expect(all.startInngest).toHaveBeenCalled());
    stopped.reject(failure);

    await expect(served).rejects.toBe(failure);
    expect(inngest.close).toHaveBeenCalledTimes(1);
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

  it("tears down once, with the endpoint's own teardown, when the worker stops cleanly", async () => {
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

    expect(inngest.close).toHaveBeenCalledTimes(1);
    expect(tornDown).toHaveLength(1);
  });
});
