import { err, ok, type Result } from "neverthrow";
import { type DockerFacade, statusCodeOf } from "./docker-facade.js";

/** The daemon refused a kill or remove with something other than "already gone". */
export interface DaemonError {
  kind: "daemon_error";
  op: "kill" | "remove";
  statusCode: number | undefined;
  error: unknown;
}

/**
 * How a removal ended: the container is `gone`, removed now or already, or
 * the daemon was already removing it (`removal_in_progress`, a 409), which
 * it finishes on its own.
 */
export type ContainerRemoval = { kind: "gone" } | { kind: "removal_in_progress" };

/**
 * Kill, then force-remove, a container with its anonymous volumes (`v`);
 * tolerant of the daemon having got there first. 304/409/404 on kill and
 * 409/404 on remove all mean "already stopped, being removed, or gone" —
 * the reaper and a cascade can race on the same id. Anything else is a
 * `DaemonError` for the caller to log or surface. Every container removal
 * Cogmo makes goes through here: the reaper, the cascade and the create
 * rollbacks.
 */
export async function killAndRemoveContainer(
  docker: DockerFacade,
  dockerId: string,
): Promise<Result<ContainerRemoval, DaemonError>> {
  const c = docker.getContainer(dockerId);
  try {
    await c.kill({ signal: "SIGTERM" });
  } catch (error) {
    const statusCode = statusCodeOf(error);
    if (statusCode !== 304 && statusCode !== 409 && statusCode !== 404) {
      return err({ kind: "daemon_error", op: "kill", statusCode, error });
    }
  }
  try {
    await c.remove({ force: true, v: true });
  } catch (error) {
    const statusCode = statusCodeOf(error);
    if (statusCode === 409) return ok({ kind: "removal_in_progress" });
    if (statusCode !== 404) return err({ kind: "daemon_error", op: "remove", statusCode, error });
  }
  return ok({ kind: "gone" });
}
