import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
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
    Omit<RebuildTurnViewDeps, "agentStore"> {
  agentStore: StopTurnDeps["turnStore"] &
    StopTurnDeps["transcriptStore"] &
    RebuildTurnViewDeps["agentStore"] &
    Pick<TurnStore, "getTurn">;
}

/** How many times a turn that moved under the read is read and built again. */
const MAX_BUILDS = 3;

/**
 * `interruptTurn` (design/turn-workflow.md → Busy policy and interrupt): the
 * turn and its `turn_inputs` read, and the view rebuilt from them outside any
 * transaction, since the rebuild reads object storage; then the exit write
 * ({@link stopTurn}). A turn that gained its user row or its inputs between
 * the read and the write's lock is read and built again, at most
 * {@link MAX_BUILDS} times, after which the attempt throws and its retry
 * starts over. Sends nothing and touches no cooldown.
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
  const { turn, inputs } = await deps.runInTx(async (tx) => ({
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
        const { transcript, historyStart } = await rebuildTurnViewAt(deps, {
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
