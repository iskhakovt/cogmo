import { randomUUID } from "node:crypto";
import { err, ok, type Result, ResultAsync } from "neverthrow";
import { match } from "ts-pattern";
import type { z } from "zod";
import { logger } from "../../logger.js";
import type { ExecFailure } from "../../sandbox/exec.js";
import type { ResourceLimits, SandboxSession, SessionSandbox } from "../../sandbox/index.js";
import { abortable } from "../../util/abortable.js";
import { describeError } from "../../util/describe-error.js";
import { loggableError } from "../../util/loggable-error.js";
import { DEPENDENCY_EXEC_OPTIONS } from "../deps.js";
import type { ContainerEgress, EgressGrant } from "../egress/container-egress.js";
import type { EgressMask } from "../egress/credential.js";
import { describeEgressUnavailable } from "../egress/egress-unavailable.js";
import { timeoutSignal } from "../wall-clock.js";
import { sessionNetwork, withEgressBridge } from "./egress-bridge.js";
import { asTaskUser, taskIsolation } from "./task-isolation.js";

const log = logger.child({ component: "skills.one-shot-session" });

/** Beyond a session's own budget, before the reaper may take it. */
const SESSION_EXPIRY_MARGIN_MS = 60_000;

/** How long the daemon may take to create a session, whose image is present by then, and to delete it. */
const SESSION_DAEMON_TIMEOUT_MS = 30_000;

/** A reply exec's stdout carries one line; what the code it runs prints goes to stderr. */
const MAX_REPLY_BYTES = 1024 * 1024;

/** How much of a reply exec's stderr a failure quotes. */
const STDERR_TAIL_BYTES = 4096;

/** Where one-shot sessions run: a client and the skills image. */
export interface SkillsSessionHost {
  sandbox: SessionSandbox;
  image: string;
  /** Every session's one way out; without it, only a populate session has a network. */
  egress?: ContainerEgress | undefined;
}

/** A short-lived session of the skills image. */
export interface OneShotSessionSpec {
  /** Names the session in a failure: `<name> session did not start`. */
  name: string;
  /**
   * What the session is for, which decides what it may reach:
   * - `populate` installs a lockfile and runs no skill code. It alone writes
   *   the venv volume, and has a network where there is no egress proxy.
   * - `skill_code` runs a skill's code, or reads it with a tool it could
   *   exploit. It has no network, a read-only root and a read-only venv
   *   volume, and its execs drop to the task uid ({@link execForReply}).
   */
  kind: "populate" | "skill_code";
  /** The venv volume, or undefined to mount none. */
  venvsVolume: string | undefined;
  resourceLimits: ResourceLimits;
  /** What its execs may take in all; its expiry adds a margin for the reaper. */
  budgetMs: number;
}

/**
 * Run `use` in a fresh session of the skills image, deleted whatever the
 * outcome, and never past `signal`. Behind the egress proxy, its execs run
 * under the signal `use` is given, which aborts with the session's bridge too.
 * A session that cannot start, or loses its bridge, errs with `unavailable` of
 * its reason.
 */
export async function withOneShotSession<T, E>(
  host: SkillsSessionHost,
  spec: OneShotSessionSpec,
  signal: AbortSignal | undefined,
  unavailable: (message: string) => E,
  use: (
    session: SandboxSession,
    running: { taskId: string; signal: AbortSignal | undefined },
  ) => Promise<Result<T, E>>,
): Promise<Result<T, E>> {
  // A bare UUID: Local-Docker names the session's cgroup slice after it.
  const taskId = randomUUID();
  let session: SandboxSession;
  try {
    signal?.throwIfAborted();
    // An image pull can run long and takes no signal. It holds
    // nothing for this call, so an abort only stops the wait.
    const image = host.sandbox.ensureImagePresent(host.image);
    await (signal ? abortable(image, signal) : image);
    const network = await sessionNetwork(host.egress, spec.kind === "populate" ? "bridge" : "none");
    if (network.isErr()) {
      const why = describeEgressUnavailable(network.error);
      return err(unavailable(`${spec.name} session did not start: ${why}`));
    }
    const creating = host.sandbox.create({
      taskId,
      image: host.image,
      resourceLimits: spec.resourceLimits,
      expiresAt: new Date(Date.now() + spec.budgetMs + SESSION_EXPIRY_MARGIN_MS),
      ...network.value,
      ...(spec.kind === "skill_code" && taskIsolation(spec.resourceLimits.memory_bytes)),
      // No skills session reaches the daemon.
      dockerSocket: false,
      ...(spec.venvsVolume !== undefined && {
        dependencyCache: { volume: spec.venvsVolume, readOnly: spec.kind === "skill_code" },
      }),
    });
    const deadline = timeoutSignal(SESSION_DAEMON_TIMEOUT_MS);
    try {
      session = await abortable(creating, signal ? AbortSignal.any([signal, deadline]) : deadline);
    } catch (e) {
      // One the daemon still creates after this gave up is no one else's to delete.
      void creating.then((late) => deleteSession(host, spec, taskId, late)).catch(() => {});
      throw e;
    }
  } catch (e) {
    return err(unavailable(`${spec.name} session did not start: ${describeError(e)}`));
  }
  try {
    return await withEgressBridge(
      session,
      {
        egress: host.egress,
        signal,
        unavailable: (message) => unavailable(`${spec.name} session failed: ${message}`),
      },
      (running) => use(session, { taskId, signal: running }),
    );
  } finally {
    await deleteSession(host, spec, taskId, session);
  }
}

/** Delete `session`. One not gone within the deadline is left to the delete still running, then the reaper. */
async function deleteSession(
  host: SkillsSessionHost,
  spec: OneShotSessionSpec,
  taskId: string,
  session: SandboxSession,
): Promise<void> {
  const deleting = host.sandbox.delete(session);
  await abortable(deleting, timeoutSignal(SESSION_DAEMON_TIMEOUT_MS)).catch((e: unknown) => {
    log.warn({ taskId, session: spec.name, err: loggableError(e) }, "sandbox.delete failed");
  });
}

/** Why an exec gave no reply. */
export type ReplyExecError =
  /** It wrote past the reply's cap: the code it ran is the cause. */
  | { kind: "overflow"; message: string }
  /** It did not start, failed, timed out or ended with no reply. */
  | { kind: "failed"; message: string };

/**
 * Run `argv` as the task uid in a `skill_code` `session`, out of reach of its
 * egress bridge, sending `stdin`, and read its one reply: the last
 * line of its stdout, split at `\r` as well as `\n`, parsed with `schema`.
 * `label` names the exec in a failure (`the import`), which quotes the tail of
 * its stderr.
 */
export async function execForReply<R>(
  session: SandboxSession,
  params: {
    argv: readonly string[];
    stdin: string;
    schema: z.ZodType<R>;
    timeoutMs: number;
    /** The exec's way out, whose credential is masked in all it returns. */
    grant?: EgressGrant | undefined;
    signal: AbortSignal | undefined;
    label: string;
  },
): Promise<Result<R, ReplyExecError>> {
  const { label, grant } = params;
  const masked = (text: string): string => grant?.mask.text(text) ?? text;
  // Any message may quote the exec's environment, which holds the credential.
  const failed = (message: string): ReplyExecError => ({
    kind: "failed",
    message: masked(message),
  });
  const handle = await ResultAsync.fromPromise(
    session.execStreaming(asTaskUser(params.argv), {
      workingDir: DEPENDENCY_EXEC_OPTIONS.workingDir,
      attachStdin: true,
      timeoutMs: params.timeoutMs,
      ...(grant && { env: grant.proxyEnv }),
      ...(params.signal && { signal: params.signal }),
    }),
    (e) => failed(`${label} did not start: ${describeError(e)}`),
  );
  if (handle.isErr()) return err(handle.error);
  const exec = handle.value;
  try {
    const stdin = exec.stdin;
    if (stdin === undefined) return err(failed(`${label}'s exec has no stdin`));
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let overflowed = false;
    let stderr = "";
    let streamError: Error | undefined;
    const captureError = (e: Error): void => {
      streamError ??= e;
    };
    exec.stdout.on("error", captureError);
    exec.stderr.on("error", captureError);
    stdin.on("error", captureError);
    exec.stdout.on("data", (chunk: Buffer) => {
      if (overflowed) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_REPLY_BYTES) {
        overflowed = true;
        void exec.dispose().catch(logDisposeFailure);
        return;
      }
      stdout.push(chunk);
    });
    exec.stderr.setEncoding("utf-8");
    exec.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES);
    });
    stdin.end(params.stdin);

    const exited = await exec.exited;
    const tail = masked(stderr).trim();
    if (overflowed) {
      return err({
        kind: "overflow",
        message: `${label} wrote more than ${MAX_REPLY_BYTES} bytes to stdout`,
      });
    }
    if (exited.isErr()) return err(failed(describeExecFailure(label, exited.error, tail)));
    if (streamError) return err(failed(`${label}'s streams failed: ${streamError.message}`));
    // The reply is the last line, split at a carriage return too: a PTY-backed
    // exec ends lines `\r\n` and can put control bytes ahead of the reply on
    // its line, and a JSON reply holds no raw `\r`.
    const lastLine =
      Buffer.concat(stdout)
        .toString("utf-8")
        .split(/[\r\n]+/)
        .findLast((line) => line.trim() !== "") ?? "";
    const reply = parseReply(params.schema, grant?.mask, lastLine);
    if (reply !== undefined) return ok(reply);
    return err(
      failed(`${label} exited ${exited.value.exitCode} with no reply${tail ? `: ${tail}` : ""}`),
    );
  } finally {
    await exec.dispose().catch(logDisposeFailure);
  }
}

function logDisposeFailure(e: unknown): void {
  log.warn({ err: loggableError(e) }, "exec.dispose failed");
}

/** The reply on `line`, masked, or undefined when it holds none. */
function parseReply<R>(
  schema: z.ZodType<R>,
  mask: EgressMask | undefined,
  line: string,
): R | undefined {
  try {
    const reply: unknown = JSON.parse(line);
    const parsed = schema.safeParse(mask ? mask.json(reply) : reply);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function describeExecFailure(label: string, failure: ExecFailure, tail: string): string {
  const reason = match(failure)
    .with({ kind: "timed_out" }, ({ timeoutMs }) => `${label} timed out after ${timeoutMs}ms`)
    .with({ kind: "disposed" }, () => `${label} was stopped`)
    .with({ kind: "transport_failed" }, ({ error }) => `${label}'s exec failed: ${error.message}`)
    .with({ kind: "no_exit_code" }, ({ reason }) => `${label} ended with no exit code: ${reason}`)
    .exhaustive();
  return tail ? `${reason}: ${tail}` : reason;
}
