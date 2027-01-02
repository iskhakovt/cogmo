import { hostname } from "node:os";
import Docker from "dockerode";
import { LABEL_INSTANCE, LABEL_MANAGED } from "../sandbox/labels.js";
import { DrizzleSandboxStore } from "../sandbox/store/index.js";
import { LocalDockerSandboxClient } from "../sandbox/supervisor.js";
import { InMemoryVolumeNameLock } from "../sandbox/volume-name-lock.js";
import { createTestDatabase } from "./pglite.js";
import { insertSandboxInstance } from "./sandbox-instance.js";

/**
 * The skills image this commit builds, as `VERSION=test docker buildx bake
 * --load skills` tags it: what the Container E2E workflow loads before its
 * tests. In a publish it is the image being released, under the same tag.
 */
export const SKILLS_TEST_IMAGE = "ghcr.io/iskhakovt/cogmo-skills:test";

/** The `VERSION` that image was built with, which Container E2E sets in a publish. */
export const SKILLS_TEST_IMAGE_VERSION = process.env.COGMO_TEST_SKILLS_VERSION ?? "test";

/**
 * Whether the skills image's integration files run: when `SANDBOX_RUNTIME`
 * turns the Local-Docker sandbox on, in the Container E2E workflow and on a
 * rootless dev host. It is unset in the main integration job, which builds no
 * skills image, so those files skip.
 */
export function skillsImageSuitesRun(): boolean {
  return process.env.SANDBOX_RUNTIME === "runc";
}

/** A Local-Docker client on the skills image, and what stops it. */
export interface SkillsImageSandbox {
  sandbox: LocalDockerSandboxClient;
  docker: Docker;
  /** Shut the client down, remove any container it left, and close its database. */
  stop(): Promise<void>;
}

/**
 * A Local-Docker client as `cogmo skills` builds it, with no socket proxy, so
 * no session mounts a Docker socket; its instance row in a PGlite database of
 * its own. Throws when the skills image is not loaded.
 */
export async function startSkillsImageSandbox(): Promise<SkillsImageSandbox> {
  const docker = new Docker();
  try {
    await docker.getImage(SKILLS_TEST_IMAGE).inspect();
  } catch {
    throw new Error(
      `${SKILLS_TEST_IMAGE} not loaded into local Docker. Run \`VERSION=test docker buildx bake --load skills\` first.`,
    );
  }
  const { tx, close } = await createTestDatabase();
  const store = new DrizzleSandboxStore();
  const instance = await tx((trx) =>
    insertSandboxInstance(trx, { host: hostname(), pid: process.pid }),
  );
  const sandbox = await LocalDockerSandboxClient.create({
    volumeNameLock: new InMemoryVolumeNameLock(),
    docker,
    store,
    runInTx: tx,
    instanceId: instance.id,
  });
  return {
    sandbox,
    docker,
    async stop() {
      await sandbox.shutdown();
      const leftover = await docker.listContainers({
        all: true,
        filters: { label: [`${LABEL_MANAGED}=true`, `${LABEL_INSTANCE}=${instance.id}`] },
      });
      for (const c of leftover) {
        await docker
          .getContainer(c.Id)
          .remove({ force: true })
          .catch(() => {});
      }
      await close();
    },
  };
}
