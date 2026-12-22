import type { Transactor } from "../db/index.js";
import type { DockerFacade } from "./docker-facade.js";
import type { SandboxClient } from "./index.js";
import type { CogmoSocketProxy } from "./proxy/index.js";
import type { SandboxStore } from "./store/index.js";
import { LocalDockerSandboxClient } from "./supervisor.js";
import type { VolumeNameLock } from "./volume-name-lock.js";

/**
 * The sandbox backend's dependencies. Local-Docker is the only backend: it
 * requires the host stack (a rootless Docker daemon, the proxy, the askpass
 * bind-mount root).
 */
export interface SandboxBackendOptions {
  docker: DockerFacade;
  store: SandboxStore;
  runInTx: Transactor;
  instanceId: string;
  volumeNameLock: VolumeNameLock;
  proxy?: CogmoSocketProxy;
  askpassBaseDir?: string;
  socketDir?: string;
}

/** Construct the sandbox client. */
export async function createSandboxBackend(opts: SandboxBackendOptions): Promise<SandboxClient> {
  return LocalDockerSandboxClient.create({
    docker: opts.docker,
    store: opts.store,
    runInTx: opts.runInTx,
    instanceId: opts.instanceId,
    volumeNameLock: opts.volumeNameLock,
    ...(opts.proxy && { proxy: opts.proxy }),
    ...(opts.askpassBaseDir && { askpassBaseDir: opts.askpassBaseDir }),
    ...(opts.socketDir && { socketDir: opts.socketDir }),
  });
}
