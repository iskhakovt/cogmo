import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SandboxClient, SandboxSession, SessionSpec } from "../../sandbox/index.js";
import { confinedSandbox } from "./confined-sandbox.js";

const SPEC: SessionSpec = {
  taskId: "0190a5f0-0000-7000-8000-000000000001",
  image: "cogmo-skills:test",
  resourceLimits: { cpus: 1, memory_bytes: 1024, pids: 16 },
  expiresAt: new Date(0),
  network: "none",
  dockerSocket: false,
  egressSocket: { targetPath: "/egress/proxy.sock", caBundlePath: "/sockets/ca.pem" },
};

describe("confinedSandbox", () => {
  it("creates a session whose egress socket is its only way out", async () => {
    const sandbox = mock<SandboxClient>();
    const session = mock<SandboxSession>();
    sandbox.create.mockResolvedValue(session);

    expect(await confinedSandbox(sandbox).create(SPEC)).toBe(session);
    expect(sandbox.create).toHaveBeenCalledExactlyOnceWith(SPEC);
  });

  const { egressSocket: _none, ...noSocket } = SPEC;
  it.each<[string, SessionSpec]>([
    ["with a network", { ...SPEC, network: "bridge" }],
    ["without an egress socket", noSocket],
    ["that reaches the Docker daemon", { ...SPEC, dockerSocket: true }],
  ])("refuses a session %s", async (_what, spec) => {
    const sandbox = mock<SandboxClient>();

    await expect(confinedSandbox(sandbox).create(spec)).rejects.toThrow("egress socket alone");
    expect(sandbox.create).not.toHaveBeenCalled();
  });
});
