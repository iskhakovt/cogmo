/**
 * Bootstrap entry. `cogmo serve` and the integration harness call `bootstrap`,
 * which checks the sandbox's Docker daemons (`checkSandboxDaemons`), then runs
 * the four stages in `src/boot/`: `bootstrapCore` →
 * `bootstrapSandbox` → `bootstrapSkillRunner` → `bootstrapRuntime`. One-shot
 * CLIs (`cogmo skills`, `cogmo migrate-memories`, `cogmo backfill`) call only
 * the stages they need. See `src/main.ts` for the dispatch.
 */

import type Docker from "dockerode";
import { checkS3Bucket, independentProbeContext, runBootChecks } from "./boot/checks.js";
import { bootstrapCore } from "./boot/core.js";
import { verifyHindsight } from "./boot/memory.js";
import { bootstrapRuntime, temporalFunctions } from "./boot/runtime.js";
import { bootstrapSandbox, checkSandboxDaemons } from "./boot/sandbox.js";
import { SERVE_SHUTDOWN_BOUNDS, stopEgressListener } from "./boot/shutdown.js";
import { bootstrapSkillRunner } from "./boot/skills.js";
import type { BootstrapOptions, CoreDeps, ServeCoreDeps } from "./boot/stages.js";
import {
  type CheckedTemporal,
  connectOrchestration,
  createOrchestration,
  refuseOtherNamespace,
  temporalTarget,
} from "./boot/temporal.js";
import { env } from "./env.js";
import { logger } from "./logger.js";
import type { TemporalConnection } from "./temporal/client.js";

export { bootstrapCore } from "./boot/core.js";
export { verifyHindsight } from "./boot/memory.js";
export { bootstrapCliSandbox } from "./boot/sandbox.js";
export { bootstrapSkillRunner } from "./boot/skills.js";
export type { BootstrapOptions } from "./boot/stages.js";

/**
 * Probe the dependencies `cogmo serve` needs before it takes traffic, and
 * return the Temporal connection its check opened. Runs in `bootstrap`, not
 * `bootstrapCore`, so one-shot CLIs don't wait on dependencies they may never
 * touch.
 */
async function verifyDependencies(core: CoreDeps): Promise<CheckedTemporal> {
  const checked: { temporal: CheckedTemporal | null } = { temporal: null };
  await closingOnFailure(checked, () =>
    runBootChecks(independentProbeContext(), [
      (context) =>
        checkS3Bucket(core.s3Client, { bucket: env.S3_BUCKET, region: env.S3_REGION }, context),
      (context) => verifyHindsight(core, context),
      async (context) => {
        checked.temporal = await connectOrchestration(temporalTarget(), context);
      },
    ]),
  );
  if (checked.temporal === null) throw new Error("boot checks passed without the temporal check");
  return checked.temporal;
}

/**
 * Run `work`, closing the Temporal connection `held` holds when it fails, so
 * a boot that stops part-way leaves no native connection keeping the process
 * alive.
 */
async function closingOnFailure<T>(
  held: { temporal: TemporalConnection | null },
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (err) {
    await held.temporal?.close().catch((closeErr: unknown) => {
      logger.warn({ err: closeErr }, "closing the temporal connection of a failed boot failed");
    });
    throw err;
  }
}

/**
 * Stage 1 as `cogmo serve` runs it: the data layer, and the process's one
 * `serve_instances` row. One-shot CLIs call `bootstrapCore`, which inserts none.
 */
async function bootstrapServeCore(opts: BootstrapOptions): Promise<ServeCoreDeps> {
  const core = await bootstrapCore(opts);
  const serveInstanceId = await core.runInTx((tx) => core.serveStore.insertInstance(tx));
  return { ...core, serveInstanceId };
}

/** Aggregate bootstrap — wires every stage together. */
export async function bootstrap(opts: BootstrapOptions = {}) {
  // Before stage 1 migrates the database, which the previous release can't undo.
  const docker = await checkSandboxDaemons(opts);
  const core = await bootstrapServeCore(opts);
  const held = { temporal: await verifyDependencies(core) };
  return closingOnFailure(held, () => bootstrapStages(core, held.temporal, docker, opts));
}

async function bootstrapStages(
  core: ServeCoreDeps,
  temporal: CheckedTemporal,
  docker: Docker | null,
  opts: BootstrapOptions,
) {
  // Before anything acts on the work, which another namespace may be running.
  await refuseOtherNamespace({ runInTx: core.runInTx, store: core.agentStore }, temporal);
  const orchestration = createOrchestration(temporal, temporalFunctions());
  const sandbox = await bootstrapSandbox(core, docker, opts);
  const { skillRunner, egress } = await bootstrapSkillRunner(
    core,
    { invoke: sandbox.sandbox, register: sandbox.sandbox },
    { reapWasmChildren: true },
    opts,
  );
  // Before the runtime, whose liveness registry reads the listener's state.
  const egressListener = egress?.listen(core.serveInstanceId) ?? null;
  const runtime = await bootstrapRuntime(
    core,
    sandbox,
    { skillRunner, egressListener },
    orchestration,
    opts,
  ).catch(async (err: unknown) => {
    if (egressListener) await stopEgressListener(egressListener, SERVE_SHUTDOWN_BOUNDS.stepMs);
    throw err;
  });

  // Spread every stage so any field added to a stage interface flows
  // through to callers without touching the aggregate. `skillRunner` and
  // `orchestration` are added explicitly because they're not on any stage
  // shape: each returns from its own factory.
  return {
    ...core,
    ...sandbox,
    ...runtime,
    skillRunner,
    egressListener,
    orchestration,
  };
}
