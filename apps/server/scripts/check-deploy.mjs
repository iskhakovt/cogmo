/**
 * Load what the image runs from a pruned deploy, so a package `prune-deploy.ts`
 * removed that something kept still needs fails the build. Run from the
 * deploy's root, so imports resolve against its `node_modules` alone:
 *
 *   node check-deploy.mjs <history.json>...
 *
 * - The Temporal worker's path in production: the native bridge, and the
 *   build's workflow bundle (`dist/workflow-bundle.js`) replayed against the
 *   first activation of each recorded history, which loads the workflow VM
 *   and runs the workflow code without a server. The bundler's packages are
 *   gone; that holds only while `@temporalio/worker` imports its bundler
 *   lazily, from `bundleWorkflowCode` and a worker given no bundle.
 * - The image's entrypoint (`node --import ./dist/otel.js dist/main.js`) with
 *   `--help`, and an OTLP endpoint set so the preload imports its exporters:
 *   the preload and the command tree's static graph.
 * - Every other module in `dist/`, and every package a `dist/` module imports
 *   dynamically or requires (`require`, tsup's `__require`, a `createRequire`
 *   one): what commands load lazily, `serve`'s chunk, the server
 *   (`index.js`), `inngest/connect` and `sharp` among them, which `--help`
 *   never reaches. Skipped: the entrypoint and the preload (run above), the
 *   workflow bundle (the workflow VM's, above), the wasm child and its worker
 *   (self-contained bundles a forked process loads; the worker's string
 *   imports are Python's), and the child bundler (imported only when running
 *   from source, so its `esbuild` isn't deployed).
 *
 * Placeholder configuration throughout: loading connects to nothing.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { historyFromJSON } from "@temporalio/common/proto-utils";
import { DefaultLogger, Runtime, Worker } from "@temporalio/worker";

const paths = process.argv.slice(2);
if (paths.length === 0) throw new Error("usage: node check-deploy.mjs <history.json>...");

/**
 * A history cut after its first workflow task starts: replaying it runs the
 * workflow's first activation and has no recorded commands to compare. The
 * histories were recorded under test interceptors the production bundle
 * doesn't carry, so a full replay would fail on them as nondeterminism;
 * `replay.test.ts` replays them whole against the test bundle.
 */
function firstActivation(path) {
  const history = historyFromJSON(JSON.parse(readFileSync(path, "utf8")));
  const started = (history.events ?? []).findIndex(
    (event) => event.workflowTaskStartedEventAttributes != null,
  );
  if (started === -1) throw new Error(`${path} has no workflow task`);
  return { workflowId: path, history: { events: history.events.slice(0, started + 1) } };
}

Runtime.install({ logger: new DefaultLogger("WARN"), shutdownSignals: [] });
const histories = paths.map(firstActivation);
const replayed = new Set();
for await (const { workflowId, error } of Worker.runReplayHistories(
  { workflowBundle: { codePath: "dist/workflow-bundle.js" } },
  histories,
)) {
  if (error !== undefined) throw new Error(`replaying ${workflowId} failed`, { cause: error });
  replayed.add(workflowId);
}
const unreplayed = paths.filter((path) => !replayed.has(path));
if (unreplayed.length > 0) throw new Error(`no replay result for ${unreplayed.join(", ")}`);

Object.assign(process.env, {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://check@localhost/check",
  HINDSIGHT_URL: "http://localhost:8888",
  HINDSIGHT_API_KEY: "check",
  INNGEST_BASE_URL: "http://localhost:8288",
  INNGEST_DEV: "true",
  TEMPORAL_ADDRESS: "localhost:7233",
  OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318",
});
execFileSync(process.execPath, ["--import", "./dist/otel.js", "dist/main.js", "--help"], {
  stdio: ["ignore", "ignore", "inherit"],
});

const SKIPPED = new Set([
  "main.js",
  "otel.js",
  "workflow-bundle.js",
  "wasm-child.mjs",
  "wasm-pyodide-worker.mjs",
]);
const modules = readdirSync("dist").filter(
  (file) => /\.m?js$/.test(file) && !SKIPPED.has(file) && !file.startsWith("child-bundle-"),
);
// Each package by the loader that names it: a package can expose different
// files under its `import` and `require` conditions, so a `require` is probed
// as one, from the file that makes it.
const packages = new Map(
  [...modules, "main.js"].flatMap((file) =>
    [
      ...readFileSync(`dist/${file}`, "utf8").matchAll(
        /(\bimport|require)\(\s*"([^"./][^"]*)"\s*\)/g,
      ),
    ].map(([, loader, specifier]) => [`${loader} ${specifier}`, { loader, specifier, file }]),
  ),
);
for (const file of modules) await import(`./dist/${file}`);
for (const { loader, specifier, file } of packages.values()) {
  if (loader === "import") await import(specifier);
  else createRequire(new URL(`./dist/${file}`, import.meta.url))(specifier);
}

console.log(
  `deploy loads: the worker ran ${replayed.size} first activations; the entrypoint, ` +
    `${modules.length} dist modules and ${packages.size} packages imported lazily or required loaded`,
);
process.exit(0);
