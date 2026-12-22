/**
 * Runs `src/main.ts` as a subprocess with no environment beyond `PATH` and
 * `NODE_ENV`: each command group reaches its own tree, the built-in commands
 * parse without a configured runtime, logs reach the stream picked for the
 * command, and output reaches a pipe whole. Every case exits before a handler
 * needs the database.
 */

import { spawn } from "node:child_process";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generateMasterKey } from "./secrets/encryption.js";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

const EXIT_LINE = "logged on exit";

/**
 * Preloaded ahead of `src/main.ts`: logs {@link EXIT_LINE} through `logger`
 * as the command exits, after the entrypoint has chosen where logs go. Every
 * command that logs on its own needs Postgres, which this tier doesn't run.
 */
const LOG_ON_EXIT = `data:text/javascript,${encodeURIComponent(`
  import { logger } from ${JSON.stringify(new URL("logger.ts", import.meta.url).href)};
  const exit = process.exit;
  process.exit = (code) => {
    logger.info(${JSON.stringify(EXIT_LINE)});
    return exit(code);
  };
`)}`;

interface Exit {
  code: number | null;
  stdout: string;
  stderr: string;
}

function cogmo(...args: string[]): Promise<Exit> {
  return launch([], {}, args);
}

/** More than a pipe holds, so most of it is still queued when the command returns. */
const PIPED_BYTES = 8 * 1024 * 1024;

/** Preloaded ahead of `src/main.ts`: writes {@link PIPED_BYTES} to stdout and to stderr. */
const WRITE_BIG = `data:text/javascript,${encodeURIComponent(`
  process.stdout.write("x".repeat(${PIPED_BYTES}));
  process.stderr.write("x".repeat(${PIPED_BYTES}));
`)}`;

/** The variables `src/env.ts` requires, none of them reached by the cases that use it. */
const RUNTIME_ENV = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://cogmo@127.0.0.1:1/cogmo",
  HINDSIGHT_URL: "http://127.0.0.1:1",
  HINDSIGHT_API_KEY: "unused",
  INNGEST_BASE_URL: "http://127.0.0.1:1",
  TEMPORAL_ADDRESS: "127.0.0.1:1",
  COGMO_SKILLS_PATH: "/nonexistent/skills",
};

/** `cogmo` with {@link LOG_ON_EXIT} preloaded, under `NODE_ENV=nodeEnv`. */
function cogmoLogging(nodeEnv: string, ...args: string[]): Promise<Exit> {
  return launch(["--import", LOG_ON_EXIT], { NODE_ENV: nodeEnv }, args);
}

function launch(
  nodeArgs: readonly string[],
  env: Readonly<Record<string, string>>,
  args: readonly string[],
): Promise<Exit> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ["--import", "tsx", ...nodeArgs, "src/main.ts", ...args], {
      cwd: PACKAGE_ROOT,
      env: { PATH: process.env.PATH, ...env },
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Each group, a command line reaching into its tree, and what only that tree's help shows. */
const GROUPS: ReadonlyArray<readonly [string, readonly string[], string]> = [
  ["provider", ["set", "--help"], "--cache-dialect"],
  ["model", ["add", "--help"], "--max-output"],
  ["subagent", ["add", "--help"], "--system-prompt"],
  ["image-provider", ["add", "--help"], "--cfg-scale"],
  ["image-model", ["add", "--help"], "--model-string"],
  ["skills", ["run", "--help"], "<jsonInputs>"],
  ["coding", ["cancel", "--help"], "<task-id>"],
  ["temporal", ["rebuild", "--help"], "empty Temporal namespace"],
  ["migrate-memories", ["--help"], "[bankId]"],
  ["backfill", ["profile-class", "--help"], "--tag"],
  ["migrate-skills-remote", ["--help"], "skills repo"],
];

describe.concurrent("cogmo entrypoint", { timeout: 60_000 }, () => {
  it.each(GROUPS)("dispatches `%s` to its own command tree", async (group, argv, marker) => {
    const { code, stdout } = await cogmo(group, ...argv);

    expect(code).toBe(0);
    expect(stdout).toMatch(new RegExp(`^cogmo ${group}\\b`));
    expect(stdout).toContain(marker);
  });

  it("lists every command in its help", async () => {
    const { code, stdout } = await cogmo("--help");

    expect(code).toBe(0);
    const groups = GROUPS.map(([group]) => group);
    for (const name of ["serve", "seed", "setup", "gen-key", "web-token", ...groups]) {
      expect(stdout).toContain(`- ${name} - `);
    }
  });

  it("suggests the command a typo meant", async () => {
    const { code, stderr } = await cogmo("provder");

    expect(code).toBe(2);
    expect(stderr).toContain("Did you mean provider?");
  });

  it("prints a master key", async () => {
    const { code, stdout } = await cogmo("gen-key");

    expect(code).toBe(0);
    expect(stdout).toMatch(/^COGMO_MASTER_KEY=\S+$/m);
  });

  it.each(["production", "development"])(
    "logs a command to stderr, leaving stdout to its output (NODE_ENV=%s)",
    async (nodeEnv) => {
      const { code, stdout, stderr } = await cogmoLogging(nodeEnv, "gen-key");

      expect(code).toBe(0);
      expect(stdout).toMatch(/^COGMO_MASTER_KEY=\S+$/m);
      expect(stdout).not.toContain(EXIT_LINE);
      expect(stderr).toContain(EXIT_LINE);
    },
  );

  it("logs `serve` to stdout", async () => {
    const { code, stdout, stderr } = await cogmoLogging("production", "serve", "--help");

    expect(code).toBe(0);
    expect(stdout).toContain(EXIT_LINE);
    expect(stderr).not.toContain(EXIT_LINE);
  });

  it("delivers every byte written to a pipe before exiting", async () => {
    const { code, stdout, stderr } = await launch(["--import", WRITE_BIG], {}, ["gen-key"]);

    expect(code).toBe(0);
    expect(stdout.indexOf("COGMO_MASTER_KEY=")).toBe(PIPED_BYTES);
    expect(stderr.slice(0, PIPED_BYTES)).toBe("x".repeat(PIPED_BYTES));
  });

  it("delivers piped output, then leaves a throwing command to Node's fatal-error handling", async () => {
    // Without a configured runtime, loading the data layer throws.
    const { code, stdout, stderr } = await launch(["--import", WRITE_BIG], {}, [
      "subagent",
      "list",
    ]);

    expect(code).toBe(1);
    expect(stdout).toBe("x".repeat(PIPED_BYTES));
    expect(stderr.slice(0, PIPED_BYTES)).toBe("x".repeat(PIPED_BYTES));
    expect(stderr).toContain("Error: Invalid environment variables");
    expect(stderr).toMatch(/\n\s+at .*env\.ts:\d+/);
    expect(stderr).toContain(`Node.js ${process.version}`);
  });

  it("exits with the command's code while a reader holds its pipe without reading", async () => {
    // `web-token` without the master key fails with 1.
    const proc = spawn(
      process.execPath,
      ["--import", "tsx", "--import", WRITE_BIG, "src/main.ts", "web-token"],
      { cwd: PACKAGE_ROOT, env: { PATH: process.env.PATH } },
    );
    const exited = new Promise<number | null>((resolve) => proc.on("exit", resolve));
    const stuck = setTimeout(20_000).then(() => "still running");
    try {
      expect(await Promise.race([exited, stuck])).toBe(1);
    } finally {
      proc.kill("SIGKILL");
      proc.stdout.destroy();
      proc.stderr.destroy();
    }
  });

  it("fails non-interactive setup on missing settings", async () => {
    const { code, stderr } = await launch(
      [],
      { ...RUNTIME_ENV, COGMO_MASTER_KEY: generateMasterKey() },
      ["setup", "--non-interactive"],
    );

    expect(stderr).toContain("COGMO_LLM_PROVIDER_TYPE is required");
    expect(code).toBe(1);
  });

  it("refuses to print a web token without the master key", async () => {
    const { code, stderr } = await cogmo("web-token");

    expect(code).toBe(1);
    expect(stderr).toContain("COGMO_MASTER_KEY is required");
  });

  it("rejects an unknown setup --reset scope before setup runs", async () => {
    const { code, stderr } = await cogmo("setup", "--reset", "bogus");

    expect(code).toBe(2);
    expect(stderr).toContain(
      "Invalid value 'bogus'. Expected one of: 'secrets', 'channels', 'all'",
    );
  });

  it("documents setup's options", async () => {
    const { code, stdout } = await cogmo("setup", "--help");

    expect(code).toBe(0);
    expect(stdout).toContain("--reset <scope>");
    expect(stdout).toContain("--non-interactive");
  });
});
