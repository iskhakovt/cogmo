/**
 * Container ownership (design/sandbox.md → Proxy Design → Ownership). A
 * task owns its scope's own depth-0 row, the one `TaskScope.anchor` names,
 * and that row's children, read from the store on every request. The task's `root_task_id` alone does not decide
 * it: coding teardown's salvage containers carry it at depth 0 too, and one
 * of them mounts the PAT. A ref is resolved through the daemon to its full
 * id and checked against the owned rows; the caller forwards the full id,
 * so a rename between the check and the forward cannot redirect the
 * request.
 *
 * A ref the task does not own, whether a sibling's container, one of
 * Cogmo's own or one that does not exist, gets the daemon's 404 wording.
 */

import { err, ok, type Result, type ResultAsync } from "neverthrow";
import { match, P } from "ts-pattern";
import { denied, notFound, type ProxyRejection, unavailable } from "./rejection.js";
import type { DepthRule } from "./router.js";
import type { RefLookups, TaskAnchor, TaskContainerRow } from "./types.js";

export interface OwnershipLookups {
  /** The rows that carry the task's `root_task_id` and are not `reaped`; `unavailable` when the store read failed. */
  taskRows(): ResultAsync<ReadonlyArray<TaskContainerRow>, ProxyRejection>;
  /** The scope's own depth-0 container, `TaskScope.anchor`; `null` before its row exists. */
  anchor: TaskAnchor | null;
  refs: RefLookups;
}

export interface OwnedContainers {
  /** The scope's depth-0 row. */
  task: TaskContainerRow;
  /** That row and its children. */
  all: ReadonlyArray<TaskContainerRow>;
  /**
   * The task's rows at depth ≥ 1 in `starting` or `running`, whichever
   * depth-0 row they hang from: what the child cap counts.
   */
  liveChildren: ReadonlyArray<TaskContainerRow>;
}

/**
 * The containers the task owns, once its own depth-0 row exists and is not
 * `reaped`: before the supervisor has recorded the task container, or after
 * it is reaped, nothing the task asks about can be checked.
 */
export async function ownedContainers(
  lookups: OwnershipLookups,
): Promise<Result<OwnedContainers, ProxyRejection>> {
  return match(lookups.anchor)
    .with(null, async () => err(noLiveRow()))
    .with(P.nonNullable, async ({ rowId }) => {
      const rows = await lookups.taskRows();
      return rows.andThen((candidates) => owned(candidates, rowId));
    })
    .exhaustive();
}

function owned(
  candidates: ReadonlyArray<TaskContainerRow>,
  rowId: string,
): Result<OwnedContainers, ProxyRejection> {
  const task = candidates.find((row) => row.id === rowId);
  if (task === undefined) return err(noLiveRow());
  const all = candidates.filter((row) => row.id === task.id || row.parentId === task.id);
  const liveChildren = candidates.filter((row) => row.depth >= 1 && isLive(row));
  return ok({ task, all, liveChildren });
}

function noLiveRow(): ProxyRejection {
  return unavailable("the task container has no live row");
}

function isLive(row: TaskContainerRow): boolean {
  return match(row.status)
    .with("starting", "running", () => true)
    .with("exited", () => false)
    .exhaustive();
}

/**
 * The owned container `ref` resolves to. `depth: "child"` denies the task's
 * own depth-0 container, naming `route`.
 */
export async function ownedContainer(
  lookups: OwnershipLookups,
  target: OwnedTarget,
): Promise<Result<TaskContainerRow, ProxyRejection>> {
  const owned = await ownedContainers(lookups);
  if (owned.isErr()) return err(owned.error);
  const resolved = await lookups.refs.resolveContainer(target.ref);
  return resolved.andThen((dockerId) => pickOwned(owned.value, dockerId, target));
}

/**
 * What a child's removal names: an owned container the daemon has, or a
 * live child the daemon no longer has.
 */
export type RemovalTarget =
  | { kind: "on_daemon"; row: TaskContainerRow }
  | { kind: "gone"; row: TaskContainerRow; rejection: ProxyRejection };

/**
 * The owned container a removal's `ref` resolves to, as `ownedContainer`
 * finds it, or, when the daemon answers the inspect 404, the live
 * child whose row records `ref` as its full id: a `--rm` child that
 * removed itself. Only a full id names a gone child; the daemon resolves a
 * name or an id prefix, which the row does not record.
 */
export async function ownedRemovalTarget(
  lookups: OwnershipLookups,
  target: OwnedTarget,
): Promise<Result<RemovalTarget, ProxyRejection>> {
  const owned = await ownedContainers(lookups);
  if (owned.isErr()) return err(owned.error);
  const resolved = await lookups.refs.resolveContainer(target.ref);
  if (resolved.isOk()) {
    return pickOwned(owned.value, resolved.value, target).map(
      (row): RemovalTarget => ({ kind: "on_daemon", row }),
    );
  }
  const rejection = resolved.error;
  const gone = match(rejection)
    .with({ kind: "not_found", daemonStatus: 404 }, () => goneChild(owned.value, target.ref))
    .with({ kind: "not_found", daemonStatus: 400 }, { kind: "unavailable" }, () => undefined)
    .exhaustive();
  return gone === undefined ? err(rejection) : ok({ kind: "gone", row: gone, rejection });
}

interface OwnedTarget {
  ref: string;
  depth: DepthRule;
  route: string;
}

/** A daemon container id in full. */
const FULL_ID = /^[0-9a-f]{64}$/;

/** The task's live child whose full id is `ref`. */
function goneChild(owned: OwnedContainers, ref: string): TaskContainerRow | undefined {
  if (!FULL_ID.test(ref)) return undefined;
  return owned.all.find((row) => row.id !== owned.task.id && row.dockerId === ref && isLive(row));
}

function pickOwned(
  owned: OwnedContainers,
  dockerId: string,
  target: OwnedTarget,
): Result<TaskContainerRow, ProxyRejection> {
  const row = owned.all.find((r) => r.dockerId === dockerId);
  if (row === undefined) return err(notFound(`No such container: ${target.ref}`));
  return match(target.depth)
    .with("any", () => ok(row))
    .with("child", () =>
      row.id === owned.task.id
        ? err(denied(`${target.route} on the task's own container`))
        : ok(row),
    )
    .exhaustive();
}

/**
 * A ref from a request body, which unlike a path ref has not been
 * canonicalised, as the ref to resolve. One leading `/` goes, since a name
 * is printed that way (`docker inspect`'s `.Name`). An empty, `.` or `..`
 * segment would move the inspect it goes into to another path, and names
 * no container.
 */
export function checkBodyRef(ref: string): Result<string, ProxyRejection> {
  const name = ref.startsWith("/") ? ref.slice(1) : ref;
  const unclean = name.split("/").some((s) => s === "" || s === "." || s === "..");
  return unclean ? err(notFound(`No such container: ${ref}`)) : ok(name);
}
