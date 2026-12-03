import { err, ok, type Result, ResultAsync } from "neverthrow";
import * as R from "remeda";
import type { Transaction, Transactor } from "../db/index.js";
import type { DockerFacade } from "./docker-facade.js";
import { insertTaskNetwork } from "./insert-task-network.js";
import type { StoreFailed, TaskNetworkRow, TaskNetworks } from "./proxy/index.js";
import { isCreatedObject, type SandboxStore } from "./store/index.js";
import { isStoreFailure } from "./store-failure.js";

/**
 * `TaskNetworks` over the sandbox store and the daemon, which the socket
 * proxy reads on every network request and writes after a network create
 * and removal (design/sandbox.md → Network and volume state machine). A
 * task owns its `created` rows of this instance. A failed store call is a
 * `store_failed` value: `record_failed` for an insert, whose network is
 * then removed.
 */
export function storeTaskNetworks(deps: {
  store: SandboxStore;
  runInTx: Transactor;
  docker: DockerFacade;
}): TaskNetworks {
  return {
    forTask: (taskId, instanceId) =>
      new ResultAsync(
        storeCall(deps.runInTx, (tx) => deps.store.listNetworksForTask(tx, taskId)),
      ).map((rows) =>
        R.flatMap(rows, (row): TaskNetworkRow[] =>
          isCreatedObject(row) && row.instanceId === instanceId
            ? [{ id: row.id, dockerId: row.dockerId }]
            : [],
        ),
      ),
    record: (network, cutOff) =>
      new ResultAsync(insertTaskNetwork(deps, network, cutOff)).map(() => undefined),
    // A row another path reaped first is `stale`, which leaves nothing to write.
    reaped: (network, cause) =>
      new ResultAsync(
        storeCall(deps.runInTx, (tx) =>
          deps.store.transitionNetworkStatus(tx, { id: network.id, reason: cause }),
        ),
      ).map(() => undefined),
  };
}

/** One transaction; a store or driver failure is a value, and anything else a bug, rethrown. */
async function storeCall<T>(
  runInTx: Transactor,
  body: (tx: Transaction) => Promise<T>,
): Promise<Result<T, StoreFailed>> {
  try {
    return ok(await runInTx(body));
  } catch (cause) {
    if (!isStoreFailure(cause)) throw cause;
    return err({ kind: "store_failed", cause });
  }
}
