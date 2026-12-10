import { type MockInstance, vi } from "vitest";

/**
 * Back `AbortSignal.timeout` with `setTimeout`, so fake timers drive it;
 * Vitest's fake timers leave the signal's own timer real. Undo with the
 * returned spy's `mockRestore()`.
 */
export function fakeAbortSignalTimeout(): MockInstance<typeof AbortSignal.timeout> {
  return vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("signal timed out", "TimeoutError")), ms);
    return controller.signal;
  });
}

/** A daemon call that never answers. */
export interface HungDaemonCall {
  /** Settles once the call is made. */
  reached: Promise<void>;
  /** The stub: rejects with its signal's reason when that aborts, and never settles without one. */
  call: (opts?: { abortSignal?: AbortSignal }) => Promise<never>;
}

export function hungDaemonCall(): HungDaemonCall {
  const reached = Promise.withResolvers<void>();
  return {
    reached: reached.promise,
    call: (opts) => {
      reached.resolve();
      return new Promise<never>((_, reject) => {
        const signal = opts?.abortSignal;
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  };
}
