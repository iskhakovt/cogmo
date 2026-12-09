/**
 * A Gitea server for integration tests that push over HTTP: the container
 * `dev/containers.ts` pins, an admin user, and a token every push and fetch
 * authenticates with.
 */

import type { StartedTestContainer } from "testcontainers";
import { z } from "zod";
import { gitea as giteaContainer } from "../../dev/containers.js";
import { logger } from "../logger.js";

export const GITEA_USER = "cogmo-test";
const GITEA_PASSWORD = "Cogmo-Test-Password-1234567890";
const GITEA_PORT = 3000;

const TokenSchema = z.object({ sha1: z.string().min(1) });
const BranchSchema = z.object({ commit: z.object({ id: z.string().min(1) }) });

export interface StartedGitea {
  readonly container: StartedTestContainer;
  /** The port the host publishes Gitea's HTTP on. */
  readonly port: number;
  /** `http://<testcontainers host>:<port>`. */
  readonly url: string;
  /** A token for {@link GITEA_USER}, with repository write. */
  readonly token: string;
}

/** Starts Gitea with {@link GITEA_USER} and its token; stops the container if either step fails. */
export async function startGitea(): Promise<StartedGitea> {
  const container = await giteaContainer().start();
  try {
    const port = container.getMappedPort(GITEA_PORT);
    const url = `http://${container.getHost()}:${port}`;
    const token = await createAdminToken(container, url);
    return { container, port, url, token };
  } catch (error) {
    await container
      .stop()
      .catch((stopError: unknown) =>
        logger.warn({ err: stopError }, "gitea: stopping a failed start failed"),
      );
    throw error;
  }
}

async function createAdminToken(container: StartedTestContainer, url: string): Promise<string> {
  const admin = await container.exec([
    "su",
    "git",
    "-c",
    `gitea admin user create --username ${GITEA_USER} --password ${GITEA_PASSWORD} --email ${GITEA_USER}@example.com --admin --must-change-password=false`,
  ]);
  if (admin.exitCode !== 0) {
    throw new Error(`gitea admin user create exited ${admin.exitCode}: ${admin.output}`);
  }
  const resp = await fetch(`${url}/api/v1/users/${GITEA_USER}/tokens`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${Buffer.from(`${GITEA_USER}:${GITEA_PASSWORD}`).toString("base64")}`,
    },
    body: JSON.stringify({
      name: `cogmo-test-${Date.now()}`,
      scopes: ["write:repository", "write:user"],
    }),
  });
  if (!resp.ok) {
    throw new Error(`gitea token creation failed: ${resp.status} ${await resp.text()}`);
  }
  return TokenSchema.parse(await resp.json()).sha1;
}

/** Creates `<GITEA_USER>/<name>`, with an initial commit on `defaultBranch` when `autoInit`. */
export async function createGiteaRepo(
  gitea: StartedGitea,
  repo: { name: string; autoInit: boolean; defaultBranch: string },
): Promise<void> {
  const resp = await fetch(`${gitea.url}/api/v1/user/repos`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `token ${gitea.token}` },
    body: JSON.stringify({
      name: repo.name,
      auto_init: repo.autoInit,
      default_branch: repo.defaultBranch,
      private: false,
    }),
  });
  if (!resp.ok) {
    throw new Error(`gitea repo creation failed: ${resp.status} ${await resp.text()}`);
  }
}

function branchUrl(gitea: StartedGitea, repo: string, branch: string): string {
  return `${gitea.url}/api/v1/repos/${GITEA_USER}/${repo}/branches/${encodeURIComponent(branch)}`;
}

/** The commit `branch` points at in `<GITEA_USER>/<repo>`, or null if it doesn't exist. */
export async function giteaBranchSha(
  gitea: StartedGitea,
  repo: string,
  branch: string,
): Promise<string | null> {
  const resp = await fetch(branchUrl(gitea, repo, branch), {
    headers: { Authorization: `token ${gitea.token}` },
  });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`gitea branch read failed: ${resp.status} ${await resp.text()}`);
  return BranchSchema.parse(await resp.json()).commit.id;
}

/** Deletes `branch` from `<GITEA_USER>/<repo>`; a branch that doesn't exist counts as deleted. */
export async function deleteGiteaBranch(
  gitea: StartedGitea,
  repo: string,
  branch: string,
): Promise<void> {
  const resp = await fetch(branchUrl(gitea, repo, branch), {
    method: "DELETE",
    headers: { Authorization: `token ${gitea.token}` },
  });
  if (!resp.ok && resp.status !== 404) {
    throw new Error(`gitea branch delete failed: ${resp.status} ${await resp.text()}`);
  }
}
