import type { Question } from "../agent/question.js";
import { describeToolChange } from "./approval.js";
import type { McpToolPin } from "./config.js";
import { reviewToolChangeCommand } from "./review-tool-change.js";
import { toolCode } from "./tool-code.js";

/**
 * The longest question about a change, five full Telegram messages: the server
 * writes the text, and a chat isn't the place to read more of it.
 */
const MAX_QUESTION_LENGTH = 20_500;

/** What became of a tool's definition since the owner approved it. */
export type ToolChange =
  /** It is as it was approved, or never was approved. */
  | { kind: "none" }
  /** All that differs, with the button that approves it. */
  | { kind: "changed"; question: Question }
  /** More differs than is asked in a chat. */
  | { kind: "too_long" };

export function toolChange(serverName: string, tool: McpToolPin): ToolChange {
  const { approvedSnapshot, schemaSnapshot, schemaHash, toolName } = tool;
  const changes =
    approvedSnapshot === null ? [] : describeToolChange(approvedSnapshot, schemaSnapshot);
  if (changes.length === 0) return { kind: "none" };
  const text = [
    `Tool "${serverName}.${toolName}" changed since you approved it. What follows is the server's own text, which the agent would read:`,
    ...changes,
  ].join("\n");
  if (text.length > MAX_QUESTION_LENGTH) return { kind: "too_long" };
  const code = toolCode({ pinId: tool.id, schemaHash });
  return {
    kind: "changed",
    question: { text, buttons: [{ label: "✅ Approve this version", code }] },
  };
}

/** The longest command a message has room for whole, beside the text around it and the tool's name. */
const MAX_COMMAND_LENGTH = 1_500;

/** Where to approve a tool whose change is more than a chat shows. */
export function describeTooLongChange(tool: { serverName: string; toolName: string }): string {
  const command = reviewToolChangeCommand(tool);
  return command.length > MAX_COMMAND_LENGTH
    ? "This tool changed since you approved it, by more than a chat can show, so it can't be approved here. It stays hidden from the agent. Its name is too long to show here too: on the server, `cogmo mcp approve` takes it."
    : `Tool "${tool.serverName}.${tool.toolName}" changed since you approved it, by more than a chat can show, so it can't be approved here. It stays hidden from the agent. To see it all, run this on the server; it prints the command that approves it:\n${command}`;
}
