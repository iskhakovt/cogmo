/** `cogmo` as a deployment runs it: `src/main.ts` in a process of its own, on the integration stack. */

import { type ChildProcess, spawn } from "node:child_process";
import { err, ok } from "neverthrow";
import { inject, vi } from "vitest";
import { onFreePort } from "./free-port.js";

export interface CogmoExit {
  code: number | null;
  /** Whether the test ended it, through `kill()`. */
  killed: boolean;
  stdout: string;
  stderr: string;
}

export interface CogmoProcess {
  /** Everything written to stdout and stderr so far. */
  output(): string;
  /** Resolves once the output holds `text`; rejects when the process ends first. */
  logged(text: string): Promise<void>;
  /** End it as a crash does, and wait until it is gone. */
  kill(): Promise<void>;
  exited: Promise<CogmoExit>;
}

/**
 * Start `cogmo <args>` over this file's environment and `env`. A `serve` that
 * is to finish booting needs a web port of its own: {@link startServe}.
 */
export async function startCogmo(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<CogmoProcess> {
  const proc: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/main.ts", ...args], {
    env: {
      ...process.env,
      HINDSIGHT_URL: inject("hindsightUrl"),
      HINDSIGHT_API_KEY: inject("hindsightApiKey"),
      MODEL_CATALOG_URL: "off",
      WEB_HOST: "127.0.0.1",
      DEBOUNCE_IDLE_SECONDS: "0",
      DEBOUNCE_MAXWAIT_SECONDS: "0",
      LOG_LEVEL: "info",
      ...env,
    },
  });
  let killed = false;
  let stdout = "";
  let stderr = "";
  proc.stdout?.on("data", (chunk) => {
    stdout += chunk;
  });
  proc.stderr?.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise<CogmoExit>((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, killed, stdout, stderr }));
  });
  const output = () => stdout + stderr;
  return {
    output,
    async logged(text) {
      const seen = vi.waitFor(
        () => {
          if (!output().includes(text)) throw new Error(`"${text}" not logged:\n${output()}`);
        },
        { timeout: 60_000, interval: 50 },
      );
      await Promise.race([
        seen,
        exited.then(({ code }) => {
          if (!output().includes(text)) {
            throw new Error(`cogmo exited ${code} before "${text}":\n${output()}`);
          }
        }),
      ]);
    },
    async kill() {
      killed = true;
      proc.kill("SIGKILL");
      await exited;
    },
    exited,
  };
}

/** Print what `serve` said if it ends unasked: its test sees only what is missing. */
export function printEarlyExit(serve: CogmoProcess): void {
  void serve.exited.then(({ code, killed }) => {
    if (!killed) console.error(`cogmo serve exited ${code} on its own:\n${serve.output()}`);
  });
}

/**
 * Start `cogmo serve` and wait until it takes requests, the last step of its
 * boot that can fail on a port. When something took its port first, another
 * `serve` starts on the same database, and `output()` holds what both said.
 */
export async function startServe(env: Readonly<Record<string, string>>): Promise<CogmoProcess> {
  let earlier = "";
  return onFreePort(async (port) => {
    const serve = await startCogmo(["serve"], { ...env, WEB_PORT: String(port) });
    try {
      await serve.logged("web server listening");
    } catch (error) {
      await serve.kill();
      const output = serve.output();
      if (!output.includes(`EADDRINUSE: address already in use 127.0.0.1:${port}`)) throw error;
      earlier += output;
      return err({ kind: "port_taken", output });
    }
    printEarlyExit(serve);
    return ok({ ...serve, output: () => earlier + serve.output() });
  });
}

/** Run `cogmo <args>` to its end. */
export async function runCogmo(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<CogmoExit> {
  return (await startCogmo(args, env)).exited;
}
