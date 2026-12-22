/** A container stand-in that runs each exec on the host, for tests of the argv against real git. */

import { spawn } from "node:child_process";
import { err, ok, type Result } from "neverthrow";
import {
  type ExecExit,
  type ExecFailure,
  type SandboxSession,
  unwrapExit,
} from "../sandbox/index.js";

/**
 * `paths` maps a container path to its host path, wherever it is a whole
 * argument or the working directory. An aborted `signal` kills the command and
 * settles it as disposed.
 */
export function hostSession(
  paths: Readonly<Record<string, string>>,
): Pick<SandboxSession, "execStreaming"> {
  const onHost = (path: string) => paths[path] ?? path;
  return {
    execStreaming: async (cmd, opts) => {
      const [file, ...args] = cmd;
      if (file === undefined) throw new Error("empty argv");
      const child = spawn(file, args.map(onHost), {
        cwd: opts?.workingDir === undefined ? undefined : onHost(opts.workingDir),
        env: { ...process.env, ...opts?.env },
      });
      const signal = opts?.signal;
      signal?.addEventListener("abort", () => child.kill(), { once: true });
      if (signal?.aborted) child.kill();
      const exited = new Promise<Result<ExecExit, ExecFailure>>((resolve) => {
        child.on("error", (error) => resolve(err({ kind: "transport_failed", error })));
        child.on("close", (code) =>
          resolve(signal?.aborted ? err({ kind: "disposed" }) : ok({ exitCode: code ?? 1 })),
        );
      });
      return {
        stdout: child.stdout,
        stderr: child.stderr,
        exited,
        wait: () => exited.then(unwrapExit),
        dispose: async () => {
          child.kill();
        },
      };
    },
  };
}
