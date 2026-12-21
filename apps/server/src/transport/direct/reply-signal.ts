/**
 * Wakes a Direct client's waiting reply polls when an entry for it commits
 * (design/transport/direct-ingress.md → Replies → Read). In-process: cogmo is
 * one process, so the writer and every poll share one instance.
 */

/** One poll's registration: settles once an entry for the client commits after it. */
export interface DirectReplyWaiter {
  readonly woken: Promise<void>;
  /** Drop the registration; a later notify no longer reaches it. */
  dispose(): void;
}

export class DirectReplySignal {
  readonly #waiters = new Map<string, Set<() => void>>();

  /**
   * Register for the client's next entry. A poll registers before it reads,
   * so an entry committing between its read and its wait settles `woken`.
   */
  register(clientId: string): DirectReplyWaiter {
    let wake: () => void = () => {};
    const woken = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const waiters = this.#waiters.get(clientId) ?? new Set<() => void>();
    waiters.add(wake);
    this.#waiters.set(clientId, waiters);
    return {
      woken,
      dispose: () => {
        waiters.delete(wake);
        if (waiters.size === 0 && this.#waiters.get(clientId) === waiters) {
          this.#waiters.delete(clientId);
        }
      },
    };
  }

  /** Settle every registration for the client. Call after the entry's commit. */
  notify(clientId: string): void {
    for (const wake of this.#waiters.get(clientId) ?? []) wake();
  }
}
