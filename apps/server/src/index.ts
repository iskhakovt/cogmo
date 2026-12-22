/**
 * Bootstrap entry. `cogmo serve` and the integration harness call `bootstrap`,
 * which runs the four stages in `src/boot/`: `bootstrapCore` →
 * `bootstrapSandbox` → `bootstrapSkillRunner` → `bootstrapRuntime`. One-shot
 * CLIs (`cogmo skills`, `cogmo migrate-memories`, `cogmo backfill`) call only
 * the stages they need. See `src/main.ts` for the dispatch.
 */

import {
  checkInngestAuth,
  checkS3Bucket,
  independentProbeContext,
  runBootChecks,
} from "./boot/checks.js";
import { bootstrapCore } from "./boot/core.js";
import { verifyHindsight } from "./boot/memory.js";
import { bootstrapRuntime, temporalFunctions } from "./boot/runtime.js";
import { bootstrapSandbox } from "./boot/sandbox.js";
import { SERVE_SHUTDOWN_BOUNDS, stopEgressListener } from "./boot/shutdown.js";
import { bootstrapSkillRunner } from "./boot/skills.js";
import type { BootstrapOptions, CoreDeps, ServeCoreDeps } from "./boot/stages.js";
import { connectOrchestration, createOrchestration, temporalTarget } from "./boot/temporal.js";
import { env } from "./env.js";
import { inngest } from "./inngest/index.js";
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
 * `bootstrapCore`, so one-shot CLIs neither wait on dependencies they may
 * never touch nor need Inngest keys.
 */
async function verifyDependencies(core: CoreDeps): Promise<TemporalConnection> {
  const checked: { temporal: TemporalConnection | null } = { temporal: null };
  await closingOnFailure(checked, () =>
    runBootChecks(independentProbeContext(), [
      (context) =>
        checkS3Bucket(core.s3Client, { bucket: env.S3_BUCKET, region: env.S3_REGION }, context),
      (context) => verifyHindsight(core, context),
      (context) =>
        checkInngestAuth(
          { fetch, ...context },
          {
            baseUrl: env.INNGEST_BASE_URL,
            dev: env.INNGEST_DEV,
            eventKey: env.INNGEST_EVENT_KEY,
            signingKey: env.INNGEST_SIGNING_KEY,
          },
        ),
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
  const core = await bootstrapServeCore(opts);
  const held = { temporal: await verifyDependencies(core) };
  return closingOnFailure(held, () => bootstrapStages(core, held.temporal, opts));
}

async function bootstrapStages(
  core: ServeCoreDeps,
  temporal: TemporalConnection,
  opts: BootstrapOptions,
) {
  const orchestration = createOrchestration(temporal, temporalFunctions());
  const sandbox = await bootstrapSandbox(core, opts);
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
  // through to callers without touching the aggregate. `inngest`,
  // `skillRunner` and `orchestration` are added explicitly because they're
  // not on any stage shape (the inngest client is a module-level singleton;
  // the skill runner and the orchestration return from their own factories).
  return {
    ...core,
    ...sandbox,
    ...runtime,
    inngest,
    skillRunner,
    egressListener,
    orchestration,
  };
}
