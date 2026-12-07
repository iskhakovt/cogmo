/**
 * `cogmo events owed <command>` — the operator's view of owed events, and the
 * retry or discard of a refused one. See design/owed-events.md → States.
 */

import { command, positional, subcommands } from "cmd-ts";
import { match } from "ts-pattern";
import type { Transactor } from "../db/index.js";
import { OWED_RELAY_BOUNDS } from "../temporal/owed/relay.js";
import type { OperatorOutcome, OwedEventStore, RefusedRow } from "../temporal/store/index.js";
import { identifier } from "./args.js";
import type { CliIo, LoadDeps } from "./run.js";

export interface EventsCliDeps {
  runInTx: Transactor;
  owedEventStore: OwedEventStore;
}

const eventId = positional({
  type: identifier("event-id"),
  displayName: "event-id",
  description: "A refused event's id, as `list` prints it.",
});

export function eventsCli(io: CliIo, loadDeps: LoadDeps<EventsCliDeps>) {
  return subcommands({
    name: "events",
    description: "Inspect the events cogmo publishes.",
    cmds: {
      owed: subcommands({
        name: "owed",
        description: "Owed events: recorded with their effect, then published by `cogmo serve`.",
        cmds: {
          list: command({
            name: "list",
            description: "Show refused owed events and how far publishing is behind.",
            args: {},
            handler: async () => list(await loadDeps(), io),
          }),
          retry: command({
            name: "retry",
            description:
              "Return a refused event to pending, after deploying a fix; a running `cogmo serve` publishes it on a later relay pass.",
            args: { eventId },
            handler: async (args) => retry(args, await loadDeps(), io),
          }),
          discard: command({
            name: "discard",
            description: "Delete a refused event's row, unpublished.",
            args: { eventId },
            handler: async (args) => discard(args, await loadDeps(), io),
          }),
        },
      }),
    },
  });
}

async function list(deps: EventsCliDeps, io: CliIo): Promise<number> {
  const view = await deps.runInTx((tx) => deps.owedEventStore.inspect(tx));
  const now = new Date();
  const { count, oldestAt } = view.pending;
  io.out(
    oldestAt === null
      ? "Pending: none."
      : `Pending: ${count}, the oldest ${formatAge(now, oldestAt)} old.`,
  );
  if (view.refused.length === 0) {
    io.out("Refused: none.");
    return 0;
  }
  io.out(`Refused: ${view.refused.length}.`);
  io.out("id\tevent id\tname\treason\tissues\tage");
  for (const row of view.refused) io.out(refusedLine(row, now));
  return 0;
}

function refusedLine(row: RefusedRow, now: Date): string {
  return [
    row.id,
    row.eventId,
    row.name === null ? "-" : printable(row.name),
    row.reason,
    printable(row.issues),
    formatAge(now, row.createdAt),
  ].join("\t");
}

/** One terminal-safe field: control characters (C0, DEL, C1) become spaces, and whitespace runs collapse. */
function printable(value: string): string {
  return value.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ");
}

/** Whole seconds, minutes, hours or days since `since`, rounded down. */
function formatAge(now: Date, since: Date): string {
  const seconds = Math.max(0, Math.floor((now.getTime() - since.getTime()) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

async function retry(args: { eventId: string }, deps: EventsCliDeps, io: CliIo): Promise<number> {
  const outcome = await deps.runInTx((tx) => deps.owedEventStore.retry(tx, args.eventId));
  return report(outcome, args.eventId, io, () =>
    io.out(
      `Returned owed event ${args.eventId} to pending. A running \`cogmo serve\` publishes it on a later relay pass (the relay runs every ${OWED_RELAY_BOUNDS.periodMs / 1_000} s), or refuses it again if its build still refuses it.`,
    ),
  );
}

async function discard(args: { eventId: string }, deps: EventsCliDeps, io: CliIo): Promise<number> {
  const outcome = await deps.runInTx((tx) => deps.owedEventStore.discard(tx, args.eventId));
  return report(outcome, args.eventId, io, () =>
    io.out(`Deleted the refused row of owed event ${args.eventId}, unpublished.`),
  );
}

function report(
  outcome: OperatorOutcome,
  eventId: string,
  io: CliIo,
  transitioned: () => void,
): number {
  return match(outcome)
    .with({ kind: "transitioned" }, () => {
      transitioned();
      return 0;
    })
    .with({ kind: "stale" }, () => {
      io.err(`Owed event ${eventId} is pending, not refused: \`cogmo serve\` publishes it.`);
      return 1;
    })
    .with({ kind: "not_found" }, () => {
      io.err(`No owed event ${eventId}.`);
      return 1;
    })
    .exhaustive();
}
