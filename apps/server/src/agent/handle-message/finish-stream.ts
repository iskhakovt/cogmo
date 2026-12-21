import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import {
  type ClosedStream,
  isStreamCovered,
  type StreamEnding,
} from "../../transport/fenced-streams.js";
import type { AgentStore } from "../store/index.js";
import { frozenTools, replayTurnEnding, replyMediaPaths } from "./replay-turn-ending.js";
import { loadEndingTurn } from "./resolve-reply-targets.js";

export interface FinishStreamDeps {
  runInTx: Transactor;
  agentStore: Pick<
    AgentStore,
    "getTurn" | "getConversation" | "getTurnInputs" | "listTurnIterations"
  >;
  deliveryRouter: Pick<DeliveryRouter, "closeStream" | "resolveReplyTargets">;
}

/** How the turn's stream ends: on its reply, on an interrupt, or on the failure exit. */
export type FinishStreamEnding = "complete" | "stopped" | "failed";

/** The sessions whose stream carried the reply, which final delivery sends no `text` to. */
export interface FinishedStream {
  streamedSessionIds: ReadonlyArray<string>;
}

/** What an aborted handle shows: fixed copy, never an error's text. */
export const STREAM_STOPPED_COPY = "Stopped to read your new message.";
export const STREAM_FAILED_COPY = "This reply stopped before it finished.";

/**
 * End the turn's stream (design/turn-workflow.md → Streaming and delivery):
 * `closeStream` on the turn's `execution_key`, ending every handle the key
 * holds with `finish` on `complete` and with the adapter's abort otherwise.
 * The close takes effect when called, so a push or seal still queued sends
 * nothing, and a repeat close (a retry) returns the first close's report.
 *
 * On `complete`, a session is streamed when its stream covered the reply
 * (`isStreamCovered`) and either its handle reports every generated medium
 * the reply holds sent or its adapter has no batch `deliver`, the only way
 * media reach a session after its stream. A turn no longer `open` has no
 * reply to persist and streams none. `stopped` and `failed` stream none.
 *
 * Writes nothing in Postgres. The result carries session ids only: the
 * media's object paths stay inside the call.
 *
 * @public `turnWorkflow`'s `finishStream` activity, build step 5.
 */
export async function finishStream(
  deps: FinishStreamDeps,
  args: { turnId: string; ending: FinishStreamEnding },
): Promise<FinishedStream> {
  const ending = await deps.runInTx(async (tx) => {
    const turn = await deps.agentStore.getTurn(tx, args.turnId);
    if (turn === undefined) throw new Error(`finishStream: no turn ${args.turnId}`);
    return turn;
  });
  const closed = await deps.deliveryRouter.closeStream(
    ending.executionKey,
    streamEnding(args.ending),
  );
  return match(args.ending)
    .returnType<Promise<FinishedStream>>()
    .with("complete", () => streamedSessions(deps, args.turnId, closed))
    .with("stopped", "failed", async () => ({ streamedSessionIds: [] }))
    .exhaustive();
}

function streamEnding(ending: FinishStreamEnding): StreamEnding {
  return match(ending)
    .returnType<StreamEnding>()
    .with("complete", () => ({ kind: "finish" }))
    .with("stopped", () => ({ kind: "abort", error: STREAM_STOPPED_COPY }))
    .with("failed", () => ({ kind: "abort", error: STREAM_FAILED_COPY }))
    .exhaustive();
}

async function streamedSessions(
  deps: FinishStreamDeps,
  turnId: string,
  closed: ClosedStream,
): Promise<FinishedStream> {
  const covered = closed.sessions.filter((session) => isStreamCovered(session, closed));
  if (covered.length === 0) return { streamedSessionIds: [] };

  const { turn, routing, inputs } = await loadEndingTurn(deps, turnId);
  const open = match(turn)
    .with({ status: "open" }, () => true)
    .with({ status: "completed" }, { status: "failed" }, () => false)
    .exhaustive();
  if (!open) return { streamedSessionIds: [] };

  const rows = await deps.runInTx((tx) => deps.agentStore.listTurnIterations(tx, turnId));
  const media = replyMediaPaths(replayTurnEnding(rows, frozenTools(inputs)));
  const owesMedia = covered.filter(({ mediaSent }) =>
    media.some((path) => !mediaSent.includes(path)),
  );
  // Read only when a covered session's handle left a medium unsent.
  const batch =
    owesMedia.length === 0
      ? new Set<string>()
      : new Set(
          (await deps.deliveryRouter.resolveReplyTargets(routing))
            .filter((target) => target.batch)
            .map(({ sessionId }) => sessionId),
        );
  return {
    streamedSessionIds: covered
      .filter((session) => !owesMedia.includes(session) || !batch.has(session.sessionId))
      .map(({ sessionId }) => sessionId),
  };
}
