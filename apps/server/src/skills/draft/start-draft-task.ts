import { ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { admitCodingTask } from "../../agent/coding/admit-coding-task.js";
import {
  type FetchTaskTipDeps,
  type FetchTipError,
  fetchTaskTip,
} from "../../agent/coding/fetch-task-tip.js";
import type { CodingStore } from "../../agent/coding/store/index.js";
import type { TaskSeed } from "../../agent/coding/types.js";
import { logger } from "../../logger.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { SKILLS_CODING_REPO_NAME } from "../repo.js";
import type { SkillDraftBlockedReason, SkillDraftRow, SkillDraftStore } from "../store/drafts.js";
import { draftTaskGoal } from "./task-goal.js";

const log = logger.child({ component: "skills.draft" });

export interface StartDraftTaskDeps extends Omit<FetchTaskTipDeps, "store"> {
  draftStore: SkillDraftStore;
  codingStore: CodingStore;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
  sandboxAvailable: boolean;
}

export type StartDraftTaskOutcome =
  | "started"
  /** Another task holds the skills repo's slot. */
  | "busy"
  /** There is nothing to start one with; the draft says why. */
  | "parked"
  /** The draft has moved, or has its task. */
  | "stale";

/**
 * Give an `authoring` draft its next coding task: admitted, its start owed and
 * the draft moved in one transaction, under the draft's lock. The task starts
 * from the skill as the draft's latest task that published left it, whose
 * commit is fetched first (design/coding-delegation.md → The seed).
 */
export async function startDraftTask(
  deps: StartDraftTaskDeps,
  draftId: string,
  signal: AbortSignal,
): Promise<StartDraftTaskOutcome> {
  const { runInTx, draftStore, codingStore } = deps;
  const { draft, repo, published } = await runInTx(async (tx) => ({
    draft: await draftStore.getDraft(tx, draftId),
    repo: await codingStore.getRepoByName(tx, SKILLS_CODING_REPO_NAME),
    published: await codingStore.getLastPublishedDraftTaskId(tx, draftId),
  }));
  if (draft?.state.status !== "authoring" || draft.state.taskId !== null) return "stale";
  const { findings } = draft.state;
  if (repo === undefined) return park(deps, draft, "repo_unconfigured");
  if (!deps.sandboxAvailable) return park(deps, draft, "sandbox_unavailable");
  const from = await seedFrom(deps, draft, published, signal);
  if (from.isErr()) return park(deps, draft, "commit_unavailable");

  const outcome = await runInTx(async (tx): Promise<StartDraftTaskOutcome> => {
    // First, so a draft that moved starts no task.
    if (!(await draftStore.lockDraft(tx, draft))) return "stale";
    const wentLive = match(await draftStore.findNameHolder(tx, draft.skillName))
      .with("went_live", () => true)
      // Register refuses it if the deploy still waits by then.
      .with("pending", undefined, () => false)
      .exhaustive();
    if (wentLive) {
      await draftStore.transitionDraft(tx, draft, {
        state: { status: "blocked", taskId: null, retry: null, cardPostedAt: null },
        blockedReason: "skill_exists",
      });
      return "parked";
    }
    const attempt = draft.attempt + 1;
    const admitted = await admitCodingTask(
      tx,
      { store: codingStore, owedEvents: deps.owedEvents },
      {
        repo,
        goal: draftTaskGoal(draft.spec),
        source: {
          kind: "skill_draft",
          draftId,
          seed:
            from.value === null && findings.length === 0 ? null : { from: from.value, findings },
        },
        idempotencyKey: `skill-draft:${draftId}:${attempt}`,
      },
    );
    if (admitted.kind === "rejected") return "busy";
    const { task, refused } = admitted;
    if (refused.length > 0) log.error({ taskId: task.id, refused }, "task-start refused");
    const started = { status: "authoring", taskId: task.id, findings } as const;
    const moved = await draftStore.transitionDraft(tx, draft, { state: started }, { attempt });
    // The row is locked where it was read; a throw takes the task back with it.
    if (moved.kind !== "transitioned") throw new Error(`draft ${draftId} moved under its lock`);
    return "started";
  });
  if (outcome === "started") void deps.relay.wake();
  return outcome;
}

/** Where the seed's directory comes from, its commit held locally; null with nothing published yet. */
async function seedFrom(
  deps: StartDraftTaskDeps,
  { skillName }: SkillDraftRow,
  publishedTaskId: string | undefined,
  signal: AbortSignal,
): Promise<Result<TaskSeed["from"], FetchTipError>> {
  if (publishedTaskId === undefined) return ok(null);
  const tip = await fetchTaskTip(
    { ...deps, store: deps.codingStore },
    { taskId: publishedTaskId },
    signal,
  );
  return tip.map((commitSha) => ({ commitSha, path: `skills/${skillName}` }));
}

/** Stop before a task: Retry admits again. */
async function park(
  { runInTx, draftStore }: StartDraftTaskDeps,
  draft: SkillDraftRow & { state: { status: string } },
  blockedReason: Extract<
    SkillDraftBlockedReason,
    "repo_unconfigured" | "sandbox_unavailable" | "commit_unavailable"
  >,
): Promise<StartDraftTaskOutcome> {
  const { state } = draft;
  if (state.status !== "authoring") throw new Error(`draft ${draft.id} starts no task`);
  const moved = await runInTx((tx) =>
    draftStore.transitionDraft(tx, draft, {
      state: { status: "blocked", taskId: null, retry: state, cardPostedAt: null },
      blockedReason,
    }),
  );
  return moved.kind === "transitioned" ? "parked" : "stale";
}
