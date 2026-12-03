import { err, ok, type Result, ResultAsync } from "neverthrow";
import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { insertOrSupersedeVolume } from "./insert-or-supersede-volume.js";
import type {
  StoreFailed,
  TaskVolumeRow,
  TaskVolumes,
  VolumeRecord,
  VolumeRecordFailed,
} from "./proxy/index.js";
import { isCreatedObject, type SandboxStore } from "./store/index.js";
import { storeTx } from "./store-failure.js";

const log = logger.child({ component: "sandbox" });

interface StoreTaskVolumesDeps {
  store: SandboxStore;
  runInTx: Transactor;
}

/**
 * `TaskVolumes` over the sandbox store, which the socket proxy reads on
 * every volume request and writes after a volume create and removal
 * (design/sandbox.md → Network and volume state machine). A task owns its
 * `created` rows of this instance, once the volume's labels match. A failed
 * store call is a `store_failed` value, `record_failed` for a record, which
 * removes nothing: the 201 may name a volume the task already had.
 */
export function storeTaskVolumes(deps: StoreTaskVolumesDeps): TaskVolumes {
  return {
    forTask: (taskId, instanceId) =>
      new ResultAsync(
        storeCall(deps.runInTx, (tx) => deps.store.listVolumesForTask(tx, taskId)),
      ).map((rows) =>
        rows
          .filter(isCreatedObject)
          .filter((row) => row.instanceId === instanceId)
          .map(
            (row): TaskVolumeRow => ({
              id: row.id,
              dockerId: row.dockerId,
              rootTaskId: row.rootTaskId,
              instanceId: row.instanceId,
            }),
          ),
      ),
    record: (volume, answered, cutOff) =>
      new ResultAsync(recordTaskVolume(deps, volume, answered, cutOff)),
    // A row another path reaped first is `stale`, which leaves nothing to write.
    reaped: (volume, cause) =>
      new ResultAsync(
        storeCall(deps.runInTx, (tx) =>
          deps.store.transitionVolumeStatus(tx, { id: volume.id, reason: cause }),
        ),
      ).map(() => undefined),
  };
}

/**
 * Record a created volume unless `cutOff` has aborted first. The insert is
 * not raced against the cut-off: it runs under the volume name's lock,
 * which a pending store call keeps until it settles. A create cut off while
 * it ran is answered as cut off, and the row it committed stands, since its
 * volume is kept.
 */
async function recordTaskVolume(
  deps: StoreTaskVolumesDeps,
  volume: VolumeRecord,
  answered: Readonly<Record<string, string>>,
  cutOff: AbortSignal,
): Promise<Result<void, VolumeRecordFailed>> {
  if (cutOff.aborted) {
    log.warn({ dockerId: volume.dockerId }, "volume create cut off before its row insert");
    return err({ kind: "cut_off" });
  }
  const outcome = await insertOrSupersedeVolume(deps, { volume, answered });
  if (outcome.isErr()) {
    log.error({ err: outcome.error.cause, dockerId: volume.dockerId }, "volume row insert failed");
    return err({ kind: "record_failed" });
  }
  return match(outcome.value)
    .returnType<Result<void, VolumeRecordFailed>>()
    .with({ kind: "foreign" }, () => {
      log.info({ dockerId: volume.dockerId }, "volume create named another's volume");
      return err({ kind: "foreign" });
    })
    .with({ kind: "other_instance" }, () => {
      log.info({ dockerId: volume.dockerId }, "volume create named a previous instance's volume");
      return err({ kind: "other_instance" });
    })
    .with({ kind: "inserted" }, { kind: "existing" }, { kind: "superseded" }, () => {
      if (!cutOff.aborted) return ok(undefined);
      log.warn({ dockerId: volume.dockerId }, "volume create cut off during its row insert");
      return err({ kind: "cut_off" });
    })
    .exhaustive();
}

function storeCall<T>(
  runInTx: Transactor,
  body: (tx: Transaction) => Promise<T>,
): Promise<Result<T, StoreFailed>> {
  return storeTx(runInTx, body, (cause): StoreFailed => ({ kind: "store_failed", cause }));
}
