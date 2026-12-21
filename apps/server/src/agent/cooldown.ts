/**
 * Auto-repair cooldown curve and predicates. See
 * `design/agent-resilience.md` → Cooldown curve.
 */

import type { CooldownCauseClass } from "../inngest/events.js";
import type { CooldownState } from "./store/schema.js";

/** Seconds. First cooldown after a fresh failure. */
export const COOLDOWN_BASE_SECONDS = 60;
/** Seconds. Upper bound regardless of consecutive-failure count. */
export const COOLDOWN_CAP_SECONDS = 3600;
/** Doubling factor per consecutive failure. */
export const COOLDOWN_MULTIPLIER = 2;

/**
 * Compute the cooldown blob to write for the next failure. Reads the
 * prior blob (if any), doubles its `cooldownSeconds` (capped at 1h), and
 * increments `consecutiveFailures`. A fresh failure (`prior === null`)
 * starts the curve at the base.
 */
export function nextCooldownState(prior: CooldownState | null, now: Date): CooldownState {
  if (prior === null) {
    return {
      lastErroredAt: now.toISOString(),
      cooldownSeconds: COOLDOWN_BASE_SECONDS,
      consecutiveFailures: 1,
    };
  }
  return {
    lastErroredAt: now.toISOString(),
    cooldownSeconds: Math.min(prior.cooldownSeconds * COOLDOWN_MULTIPLIER, COOLDOWN_CAP_SECONDS),
    consecutiveFailures: prior.consecutiveFailures + 1,
  };
}

/**
 * `true` when the conversation is in the Open state — an inbound should
 * skip `handle-message`'s main flow and get a terse in-cooldown reply.
 * Once the cooldown elapses (Half-open), the predicate returns `false`
 * and the next inbound runs as a normal probe turn.
 */
export function isInCooldown(state: CooldownState | null, now: Date): boolean {
  if (state === null) return false;
  return now.getTime() < cooldownEndsAt(state).getTime();
}

/** The lapse wake's caps, carried in its trigger: its check budget and shortest recheck wait. */
export const COOLDOWN_LAPSE_CAPS = { maxChecks: 5, minRecheckMs: 1_000 } as const;

/**
 * The `conversation/cooldown/entered` id of the write that armed a cooldown:
 * by the turn workflow's Fail write key, or by the failed Inngest run's id,
 * one write per run.
 */
export function cooldownEnteredEventId(key: string): string {
  return `cooldown-entered-${key}`;
}

/**
 * The `conversation/cooldown/lapse-armed` id of the write that armed an epoch,
 * by its key: one lapse wake per arming write.
 */
export function cooldownLapseArmedEventId(writeKey: string): string {
  return `cooldown-lapse-armed-${writeKey}`;
}

/** The id of the `inbound/ready` the lapse wake of an arming write emits. */
export function cooldownLapseWakeEventId(writeKey: string): string {
  return `cooldown-lapse-${writeKey}`;
}

/** Absolute time at which the cooldown window closes. */
export function cooldownEndsAt(state: CooldownState): Date {
  return new Date(Date.parse(state.lastErroredAt) + state.cooldownSeconds * 1000);
}

/**
 * Coarse human-readable estimate of remaining cooldown for the
 * in-cooldown reply. Rounds to seconds under a minute, minutes under
 * an hour, hours otherwise. Stale by the time the user reads it —
 * accepted by design (the doc treats this as an order-of-magnitude
 * hint, not a stopwatch).
 *
 * Returns `"a moment"` for any non-positive remainder so the surrounding
 * sentence stays grammatical when `now` slipped past `endsAt` between
 * the predicate check and the reply build.
 */
export function formatRemainingCooldown(state: CooldownState, now: Date): string {
  const remainingMs = cooldownEndsAt(state).getTime() - now.getTime();
  if (remainingMs <= 0) return "a moment";
  const seconds = Math.ceil(remainingMs / 1000);
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.ceil(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}

/**
 * The text the in-cooldown entry guard delivers when an inbound arrives
 * during the Open state. Hand-built, no LLM call.
 */
export function buildInCooldownReply(state: CooldownState, now: Date): string {
  return `I hit an error on the last message and I'm waiting before trying again. Try again in ${formatRemainingCooldown(state, now)}.`;
}

/**
 * Map the `conversation/errored.errorClass` field onto the
 * `causeClass` taxonomy. v1 mapping:
 *  - `"NonRetriableError"` → `"B"`
 *  - `"WorkerDeath"` (injected by `handle-message-reconcile`) → `"A"`
 *  - else → `"bug"` (residual bucket — covers retriable-class errors
 *    that exhausted Inngest retries AND history-invariant violations
 *    that don't have a typed Error class today).
 *
 * Refine when a typed `HistoryInvariantError` lands and/or when
 * retriable-class names need to map to `"A"` precisely.
 */
export function deriveCauseClass(errorClass: string): CooldownCauseClass {
  if (errorClass === "NonRetriableError") return "B";
  if (errorClass === "WorkerDeath") return "A";
  return "bug";
}

/**
 * Wall-clock seconds from a cooldown's `lastErroredAt` anchor to now.
 * Shared by every clear-site so the elapsed math can't drift between
 * `handle-message`'s success-path emit and the transport-side emits.
 *
 * `Math.max(0, ...)` guards against clock skew on hosts whose system
 * clock moved backward between the cooldown write and the clear (NTP
 * step, VM clock drift). Downstream consumers can assume the field is
 * non-negative even under adversarial timing.
 */
export function calculateElapsedCooldown(lastErroredAt: string): number {
  return Math.max(0, (Date.now() - Date.parse(lastErroredAt)) / 1000);
}
