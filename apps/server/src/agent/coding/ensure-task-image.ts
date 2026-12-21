/**
 * The `ensureTaskImage` activity: pull the task's image when the daemon
 * lacks it, before a container is created from it. Idempotent.
 */

import type { SandboxClient } from "../../sandbox/index.js";
import type { ResourceLimits } from "../../sandbox/types.js";
import { loadTaskAndRepo, type TaskStoreDeps } from "./coding-run.js";
import { taskImage } from "./task-sandbox.js";

export interface EnsureTaskImageDeps extends TaskStoreDeps {
  sandbox: Pick<SandboxClient, "ensureImagePresent">;
  devbaseImage: string;
  defaultResourceLimits: ResourceLimits;
}

export async function ensureTaskImage(
  deps: EnsureTaskImageDeps,
  args: { taskId: string },
): Promise<void> {
  const { repo } = await loadTaskAndRepo(deps, args.taskId);
  await deps.sandbox.ensureImagePresent(
    taskImage(repo, deps.devbaseImage),
    deps.defaultResourceLimits,
  );
}
