import { describe, expect, it } from "vitest";
import { assertKind } from "../test/assertions.js";
import type { McpToolPin } from "./config.js";
import { describeTooLongChange, toolChange } from "./tool-change.js";
import { parseToolCode } from "./tool-code.js";

const TOOL: McpToolPin = {
  id: "019d0000-0000-7000-8000-000000000060",
  serverId: "id-github",
  toolName: "create_pr",
  schemaHash: "ab".repeat(32),
  schemaSnapshot: { description: "Open a PR", inputSchema: {} },
  approvalStatus: "pending",
  approvedSnapshot: null,
  createdAt: new Date(0),
};
const changedTo = (description: string): McpToolPin => ({
  ...TOOL,
  schemaSnapshot: { description, inputSchema: {} },
  approvedSnapshot: { description: "Open a pull request", inputSchema: {} },
});

describe("toolChange", () => {
  it.each([
    ["never approved", TOOL],
    ["as it was approved", { ...TOOL, approvedSnapshot: TOOL.schemaSnapshot }],
  ])("has nothing to ask about a tool %s", (_what, tool) => {
    expect(toolChange("github", tool)).toEqual({ kind: "none" });
  });

  it("asks with all that differs, and a button for that definition alone", () => {
    const change = toolChange("github", changedTo("Open a PR"));
    assertKind(change, "changed");
    expect(change.question.text).toBe(
      [
        'Tool "github.create_pr" changed since you approved it. What follows is the server\'s own text, which the agent would read:',
        'description\n  was: "Open a pull request"\n  now: "Open a PR"',
      ].join("\n"),
    );
    expect(change.question.buttons.map(({ code }) => parseToolCode(code))).toEqual([
      { pinId: TOOL.id, revision: "ab".repeat(20) },
    ]);
  });

  it("asks about a change of up to 20,500 characters whole, and about none longer", () => {
    const short = toolChange("github", changedTo("x"));
    assertKind(short, "changed");
    const room = 20_500 - short.question.text.length + 1;

    const longest = toolChange("github", changedTo("x".repeat(room)));
    assertKind(longest, "changed");
    expect(longest.question.text).toHaveLength(20_500);
    expect(longest.question.text).toContain("x".repeat(room));
    expect(toolChange("github", changedTo("x".repeat(room + 1)))).toEqual({ kind: "too_long" });
  });
});

it.each([
  ["github", "report$year", "\ncogmo mcp approve -- github 'report$year'"],
  ["github", "'".repeat(1_018), "on the server, `cogmo mcp approve` takes it."],
  ["a".repeat(3_900), "create_pr", "on the server, `cogmo mcp approve` takes it."],
])(
  "names the server's command for a change too long to ask about: %.12s %.12s",
  (serverName, toolName, ending) => {
    const text = describeTooLongChange({ serverName, toolName });
    expect(text).toMatch(/can't be approved here/);
    expect(text.endsWith(ending)).toBe(true);
    expect(text.length).toBeLessThanOrEqual(4096);
  },
);
