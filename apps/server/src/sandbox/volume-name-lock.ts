import { err, ok, type Result } from "neverthrow";

/** `waitMs` passed with the name still held. */
export interface NameLockTimedOut {
  kind: "timed_out";
  name: string;
}

/**
 * The name `withName` holds, handed to its holder. Unbranded, so it marks
 * intent rather than proving it: the reap use cases that take one check it
 * names the volume they reap.
 */
export interface HeldName {
  readonly name: string;
}

/**
 * The volume name lock (design/sandbox.md → Network and volume state
 * machine → Volume name lock): a keyed FIFO mutex, one key per volume name,
 * that serialises every path that reads what a name holds and then writes
 * on it. One instance per process.
 */
export interface VolumeNameLock {
  /**
   * Run `fn` holding `name`, waiting up to `waitMs` for it (`null`: until it
   * is granted). Waiters are served in arrival order. The name is released
   * once `fn` settles, a throw included, which is rethrown.
   */
  withName<T>(
    name: string,
    opts: { waitMs: number | null },
    fn: (held: HeldName) => Promise<T>,
  ): Promise<Result<T, NameLockTimedOut>>;
}

export class InMemoryVolumeNameLock implements VolumeNameLock {
  /** A name's entry exists exactly while it is held; its waiters queue in arrival order. */
  #entries = new Map<string, Array<() => void>>();

  async withName<T>(
    name: string,
    opts: { waitMs: number | null },
    fn: (held: HeldName) => Promise<T>,
  ): Promise<Result<T, NameLockTimedOut>> {
    const granted = await this.#acquire(name, opts.waitMs);
    if (!granted) return err({ kind: "timed_out", name });
    try {
      return ok(await fn({ name }));
    } finally {
      this.#release(name);
    }
  }

  /** Resolves `true` once `name` is this caller's, or `false` when `waitMs` passes first. */
  #acquire(name: string, waitMs: number | null): Promise<boolean> {
    const waiters = this.#entries.get(name);
    if (waiters === undefined) {
      this.#entries.set(name, []);
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const grant = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        resolve(true);
      };
      waiters.push(grant);
      if (waitMs !== null) {
        timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(grant), 1);
          resolve(false);
        }, waitMs);
      }
    });
  }

  /** Hands the name to its first waiter, or drops its entry when none waits. */
  #release(name: string): void {
    const waiters = this.#entries.get(name);
    if (waiters === undefined) throw new Error(`volume name lock: ${name} released with no entry`);
    const next = waiters.shift();
    if (next === undefined) this.#entries.delete(name);
    else next();
  }
}
