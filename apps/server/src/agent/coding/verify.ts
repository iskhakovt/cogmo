/**
 * The verify suite's runner: `bash -lc <verify_command>` in the suite's
 * container, once, its combined stdout and stderr captured for storage
 * (secrets masked, the last `OUTPUT_CAP_BYTES`) with its exit code.
 *
 * Timeout: a single wall-clock cap (`coding_repos.verify_timeout_seconds`),
 * the exec's own `timeoutMs`. When it passes the exec settles at once and
 * its teardown stops the command as far as the backend can (see
 * `ExecStreamingHandle.dispose`); the runner returns `{ ok: false,
 * exitCode: TIMEOUT_EXIT_CODE, timedOut: true }`.
 *
 * Abort: the caller's `signal` disposes the exec the same way, and the runner
 * returns `aborted` in place of a verdict.
 */

import { err, ok, type Result } from "neverthrow";
import {
  type ExecStreamingHandle,
  execFailureError,
  type SandboxSession,
} from "../../sandbox/index.js";
import { redactSecretsInText, truncationSafeStart } from "../../util/redact-secrets.js";
import { ABORTED, type Aborted, disposedBy, startDisposedBy } from "./aborted.js";

/** Cap for the captured verify output (8 KiB). */
export const OUTPUT_CAP_BYTES = 8 * 1024;

/**
 * How much the capture holds ahead of the cap: a credential the cap cuts
 * through is masked whole when it starts here, and the kept text can still
 * fill the cap once masking shortens it.
 */
const MASK_LOOKBEHIND_BYTES = 1024;

/** Synthetic exit code returned when the verify exceeds its wall-clock budget. */
export const TIMEOUT_EXIT_CODE = 124;

export interface VerifyParams {
  container: Pick<SandboxSession, "execStreaming">;
  /** `coding_repos.verify_command` — passed verbatim to `bash -lc`. */
  verifyCommand: string;
  /** `coding_repos.verify_timeout_seconds` — wall-clock cap. */
  timeoutSeconds: number;
  /** Aborting it stops the suite. Omitted = it runs to its exit or its cap. */
  signal?: AbortSignal;
}

export interface VerifyResult {
  /** True iff exit code was 0 within the timeout. */
  ok: boolean;
  /** `TIMEOUT_EXIT_CODE` when timed out. */
  exitCode: number;
  /** Combined stdout+stderr, secrets masked, its last `OUTPUT_CAP_BYTES`. */
  output: string;
  /** True iff the timeout fired before the process exited. */
  timedOut: boolean;
}

/**
 * Run the verify command until it exits or times out: the verdict. A suite
 * `signal`'s abort disposed, before or after its command started, is
 * `aborted`. Any other failure (the transport broke, the exec was disposed
 * otherwise) throws, once both output streams have been drained.
 */
export async function runVerifyStreaming(
  params: VerifyParams,
): Promise<Result<VerifyResult, Aborted>> {
  const { container, verifyCommand, timeoutSeconds, signal } = params;
  let handle: ExecStreamingHandle;
  try {
    handle = await container.execStreaming(["bash", "-lc", verifyCommand], {
      timeoutMs: Math.max(1, timeoutSeconds * 1000),
      ...(signal !== undefined && { signal }),
    });
  } catch (e) {
    if (startDisposedBy(signal, e)) return err(ABORTED);
    throw e;
  }
  try {
    return await captureVerify(handle, { timeoutSeconds, signal });
  } finally {
    await handle.dispose();
  }
}

async function captureVerify(
  handle: ExecStreamingHandle,
  opts: { timeoutSeconds: number; signal: AbortSignal | undefined },
): Promise<Result<VerifyResult, Aborted>> {
  const { timeoutSeconds, signal } = opts;

  // One decoder per stream — TextDecoder carries streaming state for
  // multi-byte UTF-8 sequences split across chunk boundaries. Sharing one
  // decoder across stdout + stderr could splice a half-character from
  // stream A onto a chunk from stream B, corrupting the captured text.
  const stdoutDecoder = new TextDecoder("utf8");
  const stderrDecoder = new TextDecoder("utf8");
  let captured = "";
  let dropped = false;

  function record(text: string): void {
    const window = OUTPUT_CAP_BYTES + MASK_LOOKBEHIND_BYTES;
    captured += text;
    if (captured.length > window) {
      captured = captured.slice(-window);
      dropped = true;
    }
  }

  // Capture both streams in parallel. The streams end, or fail with the
  // transport, once the exec settles; the pumps are settled either way, so
  // the tail of the output lands in the capture and a failed stream is
  // observed as soon as it fails.
  const pumped = Promise.allSettled([
    pumpStream(handle.stdout, (chunk) => record(stdoutDecoder.decode(chunk, { stream: true }))),
    pumpStream(handle.stderr, (chunk) => record(stderrDecoder.decode(chunk, { stream: true }))),
  ]);

  const exited = await handle.exited;
  await pumped;

  const output = maskCapture(captured, dropped);
  if (exited.isErr()) {
    if (disposedBy(signal, exited.error)) return err(ABORTED);
    if (exited.error.kind !== "timed_out") throw execFailureError(exited.error);
    return ok({
      ok: false,
      exitCode: TIMEOUT_EXIT_CODE,
      output: `${output}\n\n[verify timed out after ${timeoutSeconds}s]`,
      timedOut: true,
    });
  }

  const exitCode = exited.value.exitCode;
  return ok({
    ok: exitCode === 0,
    exitCode,
    output,
    timedOut: false,
  });
}

/**
 * The capture masked, then cut to its last `OUTPUT_CAP_BYTES`, where a test
 * runner puts its failures. NUL bytes go first, since Postgres refuses them,
 * and a NUL inside a secret would hide it from the masker. A capture that
 * dropped output may open inside a secret masking can't recognise there;
 * `truncationSafeStart` drops it. Postgres refuses half a surrogate pair in
 * JSON, which either cut can leave.
 */
function maskCapture(captured: string, dropped: boolean): string {
  const text = captured.replaceAll("\u0000", "");
  const whole = dropped ? text.slice(truncationSafeStart(text)) : text;
  const masked = redactSecretsInText(whole);
  if (!dropped && masked.length <= OUTPUT_CAP_BYTES) return masked.toWellFormed();
  return `[output truncated to its last ${OUTPUT_CAP_BYTES} bytes]\n\n${masked.slice(-OUTPUT_CAP_BYTES).toWellFormed()}`;
}

async function pumpStream(
  stream: NodeJS.ReadableStream,
  onChunk: (chunk: Buffer) => void,
): Promise<void> {
  for await (const chunk of stream) {
    onChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
}
