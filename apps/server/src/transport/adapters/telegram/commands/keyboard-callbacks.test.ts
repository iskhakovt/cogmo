import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { transportWith } from "../../../../test/telegram/command-fixtures.js";
import { handleMcpToolTap } from "./keyboard-callbacks.js";
import { showsToolChangeWhole } from "./mcp.js";

describe("handleMcpToolTap", () => {
  const tap = { pinId: "019d0000-0000-7000-8000-000000000060", revision: "ab" };

  it("approves the version it names", async () => {
    const approveTool = vi.fn().mockResolvedValue(ok({ toolName: "create_pr" }));
    const outcome = await handleMcpToolTap(transportWith({ mcp: { approveTool } }), tap, "tg-1");
    expect(approveTool).toHaveBeenCalledWith("tg-1", tap, showsToolChangeWhole);
    expect(outcome).toEqual({ toast: 'Tool "create_pr" approved.', clearKeyboard: true });
  });

  it.each([
    [{ code: "mcp_tool_changed", toolName: "create_pr" }, /changed again/, true],
    [{ code: "mcp_tool_removed" }, /removed/, true],
    [
      { code: "mcp_tool_change_too_long", serverName: "github", toolName: "create_pr" },
      /\ncogmo mcp approve github create_pr$/,
      true,
    ],
    [{ code: "identity_rejected" }, /not authorized/, false],
    [{ code: "access_denied", reason: "only the owner can" }, /only the owner can/, false],
  ] as const)("after %o answers %s, clearing the button: %s", async (error, text, clears) => {
    const approveTool = vi.fn().mockResolvedValue(err(error));
    const outcome = await handleMcpToolTap(transportWith({ mcp: { approveTool } }), tap, "tg-1");
    expect(outcome.toast).toMatch(text);
    expect(outcome.clearKeyboard).toBe(clears);
  });
});
