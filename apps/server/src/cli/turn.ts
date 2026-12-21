/**
 * `cogmo turn <command>` — the operator's actions on a conversation's turn.
 * See design/turn-workflow.md → Stranded work and the reconciler.
 */

import { randomUUID } from "node:crypto";
import { command, positional, subcommands } from "cmd-ts";
import { match } from "ts-pattern";
import {
  type RecordOperatorWakeDeps,
  recordOperatorWake,
} from "../agent/turn/record-operator-wake.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import { uuid } from "./args.js";
import type { CliIo, LoadDeps } from "./run.js";

export interface TurnCliDeps {
  runInTx: RecordOperatorWakeDeps["runInTx"];
  agentStore: RecordOperatorWakeDeps["agentStore"];
  owedEventStore: Pick<OwedEventStore, "record">;
}

const conversationId = positional({
  type: uuid("conversation-id"),
  displayName: "conversation-id",
  description: "The conversation's id.",
});

export function turnCli(io: CliIo, loadDeps: LoadDeps<TurnCliDeps>) {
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
