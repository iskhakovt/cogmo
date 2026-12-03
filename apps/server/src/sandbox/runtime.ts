import type { DockerFacade } from "./docker-facade.js";

/** `SANDBOX_RUNTIME`, which is also the Docker runtime's name. */
export type SandboxRuntime = "runc";

/**
 * Confirm the configured runtime is registered on the host Docker daemon.
 * Throws — never falls back. The caller surfaces this at startup so
 * misconfiguration fails loudly.
 */
export async function assertRuntimeAvailable(
  docker: DockerFacade,
  runtime: SandboxRuntime,
): Promise<void> {
  const info = await docker.info();
  const runtimes = info.Runtimes ?? {};
  if (!(runtime in runtimes)) {
    const registered = Object.keys(runtimes).join(", ") || "<none>";
    throw new Error(
      `SANDBOX_RUNTIME=${runtime} requires Docker runtime '${runtime}' to be registered, ` +
        `but the daemon only knows: ${registered}. The sandbox runs on a rootless Docker ` +
        `daemon, which registers runc by default (design/sandbox.md → Runtime).`,
    );
  }
}
