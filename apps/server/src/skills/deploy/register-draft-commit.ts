import * as R from "remeda";
import { match, P } from "ts-pattern";
import type { SkillDraftAt } from "../store/drafts.js";
import type { ClassifierLog, SkillManifest } from "../types.js";
import { runDeployTx } from "./advance-main.js";
import { boundFindings } from "./check-register-dry-run.js";
import { type DeployDeps, requireRepo } from "./deploy-deps.js";
import { type PreparedRegister, prepareRegister, registerParams } from "./register.js";
import { cutDryRunText } from "./register-result.js";

export interface RegisterDraftCommitOpts {
  /** The commit the draft's task published. */
  sha: string;
  taskId: string;
  /** The draft as its caller read it; only one at `registering` takes a deploy. */
  draft: SkillDraftAt & { status: "registering" };
  /** The manifest its owner approved. */
  approved: SkillManifest;
  signal: AbortSignal;
}

export type RegisterDraftCommitResult =
  /** The deploy waits for the owner, and the draft on it. */
  | { kind: "filed"; deployId: string }
  /** The draft moved meanwhile; no deploy was filed. */
  | { kind: "stale" }
  /** The commit is refused, with register's findings, bounded. */
  | { kind: "refused"; findings: readonly string[] }
  /** `main` left the commit's base. */
  | { kind: "main_moved" }
  /** A check could not run, or another deploy of the skill waits for approval. */
  | { kind: "unavailable"; detail: string }
  /** The name went live by another way. */
  | { kind: "skill_exists" };

/**
 * Register a draft's commit: register's checks, held to the approved
 * manifest, then in one transaction the deploy, which always waits for the
 * owner, and the draft's move to `awaiting_approval`
 * (design/skill-drafts.md → The workflow).
 */
export async function registerDraftCommit(
  deps: DeployDeps,
  opts: RegisterDraftCommitOpts,
): Promise<RegisterDraftCommitResult> {
  const { sha, draft, approved, signal } = opts;
  const repo = requireRepo(deps, "registerDraft");
  signal.throwIfAborted();
  const checked = await prepareRegister(deps, repo, { sha, approved }, signal);
  signal.throwIfAborted();
  if (checked.isErr()) {
    return match(checked.error)
      .returnType<RegisterDraftCommitResult>()
      .with({ kind: "refused" }, ({ errors }) => ({
        kind: "refused",
        findings: boundFindings(errors),
      }))
      .with({ kind: "unavailable" }, ({ error }) => ({
        kind: "unavailable",
        detail: cutDryRunText(error),
      }))
      .with({ kind: "stale_base" }, () => ({ kind: "main_moved" }))
      .exhaustive();
  }
  const prepared = awaitingOwner(checked.value);

  const filed = await runDeployTx(deps.runInTx, async (tx): Promise<RegisterDraftCommitResult> => {
    const { store } = deps.drafts;
    // First, so a draft that moved files no deploy.
    if (!(await store.lockDraft(tx, draft))) return { kind: "stale" };
    const held = match(await store.findNameHolder(tx, approved.name))
      .returnType<RegisterDraftCommitResult | undefined>()
      .with("went_live", () => ({ kind: "skill_exists" }))
      .with("pending", () => ({
        kind: "unavailable",
        detail: "another deploy of this skill waits for approval; approve or deny it first",
      }))
      .with(undefined, () => undefined)
      .exhaustive();
    if (held !== undefined) return held;
    const result = await deps.store.executeRegister(tx, {
      ...registerParams(deps, sha, prepared),
      // Written only where a deploy goes live, which this one doesn't.
      runAs: deps.defaultRunAs,
      applyFilesystem: () => Promise.reject(new Error("a draft's deploy went live unapproved")),
    });
    return match(result)
      .returnType<Promise<RegisterDraftCommitResult> | RegisterDraftCommitResult>()
      .with({ kind: "pending_approval" }, async ({ deploy }) => {
        const moved = await store.transitionDraft(tx, draft, {
          state: {
            status: "awaiting_approval",
            taskId: opts.taskId,
            deployId: deploy.id,
            cardPostedAt: null,
          },
        });
        if (moved.kind !== "transitioned") {
          throw new Error(`draft ${draft.id} moved under its own lock`);
        }
        return { kind: "filed", deployId: deploy.id };
      })
      .with({ kind: P.union("live", "no_op", "rejected") }, ({ kind }) => {
        throw new Error(`draft ${draft.id}: a free name's register answered ${kind}`);
      })
      .exhaustive();
  });
  // Only a deploy that goes live moves main.
  if (filed.isErr()) throw new Error("a pending deploy moved main");
  if (filed.value.kind === "filed") {
    const { manifest, body, schemas, lockfile } = prepared;
    // An approve follows and reads the same files.
    deps.sourceCache.put(sha, { manifest, body }, schemas, lockfile);
  }
  return filed.value;
}

/** The deploy raised to the owner's approval, whatever the classifier said, and why. */
function awaitingOwner(prepared: PreparedRegister): PreparedRegister {
  const { classifierLog } = prepared;
  const reasons: ClassifierLog["reasons"] = [
    ...R.unique([...classifierLog.reasons, "no_review_panel" as const]),
  ];
  return { ...prepared, classifierLog: { ...classifierLog, risk_tier: "approve", reasons } };
}
