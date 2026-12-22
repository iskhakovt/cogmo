import { logger } from "../logger.js";
import { finishesWithin } from "../util/finishes-within.js";
import type { CoreDeps, RuntimeDeps, SandboxDeps, SkillRunnerHandle } from "./stages.js";

/** What `cogmo serve` tears down on exit. */
export interface ServeResources {
  /** Clears the owed-event relay's timer and awaits its pass in flight. */
  owedRelay: { stop(): Promise<void> };
  /** Ends open chat streams, then drains requests for up to `drainMs`; `null` when it never started. */
  web: { close(drainMs: number): Promise<void> } | null;
  /**
   * Stops the Temporal worker once its in-flight activities finish or the
   * grace time ends, rejecting when the worker failed; `null` when it never started.
   */
  temporalWorker: { stop(): Promise<void> } | null;
  /**
   * Stops taking Inngest work and settles once in-flight runs finish, which
   * nothing bounds; `null` when the endpoint never started.
   */
  inngest: { close(): Promise<void> } | null;
  /** Closes the Temporal connection, which the worker and the publisher share. */
  temporal: { close(): Promise<void> };
  /** Ends every connector session and closes the connector server; `null` when none runs. */
  connectors: { close(): Promise<void> } | null;
  adapters: ReadonlyArray<{ channelType: string; adapter: { stop(): Promise<void> } }>;
  /** Clears the liveness registry's tick. */
  liveness: { stop(): void };
  /** Stops the sweep of coding progress streams. */
  codingStreams: { close(): void };
  mcpRegistry: { stop(): Promise<void> };
  /** Disposes the skill runner's container warm pool, tearing its containers down. */
  skills: { shutdown(): Promise<void> };
  sandbox: { shutdown(): Promise<void> } | null;
  /** Closes the skills egress proxy and gives its lock up; `null` when it is off. */
  egress: { stop(): Promise<void> } | null;
  /**
   * Marks this process's `cogmo_instances` row stopped; `null` without one.
   * Skipped when the skills pool or sandbox step didn't finish.
   */
  closeInstance: (() => Promise<void>) | null;
}

export interface ShutdownBounds {
  /** How long in-flight web requests get before their connections are closed. */
  webDrainMs: number;
  /** How long in-flight Temporal activities get once the worker stops polling. */
  temporalGraceMs: number;
  /**
   * How long in-flight Inngest runs get when the teardown closes the endpoint.
   * After a shutdown request `serve` has already drained them with no bound
   * (`runServe`); otherwise the worker ended, and they can't be trusted to
   * finish without it. A run cut short dies as in a worker death: it fails,
   * and its function's retries or `onFailure` take it from there.
   */
  inngestDrainMs: number;
  /**
   * How long the owed-event relay's pass in flight gets to finish. A publish
   * still running then is abandoned: its rows stay pending for the next
   * process, and the consumers' guards absorb a duplicate.
   */
  owedRelayMs: number;
  /** Cap on every other step, and on the web and worker steps past their grace. */
  stepMs: number;
}

export const SERVE_SHUTDOWN_BOUNDS: ShutdownBounds = {
  webDrainMs: 3_000,
  temporalGraceMs: 5_000,
  inngestDrainMs: 5_000,
  owedRelayMs: 3_000,
  stepMs: 5_000,
};

export type StepOutcome =
  | { step: string; outcome: "done" }
  | { step: string; outcome: "timed_out"; ms: number }
  | { step: string; outcome: "failed"; error: unknown }
  | { step: string; outcome: "skipped"; reason: string };

/**
 * Tear down `cogmo serve`: the owed-event relay first, so no pass starts a
 * publish once the Inngest endpoint or the Temporal connection closes; then the web
 * server, the Temporal worker and the Inngest endpoint together, so no
 * request, activity or run reaches a stopped dependency; then the liveness
 * tick, the connector server, the channel adapters concurrently, the
 * coding streams' sweep, MCP, the skills pool, the sandbox, the egress proxy
 * its skills sent through, the instance row,
 * and the Temporal connection.
 * Each step is bounded, and one that overruns or throws doesn't stop the
 * next. The instance row stays open when the skills pool or sandbox step
 * didn't finish, so the next boot reaps the containers they left; the
 * connection stays open while a worker that overran its bound may still use
 * it. A resource that never started (`null`) has no step. Never rejects;
 * returns each step's outcome, in that order.
 */
export async function shutdownServe(
  resources: ServeResources,
  bounds: ShutdownBounds,
): Promise<ReadonlyArray<StepOutcome>> {
  const {
    owedRelay,
    web,
    temporalWorker,
    inngest,
    temporal,
    connectors,
    adapters,
    liveness,
    codingStreams,
    mcpRegistry,
    skills,
    sandbox,
    egress,
    closeInstance,
  } = resources;
  const { webDrainMs, temporalGraceMs, inngestDrainMs, owedRelayMs, stepMs } = bounds;
  const relayOutcome = await stopOwedRelay(owedRelay, owedRelayMs);
  const [webOutcomes, workerOutcomes, inngestOutcomes] = await Promise.all([
    web
      ? bounded("web server", webDrainMs + stepMs, () => web.close(webDrainMs)).then((o) => [o])
      : [],
    temporalWorker
      ? bounded("temporal worker", temporalGraceMs + stepMs, () => temporalWorker.stop()).then(
          (o) => [o],
        )
      : [],
    inngest ? bounded("inngest", inngestDrainMs, () => inngest.close()).then((o) => [o]) : [],
  ]);
  // Before the adapters, so a tick while they stop can't log their `stopped`
  // as a recovery.
  const livenessOutcome = await bounded("liveness", stepMs, async () => liveness.stop());
  const connectorOutcomes = connectors
    ? [await bounded("connector server", stepMs, () => connectors.close())]
    : [];
  const adapterOutcomes = await Promise.all(
    adapters.map(({ channelType, adapter }) =>
      bounded(`${channelType} adapter`, stepMs, () => adapter.stop()),
    ),
  );
  const streamsOutcome = await bounded("coding streams", stepMs, async () => codingStreams.close());
  const mcpOutcome = await bounded("mcp", stepMs, () => mcpRegistry.stop());
  const skillsOutcome = await bounded("skills pool", stepMs, () => skills.shutdown());
  const sandboxOutcomes = sandbox
    ? [await bounded("sandbox", stepMs, () => sandbox.shutdown())]
    : [];
  const egressOutcomes = egress ? [await stopEgressListener(egress, stepMs)] : [];
  // The next boot reaps the containers of instances never marked stopped.
  const leftContainers = [skillsOutcome, ...sandboxOutcomes].some(
    ({ outcome }) => outcome !== "done",
  );
  const instanceOutcomes: StepOutcome[] = [];
  if (closeInstance && leftContainers) {
    instanceOutcomes.push({
      step: "sandbox instance",
      outcome: "skipped",
      reason: "a container teardown didn't finish; left open so the next boot reaps it",
    });
  } else if (closeInstance) {
    instanceOutcomes.push(await bounded("sandbox instance", stepMs, closeInstance));
  }
  // A worker that failed has stopped; one that timed out may still use the
  // connection, and closing it under the worker throws.
  const temporalOutcome: StepOutcome =
    workerOutcomes[0]?.outcome !== "timed_out"
      ? await bounded("temporal connection", stepMs, () => temporal.close())
      : {
          step: "temporal connection",
          outcome: "skipped",
          reason: "the worker didn't stop; left open for it",
        };
  return [
    relayOutcome,
    ...webOutcomes,
    ...workerOutcomes,
    ...inngestOutcomes,
    livenessOutcome,
    ...connectorOutcomes,
    ...adapterOutcomes,
    streamsOutcome,
    mcpOutcome,
    skillsOutcome,
    ...sandboxOutcomes,
    ...egressOutcomes,
    ...instanceOutcomes,
    temporalOutcome,
  ];
}

/**
 * What `cogmo serve` tears down, from what the bootstrap and `serve`'s own
 * stages started.
 */
export function serveResources(
  boot: Pick<CoreDeps, "runInTx" | "sandboxStore"> &
    Pick<SandboxDeps, "sandbox" | "sandboxInstanceId"> &
    Pick<RuntimeDeps, "adapters" | "liveness" | "codingStreams" | "mcpRegistry" | "owedRelay"> &
    Pick<SkillRunnerHandle, "skillRunner"> & {
      egressListener: ServeResources["egress"];
    } & { orchestration: { temporal: ServeResources["temporal"] } },
  started: {
    web: ServeResources["web"];
    connectors: ServeResources["connectors"];
    worker: ServeResources["temporalWorker"];
    inngest: ServeResources["inngest"];
  },
): ServeResources {
  const { runInTx, sandboxStore, sandboxInstanceId } = boot;
  const { web, connectors, worker, inngest } = started;
  return {
    owedRelay: boot.owedRelay,
    web,
    temporalWorker: worker,
    inngest,
    temporal: boot.orchestration.temporal,
    connectors,
    adapters: boot.adapters,
    liveness: boot.liveness,
    codingStreams: boot.codingStreams,
    mcpRegistry: boot.mcpRegistry,
    skills: boot.skillRunner,
    sandbox: boot.sandbox,
    egress: boot.egressListener,
    closeInstance: sandboxInstanceId
      ? () => runInTx((tx) => sandboxStore.closeInstance(tx, sandboxInstanceId))
      : null,
  };
}

export function logShutdownOutcomes(outcomes: ReadonlyArray<StepOutcome>): void {
  for (const outcome of outcomes) {
    switch (outcome.outcome) {
      case "done":
        logger.debug({ step: outcome.step }, "shutdown step done");
        break;
      case "timed_out":
        logger.warn({ step: outcome.step, ms: outcome.ms }, "shutdown step timed out");
        break;
      case "failed":
        logger.error({ step: outcome.step, err: outcome.error }, "shutdown step failed");
        break;
      case "skipped":
        logger.warn({ step: outcome.step, reason: outcome.reason }, "shutdown step skipped");
        break;
    }
  }
}

/**
 * Stop the owed-event relay within `ms`: `serve` does it ahead of the Inngest
 * drain on a shutdown request, and the teardown again first, where a stopped
 * relay returns at once.
 */
export function stopOwedRelay(
  relay: ServeResources["owedRelay"],
  ms: number,
): Promise<StepOutcome> {
  return bounded("owed-event relay", ms, () => relay.stop());
}

/**
 * Stops the egress listener of a boot that failed. The last thing it does
 * waits for the database, which may be why the boot failed.
 */
export function stopEgressListener(
  listener: NonNullable<ServeResources["egress"]>,
  ms: number,
): Promise<StepOutcome> {
  return bounded("skills egress proxy", ms, () => listener.stop());
}

async function bounded(step: string, ms: number, run: () => Promise<void>): Promise<StepOutcome> {
  try {
    return (await finishesWithin(Promise.try(run), ms))
      ? { step, outcome: "done" }
      : { step, outcome: "timed_out", ms };
  } catch (error) {
    return { step, outcome: "failed", error };
  }
}
