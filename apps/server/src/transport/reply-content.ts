import { match, P } from "ts-pattern";
import type { StreamEvent } from "../llm/types.js";

/** Whether a stream event is reply content: non-empty text, or a tool's result. */
export function isReplyContent(event: StreamEvent): boolean {
  return match(event)
    .with({ type: "text_delta" }, ({ text }) => text !== "")
    .with({ type: "tool_result" }, () => true)
    .with({ type: P.union("thinking_delta", "tool_start", "status", "retract") }, () => false)
    .exhaustive();
}
