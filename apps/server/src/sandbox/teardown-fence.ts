import type { Transactor } from "../db/index.js";
import type { DockerContainer, DockerFacade } from "./docker-facade.js";

/**
 * What a task's teardown runs behind when its caller can lose the task while
 * it runs. Both reject once the caller has, and keep rejecting.
 */
export interface TeardownFence {
  /** The teardown's transactor, for its reads and its rows' transitions. */
  runInTx: Transactor;
  /** Read just before each effect no transaction covers. */
  check(): Promise<void>;
}

/** What a reap calls on the daemon. */
export interface ReapDocker
  extends Pick<DockerFacade, "getNetwork" | "getVolume" | "listNetworks"> {
  getContainer(id: string): Pick<DockerContainer, "kill" | "remove">;
}

/**
 * `docker`, each kill and removal behind `fence.check`. A reap reads its
 * rejection as the daemon's failure and leaves the row, and the teardown's
 * next step meets the same rejection.
 */
export function fencedDocker(docker: ReapDocker, fence: Pick<TeardownFence, "check">): ReapDocker {
  const behind =
    <A extends unknown[]>(effect: (...args: A) => Promise<unknown>) =>
    async (...args: A): Promise<unknown> => {
      await fence.check();
      return effect(...args);
    };
  return {
    getContainer: (id) => {
      const container = docker.getContainer(id);
      return {
        kill: behind((opts) => container.kill(opts)),
        remove: behind((opts) => container.remove(opts)),
      };
    },
    listNetworks: (opts) => docker.listNetworks(opts),
    getNetwork: (id) => {
      const network = docker.getNetwork(id);
      return { remove: behind((opts) => network.remove(opts)) };
    },
    getVolume: (name) => {
      const volume = docker.getVolume(name);
      return {
        inspect: (opts) => volume.inspect(opts),
        remove: behind((opts) => volume.remove(opts)),
      };
    },
  };
}
