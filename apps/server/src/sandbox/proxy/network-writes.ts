/**
 * The network rows a task's requests read and write, as the plans in
 * `network-plan.ts` and `network-ownership.ts` call them, over the boot
 * stage's `TaskNetworks` (design/sandbox.md → Network and volume state
 * machine). A failed read is `unavailable`, since ownership cannot be
 * decided; a failed insert is `record_failed`, since its network is being
 * removed; a failed transition is logged and the daemon's own answer
 * stands, the row left `created` over a network the daemon no longer has,
 * which the at-cap reconcile, the TTL pass and the cascade each move to
 * `gone`; a failed reconcile is `unavailable`, since the cap cannot be
 * decided.
 */

import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import type { NetworkContext } from "./network-plan.js";
import { daemonFailed, type ProxyRejection, recordFailed, unavailable } from "./rejection.js";
import type { TaskNetworks, TaskScope } from "./types.js";

const log = logger.child({ component: "sandbox.proxy" });

/**
 * The network reads and writes of one task socket's requests, for the
 * scope's task and instance; `signal` cuts off its cap reconciles.
 */
export function networkWrites(
  networks: TaskNetworks,
  scope: Pick<TaskScope, "taskId" | "instanceId">,
  signal: AbortSignal,
): Pick<NetworkContext, "networkRows" | "networkReaped" | "recordNetwork" | "reconcileNetworks"> {
  const { taskId, instanceId } = scope;
  return {
    networkRows: async () =>
      networks.forTask(taskId, instanceId).mapErr(({ cause }): ProxyRejection => {
        log.warn({ err: cause, taskId }, "proxy network ownership read failed");
        return unavailable("the network ownership read failed");
      }),
    recordNetwork: async (network, cutOff) =>
      networks.record(network, cutOff).mapErr((failed) =>
        match(failed)
          .with({ kind: "record_failed" }, () =>
            recordFailed("the created network's row could not be recorded"),
          )
          .with({ kind: "cut_off" }, () =>
            daemonFailed("Cogmo proxy: the create was cut off before its row was written"),
          )
          .exhaustive(),
      ),
    reconcileNetworks: async (counted) =>
      networks.reconcile(counted, signal).mapErr(({ cause }): ProxyRejection => {
        log.warn({ err: cause, taskId }, "network reconcile write failed");
        return unavailable("the network reconcile failed");
      }),
    networkReaped: async (row, cause) =>
      (await networks.reaped(row, cause)).match(
        () => undefined,
        ({ cause: failure }) => {
          log.warn(
            { err: failure, taskId, dockerId: row.dockerId, reason: cause },
            "network reaped write failed",
          );
        },
      ),
  };
}
