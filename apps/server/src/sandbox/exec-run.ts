import { PassThrough, type Writable } from "node:stream";
import { ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../logger.js";
import { abortable } from "../util/abortable.js";
import type { ExecFailure, ExecOptions, ExecStreamingHandle } from "./exec.js";
import { execFailureError, unwrapExit } from "./exec.js";
import {
  begin,
  type ExecEffect,
  type ExecEvent,
  type ExecOutcome,
  type ExecRunState,
  type ExecStreamName,
  type ExecTransition,
  transition,
} from "./exec-state.js";

const log = logger.child({ component: "sandbox.exec" });

/** How long a teardown may take before the run gives up on it. */
export const TEARDOWN_TIMEOUT_MS = 10_000;

/** Where a backend delivers what its transport carries. */
export interface ExecSink {
  output(stream: ExecStreamName, chunk: Buffer): void;
  /** The output stream ended: the command exited, or its transport closed. */
  ended(): void;
  failed(error: unknown): void;
}

/** A started command, with its stdin when `ExecOptions.attachStdin` asked for one. */
export interface ExecStarted {
  stdin?: Writable;
}

/**
 * One exec on one backend: how to start the command, read its exit code and
 * release what it holds. `ExecRun` decides when each runs. A backend is
 * single-use and may keep state between the calls.
 */
export interface ExecBackend {
  /** Bound onto the run's log lines. */
  readonly logFields: Record<string, unknown>;
  /**
   * Start the command, delivering its output, and then the end or failure
   * of its output stream, to `sink`. Resolves once the command runs, with
   * its stdin if it has one. `signal` aborts once the run has settled: a
   * start still in flight stops before its next remote step.
   */
  start(sink: ExecSink, signal: AbortSignal): Promise<ExecStarted>;
  /**
   * Once the output has ended: the exit code, or why there is none.
   * `signal` aborts once the run has settled without it (a deadline or
   * dispose), and a fetch that retries stops then.
   */
  fetchExit(signal: AbortSignal): Promise<Result<number, string>>;
  /**
   * Release what `start` acquired so far. Runs when the run settles, and
   * again for a start that finishes after it or a dispose that retries it.
   * Aborting `signal` means the run has stopped waiting for it.
   */
  teardown(signal: AbortSignal): Promise<void>;
}

/**
 * Run one exec through its lifecycle (`exec-state.ts`) on `backend`.
 * Resolves with the handle once the command has started, with its stdin when
 * `attachStdin` asked for one. A run that settles before its handle is out
 * rejects with what `wait()` would throw.
 */
export function runExec(backend: ExecBackend, opts: ExecOptions): Promise<ExecStreamingHandle> {
  return new ExecRun(backend, opts).open();
}

class ExecRun {
  #backend: ExecBackend;
  #opts: ExecOptions;
  /** Where the run begins; `open()` enters it. */
  #begin: ExecTransition;
  #state: ExecRunState;
  #log: typeof log;
  #stdout = new PassThrough();
  #stderr = new PassThrough();
  /** The started command's, when it has one. */
  #stdin: Writable | undefined;
  #exited = Promise.withResolvers<ExecOutcome>();
  #launched = Promise.withResolvers<Result<void, ExecFailure>>();
  /** Aborted on settlement: stops a start or fetch in flight and drops the `signal` listener. */
  #settled = new AbortController();
  #totalTimer: NodeJS.Timeout | undefined;
  #idleTimer: NodeJS.Timeout | undefined;
  /** Every teardown so far. */
  #teardowns: Promise<void> = Promise.resolve();
  #queue: ExecEvent[] = [];
  #processing = false;

  constructor(backend: ExecBackend, opts: ExecOptions) {
    this.#backend = backend;
    this.#opts = opts;
    this.#log = log.child(backend.logFields);
    this.#begin = begin({ aborted: opts.signal?.aborted === true });
    this.#state = this.#begin.state;
    // A failed exec fails both streams; the failure is reported by `exited`
    // too, so an unread stream must not crash the process.
    this.#stdout.on("error", () => {});
    this.#stderr.on("error", () => {});
  }

  async open(): Promise<ExecStreamingHandle> {
    const totalMs = this.#opts.timeoutMs;
    if (totalMs !== undefined) {
      this.#totalTimer = setTimeout(
        () => this.#observe({ type: "deadline", deadline: "total", timeoutMs: totalMs }),
        totalMs,
      ).unref();
    }
    this.#run(() => this.#enter(this.#begin));
    this.#opts.signal?.addEventListener("abort", () => this.#observe({ type: "dispose" }), {
      once: true,
      signal: this.#settled.signal,
    });
    const launched = await this.#launched.promise;
    if (launched.isErr()) throw execFailureError(launched.error);
    return this.#handle();
  }

  #handle(): ExecStreamingHandle {
    const exited = this.#exited.promise;
    return {
      ...(this.#stdin !== undefined && { stdin: this.#stdin }),
      stdout: this.#stdout,
      stderr: this.#stderr,
      exited,
      wait: () => exited.then(unwrapExit),
      dispose: async () => {
        this.#observe({ type: "dispose" });
        await this.#quiesced();
      },
    };
  }

  /**
   * Once every teardown so far, retries included, has finished or given up.
   * A dispose raised while effects run is only queued; `#teardowns` is read
   * again after each `await`, once the queue has drained.
   */
  async #quiesced(): Promise<void> {
    for (let seen = this.#teardowns; ; seen = this.#teardowns) {
      await seen;
      if (seen === this.#teardowns) return;
    }
  }

  /**
   * Feed an event to the machine. Effects run to completion before the next
   * event, so one raised while effects run (a consumer disposing from a
   * `data` handler, say) waits its turn.
   */
  #observe(event: ExecEvent): void {
    this.#queue.push(event);
    this.#run(() => {});
  }

  /** Run `work`, then every queued event in order, unless a run is already under way. */
  #run(work: () => void): void {
    if (this.#processing) return;
    this.#processing = true;
    try {
      work();
      for (let next = this.#queue.shift(); next; next = this.#queue.shift()) {
        this.#enter(transition(this.#state, next));
      }
    } finally {
      this.#processing = false;
    }
  }

  #enter(next: ExecTransition): void {
    this.#state = next.state;
    for (const effect of next.effects) this.#execute(effect);
  }

  #execute(effect: ExecEffect): void {
    match(effect)
      .with({ type: "start" }, () => this.#start())
      .with({ type: "launched" }, () => this.#launched.resolve(ok(undefined)))
      .with({ type: "write" }, ({ stream, chunk }) => {
        (stream === "stdout" ? this.#stdout : this.#stderr).write(chunk);
      })
      .with({ type: "arm_idle" }, () => this.#armIdle())
      .with({ type: "fetch_exit" }, () => this.#fetchExit())
      .with({ type: "end_streams" }, () => {
        this.#stdout.end();
        this.#stderr.end();
      })
      .with({ type: "fail_streams" }, ({ error }) => {
        this.#stdout.destroy(error);
        this.#stderr.destroy(error);
      })
      .with({ type: "settle" }, ({ outcome }) => {
        clearTimeout(this.#totalTimer);
        clearTimeout(this.#idleTimer);
        this.#settled.abort();
        this.#exited.resolve(outcome);
        this.#launched.resolve(outcome.map(() => undefined));
      })
      .with({ type: "teardown" }, () => {
        this.#teardowns = Promise.all([this.#teardowns, this.#teardown()]).then(() => undefined);
      })
      .with({ type: "log" }, ({ level, message, fields }) => this.#log[level](fields, message))
      .exhaustive();
  }

  #start(): void {
    const sink: ExecSink = {
      output: (stream, chunk) => this.#observe({ type: "output", stream, chunk }),
      ended: () => this.#observe({ type: "stream_ended" }),
      failed: (e) => this.#observe({ type: "stream_failed", error: toError(e) }),
    };
    this.#backend.start(sink, this.#settled.signal).then(
      (started) => {
        this.#stdin = started.stdin;
        this.#observe({ type: "started" });
      },
      (e: unknown) => this.#observe({ type: "start_failed", error: toError(e) }),
    );
  }

  #armIdle(): void {
    const idleMs = this.#opts.idleTimeoutMs;
    if (idleMs === undefined) return;
    clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(
      () => this.#observe({ type: "deadline", deadline: "idle", timeoutMs: idleMs }),
      idleMs,
    ).unref();
  }

  #fetchExit(): void {
    this.#backend.fetchExit(this.#settled.signal).then(
      (exit) =>
        this.#observe(
          exit.match<ExecEvent>(
            (exitCode) => ({ type: "exit_code", exitCode }),
            (reason) => ({ type: "exit_code_missing", reason }),
          ),
        ),
      (e: unknown) => this.#observe({ type: "fetch_failed", error: toError(e) }),
    );
  }

  /** One best-effort teardown, abandoned after `TEARDOWN_TIMEOUT_MS`. Never rejects. */
  async #teardown(): Promise<void> {
    const deadline = new AbortController();
    const timer = setTimeout(
      () =>
        deadline.abort(
          new DOMException(`teardown timed out after ${TEARDOWN_TIMEOUT_MS}ms`, "TimeoutError"),
        ),
      TEARDOWN_TIMEOUT_MS,
    ).unref();
    try {
      await abortable(this.#backend.teardown(deadline.signal), deadline.signal);
      this.#observe({ type: "torn_down" });
    } catch (e) {
      this.#observe({ type: "teardown_failed", error: toError(e) });
    } finally {
      clearTimeout(timer);
    }
  }
}

function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}
