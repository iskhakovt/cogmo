import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../logger.js";
import type { DockerFacade } from "./docker-facade.js";
import {
  boundedDaemonCall,
  type DiscoveredReapOutcome,
  type ReapObjectError,
  type ReapSandboxObjectDeps,
  storeCall,
} from "./reap-sandbox-object.js";
import type { NetworkReapedReason, NetworkRow, PassReapedReason } from "./store/index.js";

const log = logger.child({ component: "sandbox" });

export type ReapNetworkOutcome =
  | { kind: "reaped" }
  /** No network has the row's id: the row moved to `gone`, and nothing was removed. */
  | { kind: "gone" }
  /** Another path reaped the row while this one removed the network. */
  | { kind: "stale"; status: "reaped" }
  /** The daemon's 403: the network has active endpoints. The row stays `created`. */
  | { kind: "in_use" };

/**
 * Remove a network and move its row `created → reaped` (design/sandbox.md →
 * Network and volume state machine). The network is first looked up by its
 * exact id: the daemon resolves a network ref by id, then by name, so a
 * remove by the id of a network gone out of band could take another network
 * named that id. With none, the row moves to `gone` and nothing is removed.
 * Otherwise the daemon goes first, a 404 counting as removed, so a crash
 * between the two leaves a `created` row over nothing. A network id is never
 * reused, so no lock is needed and the row is not re-read.
 */
export async function reapNetwork(
  deps: ReapSandboxObjectDeps,
  args: { id: string; dockerId: string; reason: PassReapedReason },
): Promise<Result<ReapNetworkOutcome, ReapObjectError>> {
  const removed = await removeNetworkById(deps.docker, args.dockerId);
  if (removed.isErr()) return err(removed.error);
  return match(removed.value)
    .returnType<Promise<Result<ReapNetworkOutcome, ReapObjectError>>>()
    .with({ kind: "in_use" }, async (inUse) => ok(inUse))
    .with({ kind: "absent" }, async () =>
      (await transition(deps, { ...args, reason: "gone" })).map((outcome) =>
        match(outcome)
          .returnType<ReapNetworkOutcome>()
          .with({ kind: "reaped" }, () => ({ kind: "gone" }))
          .with({ kind: "stale" }, (stale) => stale)
          .exhaustive(),
      ),
    )
    .with({ kind: "removed" }, () => transition(deps, args))
    .exhaustive();
}

async function transition(
  deps: ReapSandboxObjectDeps,
  args: { id: string; dockerId: string; reason: NetworkReapedReason },
): Promise<Result<Extract<ReapNetworkOutcome, { kind: "reaped" | "stale" }>, ReapObjectError>> {
  const transitioned = await storeCall(deps.runInTx, (tx) =>
    deps.store.transitionNetworkStatus(tx, { id: args.id, reason: args.reason }),
  );
  return transitioned.map((result) =>
    match(result)
      .returnType<Extract<ReapNetworkOutcome, { kind: "reaped" | "stale" }>>()
      .with({ kind: "transitioned" }, () => {
        log.info({ dockerId: args.dockerId, reason: args.reason }, "network reaped");
        return { kind: "reaped" };
      })
      .with({ kind: "stale" }, (stale) => stale)
      .exhaustive(),
  );
}

/**
 * What a reap of a listed network did: removed it, found no network with its
 * id any longer (`gone`, its row moved to `gone`), or was refused as in use.
 */
export type DiscoveredNetworkOutcome = DiscoveredReapOutcome | { kind: "gone" };

/**
 * Reap a network found by listing the daemon. With no row (a create whose
 * insert failed), only the network is left to remove.
 */
export async function reapDiscoveredNetwork(
  deps: ReapSandboxObjectDeps,
  args: { dockerId: string; row: NetworkRow | undefined; reason: PassReapedReason },
): Promise<Result<DiscoveredNetworkOutcome, ReapObjectError>> {
  if (args.row === undefined) {
    const removed = await removeNetworkById(deps.docker, args.dockerId);
    return removed.map((outcome) =>
      match(outcome)
        .returnType<DiscoveredNetworkOutcome>()
        .with({ kind: "removed" }, { kind: "in_use" }, (o) => o)
        .with({ kind: "absent" }, () => ({ kind: "gone" }))
        .exhaustive(),
    );
  }
  const reaped = await reapNetwork(deps, {
    id: args.row.id,
    dockerId: args.dockerId,
    reason: args.reason,
  });
  return reaped.map((outcome) =>
    match(outcome)
      .returnType<DiscoveredNetworkOutcome>()
      .with({ kind: "reaped" }, { kind: "stale" }, () => ({ kind: "removed" }))
      .with({ kind: "gone" }, { kind: "in_use" }, (o) => o)
      .exhaustive(),
  );
}

type RemoveById = DiscoveredReapOutcome | { kind: "absent" };

/**
 * Remove the network whose id is exactly `dockerId`, `absent` when none is.
 * The lookup lists by the daemon's `id` filter, which matches id prefixes, so
 * the exact id is checked here. Listing rather than inspecting keeps the
 * lookup bounded: dockerode's network inspect drops its abort signal.
 */
async function removeNetworkById(
  docker: DockerFacade,
  dockerId: string,
): Promise<Result<RemoveById, ReapObjectError>> {
  const listed = await boundedDaemonCall((abortSignal) =>
    docker.listNetworks({ filters: { id: [dockerId] }, abortSignal }),
  );
  if (listed.isErr()) {
    const { statusCode, error } = listed.error;
    return err({ kind: "daemon_failed", op: "list", statusCode, error });
  }
  if (!listed.value.some((network) => network.Id === dockerId)) return ok({ kind: "absent" });
  const removed = await boundedDaemonCall((abortSignal) =>
    docker.getNetwork(dockerId).remove({ abortSignal }),
  );
  return removed.match(
    (): Result<RemoveById, ReapObjectError> => ok({ kind: "removed" }),
    ({ statusCode, error }) =>
      match(statusCode)
        .returnType<Result<RemoveById, ReapObjectError>>()
        .with(404, () => ok({ kind: "removed" }))
        .with(403, () => ok({ kind: "in_use" }))
        .otherwise(() => err({ kind: "daemon_failed", op: "remove", statusCode, error })),
  );
}
