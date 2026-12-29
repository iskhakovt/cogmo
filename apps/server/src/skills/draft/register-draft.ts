import { match } from "ts-pattern";
import { type FetchTaskTipDeps, fetchTaskTip } from "../../agent/coding/fetch-task-tip.js";
import type { CodingStore } from "../../agent/coding/store/index.js";
import { logger } from "../../logger.js";
import type { SkillRunner } from "../runner.js";
import type { SkillDraftStore, SkillDraftTarget } from "../store/drafts.js";

const log = logger.child({ component: "skills.draft" });

export interface RegisterDraftDeps extends Omit<FetchTaskTipDeps, "store"> {
  draftStore: Pick<SkillDraftStore, "getDraft" | "transitionDraft">;
  codingStore: CodingStore;
  skillRunner: Pick<SkillRunner, "registerDraft">;
}

export type RegisterDraftOutcome = "filed" | "parked" | "stale";

/**
 * Register the commit a `registering` draft's task published, or stop the
 * draft with what kept it from being filed. Register moves the draft itself
 * when it files the deploy, so a repeat after a lost result reads `stale`
 * and runs no check.
 */
export async function registerDraft(
  deps: RegisterDraftDeps,
  draftId: string,
  signal: AbortSignal,
): Promise<RegisterDraftOutcome> {
  const { runInTx, draftStore } = deps;
  const draft = await runInTx((tx) => draftStore.getDraft(tx, draftId));
  if (draft?.state.status !== "registering") return "stale";
  const registering = draft.state;
  const { taskId } = registering;

  const stop = async (
    blockedReason: Extract<SkillDraftTarget, { blockedReason: unknown }>["blockedReason"],
    retry: Extract<SkillDraftTarget, { blockedReason: unknown }>["state"]["retry"],
  ): Promise<RegisterDraftOutcome> => {
    const moved = await runInTx((tx) =>
      draftStore.transitionDraft(tx, draft, {
        state: { status: "blocked", taskId, retry, cardPostedAt: null },
        blockedReason,
      }),
    );
    return moved.kind === "transitioned" ? "parked" : "stale";
  };

  const tip = await fetchTaskTip({ ...deps, store: deps.codingStore }, { taskId }, signal);
  if (tip.isErr()) return stop("commit_unavailable", registering);
  const result = await deps.skillRunner.registerDraft({
    sha: tip.value,
    taskId,
    draft: { ...draft, status: "registering" },
    approved: draft.spec.manifest,
    signal,
  });
  return match(result)
    .returnType<Promise<RegisterDraftOutcome> | RegisterDraftOutcome>()
    .with({ kind: "filed" }, () => "filed")
    .with({ kind: "stale" }, () => "stale")
    .with({ kind: "refused" }, ({ findings }) =>
      stop("checks_refused", { status: "authoring", taskId: null, findings: [...findings] }),
    )
    .with({ kind: "main_moved" }, () =>
      stop("main_moved", { status: "authoring", taskId: null, findings: [] }),
    )
    .with({ kind: "unavailable" }, ({ detail }) => {
      log.warn({ draftId, detail }, "draft's register could not run");
      return stop("register_unavailable", registering);
    })
    .with({ kind: "skill_exists" }, () => stop("skill_exists", null))
    .exhaustive();
}
