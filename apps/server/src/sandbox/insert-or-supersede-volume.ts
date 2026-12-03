import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { LABEL_INSTANCE, LABEL_ROOT_TASK } from "./labels.js";
import type { StoreFailed, VolumeRecord } from "./proxy/index.js";
import type { SandboxStore, VolumeRow } from "./store/index.js";
import { storeTx } from "./store-failure.js";

const log = logger.child({ component: "sandbox" });

export type InsertOrSupersedeVolumeOutcome =
  | { kind: "inserted"; row: VolumeRow }
  /** The task's own live row of the name, for this instance: the create returned its volume. */
  | { kind: "existing"; row: VolumeRow }
  /** Another task's or instance's live row of the name, reaped as `superseded`, and `row` inserted. */
  | { kind: "superseded"; row: VolumeRow }
  /** The 201 lacks the task's `cogmo.root_task`: another task's volume, or Cogmo's. Nothing written. */
  | { kind: "foreign" }
  /** The 201 is labelled with the task and another instance, whose volume still exists. Nothing written. */
  | { kind: "other_instance" };

/**
 * Record the volume a proxy volume create's 201 named (design/sandbox.md →
 * Network and volume state machine), given the labels the 201 carries: the
 * daemon answers a create of an existing name with that volume and its
 * original labels. Labels without the task's `cogmo.root_task`, or with
 * another `cogmo.instance`, write nothing. Otherwise, in one transaction,
 * the row is inserted, or the name's live row comes back from the conflict
 * arm: the task's own on this instance is `existing`; any other's object is
 * gone, since the name now holds a volume labelled for this task and
 * instance, so that row is reaped as `superseded` and this one inserted.
 * The conflict arm holds the row's lock until the transaction ends, so a
 * `stale` supersede is an invariant violation and throws.
 */
export async function insertOrSupersedeVolume(
  deps: { store: SandboxStore; runInTx: Transactor },
  args: { volume: VolumeRecord; answered: Readonly<Record<string, string>> },
): Promise<Result<InsertOrSupersedeVolumeOutcome, StoreFailed>> {
  const { volume, answered } = args;
  if (answered[LABEL_ROOT_TASK] !== volume.rootTaskId) return ok({ kind: "foreign" });
  if (answered[LABEL_INSTANCE] !== volume.instanceId) return ok({ kind: "other_instance" });
  const insert = { ...volume, labels: { ...volume.labels } };
  const written = await storeTx(
    deps.runInTx,
    async (tx): Promise<InsertOrSupersedeVolumeOutcome> => {
      const inserted = await deps.store.insertOrRecoverVolume(tx, insert);
      return match(inserted)
        .returnType<Promise<InsertOrSupersedeVolumeOutcome>>()
        .with({ kind: "new" }, async ({ row }) => ({ kind: "inserted", row }))
        .with({ kind: "recovered" }, async ({ row }) => {
          if (row.rootTaskId === volume.rootTaskId && row.instanceId === volume.instanceId) {
            return { kind: "existing", row };
          }
          const superseded = await deps.store.transitionVolumeStatus(tx, {
            id: row.id,
            reason: "superseded",
          });
          return match(superseded)
            .returnType<Promise<InsertOrSupersedeVolumeOutcome>>()
            .with({ kind: "transitioned" }, async () => ({
              kind: "superseded",
              row: await deps.store.insertVolume(tx, insert),
            }))
            .with({ kind: "stale" }, () => {
              throw new Error(
                `insertOrSupersedeVolume: row ${row.id} left created under its own lock`,
              );
            })
            .exhaustive();
        })
        .exhaustive();
    },
    (cause): StoreFailed => ({ kind: "store_failed", cause }),
  );
  if (written.isErr()) return err(written.error);
  match(written.value)
    .with({ kind: "superseded" }, ({ row }) =>
      log.info({ dockerId: row.dockerId, rowId: row.id }, "volume row superseded by a task create"),
    )
    .with({ kind: "inserted" }, { kind: "existing" }, ({ row }) =>
      log.debug({ dockerId: row.dockerId, rowId: row.id }, "task volume recorded"),
    )
    .with({ kind: "foreign" }, { kind: "other_instance" }, () => undefined)
    .exhaustive();
  return ok(written.value);
}
