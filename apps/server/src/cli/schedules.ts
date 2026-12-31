/**
 * `cogmo schedules fires <command>` — the operator's view of the fires
 * of scheduled tasks and skills nothing claimed, and their retry or discard. See
 * design/scheduling.md → Fires → Unresolved fires.
 */

import { randomUUID } from "node:crypto";
import { command, positional, subcommands } from "cmd-ts";
import { match } from "ts-pattern";
import {
  type AdmissionVerdict,
  type AdmitScheduledFireDeps,
  admitScheduledFire,
} from "../agent/scheduling/admit-scheduled-fire.js";
import {
  type DiscardOutcome,
  discardScheduledFire,
} from "../agent/scheduling/discard-scheduled-fire.js";
import type { AgentStore, FireTarget, ScheduleFire, TargetedFire } from "../agent/store/index.js";
import { findPgErrorByCode } from "../db/pg-errors.js";
import { buildSkillCronFireRetry } from "../temporal/events.js";
import { uuid } from "./args.js";
import { formatAge } from "./format.js";
import type { CliIo, LoadDeps } from "./run.js";

export interface SchedulesCliDeps extends AdmitScheduledFireDeps {
  agentStore: AdmitScheduledFireDeps["agentStore"] &
    Pick<AgentStore, "inspectFires" | "getFire" | "skipFire">;
}

/** How far back `list` shows skipped fires. */
const SKIPPED_WINDOW_MS = 24 * 60 * 60_000;

const fireId = positional({
  type: uuid("fire-id"),
  displayName: "fire-id",
  description: "A fire's id, as `list` prints it.",
});

export function schedulesCli(io: CliIo, loadDeps: LoadDeps<SchedulesCliDeps>) {
  return subcommands({
    name: "schedules",
    description: "Inspect the schedules of tasks and skills.",
    cmds: {
      fires: subcommands({
        name: "fires",
        description: "Fires: one slot of one scheduled task or skill, started by `cogmo serve`.",
        cmds: {
          list: command({
            name: "list",
            description: "Show fires nothing claimed, and those skipped in the last 24 hours.",
            args: {},
            handler: async () => list(await loadDeps(), io),
          }),
          retry: command({
            name: "retry",
            description:
              "Start an owed fire now; a running `cogmo serve` publishes the turn or runs the skill.",
            args: { fireId },
            handler: async (args) => retry(args, await loadDeps(), io),
          }),
          discard: command({
            name: "discard",
            description: "Skip an owed fire, unrun.",
            args: { fireId },
            handler: async (args) => discard(args, await loadDeps(), io),
          }),
        },
      }),
    },
  });
}

async function list(deps: SchedulesCliDeps, io: CliIo): Promise<number> {
  const now = deps.clock();
  const view = await deps.runInTx((tx) =>
    deps.agentStore.inspectFires(tx, {
      skippedSince: new Date(now.getTime() - SKIPPED_WINDOW_MS),
    }),
  );
  if (view.owed.length === 0) {
    io.out("Owed: none.");
  } else {
    io.out(`Owed: ${view.owed.length}.`);
    io.out("id\tof\tslot\tage");
    for (const fire of view.owed) {
      io.out(
        [
          fire.id,
          targetLabel(fire.target),
          fire.scheduledFor.toISOString(),
          formatAge(now, fire.createdAt),
        ].join("\t"),
      );
    }
  }
  if (view.skipped.length === 0) {
    io.out("Skipped in the last 24 hours: none.");
    return 0;
  }
  io.out(`Skipped in the last 24 hours: ${view.skipped.length}.`);
  io.out("id\tof\tslot\treason\tskipped");
  for (const fire of view.skipped) {
    io.out(
      [
        fire.id,
        targetLabel(fire.target),
        fire.scheduledFor.toISOString(),
        fire.skipReason,
        `${formatAge(now, fire.resolvedAt)} ago`,
      ].join("\t"),
    );
  }
  return 0;
}

async function retry(args: { fireId: string }, deps: SchedulesCliDeps, io: CliIo): Promise<number> {
  const requestId = randomUUID();
  return contended(args.fireId, io, async () => {
    const fire = await deps.runInTx((tx) => deps.agentStore.getFire(tx, args.fireId));
    if (fire === undefined) return notFound(args.fireId, io);
    return match(fire.target)
      .with({ kind: "task" }, async ({ taskId }) => {
        const verdict = await admitScheduledFire(deps, {
          taskId,
          scheduledFor: fire.scheduledFor.toISOString(),
        });
        return reportAdmission(fire, verdict, io);
      })
      .with({ kind: "skill" }, (skill) => retrySkill(fire, skill, requestId, deps, io))
      .exhaustive();
  });
}

/** A skill runs in `cogmo serve` alone, so its fire is delivered again rather than claimed here. */
async function retrySkill(
  fire: TargetedFire,
  { skillId, gitSha }: Extract<FireTarget, { kind: "skill" }>,
  requestId: string,
  deps: SchedulesCliDeps,
  io: CliIo,
): Promise<number> {
  return match(fire)
    .with({ status: "owed" }, async ({ id, scheduledFor }) => {
      const event = buildSkillCronFireRetry(
        { skillId, gitSha, scheduledFor: scheduledFor.toISOString(), fireId: id },
        requestId,
      );
      await deps.runInTx((tx) => deps.owedEvents.record(tx, [event]));
      io.out(`Fire ${id} is owed again; a running \`cogmo serve\` runs the skill.`);
      return 0;
    })
    .with({ status: "dispatched" }, async ({ id }) => {
      io.out(`Fire ${id} was already dispatched; its result is on the skill's run.`);
      return 0;
    })
    .with({ status: "skipped" }, async ({ id, skipReason }) => {
      io.err(`Fire ${id} is skipped (${skipReason}), not run.`);
      return 1;
    })
    .exhaustive();
}

/** What a fire starts, as `list` prints it. */
function targetLabel(target: FireTarget): string {
  return match(target)
    .with({ kind: "task" }, ({ taskId }) => `task ${taskId}`)
    .with({ kind: "skill" }, ({ skillId }) => `skill ${skillId}`)
    .exhaustive();
}

function reportAdmission(fire: ScheduleFire, verdict: AdmissionVerdict, io: CliIo): number {
  return match(verdict)
    .with({ kind: "dispatched" }, ({ conversationId, inboundId }) => {
      io.out(
        `Fire ${fire.id} dispatched onto conversation ${conversationId} (inbound ${inboundId}); a running \`cogmo serve\` publishes its arrival.`,
      );
      return 0;
    })
    .with({ kind: "skipped" }, ({ reason }) => {
      io.err(`Fire ${fire.id} is skipped (${reason}), not run.`);
      return 1;
    })
    .with({ kind: "not_found" }, () => notFound(fire.id, io))
    .exhaustive();
}

async function discard(
  args: { fireId: string },
  deps: SchedulesCliDeps,
  io: CliIo,
): Promise<number> {
  return contended(args.fireId, io, async () => {
    const outcome = await discardScheduledFire(deps, { fireId: args.fireId });
    return reportDiscard(args.fireId, outcome, io);
  });
}

function reportDiscard(id: string, outcome: DiscardOutcome, io: CliIo): number {
  return match(outcome)
    .with({ kind: "discarded" }, () => {
      io.out(`Discarded fire ${id}, unrun.`);
      return 0;
    })
    .with({ kind: "dispatched" }, () => {
      io.err(`Fire ${id} was already dispatched; nothing was cancelled.`);
      return 1;
    })
    .with({ kind: "skipped" }, ({ reason }) => {
      io.err(`Fire ${id} was already skipped (${reason}).`);
      return 1;
    })
    .with({ kind: "not_found" }, () => notFound(id, io))
    .exhaustive();
}

function notFound(id: string, io: CliIo): number {
  io.err(`No fire ${id}.`);
  return 1;
}

/**
 * Run `work`, reporting a `40001` that outlasted the transactor's attempts as
 * `contended`: nothing was written, so repeating the command is safe.
 */
async function contended(id: string, io: CliIo, work: () => Promise<number>): Promise<number> {
  try {
    return await work();
  } catch (error) {
    if (findPgErrorByCode(error, ["40001"]) === null) throw error;
    io.err(`Fire ${id}: contended, nothing was written; run the command again.`);
    return 1;
  }
}
