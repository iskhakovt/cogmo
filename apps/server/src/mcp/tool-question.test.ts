import { expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { AnswerSource } from "../agent/question.js";
import { expectDefined } from "../test/assertions.js";
import type { McpRegistry } from "./registry.js";
import { toolCode } from "./tool-code.js";
import { toolQuestions } from "./tool-question.js";

const PIN = "019d0000-0000-7000-8000-000000000060";
const CODE = toolCode({ pinId: PIN, schemaHash: "ab".repeat(32) });
const FROM: AnswerSource = { identityId: "identity-1", conversationId: null };

function setup() {
  const mcpRegistry = mock<Pick<McpRegistry, "approveTool">>();
  const answer = expectDefined(
    toolQuestions({ ownerUserId: "u-owner", mcpRegistry, answeredFrom: "page" }).get("mcp"),
    "the answerer",
  );
  return { mcpRegistry, answer };
}

it.each([
  [{ kind: "approved", toolName: "create_pr" }, /^Tool "create_pr" approved\.$/],
  [{ kind: "stale", toolName: "create_pr" }, /changed again/],
  [{ kind: "not_waiting", toolName: "create_pr" }, /no longer waits/],
  [{ kind: "not_found" }, /removed/],
  [
    { kind: "too_long", serverName: "github", toolName: "create_pr" },
    /\ncogmo mcp approve github create_pr$/,
  ],
] as const)("after %o ends the question and says so under it", async (approval, text) => {
  const { mcpRegistry, answer } = setup();
  mcpRegistry.approveTool.mockResolvedValue(approval);

  const said = expect.stringMatching(text);
  expect(await answer(CODE, "u-owner", FROM)).toEqual({
    toast: said,
    question: { kind: "follow", text: said },
  });
  expect(mcpRegistry.approveTool).toHaveBeenCalledExactlyOnceWith(
    { pinId: PIN, revision: "ab".repeat(20) },
    "page",
  );
});

it("leaves the tool to the installation's owner, and the button with it", async () => {
  const { mcpRegistry, answer } = setup();
  expect(await answer(CODE, "u-other", FROM)).toEqual({
    toast: expect.stringContaining("only the owner"),
    question: { kind: "keep" },
  });
  expect(mcpRegistry.approveTool).not.toHaveBeenCalled();
});

it("reads no code it doesn't know", async () => {
  const { mcpRegistry, answer } = setup();
  expect(await answer("mcp:x:y", "u-owner", FROM)).toBeNull();
  expect(mcpRegistry.approveTool).not.toHaveBeenCalled();
});
