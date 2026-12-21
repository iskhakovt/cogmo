/**
 * Coding delegation: the progress streams, the per-conversation coding
 * service, the leaf functions' Temporal activities, and the orchestrator
 * functions registered when a coding-capable sandbox is configured.
 */

import { ClaudeCodeBackend } from "../agent/coding/claude.js";
import { findEndedCodingTasks } from "../agent/coding/find-ended-coding-tasks.js";
import { createCodingLeafActivities } from "../agent/coding/leaf-activities.js";
import { createCodingExecuteOrchestrator } from "../agent/coding/orchestrator.js";
import { createCodingTaskReconcile } from "../agent/coding/reconcile-on-failure.js";
import { createCodingService } from "../agent/coding/service.js";
import { CodingStreamingRegistry } from "../agent/coding/streaming-registry.js";
import {
  type CodingTaskStoreActivities,
  createCodingTaskActivities,
  createCodingTaskStoreActivities,
} from "../agent/coding/task-activities.js";
import { createCodingVerifyOrchestrator } from "../agent/coding/verify-orchestrator.js";
import { env } from "../env.js";
import type { EventPublisher } from "../inngest/durable.js";
import { inngest } from "../inngest/index.js";
import { createSandboxReaperActivities } from "../sandbox/reaper.js";
import type { SkillRunnerImpl } from "../skills/runner.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import { DEFAULT_CODING_RESOURCE_LIMITS } from "./limits.js";
import type { BootstrapOptions, CoreDeps, SandboxDeps } from "./stages.js";

export function createCodingRuntime(
  core: CoreDeps,
  sandbox: SandboxDeps,
  skillRunner: SkillRunnerImpl,
  publisher: EventPublisher,
  owedRelay: Pick<OwedEventRelay, "wake">,
  opts: BootstrapOptions,
) {
  const codingBackend = new ClaudeCodeBackend();
  const codingStreamingRegistry = CodingStreamingRegistry.create({
    endedTasks: (taskIds) =>
      findEndedCodingTasks({ runInTx: core.runInTx, store: core.codingStore }, taskIds),
    sweepIntervalMs: 10 * 60 * 1000,
  });
  const codingServiceFactory = (conversationId: string) =>
    createCodingService(
      {
        runInTx: core.runInTx,
        codingStore: core.codingStore,
        owedEvents: core.owedEventStore,
        relay: owedRelay,
        sandboxAvailable: sandbox.codingSandbox !== null,
      },
      conversationId,
    );

  // The coding leaf functions' activities (`codingLeafFunctions`) on a task's
  // terminal events: auto-register a skills-repo PR, and announce a failure
  // no run renders.
  const leafActivities = createCodingLeafActivities({
    autoRegister: {
      runInTx: core.runInTx,
      store: core.codingStore,
      agentStore: core.agentStore,
      secretsStore: core.secretsStore,
      skillRunner,
      publisher,
      skillsRepoPath: env.COGMO_SKILLS_PATH,
    },
    announce: { runInTx: core.runInTx, store: core.codingStore, publisher },
  });

  // Register the durable orchestrators and the plan run's sandbox activities
  // only when a coding-capable sandbox is configured. They branch on
  // `capabilities.workingTreeTransport`, never on which sandbox provider is
  // behind it. The database-only activities, and a sandbox release with
  // nothing to remove, are registered either way.
  // biome-ignore lint/suspicious/noExplicitAny: Inngest function types vary by trigger
  const codingFunctions: any[] = [];
  const storeActivityDeps = {
    runInTx: core.runInTx,
    store: core.codingStore,
    owedEvents: core.owedEventStore,
    relay: owedRelay,
    planStream: (taskId: string) => codingStreamingRegistry.planStream(taskId),
  };
  let taskActivities: CodingTaskStoreActivities =
    createCodingTaskStoreActivities(storeActivityDeps);
  if (sandbox.codingSandbox) {
    // Every coding function reads tasks and repos, and authenticates to
    // GitHub through the stored identity: the plan/execute orchestrators use
    // it to push dirty/unpushed worktrees to `refs/cogmo-wip/<taskId>` on
    // failure (`safeTeardownWorktree`); verify uses it to sign and push.
    const repoDeps = {
      runInTx: core.runInTx,
      store: core.codingStore,
      secretsStore: core.secretsStore,
    };
    const octokit = opts.octokitFactory && { octokitFactory: opts.octokitFactory };
    // What every orchestrator that runs a task in a sandbox shares.
    const sandboxTaskDeps = {
      ...repoDeps,
      sandbox: sandbox.codingSandbox,
      devbaseImage: env.COGMO_DEVBASE_IMAGE,
      defaultResourceLimits: DEFAULT_CODING_RESOURCE_LIMITS,
      taskTtlMs: env.CODING_TASK_IDLE_TTL_MINUTES * 60 * 1000,
      askpassBaseDir: env.SANDBOX_ASKPASS_DIR,
      ...(opts.codingAuthOverride && { loadCodingSandboxEnv: opts.codingAuthOverride }),
    };
    const orchestratorDeps = {
      ...sandboxTaskDeps,
      backend: codingBackend,
      worktreesDir: env.COGMO_WORKTREES_DIR,
      openExecuteStream: async (taskId: string) => codingStreamingRegistry.executeStream(taskId),
    };
    codingFunctions.push(createCodingExecuteOrchestrator(orchestratorDeps, inngest, publisher));
    // The plan run's activities (`codingTaskFunctions`), each loading what it
    // needs by task id.
    taskActivities = createCodingTaskActivities({
      ...sandboxTaskDeps,
      ...storeActivityDeps,
      backend: codingBackend,
      worktreesDir: env.COGMO_WORKTREES_DIR,
    });
    codingFunctions.push(
      createCodingVerifyOrchestrator(
        {
          ...sandboxTaskDeps,
          ...octokit,
          presubmit: {
            skillRunner,
            skillsRepoPath: env.COGMO_SKILLS_PATH,
            releaseVersion: env.VERSION,
          },
        },
        inngest,
        publisher,
      ),
    );

    // Subscribes to `inngest/function.failed` and flips any non-terminal
    // `coding_tasks` row whose function id matches a coding orchestrator
    // to `failed`. Covers the worker-disconnect class that the in-worker
    // `try/catch` and per-function `onFailure` both miss — see
    // design/coding-delegation.md → Worker-death reconciliation.
    codingFunctions.push(
      createCodingTaskReconcile(
        { runInTx: core.runInTx, store: core.codingStore, publisher },
        inngest,
      ),
    );
  }

  const coding = sandbox.codingSandbox !== null;
  const { sandboxDocker, sandboxInstanceId, sandboxVolumeNameLock } = sandbox;
  const codingActivities = {
    ...leafActivities,
    ...taskActivities,
    // Sandbox reaper — runs every minute, kills TTL-expired containers,
    // discovers orphans tagged with dead instance ids, marks stale DB rows
    // exited. See `src/sandbox/reaper.ts`.
    ...createSandboxReaperActivities(
      coding && sandboxDocker && sandboxInstanceId && sandboxVolumeNameLock
        ? {
            docker: sandboxDocker,
            store: core.sandboxStore,
            runInTx: core.runInTx,
            instanceId: sandboxInstanceId,
            volumeNameLock: sandboxVolumeNameLock,
          }
        : null,
    ),
  };

  return { codingStreamingRegistry, codingServiceFactory, codingFunctions, codingActivities };
}
