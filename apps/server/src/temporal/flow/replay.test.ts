import { readFileSync } from "node:fs";
import { historyFromJSON } from "@temporalio/common/proto-utils";
import { Worker } from "@temporalio/worker";
import { describe, expect, it } from "vitest";
import { logger } from "../../logger.js";
import { bundleWorkflows, WORKFLOWS_ENTRY } from "../worker.js";

// Histories the integration tier records under RECORD=1; a workflow change that
// alters the commands an old history expects fails here as nondeterminism.
function history(name: string) {
  const url = new URL(`../../../test/fixtures/temporal/${name}.history.json`, import.meta.url);
  return { workflowId: name, history: historyFromJSON(JSON.parse(readFileSync(url, "utf8"))) };
}

describe("workflow replay", () => {
  it("replays the recorded lane and window histories against the current code", {
    timeout: 60_000,
  }, async () => {
    const workflowBundle = await bundleWorkflows({
      workflowsPath: WORKFLOWS_ENTRY,
      interceptorModules: [],
      logger,
    });
    const results: Array<{ workflowId: string; error: unknown }> = [];
    for await (const result of Worker.runReplayHistories({ workflowBundle }, [
      history("lane"),
      history("window"),
    ]))
      results.push({ workflowId: result.workflowId, error: result.error });
    expect(results).toEqual([
      { workflowId: "lane", error: undefined },
      { workflowId: "window", error: undefined },
    ]);
  });
});
