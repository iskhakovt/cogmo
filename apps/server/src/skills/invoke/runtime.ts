import type { Result } from "neverthrow";
import type { SessionSandbox } from "../../sandbox/index.js";
import type { DefaultCtxHandler } from "../ctx-handler.js";
import type { ContainerEgress } from "../egress/container-egress.js";
import type { DispatchGate, TaskRun } from "../protocol.js";
import type { SkillSourceCacheEntry } from "../source-cache.js";
import type { SkillRow, SkillTier } from "../store/index.js";
import type { SkillManifest } from "../types.js";
import { runOnContainer } from "../worker-container/host.js";
import type { ContainerWorkerPool } from "../worker-container/pool.js";
import type { InvokeResult } from "../worker-container/worker.js";
import {
  DEFAULT_WASM_MEMORY_MB,
  type RunOnWorkerResult,
  runOnWorker,
} from "../worker-wasm/host.js";
import type { SkillPackageSource } from "../worker-wasm/skill-packages.js";
import type { WasmPackages, WasmPackagesError } from "../worker-wasm/wasm.js";

/**
 * Translate a manifest's `resources` block into the partial `ResourceLimits`
 * the container host expects. Naming differs intentionally: skills declare
 * `cpu_shares` (integer 1-4) and `memory_mb` (megabytes), while the sandbox
 * speaks fractional `cpus` and `memory_bytes` — so this function owns the
 * conversion. Returns only fields the manifest set; the host fills the rest
 * from `DEFAULT_RESOURCE_LIMITS`.
 */
export function mapManifestResourceLimits(resources: SkillManifest["resources"] | undefined): {
  memory_bytes?: number;
  cpus?: number;
} {
  return {
    ...(resources?.memory_mb !== undefined && {
      memory_bytes: resources.memory_mb * 1024 * 1024,
    }),
    ...(resources?.cpu_shares !== undefined && { cpus: resources.cpu_shares }),
  };
}

/**
 * Whether a container skill runs on the warm pool. The pool runs every worker
 * at the default budget, so a skill declaring its own resources gets a
 * one-shot container instead.
 */
function runsOnPool(manifest: SkillManifest): boolean {
  const overrides = mapManifestResourceLimits(manifest.resources);
  return overrides.cpus === undefined && overrides.memory_bytes === undefined;
}

/**
 * Where a run executes: the wasm isolate with the packages its child
 * installs, the warm pool, or a one-shot container; `no_egress_ca` for a
 * container run nothing can execute, since the egress proxy, its worker's one
 * way out, has never started and so has no CA for the worker to trust.
 */
export type SkillRuntime =
  | { kind: "wasm"; packages: WasmPackages }
  | { kind: "pool"; pool: ContainerWorkerPool }
  | { kind: "one_shot"; sandbox: SessionSandbox }
  | { kind: "no_egress_ca" };

/**
 * A {@link SkillRuntime} before the wasm packages are resolved and the warm
 * pool is started.
 */
export type RuntimePlan =
  | Exclude<SkillRuntime, { kind: "wasm" } | { kind: "pool" } | { kind: "no_egress_ca" }>
  | { kind: "wasm" }
  | { kind: "pool"; sandbox: SessionSandbox };

/**
 * Where a run of this skill executes, or null for a container skill on a
 * deployment with no sandbox.
 */
export function planRuntime(
  tier: SkillTier,
  manifest: SkillManifest,
  sandbox: SessionSandbox | undefined,
): RuntimePlan | null {
  if (tier === "wasm") return { kind: "wasm" };
  if (!sandbox) return null;
  return runsOnPool(manifest) ? { kind: "pool", sandbox } : { kind: "one_shot", sandbox };
}

/** How the runner's deployment configures the runtimes. */
export interface RuntimeConfig {
  /** Pyodide's package cache, the only place a wasm child loads built-ins from. */
  pyodidePackageCacheDir: string;
  /** The real path of the Pyodide distribution (`pyodideDistDir()`). */
  pyodideDistDir: string;
  /** Where wasm children's process-group records live while they run. */
  wasmChildrenDir: string;
  /**
   * What a wasm child installs for a skill: the built-ins the package cache
   * holds and the lockfile's read-only wheel directory, fetched and verified
   * by the host when missing (`resolveSkillWasmPackages`).
   */
  resolveWasmPackages(
    source: SkillPackageSource,
    signal?: AbortSignal,
  ): Promise<Result<WasmPackages, WasmPackagesError>>;
  /** Container image for one-shot container runs. */
  containerImage: string;
  /** Named volume of per-lockfile venvs, when the sandbox can share one. */
  depsCacheVolumeName: string | undefined;
  /** The one way out of a one-shot container, as of the pool's; unset where the egress proxy is off. */
  containerEgress: ContainerEgress | undefined;
}

/** One run's task, as a runtime takes it. */
export interface RuntimeTask {
  skill: SkillRow;
  cached: SkillSourceCacheEntry;
  inputs: unknown;
  ctxHandler: DefaultCtxHandler;
  taskId: string;
  run: TaskRun;
  /** Asked immediately before `task_invoke` is sent. */
  dispatch: DispatchGate;
  /** The wall clock the runtime enforces, the one `deadline_at` counts from. */
  wallClockS: number;
}

/** Run the task on the runtime {@link planRuntime} chose. */
export async function dispatchToRuntime(
  config: RuntimeConfig,
  runtime: SkillRuntime,
  run: RuntimeTask,
): Promise<RunOnWorkerResult | InvokeResult> {
  const { skill, cached } = run;
  const { wallClockS } = run;
  const task = {
    taskId: run.taskId,
    run: run.run,
    skillName: skill.name,
    body: cached.body,
    inputs: run.inputs,
    wallClockS,
    ctxHandler: run.ctxHandler,
    dispatch: run.dispatch,
  };
  if (runtime.kind === "wasm") {
    return runOnWorker({
      ...task,
      packageCacheDir: config.pyodidePackageCacheDir,
      packages: runtime.packages,
      pyodideDistDir: config.pyodideDistDir,
      childrenDir: config.wasmChildrenDir,
      memoryMb: cached.manifest.resources?.memory_mb ?? DEFAULT_WASM_MEMORY_MB,
    });
  }
  if (runtime.kind === "no_egress_ca") {
    return {
      ok: false,
      errorKind: "egress_unavailable",
      error: "the egress proxy has no CA yet: cogmo serve mints it when it starts the proxy",
      workerReusable: false,
    };
  }
  const isolation = cached.manifest.isolation;
  // Invariant: skill.lockfileHash != null ⇒ cached.lockfile set.
  let deps: { lockfileHash: string; lockfileContents: string } | undefined;
  if (skill.lockfileHash !== null) {
    if (cached.lockfile === undefined) {
      throw new Error(
        `invariant: skill '${skill.name}' has lockfile_hash but cache missing lockfile`,
      );
    }
    deps = { lockfileHash: cached.lockfile.hash, lockfileContents: cached.lockfile.contents };
  }
  const containerTask = {
    ...task,
    ...(isolation !== undefined && { isolation }),
    ...(deps !== undefined && { deps }),
    networked: cached.manifest.network !== undefined,
  };
  if (runtime.kind === "pool") return runtime.pool.invoke(containerTask);
  return runOnContainer({
    ...containerTask,
    ...(config.depsCacheVolumeName !== undefined && {
      depsCacheVolumeName: config.depsCacheVolumeName,
    }),
    resourceLimits: mapManifestResourceLimits(cached.manifest.resources),
    ...(config.containerEgress !== undefined && { egress: config.containerEgress }),
    image: config.containerImage,
    sandbox: runtime.sandbox,
  });
}
