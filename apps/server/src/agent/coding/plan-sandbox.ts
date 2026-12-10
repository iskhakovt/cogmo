/**
 * The plan phase's sandbox stage: create the task container the plan
 * session runs in.
 */

import {
  isLocalDockerSessionState,
  type SandboxClient,
  type SandboxSessionState,
} from "../../sandbox/index.js";
import type { ResourceLimits } from "../../sandbox/types.js";
import type { CodingRun, TaskStoreDeps } from "./coding-run.js";
import type { CodingRepoRow, CodingTaskRow } from "./store/index.js";
import {
  loadSandboxEnvOrThrow,
  type SandboxAuthDeps,
  taskImage,
  taskSessionSpec,
} from "./task-sandbox.js";
import type { WorktreeAssignment } from "./types.js";

interface PlanSandboxDeps extends TaskStoreDeps, SandboxAuthDeps {
  sandbox: SandboxClient;
  devbaseImage: string;
  defaultResourceLimits: ResourceLimits;
  taskTtlMs: number;
}

/**
 * The run's `check-credentials` step has already found the Claude OAuth
 * token. It loads inside `create-container`, the step body that uses it, so
 * it never becomes a step return value and the bare body depends only on
 * the memoized verdict.
 *
 * On failure the caller's catch reaps the sandbox by task label whether or
 * not `create` returned, so a container a thrown create left labelled goes
 * too.
 */
export async function preparePlanSandbox(
  run: CodingRun,
  deps: PlanSandboxDeps,
  args: {
    task: CodingTaskRow;
    repo: CodingRepoRow;
    assignment: WorktreeAssignment;
  },
): Promise<SandboxSessionState> {
  const { sandbox } = deps;
  const { task, repo, assignment } = args;

  const image = taskImage(repo, deps.devbaseImage);
  // The delegate-gate: the cheap image pull check, before paying the create
  // cost.
  await run.stepRun("ensure-image-present", async () => {
    await sandbox.ensureImagePresent(image, deps.defaultResourceLimits);
  });
  const state = await run.stepRun("create-container", async () => {
    const session = await sandbox.create(
      taskSessionSpec({
        sandbox,
        task,
        assignment,
        askpass: undefined,
        image,
        resourceLimits: deps.defaultResourceLimits,
        taskTtlMs: deps.taskTtlMs,
        env: await loadSandboxEnvOrThrow(deps),
      }),
    );
    return session.state;
  });

  // Its own step, so a failed DB write doesn't lose the container.
  // `containers` is its FK target.
  if (isLocalDockerSessionState(state)) {
    const containerRowId = state.containerRowId;
    await run.stepRun("persist-container-id", () =>
      deps.runInTx((tx) => deps.store.setTaskContainerId(tx, run.taskId, containerRowId)),
    );
  }
  return state;
}
