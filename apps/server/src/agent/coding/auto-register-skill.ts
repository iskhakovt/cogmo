/**
 * Closes the chat -> delegate -> register -> invoke loop on the cogmo-skills
 * bare repo. Subscribes to `coding/task/pr-opened`; for tasks whose target
 * is the well-known skills repo, fetches the PR's head branch from origin
 * into the local bare repo, calls `runner.register({ branch })`, and
 * announces the outcome in the task's conversation.
 *
 * Fetch target is the PR head branch (`cogmo/<taskId>`). A skill draft's task
 * is skipped: the draft registers its own attempt.
 *
 * For human-mediated repos this is a no-op — they get the standard
 * "review + merge on GitHub" gate, no auto-register. The user's chat
 * request IS the gate for the skills-authoring flow; the PR exists as
 * provenance, not as an approval step.
 */

import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { runGit, withGitAskpass } from "../../secrets/git-askpass.js";
import { describeResolveIdentityError, resolveGitHubIdentity } from "../../secrets/github.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { announceDeployOutcome } from "../../skills/deploy/announce-outcome.js";
import { SKILLS_CODING_REPO_NAME } from "../../skills/repo.js";
import type { RegisterResult, SkillDeployOrigin, SkillRunner } from "../../skills/runner.js";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import { finishesWithin } from "../../util/finishes-within.js";
import { loggableError } from "../../util/loggable-error.js";
import type { AgentStore } from "../store/index.js";
import type { CodingStore } from "./store/index.js";

const log = logger.child({ component: "coding.auto-register-skill" });

/**
 * Deadline for `register`, whose abort stops the deploy until its transaction
 * starts, and for the pre-submit's dry run of it. `register` checks it at
 * points rather than as a wall-clock cap, so work that takes no signal runs
 * to its end first. Covers the lockfile compile's exec cap
 * (`DEFAULT_COMPILE_TIMEOUT_MS`, 180 s) plus sandbox start and the classifier.
 */
export const REGISTER_TIMEOUT_MS = 300_000;

/**
 * How long the auto-register waits on a rejection's post, as long as
 * `skill-deploy-outcome` gives a deploy's: the activity's own limit has to
 * cover the fetch and the register too.
 */
const POST_REJECTION_TIMEOUT_MS = 60_000;

/** A rejected register to post in its task's conversation. */
export interface SkillRejection {
  conversationId: string;
  taskId: string;
  /** Empty when register refused before it read the manifest. */
  skillName: string;
  /** The branch's tip; empty when it did not resolve. */
  gitSha: string;
  errors: readonly string[];
}

export interface AutoRegisterSkillDeps {
  runInTx: Transactor;
  store: CodingStore;
  /** Reads the task's conversation: its user and profile are the deploy's origin. */
  agentStore: Pick<AgentStore, "getConversation">;
  secretsStore: SecretsStore;
  skillRunner: SkillRunner;
  /** Emits the deploy's `skills/deploy/outcome`. */
  publisher: EventPublisher;
  /** Posts a rejection on the conversation's channels: it has no row an event could name. */
  postRejection(rejection: SkillRejection): Promise<void>;
  /**
   * Bare repo path for the skills library. Production passes
   * `env.COGMO_SKILLS_PATH`; tests inject a tmpdir.
   */
  skillsRepoPath: string;
}

/** Why a task's PR registers nothing. */
export type AutoRegisterSkipReason =
  | "task_not_found"
  | "draft_task"
  | "repo_not_found"
  | "not_skills_repo"
  | "task_never_started"
  | "identity_unavailable"
  | "unsafe_branch";

/**
 * What a register attempt did, as ids and enums: it is the workflow's result,
 * in history. The register's names, description and errors stay in its deploy
 * row, the worker's log and the message posted.
 */
export type AutoRegisterResult =
  | { kind: "skipped"; reason: AutoRegisterSkipReason }
  | {
      kind: "registered";
      status: RegisterResult["status"];
      skillId: string | null;
      deployId: string | null;
    };

function skipped(
  taskId: string,
  reason: AutoRegisterSkipReason,
  detail: Record<string, unknown>,
): Extract<AutoRegisterResult, { kind: "skipped" }> {
  log.info({ taskId, reason, ...detail }, "auto-register skipped");
  return { kind: "skipped", reason };
}

/**
 * Post a rejection, which changes nothing about the register: a post that
 * throws is logged, and one still pending at the limit is left to finish.
 */
async function postRejection(
  deps: Pick<AutoRegisterSkillDeps, "postRejection">,
  rejection: SkillRejection,
): Promise<void> {
  const { taskId } = rejection;
  try {
    const posted = Promise.try(() => deps.postRejection(rejection));
    if (await finishesWithin(posted, POST_REJECTION_TIMEOUT_MS)) return;
    log.error(
      { taskId, timeoutMs: POST_REJECTION_TIMEOUT_MS },
      "auto-register: rejection still being posted; not awaited",
    );
  } catch (err) {
    log.error({ taskId, err: loggableError(err) }, "auto-register: rejection not posted");
  }
}

/** `signal`, its activity's cancellation, stops the fetch, and the register as its deadline does. */
export async function autoRegisterSkill(
  deps: AutoRegisterSkillDeps,
  args: { taskId: string },
  signal?: AbortSignal,
): Promise<AutoRegisterResult> {
  // One tx for (task, repo, identity, conversation) — atomic snapshot.
  const snapshot = await deps.runInTx(async (tx) => {
    const task = await deps.store.getTask(tx, args.taskId);
    if (!task) return skipped(args.taskId, "task_not_found", {});
    if (task.triggerSource === "skill_draft") return skipped(args.taskId, "draft_task", {});
    const repo = await deps.store.getRepoById(tx, task.repoId);
    if (!repo) return skipped(args.taskId, "repo_not_found", { repoId: task.repoId });
    if (repo.name !== SKILLS_CODING_REPO_NAME) {
      return skipped(args.taskId, "not_skills_repo", { repo: repo.name });
    }
    if (!task.worktreeAssignment) return skipped(args.taskId, "task_never_started", {});
    const identityResult = await resolveGitHubIdentity(tx, deps.secretsStore, repo.identityName);
    if (identityResult.isErr()) {
      return skipped(args.taskId, "identity_unavailable", {
        error: describeResolveIdentityError(identityResult.error),
      });
    }
    // The conversation that asked for the skill; a task with none (an
    // automated trigger) deploys as the owner. One that doesn't resolve is an
    // error, never a fallback to the owner.
    let origin: SkillDeployOrigin = { kind: "owner" };
    if (task.conversationId !== null) {
      const conversation = await deps.agentStore.getConversation(tx, task.conversationId);
      if (!conversation) {
        throw new Error(`auto-register: conversation ${task.conversationId} not found`);
      }
      origin = {
        kind: "conversation",
        userId: conversation.userId,
        profileId: conversation.profileId,
      };
    }
    return {
      kind: "ok" as const,
      repo,
      identity: identityResult.value,
      branch: task.worktreeAssignment.branch,
      origin,
      conversationId: task.conversationId,
    };
  });
  if (snapshot.kind === "skipped") return snapshot;
  const { repo, identity, branch, origin, conversationId } = snapshot;
  // Refuse anything outside `cogmo/`, a draft's `draft/<taskId>` included —
  // `git fetch +<branch>:<branch>` against `main` would clobber the bare repo's main.
  if (!branch.startsWith("cogmo/") || branch === "cogmo/" || branch.includes("..")) {
    return skipped(args.taskId, "unsafe_branch", { branch });
  }
  // The remote by URL, not by whatever name the bare repo gives it.
  await withGitAskpass(identity.pat, async (env) => {
    await runGit(
      ["-C", deps.skillsRepoPath, "fetch", repo.remoteUrl, `+${branch}:${branch}`],
      env,
      signal && { signal },
    );
  });

  const deadline = AbortSignal.timeout(REGISTER_TIMEOUT_MS);
  const result = await deps.skillRunner.register({
    branch,
    origin,
    signal: signal === undefined ? deadline : AbortSignal.any([deadline, signal]),
  });
  const errors = result.status === "rejected" ? result.errors : [];
  const logLevel = result.status === "live" ? "info" : "warn";
  log[logLevel](
    {
      taskId: args.taskId,
      branch,
      status: result.status,
      name: result.name,
      ...(errors.length > 0 && { errors }),
    },
    "auto-register fired",
  );
  // A task with no conversation (an automated trigger) has nowhere to post
  // the outcome; `/skills` lists the deploy.
  if (conversationId !== null) {
    await match(result)
      // No model relays a rejection on this path.
      .with({ status: "rejected" }, ({ name, gitSha, errors }) =>
        postRejection(deps, {
          conversationId,
          taskId: args.taskId,
          skillName: name,
          gitSha,
          errors,
        }),
      )
      .with({ status: P.union("live", "pending_approval", "no_op") }, (deployed) =>
        announceDeployOutcome({ publisher: deps.publisher }, { result: deployed, conversationId }),
      )
      .exhaustive();
  }
  return match(result)
    .with({ status: P.union("live", "pending_approval") }, ({ status, skillId, deployId }) => ({
      kind: "registered" as const,
      status,
      skillId,
      deployId,
    }))
    .with({ status: P.union("no_op", "rejected") }, ({ status }) => ({
      kind: "registered" as const,
      status,
      skillId: null,
      deployId: null,
    }))
    .exhaustive();
}
