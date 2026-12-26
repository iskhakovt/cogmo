/**
 * Cron expression validation + next-run computation for `scheduled_tasks`.
 *
 * Backed by croner — zero-dep, IANA-tz-aware via `Intl.DateTimeFormat`.
 * DST behaviour (verified empirically and pinned in `cron.test.ts`):
 *
 *   - **Spring forward**: when a cron targets a local time that doesn't
 *     exist on the DST-start day, croner fires at the first valid
 *     instant after the gap rather than skipping the day. "Every day at
 *     01:00 local" fires once that day at 02:00 BST (= 01:00 UTC), and
 *     02:30 in Sydney's 02:00 → 03:00 gap fires at 03:00, then normal
 *     cadence resumes. Preserves "fires daily" semantics.
 *   - **Fall back**: when a cron targets a local hour that occurs twice
 *     on the DST-end day, croner fires once at the FIRST occurrence and
 *     skips the second. "Every day at 01:00 local" fires at 01:00 BST,
 *     not again at 01:00 GMT the same day.
 *
 * We restrict to standard 5-field cron (minute granularity). Croner
 * accepts 6-field with seconds by default, which would let the agent
 * schedule sub-minute fires; reject those upfront so the contract is
 * "minutes are the smallest unit" regardless of expression.
 *
 * See design/scheduling.md → Agent Self-Scheduling.
 */

import { Cron } from "croner";
import { err, ok, type Result } from "neverthrow";

/**
 * Smallest interval between consecutive fires. 5-field cron can't express
 * anything tighter (minute granularity), so this is defense-in-depth
 * against future expression formats and a guard against pathological
 * croner outputs.
 */
export const MIN_CRON_INTERVAL_SECONDS = 60;

/**
 * Structured cron-validation failure. Returned from `validateCron` as the
 * error branch of a `Result` so callers (especially LLM tool handlers)
 * can render a useful message and let the model self-correct.
 *
 * `kind` discriminates the case; sibling fields carry the specifics the
 * LLM needs to fix its input.
 */
export type CronValidationError =
  | { kind: "malformed"; message: string }
  | { kind: "unsupported_field_count"; got: number; expected: 5 }
  | { kind: "invalid_timezone"; timezone: string }
  | { kind: "interval_too_short"; periodSeconds: number; minSeconds: number }
  | { kind: "no_next_occurrence" };

/**
 * Validate a 5-field cron expression in an IANA timezone. Returns
 * `ok(void)` on success or a structured error.
 *
 * Steps (in order, so the first failure picked is the most informative):
 *   1. Field count must be exactly 5.
 *   2. Timezone must be accepted by `Intl.DateTimeFormat`.
 *   3. Expression must parse under croner.
 *   4. Period between the next two fires must be >= `MIN_CRON_INTERVAL_SECONDS`.
 */
export function validateCron(
  expression: string,
  timezone: string,
): Result<void, CronValidationError> {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    return err({ kind: "unsupported_field_count", got: fields.length, expected: 5 });
  }

  if (!isValidTimezone(timezone)) {
    return err({ kind: "invalid_timezone", timezone });
  }

  let cron: Cron;
  try {
    // `paused: true` keeps croner from scheduling internally — we only
    // want to compute next-run, not register a callback.
    cron = new Cron(expression, { timezone, paused: true });
  } catch (e) {
    return err({ kind: "malformed", message: e instanceof Error ? e.message : String(e) });
  }

  const first = cron.nextRun();
  if (!first) {
    return err({ kind: "no_next_occurrence" });
  }
  const second = cron.nextRun(first);
  if (second) {
    const periodSeconds = (second.getTime() - first.getTime()) / 1000;
    if (periodSeconds < MIN_CRON_INTERVAL_SECONDS) {
      return err({
        kind: "interval_too_short",
        periodSeconds,
        minSeconds: MIN_CRON_INTERVAL_SECONDS,
      });
    }
  }

  return ok(undefined);
}

/** A stored schedule croner refuses: its expression or its timezone does not parse. */
export interface CronUnparseable {
  kind: "unparseable";
  message: string;
}

/**
 * The next occurrence of a cron expression in an IANA timezone, strictly
 * after `after`: `null` when it has none, an error when the expression or
 * the timezone does not parse. Checks no field count or interval; a stored
 * row was validated by `validateCron` when it was written.
 */
export function nextOccurrence(
  expression: string,
  timezone: string,
  after: Date,
): Result<Date | null, CronUnparseable> {
  return parsed(expression, timezone).map((cron) => cron.nextRun(after));
}

/**
 * The latest occurrence at or before `at`: `null` when it has none, an error
 * when the expression or the timezone does not parse. croner's reference is
 * exclusive, so it is asked from `at` + 1 ms.
 */
export function latestRun(
  expression: string,
  timezone: string,
  at: Date,
): Result<Date | null, CronUnparseable> {
  return parsed(expression, timezone).map(
    (cron) => cron.previousRuns(1, new Date(at.getTime() + 1))[0] ?? null,
  );
}

/**
 * How many occurrences fall in `[from, before)`, counting no further than
 * `cap`: forward enumeration, so a count matches the slots `nextOccurrence`
 * would have yielded one by one.
 */
export function countRuns(
  expression: string,
  timezone: string,
  range: { from: Date; before: Date; cap: number },
): Result<number, CronUnparseable> {
  return parsed(expression, timezone).map((cron) => {
    let count = 0;
    let run = cron.nextRun(new Date(range.from.getTime() - 1));
    while (run !== null && run.getTime() < range.before.getTime() && count < range.cap) {
      count += 1;
      run = cron.nextRun(run);
    }
    return count;
  });
}

/** The highest value of each of the five fields; a weekday's 7 is Sunday. */
const FIELD_MAX = [59, 23, 31, 12, 7] as const;

/**
 * Ends a stepped range at its field's maximum: `9-24/2` hours reads as
 * `9-23/2`, the same hours. croner refuses such an end, but a stored schedule
 * may hold one, and a schedule that ran must keep running. `validateCron`
 * leaves it to croner, so a new schedule is refused with the value to fix.
 */
function endStepsInRange(expression: string): string {
  return expression
    .trim()
    .split(/\s+/)
    .map((field, i) => {
      const max = FIELD_MAX[i];
      if (max === undefined) return field;
      return field.replace(
        /(?<![\w-])(\d+)-(\d+)(?=\/\d+(?:,|$))/g,
        (_range, from: string, to: string) => `${from}-${Math.min(Number(to), max)}`,
      );
    })
    .join(" ");
}

/** A croner instance, or the parse error the expression or the timezone raises. */
function parsed(expression: string, timezone: string): Result<Cron, CronUnparseable> {
  try {
    const cron = new Cron(endStepsInRange(expression), { timezone, paused: true });
    // croner throws on a pattern it can't parse at construction, and on an
    // unknown timezone at the first date it converts.
    cron.nextRun(new Date(0));
    return ok(cron);
  } catch (e) {
    return err({ kind: "unparseable", message: e instanceof Error ? e.message : String(e) });
  }
}

/**
 * {@link nextOccurrence} for a schedule validated in this call path: throws
 * when it does not parse or has no occurrence after `after`, both bugs there.
 */
export function computeNextRun(expression: string, timezone: string, after: Date): Date {
  const next = nextOccurrence(expression, timezone, after);
  if (next.isErr()) throw new Error(`cron expression "${expression}": ${next.error.message}`);
  if (next.value === null) {
    throw new Error(
      `cron expression "${expression}" (${timezone}) has no occurrence after ${after.toISOString()}`,
    );
  }
  return next.value;
}

/**
 * True if `timezone` is accepted by the runtime's `Intl.DateTimeFormat`
 * (IANA names like `Europe/London`, legacy abbreviations like `EST`,
 * offset strings like `+01:00` — whatever Intl accepts). Exported so
 * non-cron paths (one-off scheduling, wizard tz pre-check) can reuse
 * the same gate without re-parsing a cron expression.
 */
export function isValidTimezone(timezone: string): boolean {
  try {
    // Constructing a formatter with an unknown TZ throws `RangeError:
    // Invalid time zone specified`. This is the cheapest way to validate
    // IANA tz names against the runtime's tzdata.
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}
