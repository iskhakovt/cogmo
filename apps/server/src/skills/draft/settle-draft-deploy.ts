import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { SkillDraftStore, SkillDraftTarget } from "../store/drafts.js";
import type { SkillStore } from "../store/index.js";

export interface SettleDraftDeployDeps {
  runInTx: Transactor;
  draftStore: Pick<SkillDraftStore, "getDraft" | "transitionDraft">;
  skillStore: Pick<SkillStore, "getDeployById">;
}

export type SettleDraftDeployOutcome = "pending" | "moved" | "stale";

/**
 * Follow the deploy the draft waits on: one that went live ends the draft, a
 * rolled-back one included, and a denied one stops it, whose Retry is another
 * coding task on the same spec.
 */
export async function settleDraftDeploy(
  { runInTx, draftStore, skillStore }: SettleDraftDeployDeps,
  draftId: string,
): Promise<SettleDraftDeployOutcome> {
  return runInTx(async (tx) => {
    const draft = await draftStore.getDraft(tx, draftId);
    if (draft?.state.status !== "awaiting_approval") return "stale";
    const { taskId, deployId } = draft.state;
    const deploy = await skillStore.getDeployById(tx, deployId);
    if (deploy === undefined) throw new Error(`draft ${draftId}'s deploy ${deployId} has no row`);
    const target = match(deploy.status)
      .returnType<SkillDraftTarget | null>()
      .with("pending_approval", () => null)
      .with("live", "rolled_back", () => ({ state: { status: "live", taskId, deployId } }))
      .with("denied", () => ({
        state: {
          status: "blocked",
          taskId,
          retry: { status: "authoring", taskId: null, findings: [] },
          cardPostedAt: null,
        },
        blockedReason: "denied",
      }))
      .exhaustive();
    if (target === null) return "pending";
    const moved = await draftStore.transitionDraft(tx, draft, target);
    return moved.kind === "transitioned" ? "moved" : "stale";
  });
}
