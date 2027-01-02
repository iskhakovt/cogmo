import { match } from "ts-pattern";
import { ownerOnly, type QuestionAnswerers } from "../agent/question.js";
import type { McpRegistry } from "./registry.js";
import { describeTooLongChange } from "./tool-change.js";
import { parseToolCode } from "./tool-code.js";

export interface ToolQuestionDeps {
  /** The installation's owner, who alone approves a tool. */
  ownerUserId: string;
  mcpRegistry: Pick<McpRegistry, "approveTool">;
}

/** Who answers Approve under a tool's change. The message keeps the change it showed. */
export function toolQuestions({ ownerUserId, mcpRegistry }: ToolQuestionDeps): QuestionAnswerers {
  return new Map([
    [
      "mcp",
      ownerOnly(ownerUserId, async (code) => {
        const tap = parseToolCode(code);
        if (tap === null) return null;
        const text = match(await mcpRegistry.approveTool(tap))
          .with({ kind: "approved" }, ({ toolName }) => `Tool "${toolName}" approved.`)
          .with(
            { kind: "stale" },
            ({ toolName }) =>
              `Tool "${toolName}" changed again after this message. See what changed with /mcp approve <server> ${toolName}.`,
          )
          .with(
            { kind: "not_found" },
            () => "This tool's server was removed, or no longer lists it.",
          )
          .with({ kind: "too_long" }, describeTooLongChange)
          .exhaustive();
        return { toast: text, question: { kind: "follow", text } };
      }),
    ],
  ]);
}
