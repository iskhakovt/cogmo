import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateCACertificate } from "mockttp";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { tsupOptions } from "../../tsup.config.js";
import type { EgressAudit } from "../skills/egress/audit.js";
import { EgressCalls, forkEgressChild, runOnEgressChild } from "../skills/egress/child-host.js";
import { probeEgressProxy } from "../skills/egress/probe.js";
import { everyLimits } from "./egress-limits.js";

/**
 * `tsup.config.ts` against the layout the bundled skills host depends on.
 * `host.ts` forks the wasm child from `./wasm-child.mjs` relative to its
 * own module URL, so the build has to emit the child beside whichever bundle
 * the host lands in, with its Pyodide worker beside it. The child runs under
 * `--permission` with read access to its own directory and the Pyodide
 * distribution only, so neither file may import anything but Node's
 * built-ins. The egress proxy's process, forked by `egress/child-host.ts`, is
 * bundled the same way. The Temporal worker reads its prebuilt workflow bundle the same
 * way, from `./workflow-bundle.js`. Only the label-gated e2e tier runs the
 * image build, so this runs the build itself: in-process, through tsup's API,
 * so no bundled copy of the config lands beside it in the source tree.
 * Entries resolve from the cwd, which Vitest sets to the server package.
 */

/** The specifier `host.ts` resolves against its module URL in the build. */
const CHILD_SPECIFIER = "./wasm-child.mjs";

/** The child's files, which `child-bundle.ts` emits side by side. */
const CHILD_FILES = ["wasm-child.mjs", "wasm-pyodide-worker.mjs"];

/** The specifier `egress/child-host.ts` resolves against its module URL in the build. */
const EGRESS_CHILD_SPECIFIER = "./egress-child.cjs";

/** The specifier `productionWorkflowBundle` resolves against its module URL in the build. */
const WORKFLOW_BUNDLE_SPECIFIER = "./workflow-bundle.js";

/** A full bundle; generous so a loaded runner doesn't fail it on time. */
const BUILD_TIMEOUT_MS = 120_000;

let outDir: string;

beforeAll(async () => {
  outDir = await mkdtemp(join(tmpdir(), "cogmo-tsup-"));
  await build({ ...tsupOptions(outDir), silent: true });
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
  await rm(outDir, { recursive: true, force: true });
});

function emittedBundles(): ReadonlyArray<string> {
  return readdirSync(outDir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".js"))
    .map((f) => join(outDir, f));
}

/** Every module specifier a bundle imports, static or dynamic. */
function importedSpecifiers(source: string): ReadonlyArray<string> {
  return [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g)].flatMap(
    ([, specifier]) => (specifier === undefined ? [] : [specifier]),
  );
}

/**
 * The start of every dynamic `import(` argument that is not a string literal,
 * which `importedSpecifiers` cannot see. An identifier character or `.` before
 * `import` makes it another call (`py.pyimport(module)`).
 */
function computedImports(source: string): ReadonlyArray<string> {
  return [...source.matchAll(/(?<![\w$.])import\s*\(\s*(?![\s"')])/g)].map(({ index, 0: call }) =>
    source.slice(index + call.length, index + call.length + 80),
  );
}

/** `pyodide-worker.ts` loads Pyodide by path from the granted distribution. */
const PYODIDE_IMPORT = /^pathToFileURL\(join\(\w+\.pyodideDistDir, "pyodide\.mjs"\)\)\.href\)/;

describe("tsup build", () => {
  it("emits the wasm child beside every bundle that forks it", () => {
    const spawners = emittedBundles().filter((f) =>
      readFileSync(f, "utf8").includes(`"${CHILD_SPECIFIER}"`),
    );
    const missing = spawners
      .flatMap((f) =>
        CHILD_FILES.map((child) => fileURLToPath(new URL(`./${child}`, pathToFileURL(f)))),
      )
      .filter((child) => !existsSync(child))
      .map((child) => relative(outDir, child));

    expect(spawners).not.toEqual([]);
    expect(missing).toEqual([]);
  });

  it("bundles the child self-contained, its Python embedded", () => {
    const sources = CHILD_FILES.map((f) => readFileSync(join(outDir, f), "utf8"));
    const external = sources
      .flatMap(importedSpecifiers)
      .filter((specifier) => !specifier.startsWith("node:"));

    expect(external).toEqual([]);
    const computed = sources.flatMap(computedImports);
    expect(computed.filter((arg) => !PYODIDE_IMPORT.test(arg))).toEqual([]);
    expect(computed.filter((arg) => PYODIDE_IMPORT.test(arg))).toHaveLength(1);
    // `cogmo_ctx` from the skills image's source, `py/task.py` and
    // `py/install_deps.py`, inlined by the `.py` text loader.
    expect(sources[1]).toContain("class SkillError(Exception):");
    expect(sources[1]).toContain("async def call_run(");
    expect(sources[1]).toContain("class _CogmoBridge:");
    expect(sources[1]).toContain("async def _install_wheels(mount, files):");
  });

  it("emits the egress proxy's process beside the bundle that forks it", () => {
    const forkers = emittedBundles().filter((f) =>
      readFileSync(f, "utf8").includes(`"${EGRESS_CHILD_SPECIFIER}"`),
    );
    const children = forkers.map((f) =>
      fileURLToPath(new URL(EGRESS_CHILD_SPECIFIER, pathToFileURL(f))),
    );

    expect(forkers).not.toEqual([]);
    expect(children.filter((f) => !existsSync(f)).map((f) => relative(outDir, f))).toEqual([]);
  });

  it("builds an egress proxy's process that starts with no packages beside it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "egress-"));
    const socketPath = join(dir, "proxy.sock");
    const child = await forkEgressChild(join(outDir, EGRESS_CHILD_SPECIFIER), socketPath);
    try {
      const proxy = await runOnEgressChild(child, {
        socketPath,
        ca: await generateCACertificate({}),
        credentialKey: new Uint8Array(32),
        secrets: async () => new Map(),
        gate: { connections: 1, connectionsPerCredential: 1, unauthenticatedMs: 5_000 },
        tunnel: {
          limits: everyLimits({ responseBytes: 1, connectionMs: 1 }),
          dnsTimeoutMs: 1,
          connectTimeoutMs: 1,
        },
        audit: mock<EgressAudit>(),
        admit: async () => ({ kind: "missing" }),
        calls: new EgressCalls(10),
        timing: { startMs: 30_000, callMs: 1_000, stopMs: 10_000 },
        signal: new AbortController().signal,
      });

      expect(await probeEgressProxy(socketPath, 5_000)).toBe(true);
      await proxy.close();
      expect(child.exitCode).toBe(0);
    } finally {
      child.kill("SIGKILL");
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("emits the Temporal workflow bundle beside the bundle that reads it", () => {
    const readers = emittedBundles().filter((f) =>
      readFileSync(f, "utf8").includes(`"${WORKFLOW_BUNDLE_SPECIFIER}"`),
    );
    const bundles = readers.map((f) =>
      fileURLToPath(new URL(WORKFLOW_BUNDLE_SPECIFIER, pathToFileURL(f))),
    );

    expect(readers).not.toEqual([]);
    expect(bundles.filter((f) => !existsSync(f)).map((f) => relative(outDir, f))).toEqual([]);
    const code = readFileSync(join(outDir, "workflow-bundle.js"), "utf8");
    for (const workflow of ["laneWorkflow", "debounceWindowWorkflow", "cronTickWorkflow"])
      expect(code).toContain(workflow);
  });
});
