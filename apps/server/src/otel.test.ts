import { spawn } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tsupOptions } from "../tsup.config.js";
import { expectDefined } from "./test/assertions.js";

/**
 * `otel.ts` the way the image runs it: bundled with the production tsup
 * options, then preloaded by `node --import ./otel.js` in front of an ESM
 * entry that imports `logger.ts` (`test/otel-pino-probe.ts`). Only a real
 * process shows whether the ESM `import pino` is patched: an in-process
 * test has its modules loaded by Vitest before any hook could register.
 * The OTLP endpoint is a local server that keeps every export it receives.
 */

/** The probe's synthetic Bot API token secret; never a real token. */
const FAKE_SECRET = "AAFake-TokenForTests_0123456789abcdef";

/** A full bundle; generous so a loaded runner doesn't fail it on time. */
const BUILD_TIMEOUT_MS = 120_000;

interface ProbeRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

const received = new Map<string, Buffer[]>();
const collector = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const path = req.url ?? "";
    received.set(path, [...(received.get(path) ?? []), Buffer.concat(chunks)]);
    res.writeHead(200, { "content-type": "application/x-protobuf" }).end();
  });
});

let outDir: string;
let run: ProbeRun;

function runProbe(endpoint: string): Promise<ProbeRun> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import", "./otel.js", "./otel-pino-probe.js"], {
      cwd: outDir,
      env: { NODE_ENV: "production", OTEL_EXPORTER_OTLP_ENDPOINT: endpoint },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", fail);
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

beforeAll(async () => {
  outDir = await mkdtemp(join(tmpdir(), "cogmo-otel-"));
  const { onSuccess: _wasmChild, ...options } = tsupOptions(outDir);
  await build({
    ...options,
    entry: { otel: "src/otel.ts", "otel-pino-probe": "src/test/otel-pino-probe.ts" },
    silent: true,
  });
  // The bundles import their dependencies by bare specifier, resolved from
  // the server package's `node_modules` as in the image; `type: module` is
  // the server package's own.
  await symlink(resolve("node_modules"), join(outDir, "node_modules"), "dir");
  await writeFile(join(outDir, "package.json"), JSON.stringify({ type: "module" }));

  await new Promise<void>((listening) => collector.listen(0, "127.0.0.1", listening));
  const { port } = collector.address() as AddressInfo;
  run = await runProbe(`http://127.0.0.1:${port}`);
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
  collector.close();
  await rm(outDir, { recursive: true, force: true });
});

/** The probe's one log line, parsed. */
function probeLine(): Record<string, unknown> {
  expect(run.code, run.stderr).toBe(0);
  const lines = run.stdout.trim().split("\n");
  expect(lines).toHaveLength(1);
  const parsed: unknown = JSON.parse(expectDefined(lines[0], "log line"));
  if (typeof parsed !== "object" || parsed === null) throw new Error("log line is not an object");
  return Object.fromEntries(Object.entries(parsed));
}

/** A W3C trace or span id of `hexChars` lowercase hex digits, as raw bytes; throws on anything else. */
function idBytes(value: unknown, hexChars: number): Buffer {
  if (typeof value !== "string" || !new RegExp(`^[0-9a-f]{${hexChars}}$`).test(value)) {
    throw new Error(`not a ${hexChars}-digit hex id: ${String(value)}`);
  }
  return Buffer.from(value, "hex");
}

/** Every body exported to one OTLP path, joined. Protobuf carries strings and ids as raw bytes. */
function exported(path: string): Buffer {
  return Buffer.concat(received.get(path) ?? []);
}

describe("otel.ts preloaded with --import", () => {
  it("puts the active span's trace_id and span_id on a pino line", () => {
    const line = probeLine();

    expect(line).toMatchObject({
      msg: "inside span",
      trace_id: expect.stringMatching(/^[0-9a-f]{32}$/),
      span_id: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
  });

  it("exports the span the line names", () => {
    const line = probeLine();
    const traces = exported("/v1/traces");

    expect(traces.includes(idBytes(line.trace_id, 32))).toBe(true);
    expect(traces.includes(idBytes(line.span_id, 16))).toBe(true);
  });

  it("redacts the bot token on the line and in the exported log record", () => {
    const line = probeLine();
    const logs = exported("/v1/logs");

    expect(line.url).toBe("https://api.telegram.org/bot<redacted>/getMe");
    expect(run.stdout).not.toContain(FAKE_SECRET);
    expect(logs.includes("bot<redacted>")).toBe(true);
    expect(logs.includes(FAKE_SECRET)).toBe(false);
  });
});
