/**
 * Coding delegation: the progress streams, the per-conversation coding
 * service, and the Temporal activities of the coding runs and the leaf
 * functions, the runs' sandbox activities registered when a coding-capable
 * sandbox is configured.
 */

import { ClaudeCodeBackend } from "../agent/coding/claude.js";
import { findEndedCodingTasks } from "../agent/coding/find-ended-coding-tasks.js";
import { GITHUB_REQUEST_TIMEOUT_MS } from "../agent/coding/github-budgets.js";
import {
  type CodingLeafActivities,
  createCodingLeafActivities,
} from "../agent/coding/leaf-activities.js";
import {
  type CodingLeftoverActivities,
  createCodingLeftoverActivities,
} from "../agent/coding/leftover-activities.js";
import { createCodingService } from "../agent/coding/service.js";
import { DrizzleCodingLeftoverStore } from "../agent/coding/store/leftovers.js";
import { CodingStreamingRegistry } from "../agent/coding/streaming-registry.js";
import {
  type CodingTaskStoreActivities,
  createCodingTaskActivities,
  createCodingTaskStoreActivities,
} from "../agent/coding/task-activities.js";
import { env } from "../env.js";
import { createSandboxReaperActivities } from "../sandbox/reaper.js";
import type { SkillRunnerImpl } from "../skills/runner.js";
import { activityGroups } from "../temporal/activity-groups.js";
import type { EventPublisher } from "../temporal/event-publisher.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import type { ChannelActions } from "../transport/channel-actions.js";
import { postNoticeToUser } from "../transport/post-notice-to-user.js";
import { postSkillRejection } from "../transport/post-skill-rejection.js";
import { DEFAULT_CODING_RESOURCE_LIMITS } from "./limits.js";
import type { BootstrapOptions, CoreDeps, SandboxDeps } from "./stages.js";

export function createCodingRuntime(
  core: CoreDeps,
  sandbox: SandboxDeps,
  skillRunner: SkillRunnerImpl,
  owedRelay: Pick<OwedEventRelay, "wake">,
  opts: BootstrapOptions,
) {
  const codingBackend = new ClaudeCodeBackend({ model: env.CODING_CLAUDE_MODEL });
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

  // Register the coding runs' sandbox activities only when a sandbox is
  // configured. The database-only activities, and a sandbox release with
  // nothing to remove, are registered either way.
  const storeActivityDeps = {
    runInTx: core.runInTx,
    store: core.codingStore,
    owedEvents: core.owedEventStore,
    relay: owedRelay,
    planStream: (taskId: string) => codingStreamingRegistry.planStream(taskId),
    executeStream: (taskId: string) => codingStreamingRegistry.executeStream(taskId),
  };
  let taskActivities: CodingTaskStoreActivities =
    createCodingTaskStoreActivities(storeActivityDeps);
  if (sandbox.codingSandbox) {
    // Each run loads what it needs by task id. The stored GitHub identity
    // signs and pushes verify's commit, opens its PR, and pushes a failed
    // run's dirty or unpushed worktree to `refs/cogmo-wip/<taskId>`
    // (`safeTeardownWorktree`).
    taskActivities = createCodingTaskActivities({
      ...storeActivityDeps,
      secretsStore: core.secretsStore,
      sandbox: sandbox.codingSandbox,
      backend: codingBackend,
      devbaseImage: env.COGMO_DEVBASE_IMAGE,
      defaultResourceLimits: DEFAULT_CODING_RESOURCE_LIMITS,
      taskTtlMs: env.CODING_TASK_IDLE_TTL_MINUTES * 60 * 1000,
      worktreesDir: env.COGMO_WORKTREES_DIR,
      askpassBaseDir: env.SANDBOX_ASKPASS_DIR,
      presubmit: {
        skillRunner,
        draftStore: core.skillDraftStore,
        skillsRepoPath: env.COGMO_SKILLS_PATH,
        releaseVersion: env.VERSION,
      },
      githubRequestTimeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
      ...(opts.octokitFactory && { octokitFactory: opts.octokitFactory }),
      ...(opts.codingAuthOverride && { loadCodingSandboxEnv: opts.codingAuthOverride }),
    });
  }

  const coding = sandbox.codingSandbox !== null;
  const { sandboxDocker, sandboxInstanceId, sandboxVolumeNameLock } = sandbox;
  const codingActivities = activityGroups(
    taskActivities,
    // Sandbox reaper — runs every minute, kills TTL-expired containers,
    // discovers orphans tagged with dead instance ids, marks stale DB rows
    // exited. See `src/sandbox/reaper.ts`.
    createSandboxReaperActivities(
      coding && sandboxDocker && sandboxInstanceId && sandboxVolumeNameLock
        ? {
            docker: sandboxDocker,
            store: core.sandboxStore,
            runInTx: core.runInTx,
            instanceId: sandboxInstanceId,
            volumeNameLock: sandboxVolumeNameLock,
            socketDir: env.SANDBOX_PROXY_SOCKET_DIR,
          }
        : null,
    ),
  );

  return { codingStreamingRegistry, codingServiceFactory, codingActivities };
}

/**
 * The coding leaf functions' activities (`codingLeafFunctions`) on a task's
 * terminal events: auto-register a skills-repo PR, and announce a failure no
 * run renders. A rejected register is posted on the channels `startTransport`
 * started, so these are built after it.
 */
export function codingLeafActivities(
  core: CoreDeps,
  skillRunner: SkillRunnerImpl,
  publisher: EventPublisher,
  channelActions: ChannelActions,
): CodingLeafActivities {
  return createCodingLeafActivities({
    autoRegister: {
      runInTx: core.runInTx,
      store: core.codingStore,
      agentStore: core.agentStore,
      secretsStore: core.secretsStore,
      skillRunner,
      publisher,
      postRejection: (rejection) =>
        postSkillRejection(
          { runInTx: core.runInTx, transportStore: core.transportStore, channelActions },
          rejection,
        ),
      skillsRepoPath: env.COGMO_SKILLS_PATH,
    },
    announce: { runInTx: core.runInTx, store: core.codingStore, publisher },
  });
}

/**
 * The daily clean-up of ended tasks' clones (`coding-leftovers`). It tells the
 * owner on the channels `startTransport` started, so it is built after it.
 */
export function codingLeftoverActivities(
  core: CoreDeps,
  codingSandbox: SandboxDeps["codingSandbox"],
  channelActions: ChannelActions,
  octokitFactory: BootstrapOptions["octokitFactory"],
): CodingLeftoverActivities {
  const { runInTx, codingStore, agentStore, transportStore } = core;
  const leftovers = new DrizzleCodingLeftoverStore();
  return createCodingLeftoverActivities({
    clean: codingSandbox && {
      ...{ runInTx, store: codingStore, leftovers, sandbox: codingSandbox },
      secretsStore: core.secretsStore,
      devbaseImage: env.COGMO_DEVBASE_IMAGE,
      defaultResourceLimits: DEFAULT_CODING_RESOURCE_LIMITS,
      worktreesDir: env.COGMO_WORKTREES_DIR,
      askpassBaseDir: env.SANDBOX_ASKPASS_DIR,
      githubRequestTimeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
      ...(octokitFactory && { octokitFactory }),
    },
    tell: {
      runInTx,
      leftovers,
      postToOwner: (text) =>
        postNoticeToUser(
          { runInTx, agentStore, transportStore, channelActions },
          core.user.id,
          text,
        ),
    },
  });
}
