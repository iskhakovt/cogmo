import { fileURLToPath } from "node:url";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { logger } from "../logger.js";
import { bundleWorkflows, WORKFLOWS_ENTRY } from "./worker.js";

describe("bundleWorkflows", () => {
  it("bundles the production workflows", { timeout: 60_000 }, async () => {
    const { code } = await bundleWorkflows({
      workflowsPath: WORKFLOWS_ENTRY,
      interceptorModules: [],
      logger,
    });
    for (const name of [
      "laneWorkflow",
      "debounceWindowWorkflow",
      "cronTickWorkflow",
      "resumePausedTurnWorkflow",
    ])
      expect(code).toContain(name);
  });

  it("refuses a workflow that imports what the sandbox can't hold", {
    timeout: 60_000,
  }, async () => {
    const lines: string[] = [];
    const capture = pino({ level: "info" }, { write: (line: string) => lines.push(line) });
    await expect(
      bundleWorkflows({
        workflowsPath: fileURLToPath(new URL("./test/disallowed.workflow.ts", import.meta.url)),
        interceptorModules: [],
        logger: capture,
      }),
    ).rejects.toThrow("Webpack finished with errors");
    expect(lines.join("")).toContain("ERROR in node:fs");
  });
});
