import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { ServeStore } from "../../serve/store/index.js";
import { type EgressListener, type EgressListenerDeps, runEgressListener } from "./listener.js";
import type { EgressProxy } from "./proxy.js";
import type { HeldProxyLock } from "./proxy-lock.js";

const runInTx: Transactor = (cb) => cb({ __mockTx: true } as never);

let listener: EgressListener | null = null;

afterEach(async () => {
  await listener?.stop();
  listener = null;
});

/** Runs a listener over fakes that journal what happened, in order. */
function run(over: Partial<EgressListenerDeps> = {}) {
  const journal: string[] = [];
  const say =
    <T>(what: string, value: T) =>
    async () => {
      journal.push(what);
      return value;
    };
  const world = { held: true, probe: true };
  const held: HeldProxyLock = { held: async () => world.held, release: say("release", undefined) };
  const serve = mock<ServeStore>();
  serve.insertInstance.mockImplementation(say("instance", "me"));
  serve.startListener.mockImplementation(say("starting", undefined));
  serve.listenerListening.mockImplementation(say("listening", true));
  serve.listenerFailed.mockImplementation(async (_tx, _id, failure) => {
    journal.push(`failed ${failure}`);
    return true;
  });
  serve.listenerStopped.mockImplementation(say("stopped", undefined));
  serve.heartbeat.mockResolvedValue(undefined);
  const proxy: EgressProxy = { port: 1, close: say("close", undefined) };
  const deps: EgressListenerDeps = {
    lock: { tryTake: vi.fn(async () => held) },
    runInTx,
    serve,
    egress: { failLostEgress: say("sweep", 0) },
    takeUpCa: vi.fn(say("ca", { key: "k", cert: "c" })),
    start: vi.fn(say("start", proxy)),
    probe: async () => world.probe,
    timing: { lockPollMs: 5, heartbeatMs: 5, minBackoffMs: 5, maxBackoffMs: 20 },
    ...over,
  };
  const started = runEgressListener(deps);
  listener = started;
  return { journal, world, deps, serve, listener: started };
}

const UP = ["instance", "sweep", "starting", "ca", "start", "listening"];

describe("runEgressListener", () => {
  it("sweeps, starts and publishes itself once it holds the lock", async () => {
    const { journal, listener: up, serve } = run();
    await vi.waitFor(() => expect(serve.heartbeat).toHaveBeenCalled());

    expect(journal).toEqual(UP);
    expect(up.state()).toEqual({ kind: "listening" });
  });

  it("closes the proxy before it says so and gives the lock up", async () => {
    const { journal, listener: up } = run();
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));
    await up.stop();

    expect(journal).toEqual([...UP, "close", "stopped", "release"]);
    expect(up.state()).toEqual({ kind: "stopped" });
  });

  it("touches nothing while another process holds the lock, and takes over after", async () => {
    const free = { yet: false };
    const held: HeldProxyLock = { held: async () => true, release: async () => undefined };
    const tryTake = vi.fn(async () => (free.yet ? held : null));
    const { journal, listener: up } = run({ lock: { tryTake } });
    await vi.waitFor(() => expect(tryTake.mock.calls.length).toBeGreaterThan(2));

    expect(journal).toEqual([]);
    expect(up.state()).toEqual({ kind: "waiting" });
    free.yet = true;
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));
  });

  it("stops when the lock is lost, and takes it again before restarting", async () => {
    const { journal, world, deps, listener: up } = run();
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));
    world.held = false;
    await vi.waitFor(() => expect(journal).toContain("release"));
    const restarted = journal.indexOf("release") + 1;
    expect(journal.slice(0, restarted)).toEqual([...UP, "close", "stopped", "release"]);

    world.held = true;
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));
    expect(deps.start).toHaveBeenCalledTimes(2);
    expect(deps.takeUpCa).toHaveBeenCalledTimes(1);
  });

  it("publishes a failed bind by its code, and retries", async () => {
    const taken = Object.assign(new Error("listen 127.0.0.1:1"), { code: "EADDRINUSE" });
    const start = vi
      .fn<EgressListenerDeps["start"]>()
      .mockRejectedValueOnce(taken)
      .mockResolvedValue({ port: 1, close: async () => undefined });
    const { journal, listener: up } = run({ start });
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));

    expect(journal).toEqual([
      "instance",
      "sweep",
      "starting",
      "ca",
      "failed EADDRINUSE",
      "starting",
      "listening",
    ]);
  });

  it("doubles the wait between retries up to its cap", async () => {
    const at: number[] = [];
    const start = vi.fn(async () => {
      at.push(performance.now());
      throw new Error("no");
    });
    const { listener: up } = run({
      start,
      timing: { lockPollMs: 5, heartbeatMs: 5, minBackoffMs: 20, maxBackoffMs: 80 },
    });
    await vi.waitFor(() => expect(at.length).toBeGreaterThan(4));
    const waits = at.slice(1).map((t, i) => t - (at[i] ?? 0));

    expect(up.state()).toEqual({ kind: "failed", failure: "Error" });
    // `setTimeout` may fire up to a millisecond early.
    for (const [i, least] of [20, 40, 80, 80].entries()) {
      expect(waits[i]).toBeGreaterThanOrEqual(least - 1);
    }
    expect(waits[3]).toBeLessThan(160);
  });

  it("restarts a listener that stopped answering, not one that missed once", async () => {
    const answers = [false, true, false, false];
    const probe = vi.fn(async () => answers.shift() ?? true);
    const { journal } = run({ probe });
    await vi.waitFor(() => expect(journal.filter((x) => x === "listening")).toHaveLength(2));

    expect(probe.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(journal).toEqual([
      ...UP,
      "close",
      "failed probe_failed",
      "starting",
      "start",
      "listening",
    ]);
  });

  it("closes the proxy when its state cannot be published, and tries again", async () => {
    const again = run();
    again.serve.listenerListening.mockRejectedValueOnce(new Error("database down"));
    await vi.waitFor(() => expect(again.listener.state().kind).toBe("listening"));

    expect(again.deps.start).toHaveBeenCalledTimes(2);
    expect(again.journal.filter((x) => x === "close")).toHaveLength(1);
    expect(again.journal.filter((x) => x === "release")).toHaveLength(1);
  });

  it("keeps listening through a heartbeat that cannot be written", async () => {
    const serve = mock<ServeStore>();
    serve.insertInstance.mockResolvedValue("me");
    serve.heartbeat.mockRejectedValue(new Error("database down"));
    const { deps, listener: up } = run({ serve });
    await vi.waitFor(() => expect(serve.heartbeat.mock.calls.length).toBeGreaterThan(2));

    expect(up.state()).toEqual({ kind: "listening" });
    expect(deps.start).toHaveBeenCalledTimes(1);
  });
});
