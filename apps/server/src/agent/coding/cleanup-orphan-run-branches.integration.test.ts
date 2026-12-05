/**
 * The orphan run-branch sweep on the dev server: the weekly run fans out one
 * event per repo, keyed on its trigger, and each repo's sweep runs on one
 * lane, two at a time, counting a delete that fails out of its attempts and
 * continuing past it.
 */

import { ApplicationFailure } from "@temporalio/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import {
  type RunBranchRemote,
  type RunBranchSweepActivities,
  type RunBranchSweepPlan,
  runBranchSweepCronFunction,
  runBranchSweepRepoFunction,
} from "./cleanup-orphan-run-branches.js";

const REMOTE: RunBranchRemote = { owner: "owner", repo: "example", identityName: "default" };
const REPOS = ["repo-a", "repo-b", "repo-c"];
const PLANS: Record<string, RunBranchSweepPlan> = {
  "repo-a": { kind: "planned", remote: REMOTE, stale: ["flaky", "broken", "fine"], skipped: 1 },
  "repo-b": { kind: "repo_gone" },
  "repo-c": { kind: "planned", remote: REMOTE, stale: [], skipped: 2 },
};

const planning = { now: 0, max: 0 };
const deletes: string[] = [];

const activities: RunBranchSweepActivities = {
  listRunBranchSweepRepos: async () => REPOS,
  planRunBranchSweep: async (repoId) => {
    planning.now++;
    planning.max = Math.max(planning.max, planning.now);
    await wait(400);
    planning.now--;
    return expectDefined(PLANS[repoId], repoId);
  },
  deleteRunBranch: async ({ taskId }) => {
    deletes.push(taskId);
    if (taskId === "broken") throw ApplicationFailure.nonRetryable("403", "forbidden");
    if (taskId === "flaky" && deletes.filter((id) => id === "flaky").length === 1) {
      throw new Error("simulated 502");
    }
  },
};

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

describe("the orphan run-branch sweep", () => {
  it("fans out one sweep per repo, runs them two at a time, and counts each repo's deletes", {
    timeout: 60_000,
  }, async () => {
    const cron = await runCronOnce(flow, runBranchSweepCronFunction);

    expect(await cron.result).toEqual({ repos: 3, fanOut: 3 });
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

    await until(async () => (await repoSweeps()).size === 3, 30_000);
    const results = await repoSweeps();
    const resultOf = (repo: string) =>
      results.get(
        flowWorkflowId(
          runBranchSweepRepoFunction.id,
          expectDefined(
            fanOut.find((e) => e.repoId === repo),
            repo,
          ).id,
        ),
      );
    expect(resultOf("repo-a")).toEqual({ repoId: "repo-a", deleted: 2, skipped: 1, errors: 1 });
    expect(resultOf("repo-b")).toEqual({ repoId: "repo-b", deleted: 0, skipped: 0, errors: 0 });
    expect(resultOf("repo-c")).toEqual({ repoId: "repo-c", deleted: 0, skipped: 2, errors: 0 });
    expect(planning.max).toBe(2);
    expect(deletes).toEqual(["flaky", "flaky", "broken", "fine"]);

    await recordHistory(flow, "run-branch-sweep-cron", cron.workflowId, null);
    await recordHistory(
      flow,
      "run-branch-sweep-repo",
      flowWorkflowId(runBranchSweepRepoFunction.id, expectDefined(fanOut[0]?.id, "repo-a's event")),
      null,
    );
  });
});
