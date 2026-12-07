import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { runBootChecks } from "./boot/checks.js";
import { bootstrapCore } from "./boot/core.js";
import { bootstrapRuntime } from "./boot/runtime.js";
import { bootstrapSandbox } from "./boot/sandbox.js";
import { bootstrapSkillRunner, reconcileSkillsMirrorAtBoot } from "./boot/skills.js";
import type { CoreDeps, RuntimeDeps, SandboxDeps, SkillRunnerHandle } from "./boot/stages.js";
import { connectOrchestration, createOrchestration, type Orchestration } from "./boot/temporal.js";
import { bootstrap } from "./index.js";
import type { TemporalConnection } from "./temporal/client.js";

vi.mock("./boot/checks.js", () => ({
  checkInngestAuth: vi.fn(),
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
  temporalTarget: vi.fn(),
}));
vi.mock("./boot/sandbox.js", () => ({ bootstrapSandbox: vi.fn() }));
vi.mock("./boot/skills.js", () => ({
  bootstrapSkillRunner: vi.fn(),
  reconcileSkillsMirrorAtBoot: vi.fn(),
}));

describe("bootstrap", () => {
  it("starts the runtime only once the skills remote's boot reconcile has finished", async () => {
    vi.mocked(bootstrapCore).mockResolvedValue(mock<CoreDeps>());
    vi.mocked(runBootChecks).mockImplementation(async (context, checks) => {
      for (const check of checks) await check(context);
    });
    vi.mocked(connectOrchestration).mockResolvedValue(mock<TemporalConnection>());
    vi.mocked(createOrchestration).mockReturnValue(mock<Orchestration>());
    vi.mocked(bootstrapSandbox).mockResolvedValue(mock<SandboxDeps>());
    vi.mocked(bootstrapSkillRunner).mockResolvedValue(mock<SkillRunnerHandle>());
    vi.mocked(bootstrapRuntime).mockResolvedValue(mock<RuntimeDeps>());
    let finishReconcile: () => void = () => {};
    vi.mocked(reconcileSkillsMirrorAtBoot).mockReturnValue(
      new Promise<void>((resolve) => {
        finishReconcile = resolve;
      }),
    );

    const booted = bootstrap();
    await vi.waitFor(() => expect(reconcileSkillsMirrorAtBoot).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(bootstrapRuntime).not.toHaveBeenCalled();

    finishReconcile();
    await booted;
    expect(bootstrapRuntime).toHaveBeenCalledTimes(1);
  });

  it("connects Temporal in the boot checks and hands the runtime the orchestration's publisher", async () => {
    const connection = mock<TemporalConnection>();
    const orchestration = mock<Orchestration>();
    vi.mocked(bootstrapCore).mockResolvedValue(mock<CoreDeps>());
    vi.mocked(runBootChecks).mockImplementation(async (context, checks) => {
      for (const check of checks) await check(context);
    });
    vi.mocked(connectOrchestration).mockResolvedValue(connection);
    vi.mocked(createOrchestration).mockReturnValue(orchestration);
    vi.mocked(bootstrapSandbox).mockResolvedValue(mock<SandboxDeps>());
    vi.mocked(bootstrapSkillRunner).mockResolvedValue(mock<SkillRunnerHandle>());
    vi.mocked(bootstrapRuntime).mockResolvedValue(mock<RuntimeDeps>());
    vi.mocked(reconcileSkillsMirrorAtBoot).mockResolvedValue();

    const booted = await bootstrap();

    expect(createOrchestration).toHaveBeenCalledWith(connection, []);
    expect(bootstrapRuntime).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      orchestration.publisher,
      expect.anything(),
    );
    expect(booted.orchestration).toBe(orchestration);
  });

  it("closes the Temporal connection when another boot check fails after it connected", async () => {
    const connection = mock<TemporalConnection>();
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

  it("closes the Temporal connection when a stage after the boot checks fails", async () => {
    const connection = mock<TemporalConnection>();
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
});
