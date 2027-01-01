import { match } from "ts-pattern";
import type { CodingStore } from "../agent/coding/store/index.js";
import type { Question } from "../agent/question.js";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { specCard, stuckCard } from "../skills/draft/draft-card.js";
import { specPermissions } from "../skills/draft/spec-permissions.js";
import type { SkillRunner } from "../skills/runner.js";
import { secretName } from "../skills/secret-binding.js";
import type { SkillDraftRow, SkillDraftStore } from "../skills/store/drafts.js";
import type { SkillManifest } from "../skills/types.js";
import type { ChannelActions } from "./channel-actions.js";
import type { TransportStore } from "./store/index.js";
import type { ChannelAction } from "./types.js";

export interface PostDraftCardDeps {
  runInTx: Transactor;
  draftStore: Pick<SkillDraftStore, "getDraft" | "stampDraftCard">;
  codingStore: Pick<CodingStore, "getTask">;
  transportStore: Pick<TransportStore, "getChannelByType">;
  skillRunner: Pick<SkillRunner, "loadDeployOutcome">;
  channelActions: ChannelActions;
  /** Tells the spec's card which of its secrets are missing. */
  secretsStore: Pick<SecretsStore, "getSecretMeta">;
  /** Whether skills run behind the egress proxy. */
  proxied: boolean;
}

type PostQuestion = Extract<ChannelAction, { kind: "post_question" }>;
type PostDeployOutcome = Extract<ChannelAction, { kind: "post_skill_deploy_outcome" }>;

export type DraftCardPost =
  | "posted"
  /** The draft waits on nobody, its card is posted, or its deploy has been decided. */
  | "not_owed"
  /** The draft left its park while the card was sent; the next one is still owed. */
  | "moved"
  /** Not sent, and still owed. */
  | "post_failed";

/**
 * Post the card a parked draft owes to the chat it was asked for in, then
 * record it as posted (design/skill-drafts.md → The workflow): the spec to
 * approve, what stopped the draft, or the deploy to approve, which is every
 * pending deploy's message. A crash between the two posts it again, with
 * the same buttons.
 */
export async function postDraftCard(
  deps: PostDraftCardDeps,
  draftId: string,
): Promise<DraftCardPost> {
  const draft = await deps.runInTx((tx) => deps.draftStore.getDraft(tx, draftId));
  if (draft === undefined) return "not_owed";
  const { state } = draft;
  if (!("cardPostedAt" in state) || state.cardPostedAt !== null) return "not_owed";
  const action = await cardOf(deps, { ...draft, state });
  if (action === null) return "not_owed";

  // By type: setting the channel up again replaces its row.
  const channel = await deps.runInTx((tx) =>
    deps.transportStore.getChannelByType(tx, draft.channelType),
  );
  const result = channel
    ? await deps.channelActions.perform(channel.id, action)
    : { kind: "no_channel" as const };
  return (
    match(result)
      .returnType<DraftCardPost | Promise<DraftCardPost>>()
      .with({ kind: "performed", outcome: "posted" }, async () => {
        const stamped = await deps.runInTx((tx) =>
          deps.draftStore.stampDraftCard(tx, { ...draft, state }, new Date()),
        );
        return stamped ? "posted" : "moved";
      })
      // The adapter logged why.
      .with({ kind: "performed", outcome: "post_failed" }, () => "post_failed")
      .with({ kind: "unsupported" }, { kind: "no_channel" }, ({ kind }) => {
        logger.warn({ draftId, action: action.kind, result: kind }, "draft card not posted");
        return "post_failed";
      })
      .exhaustive()
  );
}

/** The secrets of `manifest` that Cogmo stores a value for. */
function storedSecrets(
  { runInTx, secretsStore }: PostDraftCardDeps,
  manifest: SkillManifest,
): Promise<ReadonlySet<string>> {
  return runInTx(async (tx) => {
    const stored = new Set<string>();
    for (const name of manifest.secrets.map(secretName)) {
      if ((await secretsStore.getSecretMeta(tx, name)) !== undefined) stored.add(name);
    }
    return stored;
  });
}

type ParkedDraft = Omit<SkillDraftRow, "state"> & {
  state: Extract<SkillDraftRow["state"], { cardPostedAt: string | null }>;
};

/** The card of `draft`'s park; null when its deploy is no longer pending. */
async function cardOf(
  deps: PostDraftCardDeps,
  draft: ParkedDraft,
): Promise<PostQuestion | PostDeployOutcome | null> {
  const { id: draftId, platformAddress, skillName, parkSeq, spec } = draft;
  const park = { draftId, parkSeq, skillName };
  const ask = (question: Question): PostQuestion => ({
    kind: "post_question",
    platformAddress,
    listedIn: null,
    question,
  });
  return match(draft.state)
    .returnType<Promise<PostQuestion | PostDeployOutcome | null>>()
    .with({ status: "specifying" }, async () =>
      ask(
        specCard(
          park,
          spec,
          specPermissions(spec.manifest, {
            proxied: deps.proxied,
            stored: await storedSecrets(deps, spec.manifest),
          }),
        ),
      ),
    )
    .with({ status: "blocked" }, async ({ taskId, retry }) => {
      const reason = draft.blockedReason;
      if (reason === null) throw new Error(`blocked draft ${draftId} has no reason`);
      const task =
        reason === "task_failed" && taskId !== null
          ? await deps.runInTx((tx) => deps.codingStore.getTask(tx, taskId))
          : undefined;
      return ask(
        stuckCard(park, {
          reason,
          findings: retry?.status === "authoring" ? retry.findings : [],
          taskFailure: task?.failureReason
            ? { reason: task.failureReason, detail: task.failureDetail }
            : null,
          canRetry: retry !== null,
        }),
      );
    })
    .with({ status: "awaiting_approval" }, async ({ deployId }) => {
      const outcome = await deps.skillRunner.loadDeployOutcome(deployId);
      return outcome?.status === "pending_approval"
        ? { kind: "post_skill_deploy_outcome", platformAddress, outcome }
        : null;
    })
    .exhaustive();
}
