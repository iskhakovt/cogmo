import { err, ok, type Result, ResultAsync } from "neverthrow";
import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import type { DockerFacade } from "./docker-facade.js";
import { insertOrSupersedeVolume } from "./insert-or-supersede-volume.js";
import type {
  StoreFailed,
  TaskVolumeRow,
  TaskVolumes,
  VolumeRecord,
  VolumeRecordFailed,
  VolumeRemoval,
} from "./proxy/index.js";
import { logReapError } from "./reap-sandbox-object.js";
import { removeVolume } from "./reap-volume.js";
import { isCreatedObject, type SandboxStore, type VolumeRow } from "./store/index.js";
import { storeTx } from "./store-failure.js";

const log = logger.child({ component: "sandbox" });

interface StoreTaskVolumesDeps {
  store: SandboxStore;
  runInTx: Transactor;
  docker: DockerFacade;
}

/**
 * `TaskVolumes` over the sandbox store, which the socket proxy reads on
 * every volume request and writes after a volume create and removal
 * (design/sandbox.md → Network and volume state machine). A task owns its
 * `created` rows of this instance, once the volume's labels match. A failed
 * store call is a `store_failed` value, `record_failed` for a record, which
 * removes nothing: the 201 may name a volume the task already had. Only an
 * unnamed create cut off before its row was written has its volume removed,
 * through `removeUnkept`.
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
          .map(taskVolumeRow),
      ),
    record: (volume, answered) => new ResultAsync(recordTaskVolume(deps, volume, answered)),
    removeUnkept: (name) => removeUnkept(deps.docker, name),
    // A row another path reaped first is `stale`, which leaves nothing to write.
    reaped: (volume, cause) =>
      new ResultAsync(
        storeCall(deps.runInTx, (tx) =>
          deps.store.transitionVolumeStatus(tx, { id: volume.id, reason: cause }),
        ),
      ).map(() => undefined),
  };
}

/** Record a created volume through `insertOrSupersedeVolume`, its failures logged. */
async function recordTaskVolume(
  deps: StoreTaskVolumesDeps,
  volume: VolumeRecord,
  answered: Readonly<Record<string, string>>,
): Promise<Result<TaskVolumeRow, VolumeRecordFailed>> {
  const outcome = await insertOrSupersedeVolume(deps, { volume, answered });
  if (outcome.isErr()) {
    log.error({ err: outcome.error.cause, dockerId: volume.dockerId }, "volume row insert failed");
    return err({ kind: "record_failed" });
  }
  return match(outcome.value)
    .returnType<Result<TaskVolumeRow, VolumeRecordFailed>>()
    .with({ kind: "foreign" }, () => {
      log.info({ dockerId: volume.dockerId }, "volume create named another's volume");
      return err({ kind: "foreign" });
    })
    .with({ kind: "other_instance" }, () => {
      log.info({ dockerId: volume.dockerId }, "volume create named a previous instance's volume");
      return err({ kind: "other_instance" });
    })
    .with({ kind: "inserted" }, { kind: "existing" }, { kind: "superseded" }, ({ row }) =>
      ok(taskVolumeRow(row)),
    )
    .exhaustive();
}

function taskVolumeRow(row: VolumeRow): TaskVolumeRow {
  return {
    id: row.id,
    dockerId: row.dockerId,
    rootTaskId: row.rootTaskId,
    instanceId: row.instanceId,
  };
}

/** Remove a volume by its exact name, a 404 counting as removed; a refusal is logged and `kept`. */
async function removeUnkept(docker: DockerFacade, name: string): Promise<VolumeRemoval> {
  const removed = await removeVolume(docker, name);
  return removed.match(
    (outcome) =>
      match(outcome)
        .returnType<VolumeRemoval>()
        .with({ kind: "removed" }, () => ({ kind: "removed" }))
        .with({ kind: "in_use" }, () => {
          log.warn({ dockerId: name }, "the cut-off volume is in use; it is kept");
          return { kind: "kept" };
        })
        .exhaustive(),
    (failure): VolumeRemoval => {
      logReapError(failure, name, "removing the cut-off volume failed; it is kept");
      return { kind: "kept" };
    },
  );
}

function storeCall<T>(
  runInTx: Transactor,
  body: (tx: Transaction) => Promise<T>,
): Promise<Result<T, StoreFailed>> {
  return storeTx(runInTx, body, (cause): StoreFailed => ({ kind: "store_failed", cause }));
}
