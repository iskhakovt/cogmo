/**
 * `cogmo turn <command>` — the operator's actions on a conversation's turn.
 * See design/turn-workflow.md → Stranded work and the reconciler, and
 * Controls for `resume` and `abandon`.
 */

import { randomUUID } from "node:crypto";
import { command, positional, subcommands } from "cmd-ts";
import { match } from "ts-pattern";
import type {
  TurnControlRequest,
  TurnControlUnreachable,
} from "../agent/handle-message/turn-control.js";
import type { AgentStore } from "../agent/store/index.js";
import type { Turn } from "../agent/store/turns.js";
import {
  type RecordOperatorWakeDeps,
  recordOperatorWake,
} from "../agent/turn/record-operator-wake.js";
import {
  type PhaseRetry,
  sendTurnControl,
  TURN_CONTROL_DEADLINES,
  type TurnControlPort,
  type TurnControlSent,
} from "../agent/turn/send-turn-control.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import { uuid } from "./args.js";
import type { CliIo, LoadDeps } from "./run.js";

export interface TurnCliDeps {
  runInTx: RecordOperatorWakeDeps["runInTx"];
  agentStore: Pick<AgentStore, "getConversation" | "listPendingInbound" | "findHeldTurn">;
  owedEventStore: Pick<OwedEventStore, "record">;
}

/** What `resume` and `abandon` reach the turn's workflow through; `wake` needs neither. */
export interface TurnControlCliDeps {
  /** Runs `use` over a Temporal connection opened for it and closed after. */
  withTurnControl<T>(use: (port: TurnControlPort) => Promise<T>): Promise<T>;
  phaseRetry: PhaseRetry;
  clock: () => Date;
}

const conversationId = positional({
  type: uuid("conversation-id"),
  displayName: "conversation-id",
  description: "The conversation's id.",
});

export function turnCli(
  io: CliIo,
  loadDeps: LoadDeps<TurnCliDeps>,
  loadControlDeps: LoadDeps<TurnControlCliDeps>,
) {
  return subcommands({
    name: "turn",
    description: "Act on a conversation's turn.",
    cmds: {
      wake: command({
        name: "wake",
        description:
          "Wake a conversation whose pending messages nothing answers; a running `cogmo serve` publishes the wake.",
        args: { conversationId },
        handler: async (args) => wake(args, await loadDeps(), io),
      }),
      resume: command({
        name: "resume",
        description: "Retry the conversation's paused turn now.",
        args: { conversationId },
        handler: async (args) => control("resume", args, loadDeps, loadControlDeps, io),
      }),
      abandon: command({
        name: "abandon",
        description: "Fail the conversation's held turn, paused or running; asks no confirmation.",
        args: { conversationId },
        handler: async (args) => control("abandon", args, loadDeps, loadControlDeps, io),
      }),
    },
  });
}

async function wake(
  args: { conversationId: string },
  deps: TurnCliDeps,
  io: CliIo,
): Promise<number> {
  // One id per invocation, minted before the first attempt and reused by the
  // transaction's retries.
  const wakeId = randomUUID();
  const recorded = await recordOperatorWake(
    { runInTx: deps.runInTx, agentStore: deps.agentStore, owedEvents: deps.owedEventStore },
    { conversationId: args.conversationId, wakeId },
  );
  if (recorded.isErr()) {
    return match(recorded.error)
      .with({ kind: "conversation_not_found" }, () => {
        io.err(`No conversation ${args.conversationId}.`);
        return 1;
      })
      .exhaustive();
  }
  return match(recorded.value)
    .with({ kind: "recorded" }, ({ eventId, pendingCount }) => {
      io.out(
        `Recorded wake ${eventId} for conversation ${args.conversationId} (${pendingCount} pending); a running \`cogmo serve\` publishes it.`,
      );
      return 0;
    })
    .with({ kind: "nothing_pending" }, () => {
      io.out(`Conversation ${args.conversationId} has no pending message; nothing recorded.`);
      return 0;
    })
    .exhaustive();
}

/** The conversation's held turn as one transaction reads it. */
type HeldTurn = { kind: "no_conversation" } | { kind: "no_turn" } | { kind: "held"; turn: Turn };

/**
 * Send `turnControl` to the conversation's held turn and print one line of
 * ids and kinds: 0 for an answer (`resumed`, `abandoned`, `superseded`), 1
 * for no conversation, no turn, a `resume` of a turn that isn't paused, a
 * rejection, `not_running`, or `unreachable`.
 */
async function control(
  action: "resume" | "abandon",
  args: { conversationId: string },
  loadDeps: LoadDeps<TurnCliDeps>,
  loadControlDeps: LoadDeps<TurnControlCliDeps>,
  io: CliIo,
): Promise<number> {
  // One deadline per invocation, from its start, before any read.
  const controlDeps = await loadControlDeps();
  const deadline = new Date(controlDeps.clock().getTime() + TURN_CONTROL_DEADLINES.cliMs);
  const deps = await loadDeps();
  const held = await deps.runInTx(async (tx): Promise<HeldTurn> => {
    const conversation = await deps.agentStore.getConversation(tx, args.conversationId);
    if (conversation === undefined) return { kind: "no_conversation" };
    const turn = await deps.agentStore.findHeldTurn(tx, args.conversationId);
    return turn === undefined ? { kind: "no_turn" } : { kind: "held", turn };
  });
  return match(held)
    .with({ kind: "no_conversation" }, async () => {
      io.err(`No conversation ${args.conversationId}.`);
      return 1;
    })
    .with({ kind: "no_turn" }, async () => {
      io.err(`Conversation ${args.conversationId}: no_turn.`);
      return 1;
    })
    .with({ kind: "held" }, ({ turn }) =>
      controlHeld(action, turn, { conversationId: args.conversationId, deadline }, controlDeps, io),
    )
    .exhaustive();
}

async function controlHeld(
  action: "resume" | "abandon",
  turn: Turn,
  at: { conversationId: string; deadline: Date },
  controlDeps: TurnControlCliDeps,
  io: CliIo,
): Promise<number> {
  const { conversationId, deadline } = at;
  const request = requestFor(action, turn);
  const subject = `Turn ${turn.id} of conversation ${conversationId}`;
  if (request === null) {
    io.err(`${subject}: not_paused (${turn.status}).`);
    return 1;
  }
  // One update id per invocation, minted before the first send and reused
  // by every retry.
  const updateId = randomUUID();
  const sent = await controlDeps.withTurnControl((turnControl) =>
    sendTurnControl(
      {
        turnControl,
        phaseRetry: controlDeps.phaseRetry,
        now: () => controlDeps.clock().getTime(),
      },
      { executionKey: turn.executionKey, updateId, request, deadline },
    ),
  );
  return sent.match(
    (value) => report(value, subject, io),
    (error) => reportUnreachable(error, subject, io),
  );
}

/** `resume` names the paused generation, so only a paused turn takes one: null otherwise. */
function requestFor(action: "resume" | "abandon", turn: Turn): TurnControlRequest | null {
  return match(action)
    .returnType<TurnControlRequest | null>()
    .with("abandon", () => ({ action: "abandon" }))
    .with("resume", () =>
      match(turn)
        .returnType<TurnControlRequest | null>()
        .with({ status: "paused" }, ({ pauses }) => ({ action: "resume_now", generation: pauses }))
        .with({ status: "open" }, { status: "completed" }, { status: "failed" }, () => null)
        .exhaustive(),
    )
    .exhaustive();
}

function reportUnreachable(error: TurnControlUnreachable, subject: string, io: CliIo): number {
  return match(error)
    .with({ kind: "unreachable" }, () => {
      io.err(
        `${subject}: unreachable; no answer from Temporal within ${TURN_CONTROL_DEADLINES.cliMs / 1_000} s.`,
      );
      return 1;
    })
    .exhaustive();
}

function report(sent: TurnControlSent, subject: string, io: CliIo): number {
  return match(sent)
    .with({ kind: "answered" }, ({ answer }) => {
      const line = match(answer)
        .with({ kind: "resumed" }, () => "resumed")
        .with({ kind: "abandoned" }, () => "abandoned")
        .with({ kind: "superseded" }, ({ by }) => `superseded by ${by}`)
        .exhaustive();
      io.out(`${subject}: ${line}.`);
      return 0;
    })
    .with({ kind: "rejected" }, ({ reason }) => {
      io.err(`${subject}: rejected (${reason}).`);
      return 1;
    })
    .with({ kind: "not_running" }, () => {
      io.err(`${subject}: not_running; its workflow is closed or unknown.`);
      return 1;
    })
    .exhaustive();
}
