/**
 * The execute phase's sandbox stage: re-attach to the plan phase's task
 * container if it is still alive, otherwise create a fresh one. A fix pass
 * always creates one.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import {
  isLocalDockerSessionState,
  type SandboxClient,
  type SandboxSessionState,
} from "../../sandbox/index.js";
import type { ResourceLimits } from "../../sandbox/types.js";
import type { CodingRun, TaskStoreDeps } from "./coding-run.js";
import type { ExecuteSession } from "./execute-session.js";
import type { CodingRepoRow, CodingTaskRow } from "./store/index.js";
import {
  checkTaskCredentials,
  loadSandboxEnvOrThrow,
  type SandboxAuthDeps,
  taskImage,
  taskSessionSpec,
} from "./task-sandbox.js";
import type { TaskFailure, WorktreeAssignment } from "./types.js";

interface ExecuteSandboxDeps extends TaskStoreDeps, SandboxAuthDeps {
  sandbox: SandboxClient;
  devbaseImage: string;
  defaultResourceLimits: ResourceLimits;
  taskTtlMs: number;
}

/**
 * Get-or-create in two checkpoints. `try-resume` returns a live sandbox's
 * state — the plan phase's container is still warm, or the reaper hasn't
 * reached it — and then no Claude token is needed. Otherwise
 * `check-credentials` finds the token, a miss being the task's
 * `credentials_unavailable` failure before any container exists, and
 * `create-container` makes a fresh one, loading the token inside its body
 * so it never becomes a step return value.
 *
 * A fix pass plans no `try-resume`, so its CLI never runs in a sandbox the
 * hand-back failed to reap.
 */
export async function acquireExecuteSandbox(
  run: CodingRun,
  deps: ExecuteSandboxDeps,
  args: {
    task: CodingTaskRow;
    repo: CodingRepoRow;
    assignment: WorktreeAssignment;
    session: ExecuteSession;
  },
): Promise<Result<SandboxSessionState, TaskFailure>> {
  const { sandbox } = deps;
  const resumed = await match(args.session)
    .with({ kind: "resume" }, () =>
      run.stepRun("try-resume", async () => {
        const existing = await sandbox.tryResumeByTaskId(run.taskId);
        return existing?.state ?? null;
      }),
    )
    .with({ kind: "fix" }, async () => null)
    .exhaustive();
  if (resumed !== null) return ok(resumed);

  const credentials = await checkTaskCredentials(run, deps);
  if (credentials.isErr()) return err(credentials.error);
  const state = await createExecuteSandbox(run, deps, args);
  // A resume hit skips this: a prior attempt already ran it. Idempotent on
  // its own (an UPDATE).
  if (isLocalDockerSessionState(state)) {
    const containerRowId = state.containerRowId;
    await run.stepRun("persist-container-id", () =>
      deps.runInTx((tx) => deps.store.setTaskContainerId(tx, run.taskId, containerRowId)),
    );
  }
  return ok(state);
}

async function createExecuteSandbox(
  run: CodingRun,
  deps: ExecuteSandboxDeps,
  args: {
    task: CodingTaskRow;
    repo: CodingRepoRow;
    assignment: WorktreeAssignment;
  },
): Promise<SandboxSessionState> {
  const { sandbox, defaultResourceLimits } = deps;
  const image = taskImage(args.repo, deps.devbaseImage);
  // The delegate-gate: the image pull check, before paying the create cost.
  await run.stepRun("ensure-image-present", async () => {
    await sandbox.ensureImagePresent(image, defaultResourceLimits);
  });
  const state = await run.stepRun("create-container", async () => {
    const session = await sandbox.create(
      taskSessionSpec({
        sandbox,
        task: args.task,
        assignment: args.assignment,
        askpass: undefined,
        image,
        resourceLimits: defaultResourceLimits,
        taskTtlMs: deps.taskTtlMs,
        env: await loadSandboxEnvOrThrow(deps),
      }),
    );
    return session.state;
  });
  // Raw telemetry: backend, start time, reserved resources. Its own step so
  // the timestamp is checkpointed rather than re-stamped on replay, and a
  // failed write doesn't roll back the sandbox.
  await run.stepRun("persist-sandbox-created", () =>
    deps.runInTx((tx) =>
      deps.store.setTaskResourceUsage(tx, run.taskId, {
        sandbox: {
          backend: sandbox.backendId,
          created_at: new Date().toISOString(),
          provisioned: {
            cpu: defaultResourceLimits.cpus,
            memory_bytes: defaultResourceLimits.memory_bytes,
          },
        },
      }),
    ),
  );
  return state;
}
