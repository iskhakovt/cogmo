/**
 * `cogmo observer backlog` — the conversations with turns the Observer hasn't
 * read, and the catch-up that reads them. See design/observation.md →
 * Follow-ups → Catch-up.
 */

import { command, flag, subcommands } from "cmd-ts";
import * as R from "remeda";
import {
  type BacklogConversation,
  type CatchUpDeps,
  catchUpEvents,
  planCatchUp,
} from "../agent/evolution/catch-up-backlog.js";
import type { DefinedEvent } from "../temporal/event-publisher.js";
import type { CliIo, LoadDeps } from "./run.js";

export interface ObserverCliDeps extends CatchUpDeps {
  /** Names this command's events: one id per invocation. */
  requestId: string;
  publish: (events: DefinedEvent[]) => Promise<void>;
}

const send = flag({
  long: "send",
  description: "Have a running `cogmo serve` read them, as far as the daily budget goes.",
});

export function observerCli(io: CliIo, loadDeps: LoadDeps<ObserverCliDeps>) {
  return subcommands({
    name: "observer",
    description: "Inspect what the Observer has left to read.",
    cmds: {
      backlog: command({
        name: "backlog",
        description:
          "List the conversations with unread turns. Changes nothing without --send. A private profile's conversations are never read, so they are left out.",
        args: { send },
        handler: async (args) => backlog(args, await loadDeps(), io),
      }),
    },
  });
}

async function backlog(args: { send: boolean }, deps: ObserverCliDeps, io: CliIo): Promise<number> {
  const conversations = await planCatchUp(deps);
  if (conversations.length === 0) {
    io.out("No conversation has unread turns.");
    return 0;
  }
  io.out("conversation\tfor corrections\tfor memories");
  for (const c of conversations) {
    io.out([c.conversationId, c.corrections, c.memories].join("\t"));
  }
  io.out(
    `${conversations.length} conversation(s) with unread turns: ${modelCalls(conversations)}.`,
  );

  const [admitted, waiting] = R.partition(conversations, (c) => c.admitted);
  if (!args.send) {
    io.out(
      admitted.length === 0
        ? "The daily budget is spent: run this again later."
        : `Pass --send to read ${admitted.length} of them now, which the daily budget has room for.`,
    );
    return 0;
  }
  if (admitted.length > 0) await deps.publish(catchUpEvents(conversations, deps.requestId));
  io.out(`Sent ${admitted.length} conversation(s) to the Observer: ${modelCalls(admitted)}.`);
  if (waiting.length > 0) {
    io.out(`${waiting.length} conversation(s) are past the daily budget: run this again in a day.`);
  }
  return 0;
}

/** One call per unread turn and phase. */
function modelCalls(conversations: ReadonlyArray<BacklogConversation>): string {
  return `about ${R.sumBy(conversations, (c) => c.corrections + c.memories)} model call(s)`;
}
