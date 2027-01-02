import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { SkillDeployOrigin, SkillRunner, SkillsMirrorView } from "../../skills/runner.js";
import type { SkillRiskTier, SkillTier } from "../../skills/store/index.js";
import type { TransportError } from "../transport-error.js";
import { resolveOwner, type TransportContext } from "./context.js";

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
 * Skills surface for the `/skills`, `/disable` and `/enable` commands. A
 * deploy's message is a question (`skills/deploy/deploy-question.ts`).
 * Whoever the channel admits may list the skills; everything that changes one
 * is the installation's owner's alone, and `access_denied` to anyone else.
 * Mirrors the `coding` namespace shape: identity-checked, calls into the
 * existing `SkillRunner` RPCs, returns `Result` with skills-specific
 * error codes. Returns `skills_disabled` when the skills module isn't
 * wired (skipped in some test setups).
 */
export interface SkillsNamespace {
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
    /** The installation's owner. */
    defaultUserId: string;
    skillRunner: SkillRunner | undefined;
  },
): SkillsNamespace {
  const { channelId, runInTx, transportStore, agentStore, skillRunner } = deps;
  return {
    async list(platformUserHandle) {
      const identityCheck = await checkSkillsReader(platformUserHandle);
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
      const identityCheck = await checkSkillsReader(platformUserHandle);
      if (identityCheck.isErr()) return err(identityCheck.error);
      if (!skillRunner) return err({ code: "skills_disabled" as const });
      return ok(await skillRunner.mirrorStatus());
    },

    async disable(platformUserHandle, name) {
      const owner = await runInTx((tx) => resolveOwner(deps, tx, platformUserHandle));
      if (owner.isErr()) return err(owner.error);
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

    async enable(platformUserHandle, name, platformAddress) {
      const origin = await resolveSkillsActor(platformUserHandle, platformAddress);
      if (origin.isErr()) return err(origin.error);
      if (!skillRunner) return err({ code: "skills_disabled" as const });
      const result = await skillRunner.enable({ name, origin: origin.value });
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

  /**
   * The origin of a skills action a user takes in a chat (an approval, a
   * rollback, an enable): their identity row, and the conversation the chat's active
   * session points at. Only the installation's owner may.
   */
  async function resolveSkillsActor(
    platformUserHandle: string,
    platformAddress: string,
  ): Promise<Result<Extract<SkillDeployOrigin, { kind: "user" }>, TransportError>> {
    return runInTx(async (tx) => {
      const owner = await resolveOwner(deps, tx, platformUserHandle);
      if (owner.isErr()) return err(owner.error);
      const session = await transportStore.resolveSession(tx, channelId, platformAddress);
      const conv = session
        ? await agentStore.getConversation(tx, session.conversationId)
        : undefined;
      return ok({
        kind: "user" as const,
        actor: owner.value,
        conversation: conv ? { userId: conv.userId, profileId: conv.profileId } : null,
      });
    });
  }

  /** Whether the channel admits the caller, which is all that reading the skills asks. */
  async function checkSkillsReader(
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
