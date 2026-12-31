/**
 * The container git runs in over an ended task's clone (design/coding-delegation.md
 * → Worktree teardown): the salvage's two and the clean-up's one. The clone is
 * the sandbox's to write, so the host runs no git in it.
 */

import { rmSync } from "node:fs";
import { basename, join } from "node:path";
import { ResultAsync } from "neverthrow";
import { logger } from "../../logger.js";
import { type AskpassMaterials, provisionAskpass } from "../../sandbox/askpass.js";
import type { SandboxClient, SandboxSession, WorktreeSpec } from "../../sandbox/index.js";
import type { ResourceLimits } from "../../sandbox/types.js";
import type { GitHubIdentity } from "../../secrets/github.js";
import { loggableError, loggableErrorText } from "../../util/loggable-error.js";

const log = logger.child({ component: "coding.salvage-container" });

/**
 * A salvage container's TTL. The work is a handful of git commands and the
 * container is removed after it; this only bounds one a crash left behind,
 * should no later sweep by task id reach it first.
 */
const SALVAGE_TTL_MS = 15 * 60 * 1000;

export type SalvageSandbox = Pick<
  SandboxClient,
  "ensureImagePresent" | "create" | "deleteByTaskId"
>;

export interface SalvageContainerOpts {
  sandbox: SalvageSandbox;
  /** The containers' lineage label. */
  taskId: string;
  /** The task's image, which has the git the session used. */
  image: string;
  resourceLimits: ResourceLimits;
  worktree: WorktreeSpec;
}

/**
 * The askpass dir with the PAT and its helper only: nothing is signed here, so
 * the signing key has no business in the container.
 */
export function provisionPatAskpass(
  baseDir: string,
  taskId: string,
  identity: GitHubIdentity,
): AskpassMaterials {
  const materials = provisionAskpass({ baseDir, rootTaskId: taskId, identity });
  const signingKey = join(materials.hostDir, basename(materials.signingKeyPath));
  rmSync(signingKey, { force: true });
  rmSync(`${signingKey}.pub`, { force: true });
  return materials;
}

export type ContainerRun<T> =
  | { kind: "ran"; value: T }
  /** The create or an exec threw. */
  | { kind: "unavailable"; reason: string }
  /** The run finished, but its container may still be up with the tree mounted. */
  | { kind: "reap_failed"; reason: string };

/**
 * One salvage container: the tree at `/workspace`, `askpass` mounted when
 * given, no home volume, no Claude token, no Docker socket. Reaped by task
 * label afterwards, whatever happened.
 */
export async function inSalvageContainer<T>(
  opts: SalvageContainerOpts,
  askpass: AskpassMaterials | undefined,
  run: (session: SandboxSession) => Promise<T>,
): Promise<ContainerRun<T>> {
  const ran = await ResultAsync.fromPromise(
    opts.sandbox
      .create({
        taskId: opts.taskId,
        image: opts.image,
        resourceLimits: opts.resourceLimits,
        expiresAt: new Date(Date.now() + SALVAGE_TTL_MS),
        worktree: opts.worktree,
        // The push and the fetch reach the git remote.
        network: "bridge",
        // Git runs the tree's filters here; nothing needs the daemon.
        dockerSocket: false,
        ...(askpass && {
          askpass: { hostDir: askpass.hostDir, containerDir: askpass.containerDir },
        }),
      })
      .then(run),
    loggableErrorText,
  );
  const reaped = await reapTaskContainers(opts);
  if (ran.isErr()) return { kind: "unavailable", reason: ran.error };
  if (reaped.isErr()) return { kind: "reap_failed", reason: reaped.error };
  return { kind: "ran", value: ran.value };
}

export function reapTaskContainers(
  opts: Pick<SalvageContainerOpts, "sandbox" | "taskId">,
): ResultAsync<void, string> {
  return ResultAsync.fromPromise(
    opts.sandbox.deleteByTaskId(opts.taskId),
    (e: unknown) => e,
  ).mapErr((e) => {
    log.warn(
      { taskId: opts.taskId, err: loggableError(e) },
      "reaping the task's containers failed",
    );
    return loggableErrorText(e);
  });
}
