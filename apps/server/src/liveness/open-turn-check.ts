/**
 * The `turns:open` entry (design/liveness.md → Open turns): an owner that
 * ends with no report holds its conversation, and a `pending` row with no
 * wake coming waits for the next message. Reads the oldest open turn, the
 * oldest paused turn and the longest-waiting unwoken row under `CachedRead`'s
 * rules, all aged on the database's clock, and warns `wedged` or `stale` past
 * their thresholds, `retrying` while a turn is paused and neither holds, or
 * `stale` when no read has succeeded for longer than the read threshold.
 */

import type { TurnLiveness } from "../agent/store/index.js";
import { CachedRead } from "./cached-read.js";
import type { CheckReading, LivenessCheck } from "./check.js";

export interface OpenTurnCheckBounds {
  /** Age of the oldest open turn at which the entry warns `wedged`. */
  openAfterMs: number;
  /** Wait of the longest-waiting unwoken row at which the entry warns `stale`. */
  waitingAfterMs: number;
  /** How long without a successful read before the entry warns `stale`. */
  unreadAfterMs: number;
  /** Deadline on one read, a connection's acquisition included. */
  readDeadlineMs: number;
}

export const OPEN_TURN_CHECK_BOUNDS: OpenTurnCheckBounds = {
  openAfterMs: 30 * 60_000,
  waitingAfterMs: 15 * 60_000,
  unreadAfterMs: 5 * 60_000,
  readDeadlineMs: 10_000,
};

export interface OpenTurnCheckDeps {
  read: () => Promise<TurnLiveness>;
  /** Wall-clock now, for how long no read has succeeded. */
  wall: () => Date;
  bounds: OpenTurnCheckBounds;
}

const seconds = (ms: number) => Math.max(0, Math.floor(ms / 1000));

/** The entry's verdict over the last read, `readAt` when it succeeded (the check's start before the first). */
function openTurnReading(
  last: TurnLiveness | null,
  readAt: Date,
  wall: Date,
  bounds: OpenTurnCheckBounds,
): CheckReading {
  const unreadMs = wall.getTime() - readAt.getTime();
  if (unreadMs > bounds.unreadAfterMs) {
    return {
      status: "warn",
      reason: "stale",
      output: "stale: open turns could not be read for too long",
      observedValue: seconds(unreadMs),
      detail: null,
    };
  }
  if (last === null) return { status: "pass", observedValue: null };
  const { openTurn, pausedTurn, waiting } = last;
  if (openTurn !== null && openTurn.ageMs >= bounds.openAfterMs) {
    const age = seconds(openTurn.ageMs);
    return {
      status: "warn",
      reason: "wedged",
      output: "wedged: a turn has been open for too long",
      observedValue: age,
      detail: `conversation=${openTurn.conversationId} turn=${openTurn.turnId} age=${age}s`,
    };
  }
  if (waiting !== null && waiting.ageMs >= bounds.waitingAfterMs) {
    const age = seconds(waiting.ageMs);
    return {
      status: "warn",
      reason: "stale",
      output: "stale: a message has waited too long with no turn to answer it",
      observedValue: age,
      detail: `conversation=${waiting.conversationId} inbound=${waiting.inboundId} age=${age}s`,
    };
  }
  if (pausedTurn !== null) {
    const age = seconds(pausedTurn.ageMs);
    return {
      status: "warn",
      reason: "retrying",
      output: "retrying: a turn is paused, waiting for its model provider",
      observedValue: age,
      detail: `conversation=${pausedTurn.conversationId} turn=${pausedTurn.turnId} age=${age}s`,
    };
  }
  return {
    status: "pass",
    observedValue: seconds(Math.max(openTurn?.ageMs ?? 0, waiting?.ageMs ?? 0)),
  };
}

class OpenTurnCheck implements LivenessCheck {
  readonly check = "turns:open";
  readonly componentId = "turn-batching";
  readonly #deps: OpenTurnCheckDeps;
  readonly #last: CachedRead<TurnLiveness>;

  constructor(deps: OpenTurnCheckDeps) {
    this.#deps = deps;
    this.#last = new CachedRead({
      read: deps.read,
      deadlineMs: deps.bounds.readDeadlineMs,
      wall: deps.wall,
      subject: "open turns",
    });
  }

  evaluate(_now: number): CheckReading {
    this.#last.refresh();
    return openTurnReading(
      this.#last.value,
      this.#last.readAt,
      this.#deps.wall(),
      this.#deps.bounds,
    );
  }
}

/** The `turns:open` entry. */
export function openTurnCheck(deps: OpenTurnCheckDeps): LivenessCheck {
  return new OpenTurnCheck(deps);
}
