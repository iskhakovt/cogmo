/**
 * The volume rows a task's requests read and write, as the plans in
 * `volume-plan.ts` and `volume-ownership.ts` call them, over the boot
 * stage's `TaskVolumes` (design/sandbox.md → Network and volume state
 * machine). A failed read is `unavailable`, since ownership or the cap
 * cannot be decided. A 201 recorded for no row of the task is `denied`
 * when the volume is not the task's, and `unavailable` when it is the
 * task's under another instance; a failed insert is `record_failed`; and
 * none of them removes the volume, since the 201 may name one the task
 * already had. The insert is raced against the create's cut-off, its
 * deadline or its socket's teardown: one cut off is `daemon_failed`, and a
 * row it commits later stands, since its volume is kept. A failed
 * transition is logged and the daemon's own answer
 * stands, the row left `created` until an inspect or `DELETE` of its name,
 * the TTL pass or the cascade moves it.
 */

import { err, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import { raceCutOff } from "../race-cut-off.js";
import {
  daemonFailed,
  denied,
  type ProxyRejection,
  recordFailed,
  unavailable,
} from "./rejection.js";
import type { TaskScope, TaskVolumes, VolumeRecord, VolumeRecordFailed } from "./types.js";
import type { VolumeContext, VolumeRecording } from "./volume-plan.js";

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
    recordVolume: (volume, answered, cutOff) => recordVolume(volumes, volume, answered, cutOff),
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

const CUT_OFF = daemonFailed("Cogmo proxy: the create was cut off before its row was written");

/**
 * Record a created volume, answered once its insert settles or `cutOff`
 * aborts, whichever is first; `settled` follows the store call itself. A
 * throw from the store is a bug: rethrown through `answer` before the
 * cut-off, and logged after it.
 */
function recordVolume(
  volumes: TaskVolumes,
  volume: VolumeRecord,
  answered: Readonly<Record<string, string>>,
  cutOff: AbortSignal,
): VolumeRecording {
  if (cutOff.aborted) {
    log.warn({ dockerId: volume.dockerId }, "volume create cut off before its row insert");
    return { answer: Promise.resolve(err(CUT_OFF)), settled: Promise.resolve() };
  }
  const inserting: Promise<Result<void, VolumeRecordFailed>> = Promise.resolve(
    volumes.record(volume, answered),
  );
  const answer = raceCutOff(inserting, cutOff).then((outcome) =>
    match(outcome)
      .returnType<Result<void, ProxyRejection>>()
      .with({ kind: "inserted" }, ({ row }) => row.mapErr((failed) => rejectionOf(volume, failed)))
      .with({ kind: "failed" }, ({ cause }) => {
        throw cause;
      })
      .with({ kind: "cut_off" }, () => {
        log.warn({ dockerId: volume.dockerId }, "volume create cut off during its row insert");
        void inserting.catch((cause: unknown) =>
          log.error(
            { err: cause, dockerId: volume.dockerId },
            "volume row insert threw after its cut-off",
          ),
        );
        return err(CUT_OFF);
      })
      .exhaustive(),
  );
  return {
    answer,
    settled: inserting.then(
      () => undefined,
      () => undefined,
    ),
  };
}

function rejectionOf(volume: VolumeRecord, failed: VolumeRecordFailed): ProxyRejection {
  return match(failed)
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
    .exhaustive();
}
