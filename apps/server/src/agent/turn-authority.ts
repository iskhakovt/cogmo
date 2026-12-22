/**
 * What a turn's tools may do, by who started the turn (design/agents.md →
 * Turn Authority). `toolCall` applies it before a handler runs.
 */

import { match, P } from "ts-pattern";
import type { TurnBatchSource } from "./store/turns.js";
import type { ToolSpec } from "./tools.js";

/** Who started the turn: `turns.batch_source`, never message content. */
export type TurnSource = TurnBatchSource;

export interface TurnAuthority {
  kind: "turn";
  source: TurnSource;
}

export type ToolVerdict =
  | { kind: "allowed" }
  | { kind: "refused"; reason: "needs_user_turn"; source: Exclude<TurnSource, "user"> };

export function turnAuthorityOf(turn: { batchSource: TurnBatchSource }): TurnAuthority {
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
