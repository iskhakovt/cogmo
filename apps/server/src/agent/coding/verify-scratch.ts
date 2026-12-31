/**
 * The verify run's scratch directory, `<worktreePath>.verify`
 * (design/coding-delegation.md → Tests without credentials): `tree/`, the
 * checkout the suite runs in, and `cache/`, what the stage session leaves for
 * it. Each is a bind of its own, so no session can replace one with a link
 * and choose what a later one mounts. Remove it only once the task's
 * containers are confirmed gone: a live process could steer the delete out of
 * the tree through a link it swaps in.
 */

import { mkdir, rm } from "node:fs/promises";
import { logger } from "../../logger.js";
import { describeError } from "../../util/describe-error.js";

const log = logger.child({ component: "coding.verify-scratch" });

export interface VerifyScratch {
  tree: string;
  cache: string;
}

export function verifyScratchRoot(worktreePath: string): string {
  return `${worktreePath}.verify`;
}

export function verifyScratchFor(worktreePath: string): VerifyScratch {
  const root = verifyScratchRoot(worktreePath);
  return { tree: `${root}/tree`, cache: `${root}/cache` };
}

/** Created empty, whatever an earlier run left. Throws when it can't be, so no suite runs in a stale tree. */
export async function recreateVerifyScratch(worktreePath: string): Promise<VerifyScratch> {
  await rm(verifyScratchRoot(worktreePath), { recursive: true, force: true });
  const scratch = verifyScratchFor(worktreePath);
  await mkdir(scratch.tree, { recursive: true });
  await mkdir(scratch.cache, { recursive: true });
  return scratch;
}

/** Best effort: the task's next stage create empties what a failure leaves. */
export async function removeVerifyScratch(worktreePath: string): Promise<void> {
  await rm(verifyScratchRoot(worktreePath), { recursive: true, force: true }).catch(
    (err: unknown) => {
      log.warn({ err: describeError(err), worktreePath }, "failed to remove the verify scratch");
    },
  );
}
