import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { DockerFacade } from "./docker-facade.js";
import { assertRuntimeAvailable } from "./runtime.js";

function fakeDocker(runtimes: Record<string, unknown>): DockerFacade {
  const docker = mock<DockerFacade>();
  docker.info.mockResolvedValue({ Runtimes: runtimes });
  return docker;
}

describe("assertRuntimeAvailable", () => {
  it("passes when runc is registered", async () => {
    await expect(assertRuntimeAvailable(fakeDocker({ runc: {} }), "runc")).resolves.toBeUndefined();
  });

  it("names the runtimes the daemon has when runc is missing, and only runc as the fix", async () => {
    const failure = await assertRuntimeAvailable(fakeDocker({ crun: {} }), "runc").catch(
      (e: unknown) => e,
    );

    expect(failure).toBeInstanceOf(Error);
    const message = failure instanceof Error ? failure.message : "";
    expect(message).toMatch(/SANDBOX_RUNTIME=runc requires Docker runtime 'runc'.*knows: crun/s);
    expect(message).not.toMatch(/sysbox/i);
  });

  it("throws when no runtimes at all are reported", async () => {
    await expect(assertRuntimeAvailable(fakeDocker({}), "runc")).rejects.toThrow(/<none>/);
  });

  it("propagates docker.info() failures", async () => {
    const docker = mock<DockerFacade>();
    docker.info.mockRejectedValue(new Error("docker daemon unreachable"));
    await expect(assertRuntimeAvailable(docker, "runc")).rejects.toThrow(/unreachable/);
  });
});
