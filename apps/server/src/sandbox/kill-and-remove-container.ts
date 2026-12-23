import { err, ok, type Result } from "neverthrow";
import { boundedDaemonCall } from "./reap-sandbox-object.js";
import type { ReapDocker } from "./teardown-fence.js";

/**
 * The daemon refused a kill or remove with something other than "already
 * gone", or did not answer within its bound (`statusCode` undefined).
 */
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
 * `DaemonError` for the caller to log or surface. Each call is cut off
 * after 30 seconds (`boundedDaemonCall`). Every container removal
 * Cogmo makes goes through here: the reaper, the cascade and the create
 * rollbacks.
 */
export async function killAndRemoveContainer(
  docker: Pick<ReapDocker, "getContainer">,
  dockerId: string,
): Promise<Result<ContainerRemoval, DaemonError>> {
  const c = docker.getContainer(dockerId);
  const killed = await boundedDaemonCall((abortSignal) =>
    c.kill({ signal: "SIGTERM", abortSignal }),
  );
  if (killed.isErr()) {
    const { statusCode, error } = killed.error;
    if (statusCode !== 304 && statusCode !== 409 && statusCode !== 404) {
      return err({ kind: "daemon_error", op: "kill", statusCode, error });
    }
  }
  const removed = await boundedDaemonCall((abortSignal) =>
    c.remove({ force: true, v: true, abortSignal }),
  );
  if (removed.isErr()) {
    const { statusCode, error } = removed.error;
    if (statusCode === 409) return ok({ kind: "removal_in_progress" });
    if (statusCode !== 404) return err({ kind: "daemon_error", op: "remove", statusCode, error });
  }
  return ok({ kind: "gone" });
}
