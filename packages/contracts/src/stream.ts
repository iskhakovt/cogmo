/**
 * Canonical agent-loop stream events, mirrored from the backend
 * `src/llm/types.ts`. The web chat reader consumes these verbatim over SSE;
 * parity with the backend definition is enforced by the compile-time guard in
 * `apps/server/src/test/contracts-parity.ts`.
 */
export type StreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; thinking: string; signature: string }
  | { type: "tool_start"; id: string; name: string; input: unknown }
  | { type: "tool_result"; name: string; output: string; isError?: boolean }
  | { type: "status"; message: string }
  /**
   * Un-show the streamed assistant output the turn won't persist: `text` is the
   * exact (tail) text to drop, `toolUseIds` the tool cards to drop with it.
   * Everything not named here is persisted and stays.
   */
  | { type: "retract"; text: string; toolUseIds: ReadonlyArray<string> };

/**
 * The data of a `skill-result` frame: what a scheduled skill returned, a
 * message outside any turn. History lists it under the same id. The
 * conversation is a fresh one when the tab's had gone idle: the server has moved
 * the tab's session there.
 */
export interface SkillResultFrame {
  id: string;
  conversationId: string;
  text: string;
}
