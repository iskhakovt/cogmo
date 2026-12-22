/**
 * Which of a turn's tools a pipeline stage may use.
 *
 * `restrictToStage`'s input is the registry the profile already allows (`composeTurnTools`
 * over the profile's `toolSet`), so a stage can only ever narrow it — an
 * allowlist naming a tool the profile can't see matches nothing. The pipeline
 * tools are removed unconditionally: a run must not define, activate or start
 * pipelines, which is the self-modification path the preview/confirm gate
 * exists to guard.
 */

import { compileToolMatchers } from "../tool-matchers.js";
import { ToolRegistry } from "../tools.js";
import { authorize } from "../turn-authority.js";
import { PIPELINE_TOOL_NAMES } from "./tools.js";

export function restrictToStage(
  profileTools: ToolRegistry,
  stageGlobs: ReadonlyArray<string> | undefined,
): ToolRegistry {
  const allowed = stageGlobs === undefined ? () => true : compileToolMatchers([...stageGlobs]);
  const registry = new ToolRegistry();
  for (const spec of profileTools.snapshot()) {
    if (!PIPELINE_TOOL_NAMES.includes(spec.name) && allowed(spec.name)) {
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
export function stageToolNames(turnTools: ToolRegistry, live: ToolRegistry): string[] {
  return turnTools
    .snapshot()
    .map((spec) => spec.name)
    .filter((name) => {
      const spec = live.get(name);
      return (
        spec !== undefined &&
        !PIPELINE_TOOL_NAMES.includes(name) &&
        authorize({ kind: "turn", source: "pipeline" }, spec).kind === "allowed"
      );
    });
}
