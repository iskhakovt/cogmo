import { spawn } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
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
 * Each run's OTLP endpoint is a local server that keeps every export it
 * receives. The probe runs as configured by default, with blank lists of
 * logs exporters and resource detectors, and with OTLP log export opted into
 * and a `host.name` set.
 */

/** The probe's synthetic Bot API token secret; never a real token. */
const FAKE_SECRET = "AAFake-TokenForTests_0123456789abcdef";

/** A synthetic credential on the probe's command line, as `cogmo provider add` takes one. */
const ARGV_SECRET = "sk-fake-argv-0123456789abcdef";

/** An operator's `host.name`, which the resource keeps over the detected one. */
const HOST_NAME = "probe-host-0a1b";

/** A full bundle; generous so a loaded runner doesn't fail it on time. */
const BUILD_TIMEOUT_MS = 120_000;

interface ProbeRun {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Every body the endpoint received, by request path. */
  received: ReadonlyMap<string, readonly Buffer[]>;
}

let outDir: string;
let byDefault: ProbeRun;
let blankExporters: ProbeRun;
let logsExported: ProbeRun;
let egress: ProbeRun;
/** The headers of what the egress probe's upstream received, by path. */
const egressUpstream = new Map<string, IncomingHttpHeaders>();

/** Run a probe once against a fresh local OTLP endpoint, with `env` added to its environment. */
async function runProbe(
  env: Record<string, string>,
  probe: { entry: string; argument: string } = { entry: "otel-pino-probe", argument: ARGV_SECRET },
): Promise<ProbeRun> {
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
  await new Promise<void>((listening) => collector.listen(0, "127.0.0.1", listening));
  const { port } = collector.address() as AddressInfo;
  try {
    const { code, stdout, stderr } = await new Promise<Omit<ProbeRun, "received">>((done, fail) => {
      const args = ["--import", "./otel.js", `./${probe.entry}.js`, probe.argument];
      const child = spawn(process.execPath, args, {
        cwd: outDir,
        env: {
          NODE_ENV: "production",
          OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        err += chunk.toString();
      });
      child.on("error", fail);
      child.on("close", (exitCode) => done({ code: exitCode, stdout: out, stderr: err }));
    });
    return { code, stdout, stderr, received };
  } finally {
    collector.close();
  }
}

beforeAll(async () => {
  outDir = await mkdtemp(join(tmpdir(), "cogmo-otel-"));
  const { onSuccess: _wasmChild, ...options } = tsupOptions(outDir);
  await build({
    ...options,
    // The options above are the whole build: `tsup.config.ts` would add its
    // own, the wasm child's build among them.
    config: false,
    entry: {
      otel: "src/otel.ts",
      "otel-pino-probe": "src/test/otel-pino-probe.ts",
      "otel-egress-probe": "src/test/otel-egress-probe.ts",
    },
    silent: true,
  });
  // The bundles import their dependencies by bare specifier, resolved from
  // the server package's `node_modules` as in the image; `type: module` is
  // the server package's own.
  await symlink(resolve("node_modules"), join(outDir, "node_modules"), "dir");
  await writeFile(join(outDir, "package.json"), JSON.stringify({ type: "module" }));

  const upstream = createServer((req, res) => {
    egressUpstream.set(req.url ?? "", req.headers);
    res.end("hello");
  });
  await new Promise<void>((listening) => upstream.listen(0, "127.0.0.1", listening));
  const { port } = upstream.address() as AddressInfo;

  [byDefault, blankExporters, logsExported, egress] = await Promise.all([
    runProbe({}),
    runProbe({ OTEL_LOGS_EXPORTER: " , ", OTEL_NODE_RESOURCE_DETECTORS: " " }),
    runProbe({ OTEL_LOGS_EXPORTER: "otlp", OTEL_RESOURCE_ATTRIBUTES: `host.name=${HOST_NAME}` }),
    runProbe({}, { entry: "otel-egress-probe", argument: String(port) }),
  ]);
  upstream.close();
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
  await rm(outDir, { recursive: true, force: true });
});

/** The probe's one log line, parsed. */
function probeLine(run: ProbeRun): Record<string, unknown> {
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

/** Every body one run exported to one OTLP path, joined. Protobuf carries strings and ids as raw bytes. */
function exported(run: ProbeRun, path: string): Buffer {
  return Buffer.concat(run.received.get(path) ?? []);
}

describe("otel.ts preloaded with --import", () => {
  it("leaves what a skill sends through the egress proxy out of the traces, and the trace out of it", () => {
    expect(egress.code, egress.stderr).toBe(0);
    const traces = exported(egress, "/v1/traces");

    expect(traces.includes("otel-egress-probe")).toBe(true);
    expect(traces.includes("planted")).toBe(false);
    expect(traces.includes("upstream.test")).toBe(false);
    expect(egressUpstream.get("/planted-client")).toBeDefined();
    expect(egressUpstream.get("/planted-client")).not.toHaveProperty("traceparent");
  });

  it("puts the active span's trace_id and span_id on a pino line", () => {
    const line = probeLine(byDefault);

    expect(line).toMatchObject({
      msg: "inside span",
      trace_id: expect.stringMatching(/^[0-9a-f]{32}$/),
      span_id: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
  });

  it("exports the span the line names", () => {
    const line = probeLine(byDefault);
    const traces = exported(byDefault, "/v1/traces");

    expect(traces.includes(idBytes(line.trace_id, 32))).toBe(true);
    expect(traces.includes(idBytes(line.span_id, 16))).toBe(true);
  });

  it("redacts the bot token on the line", () => {
    const line = probeLine(byDefault);

    expect(line.url).toBe("https://api.telegram.org/bot<redacted>/getMe");
    expect(byDefault.stdout).not.toContain(FAKE_SECRET);
  });

  it("exports a Direct session close's route, never the address in its path", () => {
    probeLine(byDefault);
    const traces = exported(byDefault, "/v1/traces");

    expect(traces.includes("/api/direct/sessions/{address}")).toBe(true);
    expect(traces.includes("private-chat")).toBe(false);
  });

  it("exports no log records unless OTEL_LOGS_EXPORTER asks for them", () => {
    probeLine(byDefault);

    expect([...byDefault.received.keys()]).not.toContain("/v1/logs");
  });

  it("exports no command-line argument", () => {
    probeLine(logsExported);
    probeLine(blankExporters);

    expect(exported(logsExported, "/v1/traces").includes(ARGV_SECRET)).toBe(false);
    expect(exported(logsExported, "/v1/logs").includes(ARGV_SECRET)).toBe(false);
    expect(exported(blankExporters, "/v1/traces").includes(ARGV_SECRET)).toBe(false);
  });

  it("keeps the host.name OTEL_RESOURCE_ATTRIBUTES sets", () => {
    probeLine(logsExported);

    expect(exported(logsExported, "/v1/traces").includes(HOST_NAME)).toBe(true);
  });

  it("registers its loader hook without a deprecation warning", () => {
    probeLine(byDefault);

    expect(byDefault.stderr).not.toContain("DEP0205");
  });

  it("takes a blank OTEL_LOGS_EXPORTER list for no log export", () => {
    expect(probeLine(blankExporters)).toMatchObject({ trace_id: expect.any(String) });

    expect([...blankExporters.received.keys()]).not.toContain("/v1/logs");
  });

  it("exports the line, redacted, with OTEL_LOGS_EXPORTER=otlp", () => {
    const line = probeLine(logsExported);
    const logs = exported(logsExported, "/v1/logs");

    expect(logs.includes(idBytes(line.trace_id, 32))).toBe(true);
    expect(logs.includes("bot<redacted>")).toBe(true);
    expect(logs.includes(FAKE_SECRET)).toBe(false);
  });
});
