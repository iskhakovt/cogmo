/** Taps on the plan, pipeline-gate, skill deploy, skill draft and changed-tool keyboards, as what the adapter writes back. */

import { match, P } from "ts-pattern";
import type { PipelineActivationTap } from "../../../../agent/pipeline/activation-request.js";
import type { ParsedPipelineGateCallback } from "../../../../agent/pipeline/gate-keyboard.js";
import type { McpToolTap } from "../../../../mcp/tool-keyboard.js";
import type { RolledBack } from "../../../../skills/deploy/rollback-deploy.js";
import type { DraftCardTap } from "../../../../skills/draft/draft-keyboard.js";
import type { ParsedSkillsDeployCallback } from "../../../../skills/skills-keyboard.js";
import type { Transport } from "../../../transport.js";
import type { TransportError } from "../../../transport-error.js";
import { showsDeployWhole } from "../skills-deploy-outcome-poster.js";
import { showsToolChangeWhole } from "./mcp.js";
import { errorMessage } from "./reply.js";

/**
 * Result the Telegram adapter renders for a plan-callback tap. Pure data —
 * `editText` replaces the plan-message body (and clears the keyboard);
 * `followUp`, when set, posts as a separate chat message (used by Revise);
 * `toast` is the small popup Telegram shows on the tapping device only.
 */
export interface PlanCallbackOutcome {
  editText: string;
  followUp?: string;
  toast: string;
}

/**
 * Pure handler for Approve / Revise / Cancel taps on the plan keyboard.
 * Resolves identity (only the conversation owner can act), dispatches the
 * appropriate `transport.coding.*` call, and returns the rendering
 * instructions for the Telegram side.
 *
 * Idempotent against double-taps via Transport's atomic store methods.
 */
export async function handlePlanCallback(
  transport: Transport,
  parsed: { taskId: string; action: "approve" | "revise" | "cancel" },
  tapperPlatformHandle: string,
): Promise<PlanCallbackOutcome> {
  if (parsed.action === "approve") {
    const res = await transport.coding.approvePlan(parsed.taskId, tapperPlatformHandle);
    if (res.isErr()) return { editText: errorMessage(res.error), toast: errorMessage(res.error) };
    return {
      editText: "✅ Plan approved. Execution starting…",
      toast: "Approved",
    };
  }

  // Revise & Cancel both end the current task — Revise additionally tells
  // the user how to continue. "Revise" is conversational
  // (matches Cursor / Devin / Claude Code's plan mode): the user describes
  // what to change, and the agent issues a fresh delegate_coding next
  // turn. In-place plan editing requires an editor surface Telegram
  // doesn't have.
  const reason = match(parsed.action)
    .with("revise", () => "user_requested_revisions" as const)
    .with("cancel", () => "user_cancelled" as const)
    .exhaustive();
  const res = await transport.coding.cancelTask(parsed.taskId, tapperPlatformHandle, reason);
  if (res.isErr()) return { editText: errorMessage(res.error), toast: errorMessage(res.error) };

  if (parsed.action === "revise") {
    return {
      editText: "✏️ Plan revised — see follow-up.",
      followUp:
        "Tell me what you'd like changed about the plan, and I'll re-delegate with your " +
        "feedback.",
      toast: "Revising",
    };
  }
  return { editText: "❌ Plan cancelled.", toast: "Cancelled" };
}

export interface PipelineGateCallbackOutcome {
  editText: string;
  toast: string;
  /**
   * Whether the keyboard should go. Yes unless the tapper was rejected: a
   * rejected tap must not take the buttons away from whoever can use them,
   * while every other outcome (sent, already resolved, run gone, pipelines
   * disabled) leaves buttons that can never do anything again.
   */
  clearKeyboard: boolean;
}

/**
 * Pure handler for Approve / Cancel taps on a pipeline gate keyboard.
 * Identity, the gate token and the parked-gate check live in
 * `transport.pipelines`; this only renders what the adapter writes back over
 * the keyboard. The text says the decision was sent, not that it won: a tap
 * can still lose to the gate's own timeout, and the resolver reports that.
 */
export async function handlePipelineGateCallback(
  transport: Transport,
  parsed: ParsedPipelineGateCallback,
  tapperPlatformHandle: string,
): Promise<PipelineGateCallbackOutcome> {
  const res = await transport.pipelines.resolveGate(parsed, tapperPlatformHandle);
  if (res.isErr()) {
    return {
      editText: errorMessage(res.error),
      toast: errorMessage(res.error),
      clearKeyboard: res.error.code !== "identity_rejected",
    };
  }
  const { pipelineName, stageId } = res.value;
  return parsed.action === "approve"
    ? {
        editText: `✅ Approval sent for checkpoint "${stageId}" of pipeline "${pipelineName}".`,
        toast: "Approved",
        clearKeyboard: true,
      }
    : {
        editText: `❌ Cancellation sent for checkpoint "${stageId}" of pipeline "${pipelineName}".`,
        toast: "Cancelling",
        clearKeyboard: true,
      };
}

export interface PipelineActivationTapOutcome {
  /** The toast and, once the button is spent, the message under the preview. */
  text: string;
  /** Whether the button should go: not for a rejected tapper, who isn't the one it is for. */
  clearKeyboard: boolean;
}

/** Pure handler for a tap on the Activate button; `transport.pipelines` checks it. */
export async function handlePipelineActivationTap(
  transport: Transport,
  tap: PipelineActivationTap,
  tapperPlatformHandle: string,
): Promise<PipelineActivationTapOutcome> {
  const res = await transport.pipelines.activate(tap, tapperPlatformHandle);
  return res.match(
    ({ name, version }) => ({
      text: `✅ Pipeline "${name}" version ${version} is active.`,
      clearKeyboard: true,
    }),
    (error) => ({
      text: errorMessage(error),
      clearKeyboard: error.code !== "identity_rejected",
    }),
  );
}

export interface SkillsDeployCallbackOutcome {
  editText: string;
  toast: string;
  /**
   * Whether the keyboard should go. Yes once the tap resolved the row or found
   * it gone; no while the row is still actionable: a rejected tapper, an
   * approve or a rollback the runner refused (the deploy stays as it was, so
   * the same taps still apply) or an unwired skills runtime.
   */
  clearKeyboard: boolean;
}

/**
 * Whether `error` leaves the deploy keyboard's buttons still usable. These
 * codes name every failure that writes nothing: the row stays as it was, so
 * the same taps still apply. Every other code the skills namespace
 * returns resolved the row, found it gone, or (`skill_deploy_superseded`)
 * found its version replaced, which leaves the message stale; `/disable`
 * still disables the skill. `TransportError` is the
 * transport-wide union, so the remainder is the other namespaces' codes,
 * which no skills tap can produce.
 */
function keepsSkillsKeyboard(error: TransportError): boolean {
  return match(error)
    .with(
      {
        code: P.union(
          "identity_rejected",
          "skill_deploy_register_failed",
          "skill_rollback_failed",
          "skills_disabled",
        ),
      },
      () => true,
    )
    .otherwise(() => false);
}

/**
 * The message once the edit is rolled back, the same whether this tap or an
 * earlier one did it, so a second tap leaves the message as it is.
 */
function rolledBackText(r: RolledBack): string {
  return `↩️ Rolled back ${r.skillName} to ${r.restoredGitSha.slice(0, 7)} (now live at ${r.gitSha.slice(0, 7)}).`;
}

/**
 * Skill deploy-keyboard callback handler — translates a parsed Approve /
 * Deny tap on a pending deploy, or a Disable or Roll back tap on a live one,
 * into a `transport.skills` call and an outcome the adapter renders. The
 * Transport resolves the tapper's identity; an approval or a rollback also
 * takes the chat the tap came from (`platformAddress`), whose conversation is
 * its origin.
 */
export async function handleSkillsDeployCallback(
  transport: Transport,
  parsed: ParsedSkillsDeployCallback,
  tapperPlatformHandle: string,
  platformAddress: string,
): Promise<SkillsDeployCallbackOutcome> {
  return match(parsed)
    .with({ action: "approve" }, async ({ pendingId }) => {
      const res = await transport.skills.approveDeploy(
        pendingId,
        tapperPlatformHandle,
        platformAddress,
        showsDeployWhole,
      );
      if (res.isErr()) {
        return {
          editText: errorMessage(res.error),
          toast: errorMessage(res.error),
          clearKeyboard: !keepsSkillsKeyboard(res.error),
        };
      }
      return {
        editText: `✅ Approved: '${res.value.skillName}' is now live (${res.value.gitSha.slice(0, 7)}).`,
        toast: "Approved",
        clearKeyboard: true,
      };
    })
    .with({ action: "deny" }, async ({ pendingId }) => {
      const res = await transport.skills.denyDeploy(pendingId, tapperPlatformHandle);
      if (res.isErr()) {
        return {
          editText: errorMessage(res.error),
          toast: errorMessage(res.error),
          clearKeyboard: !keepsSkillsKeyboard(res.error),
        };
      }
      return {
        editText:
          res.value.draftName === null
            ? "❌ Deploy denied — main did not move. Register again to retry."
            : `❌ Turned down this version of ${res.value.draftName}. The draft keeps its code.`,
        toast: "Denied",
        clearKeyboard: true,
      };
    })
    .with({ action: "rollback" }, async ({ deployId }) => {
      const res = await transport.skills.rollbackDeploy(
        deployId,
        tapperPlatformHandle,
        platformAddress,
      );
      if (res.isErr()) {
        return {
          editText: errorMessage(res.error),
          toast: errorMessage(res.error),
          clearKeyboard: !keepsSkillsKeyboard(res.error),
        };
      }
      return match(res.value)
        .with({ kind: "restored" }, (rolledBack) => ({
          editText: rolledBackText(rolledBack),
          toast: "Rolled back",
          clearKeyboard: true,
        }))
        .with({ kind: "already_rolled_back" }, (rolledBack) => ({
          editText: rolledBackText(rolledBack),
          toast: "Already rolled back",
          clearKeyboard: true,
        }))
        .with({ kind: "unchanged" }, ({ skillName, restoredGitSha }) => ({
          editText: `↩️ ${skillName} already runs ${restoredGitSha.slice(0, 7)}.`,
          toast: "Already live",
          clearKeyboard: true,
        }))
        .exhaustive();
    })
    .with({ action: "disable" }, async ({ skillId }) => {
      const res = await transport.skills.disableById(skillId, tapperPlatformHandle);
      if (res.isErr()) {
        return {
          editText: errorMessage(res.error),
          toast: errorMessage(res.error),
          clearKeyboard: !keepsSkillsKeyboard(res.error),
        };
      }
      return {
        editText: `🚫 Skill ${res.value.name} disabled. /enable ${res.value.name} re-enables it.`,
        toast: "Disabled",
        clearKeyboard: true,
      };
    })
    .exhaustive();
}

/** Taps on a skill draft's cards; `editText` replaces the card where the keyboard goes. */
export async function handleDraftCardTap(
  transport: Transport,
  tap: DraftCardTap,
  tapperPlatformHandle: string,
): Promise<SkillsDeployCallbackOutcome> {
  const res = await transport.skillDrafts.tap(tap, tapperPlatformHandle);
  if (res.isErr()) {
    const text = errorMessage(res.error);
    return { editText: text, toast: text, clearKeyboard: !keepsDraftKeyboard(res.error) };
  }
  const { skillName } = res.value;
  return match(tap.action)
    .with("approve", () => ({
      editText: `✍️ Skill ${skillName} is being written. The next message comes when it is ready or stuck; /skills shows where it is.`,
      toast: "Approved",
      clearKeyboard: true,
    }))
    .with("retry", () => ({
      editText: `🔁 Skill ${skillName}: trying again. /skills shows where it is.`,
      toast: "Trying again",
      clearKeyboard: true,
    }))
    .with("abandon", () => ({
      editText: `🗑️ Draft of ${skillName} abandoned.`,
      toast: "Abandoned",
      clearKeyboard: true,
    }))
    .exhaustive();
}

/** Whether the card's buttons still work after `error`: someone else's tap, or drafts not wired. */
function keepsDraftKeyboard(error: TransportError): boolean {
  return match(error)
    .with({ code: P.union("identity_rejected", "access_denied", "skills_disabled") }, () => true)
    .otherwise(() => false);
}

/** A tap on Approve under what changed in an MCP tool. The message keeps the change it showed. */
export async function handleMcpToolTap(
  transport: Transport,
  tap: McpToolTap,
  tapperPlatformHandle: string,
): Promise<{ toast: string; clearKeyboard: boolean }> {
  const res = await transport.mcp.approveTool(tapperPlatformHandle, tap, showsToolChangeWhole);
  return res.match(
    ({ toolName }) => ({ toast: `Tool "${toolName}" approved.`, clearKeyboard: true }),
    (error) => ({
      toast: errorMessage(error),
      clearKeyboard: match(error)
        .with({ code: P.union("identity_rejected", "mcp_disabled") }, () => false)
        .otherwise(() => true),
    }),
  );
}
