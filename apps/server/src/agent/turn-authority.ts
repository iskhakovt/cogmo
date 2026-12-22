/**
 * What a turn's tools may do, by who started the turn (design/agents.md →
 * Turn Authority). `toolCall` applies it before a handler runs.
 */

import { match, P } from "ts-pattern";
import type { ToolRegistry, ToolSpec } from "./tools.js";

/** The values of `turns.batch_source`: who started the turn, never read from message content. */
export const TURN_SOURCES = ["user", "scheduled", "pipeline"] as const;

export type TurnSource = (typeof TURN_SOURCES)[number];

export interface TurnAuthority {
  kind: "turn";
  source: TurnSource;
}

export type ToolVerdict =
  | { kind: "allowed" }
  | { kind: "refused"; reason: "needs_user_turn"; source: Exclude<TurnSource, "user"> };

export function turnAuthorityOf(turn: { batchSource: TurnSource }): TurnAuthority {
  return { kind: "turn", source: turn.batchSource };
}

/** A user turn may call every tool; a scheduled or pipeline turn only `any_turn` ones. */
export function authorize(authority: TurnAuthority, spec: Pick<ToolSpec, "requires">): ToolVerdict {
  return match({ source: authority.source, requires: spec.requires })
    .returnType<ToolVerdict>()
    .with({ source: "user" }, { requires: "any_turn" }, () => ({ kind: "allowed" }))
    .with({ source: P.union("scheduled", "pipeline"), requires: "user_turn" }, ({ source }) => ({
      kind: "refused",
      reason: "needs_user_turn",
      source,
    }))
    .exhaustive();
}

/** The turn's source and the tools of `tools` it is refused, as its turn context names them. */
export function refusalsOf(
  authority: TurnAuthority,
  tools: ToolRegistry,
): { source: TurnSource; refusedTools: string[] } {
  return {
    source: authority.source,
    refusedTools: tools
      .snapshot()
      .filter((spec) => authorize(authority, spec).kind === "refused")
      .map((spec) => spec.name),
  };
}

/** What the model reads for a refused call. */
export function refusalMessage(
  toolName: string,
  verdict: Extract<ToolVerdict, { kind: "refused" }>,
): string {
  const where = match(verdict.source)
    .with("scheduled", () => "a scheduled turn")
    .with("pipeline", () => "a pipeline stage")
    .exhaustive();
  return (
    `${toolName} isn't available in ${where}, so it did not run: it needs a message from the user. ` +
    "Say in your reply what you would have done; the user can ask for it in their next message."
  );
}
