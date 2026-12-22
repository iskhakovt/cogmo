import type { SkillManifest } from "./types.js";

/**
 * Wall clock a task gets when its manifest declares no
 * `resources.wall_clock_s`. The tiers differ because a container pays a
 * startup cost a WASM worker does not.
 *
 * Both the runtime that enforces the budget and anything sizing itself
 * underneath that budget have to read the same number for a given tier, so
 * the pair lives in one place on the TypeScript side — a second copy is how
 * one of them ends up reasoning about the wrong ceiling.
 *
 * `supervisor.py` keeps its own `DEFAULT_WALL_CLOCK_S = 60` because it runs
 * in the container with no access to this module. That copy is only reachable
 * when `task_invoke` carries no `wallClockS`, which the host always sends
 * (`wallClockSOf`); keep the two in step by hand.
 */
export const DEFAULT_WALL_CLOCK_S: Readonly<Record<SkillManifest["tier"], number>> = {
  wasm: 30,
  container: 60,
};

/** The wall clock a run of `tier` gets: its manifest's, or the tier's default. */
export function wallClockSOf(
  tier: SkillManifest["tier"],
  resources: SkillManifest["resources"] | undefined,
): number {
  return resources?.wall_clock_s ?? DEFAULT_WALL_CLOCK_S[tier];
}

/**
 * A signal that aborts with a `TimeoutError` after `ms`. Same contract as
 * `AbortSignal.timeout`, which runs on Node's internal timers where fake
 * timers can't reach it; this one is scheduled with `setTimeout`. Unref'd,
 * so a pending deadline never holds the process open.
 */
export function timeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(
    () => controller.abort(new DOMException(`timed out after ${ms}ms`, "TimeoutError")),
    ms,
  ).unref();
  return controller.signal;
}

/**
 * How long a run may sit at `started`: past the 60 s worker init and the
 * populate's 180 s (whose own class allows 10 min), and a bound on the
 * pool's queue, which nothing else bounds beyond `max`. The sweeper ends a run past it, and a
 * `populate` credential is refused past it.
 */
export const STARTED_RUN_BOUND_MS = 15 * 60 * 1000;
