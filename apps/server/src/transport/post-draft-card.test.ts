import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { CodingStore } from "../agent/coding/store/index.js";
import type { Database, Transactor } from "../db/index.js";
import type { SecretMeta, SecretsStore } from "../secrets/store/index.js";
import { deployQuestion } from "../skills/deploy/deploy-card.js";
import { specCard, stuckCard } from "../skills/draft/draft-card.js";
import type { SkillRunner } from "../skills/runner.js";
import {
  DrizzleSkillDraftStore,
  type SkillDraftRow,
  type SkillDraftTarget,
} from "../skills/store/drafts.js";
import { expectDefined } from "../test/assertions.js";
import { codingTaskRow } from "../test/coding-fixtures.js";
import { mockTransportStore } from "../test/factories.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { seedDraft, seedUser, skillSpec } from "../test/skill-drafts.js";
import { deployFactsFixture } from "../test/skills-fixtures.js";
import type { ChannelActions } from "./channel-actions.js";
import { postDraftCard } from "./post-draft-card.js";

const TASK = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";
const DEPLOY = "019e0df3-be2c-78b2-a392-c19ef36d1ff5";
const AUTHORING = { status: "authoring", taskId: TASK, findings: ["tests: 1 failed"] } as const;
const blocked = (
  blockedReason: Extract<SkillDraftTarget, { blockedReason: unknown }>["blockedReason"],
): SkillDraftTarget => ({
  state: {
    status: "blocked",
    taskId: TASK,
    retry: { ...AUTHORING, findings: ["tests: 1 failed"] },
    cardPostedAt: null,
  },
  blockedReason,
});

const REVISED: SkillDraftTarget = { state: { status: "specifying", cardPostedAt: null } };

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const draftStore = new DrizzleSkillDraftStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

function setup() {
  const channelActions = mock<ChannelActions>();
  channelActions.perform.mockImplementation(
    async (_channelId, action) =>
      ({
        kind: "performed",
        action: action.kind,
        outcome: "posted",
      }) as never,
  );
  const codingStore = mock<Pick<CodingStore, "getTask">>();
  const skillRunner = mock<Pick<SkillRunner, "loadDeployOutcome">>();
  const secretsStore = mock<Pick<SecretsStore, "getSecretMeta">>();
  const getChannelByType = vi.fn().mockResolvedValue({ id: "tg" });
  const deps = {
    runInTx: tx,
    draftStore,
    codingStore,
    transportStore: mockTransportStore({ getChannelByType }),
    skillRunner,
    channelActions,
    proxied: true,
    secretsStore,
  };
  return { deps, channelActions, codingStore, skillRunner, secretsStore, getChannelByType };
}

const seed = async (...path: SkillDraftTarget[]) => seedDraft(tx, await seedUser(db), ...path);
const read = async ({ id }: SkillDraftRow) =>
  expectDefined(await tx((trx) => draftStore.getDraft(trx, id)), "draft");

describe("postDraftCard", () => {
  it("posts the spec to the chat it was asked for in, once", async () => {
    const h = setup();
    const draft = await seed();

    expect(await postDraftCard(h.deps, draft.id)).toBe("posted");
    expect(await postDraftCard(h.deps, draft.id)).toBe("not_owed");

    expect(h.channelActions.perform).toHaveBeenCalledExactlyOnceWith("tg", {
      kind: "post_question",
      platformAddress: "1",
      listedIn: null,
      question: specCard({ draftId: draft.id, parkSeq: 0, skillName: "tide-times" }, draft.spec, [
        "Runs in: the wasm tier",
        "Effects: none",
        "Hosts: none",
      ]),
    });
    expect((await read(draft)).state).toEqual({
      status: "specifying",
      cardPostedAt: expect.any(String),
    });
  });

  it("says what stopped a blocked draft, with its task's failure", async () => {
    const h = setup();
    h.codingStore.getTask.mockResolvedValue(
      codingTaskRow({ failureReason: "install_failed", failureDetail: "no space" }),
    );
    const draft = await seed(blocked("task_failed"));

    expect(await postDraftCard(h.deps, draft.id)).toBe("posted");

    expect(h.channelActions.perform).toHaveBeenCalledWith(
      "tg",
      expect.objectContaining({
        question: stuckCard(
          { draftId: draft.id, parkSeq: 1, skillName: "tide-times" },
          {
            reason: "task_failed",
            findings: ["tests: 1 failed"],
            taskFailure: { reason: "install_failed", detail: "no space" },
            canRetry: true,
          },
        ),
      }),
    );
  });

  it("asks for the deploy's approval while the deploy waits, and not once it is decided", async () => {
    const h = setup();
    const draft = await seed({
      state: { status: "awaiting_approval", taskId: TASK, deployId: DEPLOY, cardPostedAt: null },
    });
    const outcome = {
      skillId: TASK,
      deployId: DEPLOY,
      skillName: "tide-times",
      riskTier: "approve" as const,
      gitSha: "abc1234",
      facts: deployFactsFixture(),
    };

    h.skillRunner.loadDeployOutcome.mockResolvedValue({ ...outcome, status: "live" });
    expect(await postDraftCard(h.deps, draft.id)).toBe("not_owed");
    expect(h.channelActions.perform).not.toHaveBeenCalled();

    const pending = { ...outcome, status: "pending_approval" as const };
    h.skillRunner.loadDeployOutcome.mockResolvedValue(pending);
    expect(await postDraftCard(h.deps, draft.id)).toBe("posted");
    expect(h.channelActions.perform).toHaveBeenCalledWith("tg", {
      kind: "post_question",
      platformAddress: "1",
      listedIn: null,
      question: deployQuestion(pending),
    });
  });

  it("owes nothing for a draft that waits on nobody, or isn't there", async () => {
    const h = setup();
    const draft = await seed({ state: { status: "authoring", taskId: null, findings: [] } });
    expect(await postDraftCard(h.deps, draft.id)).toBe("not_owed");
    expect(await postDraftCard(h.deps, TASK)).toBe("not_owed");
    expect(h.channelActions.perform).not.toHaveBeenCalled();
  });

  it.each([
    ["the send failed", { kind: "performed", action: "post_question", outcome: "post_failed" }],
    ["the channel is stopped", { kind: "no_channel" }],
    ["the channel has no cards", { kind: "unsupported" }],
  ] as const)("keeps the card owed when %s", async (_why, result) => {
    const h = setup();
    h.channelActions.perform.mockResolvedValue(result);
    const draft = await seed();
    expect(await postDraftCard(h.deps, draft.id)).toBe("post_failed");
    expect((await read(draft)).state).toEqual(draft.state);
  });

  it("keeps the card owed when no channel of the type is set up", async () => {
    const h = setup();
    h.getChannelByType.mockResolvedValue(undefined);
    expect(await postDraftCard(h.deps, (await seed()).id)).toBe("post_failed");
    expect(h.channelActions.perform).not.toHaveBeenCalled();
  });

  it("leaves a revised spec's card owed when the revision lands during the send", async () => {
    const h = setup();
    const draft = await seed();
    h.channelActions.perform.mockImplementation(async () => {
      await tx((trx) => draftStore.transitionDraft(trx, draft, REVISED));
      return { kind: "performed", action: "post_question", outcome: "posted" };
    });
    expect(await postDraftCard(h.deps, draft.id)).toBe("moved");
    expect(await read(draft)).toMatchObject({
      status: "specifying",
      parkSeq: 1,
      state: { cardPostedAt: null },
    });
  });

  it("says which of the spec's secrets Cogmo doesn't store", async () => {
    const h = setup();
    h.secretsStore.getSecretMeta.mockImplementation(async (_tx, name) =>
      name === "stored" ? mock<SecretMeta>() : undefined,
    );
    const draft = await seed();
    const spec = skillSpec({ secrets: ["stored", "missing"] });
    await tx((trx) =>
      draftStore.transitionDraft(trx, draft, REVISED, { spec, idempotencyKey: "k2" }),
    );
    await postDraftCard(h.deps, draft.id);
    expect(h.channelActions.perform).toHaveBeenCalledWith(
      "tg",
      expect.objectContaining({
        question: expect.objectContaining({
          text: expect.stringContaining("Secrets: stored (raw), missing (raw) [not stored yet]"),
        }),
      }),
    );
  });
});
