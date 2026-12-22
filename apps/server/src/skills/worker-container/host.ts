import { logger } from "../../logger.js";
import type { ResourceLimits, SessionSandbox } from "../../sandbox/index.js";
import { describeError } from "../../util/describe-error.js";
import { INSTALL_TIMEOUT_MS } from "../deps.js";
import type { CtxHandler } from "../dispatcher.js";
import type { ContainerEgress } from "../egress/container-egress.js";
import type { DispatchGate, TaskRun } from "../protocol.js";
import { ContainerSkillWorker, type InvokeResult } from "./worker.js";

const log = logger.child({ component: "skills.worker.container" });

/**
 * Default resource caps for container skills — overridden by manifest declarations.
 *
 * `pids: 1024` is generous enough for ordinary Python workloads (stdlib
 * threading + a couple of `concurrent.futures` pools + a `requests` /
 * `urllib3` connection pool clear ~50-100 threads alone; an
 * import-heavy data skill can sit at 200+ before doing real work). Tight
 * caps (we initially picked 256) risk surprising `Resource temporarily
 * unavailable` failures inside otherwise harmless skills. The real ceiling
 * is the per-task systemd slice; this is a per-container fence to catch
 * fork bombs, not a budget.
 */
export const DEFAULT_RESOURCE_LIMITS: ResourceLimits = {
  cpus: 1,
  memory_bytes: 512 * 1024 * 1024,
  pids: 1024,
};

/**
 * Buffer added to the per-task wall-clock cap when computing the sandbox
 * `expiresAt` reaper backstop for one-shot workers. The supervisor's
 * timer kills the child first; this gives the reaper a 30 s margin to
 * never beat us during normal operation. If the host crashes between
 * create and dispose, the reaper still collects the orphan within
 * `wallClockS + REAPER_BACKSTOP_S`, and `PREPARE_S` more for a task with
 * dependencies.
 */
const REAPER_BACKSTOP_S = 30;

/**
 * What a task's missing dependencies may take before it is sent: the install,
 * and two minutes for the look for them, the install session's create, bridge
 * and delete, and the worker's own start.
 */
const PREPARE_S = 120 + INSTALL_TIMEOUT_MS / 1000;

export interface RunOnContainerParams {
  taskId: string;
  run: TaskRun;
  skillName: string;
  body: string;
  inputs: unknown;
  /** Wall-clock cap in seconds (`wallClockSOf`), the one `deadline_at` counts from. */
  wallClockS: number;
  resourceLimits?: Partial<ResourceLimits>;
  /** The worker's one way out; without it, the container has the bridge network. */
  egress?: ContainerEgress;
  /** Whether the manifest has a `network:` block (`InvokeParams.networked`). */
  networked: boolean;
  image: string;
  sandbox: SessionSandbox;
  ctxHandler: CtxHandler;
  /**
   * Manifest's `isolation` declaration. Threaded to the supervisor for
   * symmetry with the pooled path; on a one-shot worker the supervisor
   * exits after the single task either way, so this field is a no-op
   * in practice.
   */
  isolation?: "subinterpreter" | "recycle";
  /**
   * Per-skill dependency artefacts. Same shape as the pooled path's
   * `InvokeParams.deps` — the worker has the venv installed where it is missing
   * and threads its lockfile hash into the supervisor.
   * Absent for skills with no declared dependencies.
   */
  deps?: {
    lockfileHash: string;
    lockfileContents: string;
  };
  /**
   * Shared venv volume, the one pool workers mount too. Without it, a task
   * with dependencies fails.
   */
  depsCacheVolumeName?: string;
  /** Asked immediately before `task_invoke` is sent (`ContainerSkillWorker.invoke`). */
  dispatch: DispatchGate;
}

/**
 * Spawn a one-shot container worker (with custom resource limits, typically),
 * run a single skill task to completion, and tear it down. Used by skills
 * that declare `resources.{cpu_shares,memory_mb}` overrides in their
 * manifest — the warm pool runs every worker at the default budget, so
 * resource-overriding skills bypass the pool and pay the full ~1-2s
 * container start cost per invocation. Most skills don't override and
 * ride the warm path through `ContainerWorkerPool` instead.
 *
 * Internally builds a `ContainerSkillWorker` (which spawns the supervisor),
 * invokes the task, and disposes — the supervisor handles fork-and-wait
 * + wall-clock kill the same way as the pooled path. Only difference is
 * the worker's lifetime: one task instead of N.
 */
export async function runOnContainer(params: RunOnContainerParams): Promise<InvokeResult> {
  const { wallClockS } = params;
  // expiresAt is the reaper backstop: the wall clock plus a margin, and an
  // install, which runs while the worker waits. The worker is disposed
  // immediately after the single task either way.
  const ttlS = wallClockS + REAPER_BACKSTOP_S + (params.deps === undefined ? 0 : PREPARE_S);
  const expiresAt = new Date(Date.now() + ttlS * 1000);

  let worker: ContainerSkillWorker;
  try {
    worker = await ContainerSkillWorker.create({
      workerId: params.taskId,
      sandbox: params.sandbox,
      image: params.image,
      ...(params.resourceLimits !== undefined && { resourceLimits: params.resourceLimits }),
      expiresAt,
      ...(params.depsCacheVolumeName !== undefined && {
        depsCacheVolumeName: params.depsCacheVolumeName,
      }),
      ...(params.egress !== undefined && { egress: params.egress }),
    });
  } catch (e) {
    // The worker could not be created, so nothing was sent. `invoke` fails
    // a task as a value; anything it throws (its dispatch gate's database
    // failure, or a bug) propagates.
    return {
      ok: false,
      errorKind: "runtime_unavailable",
      error: describeError(e),
      workerReusable: false,
    };
  }
  try {
    // A fresh worker refuses its lease only when it died since its handshake.
    const leased = worker.tryAcquire();
    if (leased.isErr()) {
      return {
        ok: false,
        errorKind: "runtime_unavailable",
        error: `the one-shot worker died before its task: ${leased.error}`,
        workerReusable: false,
      };
    }
    return await worker.invoke({
      taskId: params.taskId,
      run: params.run,
      skillName: params.skillName,
      body: params.body,
      inputs: params.inputs,
      networked: params.networked,
      wallClockS,
      ...(params.isolation !== undefined && { isolation: params.isolation }),
      ...(params.deps !== undefined && { deps: params.deps }),
      ctxHandler: params.ctxHandler,
      dispatch: params.dispatch,
    });
  } finally {
    await worker.dispose().catch((e: unknown) => {
      log.warn(
        { taskId: params.taskId, err: e instanceof Error ? e.message : String(e) },
        "one-shot worker dispose failed",
      );
    });
  }
}
