import type { Logger } from "pino";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { ReplyDeliveryStatus } from "../../transport/store/schema.js";

export interface FailDeliveryDeps {
  runInTx: Transactor;
  transportStore: Pick<TransportStore, "settleReplyDelivery">;
}

export interface FailDeliveryArgs {
  deliveryId: string;
  turnLogger: Logger;
}

/**
 * `failed`: this call settled the row. `settled`: the row was already past
 * `owed`. `gone`: no row, its session deleted.
 */
export type FailDeliveryOutcome =
  { kind: "failed" } | { kind: "settled"; status: ReplyDeliveryStatus } | { kind: "gone" };

/**
 * An `owed` delivery whose sends ran out of attempts: `failed`
 * (`out_of_attempts`), `WHERE status = 'owed'`. The transcript holds the
 * reply (design/turn-workflow.md → Failure modes).
 */
export async function failDelivery(
  deps: FailDeliveryDeps,
  args: FailDeliveryArgs,
): Promise<FailDeliveryOutcome> {
  const settled = await deps.runInTx((tx) =>
    deps.transportStore.settleReplyDelivery(tx, args.deliveryId, {
      status: "failed",
      reason: "out_of_attempts",
    }),
  );
  return match(settled)
    .returnType<FailDeliveryOutcome>()
    .with({ kind: "transitioned" }, () => {
      args.turnLogger.error({ deliveryId: args.deliveryId }, "reply delivery out of attempts");
      return { kind: "failed" };
    })
    .with({ kind: "stale" }, ({ status }) => ({ kind: "settled", status }))
    .with({ kind: "not_found" }, () => ({ kind: "gone" }))
    .exhaustive();
}
