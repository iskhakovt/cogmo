/**
 * The fence on a stream key's pushes (design/turn-workflow.md → Streaming and
 * delivery → Stream key and fence). An attempt pushes model text for one
 * iteration under its lease, `10 × generation + attempt`; the fence lets only
 * the largest lease it has seen for an iteration through, takes back in place
 * what a smaller lease pushed once a larger one starts, and once the iteration
 * is sealed lets nothing more through for it. Appends (tool cards, an apology,
 * a truncation notice) carry no lease and pass until the key closes. The
 * fence is per process: a late attempt in another process is fenced only by
 * its Postgres writes.
 */

import { match, P } from "ts-pattern";
import type { StreamEvent } from "../llm/types.js";

/** What a push is for: one iteration under a lease, or an append after the iterations it follows. */
export type StreamFence =
  { kind: "iteration"; iteration: number; lease: number } | { kind: "append" };

/** What a lease pushed for an iteration: its text concatenated and its tool starts. */
interface Ledger {
  text: string;
  toolUseIds: ReadonlyArray<string>;
}

/**
 * An iteration open to its largest lease so far, or sealed by the lease whose
 * outcome was stored.
 */
type IterationFence =
  | {
      kind: "open";
      lease: number;
      /** What `lease` pushed. */
      pushed: Ledger;
      /** What smaller leases pushed, which `lease`'s first push takes back. */
      owed: Ledger;
    }
  | { kind: "sealed"; lease: number };

/** The fence's verdict on one push. `retract` goes out ahead of the event when set. */
type PushVerdict =
  { kind: "forward"; retract: Extract<StreamEvent, { type: "retract" }> | null } | { kind: "drop" };

/** A seal by the iteration's largest lease, or by a lease the fence has moved past. */
export type SealOutcome = { kind: "sealed" } | { kind: "stale"; lease: number };

type IterationPush = Extract<StreamFence, { kind: "iteration" }>;

const EMPTY: Ledger = { text: "", toolUseIds: [] };

function appended(ledger: Ledger, event: StreamEvent): Ledger {
  return match(event)
    .with({ type: "text_delta" }, ({ text }) => ({ ...ledger, text: ledger.text + text }))
    .with({ type: "tool_start" }, ({ id }) => ({
      ...ledger,
      toolUseIds: [...ledger.toolUseIds, id],
    }))
    .with({ type: P.union("thinking_delta", "tool_result", "status", "retract") }, () => ledger)
    .exhaustive();
}

function joined(earlier: Ledger, later: Ledger): Ledger {
  return {
    text: earlier.text + later.text,
    toolUseIds: [...earlier.toolUseIds, ...later.toolUseIds],
  };
}

/** The take-back of `owed`, or null when it names nothing. */
function retractionOf(owed: Ledger): Extract<StreamEvent, { type: "retract" }> | null {
  return owed.text === "" && owed.toolUseIds.length === 0
    ? null
    : { type: "retract", text: owed.text, toolUseIds: [...owed.toolUseIds] };
}

/** One stream key's fence: each iteration's largest lease, its seal, and whether the key closed. */
export class StreamKeyFence {
  readonly #iterations = new Map<number, IterationFence>();
  #closed = false;

  get closed(): boolean {
    return this.#closed;
  }

  /**
   * An attempt starts pushing under `fence`. A lease larger than the
   * iteration's owes the take-back of what the smaller one pushed; a smaller
   * one, or any lease on a sealed iteration, changes nothing, and its pushes drop.
   */
  open(fence: StreamFence): void {
    match(fence)
      .with({ kind: "append" }, () => undefined)
      .with({ kind: "iteration" }, (at) => this.#openIteration(at))
      .exhaustive();
  }

  /** Whether `event` under `fence` goes out, recording what it adds to the iteration. */
  push(fence: StreamFence, event: StreamEvent): PushVerdict {
    if (this.#closed) return { kind: "drop" };
    return match(fence)
      .returnType<PushVerdict>()
      .with({ kind: "append" }, () => ({ kind: "forward", retract: null }))
      .with({ kind: "iteration" }, (at) => this.#pushIteration(at, event))
      .exhaustive();
  }

  /** The iteration's outcome is stored: accept nothing more for it. Only its largest lease seals. */
  seal(fence: IterationPush): SealOutcome {
    const held = this.#iterations.get(fence.iteration);
    if (held === undefined || held.lease !== fence.lease) {
      return { kind: "stale", lease: held?.lease ?? fence.lease };
    }
    this.#iterations.set(fence.iteration, { kind: "sealed", lease: held.lease });
    return { kind: "sealed" };
  }

  close(): void {
    this.#closed = true;
  }

  /** Each sealed iteration and the lease that sealed it, in iteration order. */
  sealed(): ReadonlyArray<{ iteration: number; lease: number }> {
    return [...this.#iterations.entries()]
      .flatMap(([iteration, held]) =>
        match(held)
          .with({ kind: "sealed" }, ({ lease }) => [{ iteration, lease }])
          .with({ kind: "open" }, () => [])
          .exhaustive(),
      )
      .sort((a, b) => a.iteration - b.iteration);
  }

  #openIteration(fence: IterationPush): void {
    const held = this.#iterations.get(fence.iteration);
    if (held === undefined) {
      this.#iterations.set(fence.iteration, {
        kind: "open",
        lease: fence.lease,
        pushed: EMPTY,
        owed: EMPTY,
      });
      return;
    }
    match(held)
      .with({ kind: "sealed" }, () => undefined)
      .with({ kind: "open" }, (open) => {
        if (fence.lease <= open.lease) return;
        this.#iterations.set(fence.iteration, {
          kind: "open",
          lease: fence.lease,
          pushed: EMPTY,
          owed: joined(open.owed, open.pushed),
        });
      })
      .exhaustive();
  }

  #pushIteration(fence: IterationPush, event: StreamEvent): PushVerdict {
    const held = this.#iterations.get(fence.iteration);
    if (held === undefined) return { kind: "drop" };
    return match(held)
      .returnType<PushVerdict>()
      .with({ kind: "sealed" }, () => ({ kind: "drop" }))
      .with({ kind: "open" }, (open) => {
        if (open.lease !== fence.lease) return { kind: "drop" };
        this.#iterations.set(fence.iteration, {
          ...open,
          owed: EMPTY,
          pushed: appended(open.pushed, event),
        });
        return { kind: "forward", retract: retractionOf(open.owed) };
      })
      .exhaustive();
  }
}
