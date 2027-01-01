/**
 * Which of a turn's tools a pipeline stage may use.
 *
 * `restrictToStage`'s input is the registry the profile already allows (`buildLiveToolCatalog`
 * over the profile's `toolSet`), so a stage can only ever narrow it — an
 * allowlist naming a tool the profile can't see matches nothing. The pipeline
 * tools are removed unconditionally: a run must not define, activate or start
 * pipelines, which is the self-modification path the activation tap exists to
 * guard.
 */

import { ToolRegistry, type ToolSpec } from "../tools.js";
import { authorize } from "../turn-authority.js";
import { type StageTool, stageToolMatcher } from "./stage-tool-list.js";
import { PIPELINE_TOOL_NAMES } from "./tools.js";

export function restrictToStage(
  profileTools: ToolRegistry,
  stageList: ReadonlyArray<string> | undefined,
): ToolRegistry {
  const covers = stageToolMatcher(stageList);
  const registry = new ToolRegistry();
  for (const spec of profileTools.snapshot()) {
    if (!PIPELINE_TOOL_NAMES.includes(spec.name) && covers(stageToolOf(spec))) {
      registry.register(spec);
    }
  }
  return registry;
}

/**
 * The tools of `turnTools` a definition's stage may name: those with a live
 * spec that a pipeline turn may call (design/agents.md → Turn Authority), the
 * pipeline tools excluded. A tool with no live spec binds as `any_turn`, which
 * says nothing about its declaration.
 */
export function stageToolsOf(turnTools: ToolRegistry, live: ToolRegistry): StageTool[] {
  return turnTools.snapshot().flatMap(({ name }) => {
    const spec = live.get(name);
    if (
      spec === undefined ||
      PIPELINE_TOOL_NAMES.includes(name) ||
      authorize({ kind: "turn", source: "pipeline" }, spec).kind !== "allowed"
    ) {
      return [];
    }
    return [stageToolOf(spec)];
  });
}

function stageToolOf({ name, source }: ToolSpec): StageTool {
  return { name, source: source ?? "cogmo" };
}
