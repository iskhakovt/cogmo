import type { DockerFacade } from "./docker-facade.js";

/**
 * The OCI runtime every Local-Docker container runs under, task containers
 * and their children alike: their `HostConfig.Runtime`, and the
 * `containers.runtime` their rows record (design/sandbox.md → Runtime).
 */
export const OCI_RUNTIME = "runc";

/**
 * Confirm {@link OCI_RUNTIME} is registered on the host Docker daemon.
 * Throws — never falls back. The caller surfaces this at startup so
 * misconfiguration fails loudly.
 */
export async function assertRuntimeAvailable(docker: DockerFacade): Promise<void> {
  const info = await docker.info();
  const runtimes = info.Runtimes ?? {};
  if (!(OCI_RUNTIME in runtimes)) {
    const registered = Object.keys(runtimes).join(", ") || "<none>";
    throw new Error(
      `The sandbox requires Docker runtime '${OCI_RUNTIME}' to be registered, ` +
        `but the daemon only knows: ${registered}. The sandbox runs on a rootless Docker ` +
        `daemon, which registers runc by default (design/sandbox.md → Runtime).`,
    );
  }
}
