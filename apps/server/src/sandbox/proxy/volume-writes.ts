/**
 * The volume rows a task's requests read and write, as the plans in
 * `volume-plan.ts` and `volume-ownership.ts` call them, over the boot
 * stage's `TaskVolumes` (design/sandbox.md → Network and volume state
 * machine). A failed read is `unavailable`, since ownership or the cap
 * cannot be decided. A 201 recorded for no row of the task is `denied`
 * when the volume is not the task's, and `unavailable` when it is the
 * task's under another instance; a failed insert is `record_failed`; and
 * none of them removes a named create's volume, since the 201 may name one
 * the task already had. The insert is raced against the create's cut-off,
 * its deadline or its socket's teardown: one cut off is `daemon_failed`,
 * and a named create's row that commits later stands. An unnamed create's
 * volume, whose name its client never learned, is discarded once its
 * insert has settled when the create was cut off or its insert failed,
 * unless the 201 named a volume of another task or instance. A failed
 * transition is logged and the daemon's own answer stands, the row left
 * `created` until an inspect or `DELETE` of its name, the TTL pass or the
 * cascade moves it.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import { raceCutOff } from "../race-cut-off.js";
import type { VolumeNameLock } from "../volume-name-lock.js";
import type { PendingDiscards } from "./pending-discards.js";
import {
  daemonFailed,
  denied,
  type ProxyRejection,
  recordFailed,
  unavailable,
} from "./rejection.js";
import type { TaskScope, TaskVolumes, VolumeRecord, VolumeRecordFailed } from "./types.js";
import type { VolumeContext, VolumeDisposal, VolumeRecording } from "./volume-plan.js";

const log = logger.child({ component: "sandbox.proxy" });

interface VolumeWritesDeps {
  volumes: TaskVolumes;
  volumeLock: VolumeNameLock;
  pendingDiscards: PendingDiscards;
}

/** The volume reads and writes of one task socket's requests, for the scope's task and instance. */
export function volumeWrites(
  deps: VolumeWritesDeps,
  scope: Pick<TaskScope, "taskId" | "instanceId">,
): Pick<VolumeContext, "volumeRows" | "volumeReaped" | "recordVolume" | "discardPending"> {
  const { volumes } = deps;
  const { taskId, instanceId } = scope;
  return {
    volumeRows: async () =>
      volumes.forTask(taskId, instanceId).mapErr(({ cause }): ProxyRejection => {
        log.warn({ err: cause, taskId }, "proxy volume ownership read failed");
        return unavailable("the volume ownership read failed");
      }),
    discardPending: (name) => deps.pendingDiscards.hidden(name),
    recordVolume: (volume, answered, cutOff, disposal) =>
      recordVolume(deps, volume, answered, cutOff, disposal),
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

const CUT_OFF_BEFORE = daemonFailed(
  "Cogmo proxy: the create was cut off before its row was written",
);
const CUT_OFF_DURING = daemonFailed(
  "Cogmo proxy: the create was cut off while its row was being written",
);

/** How long a discard waits for its volume name's lock, as a reaper pass does, before leaving the volume. */
const DISCARD_LOCK_WAIT_MS = 5_000;

/**
 * Record a created volume, answered once its insert settles or `cutOff`
 * aborts, whichever is first. `settled` follows the store call itself and,
 * for a `discard` volume left with no answered row, its discard. A throw
 * from the store is a bug: rethrown through `answer` before the cut-off,
 * and logged after it. A throw from the discard is a bug too, logged, since
 * the client has its answer; `settled` never rejects.
 */
function recordVolume(
  deps: VolumeWritesDeps,
  volume: VolumeRecord,
  answered: Readonly<Record<string, string>>,
  cutOff: AbortSignal,
  disposal: VolumeDisposal,
): VolumeRecording {
  const { dockerId } = volume;
  match(disposal)
    .with({ kind: "keep" }, () => undefined)
    .with({ kind: "discard" }, () => deps.pendingDiscards.watch(dockerId))
    .exhaustive();
  if (cutOff.aborted) {
    log.warn({ dockerId }, "volume create cut off before its row insert");
    return {
      answer: Promise.resolve(err(CUT_OFF_BEFORE)),
      settled: dispose(deps, volume, disposal),
    };
  }
  const inserting: Promise<Result<void, VolumeRecordFailed>> = Promise.resolve(
    deps.volumes.record(volume, answered).map(() => undefined),
  );
  const raced = raceCutOff(inserting, cutOff);
  const answer = raced.then((outcome) =>
    match(outcome)
      .returnType<Result<void, ProxyRejection>>()
      .with({ kind: "inserted" }, ({ row }) =>
        row
          // A named create's 201, under its name's lock, is one no pending discard may remove.
          .map(() =>
            match(disposal)
              .with({ kind: "keep" }, () => deps.pendingDiscards.returned(dockerId))
              .with({ kind: "discard" }, () => undefined)
              .exhaustive(),
          )
          .mapErr((failed) => rejectionOf(volume, failed)),
      )
      .with({ kind: "failed" }, ({ cause }) => {
        throw cause;
      })
      .with({ kind: "cut_off" }, () => {
        log.warn({ dockerId }, "volume create cut off during its row insert");
        return err(CUT_OFF_DURING);
      })
      .exhaustive(),
  );
  const settled = raced.then(async (outcome) => {
    const unanswered = await match(outcome)
      .returnType<Promise<boolean>>()
      .with({ kind: "inserted" }, async ({ row }) => row.match(() => false, unrecorded))
      .with({ kind: "failed" }, async () => true)
      .with({ kind: "cut_off" }, () =>
        inserting.then(
          (row) => row.match(() => true, unrecorded),
          (cause: unknown) => {
            log.error({ err: cause, dockerId }, "volume row insert threw after its cut-off");
            return true;
          },
        ),
      )
      .exhaustive();
    if (unanswered) await dispose(deps, volume, disposal);
    else forget(deps, dockerId, disposal);
  });
  return { answer, settled };
}

/** Stop watching a `discard` volume its record answered with a row. */
function forget(deps: VolumeWritesDeps, dockerId: string, disposal: VolumeDisposal): void {
  match(disposal)
    .with({ kind: "keep" }, () => undefined)
    .with({ kind: "discard" }, () => deps.pendingDiscards.release(dockerId))
    .exhaustive();
}

/**
 * Whether a failed record may have left the volume with no row the client
 * learned of: a failed insert may have committed before its connection was
 * lost. A volume labelled for another task or instance is never the task's
 * to remove.
 */
function unrecorded(failed: VolumeRecordFailed): boolean {
  return match(failed)
    .with({ kind: "record_failed" }, () => true)
    .with({ kind: "foreign" }, { kind: "other_instance" }, () => false)
    .exhaustive();
}

/**
 * A created volume with no row its client was answered with, once its
 * insert has settled. A `keep` volume, a named create's, is left, with any
 * row its insert committed, which stands. A `discard` volume, an unnamed
 * create's, whose name its client never learned, is discarded under its
 * name's lock, waiting at most 5 seconds for it, unless a named create
 * returned it meanwhile (`PendingDiscards`); a busy name leaves the volume
 * to the orphan pass, or with a row, to the TTL pass or the cascade. The
 * volume stays hidden until the discard ends, on every path.
 */
async function dispose(
  deps: VolumeWritesDeps,
  volume: VolumeRecord,
  disposal: VolumeDisposal,
): Promise<void> {
  await match(disposal)
    .with({ kind: "keep" }, async () => undefined)
    .with({ kind: "discard" }, async () => {
      try {
        const locked = await deps.volumeLock
          .withName(volume.dockerId, { waitMs: DISCARD_LOCK_WAIT_MS }, async (held) => {
            if (deps.pendingDiscards.wasReturned(volume.dockerId)) {
              log.info(
                { dockerId: volume.dockerId },
                "an unnamed create's volume was returned by a named create; it is kept",
              );
              return;
            }
            await deps.volumes.discard(held, volume);
          })
          // A throw is a bug; the client has its answer, so it is logged here, the name released.
          .catch((cause: unknown) => {
            log.error({ err: cause, dockerId: volume.dockerId }, "discarding a volume threw");
            return ok(undefined);
          });
        locked.mapErr(() => {
          log.warn(
            { dockerId: volume.dockerId },
            "an unnamed create's volume name stayed busy; it is kept",
          );
        });
      } finally {
        // Hidden until the discard ends, so a list never shows a volume the discard then removes.
        deps.pendingDiscards.release(volume.dockerId);
      }
    })
    .exhaustive();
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
