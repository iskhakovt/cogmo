import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { AttachmentReader } from "../attachments/attachment-reader.js";
import type { TurnStore } from "../store/turns.js";
import { type StopTurnDeps, type StopTurnRead, stopTurn } from "../turn/stop-turn.js";
import { type RebuildTurnViewDeps, rebuildTurnViewAt } from "./rebuild-turn-view.js";
import type {
  ConversationNotFound,
  InterruptTurnArgs,
  InterruptTurnVerdict,
} from "./turn-activities.js";

export interface InterruptTurnDeps
  extends Pick<StopTurnDeps, "runInTx" | "owedEvents" | "relay">,
    Pick<RebuildTurnViewDeps, "transportStore"> {
  agentStore: StopTurnDeps["turnStore"] &
    StopTurnDeps["transcriptStore"] &
    RebuildTurnViewDeps["agentStore"] &
    Pick<TurnStore, "getTurn">;
}

/** How many times a turn that moved under the read is read and built again. */
const MAX_BUILDS = 3;

/**
 * The rebuild's reader, which reads nothing: every attachment renders as one
 * placeholder block. The view gives the kept rows' heads only its base, its
 * length and its history start, none of which depends on an attachment's
 * bytes, so the exit reads Postgres alone.
 */
const NO_BYTES: AttachmentReader = {
  readBase64: async () => err({ kind: "missing" }),
};

/**
 * `interruptTurn` (design/turn-workflow.md → Busy policy and interrupt): the
 * turn and its `turn_inputs` read, and the view's base, length and history
 * start rebuilt from them over {@link NO_BYTES}, each read under the exit's
 * bounded statements; then the exit write ({@link stopTurn}). A turn that
 * gained its user row or its inputs between the read and the write's lock is
 * read and built again, at most {@link MAX_BUILDS} times, after which the
 * attempt throws and its retry starts over. Sends nothing and touches no
 * cooldown.
 */
export async function interruptTurn(
  deps: InterruptTurnDeps,
  args: InterruptTurnArgs,
): Promise<Result<InterruptTurnVerdict, ConversationNotFound>> {
  const stopDeps: StopTurnDeps = {
    runInTx: deps.runInTx,
    turnStore: deps.agentStore,
    transcriptStore: deps.agentStore,
    owedEvents: deps.owedEvents,
    relay: deps.relay,
  };
  for (let build = 1; build <= MAX_BUILDS; build++) {
    const written = await stopTurn(stopDeps, { ...args, read: await readTurn(deps, args) });
    if (written.isErr()) return err(written.error);
    const verdict = match(written.value)
      .returnType<InterruptTurnVerdict | null>()
      .with({ kind: "stopped" }, (stopped) => stopped.verdict)
      .with({ kind: "rebuild" }, () => null)
      .exhaustive();
    if (verdict !== null) return ok(verdict);
  }
  throw new Error(`interruptTurn: turn ${args.turnId} moved under ${MAX_BUILDS} builds`);
}

async function readTurn(deps: InterruptTurnDeps, args: InterruptTurnArgs): Promise<StopTurnRead> {
  const bounded: Transactor = (cb) =>
    deps.runInTx(async (tx) => {
      await deps.agentStore.boundExitWrite(tx);
      return cb(tx);
    });
  const { turn, inputs } = await bounded(async (tx) => ({
    turn: await deps.agentStore.getTurn(tx, args.turnId),
    inputs: await deps.agentStore.getTurnInputs(tx, args.turnId),
  }));
  if (turn === undefined) throw new Error(`interruptTurn: no turn ${args.turnId}`);
  return match({ turn, inputs })
    .returnType<Promise<StopTurnRead>>()
    .with({ turn: { status: P.union("completed", "interrupted", "failed") } }, async () => ({
      kind: "settled",
    }))
    .with({ turn: { userMessageId: null } }, async () => ({ kind: "no_user_row" }))
    .with(
      { turn: { userMessageId: P.string }, inputs: undefined },
      async ({ turn: { userMessageId } }) => ({
        kind: "user_row",
        userMessageId,
      }),
    )
    .with(
      { turn: { userMessageId: P.string }, inputs: P.nonNullable },
      async ({ turn: { userMessageId, conversationId }, inputs: frozen }) => {
        const rebuildDeps: RebuildTurnViewDeps = {
          runInTx: bounded,
          agentStore: deps.agentStore,
          transportStore: deps.transportStore,
          attachmentReader: NO_BYTES,
        };
        const { transcript, historyStart } = await rebuildTurnViewAt(rebuildDeps, {
          conversationId,
          userMessageId,
          inputs: frozen,
          log: logger.child({ turnId: args.turnId }),
        });
        return {
          kind: "prepared",
          userMessageId,
          inputs: frozen,
          view: {
            base: transcript.base,
            historyLength: transcript.messages.length,
            historyStart,
          },
        };
      },
    )
    .exhaustive();
}
