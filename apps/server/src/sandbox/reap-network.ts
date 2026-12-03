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
import type { NetworkReapedReason, NetworkRow } from "./store/index.js";

const log = logger.child({ component: "sandbox" });

export type ReapNetworkOutcome =
  | { kind: "reaped" }
  /** Another path reaped the row while this one removed the network. */
  | { kind: "stale"; status: "reaped" }
  /** The daemon's 403: the network has active endpoints. The row stays `created`. */
  | { kind: "in_use" };

/**
 * Remove a network and move its row `created → reaped` (design/sandbox.md →
 * Network and volume state machine). The daemon goes first, a 404 counting
 * as removed, so a crash between the two leaves a `created` row over
 * nothing, whose next remove 404s. A network id is never reused, so no lock
 * is needed and the row is not re-read.
 */
export async function reapNetwork(
  deps: ReapSandboxObjectDeps,
  args: { id: string; dockerId: string; reason: NetworkReapedReason },
): Promise<Result<ReapNetworkOutcome, ReapObjectError>> {
  const removed = await removeNetwork(deps.docker, args.dockerId);
  if (removed.isErr()) return err(removed.error);
  return match(removed.value)
    .returnType<Promise<Result<ReapNetworkOutcome, ReapObjectError>>>()
    .with({ kind: "in_use" }, async (inUse) => ok(inUse))
    .with({ kind: "removed" }, () => transitionReaped(deps, args))
    .exhaustive();
}

async function transitionReaped(
  deps: ReapSandboxObjectDeps,
  args: { id: string; dockerId: string; reason: NetworkReapedReason },
): Promise<Result<ReapNetworkOutcome, ReapObjectError>> {
  const transition = await storeCall(deps.runInTx, (tx) =>
    deps.store.transitionNetworkStatus(tx, { id: args.id, reason: args.reason }),
  );
  return transition.map((result) =>
    match(result)
      .returnType<ReapNetworkOutcome>()
      .with({ kind: "transitioned" }, () => {
        log.info({ dockerId: args.dockerId, reason: args.reason }, "network reaped");
        return { kind: "reaped" };
      })
      .with({ kind: "stale" }, (stale) => stale)
      .exhaustive(),
  );
}

/**
 * Reap a network found by listing the daemon. With no row (a create whose
 * insert failed), only the network is left to remove.
 */
export async function reapDiscoveredNetwork(
  deps: ReapSandboxObjectDeps,
  args: { dockerId: string; row: NetworkRow | undefined; reason: NetworkReapedReason },
): Promise<Result<DiscoveredReapOutcome, ReapObjectError>> {
  if (args.row === undefined) return removeNetwork(deps.docker, args.dockerId);
  const reaped = await reapNetwork(deps, {
    id: args.row.id,
    dockerId: args.dockerId,
    reason: args.reason,
  });
  return reaped.map((outcome) =>
    match(outcome)
      .returnType<DiscoveredReapOutcome>()
      .with({ kind: "reaped" }, { kind: "stale" }, () => ({ kind: "removed" }))
      .with({ kind: "in_use" }, (inUse) => inUse)
      .exhaustive(),
  );
}

async function removeNetwork(
  docker: DockerFacade,
  dockerId: string,
): Promise<Result<DiscoveredReapOutcome, ReapObjectError>> {
  const removed = await boundedDaemonCall((abortSignal) =>
    docker.getNetwork(dockerId).remove({ abortSignal }),
  );
  return removed.match(
    (): Result<DiscoveredReapOutcome, ReapObjectError> => ok({ kind: "removed" }),
    ({ statusCode, error }) =>
      match(statusCode)
        .returnType<Result<DiscoveredReapOutcome, ReapObjectError>>()
        .with(404, () => ok({ kind: "removed" }))
        .with(403, () => ok({ kind: "in_use" }))
        .otherwise(() => err({ kind: "daemon_failed", op: "remove", statusCode, error })),
  );
}
