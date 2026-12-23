import { afterEach, describe, expect, it, vi } from "vitest";
import { type MockProxy, mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { ServeStore } from "../../serve/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import { type EgressListener, type EgressListenerDeps, runEgressListener } from "./listener.js";
import type { EgressProxy } from "./proxy.js";
import type { HeldProxyLock } from "./proxy-lock.js";

const runInTx: Transactor = (cb) => cb({ __mockTx: true } as never);

type ServeStoreMock = MockProxy<ServeStore>;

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
  const held: HeldProxyLock = {
    held: async () => world.held,
    runInTx: async (cb) => {
      if (!world.held) throw new Error("the egress proxy lock was lost");
      return runInTx(cb);
    },
    release: say("release", undefined),
  };
  const serve = mock<ServeStore>();
  serve.startListener.mockImplementation(say("starting", undefined));
  serve.listenerListening.mockImplementation(say("listening", true));
  serve.listenerFailed.mockImplementation(async (_tx, _id, failure) => {
    journal.push(`failed ${failure}`);
    return true;
  });
  serve.listenerStopped.mockImplementation(say("stopped", undefined));
  serve.heartbeat.mockResolvedValue(true);
  const proxy = proxyWith({ close: say("close", undefined) });
  const deps: EgressListenerDeps = {
    lock: { tryTake: vi.fn(async () => held) },
    runInTx,
    serve,
    instanceId: "me",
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

/** A proxy that runs until its test says otherwise. */
function proxyWith(over: Partial<EgressProxy>): EgressProxy {
  return { socketPath: "s", ended: new Promise(() => {}), close: async () => undefined, ...over };
}

const CRASHED = { kind: "exited", code: 1, signal: null } as const;

/** Never takes the lock a second time. */
const ONE_HOLD = { lockPollMs: 60_000, heartbeatMs: 5, minBackoffMs: 5, maxBackoffMs: 20 };

const UP = ["sweep", "starting", "ca", "start", "listening"];

describe("runEgressListener", () => {
  it("sweeps, starts and publishes itself once it holds the lock", async () => {
    const { journal, listener: up, serve } = run();
    await vi.waitFor(() => expect(serve.heartbeat).toHaveBeenCalled());

    expect(journal).toEqual(UP);
    expect(up.state()).toEqual({ kind: "listening" });
    expect(serve.startListener).toHaveBeenCalledWith(expect.anything(), "me");
    expect(serve.insertInstance).not.toHaveBeenCalled();
  });

  it("closes the proxy before it says so and gives the lock up", async () => {
    const { journal, listener: up } = run();
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));
    await up.stop();

    expect(journal).toEqual([...UP, "close", "release", "stopped"]);
    expect(up.state()).toEqual({ kind: "stopped" });
  });

  it("touches nothing while another process holds the lock, and takes over after", async () => {
    const free = { yet: false };
    const held: HeldProxyLock = {
      held: async () => true,
      runInTx,
      release: async () => undefined,
    };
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
    await vi.waitFor(() => expect(journal).toContain("stopped"));
    const restarted = journal.indexOf("stopped") + 1;
    expect(journal.slice(0, restarted)).toEqual([...UP, "close", "release", "stopped"]);

    world.held = true;
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));
    expect(deps.start).toHaveBeenCalledTimes(2);
    // Another holder may have retired the generation read before.
    expect(deps.takeUpCa).toHaveBeenCalledTimes(2);
  });

  it("publishes a failed start, and retries with the CA it read", async () => {
    const refused = Object.assign(new Error("listen"), { code: "EACCES" });
    const start = vi
      .fn<EgressListenerDeps["start"]>()
      .mockRejectedValueOnce(refused)
      .mockResolvedValue(proxyWith({}));
    const { journal, listener: up } = run({ start });
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));

    expect(journal).toEqual([
      "sweep",
      "starting",
      "ca",
      "failed start_failed",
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

    expect(up.state()).toEqual({ kind: "failed", failure: "start_failed" });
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

  it("restarts a proxy that ended by itself, without waiting for a heartbeat", async () => {
    const crash = Promise.withResolvers<typeof CRASHED>();
    const start = vi
      .fn<EgressListenerDeps["start"]>()
      .mockResolvedValueOnce(proxyWith({ ended: crash.promise }))
      .mockResolvedValue(proxyWith({}));
    const timing = { ...ONE_HOLD, heartbeatMs: 60_000 };
    const { journal, listener: up, serve } = run({ start, timing });
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));
    crash.resolve(CRASHED);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));

    expect(serve.heartbeat).not.toHaveBeenCalled();
    expect(journal.slice(3, 6)).toEqual(["listening", "failed probe_failed", "starting"]);
  });

  /** When each start came, of proxies that end `upMs` after they listen. */
  async function startsOfCrashing(upMs: number, timing: EgressListenerDeps["timing"]) {
    const at: number[] = [];
    const start = vi.fn(async () => {
      at.push(performance.now());
      return proxyWith({
        ended: new Promise((resolve) => setTimeout(() => resolve(CRASHED), upMs)),
      });
    });
    run({ start, timing });
    await vi.waitFor(() => expect(at.length).toBeGreaterThan(4), { timeout: 5_000 });
    return at.slice(1).map((t, i) => t - (at[i] ?? 0) - upMs);
  }

  it("waits ever longer for a proxy that keeps ending soon after it listens", async () => {
    const waits = await startsOfCrashing(0, {
      lockPollMs: 5,
      heartbeatMs: 60_000,
      minBackoffMs: 20,
      maxBackoffMs: 80,
    });

    for (const [i, least] of [20, 40, 80, 80].entries()) {
      expect(waits[i]).toBeGreaterThanOrEqual(least - 1);
    }
  });

  it("waits ever longer for a proxy that never answers", async () => {
    const at: number[] = [];
    const start = vi.fn(async () => {
      at.push(performance.now());
      return proxyWith({});
    });
    const timing = { lockPollMs: 5, heartbeatMs: 1, minBackoffMs: 20, maxBackoffMs: 160 };
    run({ start, probe: async () => false, timing });
    await vi.waitFor(() => expect(at.length).toBeGreaterThan(4));

    expect((at[4] ?? 0) - (at[3] ?? 0)).toBeGreaterThanOrEqual(159);
  });

  it("starts the wait over once a proxy has answered a heartbeat", async () => {
    const waits = await startsOfCrashing(100, {
      lockPollMs: 5,
      heartbeatMs: 10,
      minBackoffMs: 20,
      maxBackoffMs: 10_000,
    });

    // Doubled each time, the fourth would be 160.
    expect(waits[3]).toBeLessThan(150);
  });

  it("takes a proxy that ends as it is being stopped for no failure", async () => {
    const ended = Promise.withResolvers<typeof CRASHED>();
    const start = async () => proxyWith({ ended: ended.promise });
    const { listener: up, serve } = run({ start, timing: { ...ONE_HOLD, heartbeatMs: 60_000 } });
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));
    ended.resolve(CRASHED);
    await up.stop();

    expect(serve.listenerFailed).not.toHaveBeenCalled();
    expect(up.state()).toEqual({ kind: "stopped" });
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
    serve.startListener.mockResolvedValue();
    serve.listenerListening.mockResolvedValue(true);
    serve.listenerStopped.mockResolvedValue();
    serve.heartbeat.mockRejectedValue(new Error("database down"));
    const { deps, listener: up } = run({ serve });
    await vi.waitFor(() => expect(serve.heartbeat.mock.calls.length).toBeGreaterThan(2));

    expect(up.state()).toEqual({ kind: "listening" });
    expect(deps.start).toHaveBeenCalledTimes(1);
  });

  it("stops when a heartbeat finds the lock lost", async () => {
    const { journal, world, serve } = run({ timing: ONE_HOLD });
    serve.heartbeat.mockImplementation(async () => {
      world.held = false;
      throw new Error("the egress proxy lock was lost");
    });
    await vi.waitFor(() => expect(journal).toContain("stopped"));

    expect(serve.heartbeat).toHaveBeenCalledTimes(1);
    expect(journal).toEqual([...UP, "close", "release", "stopped"]);
  });

  it("gives the lock up before a write of its own row that is held up", async () => {
    const { journal, listener: up, serve } = run();
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));
    let answer = () => {};
    serve.listenerStopped.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const stopped = up.stop();
    await vi.waitFor(() => expect(journal).toContain("release"));

    answer();
    await stopped;
  });

  it("takes the lock again only once its row says stopped", async () => {
    const { journal, world, listener: up, serve, deps } = run();
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));
    let answer = () => {};
    serve.listenerStopped.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    world.held = false;
    await vi.waitFor(() => expect(journal).toContain("release"));
    world.held = true;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(deps.lock.tryTake).toHaveBeenCalledTimes(1);
    answer();
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));
  });

  it("stops while the CA waits for the bootstrap lock", async () => {
    const takeUpCa = vi.fn(() => new Promise<never>(() => {}));
    const { journal, listener: up } = run({ takeUpCa });
    await vi.waitFor(() => expect(takeUpCa).toHaveBeenCalled());
    await up.stop();

    expect(journal).toEqual(["sweep", "starting", "release", "stopped"]);
  });

  it("closes a proxy that comes up while stopping, before it gives the lock up", async () => {
    const starting = Promise.withResolvers<EgressProxy>();
    const start = vi.fn(() => starting.promise);
    const { journal, listener: up } = run({ start });
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    const stopped = up.stop();
    starting.resolve(
      proxyWith({
        close: async () => {
          journal.push("close");
        },
      }),
    );
    await stopped;

    expect(journal).toEqual(["sweep", "starting", "ca", "close", "release", "stopped"]);
  });

  it("tells a start under way to give up when stopping", async () => {
    const start = vi.fn(
      (_ca: unknown, signal: AbortSignal) =>
        new Promise<EgressProxy>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    const { journal, listener: up } = run({ start });
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    await up.stop();

    expect(journal).toEqual(["sweep", "starting", "ca", "release", "stopped"]);
  });

  it("does not claim to listen while its row waits to say stopped", async () => {
    const { world, listener: up, serve } = run();
    serve.listenerStopped.mockImplementation(() => new Promise(() => {}));
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));
    world.held = false;
    await vi.waitFor(() => expect(serve.listenerStopped).toHaveBeenCalled());

    expect(up.state()).toEqual({ kind: "waiting" });
    listener = null;
  });

  it("takes the CA up in the holder's transactions", async () => {
    const takeUpCa = vi
      .fn<EgressListenerDeps["takeUpCa"]>()
      .mockResolvedValue({ key: "", cert: "" });
    const { world, listener: up } = run({ takeUpCa });
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));
    const runInTx = expectDefined(takeUpCa.mock.calls[0], "the call")[0];
    world.held = false;

    await expect(runInTx(async () => "written")).rejects.toThrow("lock was lost");
  });

  it("publishes a CA it cannot read, and reads it again", async () => {
    const takeUpCa = vi
      .fn<EgressListenerDeps["takeUpCa"]>()
      .mockRejectedValueOnce(new Error("no secret"))
      .mockResolvedValue({ key: "k", cert: "c" });
    const { journal, listener: up } = run({ takeUpCa });
    await vi.waitFor(() => expect(up.state().kind).toBe("listening"));

    expect(journal).toContain("failed ca_unavailable");
    expect(takeUpCa).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["before it is up", (serve: ServeStoreMock) => serve.listenerListening],
    ["while it is up", (serve: ServeStoreMock) => serve.heartbeat],
  ])("gives the lock up when its row is another holder's %s", async (_when, moved) => {
    const { journal, listener: up, serve } = run({ timing: ONE_HOLD });
    moved(serve).mockResolvedValueOnce(false);
    await vi.waitFor(() => expect(journal).toContain("stopped"));

    expect(journal.slice(-3)).toEqual(["close", "release", "stopped"]);
    await vi.waitFor(() => expect(up.state()).toEqual({ kind: "waiting" }));
  });

  it("gives the lock up when a failure is recorded on another holder's row", async () => {
    const start = vi.fn<EgressListenerDeps["start"]>().mockRejectedValue(new Error("no"));
    const { journal, serve } = run({ start, timing: ONE_HOLD });
    serve.listenerFailed.mockResolvedValue(false);
    await vi.waitFor(() => expect(journal).toContain("release"));

    expect(start).toHaveBeenCalledTimes(1);
  });

  it("writes as the holder, but for its own row's end", async () => {
    const lost: Transactor = async () => {
      throw new Error("the egress proxy lock was lost");
    };
    const release = vi.fn(async () => undefined);
    const held: HeldProxyLock = { held: async () => true, runInTx: lost, release };
    const { journal } = run({ lock: { tryTake: async () => held } });
    await vi.waitFor(() => expect(release).toHaveBeenCalled());

    await vi.waitFor(() => expect(journal).toContain("stopped"));
    expect(new Set(journal)).toEqual(new Set(["stopped"]));
  });

  it("stops while the database does not answer a heartbeat", async () => {
    const { journal, listener: up, serve } = run();
    serve.heartbeat.mockReturnValue(new Promise(() => {}));
    await vi.waitFor(() => expect(serve.heartbeat).toHaveBeenCalled());
    await up.stop();

    expect(journal).toEqual([...UP, "close", "release", "stopped"]);
  });
});
