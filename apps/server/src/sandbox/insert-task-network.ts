import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import type { DockerFacade } from "./docker-facade.js";
import type { NetworkRecord, RecordFailed } from "./proxy/index.js";
import { raceCutOff } from "./race-cut-off.js";
import { removeNetworkById } from "./reap-network.js";
import type { NetworkRow, SandboxStore } from "./store/index.js";
import { isStoreFailure } from "./store-failure.js";

const log = logger.child({ component: "sandbox" });

interface InsertTaskNetworkDeps {
  store: SandboxStore;
  runInTx: Transactor;
  docker: DockerFacade;
}

/**
 * Insert the `sandbox_objects` row of a network the daemon created through the
 * proxy, in `created` (design/sandbox.md → Network and volume state
 * machine), before the proxy answers the task, unless `cutOff` aborts
 * first: the create's deadline, or its socket's teardown.
 *
 * An insert the store or its driver fails, or one cut off, leaves the
 * daemon holding a network no row records, so the network is removed in
 * the background, with a listing by its id and one remove, and the answer
 * does not wait for it. A removal the daemon refuses is logged, and the
 * orphan pass removes the rowless network once its grace window has
 * passed, retrying on a later tick while the daemon refuses it as in use.
 * A cut-off insert that commits later leaves a `created` row over a
 * removed network, which the next ownership inspect or `DELETE` of its id,
 * the at-cap reconcile, or the TTL pass's or the cascade's lookup by id,
 * moves to `gone`. A late commit whose removal the daemon refused leaves a
 * `created` row over a live network: the task owns it, and it counts
 * toward the cap until the task's `DELETE`, the TTL pass or the cascade
 * removes it. The row shields it from the orphan pass only while its
 * instance is live. Any other throw, a column's schema refusing the row
 * among them, is a bug and is rethrown, the network's removal under way
 * all the same.
 */
export async function insertTaskNetwork(
  deps: InsertTaskNetworkDeps,
  network: NetworkRecord,
  cutOff: AbortSignal,
): Promise<Result<NetworkRow, RecordFailed>> {
  if (cutOff.aborted) {
    log.warn({ dockerId: network.dockerId }, "network create cut off before its row insert");
    inBackground(network, removeRowless(deps.docker, network.dockerId));
    return err({ kind: "cut_off" });
  }
  const inserting = deps.runInTx((tx) =>
    deps.store.insertNetwork(tx, { ...network, labels: { ...network.labels } }),
  );
  const outcome = await raceCutOff(inserting, cutOff);
  return match(outcome)
    .returnType<Result<NetworkRow, RecordFailed>>()
    .with({ kind: "inserted" }, ({ row }) => {
      log.debug({ dockerId: network.dockerId, rowId: row.id }, "task network recorded");
      return ok(row);
    })
    .with({ kind: "failed" }, ({ cause }) => {
      inBackground(network, removeRowless(deps.docker, network.dockerId));
      if (!isStoreFailure(cause)) throw cause;
      log.error({ err: cause, dockerId: network.dockerId }, "network row insert failed, removing");
      return err({ kind: "record_failed" });
    })
    .with({ kind: "cut_off" }, () => {
      log.warn({ dockerId: network.dockerId }, "network row insert cut off, removing");
      inBackground(network, removeRowless(deps.docker, network.dockerId));
      return err({ kind: "cut_off" });
    })
    .exhaustive();
}

/** Work left to finish after the answer; it settles its expected failures itself, so a rejection is a bug. */
function inBackground(network: NetworkRecord, work: Promise<void>): void {
  work.catch((cause: unknown) =>
    log.error({ err: cause, dockerId: network.dockerId }, "removing a rowless network threw"),
  );
}

/**
 * Remove a network no row records, by the exact id its create's 201 named:
 * looked up first, so a bare-id remove cannot fall back to a network named
 * that id. One already gone needs nothing; a refusal is logged. The orphan
 * pass removes a refused network once its grace window has passed, and
 * retries on a later tick while the daemon refuses it as in use; a
 * late-committing insert's row shields it from that pass while the row's
 * instance is live, leaving it to the task, the TTL pass or the cascade.
 */
async function removeRowless(docker: DockerFacade, dockerId: string): Promise<void> {
  const removed = await removeNetworkById(docker, dockerId);
  removed.match(
    (outcome) =>
      match(outcome)
        .with({ kind: "removed" }, { kind: "absent" }, () => undefined)
        .with({ kind: "in_use" }, () =>
          log.warn({ dockerId }, "the daemon refused the rowless network's removal as in use"),
        )
        .exhaustive(),
    (failure) =>
      log.warn(
        match(failure)
          .with({ kind: "daemon_failed" }, ({ error, statusCode }) => ({
            err: error,
            statusCode,
            dockerId,
          }))
          .with({ kind: "store_failed" }, ({ error }) => ({ err: error, dockerId }))
          .exhaustive(),
        "removing the rowless network failed; the orphan pass removes it",
      ),
  );
}
