import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../db/index.js";
import type { Liveness } from "../liveness/registry.js";
import type { McpRegistryImpl } from "../mcp/registry.js";
import type { SandboxClient } from "../sandbox/index.js";
import type { DrizzleSandboxStore } from "../sandbox/store/index.js";
import type { SkillRunnerImpl } from "../skills/runner.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import { expectDefined } from "../test/assertions.js";
import type { ChannelAdapter } from "../transport/registry.js";
import {
  SERVE_SHUTDOWN_BOUNDS,
  type ServeResources,
  type ShutdownBounds,
  serveResources,
  shutdownServe,
} from "./shutdown.js";

const BOUNDS: ShutdownBounds = {
  webDrainMs: 100,
  temporalGraceMs: 200,
  inngestDrainMs: 250,
  owedRelayMs: 150,
  stepMs: 300,
};

/** Teardown resources whose steps are healthy stubs unless overridden. */
function resources(steps: Partial<ServeResources> = {}): ServeResources {
  return {
    owedRelay: { stop: vi.fn(async () => {}) },
    web: { close: vi.fn(async () => {}) },
    temporalWorker: { stop: vi.fn(async () => {}) },
    inngest: { close: vi.fn(async () => {}) },
    temporal: { close: vi.fn(async () => {}) },
    connectors: { close: vi.fn(async () => {}) },
    adapters: [channel("telegram", async () => {})],
    liveness: { stop: vi.fn() },
    codingStreams: { close: vi.fn() },
    mcpRegistry: { stop: vi.fn(async () => {}) },
    skills: { shutdown: vi.fn(async () => {}) },
    sandbox: { shutdown: vi.fn(async () => {}) },
    egress: { stop: vi.fn(async () => {}) },
    closeInstance: vi.fn(async () => {}),
    ...steps,
  };
}

function channel(channelType: string, stop: () => Promise<void>) {
  return { channelType, adapter: { stop: vi.fn(stop) } };
}

function never(): Promise<void> {
  return new Promise(() => {});
}

/** Steps that record when they start and end, finishing a macrotask after they start. */
function recorder() {
  const events: string[] = [];
  const step = (name: string) => async () => {
    events.push(`${name} start`);
    await new Promise((resolve) => setImmediate(resolve));
    events.push(`${name} end`);
  };
  return { events, step };
}

describe("shutdownServe", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops the owed-event relay within its bound before anything else, then runs the rest", async () => {
    vi.useFakeTimers();
    const web = { close: vi.fn(async () => {}) };

    const shutdown = shutdownServe(resources({ owedRelay: { stop: never }, web }), BOUNDS);
    await vi.advanceTimersByTimeAsync(BOUNDS.owedRelayMs - 1);
    expect(web.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const outcomes = await shutdown;

    expect(outcomes[0]).toEqual({
      step: "owed-event relay",
      outcome: "timed_out",
      ms: BOUNDS.owedRelayMs,
    });
    expect(web.close).toHaveBeenCalledOnce();
  });

  it("gives the owed-event relay 3 s in serve's bounds, then abandons its pass and goes on", async () => {
    vi.useFakeTimers();
    const web = { close: vi.fn(async () => {}) };

    const shutdown = shutdownServe(
      resources({ owedRelay: { stop: never }, web }),
      SERVE_SHUTDOWN_BOUNDS,
    );
    await vi.advanceTimersByTimeAsync(2_999);
    expect(web.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(web.close).toHaveBeenCalledOnce();
    const outcomes = await shutdown;

    expect(outcomes[0]).toEqual({ step: "owed-event relay", outcome: "timed_out", ms: 3_000 });
  });

  it("gives the web server its drain", async () => {
    const web = { close: vi.fn(async () => {}) };

    await shutdownServe(resources({ web }), BOUNDS);

    expect(web.close).toHaveBeenCalledWith(BOUNDS.webDrainMs);
  });

  it("finishes each step before the next starts", async () => {
    const { events, step } = recorder();

    await shutdownServe(
      resources({
        owedRelay: { stop: step("relay") },
        web: { close: step("web") },
        temporalWorker: { stop: step("worker") },
        inngest: { close: step("inngest") },
        temporal: { close: step("connection") },
        connectors: { close: step("connectors") },
        adapters: [channel("telegram", step("telegram"))],
        liveness: { stop: () => events.push("liveness") },
        codingStreams: { close: () => events.push("coding streams") },
        mcpRegistry: { stop: step("mcp") },
        skills: { shutdown: step("skills") },
        sandbox: { shutdown: step("sandbox") },
        egress: { stop: step("egress") },
        closeInstance: step("instance"),
      }),
      BOUNDS,
    );

    expect(events).toEqual([
      "relay start",
      "relay end",
      "web start",
      "worker start",
      "inngest start",
      "web end",
      "worker end",
      "inngest end",
      "liveness",
      "connectors start",
      "connectors end",
      "telegram start",
      "telegram end",
      "coding streams",
      "mcp start",
      "mcp end",
      "skills start",
      "skills end",
      "sandbox start",
      "sandbox end",
      "egress start",
      "egress end",
      "instance start",
      "instance end",
      "connection start",
      "connection end",
    ]);
  });

  it("stops the channel adapters concurrently", async () => {
    const { events, step } = recorder();

    await shutdownServe(
      resources({ adapters: [channel("telegram", step("telegram")), channel("web", step("web"))] }),
      BOUNDS,
    );

    expect(events).toEqual(["telegram start", "web start", "telegram end", "web end"]);
  });

  it("reports every step, adapters by channel", async () => {
    const outcomes = await shutdownServe(
      resources({
        adapters: [channel("telegram", async () => {}), channel("web", async () => {})],
      }),
      BOUNDS,
    );

    expect(outcomes).toEqual([
      { step: "owed-event relay", outcome: "done" },
      { step: "web server", outcome: "done" },
      { step: "temporal worker", outcome: "done" },
      { step: "inngest", outcome: "done" },
      { step: "liveness", outcome: "done" },
      { step: "connector server", outcome: "done" },
      { step: "telegram adapter", outcome: "done" },
      { step: "web adapter", outcome: "done" },
      { step: "coding streams", outcome: "done" },
      { step: "mcp", outcome: "done" },
      { step: "skills pool", outcome: "done" },
      { step: "sandbox", outcome: "done" },
      { step: "skills egress proxy", outcome: "done" },
      { step: "sandbox instance", outcome: "done" },
      { step: "temporal connection", outcome: "done" },
    ]);
  });

  it("reports a step that overruns its bound and runs the next", async () => {
    vi.useFakeTimers();
    const closeInstance = vi.fn(async () => {});

    const shutdown = shutdownServe(
      resources({ mcpRegistry: { stop: never }, closeInstance }),
      BOUNDS,
    );
    await vi.advanceTimersByTimeAsync(BOUNDS.stepMs);
    const outcomes = await shutdown;

    expect(outcomes).toContainEqual({ step: "mcp", outcome: "timed_out", ms: BOUNDS.stepMs });
    expect(outcomes).toContainEqual({ step: "sandbox instance", outcome: "done" });
    expect(closeInstance).toHaveBeenCalledTimes(1);
  });

  it("bounds the web step by its drain plus the step cap", async () => {
    vi.useFakeTimers();

    const shutdown = shutdownServe(resources({ web: { close: never } }), BOUNDS);
    await vi.advanceTimersByTimeAsync(BOUNDS.webDrainMs + BOUNDS.stepMs - 1);
    let settled = false;
    void shutdown.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const outcomes = await shutdown;

    expect(outcomes[1]).toEqual({
      step: "web server",
      outcome: "timed_out",
      ms: BOUNDS.webDrainMs + BOUNDS.stepMs,
    });
  });

  it("bounds the worker step by its grace time plus the step cap, and leaves the connection open", async () => {
    vi.useFakeTimers();
    const temporal = { close: vi.fn(async () => {}) };

    const shutdown = shutdownServe(
      resources({ temporalWorker: { stop: never }, temporal }),
      BOUNDS,
    );
    await vi.advanceTimersByTimeAsync(BOUNDS.temporalGraceMs + BOUNDS.stepMs - 1);
    let settled = false;
    void shutdown.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(BOUNDS.stepMs);
    const outcomes = await shutdown;

    expect(outcomes[2]).toEqual({
      step: "temporal worker",
      outcome: "timed_out",
      ms: BOUNDS.temporalGraceMs + BOUNDS.stepMs,
    });
    expect(temporal.close).not.toHaveBeenCalled();
    expect(outcomes.at(-1)).toEqual({
      step: "temporal connection",
      outcome: "skipped",
      reason: expect.any(String),
    });
  });

  it("bounds the Inngest step by its drain, and runs the rest of the teardown", async () => {
    vi.useFakeTimers();
    const temporal = { close: vi.fn(async () => {}) };

    const shutdown = shutdownServe(resources({ inngest: { close: never }, temporal }), BOUNDS);
    await vi.advanceTimersByTimeAsync(BOUNDS.inngestDrainMs);
    const outcomes = await shutdown;

    expect(outcomes[3]).toEqual({
      step: "inngest",
      outcome: "timed_out",
      ms: BOUNDS.inngestDrainMs,
    });
    expect(temporal.close).toHaveBeenCalledTimes(1);
  });

  it("closes the connection when the worker stopped with a failure", async () => {
    const temporal = { close: vi.fn(async () => {}) };
    const failure = new Error("worker failed");

    const outcomes = await shutdownServe(
      resources({ temporalWorker: { stop: vi.fn().mockRejectedValue(failure) }, temporal }),
      BOUNDS,
    );

    expect(outcomes).toContainEqual({ step: "temporal worker", outcome: "failed", error: failure });
    expect(temporal.close).toHaveBeenCalledTimes(1);
  });

  it("tears down only what started: no web step or worker step for one that never ran", async () => {
    const temporal = { close: vi.fn(async () => {}) };

    const outcomes = await shutdownServe(
      resources({ web: null, temporalWorker: null, inngest: null, connectors: null, temporal }),
      BOUNDS,
    );

    expect(outcomes.map(({ step }) => step)).not.toContain("web server");
    expect(outcomes.map(({ step }) => step)).not.toContain("temporal worker");
    expect(outcomes.map(({ step }) => step)).not.toContain("inngest");
    expect(outcomes.at(-1)).toEqual({ step: "temporal connection", outcome: "done" });
    expect(temporal.close).toHaveBeenCalledTimes(1);
  });

  it("reports a step that throws and runs the next", async () => {
    const failure = new Error("server gone");
    const closeInstance = vi.fn(async () => {});

    const outcomes = await shutdownServe(
      resources({ mcpRegistry: { stop: vi.fn().mockRejectedValue(failure) }, closeInstance }),
      BOUNDS,
    );

    expect(outcomes).toContainEqual({ step: "mcp", outcome: "failed", error: failure });
    expect(closeInstance).toHaveBeenCalledTimes(1);
  });

  it("leaves the instance open when the skills pool overruns its bound", async () => {
    vi.useFakeTimers();
    const closeInstance = vi.fn(async () => {});

    const shutdown = shutdownServe(
      resources({ skills: { shutdown: never }, closeInstance }),
      BOUNDS,
    );
    await vi.advanceTimersByTimeAsync(BOUNDS.stepMs);
    const outcomes = await shutdown;

    expect(closeInstance).not.toHaveBeenCalled();
    expect(outcomes).toContainEqual({
      step: "sandbox instance",
      outcome: "skipped",
      reason: expect.any(String),
    });
  });

  it("leaves the instance open when the sandbox step fails", async () => {
    const closeInstance = vi.fn(async () => {});

    const outcomes = await shutdownServe(
      resources({
        sandbox: { shutdown: vi.fn().mockRejectedValue(new Error("daemon gone")) },
        closeInstance,
      }),
      BOUNDS,
    );

    expect(closeInstance).not.toHaveBeenCalled();
    expect(outcomes).toContainEqual({
      step: "sandbox instance",
      outcome: "skipped",
      reason: expect.any(String),
    });
  });

  it("skips the connector server step when none runs", async () => {
    const outcomes = await shutdownServe(resources({ connectors: null }), BOUNDS);

    expect(outcomes.map(({ step }) => step)).not.toContain("connector server");
  });

  it("skips the sandbox steps when there is no sandbox", async () => {
    const outcomes = await shutdownServe(resources({ sandbox: null, closeInstance: null }), BOUNDS);

    expect(outcomes.map(({ step }) => step)).toEqual([
      "owed-event relay",
      "web server",
      "temporal worker",
      "inngest",
      "liveness",
      "connector server",
      "telegram adapter",
      "coding streams",
      "mcp",
      "skills pool",
      "skills egress proxy",
      "temporal connection",
    ]);
  });
});

describe("serveResources", () => {
  const FAKE_TX = { __mockTx: true } as never;
  const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

  function boot(sandboxInstanceId: string | null) {
    return {
      runInTx: fakeRunInTx,
      sandboxStore: mock<DrizzleSandboxStore>(),
      sandbox: null,
      sandboxInstanceId,
      adapters: [],
      liveness: mock<Liveness>(),
      codingStreams: { close: vi.fn() },
      mcpRegistry: mock<McpRegistryImpl>(),
      skillRunner: mock<SkillRunnerImpl>(),
      egressListener: { stop: vi.fn(async () => {}) },
      owedRelay: mock<OwedEventRelay>(),
      orchestration: { temporal: { close: vi.fn(async () => {}) } },
    };
  }

  function started() {
    const { web, temporalWorker, inngest } = resources();
    return { web, connectors: null, worker: temporalWorker, inngest };
  }

  it("hands each started resource to its teardown step", () => {
    const sandbox = mock<SandboxClient>();
    const adapters = [
      {
        channelType: "telegram",
        channelId: "channel-1",
        adapter: mock<ChannelAdapter["adapter"]>(),
      },
    ];
    const deps = { ...boot("instance-1"), sandbox, adapters };
    const { web, connectors, temporalWorker, inngest } = resources();

    expect(
      serveResources(deps, { web, connectors, worker: temporalWorker, inngest }),
    ).toMatchObject({
      owedRelay: deps.owedRelay,
      web,
      temporalWorker,
      inngest,
      temporal: deps.orchestration.temporal,
      connectors,
      adapters,
      liveness: deps.liveness,
      codingStreams: deps.codingStreams,
      mcpRegistry: deps.mcpRegistry,
      skills: deps.skillRunner,
      sandbox,
      egress: deps.egressListener,
    });
  });

  it("closes this process's instance row", async () => {
    const deps = boot("instance-1");

    const { closeInstance } = serveResources(deps, started());
    await expectDefined(closeInstance, "closeInstance")();

    expect(deps.sandboxStore.closeInstance).toHaveBeenCalledWith(FAKE_TX, "instance-1");
  });

  it("has no instance row to close without a sandbox instance", () => {
    expect(serveResources(boot(null), started()).closeInstance).toBeNull();
  });
});
