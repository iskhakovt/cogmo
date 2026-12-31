/**
 * Stage 3: the skill runner, and the skill crons `cogmo serve` registers.
 */

import { setTimeout as sleepFor } from "node:timers/promises";
import { ResultAsync } from "neverthrow";
import { env } from "../env.js";
import { logger } from "../logger.js";
import { createSkillCronFireActivities } from "../skills/cron-fire.js";
import { createSkillCronTickerActivities } from "../skills/cron-ticker.js";
import { createSkillDepsReaperActivities } from "../skills/deps-reaper-function.js";
import {
  createSkillsMirrorReconcileActivities,
  type SkillsMirrorReconcileDeps,
} from "../skills/mirror-reconcile.js";
import { loadBundledPackages } from "../skills/pyodide-compat.js";
import { loadPythonParser } from "../skills/python-parser.js";
import { resolveSkillRunAs } from "../skills/run-as.js";
import { SkillRunnerImpl } from "../skills/runner.js";
import { createSkillRunsSweeperActivities } from "../skills/runs-sweeper.js";
import { recordedSkillsRepo } from "../skills/skill-files.js";
import {
  readBootId,
  readStartTime,
  reapOrphanedChildGroups,
} from "../skills/worker-wasm/process-groups.js";
import { activityGroups } from "../temporal/activity-groups.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import { describeError } from "../util/describe-error.js";
import { assertEgressSocketsFit, createSkillEgress } from "./egress.js";
import type {
  BootstrapOptions,
  CoreDeps,
  SandboxDeps,
  SkillRunnerHandle,
  SkillRunnerSandboxes,
  WasmReapHost,
} from "./stages.js";

const log = logger.child({ component: "boot.skills" });

/** What the process booting the runner owns besides it. */
interface SkillRunnerOwnership {
  /**
   * True for `cogmo serve` only: the reap kills the wasm children a dead
   * Cogmo process left behind, and a CLI process must not touch those of the
   * serve it runs beside (design/skills-runtime.md → Wasm-tier boundary, layer 1 →
   * Process-group records).
   */
  reapWasmChildren: boolean;
}

/**
 * Used by both `cogmo serve` (where the runner is shared between
 * handle-message's `register_skill` tool and the channel adapters' `/skill`
 * admin commands) and `cogmo skills` (where the CLI drives it directly).
 * Container skill execution requires a non-null `invoke`
 * sandbox; the CLI passes none and accepts that container invocations throw
 * at call time, while its register still runs its sessions.
 */
export async function bootstrapSkillRunner(
  core: CoreDeps,
  sandboxes: SkillRunnerSandboxes,
  ownership: SkillRunnerOwnership,
  opts: BootstrapOptions = {},
): Promise<SkillRunnerHandle> {
  // The grammar register's gates and classifier share: a broken image stops
  // here rather than pausing every register (design/skills-deploy.md →
  // Register-time gates → Outcomes).
  await loadPythonParser();
  const wasmChildrenDir = `${env.COGMO_SKILLS_PATH}/.wasm-children`;
  if (ownership.reapWasmChildren) {
    await reapWasmChildGroups(
      wasmChildrenDir,
      opts.wasmReapHostOverride ?? { platform: process.platform, readBootId },
    );
  }
  const egress = await createSkillEgress(
    core,
    recordedSkillsRepo(env.COGMO_SKILLS_PATH, () =>
      core.runInTx((tx) => core.skillStore.getLayoutCommitSha(tx)),
    ),
    env.COGMO_SKILLS_EGRESS_DIR,
    env.SANDBOX_PROXY_SOCKET_DIR,
  );
  if (egress !== null && (sandboxes.invoke !== null || sandboxes.register !== null)) {
    assertEgressSocketsFit(env.SANDBOX_PROXY_SOCKET_DIR);
  }
  const skillRunner = await SkillRunnerImpl.create({
    store: core.skillStore,
    runInTx: core.runInTx,
    drafts: { store: core.skillDraftStore, owedEvents: core.owedEventStore },
    secretsStore: core.secretsStore,
    mcpStore: core.mcpStore,
    ...(sandboxes.invoke && { sandbox: sandboxes.invoke }),
    ...(sandboxes.register && { registerSandbox: sandboxes.register }),
    releaseVersion: env.VERSION,
    containerImage: env.COGMO_SKILLS_IMAGE,
    depsCacheVolumeName: env.COGMO_SKILLS_DEPS_VOLUME,
    userTimezone: env.USER_TIMEZONE,
    defaultRunAs: { userId: core.user.id, profileId: core.profile.id },
    skillsRepoPath: env.COGMO_SKILLS_PATH,
    // Pyodide's built-ins, which the host downloads and verifies and wasm
    // children load read-only; the stdlib ships inside the distribution.
    pyodidePackageCacheDir: `${env.COGMO_SKILLS_PATH}/.pyodide-cache`,
    wasm: {
      wheelsRoot: wasmWheelsRoot(),
      childrenDir: wasmChildrenDir,
    },
    poolOptions: {
      min: env.COGMO_SKILLS_POOL_MIN,
      idleShutdownMs: env.COGMO_SKILLS_POOL_IDLE_SHUTDOWN_MS,
    },
    ...(opts.skillCtxHttpOverride && { ctxHttp: opts.skillCtxHttpOverride }),
    ...(egress && { egress: egress.run }),
    isEgressListening: async () =>
      (await core.runInTx((tx) => core.serveStore.getLiveListener(tx))) !== null,
  });
  return { skillRunner, egress };
}

function skillsMirrorDeps(core: CoreDeps): SkillsMirrorReconcileDeps {
  return {
    runInTx: core.runInTx,
    secretsStore: core.secretsStore,
    store: core.skillStore,
    repoPath: env.COGMO_SKILLS_PATH,
  };
}

export function createSkillFunctions(
  core: CoreDeps,
  sandbox: SandboxDeps,
  skillRunner: SkillRunnerImpl,
  owedRelay: Pick<OwedEventRelay, "wake">,
) {
  // Skill cron ticker — parallel 1-min cron that locks due rows from
  // `skills` (where `schedule IS NOT NULL`) and owes their
  // `skills/cron.fire` events. Separate from `scheduled-task-ticker` because
  // skills are host-scoped and dispatch via `runner.invoke` rather than
  // the inbound pipeline. See `src/skills/cron-ticker.ts`.
  const skillCronTicker = createSkillCronTickerActivities({
    runInTx: core.runInTx,
    store: core.skillStore,
    agentStore: core.agentStore,
    owedEvents: core.owedEventStore,
    relay: owedRelay,
    userTimezone: env.USER_TIMEZONE,
  });

  // Skill cron fire — runs each `skills/cron.fire` with empty inputs, as the
  // identity stored on its row. See `src/skills/cron-fire.ts`.
  const skillCronFire = createSkillCronFireActivities({
    runner: skillRunner,
    runInTx: core.runInTx,
    store: core.skillStore,
    resolveRunAs: (identity) => resolveSkillRunAs(core, identity),
    sleep: (ms, signal) => sleepFor(ms, undefined, { signal }),
  });

  // Daily clean-up: sweeps unreachable `/skill-venvs/<hash>/` dirs after the
  // grace window, and deletes egress log rows past retention. See
  // `src/skills/deps-reaper-function.ts`.
  const skillDepsReaper = createSkillDepsReaperActivities({
    runInTx: core.runInTx,
    store: core.skillStore,
    egressStore: core.skillEgressStore,
    sandbox: sandbox.sandbox ?? undefined,
    image: env.COGMO_SKILLS_IMAGE,
    depsCacheVolumeName: env.COGMO_SKILLS_DEPS_VOLUME,
    wheelsRoot: wasmWheelsRoot(),
    loadBundled: loadBundledPackages,
  });

  // Finishes runs stuck in flight every 5 min. See `src/skills/runs-sweeper.ts`.
  const skillRunsSweeper = createSkillRunsSweeperActivities({
    runInTx: core.runInTx,
    store: core.skillStore,
  });

  // Pushes skills `main` to its remote while it is behind, every 10 min.
  // See `src/skills/mirror-reconcile.ts`.
  const skillsMirrorReconcile = createSkillsMirrorReconcileActivities(skillsMirrorDeps(core));

  return {
    activities: activityGroups(
      skillCronTicker,
      skillCronFire,
      skillDepsReaper,
      skillRunsSweeper,
      skillsMirrorReconcile,
    ),
  };
}

/**
 * Kill the wasm children a dead Cogmo process of this boot left behind,
 * which nothing else bounds without the per-child cgroup, before the runner
 * serves. The records pin processes by `/proc` entries, so a host without
 * them (anything but Linux), or one whose boot id cannot be read, skips the
 * reap with a log line rather than failing the boot.
 */
async function reapWasmChildGroups(childrenDir: string, host: WasmReapHost): Promise<void> {
  if (host.platform !== "linux") {
    log.info(
      { platform: host.platform },
      "skipping the wasm child reap: process-group records need Linux's /proc",
    );
    return;
  }
  const bootId = await ResultAsync.fromPromise(host.readBootId(), describeError);
  if (bootId.isErr()) {
    log.warn({ err: bootId.error }, "skipping the wasm child reap: the boot id is unreadable");
    return;
  }
  const reaped = await reapOrphanedChildGroups(childrenDir, {
    bootId: bootId.value,
    readStartTime,
  });
  const summary = {
    killed: reaped.killed.map((r) => r.pid),
    owned: reaped.owned.map((r) => r.pid),
    stale: reaped.stale,
    unjudged: reaped.unjudged,
  };
  if (reaped.unjudged.length > 0) {
    log.warn(summary, "left wasm child records whose processes /proc could not show");
  }
  if (reaped.killed.length > 0) {
    log.warn(summary, "killed orphaned wasm child process groups at boot");
  } else if (reaped.owned.length > 0 || reaped.stale.length > 0) {
    log.info(summary, "wasm child process-group records reaped at boot");
  }
}

/** The hash-verified pure-Python wheels wasm children install from. */
function wasmWheelsRoot(): string {
  return `${env.COGMO_SKILLS_PATH}/.pyodide-wheels`;
}
