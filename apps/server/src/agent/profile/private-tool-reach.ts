/**
 * What a private profile's tool set lets out, for the operator to read before
 * and after marking it (design/agents.md → Private Profiles).
 */

import { match } from "ts-pattern";
import { PRIVATE_PROFILE_CLOSED_TOOLS, readPrivateToolEntry } from "../tool-matchers.js";

/**
 * The built-ins known to stay inside: they reach Cogmo's own stores and the
 * chat, and nothing else. Any other named tool is reported.
 */
export const TOOLS_KNOWN_INSIDE: ReadonlySet<string> = new Set([
  "get_current_time",
  "memory_recall",
  "memory_reflect",
  "core_memory_read",
  "read_file",
  "list_files",
  "send_document",
  "schedule_task",
  "list_tasks",
  "remove_task",
  "list_pipelines",
  "activate_pipeline",
  "start_pipeline",
]);

export interface PrivateToolReach {
  /** Entries offering a tool not known to stay inside. */
  readonly outside: ReadonlyArray<string>;
  /** Tools a private profile never offers. */
  readonly closed: ReadonlyArray<string>;
  /** Patterns that name no tool server, so offer nothing. */
  readonly ignored: ReadonlyArray<string>;
}

export function privateToolReach(toolSet: ReadonlyArray<string>): PrivateToolReach {
  const kindOf = (entry: string) =>
    match(readPrivateToolEntry(entry))
      .returnType<keyof PrivateToolReach | "inside">()
      .with({ kind: "ignored" }, () => "ignored")
      .with({ kind: "server" }, () => "outside")
      .with({ kind: "exact" }, ({ name }) => {
        if (PRIVATE_PROFILE_CLOSED_TOOLS.has(name)) return "closed";
        return TOOLS_KNOWN_INSIDE.has(name) ? "inside" : "outside";
      })
      .exhaustive();
  return {
    outside: toolSet.filter((entry) => kindOf(entry) === "outside"),
    closed: toolSet.filter((entry) => kindOf(entry) === "closed"),
    ignored: toolSet.filter((entry) => kindOf(entry) === "ignored"),
  };
}
