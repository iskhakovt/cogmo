import { ok } from "neverthrow";
import { describe, expect, it } from "vitest";
import { turnBatchSource } from "./store/schema.js";
import { ToolRegistry } from "./tools.js";
import { authorize, refusalMessage, refusalsOf, turnAuthorityOf } from "./turn-authority.js";

describe("authorize", () => {
  it.each(turnBatchSource.enumValues)("lets a %s turn call an any_turn tool", (batchSource) => {
    expect(authorize(turnAuthorityOf({ batchSource }), { requires: "any_turn" })).toEqual({
      kind: "allowed",
    });
  });

  it("lets only a user turn call a user_turn tool", () => {
    const verdicts = turnBatchSource.enumValues.map((batchSource) => [
      batchSource,
      authorize(turnAuthorityOf({ batchSource }), { requires: "user_turn" }),
    ]);

    expect(Object.fromEntries(verdicts)).toEqual({
      user: { kind: "allowed" },
      scheduled: { kind: "refused", reason: "needs_user_turn", source: "scheduled" },
      pipeline: { kind: "refused", reason: "needs_user_turn", source: "pipeline" },
    });
  });
});

describe("refusalsOf", () => {
  it("names the tools a turn is refused, none for a user turn", () => {
    const tools = new ToolRegistry();
    for (const [name, requires] of [
      ["web_search", "any_turn"],
      ["schedule_task", "user_turn"],
    ] as const) {
      tools.register({
        name,
        requires,
        retry: "safe",
        description: name,
        inputSchema: { type: "object", properties: {} },
        handler: async () => ok("ok"),
      });
    }

    expect(
      turnBatchSource.enumValues.map((batchSource) =>
        refusalsOf(turnAuthorityOf({ batchSource }), tools),
      ),
    ).toEqual([
      { source: "user", refusedTools: [] },
      { source: "scheduled", refusedTools: ["schedule_task"] },
      { source: "pipeline", refusedTools: ["schedule_task"] },
    ]);
  });
});

describe("refusalMessage", () => {
  it.each([
    { source: "scheduled", where: "a scheduled turn" },
    { source: "pipeline", where: "a pipeline stage" },
  ] as const)("names the tool and $where, and asks for the reply to say so", (refusal) => {
    expect(
      refusalMessage("schedule_task", {
        kind: "refused",
        reason: "needs_user_turn",
        source: refusal.source,
      }),
    ).toBe(
      `schedule_task isn't available in ${refusal.where}, so it did not run: it needs a message ` +
        "from the user. Say in your reply what you would have done; the user can ask for it in " +
        "their next message.",
    );
  });
});
