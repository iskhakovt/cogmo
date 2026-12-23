import Docker from "dockerode";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { runBootChecks } from "./boot/checks.js";
import { bootstrapCore } from "./boot/core.js";
import type { SkillEgress } from "./boot/egress.js";
import { bootstrapRuntime } from "./boot/runtime.js";
import { bootstrapSandbox, checkSandboxDaemons } from "./boot/sandbox.js";
import { bootstrapSkillRunner } from "./boot/skills.js";
import type { CoreDeps, RuntimeDeps, SandboxDeps, SkillRunnerHandle } from "./boot/stages.js";
import {
  type CheckedTemporal,
  connectOrchestration,
  createOrchestration,
  type Orchestration,
  refuseOtherNamespace,
} from "./boot/temporal.js";
import type { Transactor } from "./db/index.js";
import { bootstrap } from "./index.js";
import type { DrizzleServeStore } from "./serve/store/index.js";

vi.mock("./boot/checks.js", () => ({
  checkS3Bucket: vi.fn(),
  independentProbeContext: vi.fn(),
  runBootChecks: vi.fn(),
}));
vi.mock("./boot/core.js", () => ({ bootstrapCore: vi.fn() }));
vi.mock("./boot/memory.js", () => ({ verifyHindsight: vi.fn() }));
vi.mock("./boot/runtime.js", () => ({ bootstrapRuntime: vi.fn(), temporalFunctions: () => [] }));
vi.mock("./boot/temporal.js", () => ({
  connectOrchestration: vi.fn(),
  createOrchestration: vi.fn(),
  refuseOtherNamespace: vi.fn(),
  temporalTarget: vi.fn(),
}));
vi.mock("./boot/sandbox.js", () => ({
  bootstrapSandbox: vi.fn(),
  checkSandboxDaemons: vi.fn(),
}));
vi.mock("./boot/skills.js", () => ({ bootstrapSkillRunner: vi.fn() }));

describe("bootstrap", () => {
  it("refuses a sandbox daemon before stage 1 migrates the database", async () => {
    const refusal = new Error("daemon running as root");
    vi.mocked(checkSandboxDaemons).mockRejectedValueOnce(refusal);

    await expect(bootstrap()).rejects.toBe(refusal);

    expect(bootstrapCore).not.toHaveBeenCalled();
  });

  it("connects Temporal in the boot checks and hands the runtime the orchestration", async () => {
    const connection = mock<CheckedTemporal>();
    const orchestration = mock<Orchestration>();
    vi.mocked(bootstrapCore).mockResolvedValue(mock<CoreDeps>());
    vi.mocked(runBootChecks).mockImplementation(async (context, checks) => {
      for (const check of checks) await check(context);
    });
    vi.mocked(connectOrchestration).mockResolvedValue(connection);
    vi.mocked(createOrchestration).mockReturnValue(orchestration);
    vi.mocked(bootstrapSandbox).mockResolvedValue(mock<SandboxDeps>());
    vi.mocked(bootstrapSkillRunner).mockResolvedValue({
      skillRunner: mock<SkillRunnerHandle["skillRunner"]>(),
      egress: null,
    });
    vi.mocked(bootstrapRuntime).mockResolvedValue(mock<RuntimeDeps>());

    const booted = await bootstrap();

    expect(createOrchestration).toHaveBeenCalledWith(connection, []);
    expect(bootstrapRuntime).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      orchestration,
      expect.anything(),
    );
    expect(booted.orchestration).toBe(orchestration);
  });

  it("records the process once, for its sandbox, which gets the checked daemon, and its egress listener", async () => {
    const serveStore = mock<DrizzleServeStore>();
    serveStore.insertInstance.mockResolvedValue("process-1");
    const runInTx: Transactor = (cb) => cb({ __mockTx: true } as never);
    const listen = vi.fn(() => ({ state: vi.fn(), stop: vi.fn(async () => {}) }));
    const docker = new Docker();
    vi.mocked(checkSandboxDaemons).mockResolvedValueOnce(docker);
    vi.mocked(bootstrapCore).mockResolvedValue(mock<CoreDeps>({ runInTx, serveStore }));
    vi.mocked(runBootChecks).mockImplementation(async (context, checks) => {
      for (const check of checks) await check(context);
    });
    vi.mocked(connectOrchestration).mockResolvedValue(mock<CheckedTemporal>());
    vi.mocked(createOrchestration).mockReturnValue(mock<Orchestration>());
    vi.mocked(bootstrapSandbox).mockResolvedValue(mock<SandboxDeps>());
    vi.mocked(bootstrapSkillRunner).mockResolvedValue({
      skillRunner: mock<SkillRunnerHandle["skillRunner"]>(),
      egress: { run: mock<SkillEgress["run"]>(), listen },
    });
    vi.mocked(bootstrapRuntime).mockResolvedValue(mock<RuntimeDeps>());

    await bootstrap();

    expect(serveStore.insertInstance).toHaveBeenCalledTimes(1);
    expect(listen).toHaveBeenCalledWith("process-1");
    expect(bootstrapSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ serveInstanceId: "process-1" }),
      docker,
      expect.anything(),
    );
  });

  it("closes the Temporal connection when another boot check fails after it connected", async () => {
    const connection = mock<CheckedTemporal>();
    connection.close.mockResolvedValue();
    const failure = new Error("bucket missing");
    vi.mocked(bootstrapCore).mockResolvedValue(mock<CoreDeps>());
    vi.mocked(connectOrchestration).mockResolvedValue(connection);
    vi.mocked(runBootChecks).mockImplementation(async (context, checks) => {
      for (const check of checks) await Promise.resolve(check(context)).catch(() => undefined);
      throw failure;
    });

    await expect(bootstrap()).rejects.toBe(failure);

    expect(connection.close).toHaveBeenCalledTimes(1);
  });

  it("stops the egress listener when the runtime fails to start", async () => {
    const connection = mock<CheckedTemporal>();
    connection.close.mockResolvedValue();
    const listener = { state: vi.fn(), stop: vi.fn(async () => {}) };
    const failure = new Error("catalog down");
    vi.mocked(bootstrapCore).mockResolvedValue(mock<CoreDeps>());
    vi.mocked(runBootChecks).mockImplementation(async (context, checks) => {
      for (const check of checks) await check(context);
    });
    vi.mocked(connectOrchestration).mockResolvedValue(connection);
    vi.mocked(createOrchestration).mockReturnValue(mock<Orchestration>());
    vi.mocked(bootstrapSandbox).mockResolvedValue(mock<SandboxDeps>());
    vi.mocked(bootstrapSkillRunner).mockResolvedValue({
      skillRunner: mock<SkillRunnerHandle["skillRunner"]>(),
      egress: { run: mock<SkillEgress["run"]>(), listen: () => listener },
    });
    vi.mocked(bootstrapRuntime).mockRejectedValueOnce(failure);

    await expect(bootstrap()).rejects.toBe(failure);

    expect(listener.stop).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    try {
      listener.stop.mockImplementation(() => new Promise<void>(() => {}));
      vi.mocked(bootstrapRuntime).mockRejectedValueOnce(failure);
      const failed = expect(bootstrap()).rejects.toBe(failure);
      await vi.advanceTimersByTimeAsync(60_000);
      await failed;
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes the Temporal connection when a stage after the boot checks fails", async () => {
    const connection = mock<CheckedTemporal>();
    connection.close.mockResolvedValue();
    const failure = new Error("sandbox down");
    vi.mocked(bootstrapCore).mockResolvedValue(mock<CoreDeps>());
    vi.mocked(runBootChecks).mockImplementation(async (context, checks) => {
      for (const check of checks) await check(context);
    });
    vi.mocked(connectOrchestration).mockResolvedValue(connection);
    vi.mocked(createOrchestration).mockReturnValue(mock<Orchestration>());
    vi.mocked(bootstrapSandbox).mockRejectedValue(failure);

    await expect(bootstrap()).rejects.toBe(failure);

    expect(connection.close).toHaveBeenCalledTimes(1);
  });

  it("refuses another namespace before the sandbox stage, and closes the connection", async () => {
    const connection = mock<CheckedTemporal>();
    connection.close.mockResolvedValue();
    const refusal = new Error("other namespace");
    const core = mock<CoreDeps>({ agentStore: mock<CoreDeps["agentStore"]>() });
    vi.mocked(bootstrapCore).mockResolvedValue(core);
    vi.mocked(runBootChecks).mockImplementation(async (context, checks) => {
      for (const check of checks) await check(context);
    });
    vi.mocked(connectOrchestration).mockResolvedValue(connection);
    vi.mocked(refuseOtherNamespace).mockRejectedValueOnce(refusal);

    await expect(bootstrap()).rejects.toBe(refusal);

    expect(refuseOtherNamespace).toHaveBeenCalledWith(
      { runInTx: core.runInTx, store: core.agentStore },
      connection,
    );
    expect(bootstrapSandbox).not.toHaveBeenCalled();
    expect(bootstrapRuntime).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalledTimes(1);
  });
});
