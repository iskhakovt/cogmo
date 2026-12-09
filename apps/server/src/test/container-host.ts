/**
 * Where a container the sandbox starts reaches the test process, for suites
 * whose containers dial a host-bound mock (llmock, a forwarder to Gitea).
 */

import type Docker from "dockerode";
import { z } from "zod";
import { logger } from "../logger.js";
import { fileLlmockUrl } from "./integration-file.js";

export interface ContainerHost {
  readonly rootless: boolean;
  /** The address the daemon's containers reach the host on. */
  readonly hostAddress: string;
}

const DockerInfoSchema = z.object({ SecurityOptions: z.array(z.string()).nullish() });
const DockerNotFoundSchema = z.object({ statusCode: z.literal(404) });

/**
 * `COGMO_TEST_HOST_ADDRESS` when set, else the default bridge gateway. A
 * rootless daemon's bridge gateway is RootlessKit's, which nothing on the
 * host listens on, so there the variable is required and its absence is a
 * skip reason.
 */
export async function resolveContainerHost(
  docker: Docker,
): Promise<ContainerHost | { skip: string }> {
  const info = DockerInfoSchema.parse(await docker.info());
  const rootless = (info.SecurityOptions ?? []).some((o) => o.includes("name=rootless"));
  const configured = process.env.COGMO_TEST_HOST_ADDRESS;
  if (configured !== undefined) return { rootless, hostAddress: configured };
  if (rootless) {
    return {
      skip: "rootless Docker: containers cannot reach a host-bound mock (set COGMO_TEST_HOST_ADDRESS)",
    };
  }
  const bridge = await docker.getNetwork("bridge").inspect();
  const gateway = bridge.IPAM?.Config?.[0]?.Gateway;
  if (!gateway) throw new Error("no gateway in `docker network inspect bridge`");
  return { rootless, hostAddress: gateway };
}

/** Whether the daemon has `image`. Only a 404 means no; any other error throws. */
export async function imagePresent(docker: Docker, image: string): Promise<boolean> {
  try {
    await docker.getImage(image).inspect();
    return true;
  } catch (error) {
    if (isDockerNotFound(error)) return false;
    throw error;
  }
}

export function isDockerNotFound(error: unknown): boolean {
  return DockerNotFoundSchema.safeParse(error).success;
}

/**
 * Runs a teardown removal: a 404 means there was nothing to remove; any other
 * failure is logged with `what`, so a leak shows in the run's output.
 */
export async function removeIgnoringNotFound(
  what: string,
  remove: () => Promise<unknown>,
): Promise<void> {
  try {
    await remove();
  } catch (error) {
    if (!isDockerNotFound(error)) logger.warn({ err: error, what }, "teardown: removal failed");
  }
}

/** llmock's URL as a container dials it, without the `/v1` the CLI appends. */
export function llmockUrlForContainer(hostAddress: string): string {
  const url = new URL(fileLlmockUrl());
  url.hostname = hostAddress;
  url.pathname = url.pathname.replace(/\/v1\/?$/, "");
  return url.toString().replace(/\/$/, "");
}
