/**
 * Git in a task's containers: the exec runner with its caps and output
 * capture, the config and the upload-pack that keep a sandbox-written tree's
 * own config from running anything beside a credential, and the reading of a
 * failed push.
 */

import { err, ok, type Result } from "neverthrow";
import {
  type ExecExit,
  type ExecFailure,
  type ExecStreamingHandle,
  type SandboxSession,
  unwrapExit,
} from "../../sandbox/index.js";
import { redactSecretsInText } from "../../util/redact-secrets.js";
import { ABORTED, type Aborted, disposedBy, startDisposedBy } from "./aborted.js";
import { NO_BACKGROUND_MAINTENANCE_FLAGS } from "./git-maintenance.js";

/**
 * Config every git exec over a sandbox-written tree carries, ahead of whatever the tree's own
 * `.git/config` says: no hooks, no fsmonitor, no credential helper. Command
 * line `-c` outranks repo config; an empty `credential.helper` resets the
 * helper list. Filters named in `.gitattributes`, and transport settings
 * such as `url.*.insteadOf`, still apply in the tree — which is why a
 * commit there runs with no credential mounted, and a push runs from a
 * scratch repo whose config the tree does not write.
 */
export const HARDENED_CONFIG_FLAGS: ReadonlyArray<string> = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "credential.helper=",
];

/**
 * With {@link NO_USER_ATTRIBUTES}, git reads no config or attributes but the
 * repository's own, so no filter of the user's or the system's changes the
 * files it checks out. Git reads the user's attributes file with no config
 * naming it, so that takes a flag of its own.
 */
export const NO_AMBIENT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "0",
  GIT_CONFIG_PARAMETERS: "",
} as const;
export const NO_USER_ATTRIBUTES = ["-c", "core.attributesFile=/dev/null"] as const;

/**
 * The upload-pack the scratch fetch runs against the tree. The tree's
 * config governs it, so a tree that declares itself a partial clone, with
 * HEAD on a commit whose objects are missing, can make it lazy-fetch while
 * the PAT is readable, through a transport that runs the tree's config:
 * `core.sshCommand`, `ext::`, `core.gitProxy` on `git://`, a credential
 * helper on an `http(s)` 401. Git 2.45.1 and later honour
 * `GIT_NO_LAZY_FETCH`. On a git too old to know it, the protocol policy
 * denies every transport to that lazy fetch; the upload-pack serving the
 * scratch fetch does not consult it. `protocol.allow` alone is not enough:
 * a `protocol.<name>.allow` set in the tree outranks it, so each transport
 * git ships is named too, where the command line outranks the tree. It serves
 * a commit asked for by sha, whichever ref reaches it.
 */
export const HARDENED_UPLOAD_PACK = [
  "env GIT_NO_LAZY_FETCH=1 git -c protocol.allow=never",
  ...["ext", "fd", "file", "git", "http", "https", "ssh", "ftp", "ftps"].map(
    (name) => `-c protocol.${name}.allow=never`,
  ),
  "-c uploadpack.allowAnySHA1InWant=true",
  "upload-pack",
].join(" ");

export interface ExecCapture {
  exitCode: number;
  stdout: string;
  stderr: string;
}

// Per-call exec timeouts for `git` invocations in a task's containers. See
// design/coding-delegation.md → Per-callsite exec timeouts. Local-mutating
// git ops are fast; `git push` carries a generous total cap because a
// large delta legitimately takes longer. Idle cap protects against a
// hung TLS connection mid-upload.
export const GIT_LOCAL_TOTAL_MS = 60_000;
export const GIT_PUSH_TOTAL_MS = 5 * 60 * 1000;
export const GIT_IDLE_MS = 30_000;

export interface GitExecOptions {
  workingDir: string;
  env: Readonly<Record<string, string>>;
  timeoutMs: number;
  idleTimeoutMs: number;
}

/** One git command to its exit; an exec failure throws. */
export async function runGit(
  container: Pick<SandboxSession, "execStreaming">,
  args: ReadonlyArray<string>,
  opts: GitExecOptions,
): Promise<ExecCapture> {
  const { exited, stdout, stderr } = await capture(await start(container, gitArgv(args), opts));
  return { exitCode: unwrapExit(exited).exitCode, stdout, stderr };
}

/**
 * `runGit` under `signal`: a command `signal`'s abort disposed, before or
 * after it started, is `aborted`; any other failure throws as `runGit`'s.
 */
export async function runSignalledGit(
  container: Pick<SandboxSession, "execStreaming">,
  args: ReadonlyArray<string>,
  opts: GitExecOptions,
  signal: AbortSignal | undefined,
): Promise<Result<ExecCapture, Aborted>> {
  return runSignalled(container, gitArgv(args), opts, signal);
}

/** {@link runSignalledGit} for any command. */
export async function runSignalled(
  container: Pick<SandboxSession, "execStreaming">,
  argv: ReadonlyArray<string>,
  opts: GitExecOptions,
  signal: AbortSignal | undefined,
): Promise<Result<ExecCapture, Aborted>> {
  let handle: ExecStreamingHandle;
  try {
    handle = await start(container, argv, { ...opts, ...(signal !== undefined && { signal }) });
  } catch (e) {
    if (startDisposedBy(signal, e)) return err(ABORTED);
    throw e;
  }
  const { exited, stdout, stderr } = await capture(handle);
  if (exited.isErr() && disposedBy(signal, exited.error)) return err(ABORTED);
  return ok({ exitCode: unwrapExit(exited).exitCode, stdout, stderr });
}

interface ExecOutcome {
  exited: Result<ExecExit, ExecFailure>;
  stdout: string;
  stderr: string;
}

/**
 * Suppression rides on the argv rather than the env: the container's ambient
 * `GIT_CONFIG_*` pairs aren't visible from here, and numbering blind would
 * shadow index 0 of whatever it already declares.
 */
function gitArgv(args: ReadonlyArray<string>): ReadonlyArray<string> {
  return ["git", ...NO_BACKGROUND_MAINTENANCE_FLAGS, ...args];
}

function start(
  container: Pick<SandboxSession, "execStreaming">,
  argv: ReadonlyArray<string>,
  opts: GitExecOptions & { signal?: AbortSignal },
): Promise<ExecStreamingHandle> {
  return container.execStreaming([...argv], {
    workingDir: opts.workingDir,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
    idleTimeoutMs: opts.idleTimeoutMs,
    ...(opts.signal !== undefined && { signal: opts.signal }),
  });
}

/** Both output streams to their end, and how the exec settled. */
async function capture(handle: ExecStreamingHandle): Promise<ExecOutcome> {
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];

  // Settled from the start: a stream fails along with its exec, which
  // `exited` reports, and must not surface as an unhandled rejection.
  const drained = Promise.allSettled([
    (async () => {
      for await (const c of handle.stdout) {
        stdoutChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
      }
    })(),
    (async () => {
      for await (const c of handle.stderr) {
        stderrChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
      }
    })(),
  ]);

  const exited = await handle.exited;
  await drained;

  return {
    exited,
    stdout: Buffer.concat(stdoutChunks).toString("utf8"),
    stderr: Buffer.concat(stderrChunks).toString("utf8"),
  };
}

// `output` ends up in `failure_detail` and the chat's failure message — cap
// from the tail so the actionable stderr survives.
const MAX_OUTPUT_BYTES = 8 * 1024;
const OUTPUT_TRUNCATED_PREFIX = "[cogmo: output truncated to last 8 KiB]\n";

export function combine(c: ExecCapture): string {
  // Masked ahead of the cap, which could cut a credential past recognition.
  const raw = redactSecretsInText(
    c.stdout && c.stderr ? `${c.stdout.trimEnd()}\n${c.stderr.trimEnd()}` : c.stdout || c.stderr,
  );
  if (raw.length <= MAX_OUTPUT_BYTES) return raw;
  return `${OUTPUT_TRUNCATED_PREFIX}${raw.slice(-MAX_OUTPUT_BYTES)}`;
}

export function looksLikeAuthFailure(output: string): boolean {
  return (
    /authentication failed/i.test(output) ||
    /could not read username/i.test(output) ||
    // Anchored on word boundaries so a SHA, line number, or branch name
    // containing the digits 403 (e.g. `cogmo/403-fix-bug`) doesn't get
    // misclassified as an auth failure.
    /\b403\b/.test(output) ||
    /permission denied \(publickey/i.test(output)
  );
}

/**
 * A ref the branch moved or raced on. Git closes every refused push with
 * `failed to push some refs`, a hook's included, so that line says nothing.
 */
export function looksLikeBranchConflict(output: string): boolean {
  return (
    /\[rejected\]/i.test(output) ||
    /non-fast-forward/i.test(output) ||
    /cannot lock ref .*: is at \S+ but expected/i.test(output) ||
    /already exists/i.test(output)
  );
}
