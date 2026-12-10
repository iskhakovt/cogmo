/**
 * Narrow project-owned interface over the dockerode `Docker` class.
 *
 * The supervisor / runtime helpers only need ~7 methods on `Docker` plus a
 * handful of methods on the returned `Container`, `Image`, and `Exec`
 * objects. Declaring this facade explicitly:
 *
 *   1. Removes the `as unknown as Docker` cast scattered across test stubs —
 *      tests now build objects that structurally satisfy `DockerFacade`,
 *      no escape hatch needed.
 *   2. Documents the production surface of dockerode that Cogmo actually
 *      depends on, so a future SDK bump can be reasoned about without
 *      reading every call site.
 *   3. Keeps the door open for a future "wrap docker behind an HTTP-proxy
 *      adapter" abstraction without touching every consumer.
 *
 * Real `Docker` (from dockerode) structurally satisfies this interface —
 * `new Docker()` is assignable to `DockerFacade` with no cast at the boot
 * site (`src/boot/sandbox.ts`).
 *
 * Return types intentionally mirror dockerode's own shapes (`ContainerInfo`,
 * `ContainerCreateOptions`, `ExecCreateOptions`, etc.) — those types are
 * public API and stable enough to depend on; redefining them here would
 * just create busywork on every dockerode bump.
 */

import type { Duplex } from "node:stream";
import type Docker from "dockerode";

/**
 * Narrow shape capturing only what `assertRuntimeAvailable` reads from
 * `docker.info()` — the registered runtimes map. Dockerode's own
 * `info()` returns `Promise<any>`; declaring our slice here removes the
 * `info as { Runtimes?: ... }` cast at the call site.
 */
export interface DockerInfo {
  Runtimes?: Record<string, unknown>;
}

/**
 * Narrow shape capturing only what the supervisor reads from
 * `container.inspect()` — `State.Status` (lifecycle state) and
 * `HostConfig` (echoed for the proxy / cgroup wiring). The real
 * dockerode `ContainerInspectInfo` has dozens of fields we don't touch,
 * which would bleed into test fixture authoring.
 */
export interface ContainerInspect {
  State: { Status: string };
  HostConfig?: unknown;
}

/**
 * Narrow shape for `exec.inspect()`. `ExitCode` is null until the daemon
 * has reaped the exec's process, and `Running` is true until then.
 */
export interface ExecInspect {
  Running: boolean;
  ExitCode: number | null;
}

export interface DockerContainer {
  readonly id: string;
  start(opts?: Docker.ContainerStartOptions): Promise<unknown>;
  stop(opts?: Docker.ContainerStopOptions): Promise<unknown>;
  inspect(opts?: Docker.ContainerInspectOptions): Promise<ContainerInspect>;
  remove(opts?: Docker.ContainerRemoveOptions & DaemonCallOptions): Promise<unknown>;
  kill(opts?: { signal?: string } & DaemonCallOptions): Promise<unknown>;
  exec(opts: Docker.ExecCreateOptions): Promise<DockerExec>;
}

export interface DockerExec {
  start(opts: Docker.ExecStartOptions): Promise<Duplex>;
  inspect(): Promise<ExecInspect>;
}

export interface DockerImage {
  inspect(): Promise<unknown>;
}

export interface DockerModem {
  followProgress(
    stream: NodeJS.ReadableStream,
    onFinished: (err: Error | null, output?: unknown[]) => void,
  ): void;
  demuxStream(
    source: NodeJS.ReadableStream,
    stdout: NodeJS.WritableStream,
    stderr: NodeJS.WritableStream,
  ): void;
}

/** A daemon call's options: the signal that cuts it off. */
interface DaemonCallOptions {
  abortSignal?: AbortSignal;
}

/** What the reaper reads of a listed network. `Created` is RFC 3339. */
export type ListedNetwork = Pick<Docker.NetworkInspectInfo, "Id" | "Created" | "Labels">;

/** What the reaper reads of a listed volume; the daemon sends `null` labels for an unlabelled one. */
export interface ListedVolume {
  Name: string;
  Labels: Record<string, string> | null;
}

/**
 * What the reaper reads of `GET /volumes/{name}`. `CreatedAt` is RFC 3339;
 * dockerode's `VolumeInspectInfo` omits it, though the daemon always sends it.
 */
export interface VolumeInspect extends ListedVolume {
  CreatedAt?: string;
}

export interface DockerNetwork {
  remove(opts?: DaemonCallOptions): Promise<unknown>;
}

export interface DockerVolume {
  inspect(opts?: DaemonCallOptions): Promise<VolumeInspect>;
  remove(opts?: DaemonCallOptions): Promise<unknown>;
}

/** The HTTP status dockerode attaches to a daemon error, if the error carries one. */
export function statusCodeOf(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "statusCode" in error) {
    return typeof error.statusCode === "number" ? error.statusCode : undefined;
  }
  return undefined;
}

export interface DockerFacade {
  info(): Promise<DockerInfo>;
  getContainer(id: string): DockerContainer;
  getImage(image: string): DockerImage;
  pull(image: string): Promise<NodeJS.ReadableStream>;
  listContainers(opts?: Docker.ContainerListOptions): Promise<Docker.ContainerInfo[]>;
  createContainer(opts: Docker.ContainerCreateOptions): Promise<DockerContainer>;
  getNetwork(id: string): DockerNetwork;
  getVolume(name: string): DockerVolume;
  listNetworks(opts?: Docker.NetworkListOptions): Promise<ListedNetwork[]>;
  /** `Volumes` is `null` when the daemon has none to list. */
  listVolumes(opts?: Docker.VolumeListOptions): Promise<{ Volumes: ListedVolume[] | null }>;
  modem: DockerModem;
}
