/**
 * `cogmo events owed <command>` — the operator's view of owed events, and the
 * retry or discard of a refused one. See design/owed-events.md → States.
 */

import { command, positional, subcommands } from "cmd-ts";
import { match } from "ts-pattern";
import type { Transactor } from "../db/index.js";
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
              "Return a refused event to pending, after deploying a fix; a running `cogmo serve` tries it again.",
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
    printable(row.eventId),
    row.name === null ? "-" : printable(row.name),
    row.reason,
    printable(row.issues),
    formatAge(now, row.createdAt),
  ].join("\t");
}

/**
 * One terminal-safe field: control characters (C0, DEL, C1) and format
 * characters (bidi overrides, zero-width) become spaces, and whitespace runs
 * collapse.
 */
function printable(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ");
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
  const shown = printable(args.eventId);
  return report(outcome, shown, io, () =>
    io.out(
      `Returned owed event ${shown} to pending. A running \`cogmo serve\` tries it again; \`cogmo events owed list\` shows it if it is refused again.`,
    ),
  );
}

async function discard(args: { eventId: string }, deps: EventsCliDeps, io: CliIo): Promise<number> {
  const outcome = await deps.runInTx((tx) => deps.owedEventStore.discard(tx, args.eventId));
  const shown = printable(args.eventId);
  return report(outcome, shown, io, () =>
    io.out(`Deleted the refused row of owed event ${shown}, unpublished.`),
  );
}

/** `shown` is the event id as `printable` renders it. */
function report(
  outcome: OperatorOutcome,
  shown: string,
  io: CliIo,
  transitioned: () => void,
): number {
  return match(outcome)
    .with({ kind: "transitioned" }, () => {
      transitioned();
      return 0;
    })
    .with({ kind: "stale" }, () => {
      io.err(`Owed event ${shown} is already pending and waits for the relay.`);
      return 1;
    })
    .with({ kind: "not_found" }, () => {
      io.err(`No owed event ${shown}.`);
      return 1;
    })
    .exhaustive();
}
