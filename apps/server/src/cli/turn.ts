/**
 * `cogmo turn <command>` — the operator's actions on a conversation's turn.
 * See design/turn-workflow.md → Stranded work and the reconciler, and
 * Controls for `resume` and `abandon`.
 */

import { randomUUID } from "node:crypto";
import { command, positional, subcommands } from "cmd-ts";
import { ok, type Result } from "neverthrow";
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
  type Deadline,
  type DeadlineTimer,
  errorName,
  type PhaseRetry,
  sendTurnControl,
  TURN_CONTROL_DEADLINES,
  type TurnControlPort,
  type TurnControlSent,
  withinDeadline,
} from "../agent/turn/send-turn-control.js";
import { logger } from "../logger.js";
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
  /** Starts the invocation's deadline. */
  timer: DeadlineTimer;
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

/** What an invocation found and, for a held turn it could control, what the send returned. */
type ControlOutcome =
  | { kind: "no_conversation" }
  | { kind: "no_turn" }
  | { kind: "not_paused"; turn: Turn }
  | { kind: "sent"; turn: Turn; sent: TurnControlSent };

/**
 * Send `turnControl` to the conversation's held turn and print one line of
 * ids and kinds: 0 for an answer (`resumed`, `abandoned`, `superseded`), 1
 * for no conversation, no turn, a `resume` of a turn that isn't paused, a
 * rejection, `not_running`, or `unreachable`. One deadline, started once
 * the dependencies have loaded, bounds the held turn's read and the send
 * alike, and the line prints only once the outcome is in.
 */
async function control(
  action: "resume" | "abandon",
  args: { conversationId: string },
  loadDeps: LoadDeps<TurnCliDeps>,
  loadControlDeps: LoadDeps<TurnControlCliDeps>,
  io: CliIo,
): Promise<number> {
  const controlDeps = await loadControlDeps();
  // Bootstrap writes (migrations, the skills repository), so it runs to its
  // end before the deadline starts.
  const deps = await loadDeps();
  const deadline = controlDeps.timer.start(TURN_CONTROL_DEADLINES.cliMs);
  const outcome = await withinDeadline(
    deadline,
    () => controlOnce(action, args.conversationId, deadline, deps, controlDeps),
    (error) =>
      logger.warn(
        { conversationId: args.conversationId, errorName: errorName(error) },
        "turn control failed after its deadline",
      ),
  );
  return outcome.match(
    (value) => report(value, args.conversationId, io),
    (error) => reportUnreachable(error, args.conversationId, io),
  );
}

async function controlOnce(
  action: "resume" | "abandon",
  conversationId: string,
  deadline: Deadline,
  deps: TurnCliDeps,
  controlDeps: TurnControlCliDeps,
): Promise<Result<ControlOutcome, TurnControlUnreachable>> {
  const held = await deps.runInTx(async (tx): Promise<HeldTurn> => {
    const conversation = await deps.agentStore.getConversation(tx, conversationId);
    if (conversation === undefined) return { kind: "no_conversation" };
    const turn = await deps.agentStore.findHeldTurn(tx, conversationId);
    return turn === undefined ? { kind: "no_turn" } : { kind: "held", turn };
  });
  return match(held)
    .returnType<Promise<Result<ControlOutcome, TurnControlUnreachable>>>()
    .with({ kind: "no_conversation" }, { kind: "no_turn" }, async (found) => ok(found))
    .with({ kind: "held" }, ({ turn }) => controlHeld(action, turn, deadline, controlDeps))
    .exhaustive();
}

async function controlHeld(
  action: "resume" | "abandon",
  turn: Turn,
  deadline: Deadline,
  controlDeps: TurnControlCliDeps,
): Promise<Result<ControlOutcome, TurnControlUnreachable>> {
  const request = requestFor(action, turn);
  if (request === null) return ok({ kind: "not_paused", turn });
  // One update id per invocation, minted before the first send and reused
  // by every retry.
  const updateId = randomUUID();
  const sent = await controlDeps.withTurnControl((turnControl) =>
    sendTurnControl(
      { turnControl, phaseRetry: controlDeps.phaseRetry },
      { executionKey: turn.executionKey, updateId, request, deadline },
    ),
  );
  return sent.map((value) => ({ kind: "sent", turn, sent: value }));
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
        .with(
          { status: "open" },
          { status: "completed" },
          { status: "interrupted" },
          { status: "failed" },
          () => null,
        )
        .exhaustive(),
    )
    .exhaustive();
}

function reportUnreachable(
  error: TurnControlUnreachable,
  conversationId: string,
  io: CliIo,
): number {
  return match(error)
    .with({ kind: "unreachable" }, () => {
      io.err(
        `Conversation ${conversationId}: unreachable; no answer within ${TURN_CONTROL_DEADLINES.cliMs / 1_000} s.`,
      );
      return 1;
    })
    .exhaustive();
}

function report(outcome: ControlOutcome, conversationId: string, io: CliIo): number {
  const subject = (turn: Turn) => `Turn ${turn.id} of conversation ${conversationId}`;
  return match(outcome)
    .with({ kind: "no_conversation" }, () => {
      io.err(`No conversation ${conversationId}.`);
      return 1;
    })
    .with({ kind: "no_turn" }, () => {
      io.err(`Conversation ${conversationId}: no_turn.`);
      return 1;
    })
    .with({ kind: "not_paused" }, ({ turn }) => {
      io.err(`${subject(turn)}: not_paused (${turn.status}).`);
      return 1;
    })
    .with({ kind: "sent" }, ({ turn, sent }) => reportSent(sent, subject(turn), io))
    .exhaustive();
}

function reportSent(sent: TurnControlSent, subject: string, io: CliIo): number {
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
