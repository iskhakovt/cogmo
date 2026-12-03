import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match } from "ts-pattern";

/** `waitMs` passed with the name still held. */
export interface NameLockTimedOut {
  kind: "timed_out";
  name: string;
}

/** Why `withNames` ran nothing: a name stayed held past `waitMs`, or `signal` aborted while it waited. */
export type NameLockFailed = NameLockTimedOut | { kind: "aborted"; name: string };

/** How one name's wait ended. */
type Acquired = { kind: "granted" } | { kind: "timed_out" } | { kind: "aborted" };

/**
 * The name `withName` holds, handed to its holder. Unbranded, so it marks
 * intent rather than proving it: the reap use cases that take one check it
 * names the volume they reap.
 */
export interface HeldName {
  readonly name: string;
}

/**
 * The names `withNames` holds for its holder, the ones an enclosing holder
 * held for it included. A check nested inside the holder's work passes it
 * on as `within`, so it runs under the holder's lock and takes none of
 * those names again.
 */
export interface HeldNames {
  readonly names: ReadonlySet<string>;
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
  /**
   * Run `fn` holding every distinct name of `names`, taken one at a time in
   * name order, so two holders of overlapping names never wait on each
   * other in a cycle. Each name is waited for up to `waitMs` while the
   * earlier ones are held; one that times out releases those and runs
   * nothing, as does one whose `signal` aborts while it waits. Names
   * `within` holds are not taken again, and `fn` gets them with its own.
   * Every name taken is released once `fn` settles, a throw included,
   * which is rethrown.
   */
  withNames<T>(
    names: Iterable<string>,
    opts: { waitMs: number | null; within: HeldNames | null; signal: AbortSignal | null },
    fn: (held: HeldNames) => Promise<T>,
  ): Promise<Result<T, NameLockFailed>>;
  /** Whether a holder has `name` now. A read only: the answer can change at the next await. */
  isHeld(name: string): boolean;
}

export class InMemoryVolumeNameLock implements VolumeNameLock {
  /** A name's entry exists exactly while it is held; its waiters queue in arrival order. */
  #entries = new Map<string, Array<() => void>>();

  withName<T>(
    name: string,
    opts: { waitMs: number | null },
    fn: (held: HeldName) => Promise<T>,
  ): Promise<Result<T, NameLockTimedOut>> {
    return this.withNames([name], { waitMs: opts.waitMs, within: null, signal: null }, () =>
      fn({ name }),
    ).then((locked) =>
      locked.mapErr((failed) =>
        match(failed)
          .returnType<NameLockTimedOut>()
          .with({ kind: "timed_out" }, (timedOut) => timedOut)
          .with({ kind: "aborted" }, () => {
            throw new Error(`volume name lock: ${name} aborted with no signal`);
          })
          .exhaustive(),
      ),
    );
  }

  async withNames<T>(
    names: Iterable<string>,
    opts: { waitMs: number | null; within: HeldNames | null; signal: AbortSignal | null },
    fn: (held: HeldNames) => Promise<T>,
  ): Promise<Result<T, NameLockFailed>> {
    const wanted = R.sortBy(R.unique([...names]), R.identity());
    const enclosing = opts.within?.names ?? new Set<string>();
    const taken: string[] = [];
    // Sequential by design: each name is taken only once the earlier ones are held.
    for (const name of wanted) {
      if (enclosing.has(name)) continue;
      const failed = match(await this.#acquire(name, opts.waitMs, opts.signal))
        .returnType<NameLockFailed | null>()
        .with({ kind: "granted" }, () => null)
        .with({ kind: "timed_out" }, { kind: "aborted" }, ({ kind }) => ({ kind, name }))
        .exhaustive();
      if (failed !== null) {
        this.#releaseAll(taken);
        return err(failed);
      }
      taken.push(name);
    }
    try {
      return ok(await fn({ names: new Set([...wanted, ...enclosing]) }));
    } finally {
      this.#releaseAll(taken);
    }
  }

  isHeld(name: string): boolean {
    return this.#entries.has(name);
  }

  /** Resolves once `name` is this caller's, `waitMs` has passed, or `signal` has aborted, whichever is first. */
  #acquire(name: string, waitMs: number | null, signal: AbortSignal | null): Promise<Acquired> {
    if (signal?.aborted === true) return Promise.resolve({ kind: "aborted" });
    const waiters = this.#entries.get(name);
    if (waiters === undefined) {
      this.#entries.set(name, []);
      return Promise.resolve({ kind: "granted" });
    }
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const settle = (acquired: Acquired): void => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(acquired);
      };
      const grant = (): void => settle({ kind: "granted" });
      const leave = (acquired: Acquired): void => {
        waiters.splice(waiters.indexOf(grant), 1);
        settle(acquired);
      };
      const onAbort = (): void => leave({ kind: "aborted" });
      waiters.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (waitMs !== null) timer = setTimeout(() => leave({ kind: "timed_out" }), waitMs);
    });
  }

  /** Releases `taken` in reverse order. */
  #releaseAll(taken: ReadonlyArray<string>): void {
    for (const name of [...taken].reverse()) this.#release(name);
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
