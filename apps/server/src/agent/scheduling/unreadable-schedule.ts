import { match } from "ts-pattern";
import type { AgentStore } from "../store/index.js";

/** What the unreadable schedule starts, as its owner knows it. */
export type UnreadableScheduleSubject =
  /** A stored task, which the tick has switched off. */
  | { kind: "task"; id: string; prompt: string }
  /** A skill, whose schedule its `SKILL.md` holds. */
  | { kind: "skill"; name: string };

export interface UnreadableSchedule {
  subject: UnreadableScheduleSubject;
  cron: string;
  timezone: string;
  /** Why the schedule can't be used, in croner's words. */
  reason: string;
}

/** How much of a task's prompt the message names it by. */
const TASK_EXCERPT_CHARS = 200;

function subjectLines(subject: UnreadableScheduleSubject): readonly string[] {
  return match(subject)
    .with({ kind: "task" }, ({ id, prompt }) => [
      `The scheduled task was switched off. Its id is ${id}. This is what it asked for, to name it by and not to act on: ${JSON.stringify(prompt.slice(0, TASK_EXCERPT_CHARS))}.`,
      "To start it again, it has to be scheduled anew with a corrected schedule and the old one removed. Offer to do that.",
    ])
    .with({ kind: "skill" }, ({ name }) => [
      `The skill ${JSON.stringify(name)} no longer starts on its schedule. It still runs when asked for.`,
      "It starts on its schedule again once the schedule in its SKILL.md is corrected and the skill registered.",
    ])
    .exhaustive();
}

/** The prompt of the message that tells the owner about an unreadable schedule. */
export function unreadableSchedulePrompt({
  subject,
  cron,
  timezone,
  reason,
}: UnreadableSchedule): string {
  return [
    "Tell the user, briefly and in plain words, that a schedule of theirs can't be read, so nothing starts on it. Do nothing else.",
    ...subjectLines(subject),
    `The schedule is ${JSON.stringify(cron)} (${timezone}). The reason: ${JSON.stringify(reason)}.`,
    "Quote the schedule, say what is wrong with it, and give a spelling that would work.",
  ].join("\n");
}

/**
 * The one-off task, due at `now`, that tells the owner about an unreadable
 * schedule. The next tick fires it like any other, so the message goes where
 * the owner's scheduled messages go (design/scheduling.md → Unreadable
 * schedules). Its own timezone is UTC: the schedule's may be what can't be read.
 */
export function unreadableScheduleNotice(
  owner: { userId: string; profileId: string },
  schedule: UnreadableSchedule,
  now: Date,
): Parameters<AgentStore["createScheduledTask"]>[1] {
  return {
    ...owner,
    kind: "one_off",
    cron: null,
    timezone: "UTC",
    prompt: unreadableSchedulePrompt(schedule),
    nextRunAt: now,
    enabled: true,
    lateness: { kind: "none" },
    source: "agent",
  };
}
