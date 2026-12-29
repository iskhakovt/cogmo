import { eq } from "drizzle-orm";
import { DrizzleCodingStore } from "../agent/coding/store/index.js";
import { codingTasks } from "../agent/coding/store/schema.js";
import { users } from "../agent/store/schema.js";
import type { Database, Transactor } from "../db/index.js";
import type { DeployDrafts } from "../skills/deploy/deploy-deps.js";
import type { SkillSpec } from "../skills/draft/spec.js";
import { SkillSpecSchema } from "../skills/draft/spec.js";
import { SKILLS_CODING_REPO_NAME } from "../skills/repo.js";
import {
  DrizzleSkillDraftStore,
  type SkillDraftRow,
  type SkillDraftTarget,
} from "../skills/store/drafts.js";
import { skillDeploys, skills } from "../skills/store/schema.js";
import { ClassifierLogSchema } from "../skills/types.js";
import { DrizzleOwedEventStore } from "../temporal/store/index.js";
import { assertKind, expectDefined, expectOk } from "./assertions.js";

/** A spec that parses, with `manifest` over its frontmatter. */
export function skillSpec(manifest: Partial<SkillSpec["manifest"]> = {}): SkillSpec {
  return SkillSpecSchema.parse({
    manifest: {
      name: "tide-times",
      description: "Reads the tide table of a port.",
      tier: "wasm",
      ...manifest,
    },
    behaviour: "Fetch the table and return today's high water.",
    inputs: [{ name: "port", type: "text", description: "The port's name", required: false }],
    outputs: [{ name: "high_water", type: "time", description: "Next high water", required: true }],
    examples: [{ input: { port: "Dover" }, expected: "The time of the next high water at Dover." }],
  });
}

/** What a `SkillRunnerImpl` knows of drafts, over the real stores. */
export function deployDrafts(): DeployDrafts {
  return { store: new DrizzleSkillDraftStore(), owedEvents: new DrizzleOwedEventStore() };
}

export async function seedUser(db: Database): Promise<string> {
  const [user] = await db.insert(users).values({}).returning({ id: users.id });
  return expectDefined(user, "user").id;
}

/** A skill whose only deploy has `status`; as register leaves it, disabled unless live. */
export async function seedDeploy(
  db: Database,
  name: string,
  status: "live" | "denied" | "pending_approval" | "rolled_back",
): Promise<string> {
  const [skill] = await db
    .insert(skills)
    .values({
      name,
      tier: "wasm",
      riskTier: "approve",
      effects: [],
      gitSha: "a".repeat(40),
      inputs: { type: "object" },
      disabled: status !== "live",
    })
    .returning({ id: skills.id });
  const [deploy] = await db
    .insert(skillDeploys)
    .values({
      skillId: expectDefined(skill, "skill").id,
      gitSha: "a".repeat(40),
      riskTier: "approve",
      status,
      restoresGitSha: status === "rolled_back" ? "b".repeat(40) : null,
      resolvedAt: status === "pending_approval" ? null : new Date(),
      classifierLog: ClassifierLogSchema.parse({
        classifier_version: "test",
        risk_tier: "approve",
        declared_effects: [],
        detected_effects: [],
        declared_secrets: [],
        validation_errors: [],
      }),
    })
    .returning({ id: skillDeploys.id });
  return expectDefined(deploy, "deploy").id;
}

/** `ownerUserId`'s draft of `skillSpec()`, moved along `path`. */
export async function seedDraft(
  tx: Transactor,
  ownerUserId: string,
  ...path: SkillDraftTarget[]
): Promise<SkillDraftRow> {
  const store = new DrizzleSkillDraftStore();
  return tx(async (trx) => {
    let { draft } = await store.insertDraft(trx, {
      ownerUserId,
      channelType: "telegram",
      platformAddress: "1",
      spec: skillSpec(),
      idempotencyKey: "k1",
    });
    for (const to of path) {
      const moved = await store.transitionDraft(trx, draft, to);
      assertKind(moved, "transitioned");
      draft = moved.draft;
    }
    return draft;
  });
}

/** The skills repo's row, whose one slot the drafts' tasks share; its id. */
export async function seedSkillsRepo(tx: Transactor): Promise<string> {
  const repo = await tx((trx) =>
    new DrizzleCodingStore().insertRepo(trx, {
      name: SKILLS_CODING_REPO_NAME,
      localPath: "/skills.git",
      defaultBranch: "main",
      remoteUrl: "https://github.com/o/library.git",
      devcontainer: null,
      allowedBackends: ["claude"],
      verifyCommand: "true",
      authorRunsCode: true,
      verifyInstallCommand: null,
      taskTokenBudget: 1,
      taskWallTimeSeconds: 1,
      maxConcurrentTasks: 1,
    }),
  );
  return expectOk(repo).id;
}

/** A queued task of `draftId`'s, over {@link seedSkillsRepo}'s row; its id. */
export async function seedDraftTask(
  tx: Transactor,
  repoId: string,
  draftId: string,
  attempt: number,
): Promise<string> {
  const { row } = await tx((trx) =>
    new DrizzleCodingStore().insertOrRecoverTask(trx, {
      repoId,
      goal: "g",
      backend: "claude",
      triggerSource: "skill_draft",
      triggerRef: draftId,
      idempotencyKey: `skill-draft:${draftId}:${attempt}`,
    }),
  );
  return row.id;
}

/** Record `commitSha` as what the task published, which only a verify run writes. */
export async function seedPublished(db: Database, taskId: string, commitSha: string) {
  await db
    .update(codingTasks)
    .set({ publishedCommit: { commitSha, treeSha: "0".repeat(40) } })
    .where(eq(codingTasks.id, taskId));
}
