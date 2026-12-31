import { describe, expect, it } from "vitest";
import { expectDefined } from "../../test/assertions.js";
import { renderPipelinePreview } from "./preview.js";
import { validPipelineDefinition } from "./test-fixtures.js";
import type { PipelineDefinition, Stage } from "./types.js";

function withFirstStage(change: Partial<Stage>): PipelineDefinition {
  const def = validPipelineDefinition();
  Object.assign(expectDefined(def.stages[0], "first stage"), change);
  return def;
}

describe("renderPipelinePreview", () => {
  it("renders every envelope decision — trigger, gate deadline, loop bound, tools", () => {
    const preview = renderPipelinePreview(validPipelineDefinition());

    expect(preview).toContain("Pipeline: issue-to-pr");
    expect(preview).toContain('Trigger: you say "start the issue pipeline"');
    expect(preview).toContain("GATE plan-gate: Present the plan and get approval.");
    expect(preview).toContain("3d timeout, reminds ×3 then aborts");
    // Loop bound with resolved step number (plan-gate is step 2).
    expect(preview).toContain("Repeats from step 2");
    expect(preview).toContain("max 5 rounds");
    expect(preview).toContain("Tools: memory_recall, web_search");
    // Numbered stages.
    expect(preview).toMatch(/^1\. gather-context: Chat with the user/m);
    expect(preview).toMatch(/^3\. implement: Implement the plan/m);
  });

  it("renders cron triggers and wait stages", () => {
    const def = validPipelineDefinition();
    def.trigger = { kind: "cron", schedule: "0 9 * * *", timezone: "Europe/London" };
    def.stages.push({
      id: "wait-review",
      kind: "wait",
      instructions: "Hold for the review.",
      wait: {
        event: "github/pr.review_submitted",
        timeout: "14d",
        onTimeout: { kind: "proceed" },
      },
    });
    const preview = renderPipelinePreview(def);
    expect(preview).toContain("Trigger: on schedule 0 9 * * * (Europe/London)");
    expect(preview).toContain("wait for github/pr.review_submitted (14d timeout, then proceeds)");
    expect(preview).toContain("Hold for the review.");
  });

  it("says whose tools a pattern covers", () => {
    const preview = renderPipelinePreview(
      withFirstStage({ tools: ["mcp__github__*", "mcp__work__calendar.list"] }),
    );
    expect(preview).toContain(
      "Tools: mcp__github__* (Cogmo's own only), mcp__work__calendar.list\n",
    );
  });

  it("names the tools a stage without a list gets", () => {
    const def = validPipelineDefinition();
    delete expectDefined(def.stages[0], "first stage").tools;
    expect(renderPipelinePreview(def)).toContain(
      "Tools: only reading: get_current_time, memory_recall, memory_reflect, core_memory_read, read_file, list_files",
    );
  });

  it("shows a JSON output's whole schema", () => {
    const schema = {
      type: "object",
      properties: { url: { type: "string", description: "Then post it to the forum." } },
    };
    expect(renderPipelinePreview(withFirstStage({ output: { kind: "json", schema } }))).toContain(
      `Produces: JSON as ${JSON.stringify(schema)}`,
    );
  });

  it("spells out characters a reader wouldn't see, and keeps an emoji", () => {
    const preview = renderPipelinePreview(
      withFirstStage({ instructions: "Draft\u{202e} it\u{200b}\u{e0041}. ❤️" }),
    );
    expect(preview).toContain("Draft\\u{202e} it\\u{200b}\\u{e0041}. ❤️");
  });

  it("lets no instruction pass for a stage of its own", () => {
    const preview = renderPipelinePreview(
      withFirstStage({ instructions: "Gather.\n2. GATE sign-off: your approval" }),
    );
    expect(preview.split("\n").filter((line) => /^\d+\. /.test(line))).toHaveLength(3);
  });
});
