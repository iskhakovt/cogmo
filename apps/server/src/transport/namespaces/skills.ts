import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { NON_FAST_FORWARD_AT_APPROVE } from "../../skills/deploy/approve.js";
import type { DeployOutcome } from "../../skills/deploy/load-deploy-outcome.js";
import type { RolledBack } from "../../skills/deploy/rollback-deploy.js";
import type { SkillDeployOrigin, SkillRunner, SkillsMirrorView } from "../../skills/runner.js";
import type { SkillDraftStore } from "../../skills/store/drafts.js";
import type { SkillRiskTier, SkillStore, SkillTier } from "../../skills/store/index.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { TransportError } from "../transport-error.js";
import type { TransportContext } from "./context.js";

/**
 * One row of `skills.list` — the operator-facing projection. Carries the
 * full `gitSha` so adapters can render it however they like (Telegram
 * shortens to 7 chars; a CLI might print the full sha).
 */
export interface SkillListEntry {
  name: string;
  tier: SkillTier;
  riskTier: SkillRiskTier;
  disabled: boolean;
  gitSha: string;
  /**
   * The skill's deploy awaiting approval, or null when none is pending.
   * `priorGitSha` is the live version it would replace; null for a first deploy.
   */
  pendingDeploy: { id: string; gitSha: string; priorGitSha: string | null } | null;
}

/**
 * Skills surface for the deploy message's keyboards (Approve, Deny, Disable,
 * Roll back) and the `/skills` commands.
 * Mirrors the `coding` namespace shape: identity-checked, calls into the
 * existing `SkillRunner` RPCs, returns `Result` with skills-specific
 * error codes. Returns `skills_disabled` when the skills module isn't
 * wired (skipped in some test setups).
 */
export interface SkillsNamespace {
  /**
   * Approve a pending-approval deploy by its `skill_deploys.id`. Calls
   * `runner.approveDeploy`, which advances main and flips the row live. An
   * unknown id is `skill_deploy_not_found`; a row already resolved is
   * `skill_deploy_not_pending` with its status; any other rejection is
   * `skill_deploy_register_failed` with the runner's reason. A deploy the
   * channel can't show whole, by `showsWhole`, is `skill_deploy_too_long`.
   * The tapper is
   * the approver; the conversation in `platformAddress`, the chat the tap
   * came from, is the approval's origin.
   */
  approveDeploy(
    pendingId: string,
    tapperPlatformHandle: string,
    platformAddress: string,
    showsWhole: (outcome: DeployOutcome) => boolean,
  ): Promise<Result<{ pendingId: string; skillName: string; gitSha: string }, TransportError>>;
  /**
   * Deny a pending-approval deploy. Resolves the row to `denied`; the
   * skills row stays as it is (a live skill stays live, a never-activated
   * skill stays disabled) and main does not move. An unknown id is
   * `skill_deploy_not_found`; a row already resolved is
   * `skill_deploy_not_pending` with its status, so a second tap reads as
   * already resolved rather than as a denial. `draftName` is the skill draft
   * that waited on the deploy, which keeps its code.
   */
  denyDeploy(
    pendingId: string,
    tapperPlatformHandle: string,
    reason?: string,
  ): Promise<Result<{ pendingId: string; draftName: string | null }, TransportError>>;
  /**
   * List all skills (enabled + disabled), sorted by name. Operator surface
   * for `/skills` in Telegram and the equivalent CLI list. Returns
   * `skills_disabled` when the runtime isn't wired.
   */
  list(platformUserHandle: string): Promise<Result<ReadonlyArray<SkillListEntry>, TransportError>>;
  /** How the skills remote stands to local `main`; null when the skills repo has no remote. */
  mirrorStatus(
    platformUserHandle: string,
  ): Promise<Result<SkillsMirrorView | null, TransportError>>;
  /**
   * Soft-disable a live skill by name. Wraps `runner.deregister` —
   * preserves history, just flips `disabled=true`. Returns
   * `skill_not_found` when the name is unknown.
   */
  disable(
    platformUserHandle: string,
    name: string,
  ): Promise<Result<{ name: string }, TransportError>>;
  /**
   * {@link disable} for the skill `skillId`, as a deploy message's Disable
   * button names it. Returns `skill_id_not_found` when no skill has the id,
   * and `skill_not_found` naming the skill when it went away before the
   * deregister.
   */
  disableById(
    skillId: string,
    tapperPlatformHandle: string,
  ): Promise<Result<{ name: string }, TransportError>>;
  /**
   * Roll back the edit `deployId`, as its live message's Roll back button
   * names it: restore the version it replaced through the runner's forward
   * rollback (design/skills-deploy.md → Notifications and undo). Once the deploy
   * is no longer the skill's live version, `already_rolled_back` when a later
   * rollback restored that version (an earlier tap, or the CLI), else refused
   * with `skill_deploy_superseded`, so a stale button cannot undo a later
   * deploy; `skill_deploy_not_found` for an unknown id;
   * `skill_rollback_failed` with the runner's reason, or when the deploy did
   * not go live or replaced no other live version. The tapper and the
   * conversation in `platformAddress` are the origin a schedule it puts live
   * runs as.
   */
  rollbackDeploy(
    deployId: string,
    tapperPlatformHandle: string,
    platformAddress: string,
  ): Promise<Result<RolledBack, TransportError>>;
  /**
   * Re-enable a previously-disabled skill. Refuses with
   * `skill_no_live_deploy` if the skill was never live at its current
   * `gitSha` (denied-on-first-deploy guard — see {@link SkillRunner.enable}).
   * Idempotent on already-enabled rows. Like an approval, the caller and
   * the conversation in `platformAddress` are the origin a schedule it
   * puts live runs as; `schedule` is that schedule, when there is one.
   */
  enable(
    platformUserHandle: string,
    name: string,
    platformAddress: string,
  ): Promise<Result<{ name: string; alreadyEnabled: boolean; schedule?: string }, TransportError>>;
}

export function createSkills(
  deps: TransportContext & {
    skillRunner: SkillRunner | undefined;
    skillStore: SkillStore | undefined;
    draftStore: Pick<SkillDraftStore, "getDraftAwaiting"> | undefined;
    /** Hurries the wake an approve or deny owes a draft. */
    relay: Pick<OwedEventRelay, "wake">;
  },
): SkillsNamespace {
  const { channelId, runInTx, transportStore, agentStore, skillRunner, skillStore, relay } = deps;
  return {
    async approveDeploy(pendingId, tapperPlatformHandle, platformAddress, showsWhole) {
      if (!skillRunner || !skillStore) return err({ code: "skills_disabled" as const });
      const origin = await resolveSkillsActor(tapperPlatformHandle, platformAddress);
      if (!origin) return err({ code: "identity_rejected" as const });

      // Pre-read the row for a precise code without any git work. A
      // resolution landing between this read and the approve is caught by
      // the runner's own guard and mapped from its reason below.
      const deploy = await runInTx((tx) => skillStore.getDeployById(tx, pendingId));
      if (!deploy) return err({ code: "skill_deploy_not_found" as const, pendingId });
      if (deploy.status !== "pending_approval") {
        return err({
          code: "skill_deploy_not_pending" as const,
          pendingId,
          status: deploy.status,
        });
      }

      // What the deploy's message shows. Null for one resolved since, which the runner refuses.
      const outcome = await skillRunner.loadDeployOutcome(pendingId);
      if (outcome !== null && !showsWhole(outcome)) {
        const { skillName, gitSha } = outcome;
        return err({
          code: "skill_deploy_too_long" as const,
          deployId: pendingId,
          skillName,
          gitSha,
        });
      }

      const draftName = await draftAwaiting(pendingId);
      const result = await skillRunner.approveDeploy({ pendingId, origin });
      if (result.status === "live") {
        if (draftName !== null) void relay.wake();
        return ok({
          pendingId,
          skillName: result.name,
          gitSha: result.gitSha,
        });
      }
      const reason =
        (result.status === "rejected" ? result.errors[0] : undefined) ??
        `unexpected status '${result.status}'`;
      // The runner's rejection is a string; the two codes the keyboard can
      // name are recovered by prefix until `ExecuteRegisterResult` carries a
      // tagged reason (todo.md → tag the deploy rejection).
      if (reason.startsWith("deploy_not_found")) {
        return err({ code: "skill_deploy_not_found" as const, pendingId });
      }
      const notPending = /^deploy_not_pending: status is '([a-z_]+)'$/.exec(reason);
      if (notPending?.[1] !== undefined) {
        return err({ code: "skill_deploy_not_pending" as const, pendingId, status: notPending[1] });
      }
      // Nothing to rebase by hand: the draft's next task starts from the new main.
      const advice =
        draftName !== null && reason === NON_FAST_FORWARD_AT_APPROVE
          ? "the skill library has changed since. Tap Deny, then Retry on the draft's card"
          : reason;
      return err({ code: "skill_deploy_register_failed" as const, pendingId, reason: advice });
    },
    async denyDeploy(pendingId, tapperPlatformHandle, reason) {
      if (!skillRunner) return err({ code: "skills_disabled" as const });
      const identityCheck = await checkSkillsTapper(tapperPlatformHandle);
      if (identityCheck.isErr()) return err(identityCheck.error);

      const draftName = await draftAwaiting(pendingId);
      const denied = await skillRunner.denyDeploy({
        pendingId,
        ...(reason !== undefined && { reason }),
      });
      return denied
        .map(() => {
          if (draftName !== null) void relay.wake();
          return { pendingId, draftName };
        })
        .mapErr((e) =>
          match(e)
            .returnType<TransportError>()
            .with({ kind: "not_found" }, () => ({ code: "skill_deploy_not_found", pendingId }))
            .with({ kind: "not_pending" }, ({ status }) => ({
              code: "skill_deploy_not_pending",
              pendingId,
              status,
            }))
            .exhaustive(),
        );
    },

    async list(platformUserHandle) {
      const identityCheck = await checkSkillsTapper(platformUserHandle);
      if (identityCheck.isErr()) return err(identityCheck.error);
      if (!skillRunner) return err({ code: "skills_disabled" as const });
      const rows = await skillRunner.listAll();
      return ok(
        rows.map((r) => ({
          name: r.name,
          tier: r.tier,
          riskTier: r.riskTier,
          disabled: r.disabled,
          gitSha: r.gitSha,
          pendingDeploy: r.pendingDeploy,
        })),
      );
    },

    async mirrorStatus(platformUserHandle) {
      const identityCheck = await checkSkillsTapper(platformUserHandle);
      if (identityCheck.isErr()) return err(identityCheck.error);
      if (!skillRunner) return err({ code: "skills_disabled" as const });
      return ok(await skillRunner.mirrorStatus());
    },

    async disable(platformUserHandle, name) {
      const identityCheck = await checkSkillsTapper(platformUserHandle);
      if (identityCheck.isErr()) return err(identityCheck.error);
      if (!skillRunner) return err({ code: "skills_disabled" as const });
      const result = await skillRunner.deregister({ name });
      return match(result)
        .returnType<Result<{ name: string }, TransportError>>()
        .with({ kind: "deregistered" }, (r) => ok({ name: r.name }))
        .with({ kind: "rejected", reason: "not_found" }, (r) =>
          err({ code: "skill_not_found", name: r.name }),
        )
        .exhaustive();
    },

    async disableById(skillId, tapperPlatformHandle) {
      const identityCheck = await checkSkillsTapper(tapperPlatformHandle);
      if (identityCheck.isErr()) return err(identityCheck.error);
      if (!skillRunner || !skillStore) return err({ code: "skills_disabled" as const });
      const skill = await runInTx((tx) => skillStore.getSkillById(tx, skillId));
      if (!skill) return err({ code: "skill_id_not_found" as const, skillId });
      const result = await skillRunner.deregister({ name: skill.name });
      return match(result)
        .returnType<Result<{ name: string }, TransportError>>()
        .with({ kind: "deregistered" }, (r) => ok({ name: r.name }))
        .with({ kind: "rejected", reason: "not_found" }, (r) =>
          err({ code: "skill_not_found", name: r.name }),
        )
        .exhaustive();
    },

    async rollbackDeploy(deployId, tapperPlatformHandle, platformAddress) {
      if (!skillRunner) return err({ code: "skills_disabled" as const });
      const origin = await resolveSkillsActor(tapperPlatformHandle, platformAddress);
      if (!origin) return err({ code: "identity_rejected" as const });
      const result = await skillRunner.rollbackDeploy({ deployId, origin });
      return result.mapErr((e) =>
        match(e)
          .returnType<TransportError>()
          .with({ kind: "not_found" }, () => ({
            code: "skill_deploy_not_found",
            pendingId: deployId,
          }))
          .with({ kind: "not_an_edit" }, () => ({
            code: "skill_rollback_failed",
            deployId,
            reason: "the deploy did not go live, or replaced no other live version",
          }))
          .with({ kind: "superseded" }, () => ({ code: "skill_deploy_superseded", deployId }))
          .with({ kind: "refused" }, ({ reason }) => ({
            code: "skill_rollback_failed",
            deployId,
            reason,
          }))
          .exhaustive(),
      );
    },

    async enable(platformUserHandle, name, platformAddress) {
      const origin = await resolveSkillsActor(platformUserHandle, platformAddress);
      if (!origin) return err({ code: "identity_rejected" as const });
      if (!skillRunner) return err({ code: "skills_disabled" as const });
      const result = await skillRunner.enable({ name, origin });
      return match(result)
        .returnType<
          Result<{ name: string; alreadyEnabled: boolean; schedule?: string }, TransportError>
        >()
        .with({ kind: "enabled" }, (r) =>
          ok({
            name: r.name,
            alreadyEnabled: false,
            ...(r.schedule !== null && { schedule: r.schedule }),
          }),
        )
        .with({ kind: "already_enabled" }, (r) => ok({ name: r.name, alreadyEnabled: true }))
        .with({ kind: "rejected", reason: "not_found" }, (r) =>
          err({ code: "skill_not_found", name: r.name }),
        )
        .with({ kind: "rejected", reason: "no_live_deploy" }, (r) =>
          err({ code: "skill_no_live_deploy", name: r.name }),
        )
        .exhaustive();
    },
  };

  /** The name of the draft that waits on `deployId`; null when none does. */
  async function draftAwaiting(deployId: string): Promise<string | null> {
    const { draftStore } = deps;
    if (draftStore === undefined) return null;
    const draft = await runInTx((tx) => draftStore.getDraftAwaiting(tx, deployId));
    return draft?.skillName ?? null;
  }

  /**
   * The origin of a skills action a user takes in a chat (an approval, a
   * rollback, an enable): their identity row, and the conversation the chat's active
   * session points at. Undefined when the handle is not a known user.
   */
  async function resolveSkillsActor(
    platformUserHandle: string,
    platformAddress: string,
  ): Promise<Extract<SkillDeployOrigin, { kind: "user" }> | undefined> {
    return runInTx(async (tx) => {
      const actor = await transportStore.resolveIdentity(tx, channelId, platformUserHandle);
      if (!actor) return undefined;
      const session = await transportStore.resolveSession(tx, channelId, platformAddress);
      const conv = session
        ? await agentStore.getConversation(tx, session.conversationId)
        : undefined;
      return {
        kind: "user" as const,
        actor,
        conversation: conv ? { userId: conv.userId, profileId: conv.profileId } : null,
      };
    });
  }

  /**
   * Identity check for the rest of the skills admin surface (deny, list,
   * disable, disableById). Skills are deployment-wide, so the check is "is the tapper a
   * known user of this channel". `resolveUser` returns
   * non-null iff the platform handle is allowlisted; that's the same gate
   * the inbound message path already enforces.
   *
   * Caveat (same as checkTaskOwnership): single-user wildcard mode resolves
   * any handle to the same userId, so this degenerates to "channel is
   * known". Acceptable at personal scale; multi-user deployments get the
   * stricter handle→userId mapping for free.
   */
  async function checkSkillsTapper(
    tapperPlatformHandle: string,
  ): Promise<Result<void, TransportError>> {
    const tapper = await runInTx((tx) =>
      transportStore.resolveUser(tx, channelId, tapperPlatformHandle),
    );
    if (!tapper) {
      return err({ code: "identity_rejected" as const });
    }
    return ok(undefined);
  }
}
