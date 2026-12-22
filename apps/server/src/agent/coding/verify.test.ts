import { PassThrough } from "node:stream";
import { err, ok, type Result } from "neverthrow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ExecError,
  type ExecExit,
  type ExecFailure,
  type ExecOptions,
  type ExecStreamingHandle,
  execFailureError,
} from "../../sandbox/index.js";
import {
  buildCodingTaskVerifyCompleteEvent,
  codingTaskVerifyComplete,
} from "../../temporal/events.js";
import { expectOk } from "../../test/assertions.js";
import {
  fakeExecHandle,
  lifecycleExec,
  SETTLED_EXEC_FAILURES,
} from "../../test/coding-fixtures.js";
import {
  OUTPUT_CAP_BYTES,
  runVerifyStreaming,
  TIMEOUT_EXIT_CODE,
  type VerifyParams,
  type VerifyResult,
} from "./verify.js";

interface FakeExecOpts {
  stdoutChunks?: ReadonlyArray<string>;
  stderrChunks?: ReadonlyArray<string>;
  exitCode?: number;
  /** Delay (ms) before each chunk emits. Drives timeout tests. */
  chunkDelayMs?: number;
  /** Delay (ms) between streams ending and exit being reported. */
  exitDelayMs?: number;
  /** The command never exits: the exec settles only on its `timeoutMs`, as a backend would. */
  hang?: boolean;
  /** The transport fails: both streams fail with this error, and so does the exec. */
  transportError?: Error;
}

function fakeExec(opts: FakeExecOpts, execOpts: ExecOptions = {}): ExecStreamingHandle {
  const stdout = new PassThrough();
  const stderr = new PassThrough();

  const pump = async (stream: PassThrough, chunks: ReadonlyArray<string>): Promise<void> => {
    const delay = opts.chunkDelayMs ?? 0;
    for (const c of chunks) {
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      stream.write(c);
    }
    if (opts.transportError) stream.destroy(opts.transportError);
    else if (!opts.hang) stream.end();
  };
  void pump(stdout, opts.stdoutChunks ?? []);
  void pump(stderr, opts.stderrChunks ?? []);

  const exited = new Promise<Result<ExecExit, ExecFailure>>((resolve) => {
    const transportError = opts.transportError;
    if (transportError) {
      setImmediate(() => resolve(err({ kind: "transport_failed", error: transportError })));
      return;
    }
    if (opts.hang) {
      const timeoutMs = execOpts.timeoutMs;
      if (timeoutMs === undefined) return;
      setTimeout(() => {
        stdout.end();
        stderr.end();
        resolve(err({ kind: "timed_out", deadline: "total", timeoutMs }));
      }, timeoutMs);
      return;
    }
    setTimeout(() => resolve(ok({ exitCode: opts.exitCode ?? 0 })), opts.exitDelayMs ?? 0);
  });

  return fakeExecHandle({ stdout, stderr, exited, dispose: vi.fn(async () => {}) });
}

function fakeContainer(opts: FakeExecOpts = {}) {
  const handles: ExecStreamingHandle[] = [];
  return {
    handles,
    execStreaming: vi.fn(async (_cmd: readonly string[], execOpts?: ExecOptions) => {
      const handle = fakeExec(opts, execOpts);
      handles.push(handle);
      return handle;
    }),
  };
}

beforeEach(() => {
  vi.useRealTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** The verdict of a run no signal aborts. */
async function verified(params: VerifyParams): Promise<VerifyResult> {
  return expectOk(await runVerifyStreaming(params));
}

describe("runVerifyStreaming", () => {
  it("returns ok=true on exit code 0 and captures merged stdout+stderr", async () => {
    const container = fakeContainer({
      stdoutChunks: ["hello ", "world\n"],
      stderrChunks: ["warn\n"],
      exitCode: 0,
    });
    const result = await verified({
      container,
      verifyCommand: "true",
      timeoutSeconds: 60,
    });
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    // stdout and stderr are pumped concurrently — assert each chunk
    // independently rather than as one substring, since the runner could
    // legitimately interleave them before "hello " and "world\n" land
    // contiguously in the capture buffer.
    expect(result.output).toContain("hello ");
    expect(result.output).toContain("world");
    expect(result.output).toContain("warn");
  });

  it("returns ok=false on non-zero exit", async () => {
    const container = fakeContainer({
      stdoutChunks: ["fail\n"],
      exitCode: 1,
    });
    const result = await verified({
      container,
      verifyCommand: "false",
      timeoutSeconds: 60,
    });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
  });

  it("invokes container.exec with `bash -lc <verifyCommand>`", async () => {
    const container = fakeContainer({ exitCode: 0 });
    await runVerifyStreaming({
      container,
      verifyCommand: "pnpm test && pnpm lint",
      timeoutSeconds: 60,
    });
    expect(container.execStreaming).toHaveBeenCalledWith(
      ["bash", "-lc", "pnpm test && pnpm lint"],
      expect.objectContaining({ timeoutMs: 60_000 }),
    );
  });

  it("truncates captured output at OUTPUT_CAP_BYTES with a marker", async () => {
    const big = "x".repeat(OUTPUT_CAP_BYTES + 1024);
    const container = fakeContainer({
      stdoutChunks: [big],
      exitCode: 0,
    });
    const result = await verified({
      container,
      verifyCommand: "echo big",
      timeoutSeconds: 60,
    });
    // Truncation marker present, captured size capped.
    expect(result.output).toMatch(/output truncated at \d+ bytes/);
    // Marker adds a postfix; the captured prefix matches OUTPUT_CAP_BYTES.
    const xCount = (result.output.match(/x/g) ?? []).length;
    expect(xCount).toBe(OUTPUT_CAP_BYTES);
  });

  it("masks credentials, including a token the cap cuts through", async () => {
    const pat = `ghp_${"c3D4".repeat(9)}`;
    // On the unmasked output, the cap falls 15 characters into the second token.
    const head = `GH_TOKEN=${pat}\n${"x".repeat(OUTPUT_CAP_BYTES - 15 - (pat.length + 10))}`;
    const container = fakeContainer({
      stdoutChunks: [head, `${pat}\n`, "y".repeat(64)],
      exitCode: 1,
    });

    const result = await verified({ container, verifyCommand: "t", timeoutSeconds: 60 });

    expect(result.output).toMatch(/output truncated at \d+ bytes/);
    expect(result.output).toContain("GH_TOKEN=ghp_REDACTED\n");
    expect(result.output).not.toContain(pat.slice(0, 15));
  });

  it("keeps none of a credential the capture stops inside, however masking shrinks what's before it", async () => {
    // Masking shortens each key by ~90 characters; the password runs from
    // just before the cap to well past anything the capture reads.
    const keys = `ANTHROPIC_API_KEY=sk-ant-api03-${"k".repeat(90)}\n`.repeat(12);
    const filler = `${"x".repeat(OUTPUT_CAP_BYTES - keys.length - 600)}\n`;
    const remote = `remote: https://deploy:${"SuperSecretPassw0rd".repeat(400)}@github.com/o/r\n`;
    const container = fakeContainer({ stdoutChunks: [keys, filler, remote], exitCode: 1 });

    const result = await verified({ container, verifyCommand: "t", timeoutSeconds: 60 });

    expect(result.output).toMatch(/output truncated at \d+ bytes/);
    expect(result.output).toContain("ANTHROPIC_API_KEY=sk-ant-REDACTED\n");
    expect(result.output).not.toMatch(/SuperSecret|deploy:/);
  });

  /** A single-line JSON report: one whitespace-free run, with no place a secret could start. */
  const report = (cases: number) =>
    `{"report":[${Array.from({ length: cases }, (_, i) => `{"name":"case_${i}","ok":true}`).join(",")}]`;

  it("keeps a long last line the capture stops inside when nothing in it could start a secret", async () => {
    const output = `Running tests\n${report(1000)}}\n`;
    const container = fakeContainer({ stdoutChunks: [output], exitCode: 1 });

    const result = await verified({ container, verifyCommand: "t", timeoutSeconds: 60 });

    expect(result.output).toBe(
      `${output.slice(0, OUTPUT_CAP_BYTES)}\n\n[output truncated at ${OUTPUT_CAP_BYTES} bytes]`,
    );
  });

  it("keeps a last line up to where a secret the capture stops inside starts", async () => {
    const before = `Running tests\n${report(200)},"remote":"https`;
    const output = `${before}://deploy:${"SuperSecretPassw0rd".repeat(400)}@github.com/o/r"}\n`;
    const container = fakeContainer({ stdoutChunks: [output], exitCode: 1 });

    const result = await verified({ container, verifyCommand: "t", timeoutSeconds: 60 });

    expect(result.output).toBe(`${before}\n\n[output truncated at ${OUTPUT_CAP_BYTES} bytes]`);
  });

  it("returns timedOut=true with TIMEOUT_EXIT_CODE when the wait exceeds the budget", async () => {
    const container = fakeContainer({
      stdoutChunks: ["working...\n"],
      hang: true,
    });
    const start = Date.now();
    const result = await verified({
      container,
      verifyCommand: "sleep infinity",
      timeoutSeconds: 0.05, // 50ms
    });
    const elapsed = Date.now() - start;
    expect(result.timedOut).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
    expect(result.output).toMatch(/verify timed out after 0\.05s/);
    // Should not have waited a full second despite the streams being open.
    expect(elapsed).toBeLessThan(1500);
    // Nothing is left running inside the container.
    expect(container.handles[0]?.dispose).toHaveBeenCalled();
  });

  it("throws a transport failure only once both output pumps have settled, leaving no timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const transportError = new Error("hijacked socket reset");
      const container = fakeContainer({ stdoutChunks: ["partial\n"], transportError });
      await expect(
        runVerifyStreaming({ container, verifyCommand: "pnpm test", timeoutSeconds: 600 }),
      ).rejects.toBe(transportError);
      const timers = vi.getTimerCount();
      vi.useRealTimers();
      // Node reports an unhandled rejection once the microtask queue drains.
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect({ timers, unhandled }).toEqual({ timers: 0, unhandled: [] });
      expect(container.handles[0]?.dispose).toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", onUnhandled);
      vi.useRealTimers();
    }
  });

  it("throws a timeout that settles the exec before its command runs", async () => {
    // The start outlasted the cap, so there is no handle and no output to judge.
    const timeout = new ExecError({ kind: "timed_out", deadline: "total", timeoutMs: 60_000 });
    await expect(
      runVerifyStreaming({
        container: {
          execStreaming: async () => {
            throw timeout;
          },
        },
        verifyCommand: "pnpm test",
        timeoutSeconds: 60,
      }),
    ).rejects.toBe(timeout);
  });

  it("captures output that arrives across several chunks", async () => {
    const container = fakeContainer({
      stdoutChunks: ["one\n", "two\n", "three\n"],
      chunkDelayMs: 5,
      exitCode: 0,
    });
    const result = await verified({
      container,
      verifyCommand: "echo one; echo two; echo three",
      timeoutSeconds: 60,
    });
    expect(result.output).toBe("one\ntwo\nthree\n");
  });

  it("records durationMs as a non-negative number", async () => {
    const container = fakeContainer({
      stdoutChunks: ["x"],
      exitDelayMs: 20,
      exitCode: 0,
    });
    const result = await verified({
      container,
      verifyCommand: "true",
      timeoutSeconds: 60,
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("keeps durationMs a valid verify-complete payload when the wall clock steps back", async () => {
    const wallClock = vi.spyOn(Date, "now");
    wallClock.mockReturnValueOnce(1_000_000_000_000).mockReturnValue(1_000_000_000_000 - 3_600_000);
    try {
      const result = await verified({
        container: fakeContainer({ stdoutChunks: ["x"], exitDelayMs: 5, exitCode: 0 }),
        verifyCommand: "true",
        timeoutSeconds: 60,
      });
      expect(Number.isInteger(result.durationMs)).toBe(true);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
      const event = buildCodingTaskVerifyCompleteEvent(
        {
          taskId: "task-1",
          ok: result.ok,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
        },
        0,
      );
      expect(codingTaskVerifyComplete.schema.safeParse(event.data).success).toBe(true);
    } finally {
      wallClock.mockRestore();
    }
  });
  describe("under an abort signal", () => {
    /** A suite that prints `working` and runs until its exec settles. */
    function hangingSuite() {
      return {
        execStreaming: vi.fn(async (_cmd: readonly string[], execOpts?: ExecOptions) =>
          lifecycleExec(execOpts ?? {}, { stdout: "working\n", exit: "never" }),
        ),
      };
    }

    it("aborting mid-suite stops it and returns aborted, not a verdict", async () => {
      const container = hangingSuite();
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);

      const result = await runVerifyStreaming({
        container,
        verifyCommand: "pnpm test",
        timeoutSeconds: 1,
        signal: controller.signal,
      });

      expect(result).toEqual(err({ kind: "aborted" }));
      expect(container.execStreaming).toHaveBeenCalledWith(["bash", "-lc", "pnpm test"], {
        timeoutMs: 1000,
        signal: controller.signal,
      });
    });

    it("a signal aborted before the suite starts returns aborted", async () => {
      const result = await runVerifyStreaming({
        container: hangingSuite(),
        verifyCommand: "pnpm test",
        timeoutSeconds: 1,
        signal: AbortSignal.abort(),
      });
      expect(result).toEqual(err({ kind: "aborted" }));
    });

    it("a signal that never aborts changes nothing: a verdict, a timeout, and a transport failure that throws", async () => {
      const signal = new AbortController().signal;
      const passed = await runVerifyStreaming({
        container: fakeContainer({ stdoutChunks: ["ok\n"], exitCode: 0 }),
        verifyCommand: "true",
        timeoutSeconds: 60,
        signal,
      });
      expect(expectOk(passed)).toMatchObject({ ok: true, exitCode: 0, timedOut: false });

      const timedOut = await runVerifyStreaming({
        container: hangingSuite(),
        verifyCommand: "sleep infinity",
        timeoutSeconds: 0.05,
        signal,
      });
      expect(expectOk(timedOut)).toMatchObject({ timedOut: true, exitCode: TIMEOUT_EXIT_CODE });

      const transportError = new Error("hijacked socket reset");
      await expect(
        runVerifyStreaming({
          container: fakeContainer({ transportError }),
          verifyCommand: "true",
          timeoutSeconds: 60,
          signal,
        }),
      ).rejects.toBe(transportError);
    });

    /** A container whose exec has settled with `failure` by the time `controller` aborts. */
    function settledThenAborted(failure: ExecFailure, controller: AbortController) {
      return {
        execStreaming: vi.fn(async () => {
          const handle = fakeExecHandle({ exited: Promise.resolve(err(failure)) });
          controller.abort();
          return handle;
        }),
      };
    }

    it.each(SETTLED_EXEC_FAILURES)(
      "an exec settled $kind before a late abort keeps its outcome",
      async (failure) => {
        const controller = new AbortController();
        const run = runVerifyStreaming({
          container: settledThenAborted(failure, controller),
          verifyCommand: "pnpm test",
          timeoutSeconds: 60,
          signal: controller.signal,
        });
        if (failure.kind === "timed_out") {
          expect(expectOk(await run)).toMatchObject({
            ok: false,
            exitCode: TIMEOUT_EXIT_CODE,
            timedOut: true,
          });
        } else {
          await expect(run).rejects.toThrow(execFailureError(failure).message);
        }
      },
    );

    it("a start that fails with anything but a disposal rethrows, the signal aborted or not", async () => {
      for (const abort of [true, false]) {
        const controller = new AbortController();
        const unreachable = new Error("docker daemon unreachable");
        const run = runVerifyStreaming({
          container: {
            execStreaming: async () => {
              if (abort) controller.abort();
              throw unreachable;
            },
          },
          verifyCommand: "pnpm test",
          timeoutSeconds: 60,
          signal: controller.signal,
        });
        await expect(run).rejects.toBe(unreachable);
      }
    });
  });
});
