/**
 * A run's credentials gate, ahead of the container it creates: the Claude
 * OAuth token the plan session runs under. A miss is the task's
 * `credentials_unavailable` failure, recorded at source with its text.
 */

import { err, ok, type Result } from "neverthrow";
import {
  exitOfFailure,
  failOwnedTask,
  type OwnedWriteDeps,
  type RunOwner,
} from "./fail-owned-task.js";
import type { RunExit } from "./run-exit.js";
import { loadSandboxEnv, type SandboxAuthDeps } from "./task-sandbox.js";

export interface CheckTaskCredentialsArgs extends RunOwner {
  phase: "plan";
}

export async function checkTaskCredentials(
  deps: OwnedWriteDeps & SandboxAuthDeps,
  args: CheckTaskCredentialsArgs,
): Promise<Result<"present", RunExit>> {
  const auth = await loadSandboxEnv(deps);
  if (auth.isOk()) return ok("present");
  const failure = { reason: "credentials_unavailable", detail: auth.error.message } as const;
  return err(exitOfFailure(await failOwnedTask(deps, args, failure), failure));
}
