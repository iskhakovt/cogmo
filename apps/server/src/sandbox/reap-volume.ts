import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../logger.js";
import type { VolumeInspect } from "./docker-facade.js";
import { LABEL_INSTANCE, LABEL_MANAGED, LABEL_ROOT_TASK } from "./labels.js";
import {
  boundedDaemonCall,
  type DiscoveredReapOutcome,
  type ReapObjectError,
  type ReapSandboxObjectDeps,
  type RemoveOutcome,
  storeCall,
} from "./reap-sandbox-object.js";
import type {
  PassReapedReason,
  SandboxObjectReapedReason,
  SandboxObjectTransitionResult,
  VolumeRow,
} from "./store/index.js";
import type { ReapDocker } from "./teardown-fence.js";
import type { HeldName } from "./volume-name-lock.js";

const log = logger.child({ component: "sandbox" });

export type ReapVolumeOutcome =
  | { kind: "reaped" }
  /** The name holds a volume labelled for another task or instance; nothing was removed. */
  | { kind: "superseded" }
  /** The row was no longer `created`, when re-read or at the transition. */
  | { kind: "stale"; status: "reaped" }
  /** The daemon's 409: a container mounts the volume. The row stays `created`. */
  | { kind: "in_use" };

/** What a listed volume came to under its lock. */
export type ListedVolumeOutcome =
  /** `gone`: the re-inspect 404'd, and the name's `created` row, if any, moved to `gone`. */
  | DiscoveredReapOutcome
  /** The re-inspected volume no longer qualifies; nothing was removed. */
  | { kind: "left" };

/**
 * Reap a volume row (design/sandbox.md → Network and volume state machine)
 * under its name's lock (`held`). Under it, the row is re-read
 * and the reap goes on only while it is `created`; the volume is then
 * inspected. A 404 transitions the row with nothing removed by name. Labels
 * that match the row (`cogmo.root_task`, `cogmo.instance`) have the volume
 * removed, a 404 counting as removed, then the row transitioned; labels
 * that do not mean another task or instance holds the name, so the row is
 * `superseded` and nothing is removed.
 */
export async function reapVolume(
  deps: ReapSandboxObjectDeps,
  args: { id: string; dockerId: string; reason: PassReapedReason; held: HeldName },
): Promise<Result<ReapVolumeOutcome, ReapObjectError>> {
  assertHeld(args.held, args.dockerId);
  const read = await storeCall(deps.runInTx, (tx) => deps.store.getVolume(tx, args.id));
  if (read.isErr()) return err(read.error);
  const row = read.value;
  if (row === undefined) throw new Error(`reapVolume: no volumes row with id ${args.id}`);
  return match(row.status)
    .returnType<Promise<Result<ReapVolumeOutcome, ReapObjectError>>>()
    .with("reaped", async (status) => ok({ kind: "stale", status }))
    .with("created", () => reapCreatedVolume(deps, row, args.reason))
    .exhaustive();
}

/** `reapVolume` past its re-read: the row is `created`. */
async function reapCreatedVolume(
  deps: ReapSandboxObjectDeps,
  row: VolumeRow,
  reason: PassReapedReason,
): Promise<Result<ReapVolumeOutcome, ReapObjectError>> {
  const inspected = await inspectVolume(deps.docker, row.dockerId);
  if (inspected.isErr()) return err(inspected.error);
  return match(inspected.value)
    .returnType<Promise<Result<ReapVolumeOutcome, ReapObjectError>>>()
    .with({ kind: "gone" }, async () =>
      (await transition(deps, row, reason)).map((r) => reapOutcome(r, { kind: "reaped" })),
    )
    .with({ kind: "present" }, async ({ volume }) => {
      if (!labelsMatch(row, volume)) {
        return (await transition(deps, row, "superseded")).map((r) =>
          reapOutcome(r, { kind: "superseded" }),
        );
      }
      const removed = await removeVolume(deps.docker, row.dockerId);
      if (removed.isErr()) return err(removed.error);
      return match(removed.value)
        .returnType<Promise<Result<ReapVolumeOutcome, ReapObjectError>>>()
        .with({ kind: "in_use" }, async (inUse) => ok(inUse))
        .with({ kind: "removed" }, async () =>
          (await transition(deps, row, reason)).map((r) => reapOutcome(r, { kind: "reaped" })),
        )
        .exhaustive();
    })
    .exhaustive();
}

/**
 * The orphan pass's and reconcile's reap of a volume they listed, under its
 * name's lock (`held`), taken after the listing. Under it, the name's
 * `created` row is looked up and the volume re-inspected:
 *
 * - a 404 moves that row to `gone`, removing nothing: the pass lists live
 *   instances' volumes too, so the pass's reason would misname it;
 * - a volume no longer `cogmo.managed`, or no longer labelled with the
 *   listing's `listedInstance`, was replaced since the listing and is left;
 * - a row whose task or instance the labels do not name is `superseded`,
 *   and the volume is judged as rowless;
 * - `qualifies` then judges the re-inspected volume (its labels, its
 *   `CreatedAt`) and its row. One that qualifies is removed, a 404 counting
 *   as removed, and its row moves to `reaped` under `reason`.
 */
export async function reapListedVolume(
  deps: ReapSandboxObjectDeps,
  args: {
    name: string;
    listedInstance: string | undefined;
    reason: PassReapedReason;
    held: HeldName;
    qualifies: (volume: VolumeInspect, row: VolumeRow | undefined) => boolean;
  },
): Promise<Result<ListedVolumeOutcome, ReapObjectError>> {
  assertHeld(args.held, args.name);
  const read = await storeCall(deps.runInTx, (tx) => deps.store.getVolumeByDockerId(tx, args.name));
  if (read.isErr()) return err(read.error);
  const stored = read.value;
  const inspected = await inspectVolume(deps.docker, args.name);
  if (inspected.isErr()) return err(inspected.error);
  return match(inspected.value)
    .returnType<Promise<Result<ListedVolumeOutcome, ReapObjectError>>>()
    .with({ kind: "gone" }, async () => {
      if (stored === undefined) return ok({ kind: "gone" });
      return (await transition(deps, stored, "gone")).map(() => ({ kind: "gone" }));
    })
    .with({ kind: "present" }, async ({ volume }) => {
      if (!stillListed(volume, args.listedInstance)) return ok({ kind: "left" });
      const current = await currentRow(deps, stored, volume);
      if (current.isErr()) return err(current.error);
      const row = current.value;
      if (!args.qualifies(volume, row)) return ok({ kind: "left" });
      const removed = await removeVolume(deps.docker, args.name);
      if (removed.isErr()) return err(removed.error);
      return match(removed.value)
        .returnType<Promise<Result<ListedVolumeOutcome, ReapObjectError>>>()
        .with({ kind: "in_use" }, async (inUse) => ok(inUse))
        .with({ kind: "removed" }, async (gone) => {
          if (row === undefined) return ok(gone);
          // Counted per daemon object: a row another path reaped meanwhile is still one removal.
          const transitioned = await transition(deps, row, args.reason);
          return transitioned.map(() => gone);
        })
        .exhaustive();
    })
    .exhaustive();
}

/** Whether the re-inspected volume is still the managed object the listing named. */
function stillListed(volume: VolumeInspect, listedInstance: string | undefined): boolean {
  return (
    volume.Labels?.[LABEL_MANAGED] === "true" && volume.Labels[LABEL_INSTANCE] === listedInstance
  );
}

/**
 * The name's row, if it is still the volume's: a `created` row whose task or
 * instance the volume's labels do not name is `superseded`, leaving none.
 */
async function currentRow(
  deps: ReapSandboxObjectDeps,
  stored: VolumeRow | undefined,
  volume: VolumeInspect,
): Promise<Result<VolumeRow | undefined, ReapObjectError>> {
  if (stored === undefined || labelsMatch(stored, volume)) return ok(stored);
  return (await transition(deps, stored, "superseded")).map(() => undefined);
}

/** Move the row `created → reaped`; `stale` when another path made the transition first. */
async function transition(
  deps: ReapSandboxObjectDeps,
  row: VolumeRow,
  reason: SandboxObjectReapedReason,
): Promise<Result<SandboxObjectTransitionResult, ReapObjectError>> {
  const result = await storeCall(deps.runInTx, (tx) =>
    deps.store.transitionVolumeStatus(tx, { id: row.id, reason }),
  );
  if (result.isOk()) {
    match(result.value)
      .with({ kind: "transitioned" }, () =>
        log.info({ dockerId: row.dockerId, reason }, "volume reaped"),
      )
      .with({ kind: "stale" }, () => undefined)
      .exhaustive();
  }
  return result;
}

/** `reapVolume`'s outcome for a transition: `done` when this call made it. */
function reapOutcome(
  result: SandboxObjectTransitionResult,
  done: Extract<ReapVolumeOutcome, { kind: "reaped" | "superseded" }>,
): ReapVolumeOutcome {
  return match(result)
    .returnType<ReapVolumeOutcome>()
    .with({ kind: "transitioned" }, () => done)
    .with({ kind: "stale" }, (stale) => stale)
    .exhaustive();
}

/** Whether the volume's labels name the row's task and instance. */
export function labelsMatch(
  row: Pick<VolumeRow, "rootTaskId" | "instanceId">,
  volume: VolumeInspect,
): boolean {
  return (
    volume.Labels?.[LABEL_ROOT_TASK] === row.rootTaskId &&
    volume.Labels?.[LABEL_INSTANCE] === row.instanceId
  );
}

type Inspected = { kind: "present"; volume: VolumeInspect } | { kind: "gone" };

/**
 * The volume of exactly `name`, or `gone` on a 404. An inspect answered
 * with a volume of another name is `daemon_failed`: nothing is removed or
 * written, and the next pass retries.
 */
export async function inspectVolume(
  docker: ReapDocker,
  name: string,
): Promise<Result<Inspected, ReapObjectError>> {
  const inspected = await boundedDaemonCall((abortSignal) =>
    docker.getVolume(name).inspect({ abortSignal }),
  );
  return inspected.match(
    (volume): Result<Inspected, ReapObjectError> => {
      if (volume.Name === name) return ok({ kind: "present", volume });
      return err({
        kind: "daemon_failed",
        op: "inspect",
        statusCode: 200,
        error: new Error(`the inspect of volume ${name} named volume ${volume.Name}`),
      });
    },
    ({ statusCode, error }) =>
      statusCode === 404
        ? ok({ kind: "gone" })
        : err({ kind: "daemon_failed", op: "inspect", statusCode, error }),
  );
}

/** Remove a volume by its exact name: a 404 counts as removed, and a 409 is `in_use`. */
export async function removeVolume(
  docker: ReapDocker,
  name: string,
): Promise<Result<RemoveOutcome, ReapObjectError>> {
  const removed = await boundedDaemonCall((abortSignal) =>
    docker.getVolume(name).remove({ abortSignal }),
  );
  return removed.match(
    (): Result<RemoveOutcome, ReapObjectError> => ok({ kind: "removed" }),
    ({ statusCode, error }) =>
      match(statusCode)
        .returnType<Result<RemoveOutcome, ReapObjectError>>()
        .with(404, () => ok({ kind: "removed" }))
        .with(409, () => ok({ kind: "in_use" }))
        .otherwise(() => err({ kind: "daemon_failed", op: "remove", statusCode, error })),
  );
}

function assertHeld(held: HeldName, name: string): void {
  if (held.name !== name) throw new Error(`volume ${name} reaped under ${held.name}'s lock`);
}
