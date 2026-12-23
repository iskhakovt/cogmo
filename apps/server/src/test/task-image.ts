/** The coding task's image for suites that run a task's sessions on the test's daemon. */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Docker from "dockerode";
import { expectDefined } from "./assertions.js";

export const DEVBASE_IMAGE = "ghcr.io/iskhakovt/cogmo-devbase:test";

/**
 * `cogmo-devbase:test` run as the test process's uid in a container, with its
 * home chowned to it. Why: `design/testing.md` -> Skill-Authoring Integration
 * -> Task container.
 */
export async function buildTaskImage(
  docker: Docker,
  tag: string,
  rootless: boolean,
): Promise<void> {
  const user = rootless
    ? "0:0"
    : `${expectDefined(process.getuid?.(), "uid")}:${expectDefined(process.getgid?.(), "gid")}`;
  const dir = await mkdtemp(join(tmpdir(), "cogmo-task-image-"));
  try {
    await writeFile(
      join(dir, "Dockerfile"),
      [
        `FROM ${DEVBASE_IMAGE}`,
        "USER 0:0",
        `RUN chown -R ${user} /home/vscode`,
        `USER ${user}`,
        "ENV HOME=/home/vscode IS_SANDBOX=1",
        "",
      ].join("\n"),
    );
    const stream = await docker.buildImage({ context: dir, src: ["Dockerfile"] }, { t: tag });
    const output = await new Promise<ReadonlyArray<{ error?: string }>>((resolve, reject) => {
      docker.modem.followProgress(stream, (err: Error | null, res: Array<{ error?: string }>) =>
        err ? reject(err) : resolve(res),
      );
    });
    const failed = output.find((line) => line.error !== undefined);
    if (failed) throw new Error(`building ${tag} failed: ${failed.error}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
