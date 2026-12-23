import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import {
  type ClosedSessionStream,
  type ClosedStream,
  isStreamCovered,
  type StreamEnding,
} from "../../transport/fenced-streams.js";
import type { AgentStore } from "../store/index.js";
import type { Turn } from "../store/turns.js";
import {
  frozenTools,
  replayTurnEnding,
  replyMediaPaths,
  streamShowsKept,
  type TurnEnding,
} from "./replay-turn-ending.js";
import { type SessionStream, sentPositions } from "./reply-deliveries.js";

export interface FinishStreamDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "getTurn" | "getTurnInputs" | "listTurnIterations">;
  deliveryRouter: Pick<DeliveryRouter, "closeStream">;
}

/** How the turn's stream ends: on its reply, on an interrupt, or on the failure exit. */
export type FinishStreamEnding = "complete" | "stopped" | "failed";

/** What the stream left each session it reached: ids, a flag and positions only. */
export interface FinishedStream {
  sessions: ReadonlyArray<SessionStream>;
}

/** What an aborted handle shows: fixed copy, never an error's text. */
export const STREAM_STOPPED_COPY = "Stopped to read your new message.";
const STREAM_FAILED_COPY = "This reply stopped before it finished.";

/**
 * End the turn's stream: `closeStream` on the turn's `execution_key`, with
 * `finish` on `complete` and the adapter's abort otherwise. On `complete`,
 * each session the key reached is reported with the reply's media its handle
 * sent, and with its text covered when its handle covered the stream
 * (`isStreamCovered`), shows what produced the reply, and the stream showed
 * exactly what the turn keeps (`streamShowsKept`). `stopped`, `failed` and a
 * turn no longer `open` report none. Writes nothing in Postgres
 * (design/turn-workflow.md → Streaming and delivery).
 */
export async function finishStream(
  deps: FinishStreamDeps,
  args: { turnId: string; ending: FinishStreamEnding },
): Promise<FinishedStream> {
  const turn = await deps.runInTx(async (tx) => {
    const found = await deps.agentStore.getTurn(tx, args.turnId);
    if (found === undefined) throw new Error(`finishStream: no turn ${args.turnId}`);
    return found;
  });
  const closed = await deps.deliveryRouter.closeStream(
    turn.executionKey,
    streamEnding(args.ending),
  );
  return match(args.ending)
    .returnType<Promise<FinishedStream>>()
    .with("complete", () => reachedSessions(deps, turn, closed))
    .with("stopped", "failed", async () => ({ sessions: [] }))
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

async function reachedSessions(
  deps: FinishStreamDeps,
  turn: Turn,
  closed: ClosedStream,
): Promise<FinishedStream> {
  const open = match(turn)
    .with({ status: "open" }, () => true)
    .with(
      { status: "paused" },
      { status: "completed" },
      { status: "interrupted" },
      { status: "failed" },
      () => false,
    )
    .exhaustive();
  if (!open || closed.sessions.length === 0) return { sessions: [] };

  const { inputs, rows } = await deps.runInTx(async (tx) => ({
    inputs: await deps.agentStore.getTurnInputs(tx, turn.id),
    rows: await deps.agentStore.listTurnIterations(tx, turn.id),
  }));
  if (inputs === undefined) throw new Error(`finishStream: turn ${turn.id} has no frozen inputs`);
  const replayed = replayTurnEnding(rows, frozenTools(inputs));
  const shown = streamShowsKept(replayed);
  const media = replyMediaPaths(replayed);
  const last = rows.at(-1)?.iteration.iteration;
  if (last === undefined) throw new Error(`finishStream: turn ${turn.id} has no iteration`);
  return {
    sessions: closed.sessions.map((session) => ({
      sessionId: session.sessionId,
      textCovered:
        shown &&
        isStreamCovered(session, closed) &&
        showsReply(session, closed, replayed.ending, last),
      mediaSent: sentPositions(media, session.mediaSent),
    })),
  };
}

/**
 * The handle shows what produced the reply: a final reply's iteration, the
 * turn's last, sealed and shown; a truncated one's too, with an append taken,
 * the notice; a degraded reply an append taken, the apology, its degraded
 * iteration showing nothing the turn keeps. Appends are counted, not named.
 */
function showsReply(
  session: ClosedSessionStream,
  closed: Pick<ClosedStream, "sealed">,
  ending: TurnEnding,
  last: number,
): boolean {
  const showsLast =
    closed.sealed.some(({ iteration }) => iteration === last) &&
    session.iterations.some(({ iteration, shows }) => iteration === last && shows);
  return match(ending)
    .with({ kind: "final" }, () => showsLast)
    .with({ kind: "truncated" }, () => showsLast && session.appendsTaken > 0)
    .with({ kind: "degraded" }, () => session.appendsTaken > 0)
    .exhaustive();
}
