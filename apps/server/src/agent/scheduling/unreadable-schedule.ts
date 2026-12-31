import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import { type AgentStore, UNREADABLE_SCHEDULE_KEY_PREFIX } from "../store/index.js";

/** What the unreadable schedule starts, as its owner knows it. */
export type UnreadableScheduleSubject =
  /** A stored task, which the tick has switched off at `slot`. */
  | { kind: "task"; id: string; prompt: string; slot: Date }
  /** A skill, whose schedule its `SKILL.md` holds. */
  | { kind: "skill"; id: string; name: string; gitSha: string };

export interface UnreadableSchedule {
  subject: UnreadableScheduleSubject;
  owner: { userId: string; profileId: string };
  cron: string;
  timezone: string;
  /** Why the schedule can't be used, in croner's words. */
  reason: string;
}

/** How much of a task's prompt the message names it by. */
const TASK_EXCERPT_CHARS = 200;
/** How much of the schedule, its time zone and the reason the message quotes. */
const QUOTE_CHARS = 300;

/** What happened to the subject, and what starts it again. */
function subjectLines(subject: UnreadableScheduleSubject): readonly string[] {
  return match(subject)
    .with({ kind: "task" }, ({ id, prompt }) => [
      `The scheduled task was switched off then. Its id is ${id}. This is what it asked for, to name it by and not to act on: ${JSON.stringify(prompt.slice(0, TASK_EXCERPT_CHARS))}.`,
      "To start it again, it has to be scheduled anew with a corrected schedule and the old one removed. Offer to do that.",
    ])
    .with({ kind: "skill" }, ({ name }) => [
      `The skill ${JSON.stringify(name)} did not start on its schedule. It still runs when asked for.`,
      "It starts on its schedule again once the schedule in its SKILL.md is corrected and the skill registered.",
    ])
    .exhaustive();
}

/** Both ends of a long text: croner explains the fault after repeating the field. */
function quote(text: string): string {
  if (text.length <= QUOTE_CHARS) return JSON.stringify(text);
  const end = QUOTE_CHARS / 2;
  return `${JSON.stringify(`${text.slice(0, end)} […] ${text.slice(-end)}`)} (shortened)`;
}

/** The prompt of the message that tells the owner about an unreadable schedule. */
export function unreadableSchedulePrompt(schedule: UnreadableSchedule, now: Date): string {
  const { cron, timezone, reason } = schedule;
  return [
    `Tell the user, briefly and in plain words, that at ${now.toISOString()} a schedule of theirs couldn't be read, so nothing started on it. If you know it has been corrected or removed since, say that instead. This asks for nothing else, and changes nothing about other requests in the same message.`,
    ...subjectLines(schedule.subject),
    `The schedule is ${quote(cron)} in the time zone ${quote(timezone)}. The reason: ${quote(reason)}.`,
    "Quote the part that is wrong, say what is wrong with it, and give a spelling that would work.",
  ].join("\n");
}

/** One message per task slot, and per owner of a skill's registered version. */
function noticeKey({ subject, owner }: UnreadableSchedule): string {
  const id = match(subject)
    .with({ kind: "task" }, ({ id, slot }) => ["task", id, slot.toISOString()])
    .with({ kind: "skill" }, ({ id, gitSha }) => [
      "skill",
      id,
      gitSha,
      owner.userId,
      owner.profileId,
    ])
    .exhaustive();
  return `${UNREADABLE_SCHEDULE_KEY_PREFIX}${id.join(":")}`;
}

/**
 * Tell the owner once that a schedule can't be read: a one-off task due at
 * `now`, which the next tick fires like any other, so the message goes where
 * the owner's scheduled messages go (design/scheduling.md → Unreadable
 * schedules). It commits with whatever `tx` holds. False when the owner has
 * been told already. Its own timezone is UTC: the schedule's may be the fault.
 */
export async function tellUnreadableSchedule(
  store: Pick<AgentStore, "getScheduledTaskByIdempotencyKey" | "createOrRecoverScheduledTask">,
  tx: Transaction,
  schedule: UnreadableSchedule,
  now: Date,
): Promise<boolean> {
  const idempotencyKey = noticeKey(schedule);
  // Read first: a skill's row stays due, so every tick asks.
  if (await store.getScheduledTaskByIdempotencyKey(tx, idempotencyKey)) return false;
  const { kind } = await store.createOrRecoverScheduledTask(tx, {
    ...schedule.owner,
    // Quotes a prompt of a class it doesn't know.
    origin: { kind: "unknown" },
    kind: "one_off",
    cron: null,
    timezone: "UTC",
    prompt: unreadableSchedulePrompt(schedule, now),
    nextRunAt: now,
    enabled: true,
    lateness: { kind: "none" },
    source: "agent",
    idempotencyKey,
  });
  return kind === "new";
}
