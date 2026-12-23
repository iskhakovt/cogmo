import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { TurnStore } from "../store/turns.js";
import type { ReadOriginTurnVerdict } from "./stage-activities.js";

export interface ReadOriginTurnDeps {
  runInTx: Transactor;
  turnStore: Pick<TurnStore, "getTurn">;
  transportStore: Pick<TransportStore, "listOwedReplyDeliveries">;
}

/**
 * `readOriginTurn` (design/stage-workflow.md → The workflow): whether the turn
 * that started the run has ended and its reply gone out. A turn that is gone
 * has nothing to wait for.
 */
export async function readOriginTurn(
  deps: ReadOriginTurnDeps,
  { turnId }: { turnId: string },
): Promise<ReadOriginTurnVerdict> {
  return deps.runInTx(async (tx) =>
    match(await deps.turnStore.getTurn(tx, turnId))
      .returnType<Promise<ReadOriginTurnVerdict>>()
      .with({ status: P.union("open", "paused") }, async () => ({ kind: "waiting" }))
      .with({ status: P.union("completed", "interrupted") }, async ({ replyMessageId }) => {
        const owed = await deps.transportStore.listOwedReplyDeliveries(tx, replyMessageId);
        return { kind: owed.length === 0 ? "ready" : "waiting" };
      })
      .with({ status: "failed" }, undefined, async () => ({ kind: "ready" }))
      .exhaustive(),
  );
}
