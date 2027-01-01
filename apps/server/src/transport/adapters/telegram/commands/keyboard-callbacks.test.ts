import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mockTransportDeep } from "../../../../test/factories.js";
import { transportWith } from "../../../../test/telegram/command-fixtures.js";
import { showsDeployWhole } from "../skills-deploy-outcome-poster.js";
import {
  handleDraftCardTap,
  handleMcpToolTap,
  handlePipelineGateCallback,
  handlePlanCallback,
  handleSkillsDeployCallback,
} from "./keyboard-callbacks.js";
import { showsToolChangeWhole } from "./mcp.js";

describe("handlePlanCallback", () => {
  const taskId = "019d0000-0000-7000-8000-000000000001";

  it("Approve dispatches to coding.approvePlan and returns approval text + toast", async () => {
    const approve = vi.fn().mockResolvedValue(ok({ taskId }));
    const transport = transportWith({
      coding: {
        approvePlan: approve,
        cancelTask: vi.fn(),
      },
    });

    const outcome = await handlePlanCallback(transport, { taskId, action: "approve" }, "user-tg-1");

    expect(approve).toHaveBeenCalledWith(taskId, "user-tg-1");
    expect(outcome.editText).toMatch(/Plan approved/);
    expect(outcome.toast).toBe("Approved");
    expect(outcome.followUp).toBeUndefined();
  });

  it("Cancel dispatches to coding.cancelTask with a reason and clears the keyboard", async () => {
    const cancel = vi.fn().mockResolvedValue(ok({ taskId }));
    const transport = transportWith({
      coding: {
        approvePlan: vi.fn(),
        cancelTask: cancel,
      },
    });

    const outcome = await handlePlanCallback(transport, { taskId, action: "cancel" }, "user-tg-1");

    expect(cancel).toHaveBeenCalledWith(taskId, "user-tg-1", "user_cancelled");
    expect(outcome.editText).toMatch(/Plan cancelled/);
    expect(outcome.toast).toBe("Cancelled");
  });

  it("Revise cancels the task AND posts a follow-up prompt for the user's revisions", async () => {
    const cancel = vi.fn().mockResolvedValue(ok({ taskId }));
    const transport = transportWith({
      coding: {
        approvePlan: vi.fn(),
        cancelTask: cancel,
      },
    });

    const outcome = await handlePlanCallback(transport, { taskId, action: "revise" }, "user-tg-1");

    expect(cancel).toHaveBeenCalledWith(taskId, "user-tg-1", "user_requested_revisions");
    expect(outcome.editText).toMatch(/Plan revised/);
    expect(outcome.followUp).toMatch(/what you'd like changed/);
    expect(outcome.toast).toBe("Revising");
  });

  it("identity_rejected from Transport surfaces an unauthorized message — no state change attempted twice", async () => {
    const approve = vi.fn().mockResolvedValue(err({ code: "identity_rejected" as const }));
    const transport = transportWith({
      coding: {
        approvePlan: approve,
        cancelTask: vi.fn(),
      },
    });

    const outcome = await handlePlanCallback(
      transport,
      { taskId, action: "approve" },
      "wrong-user",
    );

    expect(approve).toHaveBeenCalledTimes(1);
    expect(outcome.editText).toMatch(/not authorized/);
    expect(outcome.toast).toMatch(/not authorized/);
  });

  it("double-tap Approve gets task_already_approved (idempotent at the Transport boundary)", async () => {
    const approve = vi
      .fn()
      .mockResolvedValue(err({ code: "task_already_approved" as const, taskId }));
    const transport = transportWith({
      coding: {
        approvePlan: approve,
        cancelTask: vi.fn(),
      },
    });

    const outcome = await handlePlanCallback(transport, { taskId, action: "approve" }, "user-tg-1");

    expect(outcome.editText).toMatch(/already approved/);
    // Toast and editText match — both come from errorMessage(error.code).
    expect(outcome.toast).toBe(outcome.editText);
  });

  it("Cancel after task is already terminal surfaces task_already_terminal", async () => {
    const cancel = vi
      .fn()
      .mockResolvedValue(err({ code: "task_already_terminal" as const, taskId, status: "failed" }));
    const transport = transportWith({
      coding: {
        approvePlan: vi.fn(),
        cancelTask: cancel,
      },
    });

    const outcome = await handlePlanCallback(transport, { taskId, action: "cancel" }, "user-tg-1");

    expect(outcome.editText).toMatch(/already finished/);
    expect(outcome.editText).toMatch(/failed/);
  });
});

describe("handleSkillsDeployCallback", () => {
  const pendingId = "019d0000-0000-7000-8000-000000000099";

  it("Approve dispatches to skills.approveDeploy and reports the live skill name + sha", async () => {
    const approve = vi
      .fn()
      .mockResolvedValue(ok({ pendingId, skillName: "echo", gitSha: "abcdef0123" }));
    const transport = transportWith({
      skills: {
        approveDeploy: approve,
        denyDeploy: vi.fn(),
      },
    });

    const outcome = await handleSkillsDeployCallback(
      transport,
      { pendingId, action: "approve" },
      "user-tg-1",
      "chat-1",
    );

    expect(approve).toHaveBeenCalledWith(pendingId, "user-tg-1", "chat-1", showsDeployWhole);
    expect(outcome.editText).toMatch(/Approved/);
    expect(outcome.editText).toMatch(/echo/);
    expect(outcome.editText).toMatch(/abcdef0/);
    expect(outcome.toast).toBe("Approved");
  });

  it("names where to decide a deploy too long to show, in place of its buttons", async () => {
    const error = {
      code: "skill_deploy_too_long",
      deployId: pendingId,
      skillName: "echo",
      gitSha: "abcdef0123",
    } as const;
    const outcome = await handleSkillsDeployCallback(
      transportWith({ skills: { approveDeploy: vi.fn().mockResolvedValue(err(error)) } }),
      { pendingId, action: "approve" },
      "user-tg-1",
      "chat-1",
    );

    expect(outcome.editText).toContain("Read skills/echo/SKILL.md at abcdef0");
    expect(outcome.editText).toContain(`cogmo skills approve ${pendingId}`);
    expect(outcome.clearKeyboard).toBe(true);
  });

  it("Deny dispatches to skills.denyDeploy without a reason and clears the keyboard", async () => {
    const deny = vi.fn().mockResolvedValue(ok({ pendingId, draftName: null }));
    const transport = transportWith({
      skills: {
        approveDeploy: vi.fn(),
        denyDeploy: deny,
      },
    });

    const outcome = await handleSkillsDeployCallback(
      transport,
      { pendingId, action: "deny" },
      "user-tg-1",
      "chat-1",
    );

    expect(deny).toHaveBeenCalledWith(pendingId, "user-tg-1");
    expect(outcome.editText).toMatch(/denied/);
    expect(outcome.editText).toMatch(/main did not move/);
    expect(outcome.toast).toBe("Denied");
    expect(outcome.clearKeyboard).toBe(true);
  });

  it("identity_rejected from Transport surfaces an unauthorized message", async () => {
    const approve = vi.fn().mockResolvedValue(err({ code: "identity_rejected" as const }));
    const transport = transportWith({
      skills: {
        approveDeploy: approve,
        denyDeploy: vi.fn(),
      },
    });

    const outcome = await handleSkillsDeployCallback(
      transport,
      { pendingId, action: "approve" },
      "wrong-user",
      "chat-1",
    );
    expect(outcome.clearKeyboard).toBe(false);

    expect(outcome.editText).toMatch(/not authorized/);
    expect(outcome.toast).toMatch(/not authorized/);
  });

  it("an unwired skills runtime keeps the keyboard: the row is untouched", async () => {
    const approve = vi.fn().mockResolvedValue(err({ code: "skills_disabled" as const }));
    const transport = transportWith({
      skills: {
        approveDeploy: approve,
        denyDeploy: vi.fn(),
      },
    });

    const outcome = await handleSkillsDeployCallback(
      transport,
      { pendingId, action: "approve" },
      "user-tg-1",
      "chat-1",
    );

    expect(outcome.clearKeyboard).toBe(false);
    expect(outcome.editText).toMatch(/unavailable/);
  });

  it("double-tap on already-resolved deploy gets skill_deploy_not_pending", async () => {
    const approve = vi.fn().mockResolvedValue(
      err({
        code: "skill_deploy_not_pending" as const,
        pendingId,
        status: "denied",
      }),
    );
    const transport = transportWith({
      skills: {
        approveDeploy: approve,
        denyDeploy: vi.fn(),
      },
    });

    const outcome = await handleSkillsDeployCallback(
      transport,
      { pendingId, action: "approve" },
      "user-tg-1",
      "chat-1",
    );
    expect(outcome.clearKeyboard).toBe(true);

    expect(outcome.editText).toMatch(/can't be acted on/);
    expect(outcome.editText).toMatch(/denied/);
  });

  it("approve runner failure (skill_deploy_register_failed) surfaces the runner reason", async () => {
    const approve = vi.fn().mockResolvedValue(
      err({
        code: "skill_deploy_register_failed" as const,
        pendingId,
        reason: "non_fast_forward_at_approve_time",
      }),
    );
    const transport = transportWith({
      skills: {
        approveDeploy: approve,
        denyDeploy: vi.fn(),
      },
    });

    const outcome = await handleSkillsDeployCallback(
      transport,
      { pendingId, action: "approve" },
      "user-tg-1",
      "chat-1",
    );

    expect(outcome.editText).toMatch(/non_fast_forward_at_approve_time/);
    // The deploy stays pending, so Deny and a later Approve still apply.
    expect(outcome.clearKeyboard).toBe(false);
  });
  it("Disable dispatches to skills.disableById with the skill id and names the re-enable command", async () => {
    const skillId = "019d0000-0000-7000-8000-0000000000ab";
    const disableById = vi.fn().mockResolvedValue(ok({ name: "echo" }));
    const transport = transportWith({ skills: { disableById } });

    const outcome = await handleSkillsDeployCallback(
      transport,
      { skillId, action: "disable" },
      "user-tg-1",
      "chat-1",
    );

    expect(disableById).toHaveBeenCalledWith(skillId, "user-tg-1");
    expect(outcome).toEqual({
      editText: "🚫 Skill echo disabled. /enable echo re-enables it.",
      toast: "Disabled",
      clearKeyboard: true,
    });
  });

  it("Disable of a skill that is gone surfaces skill_not_found", async () => {
    const skillId = "019d0000-0000-7000-8000-0000000000ab";
    const disableById = vi
      .fn()
      .mockResolvedValue(err({ code: "skill_not_found" as const, name: skillId }));
    const transport = transportWith({ skills: { disableById } });

    const outcome = await handleSkillsDeployCallback(
      transport,
      { skillId, action: "disable" },
      "user-tg-1",
      "chat-1",
    );
    expect(outcome.clearKeyboard).toBe(true);

    expect(outcome.editText).toMatch(/No skill named/);
    expect(outcome.toast).toBe(outcome.editText);
  });

  it("Roll back dispatches to skills.rollbackDeploy with the deploy id and the chat", async () => {
    const deployId = "019d0000-0000-7000-8000-0000000000cd";
    const rollbackDeploy = vi.fn().mockResolvedValue(
      ok({
        kind: "restored",
        skillName: "echo",
        restoredGitSha: "abc1234".padEnd(40, "0"),
        gitSha: "fed9876".padEnd(40, "0"),
      }),
    );
    const transport = transportWith({ skills: { rollbackDeploy } });

    const outcome = await handleSkillsDeployCallback(
      transport,
      { deployId, action: "rollback" },
      "user-tg-1",
      "chat-1",
    );

    expect(rollbackDeploy).toHaveBeenCalledWith(deployId, "user-tg-1", "chat-1");
    expect(outcome).toEqual({
      editText: "↩️ Rolled back echo to abc1234 (now live at fed9876).",
      toast: "Rolled back",
      clearKeyboard: true,
    });
  });

  it("Roll back to the version the skill already runs says so", async () => {
    const deployId = "019d0000-0000-7000-8000-0000000000cd";
    const rollbackDeploy = vi.fn().mockResolvedValue(
      ok({
        kind: "unchanged",
        skillName: "echo",
        restoredGitSha: "abc1234".padEnd(40, "0"),
        gitSha: "abc1234".padEnd(40, "0"),
      }),
    );
    const transport = transportWith({ skills: { rollbackDeploy } });

    const outcome = await handleSkillsDeployCallback(
      transport,
      { deployId, action: "rollback" },
      "user-tg-1",
      "chat-1",
    );

    expect(outcome).toEqual({
      editText: "↩️ echo already runs abc1234.",
      toast: "Already live",
      clearKeyboard: true,
    });
  });

  it("Roll back already made keeps the rolled-back text, so a second tap leaves the message as it is", async () => {
    const deployId = "019d0000-0000-7000-8000-0000000000cd";
    const rolledBack = {
      skillName: "echo",
      restoredGitSha: "abc1234".padEnd(40, "0"),
      gitSha: "fed9876".padEnd(40, "0"),
    };
    const rollbackDeploy = vi
      .fn()
      .mockResolvedValueOnce(ok({ kind: "restored", ...rolledBack }))
      .mockResolvedValueOnce(ok({ kind: "already_rolled_back", ...rolledBack }));
    const transport = transportWith({ skills: { rollbackDeploy } });
    const tap = () =>
      handleSkillsDeployCallback(
        transport,
        { deployId, action: "rollback" },
        "user-tg-1",
        "chat-1",
      );

    const first = await tap();
    const second = await tap();

    expect(second).toEqual({
      editText: first.editText,
      toast: "Already rolled back",
      clearKeyboard: true,
    });
  });

  it("Roll back refused for a retryable reason keeps the keyboard", async () => {
    const deployId = "019d0000-0000-7000-8000-0000000000cd";
    const rollbackDeploy = vi.fn().mockResolvedValue(
      err({
        code: "skill_rollback_failed" as const,
        deployId,
        reason: "main_moved: main changed during the rollback; retry",
      }),
    );
    const transport = transportWith({ skills: { rollbackDeploy } });

    const outcome = await handleSkillsDeployCallback(
      transport,
      { deployId, action: "rollback" },
      "user-tg-1",
      "chat-1",
    );

    expect(outcome.editText).toBe(
      "Roll back failed: main_moved: main changed during the rollback; retry",
    );
    expect(outcome.clearKeyboard).toBe(false);
  });

  it("Roll back of a superseded deploy says so and clears the keyboard", async () => {
    const deployId = "019d0000-0000-7000-8000-0000000000cd";
    const rollbackDeploy = vi
      .fn()
      .mockResolvedValue(err({ code: "skill_deploy_superseded" as const, deployId }));
    const transport = transportWith({ skills: { rollbackDeploy } });

    const outcome = await handleSkillsDeployCallback(
      transport,
      { deployId, action: "rollback" },
      "user-tg-1",
      "chat-1",
    );

    expect(outcome.editText).toMatch(/^A later deploy or rollback replaced this version/);
    expect(outcome.clearKeyboard).toBe(true);
  });
});

describe("handlePipelineGateCallback", () => {
  const runId = "019d0000-0000-7000-8000-0000000000aa";
  const token = "0a1b2c3d";

  it("Approve resolves the gate with its token and says the approval was sent", async () => {
    const resolveGate = vi
      .fn()
      .mockResolvedValue(ok({ runId, pipelineName: "issue-to-pr", stageId: "approve" }));
    const transport = mockTransportDeep({ pipelines: { resolveGate } });

    const outcome = await handlePipelineGateCallback(
      transport,
      { form: "index", runId, action: "approve", token },
      "tg-1",
    );

    expect(resolveGate).toHaveBeenCalledWith(
      { form: "index", runId, action: "approve", token },
      "tg-1",
    );
    expect(outcome).toEqual({
      editText: '✅ Approval sent for checkpoint "approve" of pipeline "issue-to-pr".',
      toast: "Approved",
      clearKeyboard: true,
    });
  });

  it("Cancel resolves the gate as cancelled and says the cancellation was sent", async () => {
    const resolveGate = vi
      .fn()
      .mockResolvedValue(ok({ runId, pipelineName: "issue-to-pr", stageId: "approve" }));
    const transport = mockTransportDeep({ pipelines: { resolveGate } });

    const outcome = await handlePipelineGateCallback(
      transport,
      { form: "index", runId, action: "cancel", token },
      "tg-1",
    );

    expect(resolveGate).toHaveBeenCalledWith(
      { form: "index", runId, action: "cancel", token },
      "tg-1",
    );
    expect(outcome).toEqual({
      editText: '❌ Cancellation sent for checkpoint "approve" of pipeline "issue-to-pr".',
      toast: "Cancelling",
      clearKeyboard: true,
    });
  });

  it.each([
    [
      "waiting_gate",
      "This button is from an earlier checkpoint. Use the buttons on the latest one.",
    ],
    ["running", "This checkpoint was already decided, and the pipeline has moved on."],
    ["queued", "This checkpoint was already decided, and the pipeline has moved on."],
    ["waiting_event", "This checkpoint was already decided, and the pipeline has moved on."],
    ["completed", "This pipeline run has already finished."],
    ["cancelled", "This pipeline run was cancelled."],
    ["failed", "This pipeline run stopped after a failure."],
  ] as const)(
    "a tap on a checkpoint that isn't open, with the run %s, says why",
    async (status, text) => {
      const transport = mockTransportDeep({
        pipelines: {
          resolveGate: vi
            .fn()
            .mockResolvedValue(err({ code: "pipeline_gate_not_pending", runId, status })),
        },
      });

      const outcome = await handlePipelineGateCallback(
        transport,
        { form: "index", runId, action: "approve", token },
        "tg-1",
      );

      expect(outcome.editText).toBe(text);
      expect(outcome.toast).toBe(text);
      // A checkpoint that isn't open can't be resolved from these buttons.
      expect(outcome.clearKeyboard).toBe(true);
    },
  );

  it.each([
    [{ code: "pipeline_run_not_found", runId: "019d0000-0000-7000-8000-0000000000aa" } as const],
    [{ code: "pipelines_disabled" } as const],
  ])("clears buttons that can never work (%o)", async (error) => {
    const transport = mockTransportDeep({
      pipelines: { resolveGate: vi.fn().mockResolvedValue(err(error)) },
    });

    const outcome = await handlePipelineGateCallback(
      transport,
      {
        form: "index",
        runId: "019d0000-0000-7000-8000-0000000000aa",
        action: "approve",
        token: "0a1b2c3d",
      },
      "tg-1",
    );

    expect(outcome.clearKeyboard).toBe(true);
  });

  it("an unauthorized tapper gets the identity rejection", async () => {
    const transport = mockTransportDeep({
      pipelines: { resolveGate: vi.fn().mockResolvedValue(err({ code: "identity_rejected" })) },
    });

    const outcome = await handlePipelineGateCallback(
      transport,
      { form: "index", runId, action: "cancel", token },
      "tg-9",
    );

    expect(outcome.editText).toBe("You're not authorized on this bot.");
    // A rejected tap must not take the buttons away from whoever can use them.
    expect(outcome.clearKeyboard).toBe(false);
  });
});

it("Deny of a draft's deploy says that the draft keeps its code", async () => {
  const pendingId = "019d0000-0000-7000-8000-0000000000cd";
  const transport = transportWith({
    skills: { denyDeploy: vi.fn().mockResolvedValue(ok({ pendingId, draftName: "echo" })) },
  });

  const outcome = await handleSkillsDeployCallback(
    transport,
    { pendingId, action: "deny" },
    "user-tg-1",
    "chat-1",
  );

  expect(outcome.editText).toBe("❌ Turned down this version of echo. The draft keeps its code.");
});

describe("handleDraftCardTap", () => {
  const tap = { draftId: "019d0000-0000-7000-8000-0000000000cd", parkSeq: 1 };

  it.each([
    ["approve", /echo is being written/],
    ["retry", /echo: trying again/],
    ["abandon", /echo abandoned/],
  ] as const)("%s replaces the card and its buttons", async (action, text) => {
    const transport = transportWith({});
    const outcome = await handleDraftCardTap(transport, { ...tap, action }, "user-tg-1");
    expect(transport.skillDrafts.tap).toHaveBeenCalledWith({ ...tap, action }, "user-tg-1");
    expect(outcome.editText).toMatch(text);
    expect(outcome.clearKeyboard).toBe(true);
  });

  it.each([
    [{ code: "access_denied", reason: "only whoever asked" }, false],
    [{ code: "skill_draft_moved_on", status: "authoring" }, true],
    [{ code: "skill_draft_no_retry" }, true],
  ] as const)("after %o clears the buttons: %s", async (error, clearKeyboard) => {
    const transport = transportWith({
      skillDrafts: { tap: vi.fn().mockResolvedValue(err(error)) },
    });
    const outcome = await handleDraftCardTap(transport, { ...tap, action: "approve" }, "user-tg-1");
    expect(outcome.clearKeyboard).toBe(clearKeyboard);
    expect(outcome.toast).not.toBe("");
  });
});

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
  ] as const)("after %o answers %s, clearing the button: %s", async (error, text, clears) => {
    const approveTool = vi.fn().mockResolvedValue(err(error));
    const outcome = await handleMcpToolTap(transportWith({ mcp: { approveTool } }), tap, "tg-1");
    expect(outcome.toast).toMatch(text);
    expect(outcome.clearKeyboard).toBe(clears);
  });
});
