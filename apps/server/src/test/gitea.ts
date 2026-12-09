/**
 * A Gitea server for integration tests that push over HTTP: the container
 * `dev/containers.ts` pins, an admin user, and a token every push and fetch
 * authenticates with.
 */

import type { StartedTestContainer } from "testcontainers";
import { gitea as giteaContainer } from "../../dev/containers.js";

export const GITEA_USER = "cogmo-test";
const GITEA_PASSWORD = "Cogmo-Test-Password-1234567890";
const GITEA_PORT = 3000;

export interface StartedGitea {
  readonly container: StartedTestContainer;
  /** The port the host publishes Gitea's HTTP on. */
  readonly port: number;
  /** `http://<testcontainers host>:<port>`. */
  readonly url: string;
  /** A token for {@link GITEA_USER}, with repository write. */
  readonly token: string;
}

export async function startGitea(): Promise<StartedGitea> {
  const container = await giteaContainer().start();
  const port = container.getMappedPort(GITEA_PORT);
  const url = `http://${container.getHost()}:${port}`;

  await container.exec([
    "su",
    "git",
    "-c",
    `gitea admin user create --username ${GITEA_USER} --password ${GITEA_PASSWORD} --email ${GITEA_USER}@example.com --admin --must-change-password=false`,
  ]);

  const tokenResp = await fetch(`${url}/api/v1/users/${GITEA_USER}/tokens`, {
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
  if (!tokenResp.ok) {
    throw new Error(`gitea token creation failed: ${tokenResp.status} ${await tokenResp.text()}`);
  }
  const { sha1: token } = (await tokenResp.json()) as { sha1: string };
  return { container, port, url, token };
}

/** Creates `<GITEA_USER>/<name>`, with an initial commit on `main` when `autoInit`. */
export async function createGiteaRepo(
  gitea: StartedGitea,
  repo: { name: string; autoInit: boolean },
): Promise<void> {
  const resp = await fetch(`${gitea.url}/api/v1/user/repos`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `token ${gitea.token}` },
    body: JSON.stringify({
      name: repo.name,
      auto_init: repo.autoInit,
      default_branch: "main",
      private: false,
    }),
  });
  if (!resp.ok) {
    throw new Error(`gitea repo creation failed: ${resp.status} ${await resp.text()}`);
  }
}

/** The commit `branch` points at in `<GITEA_USER>/<repo>`, or null if it doesn't exist. */
export async function giteaBranchSha(
  gitea: StartedGitea,
  repo: string,
  branch: string,
): Promise<string | null> {
  const resp = await fetch(
    `${gitea.url}/api/v1/repos/${GITEA_USER}/${repo}/branches/${encodeURIComponent(branch)}`,
    { headers: { Authorization: `token ${gitea.token}` } },
  );
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`gitea branch read failed: ${resp.status} ${await resp.text()}`);
  const { commit } = (await resp.json()) as { commit: { id: string } };
  return commit.id;
}
