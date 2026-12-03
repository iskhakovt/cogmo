import { err, ok, type Result } from "neverthrow";

/** Why a holder did not get a name. */
export type NameLockFailure =
  /** `waitMs` passed with the name still held. */
  | { kind: "timed_out"; name: string }
  /** The caller's signal aborted before the name was granted. */
  | { kind: "aborted"; name: string };

export interface NameLockOptions {
  /** How long to wait for each name; `null` waits until it is granted or `signal` aborts. */
  waitMs: number | null;
  signal?: AbortSignal;
  /**
   * The names the caller already holds: a check nested inside a holder's work
   * runs under the caller's lock and does not take those names again.
   */
  held?: ReadonlySet<string>;
}

/**
 * The volume name lock (design/sandbox.md → Network and volume state
 * machine → Volume name lock): a keyed FIFO mutex, one key per volume name,
 * that serialises every path that reads what a name holds and then writes
 * on it. One instance per process, shared by the proxy and the reaper.
 */
export interface VolumeNameLock {
  /**
   * Run `fn` holding every distinct name in `names`, taken one at a time in
   * name order, each waiting up to `opts.waitMs`; a name in `opts.held` is
   * not taken again. Every name taken is released once `fn` settles, a throw
   * included, which is rethrown; and, should a later name fail, the earlier
   * ones at once. `fn` gets every name it runs under, the held ones included.
   */
  withNames<T>(
    names: readonly string[],
    opts: NameLockOptions,
    fn: (held: ReadonlySet<string>) => Promise<T>,
  ): Promise<Result<T, NameLockFailure>>;

  /** How many names are held or waited for; an idle name has no entry. */
  readonly size: number;
}

/** A waiter for a held name; `grant` hands it the name. */
interface Waiter {
  grant(): void;
}

export class InMemoryVolumeNameLock implements VolumeNameLock {
  /** A name's entry exists exactly while it is held; its waiters queue in arrival order. */
  #entries = new Map<string, Waiter[]>();

  get size(): number {
    return this.#entries.size;
  }

  async withNames<T>(
    names: readonly string[],
    opts: NameLockOptions,
    fn: (held: ReadonlySet<string>) => Promise<T>,
  ): Promise<Result<T, NameLockFailure>> {
    const inherited = opts.held ?? new Set<string>();
    const toTake = [...new Set(names)].filter((name) => !inherited.has(name)).sort();
    const releases: Array<() => void> = [];
    const releaseAll = (): void => {
      for (const release of [...releases].reverse()) release();
    };
    for (const name of toTake) {
      const taken = await this.#acquire(name, opts);
      if (taken.isErr()) {
        releaseAll();
        return err(taken.error);
      }
      releases.push(taken.value);
    }
    try {
      return ok(await fn(new Set([...inherited, ...toTake])));
    } finally {
      releaseAll();
    }
  }

  #acquire(name: string, opts: NameLockOptions): Promise<Result<() => void, NameLockFailure>> {
    const waiters = this.#entries.get(name);
    if (waiters === undefined) {
      this.#entries.set(name, []);
      return Promise.resolve(ok(this.#releaser(name)));
    }
    const { signal, waitMs } = opts;
    if (signal?.aborted) return Promise.resolve(err({ kind: "aborted", name }));
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const leave = (failure: NameLockFailure): void => {
        const at = waiters.indexOf(waiter);
        if (at >= 0) waiters.splice(at, 1);
        settle();
        resolve(err(failure));
      };
      const onAbort = (): void => leave({ kind: "aborted", name });
      const settle = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter: Waiter = {
        grant: () => {
          settle();
          resolve(ok(this.#releaser(name)));
        },
      };
      waiters.push(waiter);
      if (waitMs !== null) timer = setTimeout(() => leave({ kind: "timed_out", name }), waitMs);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Hands the name to its first waiter, or drops its entry; a second call does nothing. */
  #releaser(name: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const waiters = this.#entries.get(name);
      if (waiters === undefined) {
        throw new Error(`volume name lock: ${name} released with no entry`);
      }
      const next = waiters.shift();
      if (next === undefined) this.#entries.delete(name);
      else next.grant();
    };
  }
}
