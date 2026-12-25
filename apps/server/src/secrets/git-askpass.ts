/**
 * One-shot `GIT_ASKPASS` helper for orchestrator-side git invocations
 * (e.g. cloning a repo registered via `/repo add` against a private
 * remote that requires the bot's PAT).
 *
 * Per-task askpass for in-container git inside the sandbox lives separately
 * (`src/sandbox/askpass.ts`). This module is for **host-side**
 * one-shot use: caller invokes `withGitAskpass(pat, fn)`, fn runs with the
 * PAT exposed only via `GIT_ASKPASS`, and the helper directory is wiped
 * unconditionally on return — even if `fn` throws.
 *
 * Design notes:
 * - Helper script writes the PAT to stdout and exits. Git invokes it for
 *   both Username and Password prompts; `GIT_TERMINAL_PROMPT=0` ensures
 *   git never falls back to interactive auth and hangs.
 * - Tempdir lives under `os.tmpdir()` (typically `/tmp`) with mode 0700;
 *   the helper file gets 0700, the secret file 0600.
 * - PAT is written to a sibling file (not embedded in the script), so the
 *   shell script body itself is not sensitive — it just `cat`s the file.
 * - We don't write the PAT to env vars passed to the child, only to a
 *   file the helper reads. `ps -e -ww` doesn't see the PAT this way.
 */

import { type SpawnOptionsWithoutStdio, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** How long an aborted process group has to end by itself. */
const KILL_GRACE_MS = 2_000;
const KILL_POLL_MS = 50;

export interface GitEnv {
  /** Absolute path to the helper script — set as `GIT_ASKPASS`. */
  GIT_ASKPASS: string;
  /** Disable interactive terminal fallback so misconfiguration fails fast. */
  GIT_TERMINAL_PROMPT: "0";
}

/**
 * Run `fn` with a freshly minted askpass helper. Helper directory is
 * deleted on return regardless of outcome; callers don't need to clean up.
 */
export async function withGitAskpass<T>(pat: string, fn: (env: GitEnv) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "cogmo-askpass-"));
  try {
    chmodSync(dir, 0o700);
    const secretPath = join(dir, "pat");
    const helperPath = join(dir, "askpass.sh");
    writeFileSync(secretPath, pat, { mode: 0o600 });
    // `cat` via PATH, not `/bin/cat` — this helper runs on the HOST, and
    // non-FHS hosts (NixOS) have no /bin/cat. git invokes the helper with
    // the trusted host process env, so PATH resolution is safe here.
    writeFileSync(helperPath, `#!/bin/sh\nexec cat ${shellQuote(secretPath)}\n`, {
      mode: 0o700,
    });
    return await fn({ GIT_ASKPASS: helperPath, GIT_TERMINAL_PROMPT: "0" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Spawn `git` with the supplied args + (optional) askpass env and resolve
 * with the combined stdout/stderr text. Rejects with a descriptive error
 * on non-zero exit so callers don't have to thread streams themselves.
 *
 * `env` is optional: network-touching ops (fetch/push) pass the askpass
 * helper to gate credentials and disable terminal prompts; local-only ops
 * (rev-parse, config reads) omit it so they don't have to stand up an
 * askpass helper they'd never invoke. When omitted, git inherits the
 * process's environment unchanged.
 *
 * Background maintenance is deliberately NOT suppressed here, which is a
 * decision rather than an omission.
 *
 * `git commit` and `git push` each spawn a detached `git maintenance run
 * --auto` that keeps writing into `.git/` after the foreground command has
 * returned. Whether that is a hazard or the whole point depends on the
 * repository, not on the command: it is a hazard exactly where the tree is
 * about to be deleted, and it is desirable everywhere else. So the setting
 * belongs to a repo's lifecycle, which is how git itself scopes it — `git
 * maintenance register` works by writing `maintenance.auto=false` into the
 * repo it is registering. A helper at this level knows the command and the
 * credentials, never which kind of tree it is pointed at, so it is the wrong
 * place to decide.
 *
 * Every caller here but one targets a repo that outlives the command — the
 * registry clone `repos.add` creates, the skills repo — and keeping those
 * packed is what maintenance is for. The exception is teardown's WIP push,
 * which passes the settings itself through `opts.env` (see `gitEnv` in
 * `agent/coding/teardown.ts`); that is what the escape hatch is for.
 *
 * Two notes for whoever needs this next. `maintenance.auto=false` is the
 * setting that stops the spawn — `gc.auto=0` alone does not; it gates the work
 * the spawned process finds to do, not the spawn. And if you want a repo
 * maintained but not written to behind your back, the knob is
 * `gc.autoDetach=false`, which runs the same maintenance with `--no-detach` so
 * it finishes before the command returns, rather than turning it off.
 *
 * `opts.signal` kills git alone, and a transport helper (`git-remote-https`,
 * ssh) waiting on a stalled remote outlives it. With `opts.detached` as well,
 * git leads a process group of its own, and the abort ends the whole group:
 * SIGTERM, on which git removes its lock files, then SIGKILL for what is left.
 */
export function runGit(
  args: ReadonlyArray<string>,
  env?: GitEnv,
  opts?: SpawnOptionsWithoutStdio,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...args], {
      ...opts,
      env: {
        ...process.env,
        ...opts?.env,
        ...(env && {
          GIT_ASKPASS: env.GIT_ASKPASS,
          GIT_TERMINAL_PROMPT: env.GIT_TERMINAL_PROMPT,
        }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const { pid } = child;
    const signal = opts?.signal;
    if (opts?.detached && signal && pid !== undefined) {
      const killGroup = () => endProcessGroup(pid);
      if (signal.aborted) killGroup();
      else signal.addEventListener("abort", killGroup, { once: true });
      child.on("close", () => signal.removeEventListener("abort", killGroup));
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", reject);
    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const err = new Error(
        `git ${args.join(" ")} exited with code ${code ?? "(signal)"}: ${stderr.trim() || stdout.trim()}`,
      );
      reject(err);
    });
  });
}

/**
 * SIGTERM to the group `pid` leads, then SIGKILL if any of it is left after
 * the grace. The polling stops once the group is gone, since its id can then
 * be another group's.
 */
function endProcessGroup(pid: number): void {
  if (!signalProcessGroup(pid, "SIGTERM")) return;
  const deadline = performance.now() + KILL_GRACE_MS;
  const poll = setInterval(() => {
    const expired = performance.now() >= deadline;
    if (!signalProcessGroup(pid, expired ? "SIGKILL" : 0) || expired) clearInterval(poll);
  }, KILL_POLL_MS);
}

/** Signals the group `pid` leads, 0 only asking after it; false when it has ended. */
function signalProcessGroup(pid: number, signal: "SIGTERM" | "SIGKILL" | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ESRCH") return false;
    throw e;
  }
}

/** Shell-quote a path for embedding inside a `/bin/sh` script. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
