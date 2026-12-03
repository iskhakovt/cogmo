/**
 * The volume rows a task's requests read and write, as the plans in
 * `volume-plan.ts` and `volume-ownership.ts` call them, over the boot
 * stage's `TaskVolumes` (design/sandbox.md → Network and volume state
 * machine). A failed read is `unavailable`, since ownership or the cap
 * cannot be decided. A 201 recorded for no row of the task is `denied`
 * when the volume is not the task's, and `unavailable` when it is the
 * task's under another instance; a failed insert is `record_failed`; and
 * none of them removes the volume, since the 201 may name one the task
 * already had. A failed transition is logged and the daemon's own answer
 * stands, the row left `created` until an inspect or `DELETE` of its name,
 * the TTL pass or the cascade moves it.
 */

import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import {
  daemonFailed,
  denied,
  type ProxyRejection,
  recordFailed,
  unavailable,
} from "./rejection.js";
import type { TaskScope, TaskVolumes } from "./types.js";
import type { VolumeContext } from "./volume-plan.js";

const log = logger.child({ component: "sandbox.proxy" });

/** The volume reads and writes of one task socket's requests, for the scope's task and instance. */
export function volumeWrites(
  volumes: TaskVolumes,
  scope: Pick<TaskScope, "taskId" | "instanceId">,
): Pick<VolumeContext, "volumeRows" | "volumeReaped" | "recordVolume"> {
  const { taskId, instanceId } = scope;
  return {
    volumeRows: async () =>
      volumes.forTask(taskId, instanceId).mapErr(({ cause }): ProxyRejection => {
        log.warn({ err: cause, taskId }, "proxy volume ownership read failed");
        return unavailable("the volume ownership read failed");
      }),
    recordVolume: async (volume, answered, cutOff) =>
      volumes.record(volume, answered, cutOff).mapErr((failed) =>
        match(failed)
          .returnType<ProxyRejection>()
          .with({ kind: "foreign" }, () =>
            denied(`a create of volume ${volume.dockerId}, which is not this task's,`),
          )
          .with({ kind: "other_instance" }, () =>
            unavailable(
              `volume ${volume.dockerId} belongs to this task's previous process; retry once it is reaped`,
            ),
          )
          .with({ kind: "record_failed" }, () =>
            recordFailed("the created volume's row could not be recorded"),
          )
          .with({ kind: "cut_off" }, () =>
            daemonFailed("Cogmo proxy: the create was cut off before its row was written"),
          )
          .exhaustive(),
      ),
    volumeReaped: async (row, cause) =>
      (await volumes.reaped(row, cause)).match(
        () => undefined,
        ({ cause: failure }) => {
          log.warn(
            { err: failure, taskId, dockerId: row.dockerId, reason: cause },
            "volume reaped write failed",
          );
        },
      ),
  };
}
