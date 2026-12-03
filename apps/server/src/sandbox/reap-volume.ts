import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../logger.js";
import type { DockerFacade, VolumeInspect } from "./docker-facade.js";
import { LABEL_INSTANCE, LABEL_ROOT_TASK } from "./labels.js";
import {
  boundedDaemonCall,
  type DiscoveredReapOutcome,
  type ReapObjectError,
  type ReapSandboxObjectDeps,
  storeCall,
} from "./reap-sandbox-object.js";
import type {
  NetworkReapedReason,
  SandboxObjectReapedReason,
  SandboxObjectTransitionResult,
  VolumeRow,
} from "./store/index.js";

const log = logger.child({ component: "sandbox" });

/** Why a pass reaps a volume: every reason a pass writes; `superseded` is decided here. */
type VolumeReapReason = NetworkReapedReason;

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
  | DiscoveredReapOutcome
  /** The volume no longer qualifies on its re-inspect, or is gone; nothing was removed. */
  | { kind: "left" };

/**
 * Reap a volume row (design/sandbox.md → Network and volume state machine).
 * The caller holds the name's lock (`held`). Under it, the row is re-read
 * and the reap goes on only while it is `created`; the volume is then
 * inspected. A 404 transitions the row with nothing removed by name. Labels
 * that match the row (`cogmo.root_task`, `cogmo.instance`) have the volume
 * removed, a 404 counting as removed, then the row transitioned; labels
 * that do not mean another task or instance holds the name, so the row is
 * `superseded` and nothing is removed.
 */
export async function reapVolume(
  deps: ReapSandboxObjectDeps,
  args: { id: string; dockerId: string; reason: VolumeReapReason; held: ReadonlySet<string> },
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
  reason: VolumeReapReason,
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
 * The orphan pass's and reconcile's reap of a volume they listed. The caller
 * holds the name's lock (`held`), taken after its listing; under it, the
 * name's `created` row is looked up and the volume re-inspected, and
 * `qualifies` judges the re-inspected volume (its labels, its `CreatedAt`)
 * and the row. A volume that still qualifies is removed, a 404 counting as
 * removed, and its row, if it has one, moves to `reaped` under `reason`.
 */
export async function reapListedVolume(
  deps: ReapSandboxObjectDeps,
  args: {
    name: string;
    reason: VolumeReapReason;
    held: ReadonlySet<string>;
    qualifies: (volume: VolumeInspect, row: VolumeRow | undefined) => boolean;
  },
): Promise<Result<ListedVolumeOutcome, ReapObjectError>> {
  assertHeld(args.held, args.name);
  const read = await storeCall(deps.runInTx, (tx) => deps.store.getVolumeByDockerId(tx, args.name));
  if (read.isErr()) return err(read.error);
  const row = read.value;
  const inspected = await inspectVolume(deps.docker, args.name);
  if (inspected.isErr()) return err(inspected.error);
  return match(inspected.value)
    .returnType<Promise<Result<ListedVolumeOutcome, ReapObjectError>>>()
    .with({ kind: "gone" }, async () => ok({ kind: "left" }))
    .with({ kind: "present" }, async ({ volume }) => {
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
function labelsMatch(row: VolumeRow, volume: VolumeInspect): boolean {
  return (
    volume.Labels?.[LABEL_ROOT_TASK] === row.rootTaskId &&
    volume.Labels?.[LABEL_INSTANCE] === row.instanceId
  );
}

type Inspected = { kind: "present"; volume: VolumeInspect } | { kind: "gone" };

async function inspectVolume(
  docker: DockerFacade,
  name: string,
): Promise<Result<Inspected, ReapObjectError>> {
  const inspected = await boundedDaemonCall((abortSignal) =>
    docker.getVolume(name).inspect({ abortSignal }),
  );
  return inspected.match(
    (volume): Result<Inspected, ReapObjectError> => ok({ kind: "present", volume }),
    ({ statusCode, error }) =>
      statusCode === 404
        ? ok({ kind: "gone" })
        : err({ kind: "daemon_failed", op: "inspect", statusCode, error }),
  );
}

async function removeVolume(
  docker: DockerFacade,
  name: string,
): Promise<Result<DiscoveredReapOutcome, ReapObjectError>> {
  const removed = await boundedDaemonCall((abortSignal) =>
    docker.getVolume(name).remove({ abortSignal }),
  );
  return removed.match(
    (): Result<DiscoveredReapOutcome, ReapObjectError> => ok({ kind: "removed" }),
    ({ statusCode, error }) =>
      match(statusCode)
        .returnType<Result<DiscoveredReapOutcome, ReapObjectError>>()
        .with(404, () => ok({ kind: "removed" }))
        .with(409, () => ok({ kind: "in_use" }))
        .otherwise(() => err({ kind: "daemon_failed", op: "remove", statusCode, error })),
  );
}

function assertHeld(held: ReadonlySet<string>, name: string): void {
  if (!held.has(name)) throw new Error(`volume ${name} reaped without its name lock`);
}
