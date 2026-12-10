/**
 * The orphan run-branch sweep on the dev server, over the production
 * activities with a faked store, secrets and GitHub: the weekly run fans out
 * one event per repo, keyed on its trigger, and each repo's sweep runs on one
 * lane, two at a time. A delete GitHub rejects fails at once and a 5xx is
 * retried, each counted and passed; a plan whose identity is missing fails
 * its run on the first attempt.
 */

import { RequestError } from "@octokit/request-error";
import { ApplicationFailure } from "@temporalio/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import { gitHubIdentitySecretName } from "../../secrets/github.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { FLOW_CAPS, flowWorkflowId } from "../../temporal/flow/dispatcher.js";
import {
  deleteSchedules,
  type FlowHarness,
  recordHistory,
  runCronOnce,
  startFlowHarness,
  until,
  wait,
} from "../../temporal/test/harness.js";
import { expectDefined } from "../../test/assertions.js";
import { codingRepoRow } from "../../test/coding-fixtures.js";
import {
  createRunBranchSweepActivities,
  runBranchSweepCronFunction,
  runBranchSweepRepoFunction,
} from "./cleanup-orphan-run-branches.js";
import type { CodingStore } from "./store/index.js";

const REPOS = ["repo-a", "repo-b", "repo-c", "repo-d"];
/** Task ids, in the order of their age. */
const BROKEN = "019d0000-0000-7000-8000-000000000001";
const FINE = "019d0000-0000-7000-8000-000000000002";
const FLAKY = "019d0000-0000-7000-8000-000000000003";
/** Each repo's `cogmo/run/*` refs, by task id; no task row matches, so every one is stale. */
const REFS: Record<string, string[]> = {
  "repo-a": [FLAKY, BROKEN, FINE],
  "repo-c": [],
};
const IDENTITY = JSON.stringify({
  pat: "ghp_test",
  sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----",
  sshPublicKey: "ssh-ed25519 AAAA",
  login: "cogmo-bot",
  id: "12345",
});

const planning = { now: 0, max: 0 };
const deletes: string[] = [];
const identityReads: string[] = [];

function githubError(status: number): RequestError {
  return new RequestError(`simulated ${status}`, status, {
    request: { method: "DELETE", url: "https://api.github.com/", headers: {} },
    response: { status, url: "https://api.github.com/", headers: {}, data: {} },
  });
}

const store = mock<CodingStore>();
store.listRepos.mockImplementation(async () =>
  REPOS.map((id) => codingRepoRow({ id, remoteUrl: `https://github.com/owner/${id}.git` })),
);
store.getRepoById.mockImplementation(async (_tx, id) => {
  planning.now++;
  planning.max = Math.max(planning.max, planning.now);
  await wait(400);
  planning.now--;
  if (id === "repo-b") return undefined;
  return codingRepoRow({
    id,
    remoteUrl: `https://github.com/owner/${id}.git`,
    identityName: id === "repo-d" ? "missing" : "default",
  });
});
store.getTasksByIds.mockResolvedValue([]);

const secretsStore = mock<SecretsStore>();
secretsStore.getSecret.mockImplementation(async (_tx, name) => {
  identityReads.push(name);
  return name === gitHubIdentitySecretName("default") ? IDENTITY : undefined;
});

const octokit = {
  git: {
    listMatchingRefs: async () => ({ data: [] }),
    deleteRef: async ({ ref }: { ref: string }) => {
      const taskId = ref.replace("heads/cogmo/run/", "");
      deletes.push(taskId);
      if (taskId === BROKEN) throw githubError(403);
      if (taskId === FLAKY && deletes.filter((id) => id === FLAKY).length === 1) {
        throw githubError(502);
      }
      return { status: 204 };
    },
  },
  paginate: async (_method: unknown, params: { repo: string }) =>
    (REFS[params.repo] ?? []).map((id) => ({ ref: `refs/heads/cogmo/run/${id}` })),
};

const FAKE_TX = { __mockTx: true } as never;
const runInTx: Transactor = (cb) => cb(FAKE_TX);

const activities = createRunBranchSweepActivities({
  runInTx,
  store,
  secretsStore,
  remoteDigestKey: new Uint8Array(32),
  octokitFactory: () => octokit as never,
});

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness(
    [runBranchSweepCronFunction, runBranchSweepRepoFunction],
    FLOW_CAPS,
    { activities: { ...activities } },
  );
});

afterAll(async () => {
  if (flow === undefined) return;
  await deleteSchedules(flow);
  await flow.close();
});

async function repoSweeps(): Promise<Map<string, unknown>> {
  const client = flow.temporal.client.workflow;
  const results = new Map<string, unknown>();
  for await (const run of client.list({
    query: `WorkflowId STARTS_WITH "${runBranchSweepRepoFunction.id}:" AND ExecutionStatus = "Completed"`,
  })) {
    results.set(run.workflowId, await client.getHandle(run.workflowId).result());
  }
  return results;
}

/** The types of the `ApplicationFailure`s on an error's cause chain. */
function failureTypes(error: unknown): string[] {
  const types: string[] = [];
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof ApplicationFailure) types.push(cause.type ?? "Error");
  }
  return types;
}

describe("the orphan run-branch sweep", () => {
  it("fans out one sweep per repo, runs them two at a time, and counts each repo's deletes", {
    timeout: 60_000,
  }, async () => {
    const cron = await runCronOnce(flow, runBranchSweepCronFunction);

    expect(await cron.result).toEqual({ repos: 4, fanOut: 4 });
    const trigger = `cron:${runBranchSweepCronFunction.id}:`;
    const fanOut = flow.inngestSent.flatMap((e) =>
      e.name === "coding/run-branch-sweep/repo"
        ? [{ id: expectDefined(e.id, "fan-out id"), repoId: e.data.repoId }]
        : [],
    );
    expect(fanOut.map((e) => e.repoId)).toEqual(REPOS);
    for (const [i, event] of fanOut.entries()) {
      expect(event.id).toMatch(
        new RegExp(`^${trigger}.+:${runBranchSweepCronFunction.id}:fan-out-${REPOS[i]}$`),
      );
    }

    const sweepId = (repo: string) =>
      flowWorkflowId(
        runBranchSweepRepoFunction.id,
        expectDefined(
          fanOut.find((e) => e.repoId === repo),
          repo,
        ).id,
      );
    await until(async () => (await repoSweeps()).size === 3, 30_000);
    const results = await repoSweeps();
    const done = (repoId: string, deleted: number, errors: number) => ({
      repoId,
      deleted,
      skipped: 0,
      deferred: 0,
      errors,
    });
    expect(results.get(sweepId("repo-a"))).toEqual(done("repo-a", 2, 1));
    expect(results.get(sweepId("repo-b"))).toEqual(done("repo-b", 0, 0));
    expect(results.get(sweepId("repo-c"))).toEqual(done("repo-c", 0, 0));
    expect(planning.max).toBe(2);
    // Oldest first; the 403 once, the 502 retried.
    expect(deletes).toEqual([BROKEN, FINE, FLAKY, FLAKY]);

    const failure = await flow.temporal.client.workflow
      .getHandle(sweepId("repo-d"))
      .result()
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failureTypes(failure)).toContain("identity_unavailable");
    expect(
      identityReads.filter((name) => name === gitHubIdentitySecretName("missing")),
    ).toHaveLength(1);

    await recordHistory(flow, "run-branch-sweep-cron", cron.workflowId, null);
    await recordHistory(
      flow,
      "run-branch-sweep-repo",
      flowWorkflowId(runBranchSweepRepoFunction.id, expectDefined(fanOut[0]?.id, "repo-a's event")),
      null,
    );
  });
});
