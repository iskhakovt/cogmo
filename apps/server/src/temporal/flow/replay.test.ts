import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { historyFromJSON } from "@temporalio/common/proto-utils";
import { Worker } from "@temporalio/worker";
import { describe, expect, it } from "vitest";
import { logger } from "../../logger.js";
import { expectDefined } from "../../test/assertions.js";
import { bundleWorkflows } from "../worker.js";

// Histories the integration tier records under RECORD=1, one per workflow and
// mechanism, and one per branch chosen for commands no other history holds. A
// workflow change that alters the commands an old history expects fails here
// as nondeterminism. They replay against the test bundle, whose interceptors
// shaped them.
const FIXTURES = new URL("../../../test/fixtures/temporal/", import.meta.url);
const NAMES = readdirSync(FIXTURES)
  .filter((file) => file.endsWith(".history.json"))
  .map((file) => file.slice(0, -".history.json".length))
  .sort();

const EXPECTED = [
  "boundary-janitor",
  "boundary-prompt-edit",
  "boundary-waiter-cancel",
  "boundary-waiter-timeout",
  "coding-announce-task-failure",
  "coding-auto-register-skill",
  "coding-failure-notice",
  "coding-leftovers",
  "coding-progress",
  "coding-task-execute",
  "coding-task-execute-fix",
  "coding-task-execute-lost-hand-off",
  "coding-task-execute-shutdown",
  "coding-task-run-failed",
  "coding-task-start",
  "coding-task-start-cancelled",
  "coding-task-start-kept-worktree",
  "coding-task-start-left",
  "coding-task-start-lost-hand-off",
  "coding-task-start-shutdown",
  "coding-task-verify",
  "coding-task-verify-hand-back",
  "coding-task-verify-install-hand-back",
  "coding-task-verify-install-waits",
  "coding-task-verify-lost-push-mark",
  "coding-task-verify-pr-failed",
  "coding-task-verify-presubmit-failed",
  "coding-task-verify-publish-failed",
  "coding-task-verify-sessions",
  "coding-task-verify-suite-hand-back",
  "coding-task-verify-unrecorded-failure",
  "cooldown-lapse-wake",
  "cooldown-lapse-wake-unconfirmed",
  "cron-tick",
  "debounce-router",
  "direct-reply-sweep",
  "entity-buffered-completion",
  "idle-timer",
  "lane-alarms",
  "lane-buffered-completion",
  "lane-continue-as-new",
  "lane-failures",
  "model-catalog-refresh",
  "observer",
  "observer-backlog",
  "observer-backlog-delay",
  "observer-consolidation",
  "observer-failed",
  // By a release without follow-ups, on fires that ask for one: `patched` in the workflow.
  "observer-failed-without-follow-up",
  "observer-without-follow-up",
  "pipeline-gate-prompt",
  "pipeline-gate-resolver",
  "pipeline-gate-resolver-failed",
  "pipeline-gate-waiter-left-gate",
  "pipeline-gate-waiter-timeout",
  "pipeline-stage-abandoned",
  "pipeline-stage-agentic",
  "pipeline-stage-cancelled-delivering",
  "pipeline-stage-cancelled-finishing",
  "pipeline-stage-cancelled-streaming",
  "pipeline-stage-cancelled-unwritten",
  "pipeline-stage-cancelled-waiting",
  "pipeline-stage-cancelled-writing",
  "pipeline-stage-completed",
  "pipeline-stage-continue-as-new",
  "pipeline-stage-continued",
  "pipeline-stage-degraded-empty",
  "pipeline-stage-degraded-refused",
  "pipeline-stage-failed",
  "pipeline-stage-gate",
  "pipeline-stage-held",
  "pipeline-stage-invalid",
  "pipeline-stage-open-lost",
  "pipeline-stage-paused",
  "pipeline-stage-persist-lost",
  "pipeline-stage-resumed",
  "pipeline-stage-spent",
  "pipeline-stage-truncated",
  "report-stage-failure",
  "report-stage-failure-cancelled",
  "report-stage-failure-held",
  "report-turn-failure",
  "resume-paused-turn",
  "route-wake",
  "route-wake-interrupt",
  "route-wake-notify-paused",
  "sandbox-reaper",
  "scheduled-task-fire",
  "scheduled-task-ticker",
  "skill-cron-fire",
  "skill-cron-fire-skipped",
  "skill-cron-ticker",
  "skill-deploy-outcome",
  "skill-draft",
  "skill-draft-parked",
  "skill-draft-sweep",
  "skill-run-returned",
  "skill-run-returned-unplaced",
  "skill-runs-sweeper",
  "skill-venvs-reaper",
  "skills-mirror-reconcile",
  "turn-abandoned",
  "turn-continue-as-new",
  "turn-degraded",
  "turn-delivery-failed",
  "turn-failed",
  "turn-in-cooldown",
  "turn-interrupted",
  "turn-pause-ceiling",
  "turn-paused",
  "turn-plain",
  "turn-reconcile",
  "turn-released",
  "turn-retention",
  "turn-tools",
  "window-burst",
  "window-cancel",
  "window-cancel-reopen",
  "window-ceiling",
  "window-continue-as-new",
  "window-firing-reopen",
  "window-orderless",
  "window-orderless-continue-as-new",
];

/** A fixture under its recorded workflow id, which the test interceptors key their faults on. */
function history(name: string) {
  const json: unknown = JSON.parse(readFileSync(new URL(`${name}.history.json`, FIXTURES), "utf8"));
  const history = historyFromJSON(json);
  const started = history.events?.[0]?.workflowExecutionStartedEventAttributes;
  return {
    name,
    workflowId: expectDefined(started?.workflowId, `${name}'s workflow id`),
    runId: expectDefined(started?.originalExecutionRunId, `${name}'s run id`),
    history,
  };
}

describe("workflow replay", () => {
  it("has a recorded history for each workflow and mechanism", () => {
    expect(NAMES).toEqual(EXPECTED);
  });

  it("replays every recorded history against the current code", { timeout: 60_000 }, async () => {
    const test = (file: string) => fileURLToPath(new URL(`../test/${file}`, import.meta.url));
    const workflowBundle = await bundleWorkflows({
      workflowsPath: test("workflows.ts"),
      interceptorModules: [test("hold-interceptor.ts"), test("fault-interceptor.ts")],
      logger,
    });
    const histories = NAMES.map(history);
    // By run: a continued workflow's runs share one id.
    const names = new Map(histories.map(({ name, runId }) => [runId, name]));
    const results: Array<{ name: string | undefined; error: unknown }> = [];
    for await (const result of Worker.runReplayHistories({ workflowBundle }, histories))
      results.push({ name: names.get(result.runId), error: result.error });
    expect(results).toEqual(NAMES.map((name) => ({ name, error: undefined })));
  });
});
