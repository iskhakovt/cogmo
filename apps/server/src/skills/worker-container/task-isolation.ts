import type { SessionSpec } from "../../sandbox/index.js";

/**
 * The image's `cogmo` user, which a worker's supervisor drops each task
 * process to. `TASK_UID` in `packages/skills-runtime/src/cogmo_skills_runtime/supervisor.py`.
 */
export const SKILLS_TASK_UID = 1000;
const TASK_HOME = "/home/cogmo";

/** Room for the group files, one line each. */
const EXEC_GROUPS_BYTES = 1024 * 1024;

/**
 * What the supervisor needs to keep tasks apart (design/skills-runtime.md → State
 * reset between tasks → Inter-task wipe): it runs as container root, able to
 * drop a process to the task uid and to kill what runs under it, on a
 * read-only root. What a task can write is a tmpfs the supervisor empties
 * after it, and refuses to start without.
 *
 * tmpfs pages count against the container's memory, so the mounts a task can
 * write together hold at most five eighths of it. Past that a task gets
 * `ENOSPC`, so files alone can't use up the memory. The rest is not reserved:
 * the task's processes compete for it with the supervisor.
 */
export function taskIsolation(
  memoryBytes: number,
): Required<Pick<SessionSpec, "readOnlyRoot" | "user">> {
  const eighth = Math.floor(memoryBytes / 8);
  // Root's and sticky, so a task can leave nothing on the directory itself.
  const writable = (path: string, sizeBytes: number) => ({ path, sizeBytes, uid: 0, mode: 0o1777 });
  return {
    user: { uid: 0, gid: 0, capabilities: ["SETUID", "SETGID", "KILL"] },
    readOnlyRoot: {
      tmpfs: [
        writable("/tmp", 2 * eighth),
        writable(TASK_HOME, eighth),
        writable("/var/tmp", eighth),
      ],
      execGroups: {
        path: "/run/cogmo-exec",
        sizeBytes: EXEC_GROUPS_BYTES,
        uid: 0,
        mode: 0o700,
      },
      shmSizeBytes: eighth,
    },
  };
}

/**
 * `argv` under the task uid, in a session created with {@link taskIsolation}.
 * The backend's wrapper stays container root, which alone can record the
 * exec's process group; an exec's own `user` could not.
 */
export function asTaskUser(argv: readonly string[]): string[] {
  return [
    "env",
    `HOME=${TASK_HOME}`,
    "setpriv",
    `--reuid=${SKILLS_TASK_UID}`,
    `--regid=${SKILLS_TASK_UID}`,
    "--clear-groups",
    "--",
    ...argv,
  ];
}
