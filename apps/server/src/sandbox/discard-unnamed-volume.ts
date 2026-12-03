import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../logger.js";
import type { VolumeRecord } from "./proxy/index.js";
import {
  type ReapObjectError,
  type ReapSandboxObjectDeps,
  storeCall,
} from "./reap-sandbox-object.js";
import { inspectVolume, labelsMatch, removeVolume } from "./reap-volume.js";
import type { VolumeRow } from "./store/index.js";
import type { HeldName } from "./volume-name-lock.js";

const log = logger.child({ component: "sandbox" });

/** What discarding an unnamed create's volume did. */
export type DiscardVolumeOutcome =
  /** Removed, a 404 counting as removed, and the task's row of the name, if any, moved to `gone`. */
  | { kind: "removed" }
  /** The daemon no longer has the volume; the task's row of the name, if any, moved to `gone`. */
  | { kind: "gone" }
  /** The volume's labels do not name the task and instance: kept, and the task's row of the name, if any, `superseded`. */
  | { kind: "not_owned" }
  /** The daemon's 409: a container mounts the volume. Nothing written. */
  | { kind: "in_use" };

/**
 * Discard the volume of an unnamed proxy create whose client never learned
 * its name: one cut off, or whose row insert failed (design/sandbox.md →
 * Network and volume state machine). Run under the name's lock (`held`),
 * once the insert has settled. The task's `created` row of the name is read,
 * then the volume inspected: a 404 moves that row to `gone`; labels that do
 * not name the task and instance leave the volume, and move that row to
 * `superseded`, as `reapVolume` does; otherwise the volume is removed and
 * the row moved to `gone`.
 */
export async function discardUnnamedVolume(
  deps: ReapSandboxObjectDeps,
  args: { held: HeldName; volume: Pick<VolumeRecord, "dockerId" | "rootTaskId" | "instanceId"> },
): Promise<Result<DiscardVolumeOutcome, ReapObjectError>> {
  const { volume } = args;
  if (args.held.name !== volume.dockerId) {
    throw new Error(`volume ${volume.dockerId} discarded under ${args.held.name}'s lock`);
  }
  const read = await storeCall(deps.runInTx, (tx) =>
    deps.store.getVolumeByDockerId(tx, volume.dockerId),
  );
  if (read.isErr()) return err(read.error);
  const row =
    read.value !== undefined &&
    read.value.rootTaskId === volume.rootTaskId &&
    read.value.instanceId === volume.instanceId
      ? read.value
      : undefined;
  const inspected = await inspectVolume(deps.docker, volume.dockerId);
  if (inspected.isErr()) return err(inspected.error);
  return match(inspected.value)
    .returnType<Promise<Result<DiscardVolumeOutcome, ReapObjectError>>>()
    .with({ kind: "gone" }, async (gone) => (await reap(deps, row, "gone")).map(() => gone))
    .with({ kind: "present" }, async ({ volume: found }) => {
      if (!labelsMatch(volume, found)) {
        return (await reap(deps, row, "superseded")).map(
          (): DiscardVolumeOutcome => ({ kind: "not_owned" }),
        );
      }
      const removed = await removeVolume(deps.docker, volume.dockerId);
      if (removed.isErr()) return err(removed.error);
      return match(removed.value)
        .returnType<Promise<Result<DiscardVolumeOutcome, ReapObjectError>>>()
        .with({ kind: "in_use" }, async (inUse) => ok(inUse))
        .with({ kind: "removed" }, async (done) => (await reap(deps, row, "gone")).map(() => done))
        .exhaustive();
    })
    .exhaustive();
}

/** Move the task's row of the name, if any, to `reaped` under `reason`; one another path reaped first is left. */
async function reap(
  deps: ReapSandboxObjectDeps,
  row: VolumeRow | undefined,
  reason: "gone" | "superseded",
): Promise<Result<void, ReapObjectError>> {
  if (row === undefined) return ok(undefined);
  const result = await storeCall(deps.runInTx, (tx) =>
    deps.store.transitionVolumeStatus(tx, { id: row.id, reason }),
  );
  return result.map((transitioned) =>
    match(transitioned)
      .with({ kind: "transitioned" }, () =>
        log.info({ dockerId: row.dockerId, reason }, "an unnamed create's volume row reaped"),
      )
      .with({ kind: "stale" }, () => undefined)
      .exhaustive(),
  );
}
