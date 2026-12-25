/**
 * `cogmo coding <command>` — the owner's actions on coding tasks. See
 * design/coding-delegation.md → Task lifecycle.
 */

import { stripVTControlCharacters } from "node:util";
import { command, positional, subcommands } from "cmd-ts";
import { match } from "ts-pattern";
import {
  type CancelCodingTaskDeps,
  type CancelCodingTaskError,
  cancelCodingTask,
} from "../agent/coding/cancel-coding-task.js";
import type { CodingTaskListing } from "../agent/coding/store/index.js";
import { uuid } from "./args.js";
import type { CliIo, LoadDeps } from "./run.js";

export type CodingCliDeps = CancelCodingTaskDeps;

export function codingCli(io: CliIo, loadDeps: LoadDeps<CodingCliDeps>) {
  return subcommands({
    name: "coding",
    description: "Act on coding tasks.",
    cmds: {
      cancel: command({
        name: "cancel",
        description:
          "Cancel a task that has not ended, freeing its repo's slot. A run working on it stops at its next status change.",
        args: {
          taskId: positional({
            type: uuid("task-id"),
            displayName: "task-id",
            description: "The task's id.",
          }),
        },
        handler: async (args) => cancel(args, await loadDeps(), io),
      }),
      list: command({
        name: "list",
        description: "Show every task, newest first, with the full id `cancel` takes.",
        args: {},
        handler: async () => list(await loadDeps(), io),
      }),
    },
  });
}

async function cancel(args: { taskId: string }, deps: CodingCliDeps, io: CliIo): Promise<number> {
  const { taskId } = args;
  const cancelled = await cancelCodingTask(deps, { taskId, reason: "user_cancelled" });
  if (cancelled.isErr()) {
    io.err(describeCancelError(cancelled.error, taskId));
    return 1;
  }
  io.out(`Cancelled coding task ${taskId}.`);
  return 0;
}

function describeCancelError(e: CancelCodingTaskError, taskId: string): string {
  return match(e)
    .with(
      { kind: "already_terminal" },
      ({ status }) => `Coding task ${taskId} has already ended: ${status}.`,
    )
    .with({ kind: "not_found" }, () => `No coding task ${taskId}.`)
    .exhaustive();
}

/** How much of a task's goal `list` shows. */
const GOAL_EXCERPT_CHARS = 60;

async function list(deps: CodingCliDeps, io: CliIo): Promise<number> {
  const rows = await deps.runInTx((tx) => deps.codingStore.listTasks(tx));
  if (rows.length === 0) {
    io.out("No coding tasks.");
    return 0;
  }
  const now = new Date();
  io.out("id\tstatus\trepo\tcreated\tgoal");
  for (const row of rows) {
    io.out(
      [
        row.id,
        statusCell(row, now),
        row.repoName,
        row.createdAt.toISOString(),
        goalExcerpt(row.goal),
      ].join("\t"),
    );
  }
  return 0;
}

/** The status, and when a run waiting for its install's downloads tries again. */
function statusCell(
  { status, installRetryAt }: Pick<CodingTaskListing, "status" | "installRetryAt">,
  now: Date,
): string {
  const waiting = status === "verifying" && installRetryAt !== null && installRetryAt > now;
  return waiting ? `${status} (install retried at ${installRetryAt.toISOString()})` : status;
}

/**
 * The goal on one line: the escape sequences `stripVTControlCharacters`
 * recognizes are dropped, and runs of whitespace and any control characters
 * left, ESC included, collapse to a space, so no control character reaches the
 * terminal. The printable body of an unrecognized sequence (a DCS string's
 * `$qm`) stays as text. Cut by code point, so an astral character is never
 * split.
 */
function goalExcerpt(goal: string): string {
  const flat = [
    ...stripVTControlCharacters(goal)
      .replace(/[\s\p{Cc}]+/gu, " ")
      .trim(),
  ];
  return flat.length <= GOAL_EXCERPT_CHARS
    ? flat.join("")
    : `${flat.slice(0, GOAL_EXCERPT_CHARS - 1).join("")}…`;
}
