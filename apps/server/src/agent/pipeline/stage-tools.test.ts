import { ok } from "neverthrow";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { expectDefined } from "../../test/assertions.js";
import { defineTool, ToolRegistry } from "../tools.js";
import { restrictToStage, stageToolsOf } from "./stage-tools.js";

function registryOf(...names: string[]): ToolRegistry {
  const registry = new ToolRegistry();
  for (const name of names) {
    registry.register(
      defineTool({
        retry: "safe",
        requires: "any_turn",
        name,
        description: name,
        schema: z.object({}),
        handler: async () => ok("ok"),
      }),
    );
  }
  return registry;
}

function external(registry: ToolRegistry, name: string, source: "mcp" | "skill"): void {
  registry.register({ ...expectDefined(registryOf(name).get(name), name), source });
}

const names = (registry: ToolRegistry) => registry.snapshot().map((t) => t.name);

describe("restrictToStage", () => {
  it("offers a stage without a list Cogmo's reading tools alone", () => {
    const profileTools = registryOf(
      "memory_recall",
      "memory_retain",
      "read_file",
      "write_file",
      "web_search",
      "subagent__critic",
      "start_pipeline",
    );
    external(profileTools, "mcp__github__create_issue", "mcp");
    external(profileTools, "publish_post", "skill");

    expect(names(restrictToStage(profileTools, undefined))).toEqual(["memory_recall", "read_file"]);
  });

  it("offers a stage without a list no skill that has a reading tool's name", () => {
    const profileTools = registryOf("memory_recall");
    external(profileTools, "core_memory_read", "skill");
    expect(names(restrictToStage(profileTools, undefined))).toEqual(["memory_recall"]);
  });

  it.each(["*", "mcp__*", "mcp__github__*", "publish_*", "!web_search"])(
    "%s covers no tool server's tool and no skill",
    (pattern) => {
      const profileTools = registryOf("web_search");
      external(profileTools, "mcp__github__create_issue", "mcp");
      external(profileTools, "publish_post", "skill");
      expect(names(restrictToStage(profileTools, [pattern]))).not.toContain(
        "mcp__github__create_issue",
      );
      expect(names(restrictToStage(profileTools, [pattern]))).not.toContain("publish_post");
    },
  );

  it("offers a tool server's tool and a skill named exactly", () => {
    const profileTools = registryOf("web_search");
    external(profileTools, "mcp__github__create_issue", "mcp");
    external(profileTools, "mcp__github__delete_repo", "mcp");
    external(profileTools, "publish_post", "skill");
    expect(
      names(restrictToStage(profileTools, ["mcp__github__create_issue", "publish_post"])),
    ).toEqual(["mcp__github__create_issue", "publish_post"]);
  });

  it("narrows to the stage's exact names and globs", () => {
    const profileTools = registryOf("memory_recall", "memory_retain", "web_search", "read_file");
    expect(names(restrictToStage(profileTools, ["memory_*", "read_file"]))).toEqual([
      "memory_recall",
      "memory_retain",
      "read_file",
    ]);
  });

  it("drops pipeline tools even when the allowlist names them", () => {
    const profileTools = registryOf("start_pipeline", "activate_pipeline", "web_search");
    expect(names(restrictToStage(profileTools, ["*_pipeline", "web_search"]))).toEqual([
      "web_search",
    ]);
  });

  it("cannot widen past the profile — an allowlisted tool the profile lacks stays absent", () => {
    const profileTools = registryOf("web_search");
    expect(names(restrictToStage(profileTools, ["web_search", "delegate_coding"]))).toEqual([
      "web_search",
    ]);
  });

  it("returns a fresh registry without mutating the input", () => {
    const profileTools = registryOf("web_search", "read_file");
    restrictToStage(profileTools, ["web_search"]);
    expect(names(profileTools)).toEqual(["web_search", "read_file"]);
  });
});

describe("stageToolsOf", () => {
  it("leaves out pipeline tools, tools a stage would be refused and tools with no live spec", () => {
    const turnTools = registryOf("web_search", "list_pipelines", "schedule_task", "generate_image");
    const live = registryOf("web_search", "list_pipelines", "not_offered");
    live.register({
      ...expectDefined(turnTools.get("schedule_task"), "schedule_task"),
      requires: "user_turn",
    });

    expect(stageToolsOf(turnTools, live)).toEqual([{ name: "web_search", source: "cogmo" }]);
  });
});
