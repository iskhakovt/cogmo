/**
 * What a stage's tool list means (design/pipelines.md → Safety). Compiling,
 * previewing and running a stage all read it here, so the preview shows what
 * the stage gets.
 */

import { compileToolMatchers, type ToolSource } from "../tool-matchers.js";

/** A tool a stage may be offered, and whose it is. */
export interface StageTool {
  readonly name: string;
  readonly source: ToolSource;
}

/**
 * What a stage without a tool list gets: Cogmo's own tools that read its own
 * stores. None reaches outside, so text a stage reads can't have it send
 * anything there.
 */
export const DEFAULT_STAGE_TOOLS: ReadonlyArray<string> = [
  "get_current_time",
  "memory_recall",
  "memory_reflect",
  "core_memory_read",
  "read_file",
  "list_files",
];

/**
 * Whether a stage's list covers a tool. A pattern covers Cogmo's own tools
 * only: a tool server's tool or a skill, whose name and effect someone else
 * chose, is covered by its exact name alone, so none added later is in a stage
 * unasked.
 */
export function stageToolMatcher(
  list: ReadonlyArray<string> | undefined,
): (tool: StageTool) => boolean {
  if (list === undefined) {
    return ({ name, source }) => source === "cogmo" && DEFAULT_STAGE_TOOLS.includes(name);
  }
  const covers = compileToolMatchers(list);
  return ({ name, source }) => (source === "cogmo" ? covers(name) : list.includes(name));
}

/** Entries of a stage's list that are patterns, not a tool's name, which may hold a dot. */
export function stageToolPatterns(list: ReadonlyArray<string>): string[] {
  return list.filter((entry) => !/^[\w.-]+$/.test(entry));
}
