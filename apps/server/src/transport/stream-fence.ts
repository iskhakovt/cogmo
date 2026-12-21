/**
 * The pure rules of a stream key's fence (design/turn-workflow.md → Streaming
 * and delivery → Stream key and fence). An attempt pushes model text for one
 * iteration under its lease, `10 × generation + attempt`. The lease fence lets
 * only the largest lease it has seen for an iteration push, and none once the
 * iteration is sealed. A ledger is what one handle was shown for an
 * iteration, which a take-back names.
 */

import { match, P } from "ts-pattern";
import type { StreamEvent } from "../llm/types.js";

/** What `consider` finds: the iteration's first lease, its current one, a larger one, or one the fence moved past. */
export type LeaseOpening =
  { kind: "first" } | { kind: "current" } | { kind: "took_over" } | { kind: "superseded" };

/** A seal by the iteration's lease, by a lease the fence moved past, or for an iteration no lease opened. */
export type SealOutcome =
  { kind: "sealed" } | { kind: "stale"; lease: number } | { kind: "not_opened" };

/** Each iteration's largest lease and its seal. */
export interface LeaseFence {
  /** What an attempt on `iteration` under `lease` would be, changing nothing. */
  consider(iteration: number, lease: number): LeaseOpening;
  /** The attempt has opened its streams: `lease` becomes the iteration's, unless superseded. */
  take(iteration: number, lease: number): void;
  /** `lease` is the iteration's lease and the iteration is unsealed: its pushes go out. */
  isCurrent(iteration: number, lease: number): boolean;
  /** The iteration's outcome is stored: nothing more goes out for it. Only its lease seals. */
  seal(iteration: number, lease: number): SealOutcome;
  /** Each sealed iteration and the lease that sealed it, in iteration order. */
  sealed(): ReadonlyArray<{ iteration: number; lease: number }>;
}

type IterationLease = { kind: "open"; lease: number } | { kind: "sealed"; lease: number };

export function createLeaseFence(): LeaseFence {
  const iterations = new Map<number, IterationLease>();
  function consider(iteration: number, lease: number): LeaseOpening {
    return match(iterations.get(iteration))
      .returnType<LeaseOpening>()
      .with(undefined, () => ({ kind: "first" }))
      .with({ kind: "sealed" }, () => ({ kind: "superseded" }))
      .with({ kind: "open" }, (open) => {
        if (lease < open.lease) return { kind: "superseded" };
        if (lease === open.lease) return { kind: "current" };
        return { kind: "took_over" };
      })
      .exhaustive();
  }
  return {
    consider,
    take(iteration, lease) {
      match(consider(iteration, lease))
        .with({ kind: "superseded" }, () => undefined)
        .with({ kind: "first" }, { kind: "current" }, { kind: "took_over" }, () => {
          iterations.set(iteration, { kind: "open", lease });
        })
        .exhaustive();
    },
    isCurrent(iteration, lease) {
      return match(iterations.get(iteration))
        .with(P.union(undefined, { kind: "sealed" }), () => false)
        .with({ kind: "open" }, (open) => open.lease === lease)
        .exhaustive();
    },
    seal(iteration, lease) {
      const held = iterations.get(iteration);
      if (held === undefined) return { kind: "not_opened" };
      if (held.lease !== lease) return { kind: "stale", lease: held.lease };
      iterations.set(iteration, { kind: "sealed", lease });
      return { kind: "sealed" };
    },
    sealed() {
      return [...iterations.entries()]
        .flatMap(([iteration, held]) =>
          match(held)
            .with({ kind: "sealed" }, ({ lease }) => [{ iteration, lease }])
            .with({ kind: "open" }, () => [])
            .exhaustive(),
        )
        .sort((a, b) => a.iteration - b.iteration);
    },
  };
}

/** What a handle was shown for an iteration: its text concatenated and its tool starts. */
export interface Ledger {
  readonly text: string;
  readonly toolUseIds: ReadonlyArray<string>;
}

export const EMPTY_LEDGER: Ledger = Object.freeze({ text: "", toolUseIds: Object.freeze([]) });

/** `ledger` once `event` was delivered. */
export function shown(ledger: Ledger, event: StreamEvent): Ledger {
  return match(event)
    .with({ type: "text_delta" }, ({ text }) => ({ ...ledger, text: ledger.text + text }))
    .with({ type: "tool_start" }, ({ id }) => ({
      ...ledger,
      toolUseIds: [...ledger.toolUseIds, id],
    }))
    .with({ type: P.union("thinking_delta", "tool_result", "status", "retract") }, () => ledger)
    .exhaustive();
}

export function joined(earlier: Ledger, later: Ledger): Ledger {
  return {
    text: earlier.text + later.text,
    toolUseIds: [...earlier.toolUseIds, ...later.toolUseIds],
  };
}

/** The take-back of `ledger`, or null when it names nothing. */
export function retractionOf(ledger: Ledger): Extract<StreamEvent, { type: "retract" }> | null {
  return ledger.text === "" && ledger.toolUseIds.length === 0
    ? null
    : { type: "retract", text: ledger.text, toolUseIds: [...ledger.toolUseIds] };
}
