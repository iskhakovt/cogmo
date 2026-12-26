/**
 * What a private profile's tool set lets out, for the operator to read before
 * and after marking it (design/agents.md → Private Profiles).
 */

import * as R from "remeda";
import { match } from "ts-pattern";
import {
  PRIVATE_PROFILE_CLOSED_TOOLS,
  readPrivateToolEntry,
  TOOLS_KNOWN_INSIDE,
} from "../tool-matchers.js";

export interface PrivateToolReach {
  /** Entries offering a tool not known to stay inside. */
  readonly outside: ReadonlyArray<string>;
  /** Tools a private profile never offers. */
  readonly closed: ReadonlyArray<string>;
  /** Patterns that name no tool server, so offer nothing. */
  readonly ignored: ReadonlyArray<string>;
}

export function privateToolReach(toolSet: ReadonlyArray<string>): PrivateToolReach {
  const reach = R.groupBy(toolSet, reachOf);
  return { outside: reach.outside ?? [], closed: reach.closed ?? [], ignored: reach.ignored ?? [] };
}

function reachOf(entry: string): keyof PrivateToolReach | "inside" {
  return match(readPrivateToolEntry(entry))
    .returnType<keyof PrivateToolReach | "inside">()
    .with({ kind: "ignored" }, () => "ignored")
    .with({ kind: "server" }, () => "outside")
    .with({ kind: "exact" }, ({ name }) => {
      if (PRIVATE_PROFILE_CLOSED_TOOLS.has(name)) return "closed";
      return TOOLS_KNOWN_INSIDE.has(name) ? "inside" : "outside";
    })
    .exhaustive();
}
