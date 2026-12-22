/** `cogmo` as a deployment runs it: `src/main.ts` in a process of its own, on the integration stack. */

import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { inject, vi } from "vitest";

export interface CogmoExit {
  code: number | null;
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

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address === null || typeof address === "string") throw new Error("no port assigned");
  return address.port;
}

/** Start `cogmo <args>` over this file's environment and `env`. */
export async function startCogmo(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<CogmoProcess> {
  const proc: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/main.ts", ...args], {
    env: {
      ...process.env,
      HINDSIGHT_URL: inject("hindsightUrl"),
      HINDSIGHT_API_KEY: inject("hindsightApiKey"),
      INNGEST_DEV: "true",
      MODEL_CATALOG_URL: "off",
      WEB_HOST: "127.0.0.1",
      WEB_PORT: String(await freePort()),
      DEBOUNCE_IDLE_SECONDS: "0",
      DEBOUNCE_MAXWAIT_SECONDS: "0",
      LOG_LEVEL: "info",
      ...env,
    },
  });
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
    proc.on("close", (code) => resolve({ code, stdout, stderr }));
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
      proc.kill("SIGKILL");
      await exited;
    },
    exited,
  };
}

/** Run `cogmo <args>` to its end. */
export async function runCogmo(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<CogmoExit> {
  return (await startCogmo(args, env)).exited;
}
