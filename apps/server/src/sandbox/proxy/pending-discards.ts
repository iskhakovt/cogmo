/**
 * The unnamed volume creates whose volume a discard may yet remove, and
 * whether a named create has since answered 201 with that volume
 * (design/sandbox.md → Proxy Design → Child containers). An unnamed create
 * is watched from its 201 until its record is answered with a row or its
 * discard has ended, whatever the discard did. A named create of a watched
 * name that a store read found, through a row the unnamed create's insert
 * committed, marks it returned under the name's lock, and the discard,
 * which checks under the same lock, then keeps the volume. Until a named
 * create returns it or its watch is released, the volume is the discard's,
 * not the task's: its client got no row, so ownership and the list leave it
 * out (`hidden`), and nothing the task is shown can disappear. One instance
 * serves every task socket of the proxy: unnamed volume names are the
 * daemon's random ids, so one task's never collides with another's. A name
 * watched twice stays watched until both watches are released.
 */
export class PendingDiscards {
  #pending = new Map<string, { watches: number; returned: boolean }>();

  /** Watch an unnamed create's volume from its 201. */
  watch(name: string): void {
    const entry = this.#pending.get(name);
    if (entry === undefined) this.#pending.set(name, { watches: 1, returned: false });
    else entry.watches += 1;
  }

  /** A named create answered 201 with `name`; a watched one is no longer the discard's to remove. */
  returned(name: string): void {
    const entry = this.#pending.get(name);
    if (entry !== undefined) entry.returned = true;
  }

  /** Whether `name` is watched and no named create has returned it: a volume the discard may still remove. */
  hidden(name: string): boolean {
    const entry = this.#pending.get(name);
    return entry !== undefined && !entry.returned;
  }

  /** Whether a named create has returned the watched `name`; asked under the name's lock. */
  wasReturned(name: string): boolean {
    return this.#pending.get(name)?.returned === true;
  }

  /** Release one watch of `name`, once its record answered with a row or its discard ended. */
  release(name: string): void {
    const entry = this.#pending.get(name);
    if (entry === undefined) return;
    entry.watches -= 1;
    if (entry.watches === 0) this.#pending.delete(name);
  }
}
