/**
 * Network ownership (design/sandbox.md → Proxy Design → Ownership). A task
 * owns its `networks` rows of this instance that are `created`, read from
 * the store on every request; a network id is never reused, so the row
 * alone decides. Every task may also use the default `bridge`, identified
 * by its resolved id rather than its name, since the testcontainers port
 * forwarder names it by id.
 *
 * A ref is resolved through the daemon (`GET /networks/{ref}`) to its full
 * id and checked against the rows; the caller forwards the full id. A ref
 * the task does not own, a sibling's network, Cogmo's or a missing one, gets
 * the daemon's 404 wording. An inspect 404 for a ref equal to one of the
 * rows' exact id moves that row to `reaped` (`gone`): the daemon no longer
 * has the network.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { notFound, type ProxyRejection, unavailable } from "./rejection.js";
import type { NetworkRemovalCause, RefLookups, TaskNetworkRow } from "./types.js";

export interface NetworkOwnershipLookups {
  /** The task's `created` network rows of this instance; `unavailable` when the store read failed. */
  networkRows(): Promise<Result<ReadonlyArray<TaskNetworkRow>, ProxyRejection>>;
  refs: RefLookups;
  /** Move a task network's row to `reaped`; a failed write is logged, not answered. */
  networkReaped(row: TaskNetworkRow, cause: NetworkRemovalCause): Promise<void>;
}

/** What a network ref names that the task may use. */
export type TaskNetwork =
  | { kind: "owned"; row: TaskNetworkRow }
  /** The default network, by its full id. */
  | { kind: "bridge"; id: string };

/**
 * The network `ref` names, when the task owns it or it is `bridge`. `bridge`
 * is looked up only for a ref the task does not own.
 */
export async function taskNetwork(
  lookups: NetworkOwnershipLookups,
  ref: string,
): Promise<Result<TaskNetwork, ProxyRejection>> {
  const rows = await lookups.networkRows();
  if (rows.isErr()) return err(rows.error);
  return networkAmong(lookups, rows.value, ref);
}

/**
 * The network each of `refs` names, by ref, when the task may use them all,
 * from one read of the rows; the first ref it may not use is the answer
 * otherwise.
 */
export async function taskNetworksByRef(
  lookups: NetworkOwnershipLookups,
  refs: ReadonlyArray<string>,
): Promise<Result<ReadonlyMap<string, TaskNetwork>, ProxyRejection>> {
  if (refs.length === 0) return ok(new Map());
  const rows = await lookups.networkRows();
  if (rows.isErr()) return err(rows.error);
  const networks = new Map<string, TaskNetwork>();
  // Sequential: the first ref the task may not use ends the lookups.
  for (const ref of refs) {
    const network = await networkAmong(lookups, rows.value, ref);
    if (network.isErr()) return err(network.error);
    networks.set(ref, network.value);
  }
  return ok(networks);
}

async function networkAmong(
  lookups: NetworkOwnershipLookups,
  rows: ReadonlyArray<TaskNetworkRow>,
  ref: string,
): Promise<Result<TaskNetwork, ProxyRejection>> {
  const resolved = await lookups.refs.resolveNetwork(ref);
  if (resolved.isErr()) {
    const failure = resolved.error;
    await match(failure)
      .with({ kind: "not_found", daemonStatus: 404 }, () => goneRow(lookups, rows, ref))
      .with({ kind: "not_found", daemonStatus: 400 }, { kind: "unavailable" }, async () => {})
      .exhaustive();
    return err(failure);
  }
  const row = rows.find((r) => r.dockerId === resolved.value);
  if (row !== undefined) return ok({ kind: "owned", row });
  return bridgeOrNotFound(lookups.refs, ref, resolved.value);
}

/** The full id of a network the task may use. */
export function networkIdOf(network: TaskNetwork): string {
  return match(network)
    .with({ kind: "owned" }, ({ row }) => row.dockerId)
    .with({ kind: "bridge" }, ({ id }) => id)
    .exhaustive();
}

/** The row whose exact id `ref` is, moved to `gone`: the daemon has no network by that id. */
async function goneRow(
  lookups: NetworkOwnershipLookups,
  rows: ReadonlyArray<TaskNetworkRow>,
  ref: string,
): Promise<void> {
  const row = rows.find((r) => r.dockerId === ref);
  if (row !== undefined) await lookups.networkReaped(row, "gone");
}

async function bridgeOrNotFound(
  refs: RefLookups,
  ref: string,
  id: string,
): Promise<Result<TaskNetwork, ProxyRejection>> {
  const bridge = await refs.resolveNetwork("bridge");
  return bridge.match(
    (bridgeId): Result<TaskNetwork, ProxyRejection> =>
      bridgeId === id ? ok({ kind: "bridge", id }) : err(notFound(`network ${ref} not found`)),
    (failure) =>
      err(
        match(failure)
          .with({ kind: "not_found" }, () => unavailable("the daemon has no bridge network"))
          .with({ kind: "unavailable" }, (unreachable) => unreachable)
          .exhaustive(),
      ),
  );
}
