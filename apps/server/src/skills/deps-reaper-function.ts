import type { Result } from "neverthrow";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import type { SandboxClient } from "../sandbox/index.js";
import { defineFunction } from "../temporal/flow/define.js";
import { heartbeating } from "../temporal/heartbeat.js";
import { DEPS_REAP_GRACE_DAYS, type ReapSkillVenvsError, reapSkillVenvs } from "./deps-reaper.js";
import { purgeEgressLog } from "./egress/purge-egress-log.js";
import type { BundledDistribution, BundledPackagesUnreadable } from "./pyodide-compat.js";
import type { SkillEgressStore } from "./store/egress.js";
import type { SkillStore } from "./store/index.js";
import { reapWasmWheelDirs, sweepWasmWheelTmpDirs } from "./worker-wasm/wheel-cache.js";

const log = logger.child({ component: "skills.deps-reaper-function" });

export interface SkillDepsReaperDeps {
  runInTx: Transactor;
  store: SkillStore;
  /** Purged whether or not the proxy runs: the log's rows outlive its setting. */
  egressStore: Pick<SkillEgressStore, "deleteExpiredEgress">;
  /**
   * Container-capable sandbox. Mounts the same `/skill-venvs` volume the
   * populator writes to. When undefined (wasm-only deployments, or
   * `SANDBOX_RUNTIME` unset locally), the function logs + skips.
   */
  sandbox: SandboxClient | undefined;
  /**
   * Skills runtime image. Must carry `sh`, `find`, `grep` and the
   * `cogmo_skills_runtime.abi` module. Mirrors the value the runner passes
   * to `runOnContainer` for container workers, so both pull and keep one
   * image.
   */
  image: string;
  /**
   * Required by the production env contract; passed as `undefined` only
   * by tests that don't exercise the reap path.
   */
  depsCacheVolumeName: string | undefined;
  /**
   * Host directory holding the wasm wheel directories
   * (`ensureWasmPackages`). Unset where the wasm tier publishes none.
   */
  wheelsRoot?: string;
  /**
   * The installed Pyodide distribution, whose version keys the wheel
   * directories a child installs from (`loadBundledPackages`).
   */
  loadBundled: () => Promise<Result<BundledDistribution, BundledPackagesUnreadable>>;
}

/** What one reap did: each half skipped, reaped, or failed with its error kind. */
export type SkillDepsReapSummary =
  | { skipped: true }
  | {
      venvs: { skipped: true } | { reapedHashes: string[]; error?: ReapSkillVenvsError["kind"] };
      wasmWheels:
        | { skipped: true }
        | { reapedDirs: string[]; error?: "reap_failed" | "bundled_unreadable" };
    };

/** What the purge's last attempt deleted; an earlier attempt's batches are not counted. */
export interface SkillEgressPurge {
  deleted: number;
}

/**
 * The skills' daily clean-up, `skillVenvsReaperWorkflow`
 * (`deps-reaper.workflow.ts`): two parts, neither waiting for the other. One
 * deletes `skill_egress` rows past retention (`purgeEgressLog`). The other
 * sweeps unreachable `/skill-venvs/<hash>/` directories, and the host's wasm
 * wheel directories when `wheelsRoot` is set (a reachable hash's directory for
 * a Pyodide release other than the installed one is unreachable). Unreachable
 * = no `skills` row (enabled or disabled) carries that `lockfile_hash`. A 7-day grace
 * window protects the rollback-then-roll-forward case where a hash
 * temporarily leaves the reachable set; if the rollback sticks past
 * the grace window the venv gets reaped and a re-populate runs on
 * the next invoke.
 *
 * The Schedule's overlap policy is single-flight within THIS Cogmo
 * instance's namespace -- not cross-instance. If two Cogmos with
 * disjoint reachable sets share one Docker volume (the
 * documented multi-tenant footgun: see `design/skills-runtime.md` -> Security
 * posture), their reapers could delete each other's reachable
 * venvs. The correct mitigation is per-deployment
 * `COGMO_SKILLS_DEPS_VOLUME`, not single flight.
 *
 * 03:17 daily -- spread away from the top of the hour where most
 * user-facing cron skills cluster.
 */
export const skillVenvsReaperFunction = defineFunction({
  id: "skill-venvs-reaper",
  workflowType: "skillVenvsReaperWorkflow",
  cron: { schedule: "17 3 * * *", paused: false },
});

export interface SkillDepsReaperActivities {
  reapUnreachableSkillDeps(): Promise<SkillDepsReapSummary>;
  purgeSkillEgressLog(): Promise<SkillEgressPurge>;
}

export function createSkillDepsReaperActivities(
  deps: SkillDepsReaperDeps,
): SkillDepsReaperActivities {
  return {
    reapUnreachableSkillDeps: () => heartbeating(() => reapUnreachableSkillDeps(deps)),
    purgeSkillEgressLog: () =>
      heartbeating((signal) =>
        purgeEgressLog({ runInTx: deps.runInTx, store: deps.egressStore }, signal),
      ),
  };
}

/** One reap of the venv volume and the wasm wheel root, each where it is configured. */
async function reapUnreachableSkillDeps(deps: SkillDepsReaperDeps): Promise<SkillDepsReapSummary> {
  const venvSandbox = venvReapSandbox(deps);
  const wheelsRoot = deps.wheelsRoot;
  if (!venvSandbox && wheelsRoot === undefined) return { skipped: true };

  const reachable = await deps.runInTx((tx) => deps.store.listReachableLockfileHashes(tx));

  const venvs = venvSandbox
    ? await reapVenvs(deps, venvSandbox, reachable)
    : { skipped: true as const };
  const wasmWheels =
    wheelsRoot === undefined
      ? { skipped: true as const }
      : await reapWasmWheels(deps, wheelsRoot, reachable);
  return { venvs, wasmWheels };
}

async function reapVenvs(
  deps: SkillDepsReaperDeps,
  venvSandbox: { sandbox: SandboxClient; depsCacheVolumeName: string },
  reachableHashes: ReadonlySet<string>,
): Promise<{ reapedHashes: string[]; error?: ReapSkillVenvsError["kind"] }> {
  const r = await reapSkillVenvs({
    sandbox: venvSandbox.sandbox,
    image: deps.image,
    depsCacheVolumeName: venvSandbox.depsCacheVolumeName,
    reachableHashes,
  });
  if (r.isErr()) {
    log.warn({ err: r.error.message, kind: r.error.kind }, "skill-venvs-reaper: reap step failed");
    return { reapedHashes: [], error: r.error.kind };
  }
  return { reapedHashes: [...r.value.reapedHashes] };
}

async function reapWasmWheels(
  deps: SkillDepsReaperDeps,
  wheelsRoot: string,
  reachableHashes: ReadonlySet<string>,
): Promise<{ reapedDirs: string[]; error?: "reap_failed" | "bundled_unreadable" }> {
  // The installed release decides which directories a child installs from.
  const bundled = await deps.loadBundled();
  if (bundled.isErr()) {
    log.warn(
      { err: bundled.error.message },
      "skill-venvs-reaper: Pyodide's lockfile unreadable; sweeping only the wasm wheel root's stale tmp dirs",
    );
    const swept = await sweepWasmWheelTmpDirs(wheelsRoot);
    if (swept.isErr()) {
      log.warn({ err: swept.error.message }, "skill-venvs-reaper: wasm wheel tmp sweep failed");
    }
    return { reapedDirs: [], error: bundled.error.kind };
  }
  const r = await reapWasmWheelDirs({
    wheelsRoot,
    reachableHashes,
    pyodideVersion: bundled.value.version,
    graceDays: DEPS_REAP_GRACE_DAYS,
  });
  if (r.isErr()) {
    log.warn({ err: r.error.message }, "skill-venvs-reaper: wasm wheel reap failed");
    return { reapedDirs: [], error: r.error.kind };
  }
  return { reapedDirs: [...r.value.reapedDirs] };
}

/**
 * The sandbox and volume the venv sweep runs on, or undefined when no sandbox
 * or volume is configured.
 */
function venvReapSandbox(
  deps: SkillDepsReaperDeps,
): { sandbox: SandboxClient; depsCacheVolumeName: string } | undefined {
  if (!deps.sandbox || !deps.depsCacheVolumeName) {
    log.info("skill-venvs-reaper: sandbox or deps volume not configured; skipping venvs");
    return undefined;
  }
  return { sandbox: deps.sandbox, depsCacheVolumeName: deps.depsCacheVolumeName };
}
