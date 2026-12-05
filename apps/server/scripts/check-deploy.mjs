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
 *   and runs the workflow code without a server. The bundler's packages are gone; that holds only while
 *   `@temporalio/worker` imports its bundler lazily, from `bundleWorkflowCode`
 *   and a worker given no bundle.
 * - The server's static import graph (`dist/index.js`), under placeholder
 *   configuration: importing it connects to nothing.
 */
import { readFileSync } from "node:fs";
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
const replays = Worker.runReplayHistories(
  { workflowBundle: { codePath: "dist/workflow-bundle.js" } },
  histories,
);
for await (const { workflowId, error } of replays) {
  if (error !== undefined) throw new Error(`replaying ${workflowId} failed`, { cause: error });
}

Object.assign(process.env, {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://check@localhost/check",
  HINDSIGHT_URL: "http://localhost:8888",
  HINDSIGHT_API_KEY: "check",
  INNGEST_BASE_URL: "http://localhost:8288",
  INNGEST_DEV: "true",
  TEMPORAL_ADDRESS: "localhost:7233",
});
await import("./dist/index.js");

console.log(
  `deploy loads: the worker ran ${histories.length} first activations, the server imported`,
);
process.exit(0);
